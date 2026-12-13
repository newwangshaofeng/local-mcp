import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  FilePenLine,
  FileText,
  FolderOpen,
  Kanban,
  ListTree,
  Loader2,
  Monitor,
  RefreshCw,
  ScrollText,
  Search,
  ShieldAlert,
  Terminal,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { ICON_CLS, ICON_SIZE, ICON_STROKE } from "@/lib/icons";

const BOARD_COLUMNS = [
  { id: "waiting", dot: "bg-amber-600 dark:bg-amber-400", accent: "border-t-amber-600 dark:border-t-amber-400", pulse: true },
  { id: "running", dot: "bg-[#e0ac42] dark:bg-[#dfb053]", accent: "border-t-[#e0ac42] dark:border-t-[#dfb053]", pulse: true },
  { id: "completed", dot: "bg-[#1b8a5a] dark:bg-[#3fb984]", accent: "border-t-[#1b8a5a] dark:border-t-[#3fb984]" },
  { id: "failed", dot: "bg-[#d13838] dark:bg-[#e55353]", accent: "border-t-[#d13838] dark:border-t-[#e55353]" },
];

const STATUS_DOT = {
  running: "bg-[#e0ac42] dark:bg-[#dfb053] animate-pulse",
  waiting: "bg-amber-600 dark:bg-amber-400 animate-pulse",
  completed: "bg-[#1b8a5a] dark:bg-[#3fb984]",
  failed: "bg-[#d13838] dark:bg-[#e55353]",
};

const KIND_ICON = { read: FileText, write: FilePenLine, exec: Terminal, gui: Monitor, dispatch: Bot, other: Wrench };

function fill(template, vars) {
  return String(template || "").replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : ""));
}

export function formatCallDuration(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 1000) return `${(n / 1000).toFixed(1)}s`;
  if (n < 10_000) return `${(n / 1000).toFixed(1)}s`;
  if (n < 60_000) return `${Math.round(n / 1000)}s`;
  const totalSec = Math.floor(n / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

function clock(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((v) => String(v).padStart(2, "0")).join(":");
}

function shortClock(iso) {
  return clock(iso).slice(0, 5);
}

function callColumn(call) {
  return call?.column || (call?.status === "running" ? "running" : call?.status === "failed" ? "failed" : "completed");
}

function liveDuration(call, nowMs) {
  if (call?.status === "running" && call.startedAt) return Math.max(0, nowMs - Date.parse(call.startedAt));
  return call?.durationMs || 0;
}

function authLabel(kind, copy) {
  const k = String(kind || "");
  if (k === "secret-key" || k === "secret") return copy.authKinds.secretKey;
  if (k === "oauth") return copy.authKinds.oauth;
  if (k === "ui-session") return copy.authKinds.uiSession;
  return k || copy.authKinds.other;
}

function StatusChip({ call, copy }) {
  const col = callColumn(call);
  const map = {
    completed: { cls: "border-[#1b8a5a] text-[#1b8a5a] dark:border-[#3fb984] dark:text-[#3fb984]", Icon: Check, label: copy.status.completed },
    running: { cls: "border-[#e0ac42] bg-[#e0ac42]/12 text-[#9a6b12] dark:border-[#dfb053] dark:text-[#dfb053]", Icon: Loader2, label: copy.status.running, spin: true },
    failed: { cls: "border-[#d13838] text-[#d13838] dark:border-[#e55353] dark:text-[#e55353]", Icon: X, label: copy.status.failed },
    waiting: { cls: "border-amber-600 bg-amber-600 text-white dark:border-amber-400 dark:bg-amber-400 dark:text-[#16130d]", Icon: ShieldAlert, label: copy.status.waiting },
  };
  const m = map[col] || map.completed;
  return (
    <span className={`inline-flex h-6 shrink-0 items-center gap-1 rounded-[2px] border px-1.5 font-mono text-[13px] whitespace-nowrap ${m.cls}`}>
      <m.Icon size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={`${ICON_CLS.xs} ${m.spin ? "animate-spin" : ""}`} />
      {m.label}
    </span>
  );
}

function KindChip({ kind, copy }) {
  const k = KIND_ICON[kind] ? kind : "other";
  const Icon = KIND_ICON[k];
  return (
    <span className="inline-flex h-6 shrink-0 items-center gap-1 rounded-[2px] border border-border px-1.5 font-mono text-[13px] whitespace-nowrap text-muted-foreground">
      <Icon size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
      {copy.kinds[k]}
    </span>
  );
}

function GroupStatusChip({ group, copy }) {
  const st = group.status;
  const label = st === "running" ? copy.status.groupRunning : st === "failed" ? copy.status.groupFailed : copy.status.groupCompleted;
  const cls =
    st === "running"
      ? "border-[#e0ac42] bg-[#e0ac42]/12 text-[#9a6b12] dark:border-[#dfb053] dark:text-[#dfb053]"
      : st === "failed"
        ? "border-[#d13838] text-[#d13838] dark:border-[#e55353] dark:text-[#e55353]"
        : "border-[#1b8a5a] text-[#1b8a5a] dark:border-[#3fb984] dark:text-[#3fb984]";
  return <span className={`inline-flex h-6 shrink-0 items-center rounded-[2px] border px-1.5 font-mono text-[13px] whitespace-nowrap ${cls}`}>{label}</span>;
}

function PaneHead({ children, count, dotClass }) {
  return (
    <div className="hg-hatch flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
      <div className="flex min-w-0 items-center gap-2">
        {dotClass && <span className={`size-2 shrink-0 rounded-full ${dotClass}`} />}
        <span className="truncate text-[13.5px] font-semibold text-foreground">{children}</span>
      </div>
      {count !== undefined && count !== null && count !== "" && (
        <span className="shrink-0 rounded-[2px] border border-foreground/20 bg-background px-1.5 py-0.5 font-mono text-[13px] font-semibold text-foreground tabular-nums">
          {count}
        </span>
      )}
    </div>
  );
}

function CallCard({ call, selected, onSelect, nowMs, copy, fromTitle, indent = false }) {
  const col = callColumn(call);
  const running = col === "running";
  const waiting = col === "waiting";
  const dur = liveDuration(call, nowMs);
  return (
    <button
      type="button"
      onClick={() => onSelect(call)}
      className={`relative block w-full cursor-pointer rounded-[2px] border bg-card px-3 py-2.5 text-left transition-colors ${
        selected
          ? "border-foreground shadow-[3px_3px_0_rgba(22,21,19,0.14)] dark:border-[#dfb053]"
          : waiting
            ? "border-amber-600/70 bg-amber-50/60 hover:border-amber-600 dark:border-amber-400/60 dark:bg-amber-400/5"
            : "border-border hover:border-foreground/35"
      } ${indent ? "ml-5" : ""}`}
      style={indent ? { width: "calc(100% - 1.25rem)" } : undefined}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-[14px] font-semibold text-foreground">{call.tool}</span>
        <KindChip kind={call.kind} copy={copy} />
        <StatusChip call={call} copy={copy} />
        <span className="ml-auto font-mono text-[13px] text-muted-foreground tabular-nums">
          {running ? fill(copy.runningFor, { t: formatCallDuration(dur) }) : formatCallDuration(dur)}
        </span>
      </div>
      {call.argsSummary ? (
        <div className="mt-2 rounded-[2px] border border-border bg-background px-2.5 py-1.5 font-mono text-[13px] leading-relaxed break-all whitespace-pre-wrap text-foreground">
          {call.argsSummary}
        </div>
      ) : null}
      {(call.resultSummary || (!running && !call.argsSummary)) && (
        <div className="mt-2 text-[13px] leading-relaxed text-foreground/85">
          <span className="font-mono font-semibold">{copy.resultLabel}</span>
          <span className="text-muted-foreground"> · </span>
          <span className="break-all">{call.resultSummary || copy.noSummary}</span>
        </div>
      )}
      {call.outTail ? (
        <pre className="mt-1.5 max-h-[112px] overflow-hidden rounded-[2px] bg-[#161513] px-2.5 py-2 font-mono text-[13px] leading-snug break-all whitespace-pre-wrap text-[#e8e5dd] dark:border dark:border-border">
          {call.outTail}
        </pre>
      ) : null}
      {running && (
        <div className="mt-2 h-1.5 overflow-hidden border border-border bg-background">
          <div className="h-full w-1/3 animate-pulse bg-[#e0ac42] dark:bg-[#dfb053]" />
        </div>
      )}
      {fromTitle ? (
        <div className="mt-2 truncate text-[13px] text-muted-foreground">
          {copy.fromPrompt} · {fromTitle}
        </div>
      ) : null}
    </button>
  );
}

function SessionCard({ group, selected, onSelect, copy, nowMs }) {
  const dur = group.status === "running" ? Math.max(group.durationMs, nowMs - Date.parse(group.startedAt)) : group.durationMs;
  return (
    <button
      type="button"
      onClick={() => onSelect(group)}
      className={`block w-full cursor-pointer rounded-[2px] border border-l-4 bg-card p-3 text-left transition-colors ${
        selected
          ? "border-foreground border-l-[#e0ac42] shadow-[3px_3px_0_rgba(22,21,19,0.14)] dark:border-[#dfb053] dark:border-l-[#dfb053]"
          : "border-border border-l-foreground/30 hover:border-foreground/35"
      }`}
    >
      <div className="flex items-center gap-2">
        <span className={`size-2 shrink-0 rounded-full ${STATUS_DOT[group.status] || STATUS_DOT.completed}`} />
        <span className="max-w-[150px] truncate rounded-[2px] border border-foreground/25 bg-background px-1.5 font-mono text-[13px] font-semibold">
          {group.client}
        </span>
        <GroupStatusChip group={group} copy={copy} />
        <span className="ml-auto font-mono text-[13px] text-muted-foreground tabular-nums">{shortClock(group.startedAt)}</span>
      </div>
      <div className="mt-2 line-clamp-2 text-[14px] leading-snug font-semibold text-foreground" title={copy.inferredTip}>
        {group.title || group.tools?.[0]}
      </div>
      <div className="mt-1.5 flex flex-wrap gap-3 font-mono text-[13px] text-muted-foreground tabular-nums">
        <span>{fill(copy.roundsUnit, { n: group.roundCount })}</span>
        <span>{fill(copy.callsUnit, { n: group.callCount })}</span>
        <span>{formatCallDuration(dur)}</span>
      </div>
      {group.cwd ? <div className="mt-1.5 truncate font-mono text-[13px] text-muted-foreground">▸ {group.cwd}</div> : null}
    </button>
  );
}

function DetailRow({ label, children, mono = true }) {
  return (
    <>
      <dt className="font-mono text-[13px] text-muted-foreground">{label}</dt>
      <dd className={`min-w-0 text-[13px] break-all text-foreground ${mono ? "font-mono" : ""}`}>{children || "—"}</dd>
    </>
  );
}

function CallDetail({ call, group, copy, nowMs, api, pushToast, onOpenLogs, onOpenTasks, onClose }) {
  const [copied, setCopied] = useState(false);
  if (!call) {
    return <div className="flex flex-1 items-center justify-center p-6 text-center text-[13px] text-muted-foreground">{copy.emptySelect}</div>;
  }
  const copyJson = async () => {
    const text = JSON.stringify(call, null, 2);
    try {
      if (api?.invoke) await api.invoke("copyText", { text });
      else await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
      pushToast?.(copy.drawer.copied);
    } catch (err) {
      pushToast?.(err?.message || String(err), true);
    }
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-3">
      <div className="flex items-center gap-2">
        <span className="truncate font-mono text-[17px] font-semibold text-foreground">{call.tool}</span>
        <StatusChip call={call} copy={copy} />
        <button
          type="button"
          aria-label={copy.drawer.closeAria}
          onClick={onClose}
          className="ml-auto inline-flex size-7 cursor-pointer items-center justify-center rounded-[2px] text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
        </button>
      </div>
      <dl className="grid grid-cols-[88px_1fr] gap-x-2.5 gap-y-1.5">
        <DetailRow label={copy.drawer.client}>{call.client}</DetailRow>
        <DetailRow label={copy.drawer.caller}>{call.caller}</DetailRow>
        <DetailRow label={copy.drawer.prompt} mono={false}>
          {group?.title || call.groupTitle}
          <span className="ml-1.5 inline-block rounded-[2px] border border-border px-1 font-mono text-[13px] whitespace-nowrap text-muted-foreground" title={copy.inferredTip}>
            {copy.inferredChip}
          </span>
        </DetailRow>
        <DetailRow label={copy.drawer.round}>{call.round ? fill(copy.roundLabel, { n: call.round }) : "—"}</DetailRow>
        <DetailRow label={copy.drawer.cwd}>{call.cwd}</DetailRow>
        <DetailRow label={copy.drawer.started}>{clock(call.startedAt)}</DetailRow>
        <DetailRow label={copy.drawer.duration}>{formatCallDuration(liveDuration(call, nowMs))}</DetailRow>
        <DetailRow label={copy.drawer.auth}>{authLabel(call.authKind, copy)}</DetailRow>
        {call.exitCode !== undefined && <DetailRow label={copy.drawer.exitCode}>{String(call.exitCode)}</DetailRow>}
        {call.taskId ? (
          <DetailRow label={copy.drawer.taskId}>
            {call.taskId}
            {call.taskStatus ? <span className="text-muted-foreground"> · {call.taskStatus}</span> : null}
          </DetailRow>
        ) : null}
      </dl>
      <div>
        <div className="border-b border-border pb-1.5 font-mono text-[13px] font-semibold text-foreground">{copy.drawer.argsHeading}</div>
        <div className="mt-2 rounded-[2px] bg-[#161513] px-3 py-2.5 font-mono text-[13px] leading-relaxed break-all whitespace-pre-wrap text-[#e8e5dd] dark:border dark:border-border">
          {call.argsSummary || copy.noSummary}
        </div>
      </div>
      {callColumn(call) !== "running" && (
        <div>
          <div className="border-b border-border pb-1.5 font-mono text-[13px] font-semibold text-foreground">{copy.drawer.resultHeading}</div>
          <div className="mt-2 text-[13px] leading-relaxed break-all text-foreground">{call.resultSummary || copy.noSummary}</div>
        </div>
      )}
      {call.outTail ? (
        <div>
          <div className="border-b border-border pb-1.5 font-mono text-[13px] font-semibold text-foreground">{copy.drawer.outputHeading}</div>
          <pre className="mt-2 rounded-[2px] bg-[#161513] px-3 py-2.5 font-mono text-[13px] leading-snug break-all whitespace-pre-wrap text-[#e8e5dd] dark:border dark:border-border">
            {call.outTail}
          </pre>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" className="gap-1.5 text-[13px]" onClick={() => void copyJson()}>
          {copied ? (
            <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
          ) : (
            <Copy size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
          )}
          <span>{copy.drawer.copyJson}</span>
        </Button>
        {onOpenLogs && (
          <Button type="button" size="sm" variant="outline" className="gap-1.5 text-[13px]" onClick={onOpenLogs}>
            <ScrollText size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
            <span>{copy.drawer.openLogs}</span>
          </Button>
        )}
        {call.taskId && onOpenTasks && (
          <Button type="button" size="sm" variant="outline" className="gap-1.5 text-[13px]" onClick={onOpenTasks}>
            <Kanban size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
            <span>{copy.drawer.openTask}</span>
          </Button>
        )}
        {call.cwd && api?.invoke && (
          <Button type="button" size="sm" variant="outline" className="gap-1.5 text-[13px]" onClick={() => void api.invoke("openPath", { path: call.cwd }).catch(() => {})}>
            <FolderOpen size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
            <span>{copy.drawer.cwd}</span>
          </Button>
        )}
      </div>
    </div>
  );
}

function StatCard({ label, value, unit, tone }) {
  const top =
    tone === "warn"
      ? "border-t-amber-600 dark:border-t-amber-400"
      : tone === "ok"
        ? "border-t-[#1b8a5a] dark:border-t-[#3fb984]"
        : "border-t-foreground/30";
  const valueCls = tone === "warn" ? "text-amber-700 dark:text-amber-400" : "text-foreground";
  return (
    <div className={`hg-panel rounded-[2px] border-t-[3px] px-3.5 py-2.5 ${top}`}>
      <div className="font-mono text-[13px] text-muted-foreground">{label}</div>
      <div className={`mt-0.5 font-mono text-[22px] font-semibold tabular-nums ${valueCls}`}>
        {value}
        {unit ? <span className="ml-1 text-[13.5px] font-medium text-muted-foreground">{unit}</span> : null}
      </div>
    </div>
  );
}

function FilterSelect({ value, onChange, allLabel, options, width = "w-[152px]" }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className={`h-8 ${width} text-[13px]`}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">{allLabel}</SelectItem>
        {options.map((opt) => (
          <SelectItem key={opt.value} value={opt.value}>
            {opt.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function compactPath(p) {
  const str = String(p || "");
  const parts = str.split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : str;
}

export function CallBoard({ api, cCopy, state, pushToast, onActiveCountChange, onOpenLogs, onOpenTasks, onToggleSummaries }) {
  const copy = cCopy;
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [view, setView] = useState("trace");
  const [live, setLive] = useState(true);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [clientFilter, setClientFilter] = useState("all");
  const [toolFilter, setToolFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [cwdFilter, setCwdFilter] = useState("all");
  const [selectedGroupId, setSelectedGroupId] = useState("");
  const [selectedCallId, setSelectedCallId] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [wide, setWide] = useState(() => (typeof window === "undefined" ? true : window.innerWidth >= 1280));
  const fetchSeqRef = useRef(0);
  const eventTimerRef = useRef(null);
  const liveRef = useRef(live);
  liveRef.current = live;

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onResize = () => setWide(window.innerWidth >= 1280);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => clearTimeout(t);
  }, [search]);

  const fetchBoard = useCallback(
    async ({ silent = false } = {}) => {
      if (!api) return;
      const seq = ++fetchSeqRef.current;
      if (!silent) setLoading(true);
      try {
        const res = await api.invoke("listCalls", {
          client: clientFilter,
          tool: toolFilter,
          status: statusFilter,
          cwd: cwdFilter,
          q: debouncedSearch,
        });
        if (seq !== fetchSeqRef.current) return;
        setData(res || null);
        setError("");
        setNowMs(Date.now());
      } catch (err) {
        if (seq !== fetchSeqRef.current) return;
        setError(err?.message || String(err));
      } finally {
        if (seq === fetchSeqRef.current) setLoading(false);
      }
    },
    [api, clientFilter, toolFilter, statusFilter, cwdFilter, debouncedSearch]
  );

  useEffect(() => {
    void fetchBoard();
  }, [fetchBoard]);

  // Live push: call_start / call_end events trigger a debounced silent refetch.
  useEffect(() => {
    if (!api) return undefined;
    const subscribe = api.onCallEvent || api.onAuditEvent;
    if (typeof subscribe !== "function") return undefined;
    const off = subscribe((ev) => {
      if (!liveRef.current) return;
      if (ev && ev.tool && String(ev.tool).startsWith("ui_")) return;
      if (eventTimerRef.current) clearTimeout(eventTimerRef.current);
      eventTimerRef.current = setTimeout(() => void fetchBoard({ silent: true }), 350);
    });
    return () => {
      off?.();
      if (eventTimerRef.current) clearTimeout(eventTimerRef.current);
    };
  }, [api, fetchBoard]);

  // Safety poll (missed events, offline snapshot) and elapsed-time tick for running calls.
  useEffect(() => {
    if (!live) return undefined;
    const poll = setInterval(() => void fetchBoard({ silent: true }), 15000);
    return () => clearInterval(poll);
  }, [live, fetchBoard]);

  const runningCount = Number(data?.stats?.running || 0);
  const waitingCount = Number(data?.stats?.waiting || 0);
  useEffect(() => {
    if (!runningCount) return undefined;
    const tick = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [runningCount]);

  useEffect(() => {
    onActiveCountChange?.(runningCount + waitingCount);
  }, [runningCount, waitingCount, onActiveCountChange]);

  const groups = data?.groups || [];
  const selectedGroup = useMemo(() => groups.find((g) => g.id === selectedGroupId) || groups[0] || null, [groups, selectedGroupId]);

  const callIndex = useMemo(() => {
    const map = new Map();
    for (const g of groups) for (const r of g.rounds || []) for (const c of r.calls || []) map.set(c.id, { call: c, group: g });
    for (const col of Object.values(data?.columns || {})) for (const c of col || []) if (!map.has(c.id)) map.set(c.id, { call: c, group: null });
    return map;
  }, [groups, data]);

  const selected = selectedCallId ? callIndex.get(selectedCallId) : null;
  const selectedCall = selected?.call || null;
  const selectedCallGroup = selected?.group || groups.find((g) => g.id === selectedCall?.groupId) || null;

  const onSelectGroup = (g) => {
    setSelectedGroupId(g.id);
    const calls = (g.rounds || []).flatMap((r) => r.calls || []);
    const pick = calls.find((c) => callColumn(c) === "running") || calls[calls.length - 1];
    setSelectedCallId(pick?.id || "");
  };

  const onSelectCall = (c) => {
    setSelectedCallId(c.id);
    if (c.groupId) setSelectedGroupId(c.groupId);
  };

  const stats = data?.stats || {};
  const successRate = stats.successRate === null || stats.successRate === undefined ? "—" : (stats.successRate * 100).toFixed(1);
  const facets = data?.facets || { clients: [], tools: [], cwds: [] };
  const statusOptions = BOARD_COLUMNS.map((c) => ({ value: c.id, label: copy.columns[c.id] }));
  const summariesEnabled = state?.settings?.auditCallSummaries !== false && data?.summariesEnabled !== false;
  const isEmpty = !loading && !error && Number(stats.totalCalls || 0) === 0;

  const renderTrace = () => (
    <div className="grid min-h-0 flex-1 grid-cols-[300px_minmax(0,1fr)] gap-3 xl:grid-cols-[320px_minmax(0,1fr)_360px]">
      <section className="hg-panel flex min-h-0 flex-col overflow-hidden rounded-[2px]">
        <PaneHead count={groups.length} dotClass={runningCount ? STATUS_DOT.running : "bg-foreground/30"}>
          {copy.sessionsPane}
        </PaneHead>
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3">
          {groups.map((g) => (
            <SessionCard key={g.id} group={g} selected={selectedGroup?.id === g.id} onSelect={onSelectGroup} copy={copy} nowMs={nowMs} />
          ))}
          {groups.length === 0 && <div className="py-8 text-center text-[13px] text-muted-foreground">{copy.emptyColumn}</div>}
        </div>
      </section>

      <section className="hg-panel flex min-h-0 flex-col overflow-hidden rounded-[2px]">
        <PaneHead count={selectedGroup ? `${fill(copy.roundsUnit, { n: selectedGroup.roundCount })} / ${fill(copy.callsUnit, { n: selectedGroup.callCount })}` : ""}>
          {selectedGroup ? `${selectedGroup.client} · ${copy.tracePane}` : copy.tracePane}
        </PaneHead>
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
          {selectedGroup ? (
            <>
              <div className="rounded-[2px] bg-[#161513] px-3.5 py-3 text-[#f8f7f4] dark:border dark:border-[#dfb053]/30">
                <div className="flex items-center gap-2 font-mono text-[13px] text-[#e0ac42]">
                  <span>
                    {copy.promptTag} · {shortClock(selectedGroup.startedAt)} · {selectedGroup.client}
                  </span>
                  <span className="rounded-[2px] border border-[#e0ac42]/60 px-1 text-[13px]" title={copy.inferredTip}>
                    {copy.inferredChip}
                  </span>
                </div>
                <p className="mt-1.5 text-[14px] leading-relaxed break-all">{selectedGroup.title}</p>
                {selectedGroup.cwd ? <div className="mt-1.5 font-mono text-[13px] break-all text-[#b9b3a6]">▸ {selectedGroup.cwd}</div> : null}
              </div>
              {(selectedGroup.rounds || []).map((r) => (
                <div key={r.index} className="mt-1">
                  <div className="my-2 flex items-center gap-2.5">
                    <span className="rounded-[2px] bg-foreground px-2.5 py-0.5 font-mono text-[13px] font-semibold text-background dark:bg-[#dfb053] dark:text-[#16130d]">
                      {fill(copy.roundLabel, { n: r.index })}
                    </span>
                    <span className="font-mono text-[13px] text-muted-foreground">
                      {clock(r.startedAt)}
                      {r.parallel ? ` · ${fill(copy.parallelNote, { n: r.calls.length })}` : ""}
                    </span>
                    <span className="flex-1 border-t border-dashed border-foreground/30" />
                  </div>
                  <div className="relative flex flex-col gap-2 before:absolute before:top-0 before:bottom-3 before:left-[7px] before:border-l-2 before:border-foreground/25">
                    {r.calls.map((c) => (
                      <CallCard key={c.id} call={c} indent selected={selectedCallId === c.id} onSelect={onSelectCall} nowMs={nowMs} copy={copy} />
                    ))}
                  </div>
                </div>
              ))}
            </>
          ) : (
            <div className="py-8 text-center text-[13px] text-muted-foreground">{copy.emptySelect}</div>
          )}
        </div>
      </section>

      <section className="hg-panel hidden min-h-0 flex-col overflow-hidden rounded-[2px] xl:flex">
        <PaneHead count={selectedCall ? `#${selectedCall.id.slice(-6)}` : ""}>{copy.detailPane}</PaneHead>
        <CallDetail
          call={selectedCall}
          group={selectedCallGroup}
          copy={copy}
          nowMs={nowMs}
          api={api}
          pushToast={pushToast}
          onOpenLogs={onOpenLogs}
          onOpenTasks={onOpenTasks}
          onClose={() => setSelectedCallId("")}
        />
      </section>
    </div>
  );

  const renderBoard = () => (
    <div className="grid min-h-0 flex-1 grid-cols-2 gap-3 xl:grid-cols-4">
      {BOARD_COLUMNS.map((col) => {
        const items = data?.columns?.[col.id] || [];
        const total = Number(data?.counts?.[col.id] ?? items.length);
        return (
          <section key={col.id} className={`hg-panel flex min-h-0 flex-col overflow-hidden rounded-[2px] border-t-2 ${col.accent}`}>
            <PaneHead count={total} dotClass={`${col.dot} ${col.pulse && total > 0 ? "animate-pulse" : ""}`}>
              {copy.columns[col.id]}
            </PaneHead>
            <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2.5">
              {items.map((c) => (
                <CallCard key={c.id} call={c} selected={selectedCallId === c.id} onSelect={onSelectCall} nowMs={nowMs} copy={copy} fromTitle={`${c.client} · ${c.groupTitle || ""}`} />
              ))}
              {items.length === 0 && <div className="py-8 text-center text-[13px] text-muted-foreground">{copy.emptyColumn}</div>}
            </div>
          </section>
        );
      })}
    </div>
  );

  return (
    <section key="calls" className="hg-view-enter relative flex h-full min-w-0 flex-col gap-3 overflow-hidden p-5" aria-busy={loading && !data}>
      {/* Header */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border pb-2.5">
        <div className="flex items-baseline gap-2.5">
          <span className="font-mono text-[13px] text-muted-foreground">[ 04 // CALLS ]</span>
          <h2 className="text-[16px] font-semibold text-foreground">{copy.heading}</h2>
          {data?.stats && (
            <span className="font-mono text-[13px] text-muted-foreground tabular-nums">
              {fill(copy.countSummary, { calls: stats.totalCalls || 0, groups: stats.groups || 0 })}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="inline-flex overflow-hidden rounded-[2px] border border-foreground/30" role="tablist">
            {[
              { id: "trace", label: copy.viewTrace, Icon: ListTree },
              { id: "board", label: copy.viewBoard, Icon: Kanban },
            ].map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={view === id}
                onClick={() => setView(id)}
                className={`inline-flex h-8 cursor-pointer items-center gap-1.5 px-3 text-[13px] transition-colors ${
                  view === id
                    ? "bg-foreground font-semibold text-background dark:bg-[#dfb053] dark:text-[#16130d]"
                    : "bg-card text-muted-foreground hover:text-foreground"
                }`}
              >
                <Icon size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
                {label}
              </button>
            ))}
          </div>
          <label className="inline-flex cursor-pointer items-center gap-2 rounded-[2px] border border-border bg-card px-2.5 py-1 text-[13px] text-foreground">
            <Switch checked={live} onCheckedChange={setLive} />
            <span>{copy.liveLabel}</span>
            {!live && <span className="rounded-[2px] bg-muted px-1.5 py-0 font-mono text-[13px] text-muted-foreground">{copy.livePaused}</span>}
          </label>
          {onToggleSummaries && (
            <label className="inline-flex cursor-pointer items-center gap-2 rounded-[2px] border border-border bg-card px-2.5 py-1 text-[13px] text-foreground">
              <Switch checked={summariesEnabled} onCheckedChange={(v) => void onToggleSummaries(Boolean(v))} />
              <span>{copy.summariesLabel}</span>
            </label>
          )}
          <Button type="button" size="sm" variant="outline" className="gap-1.5 text-[13px]" disabled={loading} onClick={() => void fetchBoard()}>
            <RefreshCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={`${ICON_CLS.xs} ${loading ? "animate-spin" : ""}`} />
            <span>{copy.refreshBtn}</span>
          </Button>
        </div>
      </div>

      {/* Stats */}
      <div className="grid shrink-0 grid-cols-3 gap-3 xl:grid-cols-5">
        <StatCard label={copy.stats.today} value={stats.totalCalls ?? 0} unit={copy.stats.callsUnit} />
        <StatCard label={copy.stats.successRate} value={successRate} unit={successRate === "—" ? "" : "%"} tone="ok" />
        <StatCard label={copy.stats.avgDuration} value={formatCallDuration(stats.avgDurationMs || 0)} />
        <StatCard label={copy.stats.waitingRunning} value={`${waitingCount} / ${runningCount}`} tone={waitingCount + runningCount > 0 ? "warn" : undefined} />
        <StatCard label={copy.stats.activeSessions} value={stats.activeSessions ?? 0} unit={`· ${stats.activeClients ?? 0} ${copy.stats.clientsUnit}`} />
      </div>

      {/* Filters */}
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <div className="relative max-w-[380px] min-w-[220px] flex-1">
          <Search
            size={ICON_SIZE.sm}
            strokeWidth={ICON_STROKE}
            className={`${ICON_CLS.sm} pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground`}
          />
          <Input type="text" className="h-8 pl-8 text-[13px]" placeholder={copy.filters.searchPlaceholder} value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <FilterSelect
          value={clientFilter}
          onChange={setClientFilter}
          allLabel={copy.filters.clientAll}
          options={facets.clients.map((f) => ({ value: f.value, label: `${f.value} (${f.count})` }))}
          width="w-[176px]"
        />
        <FilterSelect
          value={toolFilter}
          onChange={setToolFilter}
          allLabel={copy.filters.toolAll}
          options={facets.tools.map((f) => ({ value: f.value, label: `${f.value} (${f.count})` }))}
        />
        <FilterSelect value={statusFilter} onChange={setStatusFilter} allLabel={copy.filters.statusAll} options={statusOptions} />
        <FilterSelect
          value={cwdFilter}
          onChange={setCwdFilter}
          allLabel={copy.filters.cwdAll}
          options={facets.cwds.map((f) => ({ value: f.value, label: `${compactPath(f.value)} (${f.count})` }))}
          width="w-[200px]"
        />
      </div>

      {/* Banners */}
      {data && data.liveConnected === false && (
        <div className="flex shrink-0 items-center gap-2 rounded-[2px] border border-amber-600/50 bg-amber-50 px-3 py-2 text-[13px] text-amber-800 dark:border-amber-400/40 dark:bg-amber-400/10 dark:text-amber-300">
          <AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
          <span>{copy.offlineBanner}</span>
        </div>
      )}
      {!summariesEnabled && (
        <div className="flex shrink-0 items-center gap-2 rounded-[2px] border border-border bg-muted/50 px-3 py-2 text-[13px] text-muted-foreground">
          <ShieldAlert size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
          <span>{copy.summariesOffBanner}</span>
        </div>
      )}
      {error && (
        <div className="flex shrink-0 items-center gap-2 rounded-[2px] border border-destructive/50 bg-destructive/5 px-3 py-2 text-[13px] text-destructive">
          <XCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
          <span className="min-w-0 flex-1 truncate">
            {copy.loadErrorPrefix}
            {error}
          </span>
          <Button type="button" size="sm" variant="outline" className="text-[13px]" onClick={() => void fetchBoard()}>
            {copy.retryBtn}
          </Button>
        </div>
      )}

      {/* Body */}
      {loading && !data ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-[13px] text-muted-foreground">
          <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={`${ICON_CLS.sm} animate-spin`} />
          {copy.loadingText}
        </div>
      ) : isEmpty ? (
        <div className="hg-panel flex flex-1 flex-col items-center justify-center gap-3 rounded-[2px] text-center">
          <Activity size={ICON_SIZE.hero} strokeWidth={ICON_STROKE} className="size-6 text-muted-foreground" />
          <div className="text-[14px] font-semibold text-foreground">{copy.emptyBoardTitle}</div>
          <div className="flex items-center gap-1.5 font-mono text-[13px] text-muted-foreground">
            <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
            {clock(data?.generatedAt)}
          </div>
        </div>
      ) : view === "trace" ? (
        renderTrace()
      ) : (
        renderBoard()
      )}

      {/* Detail drawer for narrow layouts / board view */}
      {selectedCall && (view === "board" || !wide) && (
        <div className="absolute top-[66px] right-0 bottom-0 z-20 flex w-[380px] max-w-full flex-col border-t border-l border-border bg-background shadow-[-6px_0_18px_rgba(22,21,19,0.12)]">
          <PaneHead count={`#${selectedCall.id.slice(-6)}`}>
            <span className="inline-flex items-center gap-1.5">
              <CheckCircle2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
              {copy.detailPane}
            </span>
          </PaneHead>
          <CallDetail
            call={selectedCall}
            group={selectedCallGroup}
            copy={copy}
            nowMs={nowMs}
            api={api}
            pushToast={pushToast}
            onOpenLogs={onOpenLogs}
            onOpenTasks={onOpenTasks}
            onClose={() => setSelectedCallId("")}
          />
        </div>
      )}
    </section>
  );
}

export default CallBoard;
