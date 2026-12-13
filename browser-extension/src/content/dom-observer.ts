import { isFunctionResultText, ParsedToolCall, parseJsonlToolCalls } from "../shared/protocol-jsonl.js";
import { SiteAdapter } from "./adapters/types.js";

export interface ObservedCallBlock {
  pre: HTMLPreElement;
  calls: ParsedToolCall[];
  stalledIds: Set<string>;
}

interface TrackedPreState {
  lastText: string;
  lastChangedAt: number;
  stalledIds: Set<string>;
}

const STALL_TIMEOUT_MS = 3000;

export class AiStudioDomObserver {
  private observer: MutationObserver | null = null;
  private scanTimer: ReturnType<typeof setTimeout> | null = null;
  private stallTimer: ReturnType<typeof setInterval> | null = null;
  private trackedPres = new WeakMap<HTMLPreElement, TrackedPreState>();
  private activePres = new Set<HTMLPreElement>();
  private adapter: SiteAdapter | null = null;

  constructor(
    private callbacks: {
      onBlocksUpdated: (blocks: ObservedCallBlock[]) => void;
      onUserResultBubbles: (bubbles: HTMLElement[]) => void;
    }
  ) {}

  setAdapter(adapter: SiteAdapter | null): void {
    this.adapter = adapter;
    this.activePres.clear();
    if (adapter) {
      this.scanNow();
    }
  }

  start(): void {
    if (this.observer) return;
    this.observer = new MutationObserver(() => this.scheduleScan());
    this.observer.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    this.stallTimer = setInterval(() => this.checkStalls(), 600);
    this.scanNow();
  }

  stop(): void {
    this.observer?.disconnect();
    this.observer = null;
    if (this.scanTimer !== null) {
      clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }
    if (this.stallTimer !== null) {
      clearInterval(this.stallTimer);
      this.stallTimer = null;
    }
    this.activePres.clear();
  }

  private scheduleScan(): void {
    if (this.scanTimer !== null) return;
    this.scanTimer = setTimeout(() => {
      this.scanTimer = null;
      this.scanNow();
    }, 80);
  }

  scanNow(): void {
    if (!this.adapter) return;
    const now = Date.now();
    const pres = this.adapter.getCodeBlocks();
    const observed: ObservedCallBlock[] = [];

    for (const pre of pres) {
      const text = pre.innerText || pre.textContent || "";
      const parsed = parseJsonlToolCalls(text);
      if (!parsed.hasProtocolLines || parsed.calls.length === 0) continue;

      let state = this.trackedPres.get(pre);
      if (!state) {
        state = { lastText: text, lastChangedAt: now, stalledIds: new Set() };
        this.trackedPres.set(pre, state);
      } else if (state.lastText !== text) {
        state.lastText = text;
        state.lastChangedAt = now;
        state.stalledIds.clear();
      }
      this.activePres.add(pre);
      observed.push({
        pre,
        calls: parsed.calls,
        stalledIds: new Set(state.stalledIds),
      });
    }

    if (observed.length > 0) {
      this.callbacks.onBlocksUpdated(observed);
    }

    const resultBubbles = this.adapter
      .getUserResultBubbles()
      .filter((el) => isFunctionResultText(el.innerText || el.textContent || ""));
    if (resultBubbles.length > 0) {
      this.callbacks.onUserResultBubbles(resultBubbles);
    }
  }

  private checkStalls(): void {
    if (!this.adapter) return;
    const now = Date.now();
    const isGenerating = this.adapter.hasStopControl();
    if (isGenerating) return;

    const updated: ObservedCallBlock[] = [];
    for (const pre of Array.from(this.activePres)) {
      if (!pre.isConnected) {
        this.activePres.delete(pre);
        continue;
      }
      const state = this.trackedPres.get(pre);
      if (!state) continue;
      if (now - state.lastChangedAt < STALL_TIMEOUT_MS) continue;

      const parsed = parseJsonlToolCalls(state.lastText);
      let changed = false;
      for (const call of parsed.calls) {
        if (call.status === "streaming" && !state.stalledIds.has(call.callId)) {
          state.stalledIds.add(call.callId);
          changed = true;
        }
      }
      if (changed) {
        updated.push({
          pre,
          calls: parsed.calls,
          stalledIds: new Set(state.stalledIds),
        });
      }
    }

    if (updated.length > 0) {
      this.callbacks.onBlocksUpdated(updated);
    }
  }
}
