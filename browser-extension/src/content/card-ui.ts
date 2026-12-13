import { AutoExecutePolicy, BridgeStateSnapshot } from "../shared/types.js";
import { ParsedToolCall } from "../shared/protocol-jsonl.js";
import { SiteAdapter } from "./adapters/types.js";

export type CardExecutionState =
  | "streaming"
  | "stalled"
  | "historical"
  | "pending_approval"
  | "queued"
  | "running"
  | "done"
  | "error";

export interface CardViewModel {
  key: string;
  call: ParsedToolCall;
  state: CardExecutionState;
  readOnly: boolean;
  outputText?: string;
  durationMs?: number;
  errorHint?: string;
}

const STYLE_ID = "localmcp-aistudio-bridge-styles";

export function ensureBridgeStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
    .localmcp-card, .localmcp-bar, .localmcp-chips-tray, .localmcp-bubble-fold {
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 13px;
      line-height: 1.45;
      color: var(--color-on-surface, #e8e6e1);
      box-sizing: border-box;
    }
    .localmcp-card {
      margin: 8px 0;
      padding: 10px 12px;
      border-radius: 10px;
      background: var(--color-surface-container, #1b1a18);
      border: 1px solid var(--color-outline-variant, rgba(223, 176, 83, 0.35));
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .localmcp-card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .localmcp-card-title {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-weight: 600;
      font-size: 13px;
    }
    .localmcp-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #dfb053;
      display: inline-block;
      flex-shrink: 0;
    }
    .localmcp-dot-ok { background: #3fb950; }
    .localmcp-dot-err { background: #f85149; }
    .localmcp-dot-muted { background: #8b949e; }
    .localmcp-badge {
      font-size: 13px;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid var(--color-outline-variant, rgba(255,255,255,0.18));
      background: rgba(223, 176, 83, 0.12);
      color: #dfb053;
      font-weight: 500;
    }
    .localmcp-badge-muted {
      background: rgba(139, 148, 158, 0.16);
      color: var(--color-on-surface, #c9d1d9);
    }
    .localmcp-badge-ok {
      background: rgba(63, 185, 80, 0.16);
      color: #3fb950;
    }
    .localmcp-badge-err {
      background: rgba(248, 81, 73, 0.16);
      color: #f85149;
    }
    .localmcp-card-summary {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 13px;
      opacity: 0.9;
      word-break: break-all;
    }
    .localmcp-card-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .localmcp-btn {
      font-size: 13px;
      font-weight: 600;
      padding: 5px 12px;
      border-radius: 6px;
      border: 1px solid var(--color-outline-variant, rgba(255,255,255,0.22));
      background: transparent;
      color: var(--color-on-surface, #e8e6e1);
      cursor: pointer;
    }
    .localmcp-btn:hover { opacity: 0.9; }
    .localmcp-btn-primary {
      background: #dfb053;
      color: #16130d;
      border-color: #dfb053;
    }
    .localmcp-btn-ghost {
      border-color: transparent;
      padding: 4px 8px;
    }
    .localmcp-details pre {
      margin: 6px 0 0;
      padding: 8px;
      max-height: 220px;
      overflow: auto;
      border-radius: 6px;
      background: rgba(0, 0, 0, 0.28);
      font-size: 13px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .localmcp-chips-tray {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      padding: 6px 8px;
      margin-bottom: 6px;
      border-radius: 8px;
      background: var(--color-surface-container, rgba(27, 26, 24, 0.9));
      border: 1px solid var(--color-outline-variant, rgba(223, 176, 83, 0.35));
    }
    .localmcp-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      border-radius: 999px;
      background: rgba(223, 176, 83, 0.16);
      border: 1px solid rgba(223, 176, 83, 0.45);
      padding: 2px 8px;
    }
    .localmcp-chip-label, .localmcp-chip-remove {
      background: transparent;
      border: none;
      color: var(--color-on-surface, #f2efe9);
      font-size: 13px;
      cursor: pointer;
      padding: 0 2px;
    }
    .localmcp-chip-preview {
      width: 100%;
      margin-top: 6px;
      padding: 8px;
      border-radius: 6px;
      background: rgba(0, 0, 0, 0.35);
    }
    .localmcp-chip-preview-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 4px;
      font-weight: 600;
    }
    .localmcp-chip-preview-body {
      margin: 0;
      max-height: 180px;
      overflow: auto;
      white-space: pre-wrap;
      font-size: 13px;
    }
    .localmcp-bar {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 6px 10px;
      border-radius: 10px;
      background: var(--color-surface-container, #1b1a18);
      border: 1px solid var(--color-outline-variant, rgba(223, 176, 83, 0.45));
      z-index: 9999;
    }
    .localmcp-bar-floating {
      position: fixed;
      right: 16px;
      bottom: 16px;
      box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
    }
    .localmcp-bubble-fold {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 10px;
      border-radius: 8px;
      background: var(--color-surface-container, rgba(27, 26, 24, 0.85));
      border: 1px solid var(--color-outline-variant, rgba(223, 176, 83, 0.3));
      margin-bottom: 6px;
    }
    .localmcp-hidden-raw {
      display: none !important;
    }
  `;
  document.head.appendChild(style);
}

function summarizeArgs(args: Record<string, unknown>): string {
  const priorityKeys = ["path", "command", "query", "pattern", "target", "url", "names", "cwd"];
  const parts: string[] = [];
  for (const key of priorityKeys) {
    if (args[key] !== undefined) {
      const val = typeof args[key] === "string" ? args[key] : JSON.stringify(args[key]);
      parts.push(`${key}=${val.length > 80 ? `${val.slice(0, 77)}...` : val}`);
    }
  }
  if (parts.length === 0) {
    const keys = Object.keys(args);
    if (keys.length === 0) return "{}";
    return keys
      .slice(0, 3)
      .map((k) => `${k}=${JSON.stringify(args[k])}`)
      .join(" · ");
  }
  return parts.join(" · ");
}

function stateBadgeInfo(state: CardExecutionState, readOnly: boolean): { text: string; cls: string } {
  switch (state) {
    case "streaming":
      return { text: "输出中", cls: "localmcp-badge-muted" };
    case "stalled":
      return { text: "输出中断", cls: "localmcp-badge-err" };
    case "historical":
      return { text: "历史记录", cls: "localmcp-badge-muted" };
    case "pending_approval":
      return { text: readOnly ? "就绪" : "待确认", cls: "localmcp-badge" };
    case "queued":
      return { text: "排队中", cls: "localmcp-badge" };
    case "running":
      return { text: "执行中", cls: "localmcp-badge" };
    case "done":
      return { text: "已完成", cls: "localmcp-badge-ok" };
    case "error":
      return { text: "失败", cls: "localmcp-badge-err" };
  }
}

function policyDisplayLabel(policy: AutoExecutePolicy): string {
  switch (policy) {
    case "readonly":
      return "只读";
    case "all":
      return "全部";
    case "off":
      return "关闭";
  }
}

export class CardUiManager {
  private cardsByKey = new Map<string, HTMLDivElement>();
  private barEl: HTMLDivElement | null = null;
  private foldedBubbles = new WeakSet<HTMLElement>();

  constructor(
    private handlers: {
      onRun: (key: string) => void;
      onCancel: (key: string) => void;
      onInsertResult: (key: string) => void;
      onInjectTools: () => void;
      onCyclePolicy: () => void;
      onReconnect: () => void;
    }
  ) {}

  renderCard(pre: HTMLPreElement, vm: CardViewModel): HTMLDivElement {
    ensureBridgeStyles();
    let card = this.cardsByKey.get(vm.key);
    if (!card || !card.isConnected) {
      card = document.createElement("div");
      card.className = "localmcp-card";
      card.dataset.localmcpKey = vm.key;
      card.dataset.callId = vm.call.callId;
      card.dataset.toolName = vm.call.toolName;
      pre.insertAdjacentElement("afterend", card);
      this.cardsByKey.set(vm.key, card);
    }

    card.dataset.state = vm.state;
    const badge = stateBadgeInfo(vm.state, vm.readOnly);
    const dotCls =
      vm.state === "done"
        ? "localmcp-dot localmcp-dot-ok"
        : vm.state === "error" || vm.state === "stalled"
          ? "localmcp-dot localmcp-dot-err"
          : vm.state === "historical"
            ? "localmcp-dot localmcp-dot-muted"
            : "localmcp-dot";

    card.innerHTML = "";

    const header = document.createElement("div");
    header.className = "localmcp-card-header";

    const title = document.createElement("div");
    title.className = "localmcp-card-title";
    const dot = document.createElement("span");
    dot.className = dotCls;
    const label = document.createElement("span");
    label.textContent = `${vm.call.toolName} #${vm.call.callId}`;
    title.append(dot, label);

    const badgeEl = document.createElement("span");
    badgeEl.className = `localmcp-badge ${badge.cls}`;
    badgeEl.textContent = vm.durationMs !== undefined ? `${badge.text} (${vm.durationMs}ms)` : badge.text;

    header.append(title, badgeEl);
    card.appendChild(header);

    const summary = document.createElement("div");
    summary.className = "localmcp-card-summary";
    summary.textContent = vm.call.description || summarizeArgs(vm.call.args);
    card.appendChild(summary);

    if (vm.errorHint) {
      const err = document.createElement("div");
      err.className = "localmcp-card-summary";
      err.textContent = vm.errorHint;
      card.appendChild(err);
    }

    const actions = document.createElement("div");
    actions.className = "localmcp-card-actions";

    if (vm.state === "running") {
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "localmcp-btn";
      cancelBtn.dataset.action = "cancel";
      cancelBtn.textContent = "取消";
      cancelBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.handlers.onCancel(vm.key);
      });
      actions.appendChild(cancelBtn);
    } else if (vm.state !== "streaming") {
      const runBtn = document.createElement("button");
      runBtn.type = "button";
      runBtn.className =
        vm.state === "pending_approval" ? "localmcp-btn localmcp-btn-primary" : "localmcp-btn";
      runBtn.dataset.action = "run";
      runBtn.textContent = vm.state === "done" || vm.state === "error" ? "重新运行" : "运行";
      runBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.handlers.onRun(vm.key);
      });
      actions.appendChild(runBtn);
    }

    if (vm.outputText) {
      const insertBtn = document.createElement("button");
      insertBtn.type = "button";
      insertBtn.className = "localmcp-btn";
      insertBtn.dataset.action = "insert-result";
      insertBtn.textContent = "插入结果";
      insertBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.handlers.onInsertResult(vm.key);
      });
      actions.appendChild(insertBtn);
    }

    card.appendChild(actions);

    const argsDetails = document.createElement("details");
    argsDetails.className = "localmcp-details";
    const argsSummary = document.createElement("summary");
    argsSummary.textContent = "参数";
    const argsPre = document.createElement("pre");
    argsPre.textContent = JSON.stringify(vm.call.args, null, 2);
    argsDetails.append(argsSummary, argsPre);
    card.appendChild(argsDetails);

    if (vm.outputText) {
      const outDetails = document.createElement("details");
      outDetails.className = "localmcp-details";
      if (vm.state === "error") outDetails.open = true;
      const outSummary = document.createElement("summary");
      outSummary.textContent = "返回结果";
      const outPre = document.createElement("pre");
      outPre.textContent = vm.outputText;
      outDetails.append(outSummary, outPre);
      card.appendChild(outDetails);
    }

    return card;
  }

  foldUserResultBubble(bubble: HTMLElement): void {
    if (this.foldedBubbles.has(bubble)) return;
    ensureBridgeStyles();
    this.foldedBubbles.add(bubble);

    const rawText = bubble.innerText || bubble.textContent || "";
    const count = (rawText.match(/<function_result\b/gi) || []).length || 1;

    const rawWrapper = document.createElement("div");
    rawWrapper.className = "localmcp-hidden-raw";
    while (bubble.firstChild) {
      rawWrapper.appendChild(bubble.firstChild);
    }

    const foldBar = document.createElement("div");
    foldBar.className = "localmcp-bubble-fold";
    const info = document.createElement("span");
    info.textContent = `LocalMCP 工具结果（${count}）`;
    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "localmcp-btn";
    toggleBtn.textContent = "展开原文";
    toggleBtn.addEventListener("click", () => {
      const hidden = rawWrapper.classList.toggle("localmcp-hidden-raw");
      toggleBtn.textContent = hidden ? "展开原文" : "收起";
    });
    foldBar.append(info, toggleBtn);

    bubble.append(foldBar, rawWrapper);
  }

  renderControlBar(adapter: SiteAdapter | null, snapshot: BridgeStateSnapshot | null): void {
    ensureBridgeStyles();
    if (!adapter) {
      this.barEl?.remove();
      this.barEl = null;
      return;
    }

    const anchor = adapter.getToolbarAnchor();
    if (!this.barEl) {
      this.barEl = document.createElement("div");
      this.barEl.setAttribute("data-localmcp-ui", "control-bar");
    }

    if (anchor) {
      this.barEl.className = "localmcp-bar";
      if (this.barEl.parentElement !== anchor.container) {
        if (anchor.insertAfter && anchor.insertAfter.parentElement === anchor.container) {
          anchor.insertAfter.insertAdjacentElement("afterend", this.barEl);
        } else {
          anchor.container.appendChild(this.barEl);
        }
      }
    } else {
      this.barEl.className = "localmcp-bar localmcp-bar-floating";
      if (!this.barEl.isConnected) {
        document.body.appendChild(this.barEl);
      }
    }

    const connected = Boolean(snapshot?.connected);
    const toolCount = snapshot?.tools?.length ?? 0;
    const policy: AutoExecutePolicy = snapshot?.config?.autoExecutePolicy ?? "readonly";

    this.barEl.innerHTML = "";

    const dot = document.createElement("span");
    dot.className = connected ? "localmcp-dot localmcp-dot-ok" : "localmcp-dot localmcp-dot-err";

    const status = document.createElement("span");
    status.textContent = connected ? `LocalMCP（${toolCount} 工具）` : "LocalMCP 未连接";

    const injectBtn = document.createElement("button");
    injectBtn.type = "button";
    injectBtn.className = "localmcp-btn localmcp-btn-primary";
    injectBtn.dataset.action = "inject-tools";
    injectBtn.textContent = "注入工具";
    injectBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.handlers.onInjectTools();
    });

    const policyBtn = document.createElement("button");
    policyBtn.type = "button";
    policyBtn.className = "localmcp-btn";
    policyBtn.dataset.action = "cycle-policy";
    policyBtn.textContent = `自动：${policyDisplayLabel(policy)}`;
    policyBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.handlers.onCyclePolicy();
    });

    this.barEl.append(dot, status, injectBtn, policyBtn);

    if (!connected) {
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "localmcp-btn";
      retryBtn.dataset.action = "reconnect";
      retryBtn.textContent = "重连";
      retryBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.handlers.onReconnect();
      });
      this.barEl.appendChild(retryBtn);
    }
  }

  clearCards(): void {
    for (const card of this.cardsByKey.values()) {
      card.remove();
    }
    this.cardsByKey.clear();
  }
}
