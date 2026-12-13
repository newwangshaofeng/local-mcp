import { AiStudioRouteKind } from "../spa-route.js";
import { MigrationWorkspaceSnapshot, normalizeComparableText } from "../turn-gate.js";
import {
  dispatchSubmitShortcut,
  isButtonDisabled,
  isElementVisible,
  isInsideMonaco,
  isStopButton,
  readInputValue,
  writeInputValue,
} from "./aistudio-apps.js";
import { SiteAdapter, WaitForIdleOptions } from "./types.js";

const PLAYGROUND_INPUT_SELECTORS = [
  "ms-prompt-input-wrapper textarea",
  "ms-autosize-textarea textarea",
  "textarea.textarea",
  'ms-prompt-input-wrapper [role="textbox"][contenteditable]',
];

const PLAYGROUND_RUN_SELECTORS = [
  "button.run-button",
  'button[aria-label="Run" i]',
  'button[aria-label="Send" i]',
  'button[aria-label="运行" i]',
  'button[aria-label="发送" i]',
  'button[type="submit"]',
];

export class AiStudioPlaygroundAdapter implements SiteAdapter {
  readonly id = "aistudio-playground" as const;

  matchesRoute(kind: AiStudioRouteKind): boolean {
    return kind === "playground";
  }

  getInputElement(): HTMLElement | null {
    for (const selector of PLAYGROUND_INPUT_SELECTORS) {
      const candidates = document.querySelectorAll<HTMLElement>(selector);
      for (const el of candidates) {
        if (isInsideMonaco(el)) continue;
        if (isElementVisible(el)) return el;
      }
    }
    return null;
  }

  getInputContainer(): HTMLElement | null {
    const input = this.getInputElement();
    if (!input) return null;
    return (
      input.closest<HTMLElement>("ms-prompt-input-wrapper") ||
      input.closest<HTMLElement>("ms-autosize-textarea") ||
      input.parentElement
    );
  }

  getDraftText(): string {
    return readInputValue(this.getInputElement());
  }

  setDraftText(text: string): boolean {
    const input = this.getInputElement();
    if (!input) return false;
    return writeInputValue(input, text);
  }

  appendDraftText(text: string): boolean {
    const input = this.getInputElement();
    if (!input) return false;
    const current = readInputValue(input).trim();
    const merged = current ? `${current}\n\n${text}` : text;
    return writeInputValue(input, merged);
  }

  getSendButton(): HTMLButtonElement | null {
    for (const selector of PLAYGROUND_RUN_SELECTORS) {
      const buttons = document.querySelectorAll<HTMLButtonElement>(selector);
      for (const btn of buttons) {
        if (isInsideMonaco(btn) || !isElementVisible(btn) || isStopButton(btn)) continue;
        return btn;
      }
    }
    return null;
  }

  isEnabledSendButton(el: Element | null): boolean {
    if (!el) return false;
    const btn = el.closest<HTMLButtonElement>("button");
    if (!btn || isInsideMonaco(btn) || isStopButton(btn) || isButtonDisabled(btn)) return false;
    return PLAYGROUND_RUN_SELECTORS.some((sel) => btn.matches(sel));
  }

  hasStopControl(): boolean {
    const buttons = document.querySelectorAll("button");
    for (const btn of buttons) {
      if (isInsideMonaco(btn) || !isElementVisible(btn)) continue;
      if (isStopButton(btn)) return true;
    }
    return false;
  }

  getToolbarAnchor(): { container: HTMLElement; insertAfter?: Element | null } | null {
    return null;
  }

  getCodeBlocks(): HTMLPreElement[] {
    const modelPres = Array.from(
      document.querySelectorAll<HTMLPreElement>('[data-turn-role="Model"] pre, ms-chat-turn pre')
    );
    const pool = modelPres.length > 0 ? modelPres : Array.from(document.querySelectorAll<HTMLPreElement>("pre"));
    return pool.filter((pre) => {
      if (isInsideMonaco(pre)) return false;
      if (pre.closest('[data-turn-role="User"], .localmcp-card')) return false;
      return true;
    });
  }

  getUserResultBubbles(): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>('[data-turn-role="User"] ms-text-chunk'));
  }

  getWorkspaceSnapshot(): MigrationWorkspaceSnapshot {
    const userBubbles = this.getUserResultBubbles();
    const modelTurns = document.querySelectorAll('[data-turn-role="Model"]').length;
    return {
      userBubbleTexts: userBubbles.map((el) => el.innerText || el.textContent || ""),
      modelTurnCount: modelTurns,
    };
  }

  async waitForIdle(options: WaitForIdleOptions): Promise<boolean> {
    const timeoutMs = options.timeoutMs ?? 5000;
    const pollMs = options.pollIntervalMs ?? 150;
    const initialDraft = normalizeComparableText(this.getDraftText());
    const deadline = Date.now() + timeoutMs;

    while (Date.now() <= deadline) {
      if (!options.isSameSession()) return false;
      if (normalizeComparableText(this.getDraftText()) !== initialDraft) return false;
      if (!this.hasStopControl()) return true;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    return false;
  }

  submitInput(): boolean {
    const sendBtn = this.getSendButton();
    if (sendBtn && !isButtonDisabled(sendBtn)) {
      sendBtn.click();
      return true;
    }
    if (sendBtn && isButtonDisabled(sendBtn)) {
      return false;
    }
    const input = this.getInputElement();
    if (!input) return false;
    dispatchSubmitShortcut(input);
    return true;
  }
}
