// Whitelist-based, redacted, truncated per-call summaries for the Call Board.
// Never stores file contents, secrets, or full tool output — only short, human-readable digests.

export const CALL_SUMMARY_MAX_BYTES = 2048;
const ARGS_MAX_CHARS = 200;
const RESULT_MAX_CHARS = 240;
const OUT_TAIL_LINES = 5;
const OUT_TAIL_MAX_CHARS = 600;
const CWD_MAX_CHARS = 260;

const SECRET_KEY_RE = /(secret|token|passw(or)?d|passwd|authorization|api[-_]?key|cookie|control_pin|credential|private[-_]?key|session[-_]?key)/i;

const SECRET_VALUE_PATTERNS = [
  // key=value / key: value / --key value forms for secret-ish names
  [/((?:secret[-_]?key|x-secret-key|secret|token|access[-_]?token|refresh[-_]?token|api[-_]?key|apikey|password|passwd|pwd|control[-_]?pin|client[-_]?secret)\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s&"',;]+)/gi, "$1[REDACTED]"],
  [/(--?(?:secret[-_]?key|secret|token|api[-_]?key|password|passwd|pin|client[-_]?secret)[\s=]+)("[^"]*"|'[^']*'|\S+)/gi, "$1[REDACTED]"],
  [/(authorization\s*[:=]\s*)(bearer|basic|token)?\s*("[^"]*"|'[^']*'|[^\s"',;]+)/gi, "$1[REDACTED]"],
  [/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]"],
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g, "$1-[REDACTED]"],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, "gh_[REDACTED]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, "xox-[REDACTED]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "AKIA[REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g, "[REDACTED_JWT]"],
  [/(https?:\/\/)[^\s/:@]+:[^\s/@]+@/gi, "$1[REDACTED]@"],
];

const READ_TOOLS = new Set([
  "computer_status",
  "code_diagnostics",
  "list_directory",
  "read_file",
  "search_files",
  "take_screenshot",
  "get_cursor_position",
  "desktop_inspect",
  "agent_list",
]);
const WRITE_TOOLS = new Set(["write_file", "edit_file", "apply_patch", "transfer_file", "self_update"]);
const EXEC_TOOLS = new Set(["run_shell", "run_command", "run_powershell", "run_applescript", "open_target", "expose_port"]);
const GUI_TOOLS = new Set(["desktop_act", "move_mouse", "mouse_click", "press_keys", "type_text"]);
const DISPATCH_TOOLS = new Set(["agent_dispatch", "agent_notify", "agent_result", "agent_register", "agent_project"]);

/** Coarse capability class shown as a chip on call cards. */
export function toolKind(toolName, args) {
  const name = String(toolName || "");
  if (name === "batch_files") {
    const ops = Array.isArray(args?.operations) ? args.operations : [];
    return ops.some((op) => op && (op.op === "write" || op.op === "edit")) ? "write" : "read";
  }
  if (READ_TOOLS.has(name)) return "read";
  if (WRITE_TOOLS.has(name)) return "write";
  if (EXEC_TOOLS.has(name)) return "exec";
  if (GUI_TOOLS.has(name)) return "gui";
  if (DISPATCH_TOOLS.has(name)) return "dispatch";
  return "other";
}

export function redactSecrets(value) {
  let text = String(value ?? "");
  for (const [re, rep] of SECRET_VALUE_PATTERNS) text = text.replace(re, rep);
  return text;
}

export function truncateChars(value, max) {
  const str = String(value ?? "");
  if (str.length <= max) return str;
  return `${str.slice(0, Math.max(0, max - 1))}…`;
}

function oneLine(value) {
  return String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\s*\n\s*/g, " ⏎ ")
    .replace(/[\t ]+/g, " ")
    .trim();
}

function clean(value, max) {
  return truncateChars(redactSecrets(oneLine(value)), max);
}

function byteLength(str) {
  return Buffer.byteLength(String(str ?? ""), "utf8");
}

function clampBytes(str, maxBytes) {
  let out = String(str ?? "");
  if (byteLength(out) <= maxBytes) return out;
  while (out.length > 0 && byteLength(out) > maxBytes - 3) out = out.slice(0, Math.floor(out.length * 0.9));
  return `${out}…`;
}

function str(value) {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}

function formatBytes(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num < 0) return "";
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(1)} MB`;
}

/** Safe JSON preview: drops secret-ish keys and long string values (likely file contents). */
function safeJsonPreview(args, max = ARGS_MAX_CHARS) {
  if (!args || typeof args !== "object") return "";
  const seen = new WeakSet();
  const walk = (val, depth) => {
    if (val === null || typeof val !== "object") {
      if (typeof val === "string") return val.length > 120 ? `${val.slice(0, 60)}…(${val.length} chars)` : val;
      return val;
    }
    if (seen.has(val) || depth > 3) return "…";
    seen.add(val);
    if (Array.isArray(val)) return val.slice(0, 6).map((v) => walk(v, depth + 1));
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (SECRET_KEY_RE.test(k)) continue;
      out[k] = walk(v, depth + 1);
    }
    return out;
  };
  try {
    return clean(JSON.stringify(walk(args, 0)), max);
  } catch {
    return "";
  }
}

function pickCwd(toolName, args) {
  const raw = str(args?.cwd || args?.workdir || "");
  if (raw) return truncateChars(redactSecrets(raw), CWD_MAX_CHARS);
  return "";
}

/** Start-time summary derived from arguments only. */
export function summarizeCallArgs(toolName, args = {}) {
  const name = String(toolName || "");
  const a = args && typeof args === "object" ? args : {};
  let summary = "";
  switch (name) {
    case "run_shell":
    case "run_powershell":
    case "run_applescript":
      summary = clean(a.command ?? a.script ?? "", ARGS_MAX_CHARS);
      break;
    case "run_command":
      summary = clean(Array.isArray(a.command) ? a.command.map((p) => (/\s/.test(String(p)) ? JSON.stringify(String(p)) : String(p))).join(" ") : a.command, ARGS_MAX_CHARS);
      break;
    case "read_file":
    case "list_directory":
    case "write_file":
    case "edit_file": {
      const parts = [str(a.path)];
      if (name === "write_file" && a.mode) parts.push(`mode=${a.mode}`);
      if (name === "list_directory" && a.depth) parts.push(`depth=${a.depth}`);
      if (name === "read_file" && (a.startLine || a.offset)) parts.push(`from=${a.startLine || a.offset}`);
      if (name === "edit_file" && Array.isArray(a.edits)) parts.push(`edits=${a.edits.length}`);
      if (a.dryRun) parts.push("dryRun");
      summary = clean(parts.filter(Boolean).join(" · "), ARGS_MAX_CHARS);
      break;
    }
    case "search_files": {
      const parts = [];
      if (a.pattern) parts.push(`pattern=${a.pattern}`);
      if (a.query) parts.push(`query=${a.query}`);
      if (a.path) parts.push(`path=${a.path}`);
      if (Array.isArray(a.extensions) && a.extensions.length) parts.push(`ext=${a.extensions.join(",")}`);
      summary = clean(parts.join(" · "), ARGS_MAX_CHARS);
      break;
    }
    case "apply_patch": {
      const patch = str(a.patch);
      const files = [];
      for (const m of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) files.push(m[1].trim());
      if (files.length === 0) for (const m of patch.matchAll(/^\+\+\+ (?:b\/)?(.+)$/gm)) if (m[1].trim() !== "/dev/null") files.push(m[1].trim());
      summary = clean(`${files.length} file(s)${files.length ? `: ${files.slice(0, 4).join(", ")}${files.length > 4 ? " …" : ""}` : ""}${a.dryRun ? " · dryRun" : ""}`, ARGS_MAX_CHARS);
      break;
    }
    case "batch_files": {
      const ops = Array.isArray(a.operations) ? a.operations : [];
      const counts = {};
      for (const op of ops) {
        const key = String(op?.op || "?");
        counts[key] = (counts[key] || 0) + 1;
      }
      summary = clean(`${ops.length} ops · ${Object.entries(counts).map(([k, v]) => `${k}×${v}`).join(" ")}${a.dryRun ? " · dryRun" : ""}`, ARGS_MAX_CHARS);
      break;
    }
    case "transfer_file":
      summary = clean([a.action, a.path, a.destination ? `→ ${a.destination}` : ""].filter(Boolean).join(" "), ARGS_MAX_CHARS);
      break;
    case "agent_dispatch": {
      const parts = [];
      if (a.target) parts.push(`target=${a.target}`);
      if (a.engine) parts.push(`engine=${a.engine}`);
      if (a.title) parts.push(a.title);
      else if (a.prompt) parts.push(truncateChars(oneLine(a.prompt), 80));
      summary = clean(parts.join(" · "), ARGS_MAX_CHARS);
      break;
    }
    case "agent_result":
    case "agent_notify":
      summary = clean([a.action, a.task_id, a.to_agent, a.title].filter(Boolean).join(" · "), ARGS_MAX_CHARS);
      break;
    case "open_target":
      summary = clean(a.target, ARGS_MAX_CHARS);
      break;
    case "expose_port":
      summary = clean([a.action, a.mode, a.port].filter((v) => v !== undefined && v !== "").join(" · "), ARGS_MAX_CHARS);
      break;
    case "type_text":
      summary = `${str(a.text).length} chars`;
      break;
    case "press_keys":
      summary = clean(Array.isArray(a.keys) ? a.keys.join("+") : "", ARGS_MAX_CHARS);
      break;
    case "move_mouse":
    case "mouse_click":
      summary = clean(`(${a.x}, ${a.y})${a.button ? ` ${a.button}` : ""}${a.clicks > 1 ? ` ×${a.clicks}` : ""}`, ARGS_MAX_CHARS);
      break;
    case "desktop_act":
      summary = clean(a.tool || "", ARGS_MAX_CHARS);
      break;
    case "desktop_inspect":
    case "self_update":
      summary = clean(a.action || "", ARGS_MAX_CHARS);
      break;
    case "take_screenshot":
    case "computer_status":
    case "get_cursor_position":
      summary = "";
      break;
    default:
      summary = safeJsonPreview(a);
  }
  return { argsSummary: summary, cwd: pickCwd(name, a), kind: toolKind(name, a) };
}

function parseStructured(result) {
  if (!result || typeof result !== "object") return null;
  if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  const text = result.content?.find?.((c) => c?.type === "text")?.text;
  if (typeof text === "string" && /^\s*[{[]/.test(text)) {
    try {
      return JSON.parse(text);
    } catch {}
  }
  return null;
}

function firstText(result) {
  const text = result?.content?.find?.((c) => c?.type === "text")?.text;
  return typeof text === "string" ? text : "";
}

function tailLines(text, n = OUT_TAIL_LINES) {
  const lines = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    .split("\n")
    .filter((line) => line.trim() !== "");
  return lines.slice(-n).map((line) => truncateChars(line, 160)).join("\n");
}

function countLines(text) {
  const s = String(text ?? "");
  return s ? s.split(/\r?\n/).length : 0;
}

function diffStats(diff) {
  let added = 0;
  let removed = 0;
  for (const line of String(diff ?? "").split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  return { added, removed };
}

/** End-time summary derived from the tool result (never stores raw content). */
export function summarizeCallResult(toolName, args = {}, result = undefined, { error } = {}) {
  const name = String(toolName || "");
  const out = { resultSummary: "", outTail: "", exitCode: undefined, taskId: "" };
  if (error) {
    out.resultSummary = clean(`error · ${error instanceof Error ? error.message : String(error)}`, RESULT_MAX_CHARS);
    return out;
  }
  if (!result) return out;
  const sc = parseStructured(result) || {};
  if (result.isError) {
    const msg = sc.error || firstText(result) || "error";
    out.resultSummary = clean(`error · ${msg}`, RESULT_MAX_CHARS);
    if (Number.isFinite(sc.exitCode)) out.exitCode = sc.exitCode;
    return out;
  }
  switch (name) {
    case "run_shell":
    case "run_powershell":
    case "run_command":
    case "run_applescript": {
      const exitCode = Number.isFinite(sc.exitCode) ? sc.exitCode : undefined;
      out.exitCode = exitCode;
      const stdoutText = str(sc.stdout?.text ?? sc.stdout);
      const stderrText = str(sc.stderr?.text ?? sc.stderr);
      const parts = [`exit ${exitCode ?? "?"}`];
      if (sc.timedOut) parts.push("timed out");
      const lastOut = tailLines(stdoutText, 1) || tailLines(stderrText, 1);
      if (lastOut) parts.push(lastOut);
      out.resultSummary = clean(parts.join(" · "), RESULT_MAX_CHARS);
      const tail = [tailLines(stdoutText), stderrText.trim() ? tailLines(stderrText) : ""].filter(Boolean).join("\n");
      out.outTail = truncateChars(redactSecrets(tail), OUT_TAIL_MAX_CHARS);
      break;
    }
    case "read_file": {
      const parts = [];
      if (Number.isFinite(sc.bytesRead)) parts.push(`read ${formatBytes(sc.bytesRead)}`);
      if (Number.isFinite(sc.size)) parts.push(`size ${formatBytes(sc.size)}`);
      if (sc.truncated || sc.eof === false) parts.push("partial");
      out.resultSummary = parts.join(" · ") || "read";
      break;
    }
    case "list_directory": {
      const count = Number.isFinite(sc.count) ? sc.count : Array.isArray(sc.entries) ? sc.entries.length : 0;
      out.resultSummary = `${count} entries${sc.hasMore || sc.truncated ? " (more)" : ""}`;
      break;
    }
    case "search_files": {
      const count = Number.isFinite(sc.count) ? sc.count : Array.isArray(sc.matches) ? sc.matches.length : 0;
      out.resultSummary = `${count} matches${sc.hasMore || sc.truncated ? " (more)" : ""}${sc.engine ? ` · ${sc.engine}` : ""}`;
      break;
    }
    case "write_file":
      out.resultSummary = clean(
        [Number.isFinite(sc.bytesWritten) ? `wrote ${formatBytes(sc.bytesWritten)}` : "written", sc.mode, Number.isFinite(sc.totalSize) ? `total ${formatBytes(sc.totalSize)}` : "", Number.isFinite(countLines(args?.content)) && args?.content ? `+${countLines(args.content)} lines` : ""]
          .filter(Boolean)
          .join(" · "),
        RESULT_MAX_CHARS
      );
      break;
    case "edit_file": {
      const { added, removed } = diffStats(sc.diff);
      const parts = [];
      if (Number.isFinite(sc.replacements)) parts.push(`${sc.replacements} replacement(s)`);
      parts.push(`+${added} −${removed}`);
      if (sc.dryRun) parts.push("dryRun");
      out.resultSummary = parts.join(" · ");
      break;
    }
    case "apply_patch": {
      const files = Array.isArray(sc.files) ? sc.files : [];
      let added = 0;
      let removed = 0;
      for (const f of files) {
        added += Number(f?.linesAdded) || 0;
        removed += Number(f?.linesRemoved) || 0;
      }
      out.resultSummary = `${files.length} file(s) · +${added} −${removed}${sc.dryRun ? " · dryRun" : ""}`;
      break;
    }
    case "batch_files": {
      const ok = Number(sc.succeeded) || 0;
      const failed = Number(sc.failed) || 0;
      const skipped = Number(sc.skipped) || 0;
      out.resultSummary = `ok ${ok} · failed ${failed} · skipped ${skipped}`;
      break;
    }
    case "agent_dispatch": {
      const task = sc.task || {};
      out.taskId = truncateChars(str(task.taskId), 64);
      out.resultSummary = clean([task.taskId, task.status, sc.delivery].filter(Boolean).join(" · ") || "dispatched", RESULT_MAX_CHARS);
      break;
    }
    case "agent_result": {
      const task = sc.task || {};
      out.taskId = truncateChars(str(task.taskId || args?.task_id), 64);
      out.resultSummary = clean([task.status, task.statusMessage].filter(Boolean).join(" · ") || "ok", RESULT_MAX_CHARS);
      break;
    }
    case "computer_status":
      out.resultSummary = clean([sc.name, sc.version ? `v${sc.version}` : "", Number.isFinite(sc.mcpRuntime?.toolCount) ? `${sc.mcpRuntime.toolCount} tools` : ""].filter(Boolean).join(" · "), RESULT_MAX_CHARS);
      break;
    case "take_screenshot":
      out.resultSummary = "screenshot captured";
      break;
    default: {
      if (sc && Object.keys(sc).length) {
        const keys = Object.keys(sc).filter((k) => !SECRET_KEY_RE.test(k) && k !== "content");
        const preview = {};
        for (const k of keys.slice(0, 8)) {
          const v = sc[k];
          if (v === null || ["string", "number", "boolean"].includes(typeof v)) preview[k] = typeof v === "string" ? truncateChars(v, 60) : v;
        }
        out.resultSummary = clean(JSON.stringify(preview), RESULT_MAX_CHARS);
      } else {
        out.resultSummary = clean(firstText(result), RESULT_MAX_CHARS);
      }
    }
  }
  return out;
}

/** Final defensive pass used by the audit whitelist: redact + clamp each summary field and the total. */
export function sanitizeCallSummaryFields(entry = {}) {
  const fields = {};
  if (typeof entry.argsSummary === "string" && entry.argsSummary) fields.argsSummary = truncateChars(redactSecrets(entry.argsSummary), ARGS_MAX_CHARS + 40);
  if (typeof entry.resultSummary === "string" && entry.resultSummary) fields.resultSummary = truncateChars(redactSecrets(entry.resultSummary), RESULT_MAX_CHARS + 40);
  if (typeof entry.outTail === "string" && entry.outTail) fields.outTail = truncateChars(redactSecrets(entry.outTail), OUT_TAIL_MAX_CHARS);
  if (typeof entry.cwd === "string" && entry.cwd) fields.cwd = truncateChars(redactSecrets(entry.cwd), CWD_MAX_CHARS);
  if (typeof entry.taskId === "string" && /^[\w.:-]{1,64}$/.test(entry.taskId)) fields.taskId = entry.taskId;
  let total = Object.values(fields).reduce((acc, v) => acc + byteLength(v), 0);
  if (total > CALL_SUMMARY_MAX_BYTES && fields.outTail) {
    const budget = Math.max(0, CALL_SUMMARY_MAX_BYTES - (total - byteLength(fields.outTail)));
    fields.outTail = clampBytes(fields.outTail, budget);
    total = Object.values(fields).reduce((acc, v) => acc + byteLength(v), 0);
  }
  for (const key of ["resultSummary", "argsSummary", "cwd"]) {
    if (total <= CALL_SUMMARY_MAX_BYTES || !fields[key]) continue;
    const budget = Math.max(16, CALL_SUMMARY_MAX_BYTES - (total - byteLength(fields[key])));
    fields[key] = clampBytes(fields[key], budget);
    total = Object.values(fields).reduce((acc, v) => acc + byteLength(v), 0);
  }
  return fields;
}
