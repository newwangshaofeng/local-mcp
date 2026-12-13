import {
  AutoExecutePolicy,
  BgToClientMessage,
  BridgeStateSnapshot,
  ClientToBgMessage,
  McpToolSummary,
} from "../shared/types.js";
import { buildSystemInstructions, LOCAL_META_TOOL_NAME } from "../shared/instructions.js";
import { formatFunctionResult, ParsedToolCall } from "../shared/protocol-jsonl.js";
import { SiteAdapter } from "./adapters/types.js";
import { CardExecutionState, CardUiManager } from "./card-ui.js";
import { ObservedCallBlock } from "./dom-observer.js";
import { InputChipsManager } from "./input-chips.js";
import { TurnGate } from "./turn-gate.js";

export interface BridgeTransport {
  send(message: ClientToBgMessage): void;
  onMessage(handler: (message: BgToClientMessage) => void): () => void;
}

interface TrackedCallRecord {
  key: string;
  pre: HTMLPreElement;
  call: ParsedToolCall;
  state: CardExecutionState;
  readOnly: boolean;
  outputText?: string;
  durationMs?: number;
  errorHint?: string;
  inFlightReqId?: string;
  originHref?: string;
  originGen?: number;
  autoTriggered?: boolean;
}

export function isToolReadOnly(toolName: string, tools: McpToolSummary[]): boolean {
  if (toolName === LOCAL_META_TOOL_NAME) return true;
  const found = tools.find((t) => t.name === toolName);
  return Boolean(found?.annotations?.readOnlyHint === true);
}

export function shouldAutoExecuteTool(
  policy: AutoExecutePolicy,
  toolName: string,
  tools: McpToolSummary[]
): boolean {
  if (policy === "off") return false;
  if (policy === "all") return true;
  return isToolReadOnly(toolName, tools);
}

export class AutomationController {
  private state: BridgeStateSnapshot | null = null;
  private adapter: SiteAdapter | null = null;
  private records = new Map<string, TrackedCallRecord>();
  private reqToKey = new Map<string, string>();
  private reqCounter = 0;
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private autoSubmitScheduled = false;
  private cardUi: CardUiManager;

  constructor(
    private transport: BridgeTransport,
    private turnGate: TurnGate,
    private chips: InputChipsManager,
    private getCurrentHref: () => string = () => window.location.href
  ) {
    this.cardUi = new CardUiManager({
      onRun: (key) => this.runManual(key),
      onCancel: (key) => this.cancelCall(key),
      onInsertResult: (key) => this.insertResultChip(key),
      onInjectTools: () => this.injectInstructionsChip(),
      onCyclePolicy: () => this.cyclePolicy(),
      onReconnect: () => this.sendMessage({ type: "RECONNECT", reqId: this.nextReqId() }),
    });

    this.transport.onMessage((msg) => this.handleBgMessage(msg));
    this.sendMessage({ type: "GET_STATE", reqId: this.nextReqId() });
  }

  setAdapter(adapter: SiteAdapter | null): void {
    this.adapter = adapter;
    this.chips.setAdapter(adapter);
    this.cardUi.renderControlBar(adapter, this.state);
  }

  getState(): BridgeStateSnapshot | null {
    return this.state;
  }

  private nextReqId(): string {
    this.reqCounter += 1;
    return `req_${Date.now()}_${this.reqCounter}`;
  }

  private sendMessage(msg: ClientToBgMessage): void {
    this.transport.send(msg);
  }

  private updateKeepAlive(): void {
    const hasInFlight = this.reqToKey.size > 0;
    if (hasInFlight && !this.keepAliveTimer) {
      this.keepAliveTimer = setInterval(() => {
        if (this.reqToKey.size === 0) {
          this.stopKeepAlive();
          return;
        }
        this.sendMessage({ type: "PING", reqId: this.nextReqId() });
      }, 15000);
    } else if (!hasInFlight) {
      this.stopKeepAlive();
    }
  }

  private stopKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  private handleBgMessage(msg: BgToClientMessage): void {
    if (msg.type === "PONG") return;
    if (msg.type === "STATE_SNAPSHOT") {
      this.state = {
        connected: msg.connected,
        serverInfo: msg.serverInfo,
        endpoint: msg.endpoint,
        tools: msg.tools,
        instructions: msg.instructions,
        config: msg.config,
        lastError: msg.lastError,
      };
      this.cardUi.renderControlBar(this.adapter, this.state);
      return;
    }

    if (msg.type === "TOOL_RESULT") {
      const key = this.reqToKey.get(msg.reqId);
      this.reqToKey.delete(msg.reqId);
      this.updateKeepAlive();
      if (!key) return;

      const rec = this.records.get(key);
      if (!rec) return;

      rec.inFlightReqId = undefined;
      rec.durationMs = msg.durationMs;
      rec.outputText = msg.text;
      rec.state = msg.ok ? "done" : "error";
      rec.errorHint = msg.ok ? undefined : msg.text;
      this.renderRecord(rec);

      // Guard against cross-session bleed when user navigated away while tool was running
      const sameSession =
        rec.originHref !== undefined &&
        rec.originGen !== undefined &&
        this.turnGate.isSameSession(rec.originHref, rec.originGen, this.getCurrentHref());

      if (!sameSession) {
        return;
      }

      if (rec.autoTriggered) {
        this.queueResultChip(rec);
        if (this.state?.config.autoSubmit && !this.hasRunningCalls()) {
          void this.attemptAutoSubmit(rec.originHref!, rec.originGen!);
        }
      }
    }
  }

  private hasRunningCalls(): boolean {
    for (const rec of this.records.values()) {
      if (rec.state === "running" || rec.state === "queued") return true;
    }
    return false;
  }

  handleObservedBlocks(blocks: ObservedCallBlock[]): void {
    const tools = this.state?.tools || [];
    const policy: AutoExecutePolicy = this.state?.config?.autoExecutePolicy ?? "readonly";

    for (const block of blocks) {
      for (const call of block.calls) {
        const key = this.turnGate.buildClaimKey(call.toolName, call.callId, call.signature);
        const readOnly = isToolReadOnly(call.toolName, tools);
        const existing = this.records.get(key);

        if (existing) {
          existing.pre = block.pre;
          existing.call = call;
          existing.readOnly = readOnly;
          if (
            existing.state === "streaming" &&
            block.stalledIds.has(call.callId)
          ) {
            existing.state = "stalled";
            existing.errorHint = "Tool call stream stalled before function_call_end.";
          } else if (existing.state === "streaming" && call.status === "complete") {
            this.transitionCompletedCall(existing, policy);
          }
          this.renderRecord(existing);
          continue;
        }

        const isHist = this.turnGate.isHistorical(block.pre);
        const initialState: CardExecutionState = isHist
          ? "historical"
          : block.stalledIds.has(call.callId)
            ? "stalled"
            : call.status === "streaming"
              ? "streaming"
              : "pending_approval";

        const rec: TrackedCallRecord = {
          key,
          pre: block.pre,
          call,
          state: initialState,
          readOnly,
          errorHint:
            initialState === "stalled"
              ? "Tool call stream stalled before function_call_end."
              : undefined,
        };
        this.records.set(key, rec);

        if (initialState === "pending_approval" && call.status === "complete") {
          this.transitionCompletedCall(rec, policy);
        }
        this.renderRecord(rec);
      }
    }
  }

  handleUserResultBubbles(bubbles: HTMLElement[]): void {
    for (const bubble of bubbles) {
      this.cardUi.foldUserResultBubble(bubble);
    }
  }

  private transitionCompletedCall(rec: TrackedCallRecord, policy: AutoExecutePolicy): void {
    const tools = this.state?.tools || [];
    const canAuto =
      this.turnGate.canAutoExecute(rec.pre, rec.key) &&
      shouldAutoExecuteTool(policy, rec.call.toolName, tools);

    if (!canAuto) {
      rec.state = this.turnGate.isHistorical(rec.pre) ? "historical" : "pending_approval";
      return;
    }

    rec.state = "queued";
    const timer = setTimeout(() => {
      if (!this.turnGate.claimAutoExecution(rec.pre, rec.key)) {
        if (rec.state === "queued") {
          rec.state = "pending_approval";
          this.renderRecord(rec);
        }
        return;
      }
      this.executeRecord(rec, true);
    }, 120);

    this.turnGate.registerPendingAutoTimer(rec.key, () => clearTimeout(timer));
  }

  private executeRecord(rec: TrackedCallRecord, autoTriggered: boolean): void {
    const reqId = this.nextReqId();
    rec.state = "running";
    rec.inFlightReqId = reqId;
    rec.errorHint = undefined;
    rec.originHref = this.getCurrentHref();
    rec.originGen = this.turnGate.generation;
    rec.autoTriggered = autoTriggered;
    this.reqToKey.set(reqId, rec.key);
    this.updateKeepAlive();
    this.renderRecord(rec);

    this.sendMessage({
      type: "CALL_TOOL",
      reqId,
      callId: rec.call.callId,
      toolName: rec.call.toolName,
      args: rec.call.args,
    });
  }

  runManual(key: string): void {
    const rec = this.records.get(key);
    if (!rec || rec.state === "running") return;
    this.turnGate.claimManualExecution(rec.pre, rec.key);
    this.executeRecord(rec, false);
  }

  cancelCall(key: string): void {
    const rec = this.records.get(key);
    if (!rec) return;
    this.turnGate.cancelPendingAutoTimer(rec.key);
    if (rec.inFlightReqId) {
      this.reqToKey.delete(rec.inFlightReqId);
      rec.inFlightReqId = undefined;
      this.sendMessage({
        type: "CANCEL_CALL",
        reqId: this.nextReqId(),
        callId: rec.call.callId,
      });
      this.updateKeepAlive();
    }
    rec.state = "error";
    rec.errorHint = "Cancelled";
    this.renderRecord(rec);
  }

  private queueResultChip(rec: TrackedCallRecord): void {
    const formatted = formatFunctionResult({
      callId: rec.call.callId,
      toolName: rec.call.toolName,
      ok: rec.state === "done",
      text: rec.outputText || "",
    });
    this.chips.addChip({
      kind: "result",
      label: `工具结果 #${rec.call.callId} (${rec.call.toolName})`,
      content: formatted,
    });
  }

  insertResultChip(key: string): void {
    const rec = this.records.get(key);
    if (!rec || !rec.outputText) return;
    this.queueResultChip(rec);
  }

  injectInstructionsChip(): void {
    const tools = this.state?.tools || [];
    const serverInstructions = this.state?.instructions || "";
    const config = this.state?.config || {
      promptMode: "compact" as const,
      disabledTools: [],
    };
    const prompt = buildSystemInstructions(tools, serverInstructions, config);
    this.chips.addChip({
      kind: "instructions",
      label: `LocalMCP 指令 (${tools.length} tools)`,
      content: prompt,
    });
  }

  private cyclePolicy(): void {
    const current: AutoExecutePolicy = this.state?.config?.autoExecutePolicy ?? "readonly";
    const next: AutoExecutePolicy =
      current === "readonly" ? "all" : current === "all" ? "off" : "readonly";
    this.sendMessage({
      type: "UPDATE_PREFS",
      reqId: this.nextReqId(),
      patch: { autoExecutePolicy: next },
    });
  }

  private async attemptAutoSubmit(originHref: string, originGen: number): Promise<void> {
    if (this.autoSubmitScheduled || !this.adapter) return;
    this.autoSubmitScheduled = true;
    try {
      const idle = await this.adapter.waitForIdle({
        timeoutMs: 5000,
        pollIntervalMs: 150,
        isSameSession: () => this.turnGate.isSameSession(originHref, originGen, this.getCurrentHref()),
      });
      if (!idle) return;
      if (!this.turnGate.isSameSession(originHref, originGen, this.getCurrentHref())) return;
      if (!this.chips.hasChips()) return;

      const merged = this.chips.flushIntoAdapter(this.adapter);
      if (!merged) return;

      this.turnGate.notifyExtensionSubmission(this.getCurrentHref(), merged, document);
      this.adapter.submitInput();
    } finally {
      this.autoSubmitScheduled = false;
    }
  }

  private renderRecord(rec: TrackedCallRecord): void {
    if (!rec.pre.isConnected) return;
    this.cardUi.renderCard(rec.pre, {
      key: rec.key,
      call: rec.call,
      state: rec.state,
      readOnly: rec.readOnly,
      outputText: rec.outputText,
      durationMs: rec.durationMs,
      errorHint: rec.errorHint,
    });
  }

  dispose(): void {
    this.stopKeepAlive();
    this.cardUi.clearCards();
  }
}
