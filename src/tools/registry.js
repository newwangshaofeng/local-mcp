import Ajv from "ajv";
import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { errorResult } from "../core/protocol.js";
import { summarizeCallArgs, summarizeCallResult } from "../core/call-summary.js";
import { buildServerInstructions } from "../core/context-discovery.js";
import { attachUpdateNoticeToToolResult, consumeAgentUpdateNoticeForMcp } from "../core/updater-client.js";
import { createAgentTools } from "./agents.js";
import { createDesktopCuaTools } from "./desktop-cua.js";
import { createDiagnosticsTools } from "./diagnostics.js";
import { createFilesystemTools } from "./filesystem.js";
import { createWindowsGuiTools } from "./gui-windows.js";
import { createPortProxyTools } from "./port-proxy.js";
import { createSystemTools } from "./system.js";

const WIN_ONLY_TOOLS = new Set([
  "run_powershell",
  "get_cursor_position",
  "move_mouse",
  "mouse_click",
  "press_keys",
  "type_text",
]);

const MAC_ONLY_TOOLS = new Set(["run_applescript"]);

const AGENT_TOOLS = new Set([
  "agent_list",
  "agent_project",
  "agent_register",
  "agent_dispatch",
  "agent_result",
  "agent_notify",
]);

// Optional per-tool audit summary hook (e.g. batch_files op counts); never allowed to break the call.
function auditExtra(tool, args, result) {
  if (typeof tool?.auditSummary !== "function") return {};
  try {
    const extra = tool.auditSummary(args, result);
    return extra && typeof extra === "object" ? extra : {};
  } catch {
    return {};
  }
}

function newCallId() {
  return `call_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

// Call-board summaries (args at start, result at end); never allowed to break the call.
function callStartSummary(enabled, toolName, args) {
  if (!enabled) return {};
  try {
    return summarizeCallArgs(toolName, args);
  } catch {
    return {};
  }
}

function callEndSummary(enabled, toolName, args, result, error) {
  try {
    const summary = summarizeCallResult(toolName, args, result, { error });
    if (enabled) return summary;
    // Summaries disabled: keep only the non-content exit code so status stays accurate.
    return Number.isInteger(summary.exitCode) ? { exitCode: summary.exitCode } : {};
  } catch {
    return {};
  }
}

function stripControlPinFromSchema(schema) {
  if (!schema || typeof schema !== "object" || !schema.properties?.control_pin) {
    return schema;
  }
  const { control_pin: _pin, ...restProps } = schema.properties;
  return { ...schema, properties: restProps };
}

export function createToolRegistry({ config, auth, audit, agentHub, portProxy, onToolsChanged }) {
  let getToolMetaImpl = () => ({ toolCount: 0, toolsHash: "" });
  const systemTools = createSystemTools({
    config,
    auth,
    agentHub,
    getToolMeta: (authContext) => getToolMetaImpl(authContext),
    onToolsChanged,
  });
  const diagTools = createDiagnosticsTools({ config, auth });
  const fsTools = createFilesystemTools({ config, auth });
  const guiTools = createWindowsGuiTools({ config, auth });
  const cuaTools = createDesktopCuaTools({ config, auth });
  const agentTools = createAgentTools({ config, auth, agentHub });
  const proxyTools = createPortProxyTools({ config, auth, portProxy });

  const byName = new Map();
  for (const tool of [...systemTools, ...diagTools, ...fsTools, ...guiTools, ...cuaTools, ...agentTools, ...proxyTools]) {
    byName.set(tool.name, tool);
  }

  // Deterministic ordering keeps LLM prompt caches stable across stateless requests.
  const orderedNames = [
    "computer_status",
    "self_update",
    "code_diagnostics",
    "list_directory",
    "read_file",
    "write_file",
    "edit_file",
    "apply_patch",
    "batch_files",
    "transfer_file",
    "search_files",
    "run_shell",
    "run_command",
    "take_screenshot",
    "open_target",
    "expose_port",
    "run_applescript",
    "run_powershell",
    "get_cursor_position",
    "move_mouse",
    "mouse_click",
    "press_keys",
    "type_text",
    "desktop_inspect",
    "desktop_act",
    "agent_list",
    "agent_project",
    "agent_register",
    "agent_dispatch",
    "agent_result",
    "agent_notify",
  ];

  const orderedTools = orderedNames.map((name) => {
    const tool = byName.get(name);
    if (!tool) throw new Error(`Missing required tool registration: ${name}`);
    return tool;
  });

  const descriptors = orderedTools.map(({ handler: _handler, auditSummary: _auditSummary, ...descriptor }) => descriptor);
  const descriptorCache = new Map();

  function isToolVisibleOnPlatform(name, platform, allowAgents) {
    if (!allowAgents && AGENT_TOOLS.has(name)) return false;
    if (platform === "win32" && MAC_ONLY_TOOLS.has(name)) return false;
    if (platform !== "win32" && WIN_ONLY_TOOLS.has(name)) return false;
    if (platform !== "darwin" && MAC_ONLY_TOOLS.has(name)) return false;
    return true;
  }

  function descriptorsFor(authContext) {
    const platform = config.state.platform;
    const allowAgents = config.state.allowAgents !== false;
    const isOAuth = Boolean(authContext?.kind === "oauth" && config.getCapabilities().oauth);
    const showPin = Boolean(
      authContext?.kind !== "secret-key" &&
        authContext?.kind !== "secret" &&
        (config.state.controlPin || config.state.requireOAuthApprovalPin)
    );

    const cacheKey = `${platform}|${allowAgents ? 1 : 0}|${isOAuth ? 1 : 0}|${showPin ? 1 : 0}`;
    const hit = descriptorCache.get(cacheKey);
    if (hit) return hit;

    const filtered = descriptors
      .filter((d) => isToolVisibleOnPlatform(d.name, platform, allowAgents))
      .map((descriptor) => {
        const inputSchema = showPin ? descriptor.inputSchema : stripControlPinFromSchema(descriptor.inputSchema);
        if (isOAuth) {
          return inputSchema === descriptor.inputSchema ? descriptor : { ...descriptor, inputSchema };
        }
        // Non-OAuth sessions omit ChatGPT-only _meta and redundant title to keep tool schemas lean
        const { _meta: _omitMeta, title: _omitTitle, ...lean } = descriptor;
        return { ...lean, inputSchema };
      });

    descriptorCache.set(cacheKey, filtered);
    return filtered;
  }

  let instructionsCache = { key: "", at: 0, text: "" };

  function getInstructions() {
    const now = Date.now();
    let guideMtime = 0;
    try {
      if (config.state.guideFilePath) guideMtime = statSync(config.state.guideFilePath).mtimeMs || 0;
    } catch {}
    const key = `${config.state.configGeneration || 0}|${guideMtime}|${config.state.platform}|${config.state.defaultShell || "auto"}|${config.state.serverName}|${config.state.uiLanguage}|${config.state.primarySkillDir}|${(config.state.disabledSkills || []).join(",")}|${(config.state.pinnedSkills || []).join(",")}|${config.state.allowedRoots.join(";")}`;
    if (instructionsCache.key === key && now - instructionsCache.at < 5000) {
      return instructionsCache.text;
    }
    const text = buildServerInstructions({ config });
    instructionsCache = { key, at: now, text };
    return text;
  }

  function computeToolsHash(authContext) {
    const list = descriptorsFor(authContext);
    return createHash("sha256").update(JSON.stringify(list)).digest("hex").slice(0, 16);
  }

  getToolMetaImpl = (authContext) => {
    const list = descriptorsFor(authContext);
    return {
      toolCount: list.length,
      toolsHash: createHash("sha256").update(JSON.stringify(list)).digest("hex").slice(0, 16),
    };
  };

  function createStatelessMcpServer(authContext, { includeInstructions = true } = {}) {
    const server = new Server(
      { name: config.state.serverName, version: config.state.version },
      {
        capabilities: { tools: { listChanged: true } },
        ...(includeInstructions ? { instructions: getInstructions() } : {}),
      }
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: descriptorsFor(authContext) }));
    server.setRequestHandler(CallToolRequestSchema, (request) => callTool(request, authContext));

    return server;
  }

  const ajv = new Ajv({ strict: false });
  const validators = new Map(orderedTools.map((tool) => [tool.name, ajv.compile(tool.inputSchema)]));

  async function callTool(request, authContext) {
    const toolName = String(request.params?.name || "");
    const args = request.params?.arguments === undefined ? {} : request.params.arguments;
    const tool = byName.get(toolName);
    if (!tool) {
      return errorResult(new Error(`Unknown tool: ${toolName}`));
    }

    const validate = validators.get(toolName);
    if (!validate(args)) return errorResult(new Error("Invalid tool arguments."));
    const started = Date.now();
    const callerId = authContext?.caller?.id ? String(authContext.caller.id) : undefined;
    const callId = newCallId();
    const startedAt = new Date(started).toISOString();
    const summariesEnabled = config.state.auditCallSummaries !== false;
    const startSummary = callStartSummary(summariesEnabled, toolName, args);
    const callBase = {
      id: callId,
      startedAt,
      ...(startSummary.kind ? { kind: startSummary.kind } : {}),
      ...(summariesEnabled && startSummary.argsSummary ? { argsSummary: startSummary.argsSummary } : {}),
      ...(summariesEnabled && startSummary.cwd ? { cwd: startSummary.cwd } : {}),
    };
    try {
      audit.start?.({
        tool: toolName,
        authKind: authContext.kind,
        ...(callerId ? { caller: callerId } : {}),
        ...callBase,
        phase: "start",
      });
    } catch {}
    try {
      const rawResult = await tool.handler(args, { authContext });
      let result = rawResult;
      if (rawResult && !rawResult.isError) {
        const updateNotice = consumeAgentUpdateNoticeForMcp({ config, agentHub });
        if (updateNotice) {
          result = attachUpdateNoticeToToolResult(rawResult, updateNotice, toolName);
        }
      }
      await audit.record({
        tool: toolName,
        ok: !result?.isError,
        authKind: authContext.kind,
        durationMs: Date.now() - started,
        ...(callerId ? { caller: callerId } : {}),
        ...auditExtra(tool, args, result),
        ...callBase,
        ...callEndSummary(summariesEnabled, toolName, args, rawResult, undefined),
        phase: "end",
      });
      return result;
    } catch (error) {
      await audit.record({
        tool: toolName,
        ok: false,
        authKind: authContext.kind,
        durationMs: Date.now() - started,
        ...(callerId ? { caller: callerId } : {}),
        ...auditExtra(tool, args, undefined),
        ...callBase,
        ...callEndSummary(summariesEnabled, toolName, args, undefined, error),
        phase: "end",
      });
      return errorResult(error);
    }
  }

  return {
    tools: orderedTools,
    callTool,
    descriptors,
    descriptorsFor,
    computeToolsHash,
    getInstructions,
    createStatelessMcpServer,
  };
}
