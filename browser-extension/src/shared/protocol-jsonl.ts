export type ParsedCallStatus = "streaming" | "complete";

export interface ParsedToolCall {
  callId: string;
  toolName: string;
  description: string;
  args: Record<string, unknown>;
  status: ParsedCallStatus;
  signature: string;
  rawLineCount: number;
}

export interface JsonlParseResult {
  calls: ParsedToolCall[];
  hasProtocolLines: boolean;
  warnings: string[];
}

const DIRTY_PREFIX_RE =
  /^(?:(?:jsonl|json|ndjson|text|plaintext|code)\s*)?(?:copy\s*code|copy|复制代码|复制)\s*/i;

const FENCE_LINE_RE = /^`{3,}(?:jsonl|json|ndjson)?\s*$/i;

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(",")}}`;
}

export function computeSignature(toolName: string, args: Record<string, unknown>): string {
  const input = `${toolName}:${canonicalJson(args)}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function stripLeadingUiNoise(line: string): string {
  let out = line.trim();
  // Strip repeated header/button noise such as "jsonlCopy code" or "json复制代码"
  for (let i = 0; i < 3; i += 1) {
    const next = out.replace(DIRTY_PREFIX_RE, "").trim();
    if (next === out) break;
    out = next;
  }
  return out;
}

function extractJsonObjectCandidate(rawLine: string): string | null {
  const cleaned = stripLeadingUiNoise(rawLine);
  if (!cleaned || FENCE_LINE_RE.test(cleaned)) return null;
  if (cleaned.startsWith("{")) return cleaned;
  const typeIdx = cleaned.search(/\{\s*"type"\s*:/);
  if (typeIdx >= 0) {
    return cleaned.slice(typeIdx).trim();
  }
  return null;
}

function normalizeCallId(raw: unknown, fallbackIndex: number): string {
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  return String(fallbackIndex);
}

export function parseJsonlToolCalls(rawText: string): JsonlParseResult {
  const text = String(rawText || "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const callsById = new Map<string, ParsedToolCall>();
  const orderedIds: string[] = [];
  const openStack: string[] = [];
  const warnings: string[] = [];
  let hasProtocolLines = false;
  let seq = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const candidate = extractJsonObjectCandidate(lines[idx]);
    if (!candidate) continue;

    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(candidate);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      obj = parsed as Record<string, unknown>;
    } catch {
      if (/"type"\s*:\s*"(?:function_call_start|description|parameter|function_call_end)"/.test(candidate)) {
        warnings.push(`Line ${idx + 1}: invalid JSON`);
      }
      continue;
    }

    const type = typeof obj.type === "string" ? obj.type.trim() : "";
    if (!type) continue;

    if (type === "function_call_start") {
      const toolName = typeof obj.name === "string" ? obj.name.trim() : "";
      if (!toolName) {
        warnings.push(`Line ${idx + 1}: function_call_start missing name`);
        continue;
      }
      hasProtocolLines = true;
      seq += 1;
      const callId = normalizeCallId(obj.call_id, seq);
      const entry: ParsedToolCall = {
        callId,
        toolName,
        description: "",
        args: {},
        status: "streaming",
        signature: computeSignature(toolName, {}),
        rawLineCount: 1,
      };
      callsById.set(callId, entry);
      if (!orderedIds.includes(callId)) orderedIds.push(callId);
      openStack.push(callId);
      continue;
    }

    const resolveTarget = (): ParsedToolCall | null => {
      if (obj.call_id !== undefined && obj.call_id !== null && String(obj.call_id).trim()) {
        const id = String(obj.call_id).trim();
        const found = callsById.get(id);
        if (found) return found;
      }
      for (let i = openStack.length - 1; i >= 0; i -= 1) {
        const found = callsById.get(openStack[i]);
        if (found && found.status === "streaming") return found;
      }
      return null;
    };

    if (type === "description") {
      const target = resolveTarget();
      if (!target) continue;
      hasProtocolLines = true;
      if (typeof obj.text === "string") {
        target.description = target.description ? `${target.description}\n${obj.text}` : obj.text;
      }
      target.rawLineCount += 1;
      continue;
    }

    if (type === "parameter") {
      const target = resolveTarget();
      if (!target) continue;
      const key = typeof obj.key === "string" ? obj.key.trim() : "";
      if (!key) {
        warnings.push(`Line ${idx + 1}: parameter missing key`);
        continue;
      }
      hasProtocolLines = true;
      target.args[key] = obj.value;
      target.signature = computeSignature(target.toolName, target.args);
      target.rawLineCount += 1;
      continue;
    }

    if (type === "function_call_end") {
      const target = resolveTarget();
      if (!target) continue;
      hasProtocolLines = true;
      target.status = "complete";
      target.signature = computeSignature(target.toolName, target.args);
      target.rawLineCount += 1;
      const stackIdx = openStack.lastIndexOf(target.callId);
      if (stackIdx >= 0) openStack.splice(stackIdx, 1);
    }
  }

  const calls = orderedIds
    .map((id) => callsById.get(id))
    .filter((item): item is ParsedToolCall => Boolean(item));

  return { calls, hasProtocolLines, warnings };
}

export function isFunctionResultText(text: string): boolean {
  return /<function_result\b[^>]*>/i.test(String(text || ""));
}

export function formatFunctionResult(params: {
  callId: string;
  toolName: string;
  ok: boolean;
  text: string;
}): string {
  const safeCallId = String(params.callId || "1").replace(/"/g, "&quot;");
  const safeTool = String(params.toolName || "unknown").replace(/"/g, "&quot;");
  const status = params.ok ? "ok" : "error";
  const body = String(params.text || "").trimEnd();
  return `<function_result call_id="${safeCallId}" tool="${safeTool}" status="${status}">\n${body}\n</function_result>`;
}
