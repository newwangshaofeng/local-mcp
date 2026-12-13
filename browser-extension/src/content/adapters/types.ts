import { AiStudioRouteKind } from "../spa-route.js";
import { MigrationWorkspaceSnapshot } from "../turn-gate.js";

export interface WaitForIdleOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  isSameSession: () => boolean;
}

export interface SiteAdapter {
  readonly id: "aistudio-apps" | "aistudio-playground";
  matchesRoute(kind: AiStudioRouteKind): boolean;
  getInputElement(): HTMLElement | null;
  getInputContainer(): HTMLElement | null;
  getDraftText(): string;
  setDraftText(text: string): boolean;
  appendDraftText(text: string): boolean;
  getSendButton(): HTMLButtonElement | null;
  isEnabledSendButton(el: Element | null): boolean;
  hasStopControl(): boolean;
  getToolbarAnchor(): { container: HTMLElement; insertAfter?: Element | null } | null;
  getCodeBlocks(): HTMLPreElement[];
  getUserResultBubbles(): HTMLElement[];
  getWorkspaceSnapshot(): MigrationWorkspaceSnapshot;
  waitForIdle(options: WaitForIdleOptions): Promise<boolean>;
  submitInput(): boolean;
}
