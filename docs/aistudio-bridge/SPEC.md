# 开发 Spec：LocalMCP 接入 Google AI Studio 浏览器桥接扩展（`aistudio-bridge`）

| 项 | 内容 |
| :--- | :--- |
| 文档状态 | v1（架构与开发规格定稿，2026-12-13） |
| 适用仓库 | `local-mcp`（LocalMCP / 本地智控） |
| 目标范围 | 新增 1 个专用轻量 Chrome MV3 浏览器扩展（`browser-extension/`）+ `local-mcp` 服务端/桌面端极小适配 |
| 核心约束 | 最多只增加 1 个额外浏览器插件；**严禁引入额外本地 Proxy 中转进程**；不污染根目录生产 `dependencies` 与现有发版白名单 |
| 兼容目标 | Google AI Studio Build / Apps（`/app/apps`、`/apps/<id>`）与 Playground（`/prompts/*`） |

---

## 1. 背景、目标与非目标

### 1.1 背景
Google AI Studio 网页端（尤其是 Build / Apps 模式）具备强大的代码生成与预览能力，但网页端目前未开放原生自定义本地 MCP Client 协议接口。参考同类成熟项目（如 `MCP-SuperAssistant-G`）的验证实践，在网页端打通本地 MCP 的稳定范式是：**浏览器 MV3 扩展在页面层完成「协议指令注入 → DOM 流式解析 → 后台直连 MCP 执行 → 结果回填提交」的 Agentic 闭环**。

同时，`local-mcp` 本身已具备完整的无状态 + 会话通知型 **MCP Streamable HTTP** 服务端（`/mcp`）、`/health` 探活端点、`< 17 KB` 精简工具集（最多 31 个工具）与自带 `GUIDE.md` 的 `initialize.result.instructions`，因此完全无需中转 Proxy，浏览器扩展后台可直接连接 `local-mcp`。

### 1.2 目标
1. **零中转直连**：扩展 Background Service Worker 直接通过 MCP Streamable HTTP 连接本机 `http://127.0.0.1:8787/mcp` 或公网隧道 `https://<domain>/mcp`。
2. **优先打通 AI Studio Build / Apps**：完整支持 `/app/apps` 首页与 `/apps/<id>` 工作区，兼容双输入控件（`contenteditable` 与 `<textarea>`）、排除右侧 Monaco 编辑器冲突、正确处理首轮路由迁移。
3. **Fail-Closed 安全防线**：实现严格轮次门禁（`TurnGate`），杜绝页面刷新、切换应用、Angular 重挂载导致的历史工具调用重放与跨会话串台；默认支持高危工具人工确认。
4. **复用 `local-mcp` 原生能力**：自动发现本机实例、同步 `initialize.result.instructions`（`GUIDE.md` + 置顶技能）、监听 SSE `notifications/tools/list_changed` 热更新工具列表。
5. **平滑扩展至 Playground**：在架构层抽离 `SiteAdapter` 接口，Phase 3 低成本补齐 `/prompts/*` 支持。

### 1.3 非目标（v1 不做）
- 不支持 AI Studio 以外的其他聊天网站（ChatGPT / Gemini Web / Claude Web 等不在本扩展范围，保持极简可维护）。
- 不内置浏览器自动化控制工具（`browser_*`）、不内置 WebCodex / RTK 等第三方服务器专属适配。
- 不开发 Firefox / Safari 扩展（架构保持 WebExtension 标准 API 友好，首版专注 Chromium / Chrome / Edge MV3）。
- 不在根目录 `package.json` 的 `dependencies` 中新增任何生产依赖。

---

## 2. 现状调研结论（决定设计的代码事实）

以下结论均直接核实自当前 `local-mcp` 仓库源码：

| # | 代码事实 | 位置 | 对设计的影响 |
| :-- | :--- | :--- | :--- |
| F1 | 默认监听 `127.0.0.1:8787`，MCP 端点默认为 `/mcp`，支持 `initialize`、`ping`、`tools/list`、`tools/call` 与 `Mcp-Session-Id` | `src/core/config.js` L236、L252–253；`src/core/protocol.js` L146–211 | 扩展默认端点设为 `http://127.0.0.1:8787/mcp`，优先走标准 Streamable HTTP |
| F2 | `GET /health` 免鉴权，返回 `{ ok, name, deviceId, version, mcpPath, quickTunnelProtected, oauth }` | `src/server.js` L386–398 | 扩展 Popup / Background 可通过 `/health` 自动探测本机运行状态、实例名与是否需要密钥 |
| F3 | `GET /mcp` 携带有效 `Mcp-Session-Id` 与 `Accept: text/event-stream` 可建立 SSE 通知流，接收 `notifications/tools/list_changed` 与 25s 心跳 | `src/server.js` L449–475、L60–71 | 扩展在热重载权限/`GUIDE.md` 时可实时刷新工具列表，无需人工重连 |
| F4 | `corsHeaders()` 已放行 `Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version, x-secret-key, X-LocalMCP-Caller` 并暴露 `Mcp-Session-Id` | `src/core/protocol.js` L3–10 | 扩展无需改造 CORS 即可读取会话头并透传 `X-LocalMCP-Caller: aistudio-bridge` |
| F5 | 鉴权优先级：`x-secret-key` / `?secret-key=` / `Authorization: Bearer <secretKey>` → OAuth Bearer → `isTrustedDirectLoopback(req)` 免密 | `src/core/auth.js` L255–285、L403–427 | 本机直连非 raw-TCP 隧道时可零配置免密；隧道/远端模式传 `Authorization: Bearer <secretKey>` 即可 |
| F6 | `server.js` 与 `auth.js` 对 `sec-fetch-site: cross-site` 的本机请求直接返回 `403`；`origin` 检查仅拒绝未在白名单内的 `https?://` 来源，不拦 `chrome-extension://` | `src/server.js` L287–317；`src/core/auth.js` L231–245 | **关键风险点**：扩展必须声明 `host_permissions` 使请求走扩展特权通道；同时建议在 `local-mcp` 服务端增加对显式鉴权 / `chrome-extension://` 回环请求的兼容放行（见 §7.1） |
| F7 | `initialize` 响应包含 `result.instructions`（由 `GUIDE.md` 与内置/置顶技能生成），`tools/list` 总计最多 31 个工具且体积 `< 17 KB` | `src/core/protocol.js` L184；`src/tools/registry.js` | 无需复杂工具裁剪，直接将 `instructions` 拼入系统指令，配合精简单行工具表 + 本地 `get_tool_schema` 即可 |
| F8 | 根目录 `scripts/pack-npm.js` 与 `desktop/build/build-release.cjs` 均按白名单打包，不读取额外顶层目录；`scripts/check.js` 仅扫描 `bin/`、`src/`、`scripts/`、`desktop/` | `scripts/pack-npm.js` L9–23；`desktop/build/build-release.cjs` L428–447；`scripts/check.js` L14 | 扩展独立放在 `browser-extension/`，零污染桌面安装包、npm CLI 包与既有 CI 门禁 |

---

## 3. 关键设计决策

| ID | 决策 | 理由 |
| :-- | :--- | :--- |
| D1 | 扩展独立置于仓库 `browser-extension/`（独立 `package.json` + Vite 构建），产物输出到 `browser-extension/dist/`（gitignored） | 不污染根目录 9 个生产依赖和 Electron/npm 打包白名单，同时与 `local-mcp` 同仓演进、共享契约测试 |
| D2 | Background 与 `local-mcp` 通信直接复用 `@modelcontextprotocol/sdk` 客户端（`StreamableHTTPClientTransport` + `requestInit.headers`） | 遵循「优先用成熟第三方库」原则，自动兼容 Streamable HTTP 会话头、JSON 响应与 SSE 通知，无需手写 JSON-RPC 状态机 |
| D3 | 模型侧调用格式采用 **JSONL 代码块协议**，结果回传采用 `<function_result call_id="...">` XML 标签 | 在 Gemini / AI Studio 模型上输出稳定性与流式容错率显著高于纯 XML 参数嵌套，且与参考项目的解析实践一致 |
| D4 | 工具提示词采用「**精简单行核心清单 + 本地 `get_tool_schema` 元工具 + `local-mcp` 原生 `instructions`**」 | `local-mcp` 工具不超过 31 个，精简索引仅约 2–3 KB，省上下文的同时保留完整按需查 Schema 能力，并原生继承用户的 `GUIDE.md` |
| D5 | Content Script 与 Background 采用 **`chrome.runtime.Port` 长连接 + 心跳** | `run_command` / `agent_dispatch` 等工具可能耗时 > 30 秒，MV3 Service Worker 空闲 30s 会被 Chrome 休眠，Port 保活可彻底避免长任务中断 |
| D6 | AI Studio Build 轮次门禁严格采用 **Fail-Closed（默认拒绝）** 设计 | 刷新、切应用、回退浏览时页面会重新渲染历史 `<pre>` 代码块；历史块必须永久冻结，只允许本轮显式提交后的新块进入自动执行 |
| D7 | 默认策略为 **「只读类工具允许自动执行，写/执行/操控类工具默认人工确认（可按需开启全自动）」** | LocalMCP 拥有文件系统写入、终端执行与桌面操控能力，结合 MCP 工具注解 `annotations.readOnlyHint` 实施分级审批，兼顾效率与本机安全 |
| D8 | 服务端增强仅做最小化改动：在 `auth.js` / `server.js` 明确放行带有效扩展上下文的本机请求，绝不放宽普通 `http(s)://` 网页的 CSRF 拦截 | 防止不同 Chromium 版本在扩展请求下发送 `sec-fetch-site: cross-site` 造成 403，同时维持既有安全水位 |

---

## 4. 总体架构与数据流

### 4.1 分层架构图

```mermaid
flowchart TB
  subgraph AIStudio["AI Studio 网页 (Content Script)"]
    ADAPTER["SiteAdapter\nAppsAdapter / PlaygroundAdapter"]
    GATE["TurnGate\n历史冻结 + 首轮迁移 + 轮次去重"]
    OBS["DomObserver\n流式 pre 捕获 + 卡流检测"]
    PARSER["JsonlParser\n调用块解析 + 结果块识别"]
    CHIPS["InputChips\n草稿隔离 + 提交前合并"]
    UI["InlineCardUI & FloatingBar\n执行卡片 + 气泡折叠 + 快捷注入"]
    AUTO["AutomationLoop\n审批判定 + 空闲等待 + 自动续跑"]

    OBS --> PARSER --> UI
    GATE --> AUTO
    UI --> AUTO
    AUTO --> CHIPS --> ADAPTER
    GATE <--> ADAPTER
  end

  subgraph SW["扩展后台 (MV3 Service Worker)"]
    ROUTER["PortRouter\n多 Tab 会话路由 + 保活"]
    BRIDGE["McpBridge\nStreamableHTTPClientTransport"]
    SSE["SseWatcher\nlist_changed 热刷新"]
    STORE["chrome.storage.local\n端点 / 密钥 / 偏好设置"]

    ROUTER <--> BRIDGE
    BRIDGE <--> SSE
    STORE <--> BRIDGE
  end

  subgraph LocalMCP["现有 LocalMCP 服务端 (src/server.js)"]
    HEALTH["GET /health"]
    MCP["POST/GET/DELETE /mcp"]
    REG["ToolRegistry\n最多 31 工具 + GUIDE.md"]
    MCP --> REG
  end

  UI <-->|chrome.runtime.Port| ROUTER
  AUTO <-->|chrome.runtime.Port| ROUTER
  BRIDGE -->|JSON-RPC 2.0 + Bearer| MCP
  SSE -->|GET text/event-stream| MCP
  BRIDGE -.->|自动探测| HEALTH
```

### 4.2 端到端单轮自动闭环时序

```mermaid
sequenceDiagram
  participant U as 用户
  participant P as AI Studio Build 页面
  participant C as Content Script
  participant B as Extension Background
  participant S as LocalMCP (/mcp)

  U->>C: 点击「注入 LocalMCP 工具」
  C->>B: PORT: get_tools_and_instructions
  B->>S: initialize + tools/list
  S-->>B: tools[] + instructions (GUIDE.md)
  B-->>C: tools[] + instructions
  C->>C: 生成精简系统提示词并挂入 InputChip

  U->>P: 输入需求并按 Ctrl+Enter / 点 Build
  C->>C: 捕获阶段合并 Chip 到输入框
  C->>C: TurnGate.arm() 冻结已有 DOM，记录提交文本
  P->>P: 若在 /app/apps 则迁移至 /apps/<id>
  C->>C: TurnGate 校验迁移合法性，维持 armed=true

  P-->>C: 模型流式输出 ```jsonl 工具调用块
  C->>C: JsonlParser 解析完成 -> 渲染内联卡片
  C->>C: TurnGate.claim(name, callId, sig) 去重通过
  C->>C: 检查审批策略 (readOnlyHint / 自动执行开关)
  C->>B: PORT: call_tool(name, args, callId)
  B->>S: POST /mcp tools/call (X-LocalMCP-Caller: aistudio-bridge)
  S-->>B: tool result (content + structuredContent)
  B-->>C: tool_result

  C->>C: 校验会话代际未切换 -> 包装 <function_result> 入 Chip
  C->>P: waitForIdle() 等待 Stop 按钮消失
  C->>P: flushChips() -> submitInput() 并再次 TurnGate.arm()
  P->>P: 模型读取工具结果继续下一轮推理
```

---

## 5. 浏览器扩展工程结构与构建规范

### 5.1 目录规划（`browser-extension/`）

```text
browser-extension/
  package.json                     # 独立依赖与构建脚本（Vite + TypeScript + @modelcontextprotocol/sdk）
  tsconfig.json
  vite.config.ts                   # 多入口构建：background.js、content.js、popup.html、options.html
  public/
    manifest.json                  # MV3 清单
    icons/                         # 16 / 32 / 48 / 128 扩展图标（沿用 LocalMCP 视觉标识）
  src/
    shared/
      types.ts                     # Port 消息协议、工具模型、连接配置、审批策略类型
      storage.ts                   # chrome.storage.local 封装与默认配置
      protocol-jsonl.ts            # JSONL 调用块解析器（纯函数，无 DOM 依赖，便于单测）
      instructions.ts              # 精简提示词构建器 + 本地元工具 get_tool_schema
    background/
      index.ts                     # Service Worker 入口、Port 生命周期管理、心跳保活
      mcp-bridge.ts                # Streamable HTTP 连接、/health 探活、SSE list_changed 监听
    content/
      index.ts                     # Content Script 主入口（按路由激活适配器与观察器）
      spa-route.ts                 # history.pushState/replaceState + popstate 路由监听器
      turn-gate.ts                 # AI Studio Build / Playground Fail-Closed 轮次门禁
      adapters/
        types.ts                   # SiteAdapter 统一接口
        aistudio-apps.ts           # Build / Apps (/app/apps & /apps/<id>) 专属 DOM 适配器
        aistudio-playground.ts     # Playground (/prompts/*) 适配器（Phase 3）
      input-chips.ts               # 输入框上方胶囊队列与提交捕获期合并
      dom-observer.ts              # MutationObserver + 流式稳定性与 3s 卡流检测
      card-ui.ts                   # 内联工具执行卡片 + 用户气泡结果折叠 + 悬浮控制条
      automation.ts                # 审批校验、自动执行调度、跨会话取消、自动回填发送
    popup/
      index.html
      popup.ts                     # 连接状态展示、一键探活、快捷配置端点/密钥、自动执行总开关
    options/
      index.html
      options.ts                   # 完整设置页（端点、Secret Key、工具启用勾选、审批规则、提示词模式）
  tests/
    protocol-jsonl.test.ts         # JSONL 解析与脏标签剥离单元测试
    instructions.test.ts           # 提示词生成与本地 get_tool_schema 测试
    turn-gate.test.ts              # 历史冻结、首轮迁移、去重与抢占测试
    dom/
      aistudio-apps.spec.ts        # Playwright 无头 DOM 集成测试（模拟真实 Build 页面）
```

### 5.2 构建与加载
- 开发构建：`npm --prefix browser-extension run build` 生成 `browser-extension/dist/`。
- 本地加载：Chrome / Edge 打开 `chrome://extensions` → 开启开发者模式 →「加载已解压的扩展程序」指向 `browser-extension/dist`。
- 构建工具链：TypeScript + Vite（`build.rollupOptions` 或插件输出独立 ESM/IIFE bundle，确保 Content Script 单文件注入无额外 chunk 加载路径问题）。

---

## 6. 核心模块详细规格

### 6.1 `manifest.json`（MV3 最小权限）

```json
{
  "manifest_version": 3,
  "name": "LocalMCP AI Studio Bridge",
  "version": "0.1.0",
  "description": "Connect Google AI Studio (Build & Playground) directly to your LocalMCP server.",
  "permissions": ["storage"],
  "host_permissions": [
    "https://aistudio.google.com/*",
    "http://127.0.0.1/*",
    "http://localhost/*"
  ],
  "optional_host_permissions": ["https://*/*"],
  "background": {
    "service_worker": "background.js",
    "type": "module"
  },
  "action": {
    "default_popup": "popup.html"
  },
  "options_page": "options.html",
  "content_scripts": [
    {
      "matches": ["https://aistudio.google.com/*"],
      "js": ["content.js"],
      "run_at": "document_idle"
    }
  ]
}
```

> 说明：访问远程公网隧道（如 `https://xxx.trycloudflare.com/mcp` 或自定义域名）时，在 Options 保存配置前通过 `chrome.permissions.request({ origins: [new URL(endpoint).origin + '/*'] })` 按需申请最小域名权限。

### 6.2 Background ↔ `local-mcp` 协议契约

1. **连接配置模型（`BridgeConfig`）**：
   ```ts
   export interface BridgeConfig {
     endpoint: string;              // 默认 "http://127.0.0.1:8787/mcp"
     secretKey: string;             // 可选；本机直连留空，隧道/加密模式填写
     promptMode: "compact" | "full";// 默认 "compact"
     autoExecutePolicy: "off" | "readonly" | "all"; // 默认 "readonly"
     autoSubmit: boolean;           // 默认 true（仅在自动执行成功且上下文未切换时触发）
     toolTimeoutMs: number;         // 默认 120000（2 分钟，适配 build/test 命令）
     disabledTools: string[];       // 用户手动禁用的工具名列表
   }
   ```
2. **连接与初始化流程（`McpBridge.connect()`）**：
   - 推导健康检查 URL：将 `endpoint` 路径替换为 `/health`，请求 `GET /health`（超时 3000ms），获取 `serverName`、`version`、`quickTunnelProtected`。若 `quickTunnelProtected === true` 且未填 `secretKey`，在 UI 给出清晰引导提示。
   - 构造请求头：
     ```ts
     const headers: Record<string, string> = {
       "X-LocalMCP-Caller": "aistudio-bridge",
     };
     if (config.secretKey.trim()) {
       headers["Authorization"] = `Bearer ${config.secretKey.trim()}`;
     }
     ```
   - 使用 `StreamableHTTPClientTransport(new URL(config.endpoint), { requestInit: { headers } })` 连接 `@modelcontextprotocol/sdk` 的 `Client`（`clientInfo: { name: "localmcp-aistudio-bridge", version }`）。
   - `initialize` 成功后保存：
     - `serverInstructions = client.getInstructions() ?? ""`（即 `GUIDE.md` + 置顶技能）
     - 调用 `client.listTools()` 缓存工具列表（含 `name`、`description`、`inputSchema`、`annotations.readOnlyHint`、`annotations.destructiveHint`）。
   - **SSE 热同步**：利用 `transport.sessionId` 维持 GET SSE 连接；收到 `notifications/tools/list_changed` 时自动重新拉取 `tools/list` 并通过活跃 `Port` 广播 `TOOLS_UPDATED` 到所有 AI Studio 标签页。
3. **长耗时工具调用与错误归一化**：
   - `callTool` 支持传入 `AbortSignal`（与标签页关闭、用户点取消或会话切换联动）。
   - 返回结果统一抽取为文本（优先拼接 `content` 中 `type === "text"` 段；若存在 `structuredContent` 且文本为空则序列化 JSON；截断上限默认 `32000` 字符并附截断提示，避免撑爆 AI Studio 单条消息长度）。
   - 遇到 `401` / `403` / 网络断连时返回结构化错误码（`AUTH_REQUIRED` / `ORIGIN_REJECTED` / `UNREACHABLE` / `TIMEOUT`），供卡片内联显示排查建议。

### 6.3 Background ↔ Content Script 消息协议（`chrome.runtime.Port`）

端口名称固定为 `"localmcp-aistudio-bridge"`。

```ts
// Content -> Background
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

// Background -> Content
export type BgToClientMessage =
  | { type: "PONG"; reqId: string }
  | {
      type: "STATE_SNAPSHOT";
      reqId?: string;
      connected: boolean;
      serverInfo?: { name: string; version: string };
      endpoint: string;
      tools: McpToolSummary[];
      instructions: string;
      config: BridgeConfig;
      lastError?: { code: string; message: string };
    }
  | {
      type: "TOOL_RESULT";
      reqId: string;
      callId: string;
      ok: boolean;
      isError: boolean;
      text: string;
      durationMs: number;
      errorCode?: string;
    };
```

**保活规则**：只要存在进行中的 `CALL_TOOL` 请求，Content Script 每 15 秒向同一 `Port` 发送一次 `PING` 并接收 `PONG`，确保 MV3 Service Worker 不会在工具执行中途被浏览器回收。

### 6.4 Prompt 注入协议与 JSONL 解析规格

#### 6.4.1 系统指令模板（`compact` 模式默认）
```markdown
[LocalMCP Tools — provided by user's local browser extension]
You have access to real tools on the user's machine via LocalMCP.
To invoke a tool, output a raw ```jsonl code block in the exact format below, then STOP immediately and wait for `<function_result>`. Never fabricate tool outputs.
Independent calls may share one message using incrementing `call_id` (1, 2, ...). Dependent calls must wait for the next turn.

CALL FORMAT:
```jsonl
{"type": "function_call_start", "name": "TOOL_NAME", "call_id": 1}
{"type": "description", "text": "one-line purpose"}
{"type": "parameter", "key": "PARAM_NAME", "value": "VALUE"}
{"type": "function_call_end", "call_id": 1}
```
Use valid JSON literals for objects/arrays/booleans/numbers. Call `get_tool_schema` with `{"names": ["..."]}` whenever you need full parameter schemas.

AVAILABLE TOOLS:
- read_file (path, startLine?, endLine?, ...) — Read file contents
- edit_file (path, edits[]) — Targeted multi-edit in a file
- batch_files (operations[]) — Batch up to 50 file ops in one call
... (按 tools/list 动态生成，已排除 disabledTools)
- get_tool_schema (names: string[]) — [Local meta-tool] Fetch full JSON Schema for specified tools

WORKSPACE INSTRUCTIONS (from LocalMCP):
<原样附带 initialize.result.instructions，长度超 4000 字符时可折叠提示>
```

#### 6.4.2 JSONL 解析器容错规则（`protocol-jsonl.ts`）
AI Studio 渲染 `<pre>` 代码块时，DOM 文本里常混入语言头与复制按钮文字（如 `jsonlCopy code{...}`、`json复制代码{...}`）。解析器必须支持：
1. 按行扫描，先剥离 Markdown fence（```` ```jsonl ```` / ```` ```json ````）以及行首语言标签 + `Copy` / `Copy code` / `复制` / `复制代码`。
2. 若行内仍有非 `{` 前缀但包含 `{"type":`，定位到第一个 `{` 再执行 `JSON.parse`。
3. 单 `<pre>` 块内允许包含**多个**以不同 `call_id` 区分的 `function_call_start ... function_call_end` 序列，解析器返回 `ParsedToolCall[]`，并为每个调用独立渲染卡片与计算内容签名 `sha256/fnv1a(name + canonicalJson(args))`。
4. **流式状态**：
   - `streaming`：已见到 `function_call_start`，尚未见到对应 `function_call_end`。
   - `complete`：已见到对应 `function_call_end`，可触发执行。
   - `stalled`：处于 `streaming` 超过 3000ms 无文本变化且页面 Stop 按钮已消失，标记为不完整并显示原因，禁止自动执行。

#### 6.4.3 工具结果回传格式
```xml
<function_result call_id="1" tool="read_file" status="ok">
...tool output text...
</function_result>
```
错误时设为 `status="error"`，内容包含真实错误信息，严禁静默吞错。

### 6.5 AI Studio DOM 适配规格（`adapters/aistudio-apps.ts`）

#### 6.5.1 路由识别
- 路径规范化：`normalizePath(pathname)` 剥离 query/hash、去掉多账号前缀 `/^\/u\/\d+(?=\/)/` 和末尾 `/`。
- Build 路由判定：`/^\/(?:app\/)?apps(?:\/|$)/`
  - 首页（Landing）：`/^\/(?:app\/)?apps$/i`
  - 具体应用页（Concrete）：`/^\/(?:app\/)?apps\/[^/]+/i`

#### 6.5.2 选择器矩阵与排雷规则

| 能力 | 主选择器（按优先级降级） | 排雷 / 约束 |
| :--- | :--- | :--- |
| Build 输入框 | 1. `ms-code-assistant-chat .input-container textarea`<br>2. `ms-code-assistant-chat textarea`<br>3. `ms-code-assistant-chat [role="textbox"][contenteditable]`<br>4. `ms-applet-generator-form ms-autocomplete-textarea [role="textbox"][contenteditable]`<br>5. `ms-applet-generator-form .prompt-textarea[contenteditable]`<br>6. `ms-applet-generator-form textarea` | **必须跳过 `el.closest('.monaco-editor')`**，绝不能命中右侧 Monaco 编辑器 |
| Build 发送按钮 | 作用域限定在 `ms-code-assistant-chat, ms-applet-generator-form` 内查找：<br>`button.send-button`、`button[aria-label="Send" i]`、`button[aria-label="Build" i]`、`button[aria-label="发送" i]`、`button[aria-label="提交" i]`、`button[type="submit"]` | 必须过滤掉文本或 `aria-label` 匹配 `/^(stop\|cancel\|停止\|中止)/i` 及 `.stop-button` 的控件 |
| Build 生成中（Stop）检测 | 同作用域内遍历可见 `button`（`isConnected`、非 `hidden`、非 `display:none/visibility:hidden`），匹配上述 Stop 正则或 `.stop-button` / `.stop-generating` | 返回 `true` 时视为模型仍在流式输出，延迟提交 |
| 首页工具栏按钮锚点 | `ms-applet-generator-form .actions-container` 中 `:scope > ms-add-media-menu` 之后 | 若未命中则回退挂载到页面右下角悬浮入口 |
| 模型代码块监听目标 | `ms-code-assistant-chat pre`（Build）、`pre`（通用兜底） | 同样排除 `.monaco-editor pre` 与用户气泡内 `pre` |
| 用户结果气泡折叠目标 | Build：`ms-code-assistant-chat .bubble.user`<br>Playground：`[data-turn-role="User"] ms-text-chunk` | 仅当文本含 `<function_result` 时折叠，保留「展开原文」按钮 |

#### 6.5.3 Angular 表单同步写入与提交
- **`HTMLTextAreaElement`**：通过 `Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set` 写入值，依次派发 `new InputEvent("input", { bubbles: true, inputType: "insertText", data })` 与 `new Event("change", { bubbles: true })`，再 `focus()`。
- **`contenteditable`**：先 `focus()` 并设置 `Selection/Range` 到末尾，优先尝试 `document.execCommand("insertText", false, toInsert)`；校验读取文本未包含目标串时回退写入 `textContent` 并派发 `InputEvent` + `change`。
- **空闲等待与安全提交（`waitForIdle` + `submit`）**：
  1. 进入等待前记录 `startHref`、`startSessionGen` 与规范化草稿 `initialDraft`。
  2. 每 150ms 检查一次（默认超时 5000ms）：若上下文切换（非合法首轮迁移）或草稿被用户改写，立即中止返回 `false`。
  3. 当 `hasStopControl() === false` 时视为就绪，合并所有 Chip 后点击可用发送按钮（判断 `!disabled && aria-disabled !== "true" && !classList.contains("mat-mdc-button-disabled")`）。
  4. 点击按钮前调用 `turnGate.notifyExtensionSubmission()`；若按钮不可得且非禁用，超时后按平台派发 `Ctrl+Enter`（Win/Linux）或 `Cmd+Enter`（Mac）。

### 6.6 Fail-Closed 轮次门禁（`content/turn-gate.ts`）

核心状态变量：
- `armed: boolean`（默认 `false`）
- `sessionGeneration: number`（每次会话切换或作废自增）
- `historicalNodes: WeakSet<Element>`（已冻结历史 `<pre>` / 卡片节点）
- `claimedInTurn: Set<string>`（本轮已占位 `${toolName}:${callId}:${contentSig}`）
- `landingOrigin` / `migratedTurnOrigin`（跟踪 `/app/apps` → `/apps/<id>` 首轮迁移）

状态转移约束：
1. **初始化与路由切换**：立即将当前 DOM 内所有 `pre, code, .localmcp-card` 纳入 `historicalNodes`，重置 `armed = false`、`sessionGeneration++`、`claimedInTurn.clear()`。
2. **武装触发条件（仅以下三类）**：
   - `window` 捕获阶段 `keydown`：`Enter` 且单主修饰键 `(ctrlKey !== metaKey)`、非 `shiftKey/altKey`、非 IME 组字（`!e.isComposing && e.keyCode !== 229`），且事件目标在 Build 输入框内、不在 `.monaco-editor` 内。
   - `window` 捕获阶段 `click`：点击 Build 表单内可用的非 Stop 发送按钮。
   - 扩展自动提交显式调用 `notifyExtensionSubmission()`。
3. **首轮迁移放行条件（`/app/apps` → `/apps/<id>`）**：
   - 仅当 `armed === true`、原路径为 Landing、目标路径为 Concrete、不是用户主动点击导航链接引发的跳转，且目标工作区不含多轮历史气泡或未匹配提交文案的旧气泡时，才保留 `armed = true` 与 `sessionGeneration` 不变。
   - 提交文本匹配需兼容 Markdown `<hr>` 渲染与 `<br>` 换行差异。
4. **手动执行与自动执行互斥**：
   - 用户点击卡片 **Run** 按钮时，立即调用 `claimManualExecution(card, key)` 占用 `claimedInTurn` 并取消该卡片排队的自动执行定时器，防止重挂载或定时器触发二次执行。
5. **在途调用防串台**：
   - 发起 `CALL_TOOL` 前记录 `originHref` 与 `originSessionGen`。
   - 收到 `TOOL_RESULT` 时校验 `isSameSession(originHref, originSessionGen)`：若已切换 App 或离开路由，仅将结果显示在原卡片（若仍挂载），**严禁写入当前页面输入框或自动发送**。

### 6.7 Input Chips 与审批策略

- **Input Chips（`input-chips.ts`）**：
  - 挂在输入框容器顶部，显示类型胶囊（`LocalMCP 指令`、`工具结果 #1`），支持单个移除与点击预览。
  - 在 `window` 捕获阶段拦截 `Ctrl/Cmd+Enter` 与发送按钮点击，若存在待发送 Chip，则先将 Chip 文本与用户手打文本以 `\n\n` 合并进输入框再放行原事件。
- **工具审批矩阵（结合 `local-mcp` 现有工具注解）**：
  - `autoExecutePolicy === "off"`：所有工具均仅渲染卡片，需用户手动点 **Run**。
  - `autoExecutePolicy === "readonly"`（**默认推荐**）：
    - 当 `tool.annotations?.readOnlyHint === true`（或本地元工具 `get_tool_schema`）时自动执行。
    - 写文件、命令执行、桌面操控、Agent 派发等非只读工具停留在「待确认」态，卡片高亮展示工具名与关键参数摘要（如文件路径、命令内容），用户点 **Run** 才执行。
  - `autoExecutePolicy === "all"`：本轮门禁通过的所有启用工具自动执行（仍然受 `local-mcp` 服务端自身的 `ALLOW_WRITES` / `ALLOW_EXEC` / `CONTROL_PIN` / 路径白名单硬边界约束）。

### 6.8 内联卡片与控制条 UI 规范
- 视觉上优先读取 AI Studio 宿主 CSS 变量（`--color-surface-container`、`--color-on-surface`、`--color-outline-variant`、`--color-primary`），同时保留 LocalMCP 机能风格状态点（深色暖金 `#dfb053` / 浅色高对比），全部可见文字 `>= 13px`（遵循 `docs/DESIGN.md` 字号底线）。
- 卡片采用 Shadow DOM 或带 `.localmcp-*` 专属前缀样式隔离，避免污染或被 AI Studio Angular Material 样式冲毁。
- 标题与按钮直白自解释（如 `Run`、`Cancel`、`Insert Result`、`Inject Tools`），不堆砌冗余副文。

---

## 7. `local-mcp` 服务端与桌面端侧的最小改动规格

### 7.1 服务端：兼容扩展回环请求的 `Sec-Fetch-Site`（必需，约 15 行代码）

**问题根因（实测 F6）**：
当前 `src/core/auth.js` L231–245 与 `src/server.js` L295 中，只要请求带 `sec-fetch-site: cross-site`，即使 `Origin` 是 `chrome-extension://<id>` 或带了合法 `secretKey`，本机回环请求也会直接返回 `403`。在不同 Chromium / Edge 版本下，扩展请求 `http://127.0.0.1` 时该头行为存在差异。

**精确改动方案**：
1. 在 `src/core/auth.js` 新增辅助判断：
   ```js
   function isBrowserExtensionOrigin(req) {
     const origin = String(req.headers.origin || "").trim().toLowerCase();
     return /^(?:chrome-extension|moz-extension|extension):\/\/[a-z0-9._-]+$/i.test(origin);
   }
   ```
2. 调整 `hasCrossSiteWebOrigin(req)`（`src/core/auth.js` L231）：
   - 当 `isBrowserExtensionOrigin(req)` 为 `true` 时，返回 `false`（因为 `chrome-extension://` Origin 不可由普通网页伪造，且必须经用户安装扩展并授予 `host_permissions`）。
   - 普通 `https?://` 跨站网页请求（无论是否携带 `sec-fetch-site: cross-site`）维持原有 `return true` 拦截逻辑不变。
3. 调整 `src/server.js` L295：
   - 将本机 `sec-fetch-site: cross-site` 拦截改为复用 `auth.hasCrossSiteWebOrigin(req)`，避免两处规则漂移。
4. **安全不变量校验**：
   - 任何来自 `https://evil.example` 的本机请求（含 `fetch` / `form` / `no-cors`）仍然 `403`。
   - 任何缺少 `Origin` 但 `sec-fetch-site: cross-site` 的浏览器请求仍然 `403`。
   - 若用户处于 `quickTunnel` 或公网隧道模式，仍严格要求有效 `secretKey`。

### 7.2 桌面端联动（可选 Phase 3，非阻塞）
- 在 `src/ui/copy.js` 三语（`zh` / `en` / `ja`）补充「AI Studio 浏览器扩展」接入卡片词条。
- 在桌面端 `01 接入` 面板增加一条紧凑接入项：展示当前推荐端点（本机 `http://127.0.0.1:<port>/mcp` 或隧道 URL）与一键复制配对 JSON（`{ endpoint, secretKey }`），扩展 Popup 支持粘贴一键填入。

---

## 8. 测试与验收方案

### 8.1 `local-mcp` 服务端回归测试（`scripts/backend.test.js`）
新增 4 个用例验证 §7.1 安全边界：
1. 本机回环 + `Origin: chrome-extension://<id>` + `Sec-Fetch-Site: cross-site` 在 `CONNECTION_MODE=local` 与隧道模式下均正常访问 `/health` 与 `/mcp`。
2. 本机回环 + `Origin: https://evil.example` + `Sec-Fetch-Site: cross-site` 仍返回 `403`。
3. 无 `Origin` + `Sec-Fetch-Site: cross-site` 的本机请求仍返回 `403`。
4. 带 `X-LocalMCP-Caller: aistudio-bridge` 的 `tools/call` 正确写入审计日志 `caller` 字段。

### 8.2 扩展单元测试（`browser-extension/tests/*.test.ts`）
使用 Node 内置 `node:test` 或 Vitest 覆盖纯逻辑层：
1. `protocol-jsonl.test.ts`：单调用、多调用、嵌套 JSON 对象/数组参数、中文与换行转义、`jsonlCopy code` / `json复制代码` 脏前缀剥离、未闭合流式块、非法 JSON 行容错。
2. `instructions.test.ts`：精简模式与全量模式输出、`disabledTools` 过滤、`initialize.result.instructions` 拼装、本地 `get_tool_schema` 精确返回目标 Schema 与未知工具提示。
3. `turn-gate.test.ts`：历史 DOM 冻结、IME 组字不误触发武装、`/app/apps` → `/apps/<id>` 合法迁移保活、用户点击历史 App 立即失效、`claim` 去重、手动 Run 抢占自动执行。

### 8.3 Playwright 无头 DOM 回归测试（`browser-extension/tests/dom/aistudio-apps.spec.ts`）
构造贴近真实 AI Studio Build 的 Angular 风格 DOM 夹具（含 `ms-applet-generator-form`、`ms-code-assistant-chat`、`.monaco-editor textarea.inputarea`、Stop 按钮、SPA `pushState`），验证：
1. 文本注入绝不写入 `.monaco-editor`。
2. `Ctrl+Enter` / `Cmd+Enter` 在捕获阶段先合并 Input Chips 再放行提交。
3. Stop 按钮可见期间暂停回填发送，消失后自动发送。
4. 页面已有历史 `<pre>` 调用块时不自动执行；用户提交后新渲染的只读工具块自动执行，写工具块停在待确认态。
5. 调用进行中切换 App 路由时，延迟返回的 `TOOL_RESULT` 不污染新 App 输入框。

### 8.4 真机端到端验收清单
在 Chrome 加载 `browser-extension/dist` 并打开真实 `https://aistudio.google.com/app/apps`：
- [ ] 本机启动 `local-mcp` 后，Popup 3 秒内自动探测到 `LocalMCP` 在线并列出工具数量。
- [ ] 点击注入指令后，Input Chip 正确挂在输入框上方，不遮挡原生按钮。
- [ ] 输入「请读取当前工作区目录并说明项目结构」，按 `Ctrl+Enter` 提交，首页跳转 `/apps/<id>` 后卡片正常渲染，只读工具自动执行并自动回填结果。
- [ ] 请求模型执行写文件工具时，卡片停在待确认态，点击 **Run** 后成功落盘且无二次重复执行。
- [ ] 刷新页面后，对话里的历史工具卡片全部显示为历史态，零自动触发。
- [ ] 在 LocalMCP 桌面端切换工具权限或修改 `GUIDE.md` 后，扩展收到 `list_changed` 自动更新工具集。

---

## 9. 分阶段实施路线与开发门禁

遵循分层生长原则，先跑通最小闭环再叠加自动化能力：

### Phase 1：最小端到端闭环（MVP）
- 改动 `src/core/auth.js`、`src/server.js` 并补齐 `scripts/backend.test.js` 扩展回环用例。
- 搭建 `browser-extension/` MV3 骨架、Background `McpBridge`（`/health` + `StreamableHTTPClientTransport` + `Port` 保活）、Popup 基础配置。
- 实现 Build 路由基础适配（`aistudio-apps.ts`）、`protocol-jsonl.ts`、`instructions.ts` 与手动点 **Run** / **Insert Result** 的内联卡片。
- **阶段验收**：在真实 AI Studio Build 上完整跑通「注入指令 → 模型输出调用 → 手动点 Run → 本机 LocalMCP 执行 → 结果填回输入框」。

### Phase 2：自动闭环与安全门禁
- 实现 `turn-gate.ts`（Fail-Closed 历史冻结、首轮 `/app/apps` → `/apps/<id>` 迁移校验、轮次去重、手动抢占）。
- 实现 `input-chips.ts`、Stop 按钮空闲等待、`readonly` 分级自动执行与自动提交、用户 `<function_result>` 气泡折叠。
- 补齐单元测试与 Playwright 无头 DOM 回归套件。

### Phase 3：完善生态体验
- 新增 `adapters/aistudio-playground.ts` 兼容 `/prompts/*` 路由。
- 补齐 Background SSE `notifications/tools/list_changed` 热刷新与公网隧道 `optional_host_permissions` 授权流。
- 可选在 LocalMCP 桌面端 `01 接入` 页增加 AI Studio 扩展一键配对复制卡片（同步更新 `src/ui/copy.js` 三语文案与 `npm run desktop:ui`）。

### 合并前门禁（遵守 `AGENTS.md`）
- 功能开发在独立 Git Worktree（如 `../local-mcp-wt-aistudio-bridge`，分支 `feat/aistudio-bridge`）中完成。
- 合并回 `main` 前必须全部通过：
  1. `npm run check`（全仓语法、资源完整性与直链校验）
  2. `npm test`（`local-mcp` 全部后端与 CLI 测试）
  3. `npm --prefix browser-extension run build` 与 `npm --prefix browser-extension test`
  4. 核验 `package.json` 生产 `dependencies` 无新增、安装包与 npm CLI 包白名单不受影响。
