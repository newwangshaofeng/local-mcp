import { AutoExecutePolicy, BridgeStateSnapshot, PromptMode } from "../shared/types.js";
import {
  parseEndpointAndSecret,
  parsePairingJson,
  requiresOptionalHostPermission,
} from "../shared/storage.js";

const endpointEl = document.getElementById("endpoint") as HTMLInputElement;
const secretEl = document.getElementById("secret-key") as HTMLInputElement;
const pairingEl = document.getElementById("pairing-json") as HTMLTextAreaElement;
const policyEl = document.getElementById("auto-policy") as HTMLSelectElement;
const promptModeEl = document.getElementById("prompt-mode") as HTMLSelectElement;
const timeoutEl = document.getElementById("tool-timeout") as HTMLInputElement;
const autoSubmitEl = document.getElementById("auto-submit") as HTMLInputElement;
const toolsContainer = document.getElementById("tools-container") as HTMLDivElement;
const statusEl = document.getElementById("status") as HTMLSpanElement;

let currentSnapshot: BridgeStateSnapshot | null = null;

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

function syncEndpointFields(notifyIfExtracted = false): { endpoint: string; secretKey: string } {
  const parsed = parseEndpointAndSecret(endpointEl.value, secretEl.value);
  if (parsed.extractedSecretFromUrl) {
    endpointEl.value = parsed.endpoint;
    secretEl.value = parsed.secretKey;
    if (notifyIfExtracted) {
      statusEl.textContent = "已从连接地址自动提取访问密钥，请点击“保存设置”。";
    }
  }
  return { endpoint: parsed.endpoint, secretKey: parsed.secretKey };
}

endpointEl.addEventListener("change", () => {
  syncEndpointFields(true);
});

endpointEl.addEventListener("paste", () => {
  setTimeout(() => syncEndpointFields(true), 0);
});

function render(snap: BridgeStateSnapshot): void {
  currentSnapshot = snap;
  endpointEl.value = snap.config.endpoint;
  secretEl.value = snap.config.secretKey;
  policyEl.value = snap.config.autoExecutePolicy;
  promptModeEl.value = snap.config.promptMode;
  timeoutEl.value = String(snap.config.toolTimeoutMs);
  autoSubmitEl.checked = snap.config.autoSubmit;

  const disabledSet = new Set(snap.config.disabledTools);
  toolsContainer.innerHTML = "";

  if (snap.tools.length === 0) {
    toolsContainer.textContent = snap.connected
      ? "LocalMCP 当前未暴露可用工具。"
      : "连接到 LocalMCP 后可查看并勾选单个工具。";
    return;
  }

  for (const tool of snap.tools) {
    const label = document.createElement("label");
    label.className = "tool-item";

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.dataset.toolName = tool.name;
    cb.checked = !disabledSet.has(tool.name);

    const nameSpan = document.createElement("span");
    nameSpan.textContent = tool.name;

    label.append(cb, nameSpan);

    if (tool.annotations?.readOnlyHint) {
      const tag = document.createElement("span");
      tag.className = "tool-tag";
      tag.textContent = "只读";
      label.appendChild(tag);
    }

    toolsContainer.appendChild(label);
  }
}

function collectDisabledTools(): string[] {
  const checkboxes = toolsContainer.querySelectorAll<HTMLInputElement>("input[type='checkbox'][data-tool-name]");
  if (checkboxes.length === 0) {
    return currentSnapshot?.config.disabledTools || [];
  }
  const disabled: string[] = [];
  for (const cb of checkboxes) {
    if (!cb.checked && cb.dataset.toolName) {
      disabled.push(cb.dataset.toolName);
    }
  }
  return disabled;
}

document.getElementById("btn-apply-pair")?.addEventListener("click", () => {
  const parsed = parsePairingJson(pairingEl.value);
  if (!parsed) {
    statusEl.textContent = "连接地址或配对 JSON 格式无效。";
    return;
  }
  if (parsed.endpoint) endpointEl.value = parsed.endpoint;
  if (parsed.secretKey !== undefined) secretEl.value = parsed.secretKey;
  statusEl.textContent = "已填入连接信息，请点击“保存设置”。";
});

document.getElementById("btn-save")?.addEventListener("click", async () => {
  const { endpoint, secretKey } = syncEndpointFields(false);
  if (!/^https?:\/\//i.test(endpoint)) {
    statusEl.textContent = "接口地址必须以 http:// 或 https:// 开头。";
    return;
  }
  const permitted = await requestHostPermissionIfNeeded(endpoint);
  if (!permitted) {
    statusEl.textContent = "远程 HTTP 站点权限被拒绝。";
    return;
  }
  statusEl.textContent = "正在保存并连接...";
  const snap = await sendBg<BridgeStateSnapshot>({
    type: "POPUP_UPDATE_PREFS",
    forceReconnect: true,
    patch: {
      endpoint,
      secretKey,
      autoExecutePolicy: policyEl.value as AutoExecutePolicy,
      promptMode: promptModeEl.value as PromptMode,
      toolTimeoutMs: Number(timeoutEl.value) || 120000,
      autoSubmit: autoSubmitEl.checked,
      disabledTools: collectDisabledTools(),
    },
  });
  render(snap);
  statusEl.textContent = snap.connected
    ? `已保存并连接（共 ${snap.tools.length} 个工具）`
    : `已保存（${snap.lastError?.message || "未连接"}）`;
});

document.getElementById("btn-reconnect")?.addEventListener("click", async () => {
  // Also save current endpoint/secret if the user edited the fields before clicking Test & Reconnect
  const { endpoint, secretKey } = syncEndpointFields(false);
  if (
    /^https?:\/\//i.test(endpoint) &&
    currentSnapshot &&
    (endpoint !== currentSnapshot.config.endpoint || secretKey !== currentSnapshot.config.secretKey)
  ) {
    const permitted = await requestHostPermissionIfNeeded(endpoint);
    if (!permitted) {
      statusEl.textContent = "远程 HTTP 站点权限被拒绝。";
      return;
    }
    statusEl.textContent = "正在连接...";
    const snap = await sendBg<BridgeStateSnapshot>({
      type: "POPUP_UPDATE_PREFS",
      forceReconnect: true,
      patch: { endpoint, secretKey },
    });
    render(snap);
    statusEl.textContent = snap.connected
      ? `已连接（共 ${snap.tools.length} 个工具）`
      : snap.lastError?.message || "连接失败";
    return;
  }

  statusEl.textContent = "正在重连...";
  const snap = await sendBg<BridgeStateSnapshot>({ type: "POPUP_RECONNECT" });
  render(snap);
  statusEl.textContent = snap.connected
    ? `已连接（共 ${snap.tools.length} 个工具）`
    : snap.lastError?.message || "连接失败";
});

void sendBg<BridgeStateSnapshot>({ type: "POPUP_GET_STATE" }).then(render);
