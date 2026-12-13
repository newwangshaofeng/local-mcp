import { BridgeConfig, McpToolSummary } from "./types.js";

export const LOCAL_META_TOOL_NAME = "get_tool_schema";
const MAX_WORKSPACE_INSTRUCTIONS_CHARS = 4000;

function formatCompactParams(schema: Record<string, unknown> | undefined): string {
  if (!schema || typeof schema !== "object") return "";
  const properties =
    schema.properties && typeof schema.properties === "object"
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const keys = Object.keys(properties);
  if (keys.length === 0) return "";
  const formatted = keys.slice(0, 6).map((key) => {
    const prop = properties[key];
    const isArray = prop?.type === "array";
    const suffix = isArray ? "[]" : "";
    return required.has(key) ? `${key}${suffix}` : `${key}${suffix}?`;
  });
  if (keys.length > 6) formatted.push("...");
  return formatted.join(", ");
}

function summarizeDescription(desc: string): string {
  const singleLine = String(desc || "")
    .replace(/\s+/g, " ")
    .trim();
  if (singleLine.length <= 140) return singleLine;
  return `${singleLine.slice(0, 137)}...`;
}

export function getEnabledTools(tools: McpToolSummary[], disabledTools: string[] = []): McpToolSummary[] {
  const disabled = new Set(disabledTools.map((t) => String(t || "").trim()));
  return tools.filter((tool) => !disabled.has(tool.name));
}

export function buildSystemInstructions(
  tools: McpToolSummary[],
  serverInstructions: string,
  config: Pick<BridgeConfig, "promptMode" | "disabledTools">
): string {
  const enabledTools = getEnabledTools(tools, config.disabledTools);
  const lines: string[] = [
    "[LocalMCP Tools — provided by user's local browser extension]",
    "You have access to real tools on the user's machine via LocalMCP.",
    "To invoke a tool, output a raw ```jsonl code block in the exact format below, then STOP immediately and wait for `<function_result>`. Never fabricate tool outputs.",
    "Independent calls may share one message using incrementing `call_id` (1, 2, ...). Dependent calls must wait for the next turn.",
    "",
    "CALL FORMAT:",
    "```jsonl",
    '{"type": "function_call_start", "name": "TOOL_NAME", "call_id": 1}',
    '{"type": "description", "text": "one-line purpose"}',
    '{"type": "parameter", "key": "PARAM_NAME", "value": "VALUE"}',
    '{"type": "function_call_end", "call_id": 1}',
    "```",
    'Use valid JSON literals for objects/arrays/booleans/numbers. Call `get_tool_schema` with `{"names": ["..."]}` whenever you need full parameter schemas.',
    "",
    "AVAILABLE TOOLS:",
  ];

  if (config.promptMode === "full") {
    for (const tool of enabledTools) {
      lines.push(`- ${tool.name} — ${summarizeDescription(tool.description)}`);
      lines.push(`  schema: ${JSON.stringify(tool.inputSchema || { type: "object", properties: {} })}`);
    }
  } else {
    for (const tool of enabledTools) {
      const params = formatCompactParams(tool.inputSchema);
      const sig = params ? `${tool.name} (${params})` : `${tool.name} ()`;
      lines.push(`- ${sig} — ${summarizeDescription(tool.description)}`);
    }
  }

  lines.push(
    "- get_tool_schema (names: string[]) — [Local meta-tool] Fetch full JSON Schema for specified tools"
  );

  const trimmedInstructions = String(serverInstructions || "").trim();
  if (trimmedInstructions) {
    lines.push("", "WORKSPACE INSTRUCTIONS (from LocalMCP):");
    if (trimmedInstructions.length <= MAX_WORKSPACE_INSTRUCTIONS_CHARS) {
      lines.push(trimmedInstructions);
    } else {
      lines.push(trimmedInstructions.slice(0, MAX_WORKSPACE_INSTRUCTIONS_CHARS));
      lines.push(
        `... [truncated ${trimmedInstructions.length - MAX_WORKSPACE_INSTRUCTIONS_CHARS} chars from LocalMCP workspace instructions]`
      );
    }
  }

  return lines.join("\n");
}

export function executeLocalGetToolSchema(
  args: Record<string, unknown>,
  tools: McpToolSummary[],
  disabledTools: string[] = []
): { ok: boolean; isError: boolean; text: string } {
  const rawNames = Array.isArray(args?.names)
    ? args.names
    : typeof args?.name === "string"
      ? [args.name]
      : [];
  const requested = Array.from(
    new Set(rawNames.map((item) => String(item || "").trim()).filter(Boolean))
  );

  if (requested.length === 0) {
    return {
      ok: false,
      isError: true,
      text: 'Invalid arguments: provide {"names": ["tool_name", ...]} with at least one tool name.',
    };
  }

  const disabled = new Set(disabledTools.map((t) => String(t || "").trim()));
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const schemas: Record<string, unknown> = {};
  const unknown: string[] = [];
  const disabledRequested: string[] = [];

  for (const name of requested) {
    if (name === LOCAL_META_TOOL_NAME) {
      schemas[name] = {
        description: "Fetch full JSON Schema for specified LocalMCP tools.",
        inputSchema: {
          type: "object",
          properties: {
            names: { type: "array", items: { type: "string" } },
          },
          required: ["names"],
        },
        annotations: { readOnlyHint: true },
      };
      continue;
    }
    if (disabled.has(name)) {
      disabledRequested.push(name);
      continue;
    }
    const found = toolMap.get(name);
    if (!found) {
      unknown.push(name);
      continue;
    }
    schemas[name] = {
      description: found.description,
      inputSchema: found.inputSchema,
      ...(found.annotations ? { annotations: found.annotations } : {}),
    };
  }

  const payload: Record<string, unknown> = { schemas };
  if (disabledRequested.length > 0) payload.disabled = disabledRequested;
  if (unknown.length > 0) payload.unknown = unknown;

  const hasFound = Object.keys(schemas).length > 0;
  return {
    ok: hasFound,
    isError: !hasFound,
    text: JSON.stringify(payload, null, 2),
  };
}
