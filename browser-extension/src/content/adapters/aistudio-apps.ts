import { AiStudioRouteKind } from "../spa-route.js";
import { MigrationWorkspaceSnapshot, normalizeComparableText } from "../turn-gate.js";
import { SiteAdapter, WaitForIdleOptions } from "./types.js";

const STOP_RE = /^(?:stop|cancel|停止|中止)/i;

const INPUT_SELECTORS = [
  "ms-code-assistant-chat .input-container textarea",
  "ms-code-assistant-chat textarea",
  'ms-code-assistant-chat [role="textbox"][contenteditable]',
  'ms-applet-generator-form ms-autocomplete-textarea [role="textbox"][contenteditable]',
  "ms-applet-generator-form .prompt-textarea[contenteditable]",
  "ms-applet-generator-form textarea",
];

const SEND_BUTTON_SELECTORS = [
  "button.send-button",
  'button[aria-label="Send" i]',
  'button[aria-label="Build" i]',
  'button[aria-label="发送" i]',
  'button[aria-label="提交" i]',
  'button[type="submit"]',
];

const SCOPE_SELECTOR = "ms-code-assistant-chat, ms-applet-generator-form";

export function isInsideMonaco(el: Element | null): boolean {
  return Boolean(el?.closest?.(".monaco-editor"));
}

export function isElementVisible(el: Element | null): boolean {
  if (!el || !el.isConnected) return false;
  const htmlEl = el as HTMLElement;
  if (htmlEl.hidden) return false;
  if (htmlEl.getAttribute("aria-hidden") === "true") return false;
  const style = window.getComputedStyle(htmlEl);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
    return false;
  }
  return true;
}

export function isStopButton(btn: Element): boolean {
  if (btn.classList.contains("stop-button") || btn.classList.contains("stop-generating")) {
    return true;
  }
  const aria = String(btn.getAttribute("aria-label") || "").trim();
  const title = String(btn.getAttribute("title") || "").trim();
  const text = String(btn.textContent || "").trim();
  return STOP_RE.test(aria) || STOP_RE.test(title) || STOP_RE.test(text);
}

export function isButtonDisabled(btn: HTMLButtonElement): boolean {
  return (
    btn.disabled ||
    btn.getAttribute("aria-disabled") === "true" ||
    btn.classList.contains("mat-mdc-button-disabled")
  );
}

export function readInputValue(el: HTMLElement | null): string {
  if (!el) return "";
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    return el.value || "";
  }
  return el.innerText || el.textContent || "";
}

export function writeInputValue(el: HTMLElement, nextValue: string): boolean {
  if (isInsideMonaco(el)) return false;

  if (el instanceof HTMLTextAreaElement) {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
    if (descriptor?.set) {
      descriptor.set.call(el, nextValue);
    } else {
      el.value = nextValue;
    }
    el.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: nextValue,
      })
    );
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.focus();
    return true;
  }

  if (el.isContentEditable || el.getAttribute("contenteditable") !== null) {
    el.focus();
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.execCommand("insertText", false, nextValue);
    } catch {
      // Fallback below
    }
    const after = readInputValue(el);
    if (!after.includes(nextValue)) {
      el.textContent = nextValue;
      el.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: nextValue,
        })
      );
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return true;
  }

  return false;
}

export function dispatchSubmitShortcut(el: HTMLElement): void {
  const isMac = /mac/i.test(navigator.platform || navigator.userAgent || "");
  el.focus();
  el.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      ctrlKey: !isMac,
      metaKey: isMac,
      bubbles: true,
      cancelable: true,
    })
  );
}

export class AiStudioAppsAdapter implements SiteAdapter {
  readonly id = "aistudio-apps" as const;

  matchesRoute(kind: AiStudioRouteKind): boolean {
    return kind === "apps-landing" || kind === "apps-concrete";
  }

  getInputElement(): HTMLElement | null {
    for (const selector of INPUT_SELECTORS) {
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
      input.closest<HTMLElement>(".input-container") ||
      input.closest<HTMLElement>("ms-autocomplete-textarea") ||
      input.closest<HTMLElement>("ms-applet-generator-form") ||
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

  private getScopes(): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>(SCOPE_SELECTOR));
  }

  getSendButton(): HTMLButtonElement | null {
    const scopes = this.getScopes();
    for (const scope of scopes) {
      for (const selector of SEND_BUTTON_SELECTORS) {
        const buttons = scope.querySelectorAll<HTMLButtonElement>(selector);
        for (const btn of buttons) {
          if (isInsideMonaco(btn)) continue;
          if (!isElementVisible(btn)) continue;
          if (isStopButton(btn)) continue;
          return btn;
        }
      }
    }
    return null;
  }

  isEnabledSendButton(el: Element | null): boolean {
    if (!el) return false;
    const btn = el.closest<HTMLButtonElement>("button");
    if (!btn || isInsideMonaco(btn)) return false;
    if (!btn.closest(SCOPE_SELECTOR)) return false;
    if (isStopButton(btn) || isButtonDisabled(btn)) return false;
    return SEND_BUTTON_SELECTORS.some((sel) => btn.matches(sel));
  }

  hasStopControl(): boolean {
    const scopes = this.getScopes();
    for (const scope of scopes) {
      const buttons = scope.querySelectorAll("button");
      for (const btn of buttons) {
        if (isInsideMonaco(btn)) continue;
        if (!isElementVisible(btn)) continue;
        if (isStopButton(btn)) return true;
      }
    }
    return false;
  }

  getToolbarAnchor(): { container: HTMLElement; insertAfter?: Element | null } | null {
    const actions = document.querySelector<HTMLElement>("ms-applet-generator-form .actions-container");
    if (actions && isElementVisible(actions)) {
      const mediaMenu = actions.querySelector(":scope > ms-add-media-menu");
      return { container: actions, insertAfter: mediaMenu };
    }
    return null;
  }

  getCodeBlocks(): HTMLPreElement[] {
    const chatPres = Array.from(document.querySelectorAll<HTMLPreElement>("ms-code-assistant-chat pre"));
    const pool = chatPres.length > 0 ? chatPres : Array.from(document.querySelectorAll<HTMLPreElement>("pre"));
    return pool.filter((pre) => {
      if (isInsideMonaco(pre)) return false;
      if (pre.closest(".bubble.user, [data-turn-role='User'], .localmcp-card")) return false;
      return true;
    });
  }

  getUserResultBubbles(): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>("ms-code-assistant-chat .bubble.user"));
  }

  getWorkspaceSnapshot(): MigrationWorkspaceSnapshot {
    const userBubbles = this.getUserResultBubbles();
    const modelTurns = document.querySelectorAll(
      "ms-code-assistant-chat .bubble.model, ms-code-assistant-chat .bubble.assistant, ms-code-assistant-chat .model-turn"
    ).length;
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
      const currentDraft = normalizeComparableText(this.getDraftText());
      if (currentDraft !== initialDraft) return false;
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
