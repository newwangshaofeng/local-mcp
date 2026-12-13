import { BridgeConfig, DEFAULT_BRIDGE_CONFIG } from "./types.js";

export const STORAGE_KEY_CONFIG = "localmcp_aistudio_bridge_config_v1";

const SECRET_QUERY_KEYS = ["secret-key", "secret_key", "secretKey", "token"];

export interface ParsedEndpointResult {
  endpoint: string;
  secretKey: string;
  extractedSecretFromUrl: boolean;
}

export function parseEndpointAndSecret(
  rawEndpoint: string,
  explicitSecretKey = ""
): ParsedEndpointResult {
  const cleanedRaw = String(rawEndpoint || "")
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "");
  const fallbackSecret = String(explicitSecretKey || "").trim();

  if (!cleanedRaw) {
    return {
      endpoint: DEFAULT_BRIDGE_CONFIG.endpoint,
      secretKey: fallbackSecret,
      extractedSecretFromUrl: false,
    };
  }

  try {
    const url = new URL(cleanedRaw);
    let extractedSecret = "";
    for (const key of SECRET_QUERY_KEYS) {
      const val = url.searchParams.get(key);
      if (val && val.trim()) {
        if (!extractedSecret) extractedSecret = val.trim();
        url.searchParams.delete(key);
      }
    }
    if (!url.pathname || url.pathname === "/") {
      url.pathname = "/mcp";
    }
    url.hash = "";
    return {
      endpoint: url.toString(),
      secretKey: extractedSecret || fallbackSecret,
      extractedSecretFromUrl: Boolean(extractedSecret),
    };
  } catch {
    return {
      endpoint: cleanedRaw,
      secretKey: fallbackSecret,
      extractedSecretFromUrl: false,
    };
  }
}

export function normalizeBridgeConfig(raw: unknown): BridgeConfig {
  const input = raw && typeof raw === "object" ? (raw as Partial<BridgeConfig>) : {};
  const rawEndpoint =
    typeof input.endpoint === "string" && input.endpoint.trim()
      ? input.endpoint.trim()
      : DEFAULT_BRIDGE_CONFIG.endpoint;
  const rawSecretKey = typeof input.secretKey === "string" ? input.secretKey.trim() : "";
  const parsed = parseEndpointAndSecret(rawEndpoint, rawSecretKey);

  const promptMode = input.promptMode === "full" ? "full" : "compact";
  const autoExecutePolicy =
    input.autoExecutePolicy === "off" || input.autoExecutePolicy === "all" || input.autoExecutePolicy === "readonly"
      ? input.autoExecutePolicy
      : DEFAULT_BRIDGE_CONFIG.autoExecutePolicy;
  const autoSubmit = typeof input.autoSubmit === "boolean" ? input.autoSubmit : DEFAULT_BRIDGE_CONFIG.autoSubmit;
  const rawTimeout = Number(input.toolTimeoutMs);
  const toolTimeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout >= 5000 && rawTimeout <= 600000
      ? Math.round(rawTimeout)
      : DEFAULT_BRIDGE_CONFIG.toolTimeoutMs;
  const disabledTools = Array.isArray(input.disabledTools)
    ? Array.from(new Set(input.disabledTools.map((x) => String(x || "").trim()).filter(Boolean)))
    : [];

  return {
    endpoint: parsed.endpoint,
    secretKey: parsed.secretKey,
    promptMode,
    autoExecutePolicy,
    autoSubmit,
    toolTimeoutMs,
    disabledTools,
  };
}

export async function loadBridgeConfig(): Promise<BridgeConfig> {
  if (typeof chrome === "undefined" || !chrome.storage?.local) {
    return { ...DEFAULT_BRIDGE_CONFIG };
  }
  const result = await chrome.storage.local.get(STORAGE_KEY_CONFIG);
  return normalizeBridgeConfig(result?.[STORAGE_KEY_CONFIG]);
}

export async function saveBridgeConfig(patch: Partial<BridgeConfig>): Promise<BridgeConfig> {
  const current = await loadBridgeConfig();
  const next = normalizeBridgeConfig({ ...current, ...patch });
  if (typeof chrome !== "undefined" && chrome.storage?.local) {
    await chrome.storage.local.set({ [STORAGE_KEY_CONFIG]: next });
  }
  return next;
}

export function deriveHealthUrl(endpoint: string): string {
  const url = new URL(endpoint);
  url.pathname = "/health";
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function isLoopbackEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  } catch {
    return false;
  }
}

export function requiresOptionalHostPermission(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    // https://*/* and loopback http:// are already granted in manifest host_permissions
    if (url.protocol === "https:") return false;
    if (isLoopbackEndpoint(endpoint)) return false;
    return url.protocol === "http:";
  } catch {
    return false;
  }
}

export function parsePairingJson(text: string): Partial<BridgeConfig> | null {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;

  // Allow pasting a raw LocalMCP connection URL such as https://host/mcp?secret-key=...
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = parseEndpointAndSecret(trimmed);
    return {
      endpoint: parsed.endpoint,
      ...(parsed.extractedSecretFromUrl ? { secretKey: parsed.secretKey } : {}),
    };
  }

  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (!obj || typeof obj !== "object") return null;
    const ep = obj.endpoint ?? obj.mcpUrl ?? obj.url;
    const sk = obj.secretKey ?? obj.secret_key ?? obj.token;
    const explicitSecret = typeof sk === "string" ? sk.trim() : "";

    const out: Partial<BridgeConfig> = {};
    if (typeof ep === "string" && /^https?:\/\//i.test(ep.trim())) {
      const parsed = parseEndpointAndSecret(ep.trim(), explicitSecret);
      out.endpoint = parsed.endpoint;
      if (parsed.secretKey) {
        out.secretKey = parsed.secretKey;
      } else if (typeof sk === "string") {
        out.secretKey = "";
      }
    } else if (typeof sk === "string") {
      out.secretKey = explicitSecret;
    }
    return out.endpoint || out.secretKey !== undefined ? out : null;
  } catch {
    return null;
  }
}
