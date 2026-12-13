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
      ? "LocalMCP 已连接"
      : "LocalMCP 未连接";
  serverNameEl.textContent = label;
  toolCountEl.textContent = `${snap.tools.length} 个工具`;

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
      saveStatus.textContent = "已从连接地址自动提取访问密钥。";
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
  saveStatus.textContent = "正在重新连接...";
  const snap = await sendBg<BridgeStateSnapshot>({ type: "POPUP_RECONNECT" });
  renderSnapshot(snap);
  saveStatus.textContent = snap.connected ? "已连接" : "连接失败";
});

document.getElementById("btn-refresh")?.addEventListener("click", async () => {
  saveStatus.textContent = "正在刷新工具列表...";
  const snap = await sendBg<BridgeStateSnapshot>({ type: "POPUP_REFRESH_TOOLS" });
  renderSnapshot(snap);
  saveStatus.textContent = `已加载 ${snap.tools.length} 个工具`;
});

document.getElementById("btn-save")?.addEventListener("click", async () => {
  const { endpoint, secretKey } = syncEndpointInput(false);
  const autoExecutePolicy = policySelect.value as AutoExecutePolicy;

  if (!/^https?:\/\//i.test(endpoint)) {
    saveStatus.textContent = "接口地址必须以 http:// 或 https:// 开头。";
    return;
  }

  const permitted = await requestHostPermissionIfNeeded(endpoint);
  if (!permitted) {
    saveStatus.textContent = "远程 HTTP 站点权限被拒绝。";
    return;
  }

  saveStatus.textContent = "正在保存并连接...";
  const snap = await sendBg<BridgeStateSnapshot>({
    type: "POPUP_UPDATE_PREFS",
    forceReconnect: true,
    patch: { endpoint, secretKey, autoExecutePolicy },
  });
  renderSnapshot(snap);
  saveStatus.textContent = snap.connected
    ? `已保存并连接（共 ${snap.tools.length} 个工具）`
    : snap.lastError?.message || "已保存（未连接）";
});

document.getElementById("btn-paste-pair")?.addEventListener("click", async () => {
  try {
    const text = await navigator.clipboard.readText();
    const parsed = parsePairingJson(text);
    if (!parsed) {
      saveStatus.textContent = "剪贴板中未检测到有效的 MCP 地址或配对 JSON。";
      return;
    }
    if (parsed.endpoint) endpointInput.value = parsed.endpoint;
    if (parsed.secretKey !== undefined) secretInput.value = parsed.secretKey;
    saveStatus.textContent = "已从剪贴板载入，请点击“保存并连接”。";
  } catch {
    saveStatus.textContent = "无法读取剪贴板内容。";
  }
});

void sendBg<BridgeStateSnapshot>({ type: "POPUP_GET_STATE" }).then(renderSnapshot);
