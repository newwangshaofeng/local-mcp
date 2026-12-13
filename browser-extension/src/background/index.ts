import {
  BgToClientMessage,
  BridgeStateSnapshot,
  ClientToBgMessage,
  DEFAULT_BRIDGE_CONFIG,
  PORT_NAME,
} from "../shared/types.js";
import { loadBridgeConfig, STORAGE_KEY_CONFIG } from "../shared/storage.js";
import { McpBridge } from "./mcp-bridge.js";

const ports = new Set<chrome.runtime.Port>();
const portCalls = new Map<chrome.runtime.Port, Set<string>>();

let bridgeInstance: McpBridge | null = null;
let bridgeReady: Promise<McpBridge> | null = null;

function broadcastState(snapshot: BridgeStateSnapshot): void {
  const msg: BgToClientMessage = {
    type: "STATE_SNAPSHOT",
    ...snapshot,
  };
  for (const port of ports) {
    try {
      port.postMessage(msg);
    } catch {
      ports.delete(port);
    }
  }
}

async function getBridge(): Promise<McpBridge> {
  if (bridgeInstance) return bridgeInstance;
  if (!bridgeReady) {
    bridgeReady = (async () => {
      const cfg = await loadBridgeConfig().catch(() => ({ ...DEFAULT_BRIDGE_CONFIG }));
      const instance = new McpBridge(cfg, broadcastState);
      bridgeInstance = instance;
      await instance.connect();
      return instance;
    })();
  }
  return bridgeReady;
}

function safePost(port: chrome.runtime.Port, msg: BgToClientMessage): void {
  try {
    port.postMessage(msg);
  } catch {
    ports.delete(port);
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PORT_NAME) return;
  ports.add(port);
  portCalls.set(port, new Set());

  void getBridge().then((bridge) => {
    safePost(port, { type: "STATE_SNAPSHOT", ...bridge.getSnapshot() });
  });

  port.onDisconnect.addListener(() => {
    ports.delete(port);
    const active = portCalls.get(port);
    portCalls.delete(port);
    if (active && bridgeInstance) {
      for (const callId of active) {
        bridgeInstance.cancelCall(callId);
      }
    }
  });

  port.onMessage.addListener((raw: unknown) => {
    const msg = raw as ClientToBgMessage;
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

    if (msg.type === "PING") {
      safePost(port, { type: "PONG", reqId: msg.reqId });
      return;
    }

    void (async () => {
      const bridge = await getBridge();
      switch (msg.type) {
        case "GET_STATE": {
          safePost(port, { type: "STATE_SNAPSHOT", reqId: msg.reqId, ...bridge.getSnapshot() });
          break;
        }
        case "RECONNECT": {
          const snap = await bridge.connect();
          safePost(port, { type: "STATE_SNAPSHOT", reqId: msg.reqId, ...snap });
          break;
        }
        case "REFRESH_TOOLS": {
          const snap = await bridge.refreshTools();
          safePost(port, { type: "STATE_SNAPSHOT", reqId: msg.reqId, ...snap });
          break;
        }
        case "UPDATE_PREFS": {
          const snap = await bridge.updatePrefs(msg.patch || {});
          safePost(port, { type: "STATE_SNAPSHOT", reqId: msg.reqId, ...snap });
          break;
        }
        case "CANCEL_CALL": {
          bridge.cancelCall(msg.callId);
          portCalls.get(port)?.delete(msg.callId);
          break;
        }
        case "CALL_TOOL": {
          const owned = portCalls.get(port);
          owned?.add(msg.callId);
          try {
            const outcome = await bridge.callTool(msg.callId, msg.toolName, msg.args || {});
            safePost(port, {
              type: "TOOL_RESULT",
              reqId: msg.reqId,
              callId: msg.callId,
              ok: outcome.ok,
              isError: outcome.isError,
              text: outcome.text,
              durationMs: outcome.durationMs,
              errorCode: outcome.errorCode,
            });
          } finally {
            owned?.delete(msg.callId);
          }
          break;
        }
      }
    })();
  });
});

// Direct runtime messages for Popup & Options pages
chrome.runtime.onMessage.addListener((raw: unknown, _sender, sendResponse) => {
  const msg = raw as { type?: string; patch?: Record<string, unknown>; forceReconnect?: boolean };
  if (!msg || typeof msg !== "object") return false;
  if (
    msg.type !== "POPUP_GET_STATE" &&
    msg.type !== "POPUP_RECONNECT" &&
    msg.type !== "POPUP_REFRESH_TOOLS" &&
    msg.type !== "POPUP_UPDATE_PREFS"
  ) {
    return false;
  }

  void (async () => {
    const bridge = await getBridge();
    if (msg.type === "POPUP_GET_STATE") {
      sendResponse(bridge.getSnapshot());
    } else if (msg.type === "POPUP_RECONNECT") {
      sendResponse(await bridge.connect());
    } else if (msg.type === "POPUP_REFRESH_TOOLS") {
      sendResponse(await bridge.refreshTools());
    } else if (msg.type === "POPUP_UPDATE_PREFS") {
      sendResponse(
        await bridge.updatePrefs((msg.patch || {}) as Partial<BridgeStateSnapshot["config"]>, {
          forceReconnect: Boolean(msg.forceReconnect),
        })
      );
    }
  })();

  return true;
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || !changes[STORAGE_KEY_CONFIG]) return;
  if (!bridgeInstance) return;
  void bridgeInstance.reloadConfigFromStorage();
});
