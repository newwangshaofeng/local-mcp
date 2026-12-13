import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { redactSecrets, summarizeCallArgs, summarizeCallResult, sanitizeCallSummaryFields, CALL_SUMMARY_MAX_BYTES } from "../../src/core/call-summary.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createUiRouter } from "../../src/ui/api.js";
import {
  buildCallBoard,
  findCallDetail,
  groupCalls,
  inferGroupTitle,
  listDiskCalls,
  normalizeCalls,
  parseCaller,
} from "../../src/ui/call-board.js";
import { getUiCopy } from "../../src/ui/copy.js";

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-callboard-test-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  return dir;
}

function httpJson(port, method, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

const T0 = Date.parse("2026-12-13T04:00:00.000Z");
let seq = 0;
function rec({ caller = "Gemini:sessA", tool = "run_shell", startOffset, durationMs, ok = true, exitCode, argsSummary = "", cwd = "", taskId = "" }) {
  seq += 1;
  const startMs = T0 + startOffset;
  return {
    id: `call_test${String(seq).padStart(6, "0")}`,
    phase: "end",
    time: new Date(startMs + durationMs).toISOString(),
    startedAt: new Date(startMs).toISOString(),
    tool,
    ok,
    authKind: "secret-key",
    durationMs,
    caller,
    argsSummary,
    ...(cwd ? { cwd } : {}),
    ...(taskId ? { taskId } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}

test("call-board grouping: idle gap > 90s starts a new prompt group, measured from last end", () => {
  const records = [
    rec({ startOffset: 0, durationMs: 1000, argsSummary: "git status" }),
    rec({ startOffset: 5_000, durationMs: 1000, argsSummary: "cargo test" }),
    // 5s+1s end = 6s; next starts at 6s + 91s => new group
    rec({ startOffset: 97_000, durationMs: 500, argsSummary: "npm test" }),
    // 89s after the previous end => same group
    rec({ startOffset: 97_500 + 89_000, durationMs: 500, argsSummary: "npm run check" }),
  ];
  const calls = normalizeCalls(records, [], { now: T0 + 400_000 });
  const groups = groupCalls(calls, { now: T0 + 400_000 });
  assert.equal(groups.length, 2);
  const [newest, oldest] = groups;
  assert.equal(oldest.callCount, 2);
  assert.equal(oldest.title, "cargo test", "probe commands like git status are skipped for the title");
  assert.equal(newest.callCount, 2);
  assert.equal(newest.title, "npm test");
  assert.equal(newest.titleInferred, true);
});

test("call-board grouping: overlapping calls started < 2s apart form one parallel round", () => {
  const records = [
    rec({ tool: "computer_status", startOffset: 0, durationMs: 400 }),
    rec({ tool: "run_shell", startOffset: 150, durationMs: 1200, argsSummary: "git status --short" }),
    // sequential: starts after both ended -> round 2
    rec({ tool: "run_shell", startOffset: 4_000, durationMs: 48_000, argsSummary: "cargo clippy" }),
    // starts 1s after previous start but previous already ended? no: previous runs until 52s -> parallel
    rec({ tool: "read_file", startOffset: 5_000, durationMs: 300, argsSummary: "Cargo.toml" }),
    // fast sequential call after a short read: previous ended -> new round even though < 2s
    rec({ tool: "read_file", startOffset: 53_000, durationMs: 100, argsSummary: "a.rs" }),
    rec({ tool: "read_file", startOffset: 53_500, durationMs: 100, argsSummary: "b.rs" }),
  ];
  const groups = groupCalls(normalizeCalls(records), {});
  assert.equal(groups.length, 1);
  const rounds = groups[0].rounds;
  assert.deepEqual(rounds.map((r) => r.calls.length), [2, 2, 1, 1]);
  assert.equal(rounds[0].parallel, true);
  assert.equal(rounds[1].parallel, true);
  assert.equal(groups[0].title, "cargo clippy", "computer_status and git status probes are skipped for title inference");
});

test("call-board grouping: a long running command never splits the group", () => {
  const records = [rec({ startOffset: 0, durationMs: 200, argsSummary: "git status" })];
  const live = [
    {
      id: "call_live00000001",
      phase: "start",
      tool: "run_shell",
      caller: "Gemini:sessA",
      startedAt: new Date(T0 + 1_000).toISOString(),
      time: new Date(T0 + 1_000).toISOString(),
      argsSummary: "cargo build --release",
    },
  ];
  // A finished long command: started at 2s, took 5 minutes, next call right after it ends.
  const longDone = [
    rec({ startOffset: 0, durationMs: 200 }),
    rec({ startOffset: 2_000, durationMs: 300_000, argsSummary: "cargo build" }),
    rec({ startOffset: 302_500, durationMs: 100, argsSummary: "ls target" }),
  ];
  const g1 = groupCalls(normalizeCalls(longDone), {});
  assert.equal(g1.length, 1, "duration of a long command does not count towards the idle gap");
  assert.equal(g1[0].callCount, 3);

  const now = T0 + 600_000;
  const g2 = groupCalls(normalizeCalls(records, live, { now }), { now });
  assert.equal(g2.length, 1);
  assert.equal(g2[0].status, "running");
  const runningCall = g2[0].calls.find((c) => c.id === "call_live00000001");
  assert.equal(runningCall.status, "running");
  assert.equal(runningCall.durationMs, 599_000);
});

test("call-board: sessions are keyed by caller and failures/exit codes map to columns", () => {
  const records = [
    rec({ caller: "Gemini:s1", startOffset: 0, durationMs: 100, argsSummary: "ok" }),
    rec({ caller: "Claude:s2", startOffset: 100, durationMs: 100, ok: true, exitCode: 1, argsSummary: "npm test" }),
    rec({ caller: "Claude:s2", tool: "agent_dispatch", startOffset: 600, durationMs: 100, argsSummary: "target=droid · Build exe", taskId: "tsk_wait" }),
    rec({ caller: "Claude:s2", tool: "edit_file", startOffset: 900, durationMs: 50, ok: false, argsSummary: "src/a.js" }),
    { time: new Date(T0 + 2_000).toISOString(), tool: "ui_session_rename", ok: true, authKind: "ui-session" },
    // legacy record without id/startedAt still shows up
    { time: new Date(T0 + 3_000).toISOString(), tool: "read_file", ok: true, authKind: "secret-key", durationMs: 20, caller: "Muse:s3" },
  ];
  const board = buildCallBoard({
    records,
    since: "all",
    now: T0 + 10_000,
    lookupTask: (id) => (id === "tsk_wait" ? { status: "input_required" } : null),
  });
  assert.equal(board.stats.totalCalls, 5, "ui_* records are not MCP calls");
  assert.equal(board.stats.sessions, 3);
  assert.equal(board.counts.failed, 2);
  assert.equal(board.counts.waiting, 1);
  assert.equal(board.columns.waiting[0].tool, "agent_dispatch");
  assert.equal(board.columns.waiting[0].taskStatus, "input_required");
  assert.equal(board.counts.completed, 2);
  assert.deepEqual(board.facets.clients.map((c) => c.value).sort(), ["Claude", "Gemini", "Muse"]);

  const onlyClaude = buildCallBoard({ records, since: "all", client: "claude", now: T0 + 10_000 });
  assert.equal(onlyClaude.groups.length, 1);
  assert.equal(onlyClaude.groups[0].client, "Claude");
  const byQuery = buildCallBoard({ records, since: "all", q: "src/a.js", now: T0 + 10_000 });
  assert.equal(byQuery.stats.totalCalls, 5);
  assert.equal(byQuery.groups.length, 1);
  assert.equal(byQuery.groups[0].matchedCount, 1);
  const byTitle = buildCallBoard({ records, since: "all", q: "Build exe", now: T0 + 10_000 });
  assert.equal(byTitle.groups[0].title, "Build exe", "agent_dispatch title wins title inference");
  assert.equal(byTitle.groups[0].matchedCount, 3, "searching the inferred prompt title returns the whole group");
  const failedOnly = buildCallBoard({ records, since: "all", status: "failed", now: T0 + 10_000 });
  assert.equal(failedOnly.columns.failed.length, 2);
  assert.equal(failedOnly.columns.completed.length, 0);

  const detail = findCallDetail({ records, id: board.columns.waiting[0].id, lookupTask: () => ({ status: "input_required" }) });
  assert.equal(detail.call.column, "waiting");
  assert.equal(detail.group.callCount, 3);
  assert.equal(parseCaller("Amazon Quick Suite MCP Client:lmcp_sid_x").client, "Amazon Quick Suite MCP Client");
  assert.equal(inferGroupTitle([{ tool: "agent_dispatch", argsSummary: "target=droid · engine=droid · Build release" }]), "Build release");
});

test("call-summary: secrets are redacted and file contents never enter summaries", () => {
  const shell = summarizeCallArgs("run_shell", {
    command: "curl -H 'Authorization: Bearer abcdefghijklmnop123' https://x.test?token=supersecret123 --password hunter22 && echo sk-abcdefghijklmnopqrstuvwxyz",
    cwd: "D:\\workspace\\repo",
  });
  assert.equal(shell.kind, "exec");
  assert.equal(shell.cwd, "D:\\workspace\\repo");
  assert.doesNotMatch(shell.argsSummary, /abcdefghijklmnop123|supersecret123|hunter22|sk-abcdefghijklmnopqrstuvwxyz/);
  assert.match(shell.argsSummary, /\[REDACTED\]/);
  assert.ok(shell.argsSummary.length <= 200);

  const write = summarizeCallArgs("write_file", { path: "D:/repo/secret.txt", content: "TOP SECRET FILE BODY" });
  assert.equal(write.kind, "write");
  assert.doesNotMatch(write.argsSummary, /TOP SECRET FILE BODY/);
  const writeRes = summarizeCallResult("write_file", { content: "a\nb\nc" }, { structuredContent: { bytesWritten: 5, mode: "create", totalSize: 5 } });
  assert.match(writeRes.resultSummary, /wrote 5 B/);
  assert.doesNotMatch(writeRes.resultSummary, /a\nb/);

  const generic = summarizeCallArgs("some_future_tool", { secret_key: "abc12345", token: "t", nested: { password: "p" }, keep: "visible" });
  assert.doesNotMatch(generic.argsSummary, /abc12345|"token"|password/);
  assert.match(generic.argsSummary, /visible/);

  const readRes = summarizeCallResult("read_file", {}, { content: [{ type: "text", text: "FILE BODY" }], structuredContent: { bytesRead: 2048, size: 4096, content: "FILE BODY", eof: false } });
  assert.doesNotMatch(readRes.resultSummary, /FILE BODY/);
  assert.match(readRes.resultSummary, /2\.0 KB/);

  const shellRes = summarizeCallResult(
    "run_shell",
    {},
    { structuredContent: { exitCode: 2, stdout: { text: Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n") }, stderr: { text: "boom token=leak123456" } } }
  );
  assert.equal(shellRes.exitCode, 2);
  assert.match(shellRes.resultSummary, /^exit 2/);
  assert.equal(shellRes.outTail.split("\n").filter((l) => l.startsWith("line")).length, 5);
  assert.doesNotMatch(shellRes.outTail, /leak123456/);

  const patch = summarizeCallArgs("apply_patch", { patch: "*** Begin Patch\n*** Update File: src/a.js\n@@\n-x\n+password=hunter2\n*** End Patch" });
  assert.equal(patch.argsSummary, "1 file(s): src/a.js");

  assert.equal(redactSecrets("x-secret-key: abc123def"), "x-secret-key: [REDACTED]");
  const huge = sanitizeCallSummaryFields({ argsSummary: "a".repeat(5000), resultSummary: "b".repeat(5000), outTail: "c".repeat(5000), cwd: "d".repeat(5000) });
  const totalBytes = Object.values(huge).reduce((acc, v) => acc + Buffer.byteLength(v), 0);
  assert.ok(totalBytes <= CALL_SUMMARY_MAX_BYTES, `summary total ${totalBytes} must be <= ${CALL_SUMMARY_MAX_BYTES}`);
});

test("call-board end-to-end: registry emits start/end events, API groups them, summaries can be disabled", async (t) => {
  const dir = await makeTempDir(t);
  await writeFile(path.join(dir, "a.txt"), "hello\n", "utf8");
  const envFile = path.join(dir, ".env");
  await writeFile(envFile, "AUDIT_CALL_SUMMARIES=1\n", "utf8");
  const config = createRuntimeConfig({
    cwd: dir,
    env: {
      SECRET_KEY: "callboard-secret-key",
      CONNECTION_MODE: "local",
      LOCAL_CONTROL_ROOTS: dir,
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      ALLOW_UNSAFE_SHELL: "1",
      ALLOW_AGENTS: "1",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: dir,
    defaultCwd: dir,
    getAllowedRoots: () => [dir],
    resolveAllowedCwd: async (p) => p || dir,
    config,
  });
  t.after(async () => {
    await hub.close?.();
  });
  const registry = createToolRegistry({ config, auth, audit, agentHub: hub });
  const ctx = { kind: "secret-key", caller: { id: "Gemini:sess-e2e" } };

  const events = [];
  const off = audit.onEvent((ev) => events.push(ev));
  await registry.callTool({ params: { name: "read_file", arguments: { path: path.join(dir, "a.txt") } } }, ctx);
  await registry.callTool({ params: { name: "write_file", arguments: { path: path.join(dir, "b.txt"), content: "PRIVATE BODY\n" } } }, ctx);
  off();

  assert.deepEqual(events.map((e) => `${e.tool}:${e.phase}`), ["read_file:start", "read_file:end", "write_file:start", "write_file:end"]);
  assert.equal(events[0].id, events[1].id, "start and end share the call id");
  assert.equal(events[1].startedAt, events[0].startedAt);
  assert.equal(events[1].kind, "read");
  assert.match(events[1].resultSummary, /read 6 B/);
  assert.equal(events[3].kind, "write");
  assert.ok(audit.live().length === 0, "finished calls leave the live set");
  const persisted = await readFile(path.join(config.state.auditDir, "actions.jsonl"), "utf8");
  assert.doesNotMatch(persisted, /PRIVATE BODY/);
  assert.doesNotMatch(persisted, /"phase":"start"/, "start events are not persisted");
  assert.equal(audit.recent(10).length, 2, "recent() only lists finished calls");

  // In-flight call is visible as running via the live set.
  audit.start({ id: "call_inflight000001", tool: "run_shell", caller: "Gemini:sess-e2e", authKind: "secret-key", startedAt: new Date().toISOString(), argsSummary: "cargo build", phase: "start" });

  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: dir, dbPath: "" });
  const srv = http.createServer((req, res) => {
    void router.handle(req, res, new URL(req.url || "/", "http://127.0.0.1"));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    router.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(() => r()));
  });
  const port = srv.address().port;

  const list = await httpJson(port, "GET", "/api/ui/calls");
  assert.equal(list.status, 200);
  assert.equal(list.json.ok, true);
  assert.equal(list.json.stats.totalCalls, 3);
  assert.equal(list.json.stats.running, 1);
  assert.equal(list.json.groups.length, 1);
  assert.equal(list.json.groups[0].client, "Gemini");
  assert.equal(list.json.groups[0].status, "running");
  assert.equal(list.json.columns.running[0].id, "call_inflight000001");
  assert.equal(list.json.summariesEnabled, true);

  const byTool = await httpJson(port, "GET", "/api/ui/calls?tool=write_file");
  assert.equal(byTool.json.groups[0].matchedCount, 1);

  const firstId = events[1].id;
  const detail = await httpJson(port, "GET", `/api/ui/calls/${firstId}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.call.tool, "read_file");
  assert.equal(detail.json.call.round, 1);
  assert.equal(detail.json.group.callCount, 3);
  const missing = await httpJson(port, "GET", "/api/ui/calls/call_doesnotexist");
  assert.equal(missing.status, 404);

  // Disabling summaries falls back to the legacy audit fields (plus id/phase/kind for grouping).
  config.state.auditCallSummaries = false;
  const ev2 = [];
  const off2 = audit.onEvent((ev) => ev2.push(ev));
  await registry.callTool({ params: { name: "run_shell", arguments: { command: "echo hi", cwd: dir } } }, ctx);
  off2();
  const end = ev2.find((e) => e.phase === "end");
  assert.ok(end, "end event emitted");
  assert.equal(end.argsSummary, undefined);
  assert.equal(end.resultSummary, undefined);
  assert.equal(end.cwd, undefined);
  assert.equal(end.outTail, undefined);
  assert.equal(end.exitCode, 0, "exit code is kept so failures still show as failed");

  const disk = listDiskCalls({ auditDir: config.state.auditDir, since: "all" });
  assert.equal(disk.liveConnected, false);
  assert.equal(disk.stats.totalCalls, 3);
});

test("call-board copy: zh/en/ja expose the same calls keys and CallBoard.jsx keeps font sizes >= 13px", async () => {
  const flatten = (obj, prefix = "") =>
    Object.entries(obj).flatMap(([k, v]) => (v && typeof v === "object" ? flatten(v, `${prefix}${k}.`) : [`${prefix}${k}`]));
  const zh = getUiCopy("zh").desktop;
  const keys = flatten(zh.calls).sort();
  assert.ok(keys.length > 30);
  assert.ok(zh.nav.calls);
  for (const lang of ["en", "ja"]) {
    const copy = getUiCopy(lang).desktop;
    assert.ok(copy.nav.calls, `${lang} nav.calls`);
    assert.deepEqual(flatten(copy.calls).sort(), keys, `${lang} desktop.calls keys match zh`);
  }
  const jsxSrc = await readFile(new URL("../../desktop/renderer-src/components/CallBoard.jsx", import.meta.url), "utf8");
  assert.doesNotMatch(jsxSrc, /\btext-\[(?:[0-9]|1[0-2])(?:\.\d+)?px\]/, "CallBoard.jsx must not use font sizes < 13px");
  assert.doesNotMatch(jsxSrc, /\btext-xs\b/, "CallBoard.jsx must not use text-xs (12px)");
});
