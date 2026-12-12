import assert from "node:assert/strict";
import http from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAcpClient } from "../../src/agents/acp-client.js";
import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";
import { getUiCopy } from "../../src/ui/copy.js";
import {
  extractProgressFromTimeline,
  formatFromAgentLabel,
  listDiskBoardTasks,
  mapTaskToBoardColumn,
  normalizePlanEntries,
  normalizeTodoStatus,
  PROGRESS_CARD_MAX_ENTRIES,
  PROGRESS_CARD_TERMINAL_ENTRIES,
  readDiskTaskDetail,
  resolveGitBranchFast,
} from "../../src/ui/task-board.js";

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-taskboard-test-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return dir;
}

function httpJson(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? Buffer.from(JSON.stringify(body), "utf8") : null;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: {
          ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test("task-board helpers: column mapping, fromAgent labels, git branch, and offline disk snapshot", async (t) => {
  const dir = await makeTempDir(t);
  const repoDir = path.join(dir, "sample-repo");
  await mkdir(path.join(repoDir, ".git"), { recursive: true });
  await writeFile(path.join(repoDir, ".git", "HEAD"), "ref: refs/heads/feat/task-board\n", "utf8");

  assert.equal(resolveGitBranchFast(repoDir), "feat/task-board");
  assert.equal(formatFromAgentLabel("web-ui"), "Web UI");
  assert.equal(formatFromAgentLabel("desktop-ui"), "Desktop");
  assert.equal(formatFromAgentLabel("amazon-quick"), "Amazon Quick");
  assert.equal(formatFromAgentLabel("muse"), "Muse");
  assert.equal(formatFromAgentLabel("gemini-cli"), "Gemini");

  assert.equal(mapTaskToBoardColumn({ status: "queued" }), "queued");
  assert.equal(mapTaskToBoardColumn({ status: "working", statusMessage: "Queued in inbox for bot" }), "queued");
  assert.equal(mapTaskToBoardColumn({ status: "working", statusMessage: "Running" }, { hasLiveRun: true }), "working");
  assert.equal(mapTaskToBoardColumn({ status: "input_required" }), "input_required");
  assert.equal(mapTaskToBoardColumn({ status: "completed" }), "completed");
  assert.equal(mapTaskToBoardColumn({ status: "failed" }), "failed");
  assert.equal(mapTaskToBoardColumn({ status: "cancelled" }), "failed");

  const config = createRuntimeConfig({
    cwd: repoDir,
    env: { CONNECTION_MODE: "local", LOCAL_CONTROL_ROOTS: dir, ALLOW_AGENTS: "1" },
  });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: dir,
    defaultCwd: repoDir,
    getAllowedRoots: () => [dir],
    providers: new Map(),
  });
  t.after(() => hub.close());

  const t1 = hub.store.createTask({
    engine: "droid",
    fromAgent: "amazon-quick",
    title: "Audit auto_update",
    prompt: "Search auto_update code and verify tests",
    cwd: repoDir,
    status: "working",
    statusMessage: "Running",
  });
  hub.store.updateTask(t1.taskId, {
    status: "completed",
    statusMessage: "Done",
    result: { summary: "All checks green" },
  });
  hub.store.appendTaskOutput(t1.taskId, "[tool:search] grep auto_update\nFinished OK\n");

  const t2 = hub.store.createTask({
    engine: "codex",
    fromAgent: "muse",
    prompt: "First line becomes default title\nSecond line details",
    cwd: repoDir,
    status: "queued",
    statusMessage: "Waiting for slot",
  });

  const diskBoard = listDiskBoardTasks({ baseDir: config.state.artifactDir });
  assert.equal(diskBoard.counts.total, 2);
  assert.equal(diskBoard.counts.completed, 1);
  assert.equal(diskBoard.counts.queued, 1);
  assert.equal(diskBoard.columns.queued[0].title, "First line becomes default title");
  assert.equal(diskBoard.columns.completed[0].fromAgentLabel, "Amazon Quick");
  assert.equal(diskBoard.columns.completed[0].progress, null, "tasks without plan data keep progress null");

  const diskDetail = readDiskTaskDetail({ baseDir: config.state.artifactDir, taskId: t1.taskId });
  assert.equal(diskDetail.task.gitBranch, "feat/task-board");
  assert.ok(diskDetail.task.timeline.length >= 2);
  assert.match(diskDetail.task.output.text, /Finished OK/);

  // Offline snapshot: persisted plan -> extended progress, terminal vs non-terminal entry caps (T10)
  const manyEntries = Array.from({ length: 15 }, (_, i) => ({
    content: `Step ${i + 1}`,
    status: i < 13 ? "done" : i === 13 ? "in_progress" : "pending",
  }));
  for (const taskId of [t1.taskId, t2.taskId]) {
    await writeFile(
      path.join(hub.store._taskDir(taskId), "acp-events.json"),
      JSON.stringify({ items: [{ kind: "plan", entries: manyEntries, timestamp: new Date().toISOString() }], plan: manyEntries }),
      "utf8"
    );
  }
  const diskBoardWithPlan = listDiskBoardTasks({ baseDir: config.state.artifactDir });
  const terminalProgress = diskBoardWithPlan.columns.completed[0].progress;
  assert.equal(terminalProgress.done, 13);
  assert.equal(terminalProgress.total, 15);
  assert.equal(terminalProgress.percent, 87);
  assert.equal(terminalProgress.entries.length, PROGRESS_CARD_TERMINAL_ENTRIES);
  assert.equal(terminalProgress.entriesTruncated, 15 - PROGRESS_CARD_TERMINAL_ENTRIES);
  assert.deepEqual(terminalProgress.current, { index: 13, content: "Step 14" });
  const queuedProgress = diskBoardWithPlan.columns.queued[0].progress;
  assert.equal(queuedProgress.entries.length, PROGRESS_CARD_MAX_ENTRIES);
  assert.equal(queuedProgress.entriesTruncated, 3);
  assert.equal(queuedProgress.current.content, "Step 14");

  // Drawer plan step shares the same status normalization (done -> completed)
  const diskDetailWithPlan = readDiskTaskDetail({ baseDir: config.state.artifactDir, taskId: t1.taskId });
  const planStep = diskDetailWithPlan.task.timeline.find((s) => s.kind === "plan");
  assert.ok(planStep, "drawer timeline must include the plan step");
  assert.equal(planStep.target, "13/15");
  assert.equal(planStep.planEntries.length, 15);
  assert.equal(planStep.planEntries[0].status, "completed");
  assert.equal(planStep.planEntries[13].status, "in_progress");
});

test("task-board todo progress: status normalization, entry normalization, and extended progress shape", () => {
  // T1: normalizeTodoStatus vocabulary
  const statusCases = {
    completed: "completed",
    DONE: "completed",
    " x ": "completed",
    in_progress: "in_progress",
    "In-Progress": "in_progress",
    running: "in_progress",
    Active: "in_progress",
    "/": "in_progress",
    pending: "pending",
    todo: "pending",
    planned: "pending",
    queued: "pending",
    cancelled: "cancelled",
    Canceled: "cancelled",
    skipped: "cancelled",
    "": "pending",
    unknown: "pending",
    _custom_state: "pending",
  };
  for (const [raw, expected] of Object.entries(statusCases)) {
    assert.equal(normalizeTodoStatus(raw), expected, `normalizeTodoStatus(${JSON.stringify(raw)})`);
  }
  assert.equal(normalizeTodoStatus(undefined), "pending");
  assert.equal(normalizeTodoStatus(null), "pending");

  // T2: normalizePlanEntries field priority, empty-drop reindex, truncation, redaction
  const normalized = normalizePlanEntries([
    { content: "Primary", title: "ignored", status: "done" },
    { title: "From title", step: "ignored", status: "active" },
    { content: "   ", status: "completed" },
    { step: "From step", status: "skipped" },
    { text: "From text secret-key=abc123", status: "weird" },
    { content: "a".repeat(200), status: "pending" },
    null,
  ]);
  assert.deepEqual(
    normalized.map((e) => e.index),
    [0, 1, 2, 3, 4]
  );
  assert.deepEqual(normalized[0], { index: 0, content: "Primary", status: "completed" });
  assert.deepEqual(normalized[1], { index: 1, content: "From title", status: "in_progress" });
  assert.deepEqual(normalized[2], { index: 2, content: "From step", status: "cancelled" });
  assert.equal(normalized[3].content, "From text secret-key=[REDACTED]");
  assert.equal(normalized[3].status, "pending");
  assert.equal(normalized[4].content.length, 120);
  assert.deepEqual(normalizePlanEntries("oops"), []);

  // T3: extractProgressFromTimeline picks the latest non-empty plan and builds the extended shape
  const progress = extractProgressFromTimeline({
    items: [
      { kind: "plan", entries: [{ content: "Old", status: "pending" }] },
      { kind: "tool", title: "Read file" },
      {
        kind: "plan",
        entries: [
          { content: "A", status: "completed" },
          { content: "B", status: "in_progress" },
          { content: "C", status: "pending" },
          { content: "D", status: "cancelled" },
        ],
      },
      { kind: "plan", entries: [] },
    ],
  });
  assert.equal(progress.done, 1);
  assert.equal(progress.total, 4);
  assert.equal(progress.percent, 25);
  assert.deepEqual(progress.current, { index: 1, content: "B" });
  assert.equal(progress.entries.length, 4);
  assert.equal(progress.entries[3].status, "cancelled");
  assert.equal("entriesTruncated" in progress, false);

  const fallback = extractProgressFromTimeline({ items: [{ kind: "tool" }], plan: [{ content: "Only", status: "done" }] });
  assert.equal(fallback.done, 1);
  assert.equal(fallback.total, 1);
  assert.equal(fallback.percent, 100);
  assert.equal(fallback.current, null);

  assert.equal(extractProgressFromTimeline(null), null);
  assert.equal(extractProgressFromTimeline({ items: [] }), null);
  assert.equal(extractProgressFromTimeline({ items: [{ kind: "plan", entries: [{ content: "  " }] }] }), null);

  // T10: truncation keeps `current` even when it falls outside the entries window
  const many = Array.from({ length: 15 }, (_, i) => ({
    content: `Step ${i + 1}`,
    status: i < 13 ? "completed" : i === 13 ? "in_progress" : "pending",
  }));
  const liveCard = extractProgressFromTimeline({ items: [{ kind: "plan", entries: many }] });
  assert.equal(liveCard.entries.length, PROGRESS_CARD_MAX_ENTRIES);
  assert.equal(liveCard.entriesTruncated, 3);
  assert.deepEqual(liveCard.current, { index: 13, content: "Step 14" });
  const terminalCard = extractProgressFromTimeline(
    { items: [{ kind: "plan", entries: many }] },
    { maxEntries: PROGRESS_CARD_TERMINAL_ENTRIES }
  );
  assert.equal(terminalCard.entries.length, 3);
  assert.equal(terminalCard.entriesTruncated, 12);
  assert.ok(terminalCard.current);
});

test("Task Board HTTP APIs support filtering, pagination, ACP dispatch -> permission approval -> completion, and cancellation", async (t) => {
  const dir = await makeTempDir(t);
  const repoA = path.join(dir, "repo-alpha");
  const repoB = path.join(dir, "repo-beta");
  await mkdir(path.join(repoA, ".git"), { recursive: true });
  await writeFile(path.join(repoA, ".git", "HEAD"), "ref: refs/heads/feat/droid\n", "utf8");
  await mkdir(repoB, { recursive: true });

  // Mock ACP agent that requests permission on prompt and completes once approved
  const mockAgentPath = path.join(dir, "mock-board-acp.mjs");
  await writeFile(
    mockAgentPath,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextId = 900;
const pending = new Map();
let cancelledSid = "";

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
function reqClient(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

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
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "droid-board-" + Date.now() } });
    return;
  }
  if (msg.method === "session/cancel") {
    cancelledSid = msg.params?.sessionId || "";
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = (msg.params.prompt || []).map((b) => b.text || "").join("");

    const advance = text.includes("PLAN_ADVANCE");
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "plan",
          entries: advance
            ? [
                { content: "Draft plan", status: "pending" },
                { content: "Apply fix", status: "pending" },
              ]
            : [
                { content: "Search target files", status: "completed" },
                { content: "Run verification command", status: "in_progress" },
              ],
        },
      },
    });
    if (advance) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "plan_update",
            plan: {
              type: "items",
              planId: "plan-main",
              entries: [
                { content: "Draft plan", status: "completed" },
                { content: "Apply fix", status: "in_progress" },
              ],
            },
          },
        },
      });
    }
    if (text.includes("PLAN_MARKDOWN")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "plan_update", plan: { type: "markdown", planId: "plan-md", content: "Notes only" } },
        },
      });
    }
    if (text.includes("PLAN_MALFORMED")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "plan", entries: "oops" } },
      });
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_search_1",
          name: "Grep",
          title: "Search auto_update",
          kind: "search",
          status: "completed",
          rawInput: { pattern: "auto_update" },
          content: [{ type: "content", content: { type: "text", text: "src/agents/acp-registry.js:12" } }],
        },
      },
    });

    if (text.includes("HOLD_FOR_CANCEL")) {
      const iv = setInterval(() => {
        if (cancelledSid === sid) {
          clearInterval(iv);
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
        }
      }, 25);
      return;
    }

    const perm = await reqClient("session/request_permission", {
      sessionId: sid,
      toolCall: {
        toolCallId: "tc_exec_perm",
        title: "Run npm test",
        kind: "execute",
        locations: [{ path: "package.json", line: 1 }],
      },
      options: [
        { optionId: "allow_once", name: "Allow Once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    });

    const outcome = perm?.outcome?.outcome === "selected" ? perm.outcome.optionId : "cancelled";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Permission decision=" + outcome },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    "utf8"
  );

  const config = createRuntimeConfig({
    cwd: repoA,
    env: {
      SECRET_KEY: "board-secret-key",
      CONNECTION_MODE: "local",
      LOCAL_CONTROL_ROOTS: dir,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: dir,
    defaultCwd: repoA,
    getAllowedRoots: () => [dir],
    resolveAllowedCwd: async (p) => p || repoA,
    config,
    acpClientFactory: (opts) =>
      createAcpClient({
        ...opts,
        command: mockAgentPath,
        args: [],
        policyMode: "prompt_all",
      }),
  });

  // Seed historical completed & failed tasks for filter/pagination tests
  for (let i = 1; i <= 4; i += 1) {
    const doneTask = hub.store.createTask({
      engine: i % 2 === 0 ? "codex" : "claude",
      fromAgent: "gemini",
      title: `Completed job ${i}`,
      cwd: i % 2 === 0 ? repoB : repoA,
      status: "working",
      statusMessage: "Running",
    });
    hub.store.updateTask(doneTask.taskId, {
      status: "completed",
      statusMessage: "OK",
      result: { summary: `Done summary ${i}` },
    });
  }
  const failTask = hub.store.createTask({
    engine: "gemini",
    fromAgent: "web-ui",
    title: "Broken migration",
    cwd: repoB,
    status: "working",
    statusMessage: "Running",
  });
  hub.store.updateTask(failTask.taskId, {
    status: "failed",
    statusMessage: "Exit code 1",
    error: { code: -32000, message: "Migration syntax error" },
  });

  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: dir, dbPath: "" });
  const srv = http.createServer((req, res) => {
    void router.handle(req, res, new URL(req.url || "/", "http://127.0.0.1"));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(() => r()));
  });

  const port = srv.address().port;

  // 1. Test filtering & pagination on GET /api/ui/tasks
  const paged = await httpJson(port, "GET", "/api/ui/tasks?completedLimit=2");
  assert.equal(paged.status, 200);
  assert.equal(paged.json.ok, true);
  assert.equal(paged.json.columns.completed.length, 2);
  assert.equal(paged.json.hasMore.completed, true);
  assert.equal(paged.json.totalByColumn.completed, 4);
  assert.equal(paged.json.totalByColumn.failed, 1);

  const byEngine = await httpJson(port, "GET", "/api/ui/tasks?engine=codex");
  assert.equal(byEngine.json.counts.total, 2);

  const byQuery = await httpJson(port, "GET", "/api/ui/tasks?q=Migration");
  assert.equal(byQuery.json.counts.total, 1);
  assert.equal(byQuery.json.columns.failed[0].errorSummary, "Migration syntax error");

  const byProject = await httpJson(port, "GET", `/api/ui/tasks?project=${encodeURIComponent(repoB)}`);
  assert.equal(byProject.json.counts.total, 3);

  // 2. Dispatch a live Droid ACP task via POST /api/ui/tasks/dispatch -> enters input_required
  const dispatched = await httpJson(port, "POST", "/api/ui/tasks/dispatch", {
    engine: "droid",
    cwd: repoA,
    title: "Verify Droid board flow",
    prompt: "Run checks and ask permission",
  });
  assert.equal(dispatched.status, 200);
  const liveTaskId = dispatched.json.task.taskId;
  assert.ok(liveTaskId);

  // Wait until task transitions to input_required
  let waitingCard = null;
  for (let i = 0; i < 60; i += 1) {
    const listRes = await httpJson(port, "GET", "/api/ui/tasks?engine=droid");
    waitingCard = listRes.json.columns.input_required.find((c) => c.taskId === liveTaskId);
    if (waitingCard) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(waitingCard, "Dispatched Droid task must move into input_required column");
  assert.equal(waitingCard.pendingPermission?.title, "Run npm test");
  // T4/T5: waiting-for-permission card carries the full extended progress payload
  assert.equal(waitingCard.progress.done, 1);
  assert.equal(waitingCard.progress.total, 2);
  assert.equal(waitingCard.progress.percent, 50);
  assert.equal(waitingCard.progress.current?.content, "Run verification command");
  assert.equal(waitingCard.progress.entries.length, 2);

  // Inspect detail drawer payload
  const detailWhileWaiting = await httpJson(port, "GET", `/api/ui/tasks/${liveTaskId}`);
  assert.equal(detailWhileWaiting.status, 200);
  assert.equal(detailWhileWaiting.json.task.gitBranch, "feat/droid");
  assert.ok(detailWhileWaiting.json.task.timeline.some((s) => s.kind === "dispatch"));
  assert.ok(detailWhileWaiting.json.task.timeline.some((s) => s.kind === "plan"));
  assert.ok(detailWhileWaiting.json.task.timeline.some((s) => s.kind === "tool" && s.variant === "search"));
  assert.ok(detailWhileWaiting.json.task.timeline.some((s) => s.kind === "permission"));

  // 3. Approve permission via POST /api/ui/tasks/:taskId/permission -> completes!
  const approveRes = await httpJson(port, "POST", `/api/ui/tasks/${liveTaskId}/permission`, {
    requestId: waitingCard.pendingPermission.requestId,
    optionId: "allow_once",
    allow: true,
  });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.json.ok, true);

  let completedCard = null;
  for (let i = 0; i < 60; i += 1) {
    const listRes = await httpJson(port, "GET", "/api/ui/tasks?engine=droid");
    completedCard = listRes.json.columns.completed.find((c) => c.taskId === liveTaskId);
    if (completedCard) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(completedCard, "Approved Droid task must transition to completed column");
  assert.match(completedCard.resultSummary, /Permission decision=allow_once/);
  assert.equal(completedCard.progress?.done, 1, "completed card keeps the last plan snapshot");
  assert.equal(completedCard.progress?.total, 2);
  assert.ok(completedCard.progress.entries.length <= PROGRESS_CARD_TERMINAL_ENTRIES);

  // 4. Dispatch a held task and cancel it via POST /api/ui/tasks/:taskId/cancel -> moves to failed column
  const holdDisp = await httpJson(port, "POST", "/api/ui/tasks/dispatch", {
    engine: "droid",
    cwd: repoA,
    title: "Cancellable Droid task",
    prompt: "HOLD_FOR_CANCEL",
  });
  assert.equal(holdDisp.status, 200);
  const cancelTaskId = holdDisp.json.task.taskId;

  const cancelRes = await httpJson(port, "POST", `/api/ui/tasks/${cancelTaskId}/cancel`, {
    message: "User clicked stop",
  });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.json.ok, true);

  const afterCancel = await httpJson(port, "GET", "/api/ui/tasks?status=failed");
  const cancelledCard = afterCancel.json.columns.failed.find((c) => c.taskId === cancelTaskId);
  assert.ok(cancelledCard, "Cancelled task must appear in failed / cancelled column");
  assert.equal(cancelledCard.status, "cancelled");

  // 5. Plan event parsing robustness (T6-T8): dispatch held tasks and inspect their live cards
  async function dispatchHeldAndInspect(marker) {
    const disp = await httpJson(port, "POST", "/api/ui/tasks/dispatch", {
      engine: "droid",
      cwd: repoA,
      title: `Plan ${marker}`,
      prompt: `${marker} HOLD_FOR_CANCEL`,
    });
    assert.equal(disp.status, 200);
    const taskId = disp.json.task.taskId;
    let card = null;
    for (let i = 0; i < 75; i += 1) {
      const listRes = await httpJson(port, "GET", "/api/ui/tasks?engine=droid");
      card = Object.values(listRes.json.columns)
        .flat()
        .find((c) => c.taskId === taskId);
      // plan item + tool item => every plan-related event before the tool call has been applied
      if (card && card.stepCount >= 2) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(card && card.stepCount >= 2, `${marker} task must reach its tool step`);
    await httpJson(port, "POST", `/api/ui/tasks/${taskId}/cancel`, { message: "cleanup" });
    return card;
  }

  const markdownCard = await dispatchHeldAndInspect("PLAN_MARKDOWN");
  assert.equal(markdownCard.progress?.total, 2, "markdown plan_update must not wipe the items checklist");
  assert.equal(markdownCard.progress?.done, 1);

  const advanceCard = await dispatchHeldAndInspect("PLAN_ADVANCE");
  assert.equal(advanceCard.progress?.done, 1, "items plan_update snapshot must advance progress");
  assert.equal(advanceCard.progress?.total, 2);
  assert.equal(advanceCard.progress?.current?.content, "Apply fix");

  const malformedCard = await dispatchHeldAndInspect("PLAN_MALFORMED");
  assert.equal(malformedCard.progress?.total, 2, "malformed plan payload must not overwrite the checklist");
});

test("Task Board trilingual copy completeness and >=13px UI typography contract", async () => {
  for (const lang of ["zh", "en", "ja"]) {
    const copy = getUiCopy(lang);
    assert.ok(copy.desktop?.nav?.tasks, `${lang} missing desktop.nav.tasks`);
    assert.ok(copy.desktop?.tasks?.heading, `${lang} missing desktop.tasks.heading`);
    for (const col of ["queued", "working", "input_required", "completed", "failed"]) {
      assert.ok(copy.desktop?.tasks?.columns?.[col], `${lang} missing column label ${col}`);
    }
    assert.ok(copy.desktop?.tasks?.drawer?.timelineHeading, `${lang} missing drawer.timelineHeading`);
    assert.ok(copy.desktop?.tasks?.dispatchModal?.submitBtn, `${lang} missing dispatchModal.submitBtn`);
    for (const key of [
      "heading",
      "currentLabel",
      "pendingLabel",
      "completedLabel",
      "cancelledLabel",
      "expandBtn",
      "collapseBtn",
      "moreSuffix",
      "progressAria",
    ]) {
      assert.ok(copy.desktop?.tasks?.todo?.[key], `${lang} missing desktop.tasks.todo.${key}`);
    }
  }

  const jsxSrc = await readFile(
    new URL("../../desktop/renderer-src/components/TaskBoard.jsx", import.meta.url),
    "utf8"
  );
  // Ensure no sub-13px utility classes slip in
  assert.doesNotMatch(jsxSrc, /\btext-\[(?:[0-9]|1[0-2])(?:\.\d+)?px\]/, "TaskBoard.jsx must not use font sizes < 13px");
  assert.doesNotMatch(jsxSrc, /\btext-xs\b/, "TaskBoard.jsx must not use text-xs (12px)");
});
