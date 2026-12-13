import { AutoExecutePolicy, BridgeStateSnapshot } from "../shared/types.js";
import {
  parseEndpointAndSecret,
  parsePairingJson,
  requiresOptionalHostPermission,
} from "../shared/storage.js";

const statusDot = document.getElementById("status-dot") as HTMLSpanElement;
const serverNameEl = document.getElementById("server-name") as HTMLElement;
const toolCountEl = document.getElementById("tool-count") as HTMLElement;
const errorBox = document.getElementById("error-box") as HTMLDivElement;
const endpointInput = document.getElementById("endpoint") as HTMLInputElement;
const secretInput = document.getElementById("secret-key") as HTMLInputElement;
const policySelect = document.getElementById("auto-policy") as HTMLSelectElement;
const saveStatus = document.getElementById("save-status") as HTMLDivElement;

function renderSnapshot(snap: BridgeStateSnapshot): void {
  statusDot.className = snap.connected ? "dot ok" : "dot";
  const label = snap.serverInfo?.name
    ? `${snap.serverInfo.name}${snap.serverInfo.version ? ` v${snap.serverInfo.version}` : ""}`
    : snap.connected
      ? "LocalMCP Connected"
      : "LocalMCP Disconnected";
  serverNameEl.textContent = label;
  toolCountEl.textContent = `${snap.tools.length} tools`;

  endpointInput.value = snap.config.endpoint;
  secretInput.value = snap.config.secretKey;
  policySelect.value = snap.config.autoExecutePolicy;

  if (snap.lastError) {
    errorBox.textContent = `[${snap.lastError.code}] ${snap.lastError.message}`;
    errorBox.classList.remove("hidden");
  } else {
    errorBox.textContent = "";
    errorBox.classList.add("hidden");
  }
}

async function sendBg<T>(message: Record<string, unknown>): Promise<T> {
  return chrome.runtime.sendMessage(message) as Promise<T>;
}

function requestHostPermissionIfNeeded(endpoint: string): Promise<boolean> {
  if (!requiresOptionalHostPermission(endpoint)) {
    return Promise.resolve(true);
  }
  try {
    const originPattern = `${new URL(endpoint).origin}/*`;
    // Must be called directly inside the click handler without prior awaits to preserve user gesture
    return chrome.permissions.request({ origins: [originPattern] });
  } catch {
    return Promise.resolve(false);
  }
}

function syncEndpointInput(notifyIfExtracted = false): { endpoint: string; secretKey: string } {
  const parsed = parseEndpointAndSecret(endpointInput.value, secretInput.value);
  if (parsed.extractedSecretFromUrl) {
    endpointInput.value = parsed.endpoint;
    secretInput.value = parsed.secretKey;
    if (notifyIfExtracted) {
      saveStatus.textContent = "Detected secret-key from URL.";
    }
  }
  return { endpoint: parsed.endpoint, secretKey: parsed.secretKey };
}

endpointInput.addEventListener("change", () => {
  syncEndpointInput(true);
});

endpointInput.addEventListener("paste", () => {
  setTimeout(() => syncEndpointInput(true), 0);
});

document.getElementById("open-options")?.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

document.getElementById("btn-reconnect")?.addEventListener("click", async () => {
  saveStatus.textContent = "Reconnecting...";
  const snap = await sendBg<BridgeStateSnapshot>({ type: "POPUP_RECONNECT" });
  renderSnapshot(snap);
  saveStatus.textContent = snap.connected ? "Connected" : "Connection failed";
});

document.getElementById("btn-refresh")?.addEventListener("click", async () => {
  saveStatus.textContent = "Refreshing tools...";
  const snap = await sendBg<BridgeStateSnapshot>({ type: "POPUP_REFRESH_TOOLS" });
  renderSnapshot(snap);
  saveStatus.textContent = `Loaded ${snap.tools.length} tools`;
});

document.getElementById("btn-save")?.addEventListener("click", async () => {
  const { endpoint, secretKey } = syncEndpointInput(false);
  const autoExecutePolicy = policySelect.value as AutoExecutePolicy;

  if (!/^https?:\/\//i.test(endpoint)) {
    saveStatus.textContent = "Endpoint must start with http:// or https://";
    return;
  }

  const permitted = await requestHostPermissionIfNeeded(endpoint);
  if (!permitted) {
    saveStatus.textContent = "Host permission denied for remote HTTP endpoint.";
    return;
  }

  saveStatus.textContent = "Saving & connecting...";
  const snap = await sendBg<BridgeStateSnapshot>({
    type: "POPUP_UPDATE_PREFS",
    forceReconnect: true,
    patch: { endpoint, secretKey, autoExecutePolicy },
  });
  renderSnapshot(snap);
  saveStatus.textContent = snap.connected
    ? `Saved & connected (${snap.tools.length} tools)`
    : snap.lastError?.message || "Saved (offline)";
});

document.getElementById("btn-paste-pair")?.addEventListener("click", async () => {
  try {
    const text = await navigator.clipboard.readText();
    const parsed = parsePairingJson(text);
    if (!parsed) {
      saveStatus.textContent = "Clipboard does not contain a valid MCP URL or pairing JSON.";
      return;
    }
    if (parsed.endpoint) endpointInput.value = parsed.endpoint;
    if (parsed.secretKey !== undefined) secretInput.value = parsed.secretKey;
    saveStatus.textContent = "Loaded from clipboard. Click Save & Connect.";
  } catch {
    saveStatus.textContent = "Unable to read clipboard.";
  }
});

void sendBg<BridgeStateSnapshot>({ type: "POPUP_GET_STATE" }).then(renderSnapshot);
