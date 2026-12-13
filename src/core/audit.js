import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { appendLog, boundExistingLog } from "./bounded-log.js";
import { sanitizeCallSummaryFields } from "./call-summary.js";

const BATCH_AUDIT_OPS = ["read", "write", "edit", "stat", "list"];
const CALL_KINDS = new Set(["read", "write", "exec", "gui", "dispatch", "other"]);
const MAX_LIVE_CALLS = 200;

// Whitelist-only batch summary: counts and flags, never paths or file content.
function sanitizeBatchSummary(batch) {
  if (!batch || typeof batch !== "object") return undefined;
  const count = (value) => (Number.isFinite(Number(value)) ? Math.max(0, Math.trunc(Number(value))) : 0);
  const ops = {};
  for (const op of BATCH_AUDIT_OPS) ops[op] = count(batch.ops?.[op]);
  return {
    total: count(batch.total),
    ops,
    succeeded: count(batch.succeeded),
    failed: count(batch.failed),
    skipped: count(batch.skipped),
    dryRun: Boolean(batch.dryRun),
    access: batch.access === "write" ? "write" : "read",
    truncated: Boolean(batch.truncated),
  };
}

// Whitelist-only call-board fields: id/phase/startedAt/kind/exitCode plus redacted, size-capped summaries.
// Only records carrying a call id (MCP tool calls) get these fields; other audit entries keep the legacy shape.
function sanitizeCallFields(entry) {
  const out = {};
  if (typeof entry.id !== "string" || !/^call_[A-Za-z0-9_-]{4,64}$/.test(entry.id)) return out;
  out.id = entry.id;
  if (entry.phase === "start" || entry.phase === "end") out.phase = entry.phase;
  if (typeof entry.startedAt === "string" && !Number.isNaN(Date.parse(entry.startedAt))) out.startedAt = entry.startedAt;
  if (typeof entry.kind === "string" && CALL_KINDS.has(entry.kind)) out.kind = entry.kind;
  if (Number.isInteger(entry.exitCode)) out.exitCode = entry.exitCode;
  return { ...out, ...sanitizeCallSummaryFields(entry) };
}

function auditFields({ time, tool, ok, authKind, durationMs, caller, batch, ...rest }) {
  const safeBatch = sanitizeBatchSummary(batch);
  return {
    time,
    tool,
    ok,
    authKind,
    durationMs,
    ...(caller ? { caller } : {}),
    ...(safeBatch ? { batch: safeBatch } : {}),
    ...sanitizeCallFields(rest),
  };
}

export function createAuditLogger({ auditDir, maxMemoryEvents = 2000 }) {
  const actionsFile = path.join(auditDir, "actions.jsonl");
  const memoryEvents = [];
  const liveCalls = new Map();
  const sseClients = new Set();
  const listeners = new Set();

  mkdirSync(auditDir, { recursive: true });
  boundExistingLog(actionsFile);

  if (existsSync(actionsFile) || existsSync(actionsFile + ".1")) {
    try {
      const lines = [actionsFile + ".1", actionsFile]
        .filter((file) => existsSync(file))
        .flatMap((file) => readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean));
      for (const line of lines.slice(-maxMemoryEvents)) {
        try {
          memoryEvents.push(auditFields(JSON.parse(line)));
        } catch {}
      }
    } catch {}
  }

  function broadcast(record) {
    for (const fn of listeners) {
      try {
        fn(record);
      } catch {}
    }
    if (sseClients.size === 0) return;
    const payload = `data: ${JSON.stringify(record)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function pushToMemory(record) {
    memoryEvents.push(record);
    if (memoryEvents.length > maxMemoryEvents) {
      memoryEvents.splice(0, memoryEvents.length - maxMemoryEvents);
    }
    broadcast(record);
  }

  let lastAuditWriteErrAt = 0;

  async function record(entry) {
    const safeEntry = auditFields({
      time: new Date().toISOString(),
      ...entry,
    });
    if (safeEntry.phase === "start") {
      // Start events are live-only: never persisted, never counted as a finished call.
      start(entry);
      return;
    }
    if (safeEntry.id) liveCalls.delete(safeEntry.id);
    try {
      appendLog(actionsFile, `${JSON.stringify(safeEntry)}\n`, { wholeRecord: true });
    } catch (err) {
      const now = Date.now();
      if (now - lastAuditWriteErrAt > 30000) {
        lastAuditWriteErrAt = now;
        console.error("[local-mcp] Failed to write audit log:", err instanceof Error ? err.message : String(err));
      }
    }
    pushToMemory(safeEntry);
  }

  /** Mark a tool call as in flight (call board "running" column). Synchronous and never throws. */
  function start(entry) {
    try {
      const safeEntry = auditFields({ time: new Date().toISOString(), ...entry, phase: "start" });
      if (!safeEntry.id) return;
      liveCalls.set(safeEntry.id, safeEntry);
      if (liveCalls.size > MAX_LIVE_CALLS) {
        const oldest = liveCalls.keys().next().value;
        liveCalls.delete(oldest);
      }
      broadcast(safeEntry);
    } catch {}
  }

  function addSseClient(res) {
    sseClients.add(res);
  }

  function removeSseClient(res) {
    sseClients.delete(res);
  }

  function onEvent(fn) {
    if (typeof fn !== "function") return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function recent(limit = 100) {
    return memoryEvents.slice(-Math.max(1, limit));
  }

  function all() {
    return memoryEvents.slice();
  }

  function live() {
    return Array.from(liveCalls.values());
  }

  return {
    record,
    start,
    addSseClient,
    removeSseClient,
    onEvent,
    recent,
    all,
    live,
    actionsFile,
    maxMemoryEvents,
  };
}
