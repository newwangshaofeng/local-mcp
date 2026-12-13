// Call Board query layer: turns the flat audit stream (finished calls + in-flight starts) into
// client sessions → inferred prompt groups → rounds → calls. Grouping is computed at query time
// so thresholds can evolve without rewriting stored records (see docs/mcp-call-board/DESIGN.md §3).

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { toolKind, truncateChars } from "../core/call-summary.js";

export const DEFAULT_PROMPT_GAP_MS = 90_000;
export const DEFAULT_ROUND_GAP_MS = 2_000;
export const CALL_BOARD_COLUMNS = ["waiting", "running", "completed", "failed"];
const MAX_GROUPS = 200;
const MAX_COLUMN_CARDS = 200;
// Quiet tools that rarely say anything about the user's intent; skipped when inferring a title.
const LOW_SIGNAL_TOOLS = new Set([
  "computer_status",
  "agent_list",
  "agent_project",
  "agent_register",
  "agent_result",
  "agent_notify",
  "get_cursor_position",
  "take_screenshot",
  "desktop_inspect",
  "list_directory",
  "self_update",
]);

function toMs(iso) {
  const ms = Date.parse(String(iso || ""));
  return Number.isFinite(ms) ? ms : NaN;
}

/** Split `clientName:sessionId` (resolveCaller format); unknown callers share one bucket. */
export function parseCaller(caller) {
  const raw = String(caller || "").trim();
  if (!raw) return { caller: "unknown", client: "Unknown", session: "" };
  const idx = raw.lastIndexOf(":");
  if (idx <= 0) return { caller: raw, client: raw, session: "" };
  return { caller: raw, client: raw.slice(0, idx).trim() || "Unknown", session: raw.slice(idx + 1).trim() };
}

function isMcpCallRecord(rec) {
  if (!rec || typeof rec !== "object") return false;
  const tool = String(rec.tool || "");
  if (!tool || tool.startsWith("ui_")) return false;
  return true;
}

/**
 * Normalize finished audit records and live start events into call objects.
 * Legacy records (pre call-board) have no id/startedAt: derive them from time - durationMs.
 */
export function normalizeCalls(records = [], liveRecords = [], { now = Date.now() } = {}) {
  const byId = new Map();
  const calls = [];
  let legacyIdx = 0;
  for (const rec of records) {
    if (!isMcpCallRecord(rec) || rec.phase === "start") continue;
    const endMs = toMs(rec.time);
    if (!Number.isFinite(endMs)) continue;
    const durationMs = Math.max(0, Number(rec.durationMs) || 0);
    const startMs = Number.isFinite(toMs(rec.startedAt)) ? toMs(rec.startedAt) : endMs - durationMs;
    const id = rec.id || `legacy_${endMs.toString(36)}_${(legacyIdx++).toString(36)}`;
    const exitCode = Number.isInteger(rec.exitCode) ? rec.exitCode : undefined;
    const failed = rec.ok === false || (exitCode !== undefined && exitCode !== 0);
    const call = {
      id,
      tool: String(rec.tool),
      kind: rec.kind || toolKind(rec.tool),
      status: failed ? "failed" : "completed",
      ok: rec.ok !== false,
      startMs,
      endMs,
      durationMs,
      startedAt: new Date(startMs).toISOString(),
      endedAt: new Date(endMs).toISOString(),
      authKind: rec.authKind || "",
      ...parseCaller(rec.caller),
      argsSummary: rec.argsSummary || "",
      resultSummary: rec.resultSummary || "",
      outTail: rec.outTail || "",
      cwd: rec.cwd || "",
      taskId: rec.taskId || "",
      ...(exitCode !== undefined ? { exitCode } : {}),
      legacy: !rec.id,
    };
    byId.set(id, call);
    calls.push(call);
  }
  for (const rec of liveRecords) {
    if (!isMcpCallRecord(rec) || !rec.id || byId.has(rec.id)) continue;
    const startMs = Number.isFinite(toMs(rec.startedAt)) ? toMs(rec.startedAt) : toMs(rec.time);
    if (!Number.isFinite(startMs)) continue;
    const call = {
      id: rec.id,
      tool: String(rec.tool),
      kind: rec.kind || toolKind(rec.tool),
      status: "running",
      ok: true,
      startMs,
      endMs: Infinity,
      durationMs: Math.max(0, now - startMs),
      startedAt: new Date(startMs).toISOString(),
      endedAt: "",
      authKind: rec.authKind || "",
      ...parseCaller(rec.caller),
      argsSummary: rec.argsSummary || "",
      resultSummary: "",
      outTail: "",
      cwd: rec.cwd || "",
      taskId: "",
      legacy: false,
    };
    byId.set(call.id, call);
    calls.push(call);
  }
  calls.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return calls;
}

/** Title inferred from the most informative call. Never claims to be the prompt text. */
const PROBE_COMMAND_RE =
  /^(?:git(?:\s+-C\s+(?:"[^"]*"|\S+))?\s+(?:status|log|branch|diff|show|rev-parse|remote|worktree\s+list|fetch)\b|ls\b|dir\b|pwd\b|cd\b|cat\b|type\b|echo\b|where(?:\.exe)?\b|which\b|get-childitem\b|get-content\b|get-item\b|get-location\b|test-path\b|(?:node|npm|pnpm|cargo|python|git)\s+(?:-v|--version)\b)/i;

function isProbeCall(call) {
  if (call.kind !== "exec") return false;
  return PROBE_COMMAND_RE.test(String(call.argsSummary || "").trim());
}

export function inferGroupTitle(calls = []) {
  const informative = calls.filter((c) => !LOW_SIGNAL_TOOLS.has(c.tool) && c.argsSummary);
  const pick =
    informative.find((c) => c.tool === "agent_dispatch") ||
    informative.find((c) => (c.kind === "exec" || c.kind === "write") && !isProbeCall(c)) ||
    informative.find((c) => !isProbeCall(c)) ||
    informative[0] ||
    calls.find((c) => !LOW_SIGNAL_TOOLS.has(c.tool)) ||
    calls[0];
  if (!pick) return "";
  const summary = String(pick.argsSummary || "").trim();
  if (!summary) return pick.tool;
  if (pick.tool === "agent_dispatch") return truncateChars(summary.replace(/^(?:(?:target|engine)=\S+ · )+/, ""), 80);
  if (/^(read_file|write_file|edit_file|list_directory)$/.test(pick.tool)) {
    const first = summary.split(" · ")[0];
    const base = first.split(/[\\/]/).filter(Boolean).pop() || first;
    return truncateChars(`${pick.tool} ${base}`, 80);
  }
  return truncateChars(summary.split(" ⏎ ")[0], 80);
}

function mostCommon(values) {
  const counts = new Map();
  for (const v of values) if (v) counts.set(v, (counts.get(v) || 0) + 1);
  let best = "";
  let bestN = 0;
  for (const [v, n] of counts) {
    if (n > bestN) {
      best = v;
      bestN = n;
    }
  }
  return best;
}

/**
 * Group calls (sorted by start) per caller into prompt groups and rounds.
 * - New prompt group when (this start − latest end so far) > gapMs. A still-running call has
 *   end = Infinity, so long commands never split a group.
 * - Same round when started < roundGapMs after the previous call's start AND while some call of
 *   the current round was still running (parallel fan-out). Otherwise a new round begins.
 */
export function groupCalls(calls = [], { gapMs = DEFAULT_PROMPT_GAP_MS, roundGapMs = DEFAULT_ROUND_GAP_MS, now = Date.now() } = {}) {
  const bySession = new Map();
  for (const call of calls) {
    if (!bySession.has(call.caller)) bySession.set(call.caller, []);
    bySession.get(call.caller).push(call);
  }
  const groups = [];
  for (const [caller, list] of bySession) {
    list.sort((a, b) => a.startMs - b.startMs);
    let group = null;
    let lastEnd = -Infinity;
    let round = null;
    let roundMaxEnd = -Infinity;
    let prevStart = -Infinity;
    for (const call of list) {
      if (!group || call.startMs - lastEnd > gapMs) {
        group = { caller, client: call.client, session: call.session, rounds: [], calls: [] };
        groups.push(group);
        round = null;
        roundMaxEnd = -Infinity;
        prevStart = -Infinity;
        lastEnd = -Infinity;
      }
      const parallel = round && call.startMs - prevStart < roundGapMs && call.startMs < roundMaxEnd;
      if (!parallel) {
        round = { index: group.rounds.length + 1, calls: [] };
        group.rounds.push(round);
        roundMaxEnd = -Infinity;
      }
      round.calls.push(call);
      group.calls.push(call);
      call.round = round.index;
      roundMaxEnd = Math.max(roundMaxEnd, call.endMs);
      lastEnd = Math.max(lastEnd, call.endMs);
      prevStart = call.startMs;
    }
  }
  for (const g of groups) finalizeGroup(g, now);
  groups.sort((a, b) => b.lastActivityMs - a.lastActivityMs);
  return groups;
}

function finalizeGroup(g, now) {
  const first = g.calls[0];
  const startMs = first.startMs;
  const running = g.calls.filter((c) => c.status === "running").length;
  const failed = g.calls.filter((c) => c.status === "failed").length;
  const finiteEnds = g.calls.map((c) => c.endMs).filter(Number.isFinite);
  const endMs = running ? now : finiteEnds.length ? Math.max(...finiteEnds) : startMs;
  g.id = `grp_${first.id}`;
  g.title = inferGroupTitle(g.calls);
  g.titleInferred = true;
  g.status = running ? "running" : failed ? "failed" : "completed";
  g.runningCount = running;
  g.failedCount = failed;
  g.callCount = g.calls.length;
  g.roundCount = g.rounds.length;
  g.startedAt = new Date(startMs).toISOString();
  g.lastActivityMs = running ? now : endMs;
  g.lastActivityAt = new Date(g.lastActivityMs).toISOString();
  g.durationMs = Math.max(0, endMs - startMs);
  g.cwd = mostCommon(g.calls.map((c) => c.cwd));
  g.tools = Array.from(new Set(g.calls.map((c) => c.tool)));
  for (const c of g.calls) {
    c.groupId = g.id;
    c.groupTitle = g.title;
  }
  for (const r of g.rounds) {
    r.startedAt = new Date(r.calls[0].startMs).toISOString();
    r.parallel = r.calls.length > 1;
    r.status = r.calls.some((c) => c.status === "running") ? "running" : r.calls.some((c) => c.status === "failed") ? "failed" : "completed";
  }
}

function startOfLocalDay(now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function resolveSince(since, now) {
  const raw = String(since ?? "").trim().toLowerCase();
  if (raw === "all") return -Infinity;
  if (!raw || raw === "today") return startOfLocalDay(now);
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : startOfLocalDay(now);
}

function matchesFilters(call, { client, tool, status, q, cwd }) {
  if (client && client !== "all" && call.client.toLowerCase() !== client.toLowerCase()) return false;
  if (tool && tool !== "all" && call.tool !== tool) return false;
  if (status && status !== "all") {
    const col = callColumn(call);
    if (col !== status && call.status !== status) return false;
  }
  if (cwd && cwd !== "all" && String(call.cwd || "").toLowerCase() !== cwd.toLowerCase()) return false;
  if (q) {
    const needle = q.toLowerCase();
    const hay = [call.tool, call.argsSummary, call.resultSummary, call.cwd, call.client, call.session, call.groupTitle, call.taskId, call.id]
      .join("\n")
      .toLowerCase();
    if (!hay.includes(needle)) return false;
  }
  return true;
}

/** Board column. "waiting" holds agent_dispatch calls whose derived task now needs input. */
export function callColumn(call) {
  if (call.waiting) return "waiting";
  if (call.status === "running") return "running";
  if (call.status === "failed") return "failed";
  return "completed";
}

function publicCall(c) {
  const { startMs: _s, endMs: _e, ...rest } = c;
  return { ...rest, column: callColumn(c) };
}

function publicGroup(g, calls) {
  const callIds = new Set(calls.map((c) => c.id));
  return {
    id: g.id,
    caller: g.caller,
    client: g.client,
    session: g.session,
    title: g.title,
    titleInferred: true,
    status: g.status,
    runningCount: g.runningCount,
    failedCount: g.failedCount,
    callCount: g.callCount,
    roundCount: g.roundCount,
    matchedCount: calls.length,
    startedAt: g.startedAt,
    lastActivityAt: g.lastActivityAt,
    durationMs: g.durationMs,
    cwd: g.cwd,
    tools: g.tools,
    rounds: g.rounds
      .map((r) => ({
        index: r.index,
        startedAt: r.startedAt,
        parallel: r.parallel,
        status: r.status,
        calls: r.calls.filter((c) => callIds.has(c.id)).map(publicCall),
      }))
      .filter((r) => r.calls.length > 0),
  };
}

/**
 * Build the whole board payload from raw audit records.
 * @param {object} opts
 * @param {Array} opts.records finished audit records
 * @param {Array} opts.live in-flight start records
 * @param {(taskId:string)=>object|null} [opts.lookupTask] resolves agent_dispatch tasks (for the waiting column)
 */
export function buildCallBoard({
  records = [],
  live = [],
  lookupTask,
  client = "",
  tool = "",
  status = "",
  q = "",
  cwd = "",
  since = "",
  gapMs = DEFAULT_PROMPT_GAP_MS,
  roundGapMs = DEFAULT_ROUND_GAP_MS,
  now = Date.now(),
  summariesEnabled = true,
} = {}) {
  const sinceMs = resolveSince(since, now);
  const allCalls = normalizeCalls(records, live, { now }).filter((c) => c.status === "running" || c.endMs >= sinceMs);
  if (typeof lookupTask === "function") {
    for (const c of allCalls) {
      if (c.tool !== "agent_dispatch" || !c.taskId) continue;
      try {
        const task = lookupTask(c.taskId);
        if (task?.status) {
          c.taskStatus = String(task.status);
          if (task.status === "input_required") c.waiting = true;
        }
      } catch {}
    }
  }
  const groups = groupCalls(allCalls, { gapMs, roundGapMs, now });
  const filters = { client: String(client || ""), tool: String(tool || ""), status: String(status || ""), q: String(q || "").trim(), cwd: String(cwd || "") };
  const matched = allCalls.filter((c) => matchesFilters(c, filters));
  const matchedByGroup = new Map();
  for (const c of matched) {
    if (!matchedByGroup.has(c.groupId)) matchedByGroup.set(c.groupId, []);
    matchedByGroup.get(c.groupId).push(c);
  }
  const outGroups = groups
    .filter((g) => matchedByGroup.has(g.id))
    .slice(0, MAX_GROUPS)
    .map((g) => publicGroup(g, matchedByGroup.get(g.id)));

  const columns = Object.fromEntries(CALL_BOARD_COLUMNS.map((id) => [id, []]));
  for (const c of matched.slice().sort((a, b) => b.startMs - a.startMs)) {
    const col = callColumn(c);
    if (columns[col].length < MAX_COLUMN_CARDS) columns[col].push(publicCall(c));
  }
  const counts = Object.fromEntries(CALL_BOARD_COLUMNS.map((id) => [id, matched.filter((c) => callColumn(c) === id).length]));

  const finished = allCalls.filter((c) => c.status !== "running");
  const okCount = finished.filter((c) => c.status === "completed").length;
  const avgDurationMs = finished.length ? Math.round(finished.reduce((a, c) => a + c.durationMs, 0) / finished.length) : 0;
  const activeWindowMs = 10 * 60_000;
  const activeGroups = groups.filter((g) => g.status === "running" || now - g.lastActivityMs < activeWindowMs);
  const stats = {
    totalCalls: allCalls.length,
    successRate: finished.length ? okCount / finished.length : null,
    avgDurationMs,
    running: allCalls.filter((c) => c.status === "running").length,
    waiting: allCalls.filter((c) => c.waiting).length,
    activeSessions: new Set(activeGroups.map((g) => g.caller)).size,
    activeClients: new Set(activeGroups.map((g) => g.client)).size,
    sessions: new Set(allCalls.map((c) => c.caller)).size,
    groups: groups.length,
  };
  const facet = (fn) => {
    const m = new Map();
    for (const c of allCalls) {
      const key = fn(c);
      if (key) m.set(key, (m.get(key) || 0) + 1);
    }
    return Array.from(m, ([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  };
  return {
    ok: true,
    generatedAt: new Date(now).toISOString(),
    since: Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : "all",
    gapMs,
    roundGapMs,
    summariesEnabled,
    stats,
    counts,
    groups: outGroups,
    columns,
    facets: {
      clients: facet((c) => c.client),
      tools: facet((c) => c.tool),
      cwds: facet((c) => c.cwd),
    },
  };
}

/** Single call detail with its group context. */
export function findCallDetail({ records = [], live = [], id, lookupTask, gapMs = DEFAULT_PROMPT_GAP_MS, roundGapMs = DEFAULT_ROUND_GAP_MS, now = Date.now() } = {}) {
  const cleanId = String(id || "").trim();
  if (!cleanId) return null;
  const calls = normalizeCalls(records, live, { now });
  const target = calls.find((c) => c.id === cleanId);
  if (!target) return null;
  const sessionCalls = calls.filter((c) => c.caller === target.caller);
  const groups = groupCalls(sessionCalls, { gapMs, roundGapMs, now });
  const group = groups.find((g) => g.calls.some((c) => c.id === cleanId));
  if (target.tool === "agent_dispatch" && target.taskId && typeof lookupTask === "function") {
    try {
      const task = lookupTask(target.taskId);
      if (task?.status) {
        target.taskStatus = String(task.status);
        if (task.status === "input_required") target.waiting = true;
      }
    } catch {}
  }
  return {
    ok: true,
    call: publicCall(target),
    group: group
      ? { id: group.id, title: group.title, titleInferred: true, roundCount: group.roundCount, callCount: group.callCount, status: group.status, startedAt: group.startedAt, cwd: group.cwd }
      : null,
  };
}

/** Read persisted audit records (rotated + current), oldest first. Used when the backend is offline. */
export function readAuditRecordsFromDisk(auditDir, { limit = 2000 } = {}) {
  const file = path.join(String(auditDir || ""), "actions.jsonl");
  const lines = [];
  for (const f of [`${file}.1`, file]) {
    if (!existsSync(f)) continue;
    try {
      lines.push(...readFileSync(f, "utf8").split(/\r?\n/).filter(Boolean));
    } catch {}
  }
  const out = [];
  for (const line of lines.slice(-Math.max(1, limit))) {
    try {
      out.push(JSON.parse(line));
    } catch {}
  }
  return out;
}

export function listDiskCalls({ auditDir, ...query } = {}) {
  return { ...buildCallBoard({ records: readAuditRecordsFromDisk(auditDir), live: [], ...query }), liveConnected: false };
}

export function readDiskCallDetail({ auditDir, id } = {}) {
  return findCallDetail({ records: readAuditRecordsFromDisk(auditDir), live: [], id });
}

export function createCallBoardService({ audit, agentHub, config } = {}) {
  const lookupTask = (taskId) => agentHub?.store?.getTask?.(taskId) || null;
  const records = () => (typeof audit?.all === "function" ? audit.all() : audit?.recent?.(2000) || []);
  const live = () => (typeof audit?.live === "function" ? audit.live() : []);
  const gap = (raw) => {
    const n = Number(raw);
    return Number.isFinite(n) && n >= 5_000 && n <= 3_600_000 ? n : DEFAULT_PROMPT_GAP_MS;
  };
  return {
    listCalls(query = {}) {
      return {
        ...buildCallBoard({
          records: records(),
          live: live(),
          lookupTask,
          ...query,
          gapMs: gap(query.gapMs),
          summariesEnabled: config?.state?.auditCallSummaries !== false,
        }),
        liveConnected: true,
      };
    },
    getCall(id, query = {}) {
      return findCallDetail({ records: records(), live: live(), id, lookupTask, gapMs: gap(query.gapMs) });
    },
  };
}
