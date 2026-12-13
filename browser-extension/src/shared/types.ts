export const PORT_NAME = "localmcp-aistudio-bridge";
export const EXTENSION_VERSION = "0.1.0";
export const MAX_TOOL_RESULT_CHARS = 32000;

export type PromptMode = "compact" | "full";
export type AutoExecutePolicy = "off" | "readonly" | "all";

export interface BridgeConfig {
  endpoint: string;
  secretKey: string;
  promptMode: PromptMode;
  autoExecutePolicy: AutoExecutePolicy;
  autoSubmit: boolean;
  toolTimeoutMs: number;
  disabledTools: string[];
}

export const DEFAULT_BRIDGE_CONFIG: BridgeConfig = {
  endpoint: "http://127.0.0.1:8787/mcp",
  secretKey: "",
  promptMode: "compact",
  autoExecutePolicy: "readonly",
  autoSubmit: true,
  toolTimeoutMs: 120000,
  disabledTools: [],
};

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolSummary {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface BridgeServerInfo {
  name: string;
  version: string;
  deviceId?: string;
  quickTunnelProtected?: boolean;
}

export interface BridgeErrorInfo {
  code: "AUTH_REQUIRED" | "ORIGIN_REJECTED" | "UNREACHABLE" | "TIMEOUT" | "UNKNOWN";
  message: string;
}

export interface BridgeStateSnapshot {
  connected: boolean;
  serverInfo?: BridgeServerInfo;
  endpoint: string;
  tools: McpToolSummary[];
  instructions: string;
  config: BridgeConfig;
  lastError?: BridgeErrorInfo;
}

export type ClientToBgMessage =
  | { type: "PING"; reqId: string }
  | { type: "GET_STATE"; reqId: string }
  | { type: "RECONNECT"; reqId: string }
  | { type: "REFRESH_TOOLS"; reqId: string }
  | {
      type: "CALL_TOOL";
      reqId: string;
      callId: string;
      toolName: string;
      args: Record<string, unknown>;
    }
  | { type: "CANCEL_CALL"; reqId: string; callId: string }
  | { type: "UPDATE_PREFS"; reqId: string; patch: Partial<BridgeConfig> };

export type BgToClientMessage =
  | { type: "PONG"; reqId: string }
  | ({
      type: "STATE_SNAPSHOT";
      reqId?: string;
    } & BridgeStateSnapshot)
  | {
      type: "TOOL_RESULT";
      reqId: string;
      callId: string;
      ok: boolean;
      isError: boolean;
      text: string;
      durationMs: number;
      errorCode?: BridgeErrorInfo["code"];
    };
