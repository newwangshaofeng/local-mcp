import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ACP_ERROR_CODES,
  ACP_PROTOCOL_VERSION,
  AcpClientError,
  createAcpClient,
  evaluateAcpPermissionPolicy,
} from "../src/agents/acp-client.js";
import { detectAcpAgent, enrichProbeWithAcp } from "../src/agents/acp-registry.js";
import { parseDroidShellOutput } from "../src/agents/acp-runner.js";
import { createAgentHub } from "../src/agents/hub.js";
import { createAntigravityAdapter } from "../src/agents/providers.js";
import { createRuntimeConfig } from "../src/core/config.js";
import { createAuthService } from "../src/core/auth.js";
import { createAuditLogger } from "../src/core/audit.js";
import { createToolRegistry } from "../src/tools/registry.js";
import { createUiRouter } from "../src/ui/api.js";

const root = fileURLToPath(new URL("../", import.meta.url));

async function makeTempWorkspace(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "local-mcp-acp-test-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return dir;
}

function buildMockAcpAgentScript() {
  return `
import { readFileSync } from "node:fs";
import readline from "node:readline";

const mode = process.env.MOCK_ACP_MODE || "full";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextReqId = 100;
const pendingClientRequests = new Map();
const sessions = new Map();
let activeCancelSid = "";

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function requestClient(method, params) {
  const id = nextReqId++;
  return new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function notifyUpdate(sessionId, update) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

async function handlePrompt(rpcId, params) {
  const sessionId = params.sessionId;
  const session = sessions.get(sessionId) || { turn: 0, cwd: process.cwd() };
  session.turn += 1;
  sessions.set(sessionId, session);

  if (mode === "crash_mid_turn") {
    process.stderr.write("simulated unexpected crash\\n");
    process.exit(2);
    return;
  }

  if (mode === "hang") {
    return;
  }

  if (mode === "cancel_wait") {
    notifyUpdate(sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Waiting for cancellation..." },
    });
    notifyUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tc_wait_1",
      title: "Long running inspection",
      kind: "read",
      status: "in_progress",
    });
    const waitTimer = setInterval(() => {
      if (activeCancelSid === sessionId) {
        clearInterval(waitTimer);
        activeCancelSid = "";
        send({ jsonrpc: "2.0", id: rpcId, result: { stopReason: "cancelled" } });
      }
    }, 30);
    return;
  }

  const promptText = (params.prompt || []).map((b) => b.text || "").join("");
  if (session.turn === 1 && mode === "full") {
    // 1. Stream reasoning chunk
    notifyUpdate(sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Inspecting workspace file via fs/read_text_file first." },
    });

    // 2. Ask client for read permission (should auto-allow within allowedRoots)
    const readPerm = await requestClient("session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId: "tc_read_1",
        title: "Read sample.txt",
        kind: "read",
        locations: [{ path: session.cwd + "/sample.txt", line: 1 }],
      },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
      ],
    });

    const readRes = await requestClient("fs/read_text_file", {
      sessionId,
      path: "sample.txt",
    });

    notifyUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tc_read_1",
      title: "Read sample.txt",
      kind: "read",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: readRes.content || "" } }],
      locations: [{ path: session.cwd + "/sample.txt", line: 1 }],
    });

    // 3. Emit plan
    notifyUpdate(sessionId, {
      sessionUpdate: "plan",
      entries: [
        { content: "Read sample input", priority: "high", status: "completed" },
        { content: "Apply edit diff", priority: "medium", status: "in_progress" },
      ],
    });

    // 4. Ask permission for edit -> client suspends for human / UI approval
    notifyUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tc_edit_1",
      title: "Update sample.txt",
      kind: "edit",
      status: "in_progress",
      locations: [{ path: session.cwd + "/sample.txt", line: 1 }],
    });

    const editPerm = await requestClient("session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId: "tc_edit_1",
        title: "Edit sample.txt",
        kind: "edit",
        locations: [{ path: session.cwd + "/sample.txt", line: 1 }],
      },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    });

    const approved = editPerm?.outcome?.outcome === "selected" && String(editPerm.outcome.optionId || "").startsWith("allow");
    if (approved) {
      await requestClient("fs/write_text_file", {
        sessionId,
        path: "sample.txt",
        content: "updated line\\n",
      });
      notifyUpdate(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc_edit_1",
        status: "completed",
        content: [
          {
            type: "diff",
            path: session.cwd + "/sample.txt",
            oldText: readRes.content || "",
            newText: "updated line\\n",
          },
        ],
      });
    } else {
      notifyUpdate(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc_edit_1",
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: "User denied write" } }],
      });
    }

    // 5. Exercise client terminal capability if client advertised terminal=true
    let termOut = "";
    try {
      const execPerm = await requestClient("session/request_permission", {
        sessionId,
        toolCall: {
          toolCallId: "tc_exec_1",
          title: "Run terminal probe",
          kind: "execute",
          rawInput: { command: "custom-unsafe-runner --probe" },
        },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      });
      const execApproved =
        execPerm?.outcome?.outcome === "selected" && String(execPerm.outcome.optionId || "").startsWith("allow");
      if (!execApproved) {
        termOut = "exec-denied";
      } else {
        const created = await requestClient("terminal/create", {
          sessionId,
          command: process.execPath,
          args: ["-e", "process.stdout.write('term-ok')"],
          cwd: session.cwd,
        });
        await requestClient("terminal/wait_for_exit", { sessionId, terminalId: created.terminalId });
        const out = await requestClient("terminal/output", { sessionId, terminalId: created.terminalId });
        termOut = out.output || "";
        await requestClient("terminal/release", { sessionId, terminalId: created.terminalId });
      }
    } catch (err) {
      termOut = "term-denied:" + err.message;
    }

    notifyUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "Turn1 complete: perm=" + (readPerm?.outcome?.optionId || "none") + ", approved=" + approved + ", term=" + termOut + ", echo=" + promptText,
      },
    });
  } else {
    notifyUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "FollowUp turn #" + session.turn + ": " + promptText },
    });
  }

  send({ jsonrpc: "2.0", id: rpcId, result: { stopReason: "end_turn" } });
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.id !== undefined && !msg.method) {
    const pending = pendingClientRequests.get(msg.id);
    if (pending) {
      pendingClientRequests.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message || "client error"));
      else pending.resolve(msg.result || {});
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Mock ACP Agent", version: "1.0.0" },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: { list: true, resume: true, close: true },
        },
        authMethods: [],
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const sessionId = "acp-sess-" + (sessions.size + 1);
    sessions.set(sessionId, { turn: 0, cwd: msg.params?.cwd || process.cwd() });
    notifyUpdate(sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "plan", description: "Plan mode" }],
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId, modes: { currentModeId: "default", availableModes: [] } },
    });
    return;
  }

  if (msg.method === "session/load") {
    const sid = msg.params?.sessionId || "loaded-1";
    sessions.set(sid, { turn: 1, cwd: msg.params?.cwd || process.cwd() });
    notifyUpdate(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Replayed history line." },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/prompt") {
    void handlePrompt(msg.id, msg.params || {});
    return;
  }

  if (msg.method === "session/cancel") {
    activeCancelSid = msg.params?.sessionId || "";
    return;
  }

  if (msg.method === "session/close") {
    sessions.delete(msg.params?.sessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found: " + msg.method } });
  }
});
`;
}

test("AcpClient implements standard ACP v1 lifecycle, permission policy, fs/terminal isolation, cancel, timeout, and crash cleanup", async (t) => {
  const dir = await makeTempWorkspace(t);
  const workDir = path.join(dir, "work");
  const secretOutside = path.join(dir, "secret.txt");
  const mockAgentPath = path.join(dir, "mock-acp-agent.mjs");
  await mkdir(workDir, { recursive: true });
  await writeFile(path.join(workDir, "sample.txt"), "initial line\n", "utf8");
  await writeFile(secretOutside, "top-secret", "utf8");
  await writeFile(mockAgentPath, buildMockAcpAgentScript(), "utf8");

  const cfg = createRuntimeConfig({
    cwd: workDir,
    env: {
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      ALLOW_UNSAFE_SHELL: "1",
      LOCAL_CONTROL_ROOTS: workDir,
    },
  });

  // 1. Full turn with updates + suspended permission resolved externally + fs/terminal + close
  const seenUpdates = [];
  let permCallbacks = 0;
  const client = createAcpClient({
    command: mockAgentPath,
    cwd: workDir,
    config: cfg,
    policyMode: "prompt_all",
    onUpdate: (ev) => seenUpdates.push(ev.update.sessionUpdate),
    onPermissionRequest: async () => {
      permCallbacks += 1;
      return { optionId: "allow_once" };
    },
  });
  t.after(async () => {
    await client.close();
  });

  const init = await client.initialize();
  assert.equal(init.protocolVersion, ACP_PROTOCOL_VERSION);
  assert.equal(init.agentCapabilities.loadSession, true);

  const created = await client.newSession({ cwd: workDir });
  assert.equal(created.sessionId, "acp-sess-1");

  const turn1 = await client.prompt({ sessionId: created.sessionId, prompt: "hello acp" });
  assert.equal(turn1.stopReason, "end_turn");
  assert.ok(permCallbacks >= 2, "prompt_all should route permission checks to onPermissionRequest");
  assert.match(turn1.text, /Turn1 complete: perm=allow_once, approved=true, term=term-ok, echo=hello acp/);
  assert.match(turn1.thoughts, /Inspecting workspace file/);
  assert.ok(Array.isArray(turn1.plan) && turn1.plan.length === 2);
  assert.equal(turn1.toolCalls.length, 2);
  assert.ok(seenUpdates.includes("available_commands_update"));
  assert.ok(seenUpdates.includes("agent_thought_chunk"));
  assert.ok(seenUpdates.includes("tool_call"));
  assert.ok(seenUpdates.includes("tool_call_update"));
  assert.ok(seenUpdates.includes("plan"));
  assert.ok(seenUpdates.includes("agent_message_chunk"));
  assert.equal(await readFile(path.join(workDir, "sample.txt"), "utf8"), "updated line\n");

  // 2. session/load history replay
  const loaded = await client.loadSession({ sessionId: "acp-sess-1", cwd: workDir });
  assert.equal(loaded.sessionState.agentMessageParts.join(""), "Replayed history line.");

  // 3. Path traversal rejection on fs/read_text_file
  await assert.rejects(
    () =>
      client._handleReadTextFile({
        sessionId: created.sessionId,
        path: secretOutside,
      }),
    (err) => err instanceof AcpClientError && err.code === ACP_ERROR_CODES.INVALID_PARAMS
  );

  // 4. Policy evaluation checks: deny edits when allowWrites=false, deny execute when allowShell=false
  const readOnlyCfg = createRuntimeConfig({
    cwd: workDir,
    env: {
      ALLOW_WRITES: "0",
      ALLOW_SHELL: "0",
      LOCAL_CONTROL_ROOTS: workDir,
    },
  });
  const editDenied = evaluateAcpPermissionPolicy({
    toolCall: { kind: "edit", locations: [{ path: path.join(workDir, "sample.txt") }] },
    options: [{ optionId: "reject_once", kind: "reject_once" }],
    sessionCwd: workDir,
    config: readOnlyCfg,
  });
  assert.equal(editDenied.decision, "deny");
  assert.equal(editDenied.reason, "allow_writes_disabled");

  const execDenied = evaluateAcpPermissionPolicy({
    toolCall: { kind: "execute", rawInput: { command: "echo hi" } },
    options: [{ optionId: "reject_once", kind: "reject_once" }],
    sessionCwd: workDir,
    config: readOnlyCfg,
  });
  assert.equal(execDenied.decision, "deny");
  assert.equal(execDenied.reason, "allow_shell_disabled");

  const safeShellCfg = createRuntimeConfig({
    cwd: workDir,
    env: {
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      ALLOW_UNSAFE_SHELL: "0",
      LOCAL_CONTROL_ROOTS: workDir,
    },
  });
  const quotedSafeExec = evaluateAcpPermissionPolicy({
    toolCall: { kind: "execute", rawInput: { command: '"/opt/Author Software/bin/node" --version' } },
    options: [{ optionId: "allow_once", kind: "allow_once" }],
    sessionCwd: workDir,
    config: safeShellCfg,
  });
  assert.equal(quotedSafeExec.decision, "allow");
  const quotedWinExec = evaluateAcpPermissionPolicy({
    toolCall: { kind: "execute", rawInput: { command: '"C:\\Program Files\\nodejs\\node.exe" --version' } },
    options: [{ optionId: "allow_once", kind: "allow_once" }],
    sessionCwd: workDir,
    config: safeShellCfg,
  });
  assert.equal(quotedWinExec.decision, "allow");
  const unsafeExecAsk = evaluateAcpPermissionPolicy({
    toolCall: { kind: "execute", rawInput: { command: "custom-unsafe-runner --probe" } },
    options: [{ optionId: "allow_once", kind: "allow_once" }],
    sessionCwd: workDir,
    config: safeShellCfg,
  });
  assert.equal(unsafeExecAsk.decision, "ask");
  assert.equal(unsafeExecAsk.reason, "shell_execution_requires_confirmation");
  await client.close();

  // 5. Cancellation via session/cancel
  const cancelClient = createAcpClient({
    command: mockAgentPath,
    cwd: workDir,
    env: { ...process.env, MOCK_ACP_MODE: "cancel_wait" },
  });
  t.after(async () => {
    await cancelClient.close();
  });
  await cancelClient.initialize();
  const sCancel = await cancelClient.newSession({ cwd: workDir });
  const cancelTurnPromise = cancelClient.prompt({ sessionId: sCancel.sessionId, prompt: "wait then cancel" });
  setTimeout(() => cancelClient.cancel(sCancel.sessionId), 80);
  const cancelRes = await cancelTurnPromise;
  assert.equal(cancelRes.stopReason, "cancelled");
  await cancelClient.close();

  // 6. Unexpected subprocess exit fails in-flight prompt with stderr tail
  const crashClient = createAcpClient({
    command: mockAgentPath,
    cwd: workDir,
    env: { ...process.env, MOCK_ACP_MODE: "crash_mid_turn" },
  });
  t.after(async () => {
    await crashClient.close();
  });
  await crashClient.initialize();
  const sCrash = await crashClient.newSession({ cwd: workDir });
  await assert.rejects(
    () => crashClient.prompt({ sessionId: sCrash.sessionId, prompt: "crash" }),
    (err) => err instanceof AcpClientError && /exited.*simulated unexpected crash/i.test(err.message)
  );
  await crashClient.close();

  // 7. Request timeout cleans up without leaking process
  const hangClient = createAcpClient({
    command: mockAgentPath,
    cwd: workDir,
    env: { ...process.env, MOCK_ACP_MODE: "hang" },
    promptTimeoutMs: 120,
  });
  t.after(async () => {
    await hangClient.close();
  });
  await hangClient.initialize();
  const sHang = await hangClient.newSession({ cwd: workDir });
  await assert.rejects(
    () => hangClient.prompt({ sessionId: sHang.sessionId, prompt: "hang" }),
    (err) => err instanceof AcpClientError && err.code === ACP_ERROR_CODES.REQUEST_CANCELLED
  );
  await hangClient.close();
});

test("acp-registry detects standard ACP commands without spawning binaries and tools/list stays below 17 KB", async (t) => {
  const dir = await makeTempWorkspace(t);
  const binDir = path.join(dir, "bin");
  const home = path.join(dir, "home");
  await mkdir(binDir, { recursive: true });
  await mkdir(home, { recursive: true });

  const markerFile = path.join(dir, "canary-executed.txt");
  const ext = process.platform === "win32" ? ".cmd" : "";
  for (const name of ["kimi", "qwen", "agy"]) {
    const filePath = path.join(binDir, `${name}${ext}`);
    const body =
      process.platform === "win32"
        ? `@echo off\r\necho executed > "${markerFile}"\r\n`
        : `#!/bin/sh\necho executed > "${markerFile}"\n`;
    await writeFile(filePath, body, { mode: 0o755 });
  }

  const fakeEnv = { ...process.env, PATH: binDir, AGY_BIN: path.join(binDir, `agy${ext}`) };
  const kimiInfo = detectAcpAgent("kimi", { env: fakeEnv, home });
  assert.equal(kimiInfo.acpSupported, true);
  assert.equal(kimiInfo.protocolVersion, 1);
  assert.match(kimiInfo.acpCommand, /kimi.*acp/i);

  const qwenInfo = detectAcpAgent("qwen-code", { env: fakeEnv, home });
  assert.equal(qwenInfo.acpSupported, true);
  assert.match(qwenInfo.acpCommand, /qwen.*--acp/i);

  const enriched = enrichProbeWithAcp(
    { engine: "antigravity", available: false, transport: "none" },
    { env: fakeEnv, home }
  );
  assert.equal(enriched.acpSupported, true);
  assert.equal(enriched.protocolVersion, 1);
  assert.match(enriched.acpCommand, /agy.*acp/i);
  assert.equal(existsSync(markerFile), false, "Registry detection must never execute binaries");

  // Verify tools/list descriptor footprint remains < 17 KB
  const cfg = createRuntimeConfig({ cwd: dir, env: { LOCAL_CONTROL_ROOTS: dir } });
  const audit = createAuditLogger({ auditDir: cfg.state.auditDir });
  const registry = createToolRegistry({
    config: cfg,
    audit,
    agentHub: createAgentHub({ baseDir: cfg.state.artifactDir, homeDir: home, defaultCwd: dir }),
  });
  const payloadBytes = Buffer.byteLength(JSON.stringify(registry.descriptorsFor({ includeWrites: true })), "utf8");
  assert.ok(payloadBytes < 17_408, `Expected tools/list descriptors < 17KB, got ${payloadBytes} bytes`);
});

test("AgentHub preserves Antigravity foreground priority, routes ACP turns & permissions across MCP and /ui SSE", async (t) => {
  const dir = await makeTempWorkspace(t);
  const workDir = path.join(dir, "proj");
  const home = path.join(dir, "home");
  await mkdir(workDir, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(path.join(workDir, "sample.txt"), "before line\n", "utf8");

  const mockAgentPath = path.join(dir, "mock-acp-agent.mjs");
  await writeFile(mockAgentPath, buildMockAcpAgentScript(), "utf8");

  // 1. Verify Antigravity desktop online stays on agentapi_connectrpc instead of ACP
  const agForegroundCalls = [];
  const agOnlineProvider = createAntigravityAdapter({
    homeDir: home,
    findLsExe: () => path.join(dir, "language_server.exe"),
    findAgyCli: () => "",
    findActiveHub: () => ({ pid: process.pid, httpPort: 5555, csrfToken: "tok" }),
    execAgentApi: async (_file, args) => {
      agForegroundCalls.push(`exec:${args.join(" ")}`);
      return { stdout: "Created conversation 11111111-1111-1111-1111-111111111111\n", stderr: "" };
    },
    fetchImpl: async (url) => {
      agForegroundCalls.push(url);
      if (url.includes("StartCascade")) return { ok: true, json: async () => ({ cascadeId: "11111111-1111-1111-1111-111111111111" }) };
      return { ok: true, json: async () => ({}) };
    },
    cuaClient: { findWindow: async () => ({ found: true }) },
  });

  const cfg = createRuntimeConfig({
    cwd: workDir,
    env: {
      CONNECTION_MODE: "local",
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      ALLOW_UNSAFE_SHELL: "1",
      LOCAL_CONTROL_ROOTS: workDir,
    },
  });

  let clientCreateCount = 0;
  const hub = createAgentHub({
    baseDir: cfg.state.artifactDir,
    defaultCwd: workDir,
    getAllowedRoots: () => [workDir],
    homeDir: home,
    config: cfg,
    acpClientFactory: (opts) => {
      clientCreateCount += 1;
      return createAcpClient({
        ...opts,
        command: mockAgentPath,
        args: [],
      });
    },
  });
  t.after(async () => {
    await hub.close();
  });
  hub.providers.set("antigravity", agOnlineProvider);

  const agFgRes = await hub.dispatchTask({
    engine: "antigravity",
    prompt: "Check foreground",
    cwd: workDir,
    model: "MODEL_PLACEHOLDER",
    from_agent: "web-ui",
  });
  assert.equal(agFgRes.transport, "agentapi_connectrpc");
  assert.equal(agFgRes.foregroundVisible, true);
  assert.equal(clientCreateCount, 0);
  assert.ok(agForegroundCalls.some((u) => u.includes("SendUserCascadeMessage")));

  // 2. Wire /ui router & SSE stream + trigger ACP dispatch with suspended permission -> /ui approve -> completed
  const auth = createAuthService({ config: cfg });
  const audit = createAuditLogger({ auditDir: cfg.state.auditDir });
  const uiRouter = createUiRouter({ config: cfg, auth, audit, agentHub: hub, homeDir: home });
  t.after(() => uiRouter.close());

  const uiServer = createHttpServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    void uiRouter.handle(req, res, url);
  });
  await new Promise((r) => uiServer.listen(0, "127.0.0.1", r));
  t.after(() => uiServer.close());
  const uiOrigin = `http://127.0.0.1:${uiServer.address().port}`;

  // Open SSE stream to observe real-time ACP task updates
  const sseAbort = new AbortController();
  t.after(() => sseAbort.abort());
  const sseRes = await fetch(`${uiOrigin}/api/ui/stream`, { signal: sseAbort.signal });
  assert.equal(sseRes.status, 200);
  const sseChunks = [];
  const sseReader = sseRes.body.getReader();
  const readSsePump = (async () => {
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await sseReader.read();
        if (done) break;
        sseChunks.push(decoder.decode(value, { stream: true }));
      }
    } catch {}
  })();

  // Force ACP dispatch on Antigravity explicitly with prompt_all permission policy
  const acpDispatch = await hub.dispatchTask({
    engine: "acp:antigravity",
    prompt: "Edit via ACP",
    cwd: workDir,
    profile: "prompt_all",
    from_agent: "web-ui",
  });
  assert.equal(acpDispatch.transport, "acp");
  assert.equal(acpDispatch.foregroundVisible, false);
  const taskId = acpDispatch.task.taskId;
  const sessionId = acpDispatch.task.sessionId;
  assert.equal(sessionId, "acp-sess-1");
  assert.equal(clientCreateCount, 1);

  // First read permission pauses -> approve via UI -> then edit permission pauses
  let firstPause = null;
  for (let i = 0; i < 60; i += 1) {
    const res = await hub.getOrUpdateResult({ task_id: taskId });
    if (res.task.status === "input_required") {
      firstPause = res.task;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(firstPause, "ACP task should pause on first session/request_permission under prompt_all");
  const req1Id = firstPause.inputRequests?.acp_permission?.requestId;
  assert.ok(req1Id);
  const approveRead = await fetch(`${uiOrigin}/api/ui/sessions/permission`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `antigravity:${sessionId}`, taskId, requestId: req1Id, optionId: "allow_once" }),
  });
  assert.equal(approveRead.status, 200);

  // Wait until edit permission pause becomes input_required
  let pausedTask = null;
  for (let i = 0; i < 60; i += 1) {
    const res = await hub.getOrUpdateResult({ task_id: taskId });
    if (res.task.status === "input_required" && res.task.inputRequests?.acp_permission?.kind === "edit") {
      pausedTask = res.task;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(pausedTask, "ACP task should pause on edit session/request_permission");
  assert.equal(pausedTask.inputRequests?.acp_permission?.kind, "edit");

  // Verify /api/ui/sessions exposes pendingPermission + live folded detail before approval
  const detailKey = encodeURIComponent(`antigravity:${sessionId}`);
  const listingRes = await (await fetch(`${uiOrigin}/api/ui/sessions`)).json();
  assert.ok(Array.isArray(listingRes.sessions));
  assert.ok(listingRes.engines.some((e) => e.engine === "kimi" && typeof e.acpSupported === "boolean"));

  const detailRes1 = await (await fetch(`${uiOrigin}/api/ui/sessions?detail=${detailKey}`)).json();
  const sessBefore = detailRes1.session;
  assert.ok(sessBefore);
  assert.equal(sessBefore.status, "waiting");
  assert.equal(sessBefore.pendingPermission?.kind, "edit");
  assert.ok(Array.isArray(sessBefore.pendingPermission?.options) && sessBefore.pendingPermission.options.length >= 2);

  // Approve via /api/ui/sessions/permission endpoint
  const permHttp = await fetch(`${uiOrigin}/api/ui/sessions/permission`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: `antigravity:${sessionId}`,
      taskId,
      requestId: sessBefore.pendingPermission.requestId,
      optionId: "allow_once",
    }),
  });
  assert.equal(permHttp.status, 200);
  const permJson = await permHttp.json();
  assert.equal(permJson.ok, true);

  // Approve the third permission request (terminal execute) under prompt_all so turn completes
  for (let i = 0; i < 60; i += 1) {
    const res = await hub.getOrUpdateResult({ task_id: taskId });
    if (res.task.status === "completed") break;
    if (res.task.status === "input_required" && res.task.inputRequests?.acp_permission?.kind === "execute") {
      await fetch(`${uiOrigin}/api/ui/sessions/permission`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: `antigravity:${sessionId}`,
          taskId,
          requestId: res.task.inputRequests.acp_permission.requestId,
          optionId: "allow_once",
        }),
      });
    }
    await new Promise((r) => setTimeout(r, 40));
  }

  // Wait for completion
  let completed = null;
  for (let i = 0; i < 60; i += 1) {
    const res = await hub.getOrUpdateResult({ task_id: taskId });
    if (res.task.status === "completed") {
      completed = res.task;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(completed, "Approved ACP task should complete");
  assert.match(completed.result?.summary || "", /approved=true/);
  assert.equal(await readFile(path.join(workDir, "sample.txt"), "utf8"), "updated line\n");

  // Verify /api/ui/sessions timeline renders thought + diff + assistant cleanly (slim payload + lazy step fetch)
  const detailRes2 = await (await fetch(`${uiOrigin}/api/ui/sessions?detail=${detailKey}`)).json();
  const sessAfter = detailRes2.session;
  assert.ok(sessAfter);
  const processGroup = sessAfter.timeline.find((item) => item.kind === "process_group");
  assert.ok(processGroup, "Timeline should fold ACP thoughts & tool calls into process_group");
  const editStep = processGroup.steps.find((st) => st.stepKind === "tool" && st.isDiff);
  assert.ok(editStep, "Timeline should include ACP edit step metadata");
  assert.equal(editStep.hasDetail, true);
  assert.equal(editStep.inputPreview, undefined, "Initial timeline should omit heavy inputPreview");
  const lazyStepRes = await (
    await fetch(`${uiOrigin}/api/ui/sessions?detail=${detailKey}&step=${encodeURIComponent(editStep.stepId)}`)
  ).json();
  assert.equal(lazyStepRes.ok, true);
  assert.match(lazyStepRes.step.inputPreview, /\+updated line/);
  const assistantMsg = sessAfter.timeline.find((item) => item.kind === "assistant");
  assert.ok(assistantMsg && /Turn1 complete/.test(assistantMsg.text));

  // Verify pooled reuse across /ui follow-up turn (zero second spawn!)
  const followUpRes = await fetch(`${uiOrigin}/api/ui/sessions/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `antigravity:${sessionId}`, prompt: "Second turn check" }),
  });
  assert.equal(followUpRes.status, 200);
  const followUpJson = await followUpRes.json();
  assert.equal(followUpJson.ok, true);
  assert.equal(followUpJson.transport, "acp");
  const turn2TaskId = followUpJson.task.taskId;
  let completed2 = null;
  for (let i = 0; i < 60; i += 1) {
    const res = await hub.getOrUpdateResult({ task_id: turn2TaskId });
    if (res.task.status === "completed") {
      completed2 = res.task;
      break;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(completed2);
  assert.match(completed2.result?.summary || "", /FollowUp turn #2: Second turn check/);
  assert.equal(clientCreateCount, 1, "Follow-up turn on same ACP session should reuse pooled client");

  // Verify SSE stream pushed live session updates
  const joinedSse = sseChunks.join("");
  assert.match(joinedSse, /"type":"sessions_updated"|"type":"task_updated"/);

  sseAbort.abort();
  await readSsePump;
});

test("AgentHub supports agent_notify approval and agent_result cancel on ACP tasks", async (t) => {
  const dir = await makeTempWorkspace(t);
  const workDir = path.join(dir, "proj");
  const home = path.join(dir, "home");
  await mkdir(workDir, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(path.join(workDir, "sample.txt"), "orig\n", "utf8");

  const mockAgentPath = path.join(dir, "mock-acp-agent.mjs");
  await writeFile(mockAgentPath, buildMockAcpAgentScript(), "utf8");

  const cfg = createRuntimeConfig({
    cwd: workDir,
    env: {
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      LOCAL_CONTROL_ROOTS: workDir,
    },
  });

  let mockMode = "full";
  const hub = createAgentHub({
    baseDir: cfg.state.artifactDir,
    defaultCwd: workDir,
    getAllowedRoots: () => [workDir],
    homeDir: home,
    config: cfg,
    acpClientFactory: (opts) =>
      createAcpClient({
        ...opts,
        command: mockAgentPath,
        args: [],
        env: { ...process.env, MOCK_ACP_MODE: mockMode },
      }),
  });
  t.after(async () => {
    await hub.close();
  });

  // 1. Dispatch via kimi with zero-glue ACP adapter (default safe policy: read/edit auto-allowed, non-safe execute prompts!)
  // Deny execute via agent_notify and verify terminal execution is blocked while edit succeeded cleanly
  const dispatched = await hub.dispatchTask({
    engine: "kimi",
    prompt: "Need permission then deny via agent_notify",
    cwd: workDir,
    from_agent: "coordinator",
  });
  assert.equal(dispatched.transport, "acp");
  const t1 = dispatched.task.taskId;

  let waiting = false;
  for (let i = 0; i < 60; i += 1) {
    const r = await hub.getOrUpdateResult({ task_id: t1 });
    if (r.task.status === "input_required") {
      assert.equal(r.task.inputRequests?.acp_permission?.kind, "execute");
      waiting = true;
      break;
    }
    await new Promise((r2) => setTimeout(r2, 40));
  }
  assert.equal(waiting, true);

  const deniedRes = await hub.notifyOrInbox({
    to_agent: `kimi:${dispatched.task.sessionId}`,
    task_id: t1,
    message: "deny",
    from_agent: "coordinator",
  });
  assert.equal(deniedRes.ok, true);
  assert.equal(deniedRes.transport, "acp");
  assert.equal(deniedRes.resumed, true);

  let done1 = null;
  for (let i = 0; i < 60; i += 1) {
    const r = await hub.getOrUpdateResult({ task_id: t1 });
    if (r.task.status === "completed") {
      done1 = r.task;
      break;
    }
    await new Promise((r2) => setTimeout(r2, 40));
  }
  assert.ok(done1);
  assert.match(done1.result?.summary || "", /term=exec-denied/);
  assert.equal(await readFile(path.join(workDir, "sample.txt"), "utf8"), "updated line\n");

  // 2. Cancel via agent_result(action="cancel") -> sends session/cancel
  mockMode = "cancel_wait";
  const cTask = await hub.dispatchTask({
    engine: "qwen-code",
    prompt: "Wait so we can cancel",
    cwd: workDir,
    new_session: true,
    from_agent: "coordinator",
  });
  const cancelled = await hub.getOrUpdateResult({
    task_id: cTask.task.taskId,
    action: "cancel",
    message: "Abort",
  });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.task.status, "cancelled");
});

test("Factory Droid ACP registry, shell output dialect, elicitation cancel, autonomy policy, and resume-first fallback", async (t) => {
  const dir = await makeTempWorkspace(t);
  const workDir = path.join(dir, "proj");
  const home = path.join(dir, "home");
  await mkdir(workDir, { recursive: true });
  await mkdir(path.join(home, "bin"), { recursive: true });

  // 1. detectAcpAgent("droid") resolves command, args, and anti-auto-update acpEnv
  const fakeDroidBin = path.join(home, "bin", os.platform() === "win32" ? "droid.exe" : "droid");
  await writeFile(fakeDroidBin, "mock", "utf8");
  const detected = detectAcpAgent("droid", {
    home,
    env: { DROID_BIN: fakeDroidBin },
    platform: os.platform(),
  });
  assert.equal(detected.engine, "droid");
  assert.equal(detected.acpSupported, true);
  assert.equal(detected.acpBin, fakeDroidBin);
  assert.deepEqual(detected.acpArgs, ["exec", "--output-format", "acp"]);
  assert.equal(detected.acpEnv?.DROID_DISABLE_AUTO_UPDATE, "true");
  assert.equal(detected.acpEnv?.FACTORY_DROID_AUTO_UPDATE_ENABLED, "false");
  assert.match(detected.acpCommand, /exec --output-format acp$/);

  // 2. Droid Execute output dialect parser (ok, silent ok, non-zero exit code)
  assert.deepEqual(parseDroidShellOutput("hello world\n[Process exited with code 0]"), {
    stdout: "hello world",
    exitCode: 0,
  });
  assert.deepEqual(parseDroidShellOutput("Command completed successfully\n[Process exited with code 0]"), {
    stdout: "",
    exitCode: 0,
  });
  assert.deepEqual(
    parseDroidShellOutput("Error: Command failed (exit code: 2)\nsyntax error\n[Process exited with code 2]"),
    {
      stdout: "syntax error",
      exitCode: 2,
    }
  );
  assert.equal(parseDroidShellOutput("plain text without trailer"), null);

  // 3. Mock Droid ACP agent script covering elicitation/create -> -32000, autonomy_level, Execute dedupe, and resume -> load fallback
  const droidMockPath = path.join(dir, "mock-droid-acp.mjs");
  await writeFile(
    droidMockPath,
    `
import readline from "node:readline";
const mode = process.env.MOCK_DROID_MODE || "normal";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextReqId = 500;
const pending = new Map();
const events = [];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
function reqClient(method, params) {
  const id = nextReqId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

const autonomyConfig = {
  id: "autonomy_level",
  name: "Autonomy Level",
  category: "mode",
  type: "select",
  currentValue: "auto-high",
  options: [
    { value: "normal", name: "Auto (Off)" },
    { value: "spec", name: "Spec" },
    { value: "auto-low", name: "Auto (Low)" },
    { value: "auto-medium", name: "Auto (Medium)" },
    { value: "auto-high", name: "Auto (High)" },
  ],
};

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id != null && !msg.method) {
    const p = pending.get(msg.id);
    if (p) {
      pending.delete(msg.id);
      if (msg.error) p.reject(msg.error);
      else p.resolve(msg.result);
    }
    return;
  }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "@factory/cli", title: "Factory Droid", version: "1.33.0" },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, list: {}, close: {} },
        },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    if (mode === "unauth") {
      const elic = await reqClient("elicitation/create", {
        mode: "url",
        message: "Sign in at https://app.factory.ai/device",
        url: "https://app.factory.ai/device",
      });
      if (elic?.action === "cancel") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: "Authentication required" },
        });
      } else {
        send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "authed-sess" } });
      }
      return;
    }
    events.push("new");
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "droid-sess-1", configOptions: [autonomyConfig] },
    });
    return;
  }
  if (msg.method === "session/resume") {
    events.push("resume:" + msg.params.sessionId);
    if (mode === "resume_fallback") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "Session not found in resume" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { configOptions: [autonomyConfig] },
    });
    return;
  }
  if (msg.method === "session/load") {
    events.push("load:" + msg.params.sessionId);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { configOptions: [autonomyConfig] },
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    events.push("set:" + msg.params.configId + "=" + msg.params.value);
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ ...autonomyConfig, currentValue: msg.params.value }] } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    if (mode === "ask") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call", toolCallId: "tc_ask_1", name: "AskUser", title: "Ask User", kind: "other", status: "pending" },
        },
      });
      let answer;
      try {
        answer = await reqClient("elicitation/create", {
          sessionId: sid,
          mode: "form",
          message: "Fast-forward local main first?",
          requestedSchema: {
            type: "object",
            properties: {
              choice: { type: "string", title: "Next step", enum: ["ff", "stop"], enumNames: ["Fast-forward", "Stop"] },
            },
            required: ["choice"],
          },
        });
      } catch (err) {
        answer = { error: String(err && err.message ? err.message : err) };
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer=" + JSON.stringify(answer) } } },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_exec_1",
          name: "Execute",
          title: "Execute",
          kind: "execute",
          status: "completed",
          rawInput: { command: "echo hi && exit 0" },
          content: [
            { type: "content", content: { type: "text", text: "hi\\n[Process exited with code 0]" } },
            { type: "content", content: { type: "text", text: "hi\\n[Process exited with code 0]" } },
          ],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_exec_2",
          name: "Execute",
          title: "Execute",
          kind: "execute",
          status: "completed",
          rawInput: { command: "false" },
          content: [
            {
              type: "content",
              content: { type: "text", text: "Error: Command failed (exit code: 1)\\nbad\\n[Process exited with code 1]" },
            },
          ],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "events=" + events.join(",") + ";env=" + String(process.env.DROID_DISABLE_AUTO_UPDATE) },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    "utf8"
  );

  // 3a. Unauthenticated elicitation/create is auto-cancelled -> -32000 Authentication required
  const unauthClient = createAcpClient({
    command: droidMockPath,
    args: [],
    cwd: workDir,
    env: { ...process.env, MOCK_DROID_MODE: "unauth" },
  });
  t.after(async () => {
    await unauthClient.close().catch(() => {});
  });
  await unauthClient.start();
  await unauthClient.initialize();
  await assert.rejects(
    () => unauthClient.newSession({ cwd: workDir }),
    (err) => err instanceof AcpClientError && err.code === ACP_ERROR_CODES.AUTH_REQUIRED && err.issue === "not_logged_in"
  );
  await unauthClient.close();

  // 3b. AcpTaskManager: autonomy_level default preserved, explicit modeId/policyMode override, Execute dedupe + exitCode, resume-first & fallback
  const cfg = createRuntimeConfig({
    cwd: workDir,
    env: { ALLOW_AGENTS: "1", ALLOW_WRITES: "1", ALLOW_SHELL: "1", LOCAL_CONTROL_ROOTS: workDir },
  });
  let mockDroidMode = "normal";
  const hub = createAgentHub({
    baseDir: cfg.state.artifactDir,
    defaultCwd: workDir,
    getAllowedRoots: () => [workDir],
    homeDir: home,
    config: cfg,
    acpClientFactory: (opts) =>
      createAcpClient({
        ...opts,
        command: droidMockPath,
        args: [],
        env: { ...process.env, ...(opts.env || {}), MOCK_DROID_MODE: mockDroidMode },
      }),
  });
  t.after(async () => {
    await hub.close();
  });

  const waitDone = async (taskId) => {
    for (let i = 0; i < 60; i += 1) {
      const r = await hub.getOrUpdateResult({ task_id: taskId });
      if (r.task.status === "completed" || r.task.status === "failed") return r.task;
      await new Promise((r2) => setTimeout(r2, 30));
    }
    throw new Error(`Timed out waiting for task ${taskId}`);
  };

  // Default policyMode ("default") & empty mode -> must NOT override autonomy_level
  const tDefault = await hub.dispatchTask({
    engine: "droid",
    prompt: "Check default autonomy",
    cwd: workDir,
    from_agent: "tester",
  });
  const doneDefault = await waitDone(tDefault.task.taskId);
  assert.equal(doneDefault.status, "completed");
  assert.match(doneDefault.result?.summary || "", /events=new;env=true/);

  // Verify Droid Execute dedupe + exitCode normalization on timeline
  const tl = hub.acpManager.readTaskTimeline(tDefault.task.taskId);
  const exec1 = tl.items.find((it) => it.kind === "tool" && it.toolCallId === "tc_exec_1");
  const exec2 = tl.items.find((it) => it.kind === "tool" && it.toolCallId === "tc_exec_2");
  assert.equal(exec1?.output, "hi");
  assert.equal(exec1?.exitCode, 0);
  assert.equal(exec1?.status, "completed");
  assert.equal(exec2?.output, "bad");
  assert.equal(exec2?.exitCode, 1);
  assert.equal(exec2?.status, "error");

  // Evict pooled client so subsequent dispatches create fresh processes
  for (const key of [...hub.acpManager.clients.keys()]) {
    await hub.acpManager.evictPoolEntry(key);
  }

  // Explicit modeId="ask" -> maps to autonomy_level="normal"
  const tMode = await hub.dispatchTask({
    engine: "droid",
    prompt: "Check mode override",
    cwd: workDir,
    mode: "ask",
    from_agent: "tester",
  });
  const doneMode = await waitDone(tMode.task.taskId);
  assert.match(doneMode.result?.summary || "", /events=new,set:autonomy_level=normal;/);

  for (const key of [...hub.acpManager.clients.keys()]) {
    await hub.acpManager.evictPoolEntry(key);
  }

  // policyMode="strict" -> maps to autonomy_level="normal"
  const tStrict = await hub.dispatchTask({
    engine: "droid",
    prompt: "Check strict policy",
    cwd: workDir,
    profile: "strict",
    from_agent: "tester",
  });
  const doneStrict = await waitDone(tStrict.task.taskId);
  assert.match(doneStrict.result?.summary || "", /events=new,set:autonomy_level=normal;/);

  for (const key of [...hub.acpManager.clients.keys()]) {
    await hub.acpManager.evictPoolEntry(key);
  }

  // Resume existing session -> prefers session/resume over session/load
  const tResume = await hub.dispatchTask({
    target: "droid:existing-sess-42",
    prompt: "Resume cleanly",
    cwd: workDir,
    from_agent: "tester",
  });
  const doneResume = await waitDone(tResume.task.taskId);
  assert.match(doneResume.result?.summary || "", /events=resume:existing-sess-42;/);

  for (const key of [...hub.acpManager.clients.keys()]) {
    await hub.acpManager.evictPoolEntry(key);
  }

  // When session/resume fails with RESOURCE_NOT_FOUND -> falls back to session/load
  mockDroidMode = "resume_fallback";
  const tFallback = await hub.dispatchTask({
    target: "droid:existing-sess-99",
    prompt: "Fallback to load",
    cwd: workDir,
    from_agent: "tester",
  });
  const doneFallback = await waitDone(tFallback.task.taskId);
  assert.match(doneFallback.result?.summary || "", /events=resume:existing-sess-99,load:existing-sess-99;/);

  // 3c. Form elicitation (Droid AskUser) must pause the task as input_required instead of auto-cancelling,
  // then deliver the board / agent_notify answer back to the agent.
  const waitQuestion = async (taskId) => {
    for (let i = 0; i < 100; i += 1) {
      const task = hub.store.getTask(taskId);
      if (task?.status === "input_required" && hub.acpManager.hasPendingPermission(taskId)) return task;
      if (task && (task.status === "completed" || task.status === "failed" || task.status === "cancelled")) {
        throw new Error(`Task ${taskId} ended (${task.status}) before asking: ${task.statusMessage}`);
      }
      await new Promise((r2) => setTimeout(r2, 30));
    }
    throw new Error(`Timed out waiting for question on ${taskId}`);
  };
  const askRuns = [
    { reply: { optionId: "answer_0" }, expect: /answer=\{"action":"accept","content":\{"choice":"ff"\}\}/ },
    { reply: { message: "Stop" }, expect: /answer=\{"action":"accept","content":\{"choice":"stop"\}\}/ },
    { reply: { optionId: "elicitation_decline" }, expect: /answer=\{"action":"decline"\}/ },
  ];
  mockDroidMode = "ask";
  for (const run of askRuns) {
    for (const key of [...hub.acpManager.clients.keys()]) {
      await hub.acpManager.evictPoolEntry(key);
    }
    const tAsk = await hub.dispatchTask({ engine: "droid", prompt: "Ask me first", cwd: workDir, from_agent: "tester" });
    const waiting = await waitQuestion(tAsk.task.taskId);
    const perm = waiting.inputRequests?.acp_permission;
    assert.equal(perm?.kind, "question");
    assert.equal(perm?.title, "Fast-forward local main first?");
    assert.equal(perm?.questions?.[0]?.key, "choice");
    assert.deepEqual(perm?.questions?.[0]?.choices.map((c) => c.label), ["Fast-forward", "Stop"]);
    assert.deepEqual(perm?.options.map((o) => o.optionId), ["answer_0", "answer_1", "elicitation_decline"]);
    // Required answer missing -> rejected without resolving the pending question
    assert.equal(hub.acpManager.respondToPermission({ taskId: tAsk.task.taskId, answers: {} }).ok, false);
    assert.equal(hub.acpManager.hasPendingPermission(tAsk.task.taskId), true);
    const res = hub.acpManager.respondToPermission({ taskId: tAsk.task.taskId, ...run.reply });
    assert.equal(res.ok, true, res.error);
    const done = await waitDone(tAsk.task.taskId);
    assert.equal(done.status, "completed");
    assert.match(done.result?.summary || "", run.expect);
  }
});
