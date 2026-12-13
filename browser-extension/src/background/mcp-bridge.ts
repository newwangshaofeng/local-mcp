import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  BridgeConfig,
  BridgeErrorInfo,
  BridgeServerInfo,
  BridgeStateSnapshot,
  EXTENSION_VERSION,
  MAX_TOOL_RESULT_CHARS,
  McpToolSummary,
} from "../shared/types.js";
import {
  deriveHealthUrl,
  isLoopbackEndpoint,
  loadBridgeConfig,
  parseEndpointAndSecret,
  saveBridgeConfig,
} from "../shared/storage.js";
import { executeLocalGetToolSchema, LOCAL_META_TOOL_NAME } from "../shared/instructions.js";

export interface ToolCallOutcome {
  ok: boolean;
  isError: boolean;
  text: string;
  durationMs: number;
  errorCode?: BridgeErrorInfo["code"];
}

function classifyError(error: unknown): BridgeErrorInfo {
  const message = error instanceof Error ? error.message : String(error || "Unknown error");
  const lower = message.toLowerCase();
  if (lower.includes("401") || lower.includes("unauthorized") || lower.includes("authorization required")) {
    return {
      code: "AUTH_REQUIRED",
      message: "Authorization required. Fill in your LocalMCP Secret Key (or paste full ?secret-key= URL).",
    };
  }
  if (lower.includes("403") || lower.includes("invalid origin") || lower.includes("forbidden")) {
    return {
      code: "ORIGIN_REJECTED",
      message: "LocalMCP rejected this request origin (403). Ensure LocalMCP is updated and host permissions are granted.",
    };
  }
  if (lower.includes("abort") || lower.includes("timeout") || lower.includes("timed out")) {
    return {
      code: "TIMEOUT",
      message,
    };
  }
  if (
    lower.includes("failed to fetch") ||
    lower.includes("networkerror") ||
    lower.includes("econnrefused") ||
    lower.includes("unreachable")
  ) {
    return {
      code: "UNREACHABLE",
      message: "Cannot reach LocalMCP server. Verify LocalMCP is running and the endpoint URL is correct.",
    };
  }
  return { code: "UNKNOWN", message };
}

function extractResultText(result: Record<string, unknown>): string {
  const chunks: string[] = [];
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (item && typeof item === "object" && (item as Record<string, unknown>).type === "text") {
        const text = (item as Record<string, unknown>).text;
        if (typeof text === "string") chunks.push(text);
      }
    }
  }
  let text = chunks.join("\n").trim();
  if (!text && result.structuredContent !== undefined) {
    try {
      text = JSON.stringify(result.structuredContent, null, 2);
    } catch {
      text = String(result.structuredContent);
    }
  }
  if (text.length > MAX_TOOL_RESULT_CHARS) {
    const omitted = text.length - MAX_TOOL_RESULT_CHARS;
    text = `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n... [truncated ${omitted} chars by LocalMCP AI Studio Bridge]`;
  }
  return text;
}

export class McpBridge {
  private config: BridgeConfig;
  private client: Client | null = null;
  private transport: StreamableHTTPClientTransport | null = null;
  private connected = false;
  private serverInfo: BridgeServerInfo | undefined;
  private tools: McpToolSummary[] = [];
  private instructions = "";
  private lastError: BridgeErrorInfo | undefined;
  private connectingPromise: Promise<BridgeStateSnapshot> | null = null;
  private inFlight = new Map<string, AbortController>();
  private onStateChange: (snapshot: BridgeStateSnapshot) => void;

  constructor(initialConfig: BridgeConfig, onStateChange: (snapshot: BridgeStateSnapshot) => void) {
    this.config = initialConfig;
    this.onStateChange = onStateChange;
  }

  getSnapshot(): BridgeStateSnapshot {
    return {
      connected: this.connected,
      serverInfo: this.serverInfo,
      endpoint: this.config.endpoint,
      tools: this.tools,
      instructions: this.instructions,
      config: this.config,
      lastError: this.lastError,
    };
  }

  async reloadConfigFromStorage(): Promise<BridgeStateSnapshot> {
    const prev = this.config;
    this.config = await loadBridgeConfig();
    if (prev.endpoint !== this.config.endpoint || prev.secretKey !== this.config.secretKey) {
      return this.connect();
    }
    const snap = this.getSnapshot();
    this.onStateChange(snap);
    return snap;
  }

  async updatePrefs(
    patch: Partial<BridgeConfig>,
    options: { forceReconnect?: boolean } = {}
  ): Promise<BridgeStateSnapshot> {
    const prev = this.config;
    this.config = await saveBridgeConfig(patch);
    if (
      options.forceReconnect ||
      !this.connected ||
      prev.endpoint !== this.config.endpoint ||
      prev.secretKey !== this.config.secretKey
    ) {
      return this.connect();
    }
    const snap = this.getSnapshot();
    this.onStateChange(snap);
    return snap;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    const client = this.client;
    const transport = this.transport;
    this.client = null;
    this.transport = null;
    try {
      await client?.close();
    } catch {}
    try {
      await transport?.close();
    } catch {}
  }

  private resolveConnectionTarget(): { endpointUrl: URL; secretKey: string } {
    const parsed = parseEndpointAndSecret(this.config.endpoint, this.config.secretKey);
    return {
      endpointUrl: new URL(parsed.endpoint),
      secretKey: parsed.secretKey,
    };
  }

  private buildHeaders(secretKey: string): Record<string, string> {
    const headers: Record<string, string> = {
      "X-LocalMCP-Caller": "aistudio-bridge",
    };
    if (secretKey.trim()) {
      const token = secretKey.trim();
      headers["Authorization"] = `Bearer ${token}`;
      headers["x-secret-key"] = token;
    }
    return headers;
  }

  private async probeHealth(endpoint: string, secretKey: string): Promise<BridgeServerInfo | undefined> {
    const healthUrl = deriveHealthUrl(endpoint);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(healthUrl, {
        method: "GET",
        headers: this.buildHeaders(secretKey),
        signal: controller.signal,
      });
      if (!res.ok) {
        if (res.status === 403) {
          throw new Error("403 Invalid origin");
        }
        return undefined;
      }
      const data = (await res.json()) as Record<string, unknown>;
      if (data && data.ok) {
        return {
          name: String(data.name || "LocalMCP"),
          version: String(data.version || ""),
          deviceId: typeof data.deviceId === "string" ? data.deviceId : undefined,
          quickTunnelProtected: Boolean(data.quickTunnelProtected),
        };
      }
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  async connect(): Promise<BridgeStateSnapshot> {
    if (this.connectingPromise) return this.connectingPromise;
    this.connectingPromise = this.doConnect().finally(() => {
      this.connectingPromise = null;
    });
    return this.connectingPromise;
  }

  private async doConnect(): Promise<BridgeStateSnapshot> {
    await this.disconnect();
    this.lastError = undefined;

    let endpointUrl: URL;
    let secretKey: string;
    try {
      const target = this.resolveConnectionTarget();
      endpointUrl = target.endpointUrl;
      secretKey = target.secretKey;
    } catch {
      this.lastError = {
        code: "UNREACHABLE",
        message: `Invalid endpoint URL: ${this.config.endpoint}`,
      };
      const snap = this.getSnapshot();
      this.onStateChange(snap);
      return snap;
    }

    try {
      const health = await this.probeHealth(endpointUrl.toString(), secretKey);
      if (health) {
        this.serverInfo = health;
        if (health.quickTunnelProtected && !secretKey && !isLoopbackEndpoint(endpointUrl.toString())) {
          this.lastError = {
            code: "AUTH_REQUIRED",
            message: "This LocalMCP tunnel requires a Secret Key. Enter it or paste the full ?secret-key= URL.",
          };
          const snap = this.getSnapshot();
          this.onStateChange(snap);
          return snap;
        }
      }
    } catch (err) {
      const errInfo = classifyError(err);
      if (errInfo.code === "ORIGIN_REJECTED") {
        this.lastError = errInfo;
        const snap = this.getSnapshot();
        this.onStateChange(snap);
        return snap;
      }
      // Best-effort /health probe failed (e.g. proxy without /health); continue to /mcp handshake
    }

    const headers = this.buildHeaders(secretKey);
    const transport = new StreamableHTTPClientTransport(endpointUrl, {
      requestInit: { headers },
    });
    const client = new Client(
      { name: "localmcp-aistudio-bridge", version: EXTENSION_VERSION },
      { capabilities: {} }
    );

    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      try {
        await this.refreshTools();
      } catch {
        // Ignore transient errors during background refresh
      }
    });

    try {
      await client.connect(transport);
      this.client = client;
      this.transport = transport;
      this.connected = true;
      this.instructions = client.getInstructions() ?? "";
      const info = client.getServerVersion();
      if (info) {
        this.serverInfo = {
          ...(this.serverInfo || {}),
          name: info.name || this.serverInfo?.name || "LocalMCP",
          version: info.version || this.serverInfo?.version || "",
        };
      }
      await this.fetchToolsIntoState();
      this.lastError = undefined;
    } catch (err) {
      await this.disconnect();
      this.lastError = classifyError(err);
    }

    const snap = this.getSnapshot();
    this.onStateChange(snap);
    return snap;
  }

  private async fetchToolsIntoState(): Promise<void> {
    if (!this.client) return;
    const listed = await this.client.listTools();
    this.tools = (listed.tools || []).map((tool) => ({
      name: tool.name,
      description: String(tool.description || ""),
      inputSchema: (tool.inputSchema as Record<string, unknown>) || { type: "object", properties: {} },
      annotations: tool.annotations
        ? {
            title: tool.annotations.title,
            readOnlyHint: tool.annotations.readOnlyHint,
            destructiveHint: tool.annotations.destructiveHint,
            idempotentHint: tool.annotations.idempotentHint,
            openWorldHint: tool.annotations.openWorldHint,
          }
        : undefined,
    }));
  }

  async refreshTools(): Promise<BridgeStateSnapshot> {
    if (!this.connected || !this.client) {
      return this.connect();
    }
    try {
      await this.fetchToolsIntoState();
      this.lastError = undefined;
    } catch (err) {
      this.lastError = classifyError(err);
      this.connected = false;
    }
    const snap = this.getSnapshot();
    this.onStateChange(snap);
    return snap;
  }

  cancelCall(callId: string): boolean {
    const controller = this.inFlight.get(callId);
    if (!controller) return false;
    controller.abort(new Error("Tool call cancelled by user"));
    this.inFlight.delete(callId);
    return true;
  }

  async callTool(
    callId: string,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<ToolCallOutcome> {
    const startedAt = Date.now();
    if (toolName === LOCAL_META_TOOL_NAME) {
      const local = executeLocalGetToolSchema(args, this.tools, this.config.disabledTools);
      return {
        ...local,
        durationMs: Date.now() - startedAt,
      };
    }

    if (this.config.disabledTools.includes(toolName)) {
      return {
        ok: false,
        isError: true,
        text: `Tool "${toolName}" is disabled in LocalMCP AI Studio Bridge settings.`,
        durationMs: Date.now() - startedAt,
      };
    }

    if (!this.connected || !this.client) {
      await this.connect();
      if (!this.connected || !this.client) {
        return {
          ok: false,
          isError: true,
          text: this.lastError?.message || "Not connected to LocalMCP server.",
          durationMs: Date.now() - startedAt,
          errorCode: this.lastError?.code || "UNREACHABLE",
        };
      }
    }

    const controller = new AbortController();
    this.inFlight.set(callId, controller);
    const timeoutMs = this.config.toolTimeoutMs || 120000;
    const timer = setTimeout(() => {
      controller.abort(new Error(`Tool call timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    try {
      const res = (await this.client.callTool(
        { name: toolName, arguments: args || {} },
        undefined,
        { signal: controller.signal, timeout: timeoutMs }
      )) as Record<string, unknown>;
      const isError = Boolean(res.isError);
      const text = extractResultText(res) || (isError ? "Tool returned an error without text output." : "OK");
      return {
        ok: !isError,
        isError,
        text,
        durationMs: Date.now() - startedAt,
      };
    } catch (err) {
      const info = classifyError(err);
      if (info.code === "UNREACHABLE" || info.code === "AUTH_REQUIRED") {
        this.connected = false;
        this.lastError = info;
        this.onStateChange(this.getSnapshot());
      }
      return {
        ok: false,
        isError: true,
        text: info.message,
        durationMs: Date.now() - startedAt,
        errorCode: info.code,
      };
    } finally {
      clearTimeout(timer);
      this.inFlight.delete(callId);
    }
  }
}
