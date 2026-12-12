import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Copy,
  Cpu,
  ExternalLink,
  FileCode2,
  FilePenLine,
  FileText,
  FolderOpen,
  GitBranch,
  Globe,
  ListChecks,
  Loader2,
  MessageSquare,
  Play,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { ICON_CLS, ICON_SIZE, ICON_STROKE } from "@/lib/icons";

const COLUMNS = [
  { id: "queued", dotClass: "bg-muted-foreground/70", accentBorder: "border-t-muted-foreground/40" },
  { id: "working", dotClass: "bg-[#e0ac42] dark:bg-[#dfb053]", accentBorder: "border-t-[#e0ac42] dark:border-t-[#dfb053]", pulse: true },
  { id: "input_required", dotClass: "bg-amber-600 dark:bg-amber-400", accentBorder: "border-t-amber-600 dark:border-t-amber-400" },
  { id: "completed", dotClass: "bg-[#1b8a5a] dark:bg-[#3fb984]", accentBorder: "border-t-[#1b8a5a] dark:border-t-[#3fb984]" },
  { id: "failed", dotClass: "bg-[#d13838] dark:bg-[#e55353]", accentBorder: "border-t-[#d13838] dark:border-t-[#e55353]" },
];

const KNOWN_ENGINES = ["droid", "codex", "claude", "gemini", "antigravity", "opencode", "dsh", "zcode", "workbuddy", "kimi", "qwen-code"];

function formatElapsedMs(ms) {
  const safe = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

function formatClockTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function formatDateTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const da = String(d.getDate()).padStart(2, "0");
  return `${mo}-${da} ${formatClockTime(iso)}`;
}

function formatRelativeTime(iso, copy) {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return copy.justNow || "刚刚";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return (copy.minutesAgo || "{n} 分钟前").replace("{n}", String(mins));
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return (copy.hoursAgo || "{n} 小时前").replace("{n}", String(hrs));
  const days = Math.floor(hrs / 24);
  return (copy.daysAgo || "{n} 天前").replace("{n}", String(days));
}

function getEngineDisplayName(engine, engineNames = {}) {
  const key = String(engine || "").trim().toLowerCase();
  return engineNames[key] || (key ? key.charAt(0).toUpperCase() + key.slice(1) : "Agent");
}

function EngineIcon({ engine, className = ICON_CLS.xs }) {
  const key = String(engine || "").toLowerCase();
  if (key === "droid") return <Bot size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={className} />;
  if (key === "codex" || key === "claude") return <Terminal size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={className} />;
  if (key === "gemini" || key === "antigravity") return <Sparkles size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={className} />;
  return <Cpu size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={className} />;
}

function StepIcon({ step }) {
  const kind = step?.kind || "";
  const variant = step?.variant || "";
  const cls = ICON_CLS.sm;
  if (kind === "dispatch") return <Send size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={cls} />;
  if (kind === "permission" || variant === "ask") return <ShieldAlert size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={`${cls} text-amber-600 dark:text-amber-400`} />;
  if (kind === "thinking" || variant === "thinking") return <Sparkles size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={cls} />;
  if (kind === "plan" || variant === "todo") return <ListChecks size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={cls} />;
  if (kind === "outcome") {
    return step.status === "error" ? (
      <XCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={`${cls} text-destructive`} />
    ) : (
      <CheckCircle2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={`${cls} text-[#1b8a5a] dark:text-[#3fb984]`} />
    );
  }
  if (variant === "read") return <FileText size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={cls} />;
  if (variant === "edit" || variant === "write") return <FilePenLine size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={cls} />;
  if (variant === "bash") return <Terminal size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={cls} />;
  if (variant === "search") return <Search size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={cls} />;
  if (variant === "web") return <Globe size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={cls} />;
  if (kind === "assistant") return <FileCode2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={cls} />;
  return <Wrench size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={cls} />;
}

function StatusBadge({ status, copy }) {
  const label = copy?.statusLabels?.[status] || status;
  const styles =
    status === "working"
      ? "border-[#e0ac42]/70 bg-[#e0ac42]/15 text-[#9a6b12] dark:border-[#dfb053]/60 dark:bg-[#dfb053]/15 dark:text-[#dfb053]"
      : status === "input_required"
      ? "border-amber-600/60 bg-amber-500/15 text-amber-800 dark:border-amber-400/50 dark:text-amber-300"
      : status === "completed"
      ? "border-[#1b8a5a]/45 bg-[#1b8a5a]/12 text-[#166e48] dark:border-[#3fb984]/45 dark:text-[#3fb984]"
      : status === "failed" || status === "cancelled"
      ? "border-destructive/50 bg-destructive/12 text-destructive"
      : "border-border bg-muted/60 text-muted-foreground";
  const dot =
    status === "working"
      ? "bg-[#e0ac42] dark:bg-[#dfb053] animate-pulse"
      : status === "input_required"
      ? "bg-amber-600 dark:bg-amber-400 animate-pulse"
      : status === "completed"
      ? "bg-[#1b8a5a] dark:bg-[#3fb984]"
      : status === "failed" || status === "cancelled"
      ? "bg-destructive"
      : "bg-muted-foreground/70";
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-[2px] border px-2 py-0.5 font-mono text-[13px] font-medium ${styles}`}>
      <span className={`size-1.5 shrink-0 rounded-full ${dot}`} />
      <span>{label}</span>
    </span>
  );
}

function getStepLabel(step, drawerCopy) {
  const kinds = drawerCopy?.stepKinds || {};
  if (step.kind === "dispatch") return kinds.dispatch || "派发任务";
  if (step.kind === "user") return kinds.user || "追加指令";
  if (step.kind === "thinking") return kinds.thinking || "分析推理";
  if (step.kind === "plan") return kinds.plan || "执行计划";
  if (step.kind === "permission") return kinds.permission || "等待授权";
  if (step.kind === "assistant") return kinds.assistant || "阶段回复";
  if (step.kind === "outcome") return kinds.outcome || "任务结束";
  if (step.variant && kinds[step.variant]) return kinds[step.variant];
  return kinds.others || step.title || "工具调用";
}

function computeLiveElapsedMs(task, nowMs) {
  if (!task) return 0;
  const isActive = task.status === "working" || task.status === "input_required" || task.status === "queued";
  if (isActive && task.createdAt) {
    const start = Date.parse(task.createdAt);
    if (Number.isFinite(start)) return Math.max(0, nowMs - start);
  }
  return Number(task.elapsedMs || 0);
}

const TERMINAL_BOARD_COLUMNS = new Set(["completed", "failed"]);
const TODO_PREVIEW_LIMIT = 2;

function getTodoStatusLabel(status, todoCopy = {}) {
  if (status === "completed") return todoCopy.completedLabel || "已完成";
  if (status === "in_progress") return todoCopy.currentLabel || "进行中";
  if (status === "cancelled") return todoCopy.cancelledLabel || "已取消";
  return todoCopy.pendingLabel || "待办";
}

function TodoStatusIcon({ status, terminal = false }) {
  if (status === "completed") {
    return <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={`${ICON_CLS.xs} text-[#1b8a5a] dark:text-[#3fb984]`} />;
  }
  if (status === "in_progress") {
    return terminal ? (
      <Square size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={`${ICON_CLS.xs} text-muted-foreground`} />
    ) : (
      <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={`${ICON_CLS.xs} animate-spin text-[#b8821e] dark:text-[#dfb053]`} />
    );
  }
  if (status === "cancelled") {
    return <XCircle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={`${ICON_CLS.xs} text-destructive`} />;
  }
  return <Circle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={`${ICON_CLS.xs} text-muted-foreground`} />;
}

function pickTodoPreviewEntries(entries, currentIndex, limit = TODO_PREVIEW_LIMIT) {
  const hasCurrent = Number.isInteger(currentIndex);
  const firstOpen = entries.find((e) => e.status !== "completed");
  const anchor = hasCurrent ? currentIndex : firstOpen ? firstOpen.index : Number.POSITIVE_INFINITY;
  const ahead = entries
    .filter((e) => e.index !== currentIndex && e.index >= anchor && e.status !== "completed")
    .slice(0, limit);
  const need = limit - ahead.length;
  const behind = need > 0 ? entries.filter((e) => e.index < anchor && e.status === "completed").slice(-need) : [];
  return [...behind, ...ahead].sort((a, b) => a.index - b.index);
}

function TodoEntryRow({ entry, terminal, highlight = false, muted = false, clamp = false, todoCopy }) {
  const label = getTodoStatusLabel(entry.status, todoCopy);
  const tone = highlight
    ? "border-l-2 border-[#e0ac42] pl-1.5 text-foreground dark:border-[#dfb053]"
    : muted
    ? "text-muted-foreground"
    : "text-foreground/85";
  return (
    <li className={`flex items-start gap-1.5 text-[13px] leading-snug ${tone}`} title={`${label} · ${entry.content}`}>
      <span className="inline-flex h-[18px] shrink-0 items-center" title={label}>
        <TodoStatusIcon status={entry.status} terminal={terminal} />
      </span>
      <span
        className={`min-w-0 flex-1 break-words ${clamp ? "line-clamp-2" : "truncate"} ${
          entry.status === "cancelled" ? "line-through text-muted-foreground" : ""
        }`}
      >
        {entry.content}
      </span>
    </li>
  );
}

function TodoProgressBlock({ progress, column, todoCopy = {} }) {
  const [expanded, setExpanded] = useState(false);
  const total = Number(progress?.total || 0);
  if (!progress || total <= 0) return null;

  const done = Math.max(0, Number(progress.done || 0));
  const percent = Math.min(
    100,
    Math.max(0, Number.isFinite(progress.percent) ? progress.percent : Math.round((done / total) * 100))
  );
  const entries = Array.isArray(progress.entries) ? progress.entries : [];
  const truncatedCount = Math.max(0, Number(progress.entriesTruncated || 0));
  const terminal = TERMINAL_BOARD_COLUMNS.has(column);
  const current = progress.current && progress.current.content ? progress.current : null;

  const showCurrent = Boolean(current) && column !== "completed";
  const showPreview = column === "queued" || column === "working" || column === "completed";
  const previews = showPreview ? pickTodoPreviewEntries(entries, current ? current.index : null) : [];
  const collapsedVisible = (showCurrent ? 1 : 0) + previews.length;
  const canExpand = entries.length > 0 && collapsedVisible < total;

  const barCls =
    column === "completed"
      ? "bg-[#1b8a5a] dark:bg-[#3fb984]"
      : column === "failed"
      ? "bg-muted-foreground/50"
      : column === "working"
      ? "bg-[#e0ac42] transition-all dark:bg-[#dfb053]"
      : "bg-[#e0ac42] dark:bg-[#dfb053]";
  const ariaLabel = (todoCopy.progressAria || "执行计划进度 {done}/{total}")
    .replace("{done}", String(done))
    .replace("{total}", String(total));

  return (
    <div role="group" aria-label={ariaLabel} className="rounded-[2px] border border-border bg-muted/35 px-2 py-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex min-w-0 items-center gap-1.5 text-[13px] font-medium text-foreground/90">
          <ListChecks size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
          <span className="truncate">{todoCopy.heading || "执行计划"}</span>
        </span>
        <span className="shrink-0 font-mono text-[13px] text-muted-foreground tabular-nums">
          {done}/{total} · {percent}%
        </span>
      </div>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-[1px] bg-foreground/12">
        <div className={`h-full ${barCls}`} style={{ width: `${percent}%` }} />
      </div>

      {expanded ? (
        <ul className="mt-1.5 flex max-h-44 flex-col gap-1 overflow-y-auto">
          {entries.map((entry) => {
            const isCurrent = Boolean(current) && entry.index === current.index;
            return (
              <TodoEntryRow
                key={entry.index}
                entry={entry}
                terminal={terminal}
                highlight={isCurrent && !terminal}
                muted={isCurrent && terminal}
                clamp
                todoCopy={todoCopy}
              />
            );
          })}
          {truncatedCount > 0 && (
            <li className="pl-5 font-mono text-[13px] text-muted-foreground">
              {(todoCopy.moreSuffix || "+{n} 项").replace("{n}", String(truncatedCount))}
            </li>
          )}
        </ul>
      ) : (
        (showCurrent || previews.length > 0) && (
          <ul className="mt-1.5 flex flex-col gap-1">
            {showCurrent && (
              <TodoEntryRow
                entry={{ index: current.index, content: current.content, status: "in_progress" }}
                terminal={terminal}
                highlight={!terminal}
                muted={terminal}
                todoCopy={todoCopy}
              />
            )}
            {previews.map((entry) => (
              <TodoEntryRow key={entry.index} entry={entry} terminal={terminal} todoCopy={todoCopy} />
            ))}
          </ul>
        )
      )}

      {canExpand && (
        <div className="mt-1 flex justify-center">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={(e) => {
              e.stopPropagation();
              setExpanded((v) => !v);
            }}
            onKeyDown={(e) => e.stopPropagation()}
            className="inline-flex h-6 items-center gap-1 rounded-[2px] px-1.5 text-[13px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>
              {expanded
                ? todoCopy.collapseBtn || "收起清单"
                : (todoCopy.expandBtn || "展开全部 {n} 项").replace("{n}", String(total))}
            </span>
            {expanded ? (
              <ChevronDown size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
            ) : (
              <ChevronRight size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
            )}
          </button>
        </div>
      )}
    </div>
  );
}

const TaskCard = React.memo(function TaskCard({
  task,
  nowMs,
  selected,
  busyAction,
  tCopy,
  engineNames,
  onSelect,
  onPermission,
  onDelete,
  deleteArmed = false,
  deleting = false,
}) {
  const elapsedText = formatElapsedMs(computeLiveElapsedMs(task, nowMs));
  const relUpdated = formatRelativeTime(task.lastUpdatedAt || task.createdAt, tCopy);
  const engineLabel = getEngineDisplayName(task.engine, engineNames);
  const isWaiting = task.column === "input_required";
  const isWorking = task.column === "working";
  const isFailed = task.column === "failed";
  const isCompleted = task.column === "completed";
  const isQuestion = task.pendingPermission?.kind === "question";
  const quickAnswers =
    isQuestion && (task.pendingPermission?.questions?.length || 0) <= 1
      ? (task.pendingPermission?.options || []).filter((o) => /^answer_\d+$/.test(o.optionId)).slice(0, 3)
      : [];
  const canDelete = typeof onDelete === "function" && (isFailed || isCompleted || task.staleWarning === "process_exited");

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onSelect(task.taskId)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect(task.taskId);
        }
      }}
      className={`group flex cursor-pointer flex-col gap-2 rounded-[2px] border bg-card p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
        selected
          ? "border-foreground ring-1 ring-foreground dark:border-[#dfb053] dark:ring-[#dfb053]"
          : isWaiting
          ? "border-amber-600/60 hover:border-amber-600 dark:border-amber-400/50 dark:hover:border-amber-400"
          : "border-foreground/20 hover:border-foreground/55 dark:border-border dark:hover:border-[#dfb053]/60"
      }`}
    >
      {/* Top row: Engine badge + short ID + elapsed */}
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="inline-flex items-center gap-1 rounded-[2px] border border-foreground/20 bg-muted/60 px-1.5 py-0.5 font-mono text-[13px] font-semibold text-foreground dark:border-border">
            <EngineIcon engine={task.engine} />
            <span className="truncate">{engineLabel}</span>
          </span>
          <span className="font-mono text-[13px] text-muted-foreground">#{task.shortId}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1 font-mono text-[13px] text-muted-foreground tabular-nums">
          {isWorking && (
            <span className="size-2 shrink-0 rounded-full bg-[#e0ac42] animate-pulse dark:bg-[#dfb053]" />
          )}
          <span>{elapsedText}</span>
        </div>
      </div>

      {/* Title */}
      <div className="line-clamp-2 text-[14px] leading-snug font-semibold text-foreground break-words">
        {task.title}
      </div>

      {/* Project + Source */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted-foreground">
        {task.projectName && (
          <span
            className="inline-flex max-w-full items-center gap-1 truncate font-mono"
            title={task.cwd || task.projectName}
          >
            <FolderOpen size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
            <span className="truncate">{task.projectName}</span>
          </span>
        )}
        {task.fromAgentLabel && (
          <span className="inline-flex items-center rounded-[2px] border border-border bg-muted/40 px-1.5 py-0 font-mono text-[13px] text-muted-foreground">
            {task.fromAgentLabel}
          </span>
        )}
      </div>

      {/* Stale warning */}
      {task.staleWarning && (
        <div className="flex items-center gap-1.5 rounded-[2px] border border-amber-600/45 bg-amber-500/10 px-2 py-1 text-[13px] text-amber-800 dark:text-amber-300">
          <AlertTriangle size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
          <span className="truncate">
            {task.staleWarning === "process_exited" ? tCopy.staleProcessExited : tCopy.staleEngineOffline}
          </span>
        </div>
      )}

      {/* Working: current action */}
      {isWorking && task.currentAction?.text && (
        <div className="rounded-[2px] border border-border bg-muted/35 px-2 py-1.5 text-[13px] text-foreground/90">
          <div className="flex items-center gap-1.5">
            <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={`${ICON_CLS.xs} animate-spin text-[#b8821e] dark:text-[#dfb053]`} />
            <span className="truncate">{task.currentAction.text}</span>
          </div>
        </div>
      )}

      {/* Todo plan progress (all columns, whenever plan data exists) */}
      {task.progress && task.progress.total > 0 && (
        <TodoProgressBlock progress={task.progress} column={task.column} todoCopy={tCopy.todo} />
      )}

      {/* Input required: agent question (ACP elicitation) -> quick answers or open drawer */}
      {isWaiting && isQuestion && (
        <div className="flex flex-col gap-2 rounded-[2px] border border-amber-600/45 bg-amber-500/10 p-2">
          <div className="line-clamp-3 text-[13px] leading-snug text-foreground">
            {task.pendingPermission?.title || tCopy.drawer.questionFallbackTitle}
          </div>
          <div
            className="flex flex-wrap items-center gap-1.5"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            {quickAnswers.map((opt) => (
              <Button
                key={opt.optionId}
                type="button"
                size="sm"
                variant="outline"
                className="h-7 max-w-full px-2 text-[13px]"
                title={opt.name}
                disabled={busyAction}
                onClick={() =>
                  onPermission(task, { optionId: opt.optionId, requestId: task.pendingPermission?.requestId || "" })
                }
              >
                <span className="truncate">{opt.name}</span>
              </Button>
            ))}
            <Button
              type="button"
              size="sm"
              className="h-7 gap-1 bg-[#dfb053] px-2 text-[13px] font-semibold text-[#16130d] hover:bg-[#d3a142]"
              onClick={() => onSelect(task.taskId)}
            >
              <MessageSquare size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
              <span>{tCopy.answerBtn}</span>
            </Button>
          </div>
        </div>
      )}

      {/* Input required: permission summary + inline allow / deny */}
      {isWaiting && !isQuestion && (
        <div className="flex flex-col gap-2 rounded-[2px] border border-amber-600/45 bg-amber-500/10 p-2">
          <div className="line-clamp-2 text-[13px] leading-snug text-foreground">
            {task.pendingPermission?.title || task.statusMessage || tCopy.drawer.permissionFallbackTitle}
          </div>
          <div
            className="flex items-center gap-1.5"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <Button
              type="button"
              size="sm"
              className="h-7 flex-1 bg-[#dfb053] px-2 text-[13px] font-semibold text-[#16130d] hover:bg-[#d3a142]"
              disabled={busyAction}
              onClick={() =>
                onPermission(task, {
                  allow: true,
                  requestId: task.pendingPermission?.requestId || "",
                })
              }
            >
              <Check size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
              <span>{tCopy.allowBtn}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 flex-1 border-destructive/50 px-2 text-[13px] text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={busyAction}
              onClick={() =>
                onPermission(task, {
                  allow: false,
                  requestId: task.pendingPermission?.requestId || "",
                })
              }
            >
              <X size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
              <span>{tCopy.denyBtn}</span>
            </Button>
          </div>
        </div>
      )}

      {/* Completed summary */}
      {isCompleted && task.resultSummary && (
        <div className="line-clamp-2 rounded-[2px] border border-[#1b8a5a]/25 bg-[#1b8a5a]/6 px-2 py-1 text-[13px] text-foreground/85 dark:border-[#3fb984]/25 dark:bg-[#3fb984]/8">
          {task.resultSummary}
        </div>
      )}

      {/* Failed / Cancelled error summary */}
      {isFailed && task.errorSummary && (
        <div className="line-clamp-2 rounded-[2px] border border-destructive/35 bg-destructive/8 px-2 py-1 text-[13px] text-destructive">
          {task.errorSummary}
        </div>
      )}

      {/* Footer meta */}
      <div className="flex items-center justify-between gap-2 border-t border-border/70 pt-1.5 font-mono text-[13px] text-muted-foreground">
        <span className="truncate">
          {task.stepCount > 0 ? (tCopy.stepsUnit || "{n} 步").replace("{n}", String(task.stepCount)) : task.transport ? task.transport.toUpperCase() : "—"}
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          <span>{relUpdated}</span>
          {canDelete && (
            <button
              type="button"
              aria-label={tCopy.deleteAria}
              title={tCopy.deleteAria}
              disabled={deleting}
              onClick={(e) => {
                e.stopPropagation();
                onDelete(task);
              }}
              onKeyDown={(e) => e.stopPropagation()}
              className={`inline-flex h-6 items-center gap-1 rounded-[2px] border px-1 text-[13px] transition-colors disabled:opacity-50 ${
                deleteArmed
                  ? "border-destructive/60 bg-destructive/10 text-destructive"
                  : "border-transparent text-muted-foreground hover:border-destructive/40 hover:text-destructive"
              }`}
            >
              {deleting ? (
                <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={`${ICON_CLS.xs} animate-spin`} />
              ) : (
                <Trash2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
              )}
              {deleteArmed && <span>{tCopy.deleteConfirmBtn}</span>}
            </button>
          )}
        </div>
      </div>
    </div>
  );
});

function QuestionForm({ perm, busy, tCopy, pushToast, onSubmit, onDecline }) {
  const questions = Array.isArray(perm?.questions) ? perm.questions : [];
  const [picked, setPicked] = useState({});
  const [texts, setTexts] = useState({});

  const toggle = (q, idx) =>
    setPicked((prev) => {
      if (q.type === "multi") {
        const cur = Array.isArray(prev[q.key]) ? prev[q.key] : [];
        return { ...prev, [q.key]: cur.includes(idx) ? cur.filter((i) => i !== idx) : [...cur, idx] };
      }
      return { ...prev, [q.key]: prev[q.key] === idx ? undefined : idx };
    });

  const submit = () => {
    const answers = {};
    for (const q of questions) {
      const choices = Array.isArray(q.choices) ? q.choices : [];
      const text = String(texts[q.key] ?? "").trim();
      if (q.type === "multi") {
        const vals = (Array.isArray(picked[q.key]) ? picked[q.key] : [])
          .map((i) => choices[i]?.value)
          .filter((v) => v !== undefined);
        if (text) vals.push(text);
        if (vals.length > 0) answers[q.key] = vals;
      } else if (choices.length > 0) {
        if (text) answers[q.key] = text;
        else if (picked[q.key] !== undefined && choices[picked[q.key]]) answers[q.key] = choices[picked[q.key]].value;
      } else if (text) {
        answers[q.key] = text;
      }
    }
    if (questions.some((q) => q.required && answers[q.key] === undefined && q.default === undefined)) {
      pushToast?.(tCopy.answerRequiredToast, true);
      return;
    }
    onSubmit(answers);
  };

  return (
    <div className="flex flex-col gap-2.5 rounded-[2px] border-2 border-amber-600/60 bg-amber-500/10 p-3.5 dark:border-amber-400/55">
      <div className="flex items-center gap-2 text-[14px] font-semibold text-amber-800 dark:text-amber-300">
        <MessageSquare size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className={ICON_CLS.md} />
        <span>{tCopy.drawer.questionHeading}</span>
      </div>
      <div className="text-[13.5px] whitespace-pre-wrap break-words text-foreground select-text">
        {perm?.title || tCopy.drawer.questionFallbackTitle}
      </div>
      {questions.map((q) => {
        const choices = Array.isArray(q.choices) ? q.choices : [];
        return (
          <div key={q.key} className="flex flex-col gap-1.5 rounded-[2px] border border-border bg-background/70 p-2.5">
            {(questions.length > 1 || q.label !== perm?.title) && (
              <div className="text-[13.5px] font-semibold break-words text-foreground">
                {q.label}
                {q.required ? " *" : ""}
              </div>
            )}
            {q.description && (
              <div className="text-[13px] whitespace-pre-wrap break-words text-muted-foreground">{q.description}</div>
            )}
            {choices.length > 0 && (
              <div className="flex flex-col gap-1.5">
                {choices.map((c, idx) => {
                  const sel = q.type === "multi" ? (picked[q.key] || []).includes(idx) : picked[q.key] === idx;
                  return (
                    <button
                      key={idx}
                      type="button"
                      disabled={busy}
                      onClick={() => toggle(q, idx)}
                      className={`flex items-start gap-2 rounded-[2px] border px-2.5 py-1.5 text-left text-[13px] transition-colors ${
                        sel
                          ? "border-[#b8821e] bg-[#dfb053]/20 text-foreground dark:border-[#dfb053]"
                          : "border-border text-foreground hover:border-foreground/50"
                      }`}
                    >
                      <span
                        className={`mt-0.5 flex size-3.5 shrink-0 items-center justify-center border ${
                          q.type === "multi" ? "rounded-[2px]" : "rounded-full"
                        } ${sel ? "border-[#b8821e] bg-[#dfb053] dark:border-[#dfb053]" : "border-foreground/40"}`}
                      >
                        {sel && <Check size={10} strokeWidth={3} className="text-[#16130d]" />}
                      </span>
                      <span className="break-words">{c.label}</span>
                    </button>
                  );
                })}
              </div>
            )}
            {q.type !== "boolean" &&
              (q.type === "text" ? (
                <Textarea
                  rows={2}
                  value={texts[q.key] ?? ""}
                  disabled={busy}
                  placeholder={tCopy.drawer.answerPlaceholder}
                  className="min-h-[64px] text-[13px]"
                  onChange={(e) => setTexts((prev) => ({ ...prev, [q.key]: e.target.value }))}
                />
              ) : (
                <Input
                  value={texts[q.key] ?? ""}
                  disabled={busy}
                  inputMode={q.type === "number" ? "decimal" : undefined}
                  placeholder={choices.length > 0 ? tCopy.drawer.otherAnswerPlaceholder : tCopy.drawer.answerPlaceholder}
                  className="h-8 text-[13px]"
                  onChange={(e) => setTexts((prev) => ({ ...prev, [q.key]: e.target.value }))}
                />
              ))}
          </div>
        );
      })}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button
          type="button"
          size="sm"
          className="gap-1.5 bg-[#dfb053] text-[13px] font-semibold text-[#16130d] hover:bg-[#d3a142]"
          disabled={busy}
          onClick={submit}
        >
          <Send size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
          <span>{tCopy.drawer.submitAnswerBtn}</span>
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="border-destructive/50 text-[13px] text-destructive hover:bg-destructive/10 hover:text-destructive"
          disabled={busy}
          onClick={onDecline}
        >
          {tCopy.drawer.declineAnswerBtn}
        </Button>
      </div>
    </div>
  );
}

export function TaskBoard({
  api,
  tCopy,
  engineNames = {},
  state,
  remoteChatUrl = "",
  pushToast,
  onActiveCountChange,
}) {
  const [boardData, setBoardData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [engineFilter, setEngineFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [projectFilter, setProjectFilter] = useState("all");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [completedLimit, setCompletedLimit] = useState(20);
  const [failedLimit, setFailedLimit] = useState(20);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [selectedTaskId, setSelectedTaskId] = useState("");
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [expandedSteps, setExpandedSteps] = useState(() => new Set());
  const [actionBusyTaskId, setActionBusyTaskId] = useState("");
  const [stoppingTask, setStoppingTask] = useState(false);
  const [armedDeleteKey, setArmedDeleteKey] = useState("");
  const [deletingKey, setDeletingKey] = useState("");
  const armDeleteTimerRef = useRef(null);

  const [fullLogOpen, setFullLogOpen] = useState(false);
  const [fullLogText, setFullLogText] = useState("");
  const [fullLogLoading, setFullLogLoading] = useState(false);

  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [dispatchOpts, setDispatchOpts] = useState(null);
  const [dispatchEngine, setDispatchEngine] = useState("auto");
  const [dispatchCwd, setDispatchCwd] = useState("");
  const [dispatchTitle, setDispatchTitle] = useState("");
  const [dispatchPrompt, setDispatchPrompt] = useState("");
  const [dispatchSubmitting, setDispatchSubmitting] = useState(false);
  const [dispatchError, setDispatchError] = useState("");

  const fetchSeqRef = useRef(0);
  const eventDebounceRef = useRef(null);

  const fetchBoard = useCallback(
    async ({ silent = false } = {}) => {
      if (!api) return;
      const seq = ++fetchSeqRef.current;
      if (!silent) setLoading(true);
      try {
        const res = await api.invoke("listTasks", {
          engine: engineFilter,
          status: statusFilter,
          project: projectFilter,
          q: search.trim(),
          completedLimit,
          failedLimit,
        });
        if (seq !== fetchSeqRef.current) return;
        setBoardData(res);
        setError("");
        if (typeof onActiveCountChange === "function") {
          onActiveCountChange(Number(res?.counts?.active || 0));
        }
      } catch (err) {
        if (seq !== fetchSeqRef.current) return;
        setError(err?.message || String(err));
      } finally {
        if (seq === fetchSeqRef.current) setLoading(false);
      }
    },
    [api, engineFilter, statusFilter, projectFilter, search, completedLimit, failedLimit, onActiveCountChange]
  );

  const fetchDetail = useCallback(
    async (taskId, { silent = false, maxChars = 16000 } = {}) => {
      if (!api || !taskId) return;
      if (!silent) setDetailLoading(true);
      try {
        const res = await api.invoke("getTaskDetail", { taskId, maxChars });
        if (res?.task) {
          setDetail(res.task);
        }
      } catch (err) {
        if (!silent) pushToast?.(err?.message || String(err), true);
      } finally {
        if (!silent) setDetailLoading(false);
      }
    },
    [api, pushToast]
  );

  // Initial & filter-driven fetch
  useEffect(() => {
    void fetchBoard();
  }, [fetchBoard]);

  // Selected detail load
  useEffect(() => {
    if (!selectedTaskId) {
      setDetail(null);
      setExpandedSteps(new Set());
      return;
    }
    void fetchDetail(selectedTaskId);
  }, [selectedTaskId, fetchDetail]);

  // Live SSE task-event subscription when autoRefresh is enabled
  useEffect(() => {
    if (!api || !autoRefresh || typeof api.onTaskEvent !== "function") return undefined;
    const off = api.onTaskEvent((ev) => {
      if (eventDebounceRef.current) clearTimeout(eventDebounceRef.current);
      eventDebounceRef.current = setTimeout(() => {
        eventDebounceRef.current = null;
        void fetchBoard({ silent: true });
        if (selectedTaskId && (!ev?.taskId || ev.taskId === selectedTaskId)) {
          void fetchDetail(selectedTaskId, { silent: true });
        }
      }, 150);
    });
    return () => {
      off?.();
      if (eventDebounceRef.current) {
        clearTimeout(eventDebounceRef.current);
        eventDebounceRef.current = null;
      }
    };
  }, [api, autoRefresh, fetchBoard, fetchDetail, selectedTaskId]);

  // Fallback gentle polling while autoRefresh is on (faster when active tasks exist)
  const hasActiveTasks = Number(boardData?.counts?.active || 0) > 0;
  useEffect(() => {
    if (!autoRefresh) return undefined;
    const interval = hasActiveTasks ? 3500 : 12000;
    const timer = setInterval(() => {
      if (document.hidden) return;
      void fetchBoard({ silent: true });
      if (selectedTaskId) {
        void fetchDetail(selectedTaskId, { silent: true });
      }
    }, interval);
    return () => clearInterval(timer);
  }, [autoRefresh, hasActiveTasks, fetchBoard, fetchDetail, selectedTaskId]);

  // 1s clock ticker for active card / drawer elapsed durations
  useEffect(() => {
    if (!hasActiveTasks && !selectedTaskId) return undefined;
    const timer = setInterval(() => {
      if (!document.hidden) setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [hasActiveTasks, selectedTaskId]);

  // Esc closes detail drawer (when modals aren't open)
  useEffect(() => {
    if (!selectedTaskId || fullLogOpen || dispatchOpen) return undefined;
    const onKey = (e) => {
      if (e.key === "Escape") setSelectedTaskId("");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedTaskId, fullLogOpen, dispatchOpen]);

  const handlePermission = useCallback(
    async (task, decision) => {
      if (!api || !task?.taskId) return;
      setActionBusyTaskId(task.taskId);
      try {
        await api.invoke("respondTaskPermission", {
          taskId: task.taskId,
          requestId: decision.requestId || task.pendingPermission?.requestId || "",
          optionId: decision.optionId || "",
          allow: decision.allow,
          cancelled: Boolean(decision.cancelled),
          ...(decision.answers ? { answers: decision.answers } : {}),
        });
        pushToast?.(task.pendingPermission?.kind === "question" ? tCopy.answerSentToast : tCopy.permissionSentToast);
        void fetchBoard({ silent: true });
        if (selectedTaskId === task.taskId) {
          void fetchDetail(task.taskId, { silent: true });
        }
      } catch (err) {
        pushToast?.(err?.message || String(err), true);
      } finally {
        setActionBusyTaskId("");
      }
    },
    [api, fetchBoard, fetchDetail, pushToast, selectedTaskId, tCopy.permissionSentToast, tCopy.answerSentToast]
  );

  useEffect(
    () => () => {
      if (armDeleteTimerRef.current) clearTimeout(armDeleteTimerRef.current);
    },
    []
  );

  // Two-step delete: first click arms the button (auto-disarms after 4s), second click deletes.
  const requestDelete = useCallback(
    async (key, payload) => {
      if (!api || deletingKey) return;
      if (armedDeleteKey !== key) {
        setArmedDeleteKey(key);
        if (armDeleteTimerRef.current) clearTimeout(armDeleteTimerRef.current);
        armDeleteTimerRef.current = setTimeout(() => setArmedDeleteKey(""), 4000);
        return;
      }
      if (armDeleteTimerRef.current) clearTimeout(armDeleteTimerRef.current);
      setArmedDeleteKey("");
      setDeletingKey(key);
      try {
        const res = await api.invoke("deleteTasks", payload);
        const deleted = Array.isArray(res?.deleted) ? res.deleted : [];
        if (deleted.length > 0) {
          pushToast?.((tCopy.deletedToast || "{n}").replace("{n}", String(deleted.length)));
        } else if (Array.isArray(res?.skipped) && res.skipped.some((s) => s?.reason === "task_active")) {
          pushToast?.(tCopy.deleteBlockedToast, true);
        }
        if (selectedTaskId && deleted.includes(selectedTaskId)) {
          setSelectedTaskId("");
          setDetail(null);
        }
        void fetchBoard({ silent: true });
      } catch (err) {
        pushToast?.(err?.message || String(err), true);
      } finally {
        setDeletingKey("");
      }
    },
    [api, armedDeleteKey, deletingKey, fetchBoard, pushToast, selectedTaskId, tCopy.deletedToast, tCopy.deleteBlockedToast]
  );

  const handleDeleteTask = useCallback(
    (task) => requestDelete(`task:${task.taskId}`, { taskIds: [task.taskId] }),
    [requestDelete]
  );

  const handleCancelTask = async (taskId) => {
    if (!api || !taskId) return;
    setStoppingTask(true);
    try {
      await api.invoke("cancelTask", { taskId, message: "Cancelled from Task Board" });
      pushToast?.(tCopy.cancelledToast);
      void fetchBoard({ silent: true });
      void fetchDetail(taskId, { silent: true });
    } catch (err) {
      pushToast?.(err?.message || String(err), true);
    } finally {
      setStoppingTask(false);
    }
  };

  const handleOpenFullLog = async (taskId) => {
    if (!api || !taskId) return;
    setFullLogOpen(true);
    setFullLogLoading(true);
    try {
      const res = await api.invoke("getTaskDetail", { taskId, maxChars: 32000 });
      setFullLogText(res?.task?.output?.text || "");
    } catch (err) {
      setFullLogText(err?.message || String(err));
    } finally {
      setFullLogLoading(false);
    }
  };

  const openDispatchModal = async () => {
    setDispatchError("");
    setDispatchOpen(true);
    try {
      const opts = await api.invoke("getTaskDispatchOptions");
      setDispatchOpts(opts);
      if (!dispatchCwd) {
        const firstDir = opts?.projects?.[0]?.path || opts?.allowedRoots?.[0] || state?.allowedRoots?.[0] || "";
        setDispatchCwd(firstDir);
      }
    } catch {}
  };

  const handleDispatchSubmit = async (e) => {
    e.preventDefault();
    const prompt = dispatchPrompt.trim();
    if (!prompt) return;
    setDispatchSubmitting(true);
    setDispatchError("");
    try {
      const res = await api.invoke("dispatchTask", {
        engine: dispatchEngine || "auto",
        cwd: dispatchCwd.trim(),
        title: dispatchTitle.trim(),
        prompt,
      });
      const eng = getEngineDisplayName(res?.task?.engine || dispatchEngine, engineNames);
      pushToast?.((tCopy.dispatchModal.dispatchedToast || "{engine}").replace("{engine}", eng));
      setDispatchOpen(false);
      setDispatchTitle("");
      setDispatchPrompt("");
      void fetchBoard({ silent: true });
      if (res?.task?.taskId) {
        setSelectedTaskId(res.task.taskId);
      }
    } catch (err) {
      setDispatchError(err?.message || String(err));
    } finally {
      setDispatchSubmitting(false);
    }
  };

  const engineOptions = useMemo(() => {
    const set = new Set(KNOWN_ENGINES);
    for (const eng of boardData?.engines || []) {
      if (eng) set.add(String(eng).toLowerCase());
    }
    return Array.from(set);
  }, [boardData?.engines]);

  const visibleColumns = useMemo(() => {
    if (statusFilter === "all") return COLUMNS;
    return COLUMNS.filter((c) => c.id === statusFilter);
  }, [statusFilter]);

  const hasActiveFilters =
    engineFilter !== "all" || statusFilter !== "all" || projectFilter !== "all" || search.trim() !== "";
  const isCompletelyEmpty = !loading && boardData && boardData.counts?.total === 0 && !hasActiveFilters;
  const serviceConnected = state?.phase === "connected";
  const agentsAllowed = Boolean(state?.permissions?.ALLOW_AGENTS);

  const toggleStepExpand = (stepId) => {
    setExpandedSteps((prev) => {
      const next = new Set(prev);
      if (next.has(stepId)) next.delete(stepId);
      else next.add(stepId);
      return next;
    });
  };

  return (
    <section
      key="tasks"
      className="hg-view-enter relative flex h-full min-w-0 flex-col gap-3 overflow-hidden p-5"
      aria-busy={loading && !boardData}
    >
      {/* Header */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border pb-2.5">
        <div className="flex items-baseline gap-2.5">
          <span className="font-mono text-[13px] text-muted-foreground">[ 04 // TASKS ]</span>
          <h2 className="text-[16px] font-semibold text-foreground">{tCopy.heading}</h2>
          {boardData?.counts && (
            <span className="font-mono text-[13px] text-muted-foreground tabular-nums">
              {boardData.counts.total}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <label className="inline-flex cursor-pointer items-center gap-2 rounded-[2px] border border-border bg-card px-2.5 py-1 text-[13px] text-foreground">
            <Switch checked={autoRefresh} onCheckedChange={setAutoRefresh} />
            <span>{tCopy.autoRefreshLabel}</span>
            {!autoRefresh && (
              <span className="rounded-[2px] bg-muted px-1.5 py-0 font-mono text-[13px] text-muted-foreground">
                {tCopy.autoRefreshPaused}
              </span>
            )}
          </label>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="gap-1.5 text-[13px]"
            disabled={loading}
            onClick={() => void fetchBoard()}
          >
            <RefreshCw size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={`${ICON_CLS.xs} ${loading ? "animate-spin" : ""}`} />
            <span>{tCopy.refreshBtn}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            className="gap-1.5 bg-foreground text-[13px] font-semibold text-background hover:bg-foreground/90 dark:bg-[#dfb053] dark:text-[#16130d] dark:hover:bg-[#d3a142]"
            onClick={() => void openDispatchModal()}
          >
            <Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
            <span>{tCopy.dispatchBtn}</span>
          </Button>
        </div>
      </div>

      {/* Filter Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <div className="relative min-w-[200px] flex-1 max-w-[340px]">
          <Search
            size={ICON_SIZE.sm}
            strokeWidth={ICON_STROKE}
            className={`${ICON_CLS.sm} pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground`}
          />
          <Input
            type="text"
            className="h-8 pl-8 text-[13px]"
            placeholder={tCopy.searchPlaceholder}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        <Select value={engineFilter} onValueChange={setEngineFilter}>
          <SelectTrigger className="h-8 w-[144px] text-[13px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{tCopy.engineFilterAll}</SelectItem>
            {engineOptions.map((eng) => (
              <SelectItem key={eng} value={eng}>
                {getEngineDisplayName(eng, engineNames)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="h-8 w-[152px] text-[13px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{tCopy.statusFilterAll}</SelectItem>
            {COLUMNS.map((col) => (
              <SelectItem key={col.id} value={col.id}>
                {tCopy.columns[col.id]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select value={projectFilter} onValueChange={setProjectFilter}>
          <SelectTrigger className="h-8 w-[176px] text-[13px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{tCopy.projectFilterAll}</SelectItem>
            {(boardData?.projects || []).map((proj) => (
              <SelectItem key={proj.path} value={proj.path.toLowerCase()}>
                {proj.name} ({proj.count})
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Banners: Offline or Error */}
      {!serviceConnected && (
        <div className="flex shrink-0 items-center justify-between gap-2 rounded-[2px] border border-[#e0ac42]/50 bg-[#e0ac42]/10 px-3 py-1.5 text-[13px] text-foreground">
          <div className="flex items-center gap-2">
            <AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={`${ICON_CLS.sm} text-[#b8821e] dark:text-[#dfb053]`} />
            <span>{tCopy.offlineBanner}</span>
          </div>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 rounded-[2px] border border-destructive/50 bg-destructive/10 px-3 py-1.5 text-[13px] text-destructive"
        >
          <span className="truncate">
            {tCopy.loadErrorPrefix}
            {error}
          </span>
          <Button type="button" size="sm" variant="outline" className="h-7 shrink-0 text-[13px]" onClick={() => void fetchBoard()}>
            {tCopy.retryBtn}
          </Button>
        </div>
      )}

      {/* Main Kanban Area */}
      {isCompletelyEmpty ? (
        <div className="hg-panel flex flex-1 flex-col items-center justify-center gap-4 rounded-[3px] p-8 text-center">
          <div className="flex size-14 items-center justify-center rounded-[2px] border-2 border-foreground/25 bg-muted/40 text-foreground">
            <Play size={24} strokeWidth={ICON_STROKE} />
          </div>
          <p className="max-w-md text-[14.5px] font-medium text-foreground">{tCopy.emptyBoardTitle}</p>
          <Button
            type="button"
            className="gap-1.5 bg-foreground text-[13.5px] font-semibold text-background hover:bg-foreground/90 dark:bg-[#dfb053] dark:text-[#16130d] dark:hover:bg-[#d3a142]"
            onClick={() => void openDispatchModal()}
          >
            <Plus size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
            <span>{tCopy.dispatchBtn}</span>
          </Button>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-x-auto overflow-y-hidden pb-1">
          <div
            className={`grid h-full gap-3 ${
              visibleColumns.length === 1
                ? "grid-cols-1"
                : "min-w-[1160px] grid-cols-5"
            }`}
          >
            {visibleColumns.map((col) => {
              const items = boardData?.columns?.[col.id] || [];
              const totalCount = Number(boardData?.totalByColumn?.[col.id] ?? items.length);
              const hasMore = Boolean(boardData?.hasMore?.[col.id]);
              return (
                <div
                  key={col.id}
                  className={`hg-panel flex min-h-0 flex-col overflow-hidden rounded-[2px] border-t-2 ${col.accentBorder}`}
                >
                  {/* Column header */}
                  <div className="hg-hatch flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={`size-2 shrink-0 rounded-full ${col.dotClass} ${col.pulse && totalCount > 0 ? "animate-pulse" : ""}`}
                      />
                      <span className="truncate text-[13.5px] font-semibold text-foreground">
                        {tCopy.columns[col.id]}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {(col.id === "completed" || col.id === "failed") && totalCount > 0 && !hasActiveFilters && (
                        <button
                          type="button"
                          disabled={Boolean(deletingKey)}
                          onClick={() => void requestDelete(`column:${col.id}`, { column: col.id })}
                          title={tCopy.clearColumnBtn}
                          className={`inline-flex h-6 items-center gap-1 rounded-[2px] border px-1.5 text-[13px] transition-colors disabled:opacity-50 ${
                            armedDeleteKey === `column:${col.id}`
                              ? "border-destructive/60 bg-destructive/10 text-destructive"
                              : "border-transparent text-muted-foreground hover:border-destructive/40 hover:text-destructive"
                          }`}
                        >
                          {deletingKey === `column:${col.id}` ? (
                            <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={`${ICON_CLS.xs} animate-spin`} />
                          ) : (
                            <Trash2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
                          )}
                          <span>
                            {armedDeleteKey === `column:${col.id}` ? tCopy.clearColumnConfirmBtn : tCopy.clearColumnBtn}
                          </span>
                        </button>
                      )}
                      <span className="rounded-[2px] border border-foreground/20 bg-background px-1.5 py-0.5 font-mono text-[13px] font-semibold text-foreground tabular-nums">
                        {totalCount}
                      </span>
                    </div>
                  </div>

                  {/* Column cards */}
                  <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-2.5">
                    {items.length === 0 ? (
                      <div className="flex flex-1 items-center justify-center rounded-[2px] border border-dashed border-border p-4 text-[13px] text-muted-foreground">
                        {tCopy.emptyColumn}
                      </div>
                    ) : (
                      <>
                        {items.map((task) => (
                          <TaskCard
                            key={task.taskId}
                            task={task}
                            nowMs={nowMs}
                            selected={selectedTaskId === task.taskId}
                            busyAction={actionBusyTaskId === task.taskId}
                            tCopy={tCopy}
                            engineNames={engineNames}
                            onSelect={setSelectedTaskId}
                            onPermission={handlePermission}
                            onDelete={handleDeleteTask}
                            deleteArmed={armedDeleteKey === `task:${task.taskId}`}
                            deleting={deletingKey === `task:${task.taskId}`}
                          />
                        ))}
                        {hasMore && (col.id === "completed" || col.id === "failed") && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="w-full shrink-0 text-[13px]"
                            onClick={() => {
                              if (col.id === "completed") setCompletedLimit((n) => n + 20);
                              else setFailedLimit((n) => n + 20);
                            }}
                          >
                            {tCopy.loadMoreBtn}
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Right Slide-Over Task Detail Drawer */}
      {selectedTaskId && (
        <div
          className="fixed inset-0 z-40 flex justify-end bg-black/35"
          onClick={() => setSelectedTaskId("")}
        >
          <aside
            role="dialog"
            aria-modal="true"
            aria-label={detail?.title || selectedTaskId}
            className="flex h-full w-[min(640px,92vw)] flex-col border-l-2 border-foreground/30 bg-card shadow-2xl dark:border-[#dfb053]/45"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Drawer Header */}
            <div className="hg-hatch flex shrink-0 items-start justify-between gap-3 border-b border-border px-4 py-3">
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  {detail && <StatusBadge status={detail.status} copy={tCopy} />}
                  {detail && (
                    <span className="inline-flex items-center gap-1 rounded-[2px] border border-foreground/20 bg-background px-2 py-0.5 font-mono text-[13px] font-semibold">
                      <EngineIcon engine={detail.engine} />
                      <span>{getEngineDisplayName(detail.engine, engineNames)}</span>
                    </span>
                  )}
                  <span className="font-mono text-[13px] text-muted-foreground select-text">
                    {selectedTaskId}
                  </span>
                </div>
                <h3 className="text-[15.5px] leading-snug font-semibold text-foreground break-words">
                  {detail?.title || selectedTaskId}
                </h3>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={tCopy.drawer.closeAria}
                onClick={() => setSelectedTaskId("")}
              >
                <X size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className={ICON_CLS.md} />
              </Button>
            </div>

            {/* Drawer Body */}
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
              {detailLoading && !detail ? (
                <div className="flex flex-1 items-center justify-center gap-2 text-[13.5px] text-muted-foreground">
                  <Loader2 size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className={`${ICON_CLS.md} animate-spin`} />
                  <span>{tCopy.loadingText || "Loading…"}</span>
                </div>
              ) : detail ? (
                <>
                  {/* Metadata Grid */}
                  <div className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-[2px] border border-border bg-muted/25 p-3 text-[13px]">
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <span className="shrink-0 text-muted-foreground">{tCopy.drawer.sourceLabel}</span>
                      <span className="truncate font-mono text-foreground" title={detail.fromAgent || ""}>
                        {detail.fromAgentLabel || detail.fromAgent || "—"}
                      </span>
                    </div>
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <span className="shrink-0 text-muted-foreground">{tCopy.drawer.transportLabel}</span>
                      <span className="truncate font-mono uppercase text-foreground">
                        {detail.transport || "CLI"}
                      </span>
                    </div>
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <span className="shrink-0 text-muted-foreground">{tCopy.drawer.startedLabel}</span>
                      <span className="truncate font-mono text-foreground">{formatDateTime(detail.createdAt)}</span>
                    </div>
                    <div className="flex min-w-0 items-center justify-between gap-2">
                      <span className="shrink-0 text-muted-foreground">{tCopy.drawer.elapsedLabel}</span>
                      <span className="inline-flex items-center gap-1 truncate font-mono text-foreground tabular-nums">
                        <Clock size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
                        {formatElapsedMs(computeLiveElapsedMs(detail, nowMs))}
                      </span>
                    </div>
                    {detail.gitBranch && (
                      <div className="flex min-w-0 items-center justify-between gap-2">
                        <span className="shrink-0 text-muted-foreground">{tCopy.drawer.branchLabel}</span>
                        <span className="inline-flex min-w-0 items-center gap-1 truncate font-mono text-foreground">
                          <GitBranch size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
                          <span className="truncate">{detail.gitBranch}</span>
                        </span>
                      </div>
                    )}
                    {detail.sessionId && (
                      <div className="flex min-w-0 items-center justify-between gap-2">
                        <span className="shrink-0 text-muted-foreground">{tCopy.drawer.sessionLabel}</span>
                        <span className="truncate font-mono text-foreground" title={detail.sessionId}>
                          {detail.sessionId.slice(0, 12)}
                        </span>
                      </div>
                    )}
                    {detail.cwd && (
                      <div className="col-span-2 flex min-w-0 items-center justify-between gap-2 border-t border-border/60 pt-2">
                        <span className="shrink-0 text-muted-foreground">{tCopy.drawer.cwdLabel}</span>
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate font-mono text-foreground select-text" title={detail.cwd}>
                            {detail.cwd}
                          </span>
                          <button
                            type="button"
                            className="shrink-0 cursor-pointer rounded-[2px] p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                            title={tCopy.drawer.openDirBtn}
                            aria-label={tCopy.drawer.openDirBtn}
                            onClick={() => api.invoke("openPath", { path: detail.cwd })}
                          >
                            <FolderOpen size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Stale warning */}
                  {detail.staleWarning && (
                    <div className="flex items-center gap-2 rounded-[2px] border border-amber-600/50 bg-amber-500/12 px-3 py-2 text-[13.5px] text-amber-800 dark:text-amber-300">
                      <AlertTriangle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                      <span>
                        {detail.staleWarning === "process_exited" ? tCopy.staleProcessExited : tCopy.staleEngineOffline}
                      </span>
                    </div>
                  )}

                  {/* Agent question (ACP elicitation, e.g. Droid AskUser) */}
                  {detail.status === "input_required" && detail.pendingPermission?.kind === "question" && (
                    <QuestionForm
                      key={detail.pendingPermission?.requestId || "question"}
                      perm={detail.pendingPermission}
                      busy={actionBusyTaskId === detail.taskId}
                      tCopy={tCopy}
                      pushToast={pushToast}
                      onSubmit={(answers) =>
                        handlePermission(detail, { answers, requestId: detail.pendingPermission?.requestId || "" })
                      }
                      onDecline={() =>
                        handlePermission(detail, {
                          optionId: "elicitation_decline",
                          requestId: detail.pendingPermission?.requestId || "",
                        })
                      }
                    />
                  )}

                  {/* Pending Permission Box */}
                  {detail.status === "input_required" && detail.pendingPermission?.kind !== "question" && (
                    <div className="flex flex-col gap-2.5 rounded-[2px] border-2 border-amber-600/60 bg-amber-500/10 p-3.5 dark:border-amber-400/55">
                      <div className="flex items-center gap-2 text-[14px] font-semibold text-amber-800 dark:text-amber-300">
                        <ShieldAlert size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className={ICON_CLS.md} />
                        <span>{tCopy.drawer.permissionHeading}</span>
                      </div>
                      <div className="text-[13.5px] text-foreground">
                        {detail.pendingPermission?.title || detail.statusMessage || tCopy.drawer.permissionFallbackTitle}
                      </div>
                      {detail.pendingPermission?.reason && (
                        <div className="text-[13px] text-muted-foreground">{detail.pendingPermission.reason}</div>
                      )}
                      {Array.isArray(detail.pendingPermission?.locations) && detail.pendingPermission.locations.length > 0 && (
                        <div className="flex flex-col gap-1 rounded-[2px] border border-border bg-background/70 px-2.5 py-1.5 font-mono text-[13px] text-foreground select-text">
                          {detail.pendingPermission.locations.map((loc, idx) => (
                            <span key={idx} className="truncate" title={loc}>
                              {loc}
                            </span>
                          ))}
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        {Array.isArray(detail.pendingPermission?.options) && detail.pendingPermission.options.length > 0 ? (
                          detail.pendingPermission.options.map((opt) => {
                            const isReject = /reject|deny/i.test(`${opt.kind} ${opt.optionId}`);
                            return (
                              <Button
                                key={opt.optionId}
                                type="button"
                                size="sm"
                                variant={isReject ? "outline" : "default"}
                                className={
                                  isReject
                                    ? "border-destructive/50 text-[13px] text-destructive hover:bg-destructive/10 hover:text-destructive"
                                    : "bg-[#dfb053] text-[13px] font-semibold text-[#16130d] hover:bg-[#d3a142]"
                                }
                                disabled={actionBusyTaskId === detail.taskId}
                                onClick={() =>
                                  handlePermission(detail, {
                                    optionId: opt.optionId,
                                    allow: !isReject,
                                    requestId: detail.pendingPermission?.requestId || "",
                                  })
                                }
                              >
                                {opt.name || opt.optionId}
                              </Button>
                            );
                          })
                        ) : (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              className="bg-[#dfb053] text-[13px] font-semibold text-[#16130d] hover:bg-[#d3a142]"
                              disabled={actionBusyTaskId === detail.taskId}
                              onClick={() =>
                                handlePermission(detail, {
                                  allow: true,
                                  requestId: detail.pendingPermission?.requestId || "",
                                })
                              }
                            >
                              {tCopy.allowBtn}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="border-destructive/50 text-[13px] text-destructive hover:bg-destructive/10 hover:text-destructive"
                              disabled={actionBusyTaskId === detail.taskId}
                              onClick={() =>
                                handlePermission(detail, {
                                  allow: false,
                                  requestId: detail.pendingPermission?.requestId || "",
                                })
                              }
                            >
                              {tCopy.denyBtn}
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Terminal Result or Error Summary */}
                  {detail.status === "completed" && detail.resultSummary && (
                    <div className="flex flex-col gap-1.5 rounded-[2px] border border-[#1b8a5a]/40 bg-[#1b8a5a]/8 p-3 dark:border-[#3fb984]/40 dark:bg-[#3fb984]/10">
                      <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[#166e48] dark:text-[#3fb984]">
                        <CheckCircle2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                        <span>{tCopy.drawer.resultHeading}</span>
                      </div>
                      <pre className="max-h-40 overflow-y-auto font-sans text-[13.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground select-text">
                        {detail.result?.summary || detail.resultSummary}
                      </pre>
                    </div>
                  )}

                  {(detail.status === "failed" || detail.status === "cancelled") && detail.errorSummary && (
                    <div className="flex flex-col gap-1.5 rounded-[2px] border border-destructive/45 bg-destructive/8 p-3">
                      <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-destructive">
                        <XCircle size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                        <span>{tCopy.drawer.errorHeading}</span>
                      </div>
                      <pre className="max-h-36 overflow-y-auto font-mono text-[13px] whitespace-pre-wrap break-words text-destructive select-text">
                        {detail.error?.message || detail.errorSummary}
                      </pre>
                    </div>
                  )}

                  {/* Execution Timeline */}
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between border-b border-border pb-1.5">
                      <span className="font-mono text-[13px] font-semibold text-foreground">
                        {tCopy.drawer.timelineHeading} ({detail.timeline?.length || 0})
                      </span>
                    </div>
                    {!detail.timeline || detail.timeline.length === 0 ? (
                      <div className="py-4 text-center text-[13px] text-muted-foreground">
                        {tCopy.drawer.timelineEmpty}
                      </div>
                    ) : (
                      <div className="flex flex-col gap-1.5">
                        {detail.timeline.map((step) => {
                          const isExpanded = expandedSteps.has(step.id);
                          const canExpand = Boolean(step.hasDetail || step.inputPreview || step.outputPreview || step.planEntries?.length);
                          return (
                            <div
                              key={step.id}
                              className="rounded-[2px] border border-border bg-background/60"
                            >
                              <button
                                type="button"
                                disabled={!canExpand}
                                onClick={() => canExpand && toggleStepExpand(step.id)}
                                className={`flex w-full items-start gap-2.5 px-3 py-2 text-left text-[13px] ${
                                  canExpand ? "cursor-pointer hover:bg-muted/40" : "cursor-default"
                                }`}
                              >
                                <span className="mt-0.5 shrink-0 text-muted-foreground">
                                  <StepIcon step={step} />
                                </span>
                                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-semibold text-foreground">
                                      {getStepLabel(step, tCopy.drawer)}
                                    </span>
                                    {step.target && (
                                      <span className="max-w-[260px] truncate rounded-[2px] bg-muted px-1.5 py-0 font-mono text-[13px] text-foreground/85" title={step.target}>
                                        {step.target}
                                      </span>
                                    )}
                                    {typeof step.exitCode === "number" && (
                                      <span
                                        className={`rounded-[2px] px-1.5 py-0 font-mono text-[13px] ${
                                          step.exitCode === 0
                                            ? "bg-[#1b8a5a]/12 text-[#166e48] dark:text-[#3fb984]"
                                            : "bg-destructive/12 text-destructive"
                                        }`}
                                      >
                                        {tCopy.drawer.exitCodePrefix} {step.exitCode}
                                      </span>
                                    )}
                                    {step.status === "running" && (
                                      <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={`${ICON_CLS.xs} animate-spin text-[#b8821e] dark:text-[#dfb053]`} />
                                    )}
                                  </div>
                                  {step.summary && step.summary !== step.target && (
                                    <div className="line-clamp-2 text-[13px] text-muted-foreground break-words">
                                      {step.summary}
                                    </div>
                                  )}
                                </div>
                                <div className="flex shrink-0 items-center gap-1.5 font-mono text-[13px] text-muted-foreground">
                                  {step.durationMs > 0 && <span>{formatElapsedMs(step.durationMs)}</span>}
                                  {step.timestamp && <span>{formatClockTime(step.timestamp)}</span>}
                                  {canExpand &&
                                    (isExpanded ? (
                                      <ChevronDown size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                                    ) : (
                                      <ChevronRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={ICON_CLS.sm} />
                                    ))}
                                </div>
                              </button>

                              {isExpanded && canExpand && (
                                <div className="flex flex-col gap-2 border-t border-border bg-muted/20 px-3 py-2.5 text-[13px]">
                                  {Array.isArray(step.planEntries) && step.planEntries.length > 0 ? (
                                    <ul className="flex flex-col gap-1">
                                      {step.planEntries.map((pe, pIdx) => (
                                        <li key={pIdx} className="flex items-start gap-2 text-[13px]">
                                          <span
                                            className="inline-flex h-[18px] shrink-0 items-center"
                                            title={getTodoStatusLabel(pe.status, tCopy.todo)}
                                          >
                                            <TodoStatusIcon
                                              status={pe.status}
                                              terminal={detail?.status === "completed" || detail?.status === "failed" || detail?.status === "cancelled"}
                                            />
                                          </span>
                                          <span
                                            className={`break-words ${
                                              pe.status === "cancelled" ? "text-muted-foreground line-through" : "text-foreground"
                                            }`}
                                          >
                                            {pe.content}
                                          </span>
                                        </li>
                                      ))}
                                    </ul>
                                  ) : (
                                    <>
                                      {step.inputPreview && (
                                        <div className="flex flex-col gap-1">
                                          <span className="font-mono text-[13px] font-medium text-muted-foreground">
                                            {tCopy.drawer.inputLabel}
                                          </span>
                                          <pre className="max-h-48 overflow-auto rounded-[2px] border border-border bg-background p-2 font-mono text-[13px] whitespace-pre-wrap break-all text-foreground select-text">
                                            {step.inputPreview}
                                          </pre>
                                        </div>
                                      )}
                                      {step.outputPreview && (
                                        <div className="flex flex-col gap-1">
                                          <span className="font-mono text-[13px] font-medium text-muted-foreground">
                                            {tCopy.drawer.outputLabel}
                                          </span>
                                          <pre className="max-h-56 overflow-auto rounded-[2px] border border-border bg-background p-2 font-mono text-[13px] whitespace-pre-wrap break-all text-foreground select-text">
                                            {step.outputPreview}
                                          </pre>
                                        </div>
                                      )}
                                    </>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              ) : null}
            </div>

            {/* Drawer Footer Actions */}
            {detail && (
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/20 px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  {detail.canStop && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="gap-1.5 border-destructive/50 text-[13px] text-destructive hover:bg-destructive/10 hover:text-destructive"
                      disabled={stoppingTask}
                      onClick={() => void handleCancelTask(detail.taskId)}
                    >
                      <Square size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
                      <span>{stoppingTask ? tCopy.drawer.stoppingBtn : tCopy.drawer.stopBtn}</span>
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="gap-1.5 text-[13px]"
                    onClick={() => void handleOpenFullLog(detail.taskId)}
                  >
                    <FileText size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
                    <span>{tCopy.drawer.fullLogBtn}</span>
                  </Button>
                  {(detail.column === "completed" || detail.column === "failed" || detail.staleWarning === "process_exited") && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={`gap-1.5 text-[13px] ${
                        armedDeleteKey === `task:${detail.taskId}`
                          ? "border-destructive bg-destructive/10 text-destructive hover:bg-destructive/15 hover:text-destructive"
                          : "border-destructive/50 text-destructive hover:bg-destructive/10 hover:text-destructive"
                      }`}
                      disabled={deletingKey === `task:${detail.taskId}`}
                      onClick={() => void handleDeleteTask(detail)}
                    >
                      {deletingKey === `task:${detail.taskId}` ? (
                        <Loader2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={`${ICON_CLS.xs} animate-spin`} />
                      ) : (
                        <Trash2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
                      )}
                      <span>
                        {armedDeleteKey === `task:${detail.taskId}` ? tCopy.deleteConfirmBtn : tCopy.drawer.deleteTaskBtn}
                      </span>
                    </Button>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {remoteChatUrl && detail.sessionKey && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="gap-1.5 text-[13px]"
                      onClick={() => {
                        const sep = remoteChatUrl.includes("#") ? "&" : "#";
                        const targetUrl = `${remoteChatUrl}${sep}session=${encodeURIComponent(detail.sessionKey)}`;
                        void api.invoke("openExternalUrl", { url: targetUrl }).catch(() => {});
                      }}
                    >
                      <span>{tCopy.drawer.openSessionBtn}</span>
                      <ExternalLink size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="gap-1.5 text-[13px]"
                    onClick={async () => {
                      try {
                        await api.invoke("copyText", { text: detail.taskId });
                        pushToast?.(tCopy.drawer.copiedIdToast);
                      } catch {}
                    }}
                  >
                    <Copy size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
                    <span>{tCopy.drawer.copyIdBtn}</span>
                  </Button>
                </div>
              </div>
            )}
          </aside>
        </div>
      )}

      {/* Full Log Modal */}
      <Dialog open={fullLogOpen} onOpenChange={setFullLogOpen}>
        <DialogContent className="max-w-[760px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-[15px]">
              <Terminal size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className={ICON_CLS.md} />
              <span>{tCopy.drawer.fullLogTitle}</span>
              {selectedTaskId && (
                <span className="font-mono text-[13px] font-normal text-muted-foreground">{selectedTaskId}</span>
              )}
            </DialogTitle>
          </DialogHeader>
          <div className="max-h-[62vh] overflow-auto rounded-[2px] border border-border bg-background p-3">
            {fullLogLoading ? (
              <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
                <Loader2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className={`${ICON_CLS.sm} animate-spin`} />
                <span>{tCopy.loadingText || "Loading…"}</span>
              </div>
            ) : fullLogText ? (
              <pre className="font-mono text-[13px] leading-relaxed whitespace-pre-wrap break-all text-foreground select-text">
                {fullLogText}
              </pre>
            ) : (
              <div className="text-[13px] text-muted-foreground">{tCopy.drawer.fullLogEmpty}</div>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => selectedTaskId && void handleOpenFullLog(selectedTaskId)}
            >
              {tCopy.refreshBtn}
            </Button>
            <Button type="button" size="sm" onClick={() => setFullLogOpen(false)}>
              {tCopy.closeBtn || "Close"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dispatch New Task Modal */}
      <Dialog open={dispatchOpen} onOpenChange={setDispatchOpen}>
        <DialogContent className="max-w-[520px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-[15px]">
              <ArrowUpRight size={ICON_SIZE.md} strokeWidth={ICON_STROKE} className={ICON_CLS.md} />
              <span>{tCopy.dispatchModal.title}</span>
            </DialogTitle>
          </DialogHeader>

          <form onSubmit={handleDispatchSubmit} className="flex flex-col gap-3">
            {!serviceConnected && (
              <div className="rounded-[2px] border border-amber-600/50 bg-amber-500/10 px-3 py-2 text-[13px] text-amber-800 dark:text-amber-300">
                {tCopy.dispatchModal.requireConnected}
              </div>
            )}
            {serviceConnected && !agentsAllowed && (
              <div className="rounded-[2px] border border-destructive/50 bg-destructive/10 px-3 py-2 text-[13px] text-destructive">
                {tCopy.dispatchModal.agentsDisabled}
              </div>
            )}

            <div className="flex flex-col gap-1.5">
              <label className="text-[13px] font-medium text-foreground">{tCopy.dispatchModal.engineLabel}</label>
              <Select value={dispatchEngine} onValueChange={setDispatchEngine}>
                <SelectTrigger className="h-9 text-[13.5px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">{tCopy.dispatchModal.autoEngine}</SelectItem>
                  {(dispatchOpts?.engines?.length
                    ? dispatchOpts.engines.map((e) => e.engine)
                    : KNOWN_ENGINES
                  ).map((eng) => (
                    <SelectItem key={eng} value={eng}>
                      {getEngineDisplayName(eng, engineNames)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-[13px] font-medium text-foreground">{tCopy.dispatchModal.cwdLabel}</label>
              <div className="flex items-center gap-2">
                <Input
                  type="text"
                  className="h-9 flex-1 font-mono text-[13px]"
                  placeholder={tCopy.dispatchModal.cwdPlaceholder}
                  value={dispatchCwd}
                  onChange={(e) => setDispatchCwd(e.target.value)}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-9 shrink-0 text-[13px]"
                  onClick={async () => {
                    const res = await api.invoke("pickDirectory");
                    if (!res?.canceled && res?.path) setDispatchCwd(res.path);
                  }}
                >
                  {tCopy.dispatchModal.pickDirBtn}
                </Button>
              </div>
              {Array.isArray(dispatchOpts?.projects) && dispatchOpts.projects.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  {dispatchOpts.projects.slice(0, 6).map((p) => (
                    <button
                      key={p.path}
                      type="button"
                      onClick={() => setDispatchCwd(p.path)}
                      className={`cursor-pointer rounded-[2px] border px-2 py-0.5 font-mono text-[13px] transition-colors ${
                        dispatchCwd === p.path
                          ? "border-[#e0ac42] bg-[#e0ac42]/15 text-[#9a6b12] dark:border-[#dfb053] dark:text-[#dfb053]"
                          : "border-border bg-muted/35 text-muted-foreground hover:text-foreground"
                      }`}
                      title={p.path}
                    >
                      {p.name}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-[13px] font-medium text-foreground">{tCopy.dispatchModal.titleLabel}</label>
              <Input
                type="text"
                className="h-9 text-[13.5px]"
                placeholder={tCopy.dispatchModal.titlePlaceholder}
                value={dispatchTitle}
                onChange={(e) => setDispatchTitle(e.target.value)}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-[13px] font-medium text-foreground">{tCopy.dispatchModal.promptLabel}</label>
              <Textarea
                rows={4}
                className="text-[13.5px]"
                placeholder={tCopy.dispatchModal.promptPlaceholder}
                value={dispatchPrompt}
                onChange={(e) => setDispatchPrompt(e.target.value)}
              />
            </div>

            {dispatchError && (
              <p role="alert" className="text-[13px] text-destructive">
                {dispatchError}
              </p>
            )}

            <DialogFooter>
              <Button type="button" size="sm" variant="outline" onClick={() => setDispatchOpen(false)}>
                {tCopy.dispatchModal.cancelBtn}
              </Button>
              <Button
                type="submit"
                size="sm"
                className="bg-foreground text-[13.5px] font-semibold text-background hover:bg-foreground/90 dark:bg-[#dfb053] dark:text-[#16130d] dark:hover:bg-[#d3a142]"
                disabled={dispatchSubmitting || !dispatchPrompt.trim() || !serviceConnected || !agentsAllowed}
              >
                {dispatchSubmitting ? tCopy.dispatchModal.submittingBtn : tCopy.dispatchModal.submitBtn}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}
