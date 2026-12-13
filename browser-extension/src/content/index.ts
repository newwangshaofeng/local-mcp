import { BgToClientMessage, ClientToBgMessage, PORT_NAME } from "../shared/types.js";
import { AiStudioAppsAdapter, isInsideMonaco } from "./adapters/aistudio-apps.js";
import { AiStudioPlaygroundAdapter } from "./adapters/aistudio-playground.js";
import { SiteAdapter } from "./adapters/types.js";
import { AutomationController, BridgeTransport } from "./automation.js";
import { AiStudioDomObserver } from "./dom-observer.js";
import { InputChipsManager } from "./input-chips.js";
import { classifyAiStudioRoute, SpaRouteWatcher } from "./spa-route.js";
import { TurnGate } from "./turn-gate.js";

class ChromePortTransport implements BridgeTransport {
  private port: chrome.runtime.Port | null = null;
  private listeners = new Set<(msg: BgToClientMessage) => void>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.connect();
  }

  private connect(): void {
    if (this.port) return;
    try {
      const port = chrome.runtime.connect({ name: PORT_NAME });
      this.port = port;
      port.onMessage.addListener((msg: unknown) => {
        for (const fn of this.listeners) {
          try {
            fn(msg as BgToClientMessage);
          } catch {}
        }
      });
      port.onDisconnect.addListener(() => {
        this.port = null;
        if (this.reconnectTimer === null) {
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
          }, 1500);
        }
      });
    } catch {
      // Extension context may be invalidated on reload
    }
  }

  send(message: ClientToBgMessage): void {
    if (!this.port) this.connect();
    try {
      this.port?.postMessage(message);
    } catch {
      this.port = null;
    }
  }

  onMessage(handler: (message: BgToClientMessage) => void): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }
}

export function bootstrapAiStudioBridge(customTransport?: BridgeTransport): {
  turnGate: TurnGate;
  chips: InputChipsManager;
  automation: AutomationController;
  observer: AiStudioDomObserver;
  routeWatcher: SpaRouteWatcher;
  syncRoute: () => void;
  dispose: () => void;
} {
  const adapters: SiteAdapter[] = [
    new AiStudioAppsAdapter(),
    new AiStudioPlaygroundAdapter(),
  ];

  const turnGate = new TurnGate();
  const chips = new InputChipsManager();
  const transport = customTransport || new ChromePortTransport();
  const automation = new AutomationController(transport, turnGate, chips);
  const observer = new AiStudioDomObserver({
    onBlocksUpdated: (blocks) => automation.handleObservedBlocks(blocks),
    onUserResultBubbles: (bubbles) => automation.handleUserResultBubbles(bubbles),
  });
  const routeWatcher = new SpaRouteWatcher(window);

  let activeAdapter: SiteAdapter | null = null;

  const resolveAdapter = (): SiteAdapter | null => {
    const kind = classifyAiStudioRoute(window.location.href);
    return adapters.find((a) => a.matchesRoute(kind)) || null;
  };

  const syncRoute = (): void => {
    activeAdapter = resolveAdapter();
    automation.setAdapter(activeAdapter);
    observer.setAdapter(activeAdapter);
  };

  // Fail-closed: freeze any historical DOM on initial mount
  turnGate.freezeExistingDom(document);
  syncRoute();

  const onKeyDownCapture = (e: KeyboardEvent): void => {
    if (!activeAdapter) return;
    const target = e.target as Element | null;
    const input = activeAdapter.getInputElement();
    const inInput = Boolean(input && target && (target === input || input.contains(target)));
    const inMonaco = isInsideMonaco(target);

    if (
      e.key === "Enter" &&
      e.ctrlKey !== e.metaKey &&
      !e.shiftKey &&
      !e.altKey &&
      !e.isComposing &&
      e.keyCode !== 229 &&
      inInput &&
      !inMonaco
    ) {
      if (chips.hasChips()) {
        chips.flushIntoAdapter(activeAdapter);
      }
      turnGate.armFromKeyboard(
        {
          key: e.key,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          shiftKey: e.shiftKey,
          altKey: e.altKey,
          isComposing: e.isComposing,
          keyCode: e.keyCode,
          inInput,
          inMonaco,
          currentPath: window.location.href,
          draftText: activeAdapter.getDraftText(),
        },
        document
      );
    }
  };

  const onClickCapture = (e: MouseEvent): void => {
    const target = e.target as Element | null;
    if (!target) return;

    // Detect explicit user navigation clicks (links / sidebar items) so migration does not carry over armed state
    const navAnchor = target.closest("a[href], [routerlink]");
    if (navAnchor && !target.closest("[data-localmcp-ui]")) {
      turnGate.notifyUserNavigationClick();
    }

    if (!activeAdapter) return;
    if (activeAdapter.isEnabledSendButton(target)) {
      if (chips.hasChips()) {
        chips.flushIntoAdapter(activeAdapter);
      }
      turnGate.armFromSendClick(window.location.href, activeAdapter.getDraftText(), true, document);
    }
  };

  window.addEventListener("keydown", onKeyDownCapture, true);
  window.addEventListener("click", onClickCapture, true);

  routeWatcher.onChange((ev) => {
    const nextAdapter = adapters.find((a) => a.matchesRoute(ev.nextKind)) || null;
    const snapshot = nextAdapter?.getWorkspaceSnapshot();
    const keptArmed = turnGate.handleRouteChange(ev.prevHref, ev.nextHref, snapshot, document);
    if (!keptArmed) {
      chips.clear();
    }
    syncRoute();
  });

  routeWatcher.start();
  observer.start();

  return {
    turnGate,
    chips,
    automation,
    observer,
    routeWatcher,
    syncRoute,
    dispose: () => {
      window.removeEventListener("keydown", onKeyDownCapture, true);
      window.removeEventListener("click", onClickCapture, true);
      routeWatcher.stop();
      observer.stop();
      automation.dispose();
    },
  };
}

// Auto-bootstrap when injected into AI Studio in a real extension runtime
if (
  typeof chrome !== "undefined" &&
  typeof chrome.runtime?.connect === "function" &&
  typeof window !== "undefined" &&
  !(window as unknown as Record<string, unknown>).__LOCALMCP_BRIDGE_DISABLE_AUTO__
) {
  bootstrapAiStudioBridge();
}
