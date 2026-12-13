import { classifyAiStudioRoute, normalizePath } from "./spa-route.js";

export interface MigrationWorkspaceSnapshot {
  userBubbleTexts: string[];
  modelTurnCount: number;
}

export interface KeyboardGateInput {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isComposing: boolean;
  keyCode: number;
  inInput: boolean;
  inMonaco: boolean;
  currentPath: string;
  draftText: string;
}

export function normalizeComparableText(text: string): string {
  return String(text || "")
    .replace(/\r\n?/g, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<hr\s*\/?>/gi, "\n---\n")
    .replace(/\n{2,}/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/^\s*[-*_]{3,}\s*$/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

export class TurnGate {
  private armed = false;
  private sessionGeneration = 1;
  private historicalNodes = new WeakSet<Element>();
  private claimedInTurn = new Set<string>();
  private pendingSubmittedText = "";
  private landingOriginPath: string | null = null;
  private migratedTurnOrigin: string | null = null;
  private lastNavClickAt = 0;
  private pendingTimers = new Map<string, () => void>();
  private nowFn: () => number;

  constructor(nowFn: () => number = () => Date.now()) {
    this.nowFn = nowFn;
  }

  get isArmed(): boolean {
    return this.armed;
  }

  get generation(): number {
    return this.sessionGeneration;
  }

  get migratedFromPath(): string | null {
    return this.migratedTurnOrigin;
  }

  freezeExistingDom(root: ParentNode | null): void {
    if (!root) return;
    const nodes = root.querySelectorAll("pre, code, .localmcp-card");
    for (const el of nodes) {
      this.historicalNodes.add(el);
    }
  }

  markHistorical(el: Element | null): void {
    if (el) this.historicalNodes.add(el);
  }

  isHistorical(el: Element | null): boolean {
    if (!el) return true;
    if (this.historicalNodes.has(el)) return true;
    const parentPre = el.closest?.("pre");
    if (parentPre && this.historicalNodes.has(parentPre)) return true;
    return false;
  }

  resetSession(root: ParentNode | null = null): void {
    this.armed = false;
    this.sessionGeneration += 1;
    this.claimedInTurn.clear();
    this.pendingSubmittedText = "";
    this.landingOriginPath = null;
    this.migratedTurnOrigin = null;
    this.cancelAllPendingTimers();
    if (root) {
      this.freezeExistingDom(root);
    }
  }

  notifyUserNavigationClick(): void {
    this.lastNavClickAt = this.nowFn();
  }

  private armInternal(currentPath: string, submittedText: string, root: ParentNode | null = null): void {
    if (root) {
      this.freezeExistingDom(root);
    }
    const normalized = normalizePath(currentPath);
    const kind = classifyAiStudioRoute(normalized);
    this.armed = true;
    this.claimedInTurn.clear();
    this.cancelAllPendingTimers();
    this.pendingSubmittedText = normalizeComparableText(submittedText);
    this.landingOriginPath = kind === "apps-landing" ? normalized : null;
    this.migratedTurnOrigin = null;
  }

  armFromKeyboard(input: KeyboardGateInput, root: ParentNode | null = null): boolean {
    if (input.key !== "Enter") return false;
    // Exactly one primary modifier (Ctrl XOR Meta), no Shift/Alt, no IME composing
    if (input.ctrlKey === input.metaKey) return false;
    if (input.shiftKey || input.altKey) return false;
    if (input.isComposing || input.keyCode === 229) return false;
    if (!input.inInput || input.inMonaco) return false;
    this.armInternal(input.currentPath, input.draftText, root);
    return true;
  }

  armFromSendClick(
    currentPath: string,
    draftText: string,
    isEnabledNonStopSendButton: boolean,
    root: ParentNode | null = null
  ): boolean {
    if (!isEnabledNonStopSendButton) return false;
    this.armInternal(currentPath, draftText, root);
    return true;
  }

  notifyExtensionSubmission(currentPath: string, submittedText: string, root: ParentNode | null = null): void {
    this.armInternal(currentPath, submittedText, root);
  }

  handleRouteChange(
    prevPathOrHref: string,
    nextPathOrHref: string,
    workspace?: MigrationWorkspaceSnapshot,
    root: ParentNode | null = null
  ): boolean {
    const prevPath = normalizePath(prevPathOrHref);
    const nextPath = normalizePath(nextPathOrHref);
    if (prevPath === nextPath) return this.armed;

    const prevKind = classifyAiStudioRoute(prevPath);
    const nextKind = classifyAiStudioRoute(nextPath);
    const recentNavClick = this.lastNavClickAt > 0 && this.nowFn() - this.lastNavClickAt < 1500;

    if (
      this.armed &&
      !recentNavClick &&
      prevKind === "apps-landing" &&
      nextKind === "apps-concrete" &&
      this.landingOriginPath === prevPath
    ) {
      const hasMultiTurnHistory = Boolean(
        workspace && (workspace.userBubbleTexts.length > 1 || workspace.modelTurnCount > 1)
      );
      let textMatches = true;
      if (workspace && workspace.userBubbleTexts.length === 1 && this.pendingSubmittedText) {
        const bubbleNorm = normalizeComparableText(workspace.userBubbleTexts[0]);
        if (
          bubbleNorm &&
          !bubbleNorm.includes(this.pendingSubmittedText) &&
          !this.pendingSubmittedText.includes(bubbleNorm)
        ) {
          textMatches = false;
        }
      }

      if (!hasMultiTurnHistory && textMatches) {
        this.migratedTurnOrigin = prevPath;
        this.landingOriginPath = null;
        return true;
      }
    }

    this.resetSession(root);
    return false;
  }

  buildClaimKey(toolName: string, callId: string, signature: string): string {
    return `${toolName}:${callId}:${signature}`;
  }

  canAutoExecute(el: Element | null, claimKey: string): boolean {
    if (!this.armed) return false;
    if (this.isHistorical(el)) return false;
    if (this.claimedInTurn.has(claimKey)) return false;
    return true;
  }

  claimAutoExecution(el: Element | null, claimKey: string): boolean {
    if (!this.canAutoExecute(el, claimKey)) return false;
    this.claimedInTurn.add(claimKey);
    this.pendingTimers.delete(claimKey);
    return true;
  }

  registerPendingAutoTimer(claimKey: string, cancelFn: () => void): void {
    this.pendingTimers.get(claimKey)?.();
    this.pendingTimers.set(claimKey, cancelFn);
  }

  cancelPendingAutoTimer(claimKey: string): void {
    const cancel = this.pendingTimers.get(claimKey);
    if (cancel) {
      this.pendingTimers.delete(claimKey);
      cancel();
    }
  }

  private cancelAllPendingTimers(): void {
    for (const cancel of this.pendingTimers.values()) {
      try {
        cancel();
      } catch {}
    }
    this.pendingTimers.clear();
  }

  claimManualExecution(el: Element | null, claimKey: string): void {
    this.cancelPendingAutoTimer(claimKey);
    this.claimedInTurn.add(claimKey);
    if (el) {
      // Prevent any re-mount or queued timer from re-running this call automatically
      this.historicalNodes.add(el);
    }
  }

  isClaimed(claimKey: string): boolean {
    return this.claimedInTurn.has(claimKey);
  }

  isSameSession(originHrefOrPath: string, originGeneration: number, currentHrefOrPath: string): boolean {
    if (originGeneration !== this.sessionGeneration) return false;
    const originPath = normalizePath(originHrefOrPath);
    const currentPath = normalizePath(currentHrefOrPath);
    if (originPath === currentPath) return true;
    if (this.migratedTurnOrigin && originPath === this.migratedTurnOrigin) {
      return classifyAiStudioRoute(currentPath) === "apps-concrete";
    }
    return false;
  }
}
