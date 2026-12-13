import { describe, expect, it } from "vitest";
import { TurnGate } from "../src/content/turn-gate.js";

function fakeElement(): Element {
  return { closest: () => null } as unknown as Element;
}

describe("TurnGate fail-closed state machine", () => {
  it("starts disarmed and blocks historical nodes even after arming", () => {
    const gate = new TurnGate();
    const oldEl = fakeElement();
    const newEl = fakeElement();
    const key = gate.buildClaimKey("read_file", "1", "sig1");

    gate.markHistorical(oldEl);
    expect(gate.isArmed).toBe(false);
    expect(gate.canAutoExecute(newEl, key)).toBe(false);

    gate.notifyExtensionSubmission("/apps/abc", "Inspect files");
    expect(gate.isArmed).toBe(true);
    expect(gate.canAutoExecute(oldEl, key)).toBe(false);
    expect(gate.canAutoExecute(newEl, key)).toBe(true);
  });

  it("rejects IME composing keydown and monaco editor shortcuts", () => {
    const gate = new TurnGate();

    const imeArmed = gate.armFromKeyboard({
      key: "Enter",
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      isComposing: true,
      keyCode: 229,
      inInput: true,
      inMonaco: false,
      currentPath: "/app/apps",
      draftText: "hello",
    });
    expect(imeArmed).toBe(false);
    expect(gate.isArmed).toBe(false);

    const monacoArmed = gate.armFromKeyboard({
      key: "Enter",
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      isComposing: false,
      keyCode: 13,
      inInput: true,
      inMonaco: true,
      currentPath: "/apps/123",
      draftText: "code",
    });
    expect(monacoArmed).toBe(false);
    expect(gate.isArmed).toBe(false);
  });

  it("preserves armed state across valid /app/apps -> /apps/<id> first-turn migration", () => {
    let now = 1000;
    const gate = new TurnGate(() => now);
    const armed = gate.armFromKeyboard({
      key: "Enter",
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false,
      isComposing: false,
      keyCode: 13,
      inInput: true,
      inMonaco: false,
      currentPath: "/app/apps",
      draftText: "Build a dashboard\n---\nwith charts",
    });
    expect(armed).toBe(true);
    const genBefore = gate.generation;

    now += 200;
    const kept = gate.handleRouteChange("/app/apps", "/apps/app-42", {
      userBubbleTexts: ["Build a dashboard<hr>with charts"],
      modelTurnCount: 0,
    });
    expect(kept).toBe(true);
    expect(gate.isArmed).toBe(true);
    expect(gate.generation).toBe(genBefore);
    expect(gate.isSameSession("/app/apps", genBefore, "/apps/app-42")).toBe(true);
  });

  it("invalidates immediately when user clicks a history app link or target has multi-turn history", () => {
    let now = 5000;
    const gate = new TurnGate(() => now);
    gate.armFromSendClick("/app/apps", "New prompt", true);
    const genBefore = gate.generation;

    // User clicks sidebar app link
    gate.notifyUserNavigationClick();
    now += 100;
    const keptAfterClick = gate.handleRouteChange("/app/apps", "/apps/old-app", {
      userBubbleTexts: ["New prompt"],
      modelTurnCount: 0,
    });
    expect(keptAfterClick).toBe(false);
    expect(gate.isArmed).toBe(false);
    expect(gate.generation).toBe(genBefore + 1);

    // Multi-turn history rejects migration even without nav click
    gate.armFromSendClick("/app/apps", "New prompt", true);
    now += 3000;
    const keptMultiTurn = gate.handleRouteChange("/app/apps", "/apps/history-app", {
      userBubbleTexts: ["Turn 1", "Turn 2"],
      modelTurnCount: 2,
    });
    expect(keptMultiTurn).toBe(false);
    expect(gate.isArmed).toBe(false);
  });

  it("deduplicates claims and lets manual Run preempt pending auto execution", () => {
    const gate = new TurnGate();
    const el = fakeElement();
    const key = gate.buildClaimKey("read_file", "1", "sigA");
    gate.notifyExtensionSubmission("/apps/1", "Read files");

    let cancelled = false;
    gate.registerPendingAutoTimer(key, () => {
      cancelled = true;
    });

    gate.claimManualExecution(el, key);
    expect(cancelled).toBe(true);
    expect(gate.canAutoExecute(el, key)).toBe(false);
    expect(gate.claimAutoExecution(el, key)).toBe(false);
  });
});
