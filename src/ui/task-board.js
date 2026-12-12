import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { isPidAlive } from "../agents/process-utils.js";
import { AgentStore, sanitizeSensitiveText, TERMINAL_TASK_STATUSES } from "../agents/store.js";
import { normalizeToolStep } from "./tool-normalizer.js";

export const TASK_BOARD_COLUMNS = ["queued", "working", "input_required", "completed", "failed"];
const DEFAULT_TERMINAL_LIMIT = 20;
const MAX_TASK_SCAN = 500;
export const PROGRESS_CARD_MAX_ENTRIES = 12;
export const PROGRESS_CARD_TERMINAL_ENTRIES = 3;
const TODO_CONTENT_MAX_CHARS = 120;

const TODO_STATUS_MAP = new Map([
  ["completed", "completed"],
  ["done", "completed"],
  ["x", "completed"],
  ["in_progress", "in_progress"],
  ["in-progress", "in_progress"],
  ["running", "in_progress"],
  ["active", "in_progress"],
  ["/", "in_progress"],
  ["pending", "pending"],
  ["todo", "pending"],
  ["planned", "pending"],
  ["queued", "pending"],
  ["cancelled", "cancelled"],
  ["canceled", "cancelled"],
  ["skipped", "cancelled"],
]);

export function normalizeTodoStatus(raw) {
  const key = String(raw ?? "").trim().toLowerCase();
  return TODO_STATUS_MAP.get(key) || "pending";
}

export function normalizePlanEntries(rawEntries) {
  if (!Array.isArray(rawEntries)) return [];
  const out = [];
  for (const e of rawEntries) {
    const raw = e?.content || e?.title || e?.step || e?.text || "";
    const content = sanitizeSensitiveText(String(raw)).trim().slice(0, TODO_CONTENT_MAX_CHARS);
    if (!content) continue;
    out.push({ index: out.length, content, status: normalizeTodoStatus(e?.status) });
  }
  return out;
}

function readJsonSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function resolveGitBranchFast(cwd) {
  const startDir = String(cwd || "").trim();
  if (!startDir) return "";
  let cur = startDir;
  for (let depth = 0; depth < 6; depth += 1) {
    const gitEntry = path.join(cur, ".git");
    if (existsSync(gitEntry)) {
      try {
        const st = statSync(gitEntry);
        let headPath = "";
        if (st.isDirectory()) {
          headPath = path.join(gitEntry, "HEAD");
        } else if (st.isFile()) {
          const content = readFileSync(gitEntry, "utf8").trim();
          const m = content.match(/^gitdir:\s*(.+)$/i);
          if (m) {
            const gitDir = path.resolve(cur, m[1].trim());
            headPath = path.join(gitDir, "HEAD");
          }
        }
        if (headPath && existsSync(headPath)) {
          const headText = readFileSync(headPath, "utf8").trim();
          const refMatch = headText.match(/^ref:\s*refs\/heads\/(.+)$/);
          if (refMatch) return refMatch[1].trim();
          if (/^[0-9a-f]{7,40}$/i.test(headText)) return headText.slice(0, 8);
        }
      } catch {
        return "";
      }
      return "";
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return "";
}

export function formatFromAgentLabel(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  const lower = text.toLowerCase();
  if (lower === "web-ui" || lower === "webui") return "Web UI";
  if (lower === "desktop-ui" || lower === "desktop") return "Desktop";
  if (lower.includes("amazon") && lower.includes("quick")) return "Amazon Quick";
  if (lower === "quick" || lower === "quick-suite") return "Amazon Quick";
  if (lower === "muse") return "Muse";
  if (lower.startsWith("gemini")) return "Gemini";
  if (lower.startsWith("claude")) return "Claude";
  if (lower.startsWith("codex")) return "Codex";
  if (lower.startsWith("droid")) return "Droid";
  if (lower.startsWith("antigravity") || lower.startsWith("ag:")) return "Antigravity";
  return text.length > 28 ? `${text.slice(0, 27)}…` : text;
}

export function mapTaskToBoardColumn(task, { hasLiveRun = false } = {}) {
  const status = String(task?.status || "").trim().toLowerCase();
  if (status === "queued") return "queued";
  if (status === "input_required") return "input_required";
  if (status === "completed") return "completed";
  if (status === "failed" || status === "cancelled") return "failed";
  if (status === "working") {
    const msg = String(task?.statusMessage || "").trim();
    if (!hasLiveRun && !task?.pid && /^queued\b/i.test(msg)) {
      return "queued";
    }
    return "working";
  }
  return "queued";
}

function readPersistedAcpEvents(store, taskId) {
  try {
    const dir = store._taskDir(taskId);
    return readJsonSafe(path.join(dir, "acp-events.json"));
  } catch {
    return null;
  }
}

function normalizePermissionFromTask(task, livePerm = null) {
  const raw = livePerm || task?.inputRequests?.acp_permission || null;
  if (raw && typeof raw === "object") {
    const options = Array.isArray(raw.options)
      ? raw.options
          .filter((o) => o && o.optionId)
          .map((o) => ({
            optionId: String(o.optionId),
            name: String(o.name || o.optionId),
            kind: String(o.kind || ""),
          }))
      : [];
    return {
      requestId: String(raw.requestId || ""),
      title: String(raw.title || task?.statusMessage || "Permission required"),
      kind: String(raw.kind || "other"),
      reason: String(raw.reason || ""),
      locations: Array.isArray(raw.locations) ? raw.locations.map((l) => String(l)).slice(0, 6) : [],
      options,
      ...(Array.isArray(raw.questions) ? { questions: raw.questions } : {}),
    };
  }
  if (task?.status === "input_required" && task?.inputRequests && typeof task.inputRequests === "object") {
    const first = Object.values(task.inputRequests)[0];
    if (first && typeof first === "object") {
      return {
        requestId: "",
        title: String(first.prompt || first.title || task.statusMessage || "Input required"),
        kind: String(first.kind || "message"),
        reason: "",
        locations: [],
        options: [],
      };
    }
  }
  return null;
}

export function extractProgressFromTimeline(acpEvents, { maxEntries = PROGRESS_CARD_MAX_ENTRIES } = {}) {
  if (!acpEvents || !Array.isArray(acpEvents.items)) return null;
  let latestEntries = null;
  for (let i = acpEvents.items.length - 1; i >= 0; i -= 1) {
    const it = acpEvents.items[i];
    if (it?.kind === "plan" && Array.isArray(it.entries) && it.entries.length > 0) {
      latestEntries = it.entries;
      break;
    }
  }
  if (!latestEntries && Array.isArray(acpEvents.plan) && acpEvents.plan.length > 0) {
    latestEntries = acpEvents.plan;
  }
  if (!latestEntries || latestEntries.length === 0) return null;
  const entries = normalizePlanEntries(latestEntries);
  if (entries.length === 0) return null;
  const total = entries.length;
  const done = entries.filter((e) => e.status === "completed").length;
  const active = entries.find((e) => e.status === "in_progress");
  const limit = Math.max(0, Math.floor(Number(maxEntries) || 0));
  const shown = entries.slice(0, limit);
  const progress = {
    done,
    total,
    percent: total > 0 ? Math.round((done / total) * 100) : 0,
    current: active ? { index: active.index, content: active.content } : null,
    entries: shown,
  };
  if (total > shown.length) progress.entriesTruncated = total - shown.length;
  return progress;
}

function extractCurrentActionFromTimeline(acpEvents, task) {
  const items = Array.isArray(acpEvents?.items) ? acpEvents.items : [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const ev = items[i];
    if (!ev) continue;
    if (ev.kind === "tool") {
      const diffObj = ev.diff || (Array.isArray(ev.diffs) ? ev.diffs[0] : null);
      const args = diffObj
        ? { file_path: ev.filePath || diffObj.path || "", old_string: diffObj.oldText ?? "", new_string: diffObj.newText ?? "" }
        : ev.rawInput !== undefined
        ? ev.rawInput
        : ev.input || ev.title || "";
      const step = normalizeToolStep(
        {
          id: ev.toolCallId || "",
          name: diffObj ? "edit_file" : ev.name || "tool",
          arguments: args,
          status: ev.status === "error" ? "error" : ev.status === "running" ? "running" : "ok",
        },
        task?.cwd || ""
      );
      const label = step.summary || ev.title || step.name || "";
      if (label) {
        return {
          text: sanitizeSensitiveText(label).slice(0, 120),
          variant: step.variant || "others",
          stepStatus: ev.status || "running",
        };
      }
    }
    if (ev.kind === "thought" || ev.kind === "thinking") {
      const clean = sanitizeSensitiveText(String(ev.text || "")).replace(/\s+/g, " ").trim();
      if (clean) {
        return { text: clean.slice(0, 120), variant: "thinking", stepStatus: "running" };
      }
    }
    if (ev.kind === "plan" && Array.isArray(ev.entries) && ev.entries.length > 0) {
      const active = ev.entries.find((e) => String(e?.status || "").toLowerCase() === "in_progress") || ev.entries[0];
      const txt = String(active?.content || active?.title || "").trim();
      if (txt) {
        return { text: sanitizeSensitiveText(txt).slice(0, 120), variant: "todo", stepStatus: "running" };
      }
    }
    if (ev.kind === "assistant") {
      const clean = sanitizeSensitiveText(String(ev.text || "")).replace(/\s+/g, " ").trim();
      if (clean) {
        return { text: clean.slice(0, 120), variant: "assistant", stepStatus: "ok" };
      }
    }
  }
  const fallback = sanitizeSensitiveText(String(task?.statusMessage || "")).trim();
  return fallback ? { text: fallback.slice(0, 120), variant: "others", stepStatus: "running" } : null;
}

function deriveTaskTitle(task, acpEvents) {
  const explicit = String(task?.title || "").trim();
  const isGenericDefault =
    !explicit ||
    /^Task\s+for\s+/i.test(explicit) ||
    /^[a-z0-9_-]+\s+task$/i.test(explicit) ||
    explicit === "Follow-up task" ||
    explicit === "新建会话";
  if (!isGenericDefault) return explicit;

  const fromPrompt = String(task?.promptPreview || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (fromPrompt) return fromPrompt.slice(0, 96);

  const firstUser = Array.isArray(acpEvents?.items)
    ? acpEvents.items.find((it) => it?.kind === "user" && String(it.text || "").trim())
    : null;
  if (firstUser) {
    const firstLine = String(firstUser.text)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (firstLine) return sanitizeSensitiveText(firstLine).slice(0, 96);
  }
  return explicit || `${task?.engine || "agent"} task`;
}

function buildTaskCard(task, { acpEvents = null, livePerm = null, hasLiveRun = false, engineOffline = false } = {}) {
  const createdMs = Date.parse(task.createdAt || "") || 0;
  const updatedMs = Date.parse(task.lastUpdatedAt || task.createdAt || "") || createdMs;
  const isTerminal = TERMINAL_TASK_STATUSES.has(task.status);
  const elapsedMs = createdMs > 0 ? Math.max(0, (isTerminal ? updatedMs : Date.now()) - createdMs) : 0;

  const column = mapTaskToBoardColumn(task, { hasLiveRun });
  const pendingPermission = task.status === "input_required" ? normalizePermissionFromTask(task, livePerm) : null;
  const currentAction = column === "working" || column === "queued" ? extractCurrentActionFromTimeline(acpEvents, task) : null;
  const progress = extractProgressFromTimeline(acpEvents, {
    maxEntries: isTerminal ? PROGRESS_CARD_TERMINAL_ENTRIES : PROGRESS_CARD_MAX_ENTRIES,
  });

  const hasPid = typeof task.pid === "number" && task.pid > 0;
  const processAlive = hasPid ? isPidAlive(task.pid) : hasLiveRun;
  let staleWarning = "";
  if (!isTerminal && task.status === "working") {
    if (hasPid && !processAlive && !hasLiveRun) {
      staleWarning = "process_exited";
    } else if (engineOffline && !hasLiveRun && !processAlive) {
      staleWarning = "engine_offline";
    }
  }

  const cwd = String(task.cwd || "").trim();
  const projectName = cwd ? path.basename(cwd.replace(/[\\/]+$/, "")) || cwd : "";
  const resultSummary =
    task.status === "completed"
      ? sanitizeSensitiveText(String(task.result?.summary || task.statusMessage || "")).trim().slice(0, 240)
      : "";
  const errorSummary =
    task.status === "failed" || task.status === "cancelled"
      ? sanitizeSensitiveText(String(task.error?.message || task.statusMessage || "")).trim().slice(0, 240)
      : "";

  const shortId = String(task.taskId || "").replace(/^tsk_/i, "").slice(0, 8);
  const stepCount = Array.isArray(acpEvents?.items)
    ? acpEvents.items.filter((it) => it && (it.kind === "tool" || it.kind === "plan")).length
    : 0;

  return {
    taskId: task.taskId,
    shortId,
    engine: String(task.engine || "custom").toLowerCase(),
    title: deriveTaskTitle(task, acpEvents),
    promptPreview: String(task.promptPreview || "").slice(0, 300),
    status: task.status,
    column,
    statusMessage: String(task.statusMessage || ""),
    createdAt: task.createdAt || "",
    lastUpdatedAt: task.lastUpdatedAt || task.createdAt || "",
    elapsedMs,
    cwd,
    projectName,
    fromAgent: String(task.fromAgent || ""),
    fromAgentLabel: formatFromAgentLabel(task.fromAgent || ""),
    fromSession: String(task.fromSession || ""),
    targetAgent: String(task.targetAgent || ""),
    sessionId: String(task.sessionId || ""),
    sessionKey: task.sessionId ? `${task.engine}:${task.sessionId}` : "",
    transport: String(task.transport || (task.acpProtocolVersion ? "acp" : "")),
    remoteStopSupported: Boolean(task.remoteStopSupported),
    canStop: !isTerminal && (Boolean(task.remoteStopSupported) || hasLiveRun || processAlive),
    pid: hasPid ? task.pid : null,
    processAlive: Boolean(processAlive),
    staleWarning,
    stepCount,
    currentAction,
    progress,
    pendingPermission,
    resultSummary,
    errorSummary,
  };
}

function buildExecutionTimeline(task, acpEvents, outputText = "") {
  const steps = [];
  const cwd = String(task.cwd || "");

  // 1. Dispatch origin event
  steps.push({
    id: `${task.taskId}:dispatch`,
    kind: "dispatch",
    variant: "agent",
    title: "dispatch",
    target: task.engine || "agent",
    summary: deriveTaskTitle(task, acpEvents),
    status: "ok",
    timestamp: task.createdAt || "",
    durationMs: 0,
    exitCode: null,
    inputPreview: task.promptPreview || "",
    outputPreview: "",
    hasDetail: Boolean(task.promptPreview),
  });

  const acpItems = Array.isArray(acpEvents?.items) ? acpEvents.items : [];
  if (acpItems.length > 0) {
    let idx = 0;
    for (const ev of acpItems) {
      if (!ev) continue;
      idx += 1;
      const ts = ev.timestamp || "";
      if (ev.kind === "user") {
        // First user prompt is already represented by dispatch; subsequent user turns appear as follow-ups.
        if (idx === 1 && !steps[0].inputPreview && ev.text) {
          steps[0].inputPreview = sanitizeSensitiveText(String(ev.text)).slice(0, 4000);
          steps[0].hasDetail = true;
          continue;
        }
        if (idx === 1) continue;
        const txt = sanitizeSensitiveText(String(ev.text || "")).trim();
        if (!txt) continue;
        steps.push({
          id: `${task.taskId}:u:${idx}`,
          kind: "user",
          variant: "agent",
          title: "user",
          target: "",
          summary: txt.slice(0, 140),
          status: "ok",
          timestamp: ts,
          durationMs: 0,
          exitCode: null,
          inputPreview: txt.slice(0, 4000),
          outputPreview: "",
          hasDetail: txt.length > 140,
        });
      } else if (ev.kind === "thought" || ev.kind === "thinking") {
        const txt = sanitizeSensitiveText(String(ev.text || "")).trim();
        if (!txt) continue;
        steps.push({
          id: `${task.taskId}:think:${idx}`,
          kind: "thinking",
          variant: "thinking",
          title: "thinking",
          target: "",
          summary: txt.replace(/\s+/g, " ").slice(0, 140),
          status: "ok",
          timestamp: ts,
          durationMs: 0,
          exitCode: null,
          inputPreview: "",
          outputPreview: txt.slice(0, 6000),
          hasDetail: txt.length > 80,
        });
      } else if (ev.kind === "plan" && Array.isArray(ev.entries)) {
        const entries = normalizePlanEntries(ev.entries).map(({ content, status }) => ({ content, status }));
        const done = entries.filter((e) => e.status === "completed").length;
        const planText = entries.map((e, i) => `${i + 1}. [${e.status}] ${e.content}`).join("\n");
        steps.push({
          id: `${task.taskId}:plan:${idx}`,
          kind: "plan",
          variant: "todo",
          title: "plan",
          target: `${done}/${entries.length}`,
          summary: entries[0]?.content ? `${done}/${entries.length} · ${entries[0].content}` : `${done}/${entries.length}`,
          status: "ok",
          timestamp: ts,
          durationMs: 0,
          exitCode: null,
          inputPreview: "",
          outputPreview: planText.slice(0, 4000),
          hasDetail: entries.length > 0,
          planEntries: entries,
        });
      } else if (ev.kind === "tool") {
        const diffObj = ev.diff || (Array.isArray(ev.diffs) ? ev.diffs[0] : null);
        const args = diffObj
          ? {
              file_path: ev.filePath || diffObj.path || "",
              old_string: diffObj.oldText ?? "",
              new_string: diffObj.newText ?? "",
            }
          : ev.rawInput !== undefined
          ? ev.rawInput
          : ev.input || ev.title || "";
        const norm = normalizeToolStep(
          {
            id: ev.toolCallId || `tc_${idx}`,
            name: diffObj ? "edit_file" : ev.name || "tool",
            arguments: args,
            output: ev.output || "",
            ...(typeof ev.exitCode === "number" ? { exitCode: ev.exitCode } : {}),
            status: ev.status === "error" ? "error" : ev.status === "running" ? "running" : "ok",
            isError: ev.status === "error",
            time: ts,
          },
          cwd
        );
        const summary =
          (!diffObj && ev.title && (!norm.summary || norm.summary === norm.name))
            ? sanitizeSensitiveText(String(ev.title)).slice(0, 140)
            : norm.summary || norm.target || norm.name;
        steps.push({
          id: ev.toolCallId || `${task.taskId}:tool:${idx}`,
          kind: "tool",
          variant: norm.variant || "others",
          name: norm.canonicalName || norm.name || ev.name || "tool",
          title: ev.title || norm.name || "tool",
          target: norm.target || "",
          summary,
          status: norm.status || "ok",
          timestamp: ts,
          durationMs: Number(norm.durationMs || 0) || 0,
          exitCode: typeof norm.exitCode === "number" ? norm.exitCode : null,
          inputPreview: String(norm.inputPreview || "").slice(0, 4000),
          outputPreview: String(norm.outputPreview || "").slice(0, 4000),
          hasDetail: Boolean(norm.inputPreview || norm.outputPreview),
        });
      } else if (ev.kind === "assistant") {
        const txt = sanitizeSensitiveText(String(ev.text || "")).trim();
        if (!txt) continue;
        steps.push({
          id: `${task.taskId}:asst:${idx}`,
          kind: "assistant",
          variant: "commentary",
          title: "assistant",
          target: "",
          summary: txt.replace(/\s+/g, " ").slice(0, 140),
          status: "ok",
          timestamp: ts,
          durationMs: 0,
          exitCode: null,
          inputPreview: "",
          outputPreview: txt.slice(0, 6000),
          hasDetail: txt.length > 80,
        });
      }
    }
  } else if (outputText) {
    // Parse lightweight structured markers from output.log for non-ACP CLI tasks
    const lines = outputText.split(/\r?\n/).filter((l) => l.trim());
    let logIdx = 0;
    for (const rawLine of lines.slice(-60)) {
      const mTool = rawLine.match(/^\[tool:([^\]]+)\]\s*(.+)$/);
      const mPerm = rawLine.match(/^\[permission_required\]\s*(.+)$/);
      const mErr = rawLine.match(/^\[error\]\s*(.+)$/);
      if (mTool) {
        logIdx += 1;
        steps.push({
          id: `${task.taskId}:logtool:${logIdx}`,
          kind: "tool",
          variant: mTool[1] === "execute" ? "bash" : mTool[1] === "read" ? "read" : mTool[1] === "edit" ? "edit" : "others",
          name: mTool[1],
          title: mTool[1],
          target: "",
          summary: sanitizeSensitiveText(mTool[2]).slice(0, 140),
          status: /\(error\)\s*$/i.test(mTool[2]) ? "error" : "ok",
          timestamp: "",
          durationMs: 0,
          exitCode: null,
          inputPreview: "",
          outputPreview: "",
          hasDetail: false,
        });
      } else if (mPerm) {
        logIdx += 1;
        steps.push({
          id: `${task.taskId}:logperm:${logIdx}`,
          kind: "permission",
          variant: "ask",
          title: "permission",
          target: "",
          summary: sanitizeSensitiveText(mPerm[1]).slice(0, 140),
          status: "waiting",
          timestamp: "",
          durationMs: 0,
          exitCode: null,
          inputPreview: "",
          outputPreview: "",
          hasDetail: false,
        });
      } else if (mErr) {
        logIdx += 1;
        steps.push({
          id: `${task.taskId}:logerr:${logIdx}`,
          kind: "outcome",
          variant: "others",
          title: "error",
          target: "",
          summary: sanitizeSensitiveText(mErr[1]).slice(0, 140),
          status: "error",
          timestamp: "",
          durationMs: 0,
          exitCode: null,
          inputPreview: "",
          outputPreview: sanitizeSensitiveText(mErr[1]).slice(0, 4000),
          hasDetail: true,
        });
      }
    }
    if (logIdx === 0 && outputText.trim()) {
      const cleanOut = sanitizeSensitiveText(outputText.trim());
      steps.push({
        id: `${task.taskId}:log`,
        kind: "assistant",
        variant: "commentary",
        title: "output",
        target: "",
        summary: cleanOut.replace(/\s+/g, " ").slice(0, 140),
        status: task.status === "failed" ? "error" : "ok",
        timestamp: task.lastUpdatedAt || "",
        durationMs: 0,
        exitCode: null,
        inputPreview: "",
        outputPreview: cleanOut.slice(0, 6000),
        hasDetail: true,
      });
    }
  }

  // Pending permission step
  if (task.status === "input_required") {
    const perm = normalizePermissionFromTask(task);
    steps.push({
      id: `${task.taskId}:permission:${perm?.requestId || "active"}`,
      kind: "permission",
      variant: "ask",
      title: "permission",
      target: perm?.locations?.[0] || "",
      summary: perm?.title || task.statusMessage || "Waiting for authorization",
      status: "waiting",
      timestamp: task.lastUpdatedAt || "",
      durationMs: 0,
      exitCode: null,
      inputPreview: perm?.reason || "",
      outputPreview: perm?.locations?.join("\n") || "",
      hasDetail: Boolean(perm?.reason || perm?.locations?.length),
    });
  }

  // Terminal outcome step
  if (TERMINAL_TASK_STATUSES.has(task.status)) {
    const summary =
      task.status === "completed"
        ? sanitizeSensitiveText(String(task.result?.summary || task.statusMessage || "Completed"))
        : sanitizeSensitiveText(String(task.error?.message || task.statusMessage || task.status));
    steps.push({
      id: `${task.taskId}:outcome`,
      kind: "outcome",
      variant: task.status === "completed" ? "commentary" : "others",
      title: task.status,
      target: "",
      summary: summary.replace(/\s+/g, " ").slice(0, 180),
      status: task.status === "completed" ? "ok" : "error",
      timestamp: task.lastUpdatedAt || "",
      durationMs: 0,
      exitCode: null,
      inputPreview: "",
      outputPreview: summary.slice(0, 6000),
      hasDetail: summary.length > 140,
    });
  }

  return steps;
}

function queryBoardFromStore(
  store,
  {
    acpManager = null,
    probeMap = null,
    engine = "",
    status = "",
    project = "",
    q = "",
    completedLimit = DEFAULT_TERMINAL_LIMIT,
    failedLimit = DEFAULT_TERMINAL_LIMIT,
  } = {}
) {
  const rawTasks = store.listTasks({ limit: MAX_TASK_SCAN });
  const engineFilter = String(engine || "").trim().toLowerCase();
  const statusFilter = String(status || "").trim().toLowerCase();
  const projectFilter = String(project || "").trim().toLowerCase();
  const keyword = String(q || "").trim().toLowerCase();

  const allEnginesSet = new Set();
  const projectsMap = new Map();
  const cards = [];

  for (const task of rawTasks) {
    if (!task?.taskId) continue;
    const hasLiveRun = Boolean(acpManager?.hasTask?.(task.taskId));
    const liveRun = hasLiveRun ? acpManager.taskRuns?.get?.(task.taskId) : null;
    const acpEvents =
      hasLiveRun && typeof acpManager.readTaskTimeline === "function"
        ? acpManager.readTaskTimeline(task.taskId)
        : readPersistedAcpEvents(store, task.taskId);
    const livePerm = liveRun?.pendingPermission || null;
    const probe = probeMap ? probeMap.get(String(task.engine || "").toLowerCase()) : null;
    const engineOffline = Boolean(probe && !probe.available && !probe.acpSupported);

    const card = buildTaskCard(task, { acpEvents, livePerm, hasLiveRun, engineOffline });
    if (card.engine) allEnginesSet.add(card.engine);
    if (card.cwd) {
      const key = card.cwd.toLowerCase();
      if (!projectsMap.has(key)) {
        projectsMap.set(key, { path: card.cwd, name: card.projectName || card.cwd, count: 0 });
      }
      projectsMap.get(key).count += 1;
    }
    cards.push(card);
  }

  // Apply filters
  const filtered = cards.filter((c) => {
    if (engineFilter && engineFilter !== "all" && c.engine !== engineFilter) return false;
    if (statusFilter && statusFilter !== "all") {
      if (statusFilter === "failed") {
        if (c.column !== "failed") return false;
      } else if (c.column !== statusFilter && c.status !== statusFilter) {
        return false;
      }
    }
    if (projectFilter && projectFilter !== "all") {
      if (c.cwd.toLowerCase() !== projectFilter && c.projectName.toLowerCase() !== projectFilter) {
        return false;
      }
    }
    if (keyword) {
      const hay = `${c.title} ${c.taskId} ${c.shortId} ${c.cwd} ${c.projectName} ${c.fromAgent} ${c.fromAgentLabel} ${c.engine} ${c.statusMessage} ${c.resultSummary} ${c.errorSummary}`.toLowerCase();
      if (!hay.includes(keyword)) return false;
    }
    return true;
  });

  // Sort by lastUpdatedAt desc
  filtered.sort((a, b) => {
    const tb = Date.parse(b.lastUpdatedAt || b.createdAt || "") || 0;
    const ta = Date.parse(a.lastUpdatedAt || a.createdAt || "") || 0;
    return tb - ta;
  });

  const buckets = {
    queued: [],
    working: [],
    input_required: [],
    completed: [],
    failed: [],
  };
  for (const card of filtered) {
    const col = buckets[card.column] ? card.column : "queued";
    buckets[col].push(card);
  }

  const effCompletedLimit = Math.max(1, Math.min(200, Number(completedLimit) || DEFAULT_TERMINAL_LIMIT));
  const effFailedLimit = Math.max(1, Math.min(200, Number(failedLimit) || DEFAULT_TERMINAL_LIMIT));

  const totalByColumn = {
    queued: buckets.queued.length,
    working: buckets.working.length,
    input_required: buckets.input_required.length,
    completed: buckets.completed.length,
    failed: buckets.failed.length,
  };

  const columns = {
    queued: buckets.queued,
    working: buckets.working,
    input_required: buckets.input_required,
    completed: buckets.completed.slice(0, effCompletedLimit),
    failed: buckets.failed.slice(0, effFailedLimit),
  };

  const hasMore = {
    queued: false,
    working: false,
    input_required: false,
    completed: buckets.completed.length > columns.completed.length,
    failed: buckets.failed.length > columns.failed.length,
  };

  const counts = {
    ...totalByColumn,
    total: filtered.length,
    active: totalByColumn.queued + totalByColumn.working + totalByColumn.input_required,
  };

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    counts,
    totalByColumn,
    hasMore,
    engines: Array.from(allEnginesSet).sort(),
    projects: Array.from(projectsMap.values()).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    columns,
    tasks: [
      ...columns.input_required,
      ...columns.working,
      ...columns.queued,
      ...columns.completed,
      ...columns.failed,
    ],
  };
}

function getDetailFromStore(
  store,
  taskId,
  { acpManager = null, probeMap = null, outputCursor = null, maxChars = 16000 } = {}
) {
  const cleanId = String(taskId || "").trim();
  if (!cleanId) return null;
  let task = null;
  try {
    task = store.getTask(cleanId);
  } catch {
    return null;
  }
  if (!task) return null;

  const hasLiveRun = Boolean(acpManager?.hasTask?.(cleanId));
  const liveRun = hasLiveRun ? acpManager.taskRuns?.get?.(cleanId) : null;
  const acpEvents =
    hasLiveRun && typeof acpManager.readTaskTimeline === "function"
      ? acpManager.readTaskTimeline(cleanId)
      : readPersistedAcpEvents(store, cleanId);
  const livePerm = liveRun?.pendingPermission || null;
  const probe = probeMap ? probeMap.get(String(task.engine || "").toLowerCase()) : null;
  const engineOffline = Boolean(probe && !probe.available && !probe.acpSupported);

  const card = buildTaskCard(task, { acpEvents, livePerm, hasLiveRun, engineOffline });
  const output = store.readTaskOutput(cleanId, {
    cursor: outputCursor !== undefined && outputCursor !== null && outputCursor !== "" ? Number(outputCursor) : null,
    maxChars,
  });
  const timeline = buildExecutionTimeline(task, acpEvents, output.text);
  const gitBranch = resolveGitBranchFast(task.cwd);

  return {
    ok: true,
    task: {
      ...card,
      gitBranch,
      stopReason: task.stopReason || "",
      result: task.result || null,
      error: task.error || null,
      usage: acpEvents?.usage || null,
      timeline,
      output,
    },
  };
}

export function createTaskBoardService({ agentHub, config } = {}) {
  function getProbeMap() {
    if (typeof agentHub?.probeEngines !== "function") return null;
    try {
      const list = agentHub.probeEngines();
      return new Map(list.map((p) => [String(p.engine || "").toLowerCase(), p]));
    } catch {
      return null;
    }
  }

  function listTasks(query = {}) {
    if (!agentHub?.store) {
      return {
        ok: true,
        generatedAt: new Date().toISOString(),
        counts: { queued: 0, working: 0, input_required: 0, completed: 0, failed: 0, total: 0, active: 0 },
        totalByColumn: { queued: 0, working: 0, input_required: 0, completed: 0, failed: 0 },
        hasMore: { queued: false, working: false, input_required: false, completed: false, failed: false },
        engines: [],
        projects: [],
        columns: { queued: [], working: [], input_required: [], completed: [], failed: [] },
        tasks: [],
      };
    }
    return queryBoardFromStore(agentHub.store, {
      acpManager: agentHub.acpManager || null,
      probeMap: getProbeMap(),
      ...query,
    });
  }

  async function getTaskDetail(taskId, { outputCursor = null, maxChars = 16000, refresh = false } = {}) {
    if (!agentHub?.store) return null;
    if (refresh && typeof agentHub._refreshTask === "function") {
      try {
        await agentHub._refreshTask(taskId);
      } catch {}
    }
    return getDetailFromStore(agentHub.store, taskId, {
      acpManager: agentHub.acpManager || null,
      probeMap: getProbeMap(),
      outputCursor,
      maxChars,
    });
  }

  async function cancelTask(taskId, { message = "Cancelled from Task Board" } = {}) {
    if (config && !config.state?.allowAgents) {
      throw new Error("Agent dispatch is disabled in LocalMCP permissions.");
    }
    const res = await agentHub.getOrUpdateResult({
      task_id: taskId,
      action: "cancel",
      message,
      from_agent: "desktop-ui",
    });
    return { ok: true, ...res };
  }

  async function respondPermission(
    taskId,
    { requestId = "", optionId = "", allow, cancelled = false, message = "", answers = null } = {}
  ) {
    if (config && !config.state?.allowAgents) {
      throw new Error("Agent dispatch is disabled in LocalMCP permissions.");
    }
    const cleanId = String(taskId || "").trim();
    const task = agentHub.store.getTask(cleanId);
    if (!task) {
      throw new Error(`Task not found: ${cleanId}`);
    }
    if (agentHub.acpManager?.hasPendingPermission?.(cleanId)) {
      const res = agentHub.respondToAcpPermission({
        taskId: cleanId,
        sessionId: task.sessionId || "",
        requestId: String(requestId || ""),
        optionId: String(optionId || ""),
        allow: typeof allow === "boolean" ? allow : undefined,
        cancelled: Boolean(cancelled),
        ...(answers && typeof answers === "object" && !Array.isArray(answers) ? { answers } : {}),
        ...(String(message || "").trim() ? { message: String(message) } : {}),
      });
      if (!res?.ok) {
        throw new Error(res?.error || "Failed to respond to permission request.");
      }
      agentHub.emitChange({
        type: "task_updated",
        taskId: cleanId,
        engine: task.engine,
        sessionId: task.sessionId || "",
        status: "working",
      });
      return { ok: true, ...res };
    }

    // Fallback for non-ACP input_required tasks via notifyOrInbox
    const replyMsg =
      String(message || "").trim() ||
      (cancelled ? "cancel" : optionId ? String(optionId) : allow === false ? "deny" : "allow");
    const res = await agentHub.notifyOrInbox({
      action: "send",
      task_id: cleanId,
      message: replyMsg,
      from_agent: "desktop-ui",
    });
    agentHub.emitChange({
      type: "task_updated",
      taskId: cleanId,
      engine: task.engine,
      sessionId: task.sessionId || "",
      status: task.status,
    });
    return { ok: true, ...res };
  }

  async function deleteTasks({ taskIds = [], column = "" } = {}) {
    if (!agentHub?.store) throw new Error("Task store unavailable.");
    const result = deleteTasksFromStore(agentHub.store, {
      taskIds,
      column,
      isLive: (id) => Boolean(agentHub.acpManager?.hasTask?.(id)),
    });
    if (result.deleted.length > 0) {
      agentHub.emitChange?.({ type: "task_deleted", taskIds: result.deleted });
    }
    return result;
  }

  return {
    listTasks,
    getTaskDetail,
    cancelTask,
    respondPermission,
    deleteTasks,
  };
}

const DELETABLE_COLUMNS = new Set(["completed", "failed"]);
const MAX_DELETE_BATCH = 1000;

/**
 * A task may be deleted once it is terminal, or when it is a stale non-terminal record
 * (no live ACP run and no live process). Running work must be stopped first.
 */
export function isTaskDeletable(task, { isLive = () => false } = {}) {
  if (!task) return false;
  if (TERMINAL_TASK_STATUSES.has(task.status)) return true;
  if (isLive(task.taskId)) return false;
  const hasPid = typeof task.pid === "number" && task.pid > 0;
  return hasPid ? !isPidAlive(task.pid) : false;
}

export function deleteTasksFromStore(store, { taskIds = [], column = "", isLive = () => false } = {}) {
  const ids = new Set();
  for (const raw of Array.isArray(taskIds) ? taskIds : [taskIds]) {
    const id = String(raw || "").trim();
    if (id) ids.add(id);
  }
  const cleanColumn = String(column || "").trim();
  if (cleanColumn) {
    if (!DELETABLE_COLUMNS.has(cleanColumn)) throw new Error(`Column "${cleanColumn}" cannot be cleared.`);
    for (const task of store.listTasks({ limit: MAX_DELETE_BATCH })) {
      if (TERMINAL_TASK_STATUSES.has(task.status) && mapTaskToBoardColumn(task) === cleanColumn) ids.add(task.taskId);
    }
  }
  if (ids.size === 0) throw new Error("No tasks to delete.");
  if (ids.size > MAX_DELETE_BATCH) throw new Error(`Too many tasks in one request (max ${MAX_DELETE_BATCH}).`);

  const deleted = [];
  const skipped = [];
  for (const id of ids) {
    let task = null;
    try {
      task = store.getTask(id);
    } catch {
      skipped.push({ taskId: id, reason: "invalid_task_id" });
      continue;
    }
    if (!task) {
      skipped.push({ taskId: id, reason: "not_found" });
      continue;
    }
    if (!isTaskDeletable(task, { isLive })) {
      skipped.push({ taskId: id, reason: "task_active" });
      continue;
    }
    if (store.deleteTask(id)) deleted.push(id);
  }
  return { ok: true, deleted, skipped };
}

export function deleteDiskBoardTasks({ baseDir, taskIds = [], column = "" } = {}) {
  if (!baseDir) throw new Error("Task store unavailable.");
  return deleteTasksFromStore(new AgentStore(baseDir), { taskIds, column });
}

export function listDiskBoardTasks({ baseDir, ...query } = {}) {
  if (!baseDir) {
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      counts: { queued: 0, working: 0, input_required: 0, completed: 0, failed: 0, total: 0, active: 0 },
      totalByColumn: { queued: 0, working: 0, input_required: 0, completed: 0, failed: 0 },
      hasMore: { queued: false, working: false, input_required: false, completed: false, failed: false },
      engines: [],
      projects: [],
      columns: { queued: [], working: [], input_required: [], completed: [], failed: [] },
      tasks: [],
    };
  }
  const store = new AgentStore(baseDir);
  return queryBoardFromStore(store, query);
}

export function readDiskTaskDetail({ baseDir, taskId, outputCursor = null, maxChars = 16000 } = {}) {
  if (!baseDir || !taskId) return null;
  const store = new AgentStore(baseDir);
  return getDetailFromStore(store, taskId, { outputCursor, maxChars });
}
