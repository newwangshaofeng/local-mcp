import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { parseDroidShellOutput } from "../../agents/acp-runner.js";
import { sanitizeSensitiveText } from "../../agents/store.js";
import {
  enrichToolStepWithOutput,
  extractCollabHintsFromCall,
  parseInboundCollabHeader,
} from "../tool-normalizer.js";
import {
  ACTIVE_MTIME_WINDOW_MS,
  DEFAULT_DETAIL_PAGE_LIMIT,
  MAX_SESSIONS_PER_ENGINE,
  buildSessionSummary,
  extractContentText,
  foldTimelineItems,
  loadJsonlSessionOptimized,
  normalizeToolStep,
  readJsonLinesWindow,
  streamJsonLines,
  stripInjectedXml,
  summarizeTitle,
  withSummaryCache,
} from "./io-cache.js";

const GENERIC_SESSION_TITLES = new Set(["new session", "start new chat", "untitled", "untitled session"]);

function isGenericDroidTitle(raw) {
  const clean = String(raw || "").trim().toLowerCase();
  return !clean || GENERIC_SESSION_TITLES.has(clean);
}

function readJsonFileSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

function readDroidSessionsIndex(homeDir) {
  const indexPath = path.join(homeDir, ".factory", "sessions-index.json");
  const parsed = readJsonFileSafe(indexPath);
  const byId = new Map();
  const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
  for (const entry of entries) {
    const sid = String(entry?.sessionId || "").trim();
    if (!sid) continue;
    byId.set(sid, {
      sessionId: sid,
      title: String(entry.title || "").trim(),
      cwd: String(entry.cwd || "").trim(),
      mtimeMs: Number(entry.mtime || entry.settingsMtime || entry.createdAt || 0) || 0,
      messagesCount: Number(entry.messagesCount || 0) || 0,
    });
  }
  return byId;
}

function readDroidSettingsMeta(jsonlPath) {
  if (!jsonlPath) return null;
  const settingsPath = jsonlPath.replace(/\.jsonl$/i, ".settings.json");
  const settings = readJsonFileSafe(settingsPath);
  if (!settings || typeof settings !== "object") return null;

  const model = String(settings.model || "").trim();
  const reasoningEffort = String(settings.reasoningEffort || "").trim();
  const lastUsage = settings.lastCallTokenUsage && typeof settings.lastCallTokenUsage === "object" ? settings.lastCallTokenUsage : null;
  const totalUsage = settings.tokenUsage && typeof settings.tokenUsage === "object" ? settings.tokenUsage : null;

  const sumContext = (u) => {
    if (!u) return 0;
    return (
      Number(u.inputTokens || u.input_tokens || 0) +
      Number(u.cacheReadTokens || u.cache_read_input_tokens || 0) +
      Number(u.cacheCreationTokens || u.cache_creation_input_tokens || 0)
    );
  };

  const contextTokens = sumContext(lastUsage) || sumContext(totalUsage);
  const outputTokens = Number(totalUsage?.outputTokens || totalUsage?.output_tokens || lastUsage?.outputTokens || lastUsage?.output_tokens || 0);

  return {
    model,
    reasoningEffort,
    contextTokens,
    outputTokens,
  };
}

function parseDroidTodoEntries(rawTodos) {
  const out = [];
  const pushNormalized = (content, status) => {
    const text = String(content || "").trim();
    if (!text) return;
    const st = String(status || "pending").trim().toLowerCase();
    const normStatus =
      st === "completed" || st === "done" || st === "x"
        ? "completed"
        : st === "in_progress" || st === "in-progress" || st === "active" || st === "/"
        ? "in_progress"
        : "pending";
    out.push({ content: text, status: normStatus });
  };

  const inner = rawTodos && typeof rawTodos === "object" && !Array.isArray(rawTodos) ? rawTodos.todos : rawTodos;
  if (Array.isArray(inner)) {
    for (const item of inner) {
      if (typeof item === "string") {
        const m = item.match(/^\s*(?:\d+[.)]\s*|[-*]\s*)?\[([^\]]+)\]\s*(.+)$/);
        if (m) pushNormalized(m[2], m[1]);
        else pushNormalized(item, "pending");
      } else if (item && typeof item === "object") {
        pushNormalized(item.content || item.title || item.step || item.text || "", item.status);
      }
    }
    return out;
  }

  if (typeof inner === "string") {
    for (const rawLine of inner.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const m = line.match(/^(?:\d+[.)]\s*|[-*]\s*)?\[([^\]]+)\]\s*(.+)$/);
      if (m) {
        pushNormalized(m[2], m[1]);
      } else {
        const stripped = line.replace(/^(?:\d+[.)]\s*|[-*]\s*)/, "").trim();
        if (stripped) pushNormalized(stripped, "pending");
      }
    }
  }
  return out;
}

function createDroidState({
  filePath,
  sessionId,
  needFull = false,
  collabCtx = null,
  headMeta = null,
  existingMeta = null,
  indexEntry = null,
  settingsMeta = null,
} = {}) {
  return {
    filePath,
    sessionId,
    needFull,
    collabCtx,
    existingMeta,
    indexEntry,
    settingsMeta,
    cwd: headMeta?.cwd || existingMeta?.cwd || indexEntry?.cwd || "",
    manualTitle: headMeta?.manualTitle || "",
    sessionTitle: headMeta?.sessionTitle || (!isGenericDroidTitle(indexEntry?.title) ? indexEntry.title : ""),
    firstPrompt: headMeta?.firstPrompt || "",
    inboundCollabHint: headMeta?.inboundCollabHint || null,
    preview: "",
    lastTurnRole: "",
    lastTurnOutcome: "",
    model: settingsMeta?.model || "",
    reasoningEffort: settingsMeta?.reasoningEffort || "",
    contextTokens: settingsMeta?.contextTokens || 0,
    outputTokens: settingsMeta?.outputTokens || 0,
    rawItems: [],
    toolMap: new Map(),
    outboundCollabHints: [],
    seenOutRefs: new Set(),
  };
}

function isDroidInternalUserMessage(msg) {
  if (!msg || typeof msg !== "object") return true;
  if (msg.hookEventName) return true;
  const vis = String(msg.visibility || "").trim().toLowerCase();
  return vis === "llm_only" || vis === "user_only";
}

function processDroidLine(line, state, isTailOrFull = true) {
  if (!line) return;
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return;
  }
  if (!obj || typeof obj !== "object") return;

  const type = String(obj.type || "").trim();
  const time = obj.timestamp || "";

  if (type === "session_start") {
    if (!state.cwd && obj.cwd) state.cwd = String(obj.cwd);
    if (obj.title) {
      const t = String(obj.title).trim();
      if (obj.isSessionTitleManuallySet && t) {
        state.manualTitle = t;
      } else if (!isGenericDroidTitle(t) && !state.sessionTitle) {
        state.sessionTitle = t;
      }
    }
    return;
  }

  if (type === "todo_state") {
    if (!isTailOrFull || !state.needFull) return;
    const todos = parseDroidTodoEntries(obj.todos);
    if (todos.length > 0) {
      const step = normalizeToolStep(
        {
          id: obj.id || "",
          name: "update_plan",
          arguments: { todos },
          status: "ok",
          time,
        },
        state.cwd
      );
      state.rawItems.push({ kind: "tool", ...step });
    }
    return;
  }

  if (type === "agent_turn_outcome") {
    if (!isTailOrFull) return;
    state.lastTurnOutcome = String(obj.reason || obj.resultKind || "completed").trim() || "completed";
    state.lastTurnRole = "outcome";
    return;
  }

  if (type !== "message" || !obj.message || typeof obj.message !== "object") {
    return;
  }

  const msg = obj.message;
  const role = String(msg.role || "").trim().toLowerCase();
  const content = msg.content;

  if (role === "user") {
    if (Array.isArray(content) && isTailOrFull && state.needFull) {
      for (const c of content) {
        if (c?.type === "tool_result" && c.tool_use_id) {
          const target = state.toolMap.get(String(c.tool_use_id));
          if (target) {
            const rawOut = extractContentText(c.content) || (typeof c.content === "string" ? c.content : "");
            let cleanedOut = rawOut;
            let exitCode = null;
            if (target.variant === "bash" && rawOut) {
              const parsedShell = parseDroidShellOutput(rawOut);
              if (parsedShell) {
                cleanedOut = parsedShell.stdout;
                exitCode = parsedShell.exitCode;
              }
            }
            enrichToolStepWithOutput(target, cleanedOut, {
              isError: Boolean(c.is_error),
              exitCode,
              sanitize: sanitizeSensitiveText,
            });
          }
        }
      }
    }

    if (isDroidInternalUserMessage(msg)) return;

    const isToolResultOnly =
      Array.isArray(content) && content.length > 0 && content.every((c) => c?.type === "tool_result");
    if (isToolResultOnly) return;

    const txt = stripInjectedXml(extractContentText(content));
    if (!txt) return;

    if (!state.firstPrompt) {
      if (!state.inboundCollabHint) state.inboundCollabHint = parseInboundCollabHeader(txt);
      const clean = summarizeTitle(txt);
      if (clean) state.firstPrompt = clean;
    }

    if (!isTailOrFull) return;

    state.lastTurnRole = "user";
    state.lastTurnOutcome = "";
    state.preview = txt.replace(/\s+/g, " ").slice(0, 140);
    if (!state.inboundCollabHint) state.inboundCollabHint = parseInboundCollabHeader(txt);
    if (state.needFull) {
      state.rawItems.push({ kind: "user", text: txt, time });
    }
    return;
  }

  if (role === "assistant") {
    const modelId = String(msg.modelId || msg.model || obj.modelId || obj.model || "").trim();
    if (modelId) state.model = modelId;
    const effort = String(msg.reasoningEffort || obj.reasoningEffort || "").trim();
    if (effort) state.reasoningEffort = effort;

    const u = msg.usage || obj.usage;
    if (u && typeof u === "object") {
      const inTok =
        Number(u.input_tokens ?? u.inputTokens ?? 0) +
        Number(u.cache_read_input_tokens ?? u.cacheReadTokens ?? 0) +
        Number(u.cache_creation_input_tokens ?? u.cacheCreationTokens ?? 0);
      if (inTok > 0) state.contextTokens = inTok;
      const outTok = Number(u.output_tokens ?? u.outputTokens ?? 0);
      if (outTok > 0) state.outputTokens = outTok;
    }

    if (!isTailOrFull) return;

    if (Array.isArray(content)) {
      const hasToolUse = content.some((b) => b?.type === "tool_use");
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "thinking" && block.thinking && state.needFull) {
          state.rawItems.push({ kind: "thinking", text: String(block.thinking), time });
        } else if (block.type === "tool_use") {
          state.lastTurnRole = "tool_use";
          state.lastTurnOutcome = "";
          if (state.outboundCollabHints.length < 12) {
            for (const cHint of extractCollabHintsFromCall(block.name, block.input)) {
              if (state.outboundCollabHints.length >= 12) break;
              if (cHint?.targetRef && !state.seenOutRefs.has(cHint.targetRef)) {
                state.seenOutRefs.add(cHint.targetRef);
                state.outboundCollabHints.push(cHint);
              }
            }
          }
          if (state.needFull) {
            const step = normalizeToolStep(
              {
                id: block.id || "",
                name: block.name || "tool",
                arguments: block.input || {},
                time,
              },
              state.cwd
            );
            const toolItem = { kind: "tool", ...step };
            state.rawItems.push(toolItem);
            if (toolItem.id) state.toolMap.set(toolItem.id, toolItem);
          }
        } else if (block.type === "text" && block.text) {
          const clean = stripInjectedXml(String(block.text));
          if (clean) {
            state.lastTurnRole = "assistant";
            state.lastTurnOutcome = "";
            state.preview = clean.replace(/\s+/g, " ").slice(0, 140);
            if (state.needFull) {
              state.rawItems.push({
                kind: "assistant",
                text: clean,
                isStageReply: hasToolUse,
                time,
              });
            }
          }
        }
      }
    } else if (typeof content === "string") {
      const clean = stripInjectedXml(content);
      if (clean) {
        state.lastTurnRole = "assistant";
        state.lastTurnOutcome = "";
        state.preview = clean.replace(/\s+/g, " ").slice(0, 140);
        if (state.needFull) {
          state.rawItems.push({ kind: "assistant", text: clean, time });
        }
      }
    }
  }
}

function resolveDroidStatus(state, mtimeMs) {
  const ageMs = Date.now() - mtimeMs;
  const droidTerminalDone = Boolean(state.lastTurnOutcome) || state.lastTurnRole === "assistant";
  const status =
    !state.lastTurnOutcome &&
    ageMs < ACTIVE_MTIME_WINDOW_MS &&
    (state.lastTurnRole === "user" || state.lastTurnRole === "tool_use")
      ? "running"
      : "ready";
  return { status, droidTerminalDone };
}

function finalizeDroidState(state, { mtimeMs, size = 0, foldedTimeline } = {}) {
  const fullId = `droid:${state.sessionId}`;
  const { status, droidTerminalDone } = resolveDroidStatus(state, mtimeMs);
  const title =
    summarizeTitle(state.manualTitle) ||
    summarizeTitle(state.sessionTitle) ||
    state.firstPrompt ||
    state.existingMeta?.title ||
    (state.cwd ? `${path.basename(state.cwd)} · ${state.sessionId.slice(0, 8)}` : `Droid ${state.sessionId.slice(0, 8)}`);

  const effModel = state.model || state.settingsMeta?.model || state.existingMeta?.usage?.model || "";
  const effCtx = state.contextTokens || state.settingsMeta?.contextTokens || state.existingMeta?.usage?.contextTokens || 0;
  const effOut = state.outputTokens || state.settingsMeta?.outputTokens || state.existingMeta?.usage?.outputTokens || 0;

  const usage =
    effModel || effCtx > 0 || effOut > 0
      ? {
          ...(effModel ? { model: effModel } : {}),
          ...(effCtx > 0 ? { contextTokens: effCtx } : {}),
          ...(effCtx > 0 ? { contextWindow: 200000 } : {}),
          ...(effOut > 0 ? { outputTokens: effOut } : {}),
        }
      : undefined;

  return buildSessionSummary({
    engine: "droid",
    sessionId: state.sessionId,
    title,
    cwd: state.cwd,
    status,
    mtimeMs,
    sourcePath: state.filePath,
    sourceMtimeMs: mtimeMs,
    sourceSize: size,
    preview: state.preview,
    usage,
    canReply: true,
    canStop: false,
    timeline: state.needFull
      ? foldedTimeline !== undefined
        ? foldedTimeline
        : foldTimelineItems(state.rawItems, {
            maxItems: 0,
            sessionStatus: status,
            cwd: state.cwd,
            collabCtx: state.collabCtx,
            currentSessionId: fullId,
          })
      : undefined,
    extra: {
      transport: "acp",
      acpSupported: true,
      ...(droidTerminalDone ? { _logTerminalDone: true } : {}),
      ...(state.inboundCollabHint?.fromRef ? { inboundCollabHint: state.inboundCollabHint } : {}),
      ...(state.outboundCollabHints.length > 0 ? { outboundCollabHints: state.outboundCollabHints } : {}),
    },
  });
}

export function parseSingleDroidJsonl(f, { sessionId, needFull = false, collabCtx = null, indexEntry = null } = {}) {
  return withSummaryCache(`droid:${f.full}`, f.mtimeMs, needFull, () => {
    const settingsMeta = readDroidSettingsMeta(f.full);
    const state = createDroidState({
      filePath: f.full,
      sessionId,
      needFull,
      collabCtx,
      indexEntry,
      settingsMeta,
    });
    let resolvedMtime = Number(f.mtimeMs) || 0;
    let resolvedSize = Number(f.size) || 0;

    if (needFull) {
      const st = streamJsonLines(f.full, (line) => processDroidLine(line, state, true));
      if (st.mtimeMs) resolvedMtime = st.mtimeMs;
      if (st.size >= 0) resolvedSize = st.size;
    } else {
      const win = readJsonLinesWindow(f.full, {
        headBytes: 32768,
        tailBytes: 49152,
      });
      if (win.mtimeMs) resolvedMtime = win.mtimeMs;
      if (win.size >= 0) resolvedSize = win.size;
      for (const line of win.headLines) processDroidLine(line, state, false);
      for (const line of win.tailLines) processDroidLine(line, state, true);
    }

    return finalizeDroidState(state, { mtimeMs: resolvedMtime, size: resolvedSize });
  });
}

function findDroidSessionFile(homeDir, sessionId) {
  const sessionsRoot = path.join(homeDir, ".factory", "sessions");
  if (!existsSync(sessionsRoot)) return "";
  try {
    for (const dirEntry of readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!dirEntry.isDirectory()) continue;
      const candidate = path.join(sessionsRoot, dirEntry.name, `${sessionId}.jsonl`);
      if (existsSync(candidate)) return candidate;
    }
  } catch {}
  return "";
}

export function loadDroidSessionDetail(
  homeDir,
  sessionId,
  existingMeta = null,
  { collabCtx = null, tailOnly = false, tailLimit = DEFAULT_DETAIL_PAGE_LIMIT, allowIncremental = true } = {}
) {
  let filePath = existingMeta?.sourcePath || "";
  if (filePath && !existsSync(filePath)) filePath = "";
  if (!filePath) {
    filePath = findDroidSessionFile(homeDir, sessionId);
  }
  if (!filePath) return null;

  const indexMap = readDroidSessionsIndex(homeDir);
  const indexEntry = indexMap.get(sessionId) || null;
  const settingsMeta = readDroidSettingsMeta(filePath);

  try {
    return loadJsonlSessionOptimized({
      cacheKey: `droid:${filePath}`,
      filePath,
      tailOnly,
      tailLimit,
      allowIncremental,
      headBytes: 65536,
      createHeadMeta: () => ({
        cwd: existingMeta?.cwd || indexEntry?.cwd || "",
        manualTitle: "",
        sessionTitle: !isGenericDroidTitle(indexEntry?.title) ? indexEntry.title : "",
        firstPrompt: "",
        inboundCollabHint: null,
        done: false,
      }),
      extractHeadLine: (line, headMeta) => {
        try {
          const obj = JSON.parse(line);
          if (obj.type === "session_start") {
            if (!headMeta.cwd && obj.cwd) headMeta.cwd = String(obj.cwd);
            if (obj.title) {
              const t = String(obj.title).trim();
              if (obj.isSessionTitleManuallySet && t) headMeta.manualTitle = t;
              else if (!isGenericDroidTitle(t) && !headMeta.sessionTitle) headMeta.sessionTitle = t;
            }
          } else if (
            obj.type === "message" &&
            String(obj.message?.role || "").toLowerCase() === "user" &&
            !isDroidInternalUserMessage(obj.message)
          ) {
            const content = obj.message.content;
            const isToolResultOnly =
              Array.isArray(content) && content.length > 0 && content.every((c) => c?.type === "tool_result");
            if (!isToolResultOnly && !headMeta.firstPrompt) {
              const txt = stripInjectedXml(extractContentText(content));
              if (txt) {
                if (!headMeta.inboundCollabHint) headMeta.inboundCollabHint = parseInboundCollabHeader(txt);
                const clean = summarizeTitle(txt);
                if (clean) headMeta.firstPrompt = clean;
              }
            }
          }
          if (headMeta.cwd && (headMeta.manualTitle || headMeta.sessionTitle || headMeta.firstPrompt)) {
            headMeta.done = true;
          }
        } catch {}
      },
      createParserState: (headMeta) =>
        createDroidState({
          filePath,
          sessionId,
          needFull: true,
          collabCtx,
          headMeta,
          existingMeta,
          indexEntry,
          settingsMeta,
        }),
      processLine: (line, state) => processDroidLine(line, state, true),
      resolveStatus: (state, st) => resolveDroidStatus(state, st.mtimeMs).status,
      getFoldOptions: (state, status) => ({
        sessionStatus: status,
        cwd: state.cwd,
        collabCtx,
        currentSessionId: `droid:${sessionId}`,
      }),
      finalizeSession: (state, { st, foldedTimeline }) =>
        finalizeDroidState(state, { mtimeMs: st.mtimeMs, size: st.size, foldedTimeline }),
    });
  } catch {
    return null;
  }
}

function collectDroidSessionFiles(homeDir) {
  const sessionsRoot = path.join(homeDir, ".factory", "sessions");
  const indexMap = readDroidSessionsIndex(homeDir);
  const candidates = [];

  if (existsSync(sessionsRoot)) {
    try {
      for (const dirEntry of readdirSync(sessionsRoot, { withFileTypes: true })) {
        if (!dirEntry.isDirectory()) continue;
        const pDir = path.join(sessionsRoot, dirEntry.name);
        let files = [];
        try {
          files = readdirSync(pDir);
        } catch {
          continue;
        }
        for (const f of files) {
          if (!f.endsWith(".jsonl")) continue;
          const full = path.join(pDir, f);
          const sessionId = f.replace(/\.jsonl$/i, "");
          try {
            const fst = statSync(full);
            if (fst.size > 0) {
              const idx = indexMap.get(sessionId) || null;
              candidates.push({
                full,
                name: f,
                sessionId,
                mtimeMs: Math.max(Number(fst.mtimeMs) || 0, Number(idx?.mtimeMs) || 0),
                size: fst.size,
                indexEntry: idx,
              });
            }
          } catch {}
        }
      }
    } catch {
      return [];
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates;
}

export function scanDroidSessions(homeDir, detailTargetId = "", { collabCtx = null } = {}) {
  const candidates = collectDroidSessionFiles(homeDir);
  if (candidates.length === 0) return [];
  return candidates.slice(0, MAX_SESSIONS_PER_ENGINE).map((f) => {
    const fullId = `droid:${f.sessionId}`;
    const needFull = detailTargetId === fullId;
    return parseSingleDroidJsonl(f, {
      sessionId: f.sessionId,
      needFull,
      collabCtx: needFull ? collabCtx : null,
      indexEntry: f.indexEntry,
    });
  });
}

export function scanDroidSessionIds(homeDir, maxItems = 200) {
  const candidates = collectDroidSessionFiles(homeDir);
  return candidates.slice(0, maxItems).map((item) => ({
    engine: "droid",
    sessionId: item.sessionId,
    updatedAt: new Date(item.mtimeMs).toISOString(),
  }));
}
