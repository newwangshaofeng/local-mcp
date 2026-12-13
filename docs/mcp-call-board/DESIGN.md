# LocalMCP 调用看板设计文档

> 状态：P1 只读看板已实现（2026-12-13，分支 `feat/mcp-call-board`）；§8 按默认值落地：切组阈值 90 秒（`gapMs` 可调）、摘要默认开可关（`AUDIT_CALL_SUMMARIES` / 看板「记录摘要」开关）、只看今天（内存 2000 条 + `actions.jsonl`）、入口在 `04 智能体` 下与任务看板并列
> 原型：`prototype.html`（同目录，浏览器直接打开，可交互，Mock 数据）
> 目标仓库：`D:\workspace\local-mcp`（main @ `1645459`，实现时按 AGENTS.md 开独立 worktree）

## 1. 背景与目标

Gemini / Claude / Quick / Muse 等外部 AI 客户端通过 LocalMCP 调用本机工具时，一条提示词往往触发多轮 MCP 调用（读文件 → 跑命令 → 看结果 → 再改代码 → 再跑测试……）。现在用户只能在客户端里逐条点「允许」，事后想复盘「这条提示词到底让 AI 在我电脑上做了什么、每轮结果如何」，只能去日志页翻 `actions.jsonl` 的扁平记录，看不出轮次与因果。

本设计在桌面端新增「调用看板」页面（`04 智能体` 下与「任务看板」并列的子入口），目标：

- **按提示词追踪**：左栏是提示词会话列表，中间按「第 N 轮」展开每次工具调用的参数摘要与结果摘要，右栏是单次调用详情。
- **状态看板**：与任务看板一致的四列视图（等待授权/待发起、执行中、已完成、失败），卡片标注来自哪条提示词。
- **实时刷新**：调用开始/结束即推送到看板，长命令（clippy、构建）能看到已运行时长与输出尾巴。
- **可审计**：每次调用能定位到客户端（caller）、会话、工作目录、鉴权方式；参数与结果只存脱敏摘要。

非目标：

- 不替代任务看板：任务看板看的是 `agent_dispatch` 派出去的 agent 任务，调用看板看的是外部客户端打进来的 MCP 工具调用，两者互链（`agent_dispatch` 调用卡可跳转对应任务）。
- 不在看板上做授权批准：图 1 那种「要允许 Gemini 使用 run_shell 吗」是 Gemini 客户端侧的弹窗，服务端在用户批准前根本收不到调用，看板无法代批（见 §3 的诚实边界）。
- 不存完整参数/结果原文作为默认行为（见 §6 隐私）。

## 2. 现状盘点（结合现有代码）

| 能力 | 现状 | 位置 |
|---|---|---|
| 统一调用入口 | 所有工具经 `callTool(request, authContext)` 分发，天然的埋点位置 | `src/tools/registry.js:207` |
| 调用审计 | 每次调用结束写一条：`time/tool/ok/authKind/durationMs/caller`（+ `batch_files` 计数摘要），落 `actions.jsonl`（有界轮转），内存保留 200 条 | `src/core/audit.js`、`registry.js:228/238` |
| 实时推送 | audit 已有 SSE 客户端集合，日志页通过 `api.onAuditEvent` 实时刷新 | `audit.js` `addSseClient`、`desktop/renderer-src/App.jsx:2305` |
| 调用方身份 | `resolveCaller` 已能给出 `clientName:sessionId`（initialize 的 clientInfo / `X-LocalMCP-Caller` 头 / OAuth），审计里存为 `caller` | `src/core/auth.js:317-396` |
| 看板 UI 模式 | 任务看板已有五列、搜索/引擎/状态/项目筛选、详情抽屉、进度块、ZENITH 视觉（`#f5f4f1` 底、`#e0ac42` 金、Chakra Petch、≥13px） | `desktop/renderer-src/components/TaskBoard.jsx`、`src/ui/task-board.js` |
| 导航 | `01–08` 八栏固定，任务看板是 `04 智能体` 下的特殊子入口（`view==="tasks"`） | `App.jsx:2844-2945` |

**缺口**（本设计要补的）：

1. 审计只在调用**结束**后记录，没有「开始」事件，长命令执行中看板上是隐形的。
2. 审计不存参数与结果摘要，看板卡片无内容可展示（只有工具名和耗时）。
3. 没有「提示词组 / 轮次」概念，记录是扁平流水。
4. 内存只保留 200 条、文件有界轮转，跨天复盘不够；且 UI 接口只有日志页的 `getLogs`，没有结构化查询。

## 3. 核心问题：服务端看不到提示词，轮次怎么分

MCP 服务端只收到工具调用，收不到用户的提示词原文，也收不到模型「这一轮想了什么」。所以分组只能推断，设计上必须对用户诚实标注「推断」：

- **会话**：以 `caller`（`clientName:sessionId`）为键，同一客户端会话的调用归一组。身份解析已存在，不用新造。
- **提示词组**：同一会话内，相邻调用间隔超过阈值（默认 90 秒，可调）视为新的一条提示词；间隔内连续调用视为同一提示词的多轮。长命令本身耗时不计入间隔（用「上次结束 → 本次开始」算）。
- **轮次**：同一提示词组内，时间上重叠/紧贴（间隔 < 2 秒且前一调用未结束时发起）的调用视为同一轮并行调用；上一轮全部结束、间隔一小段（模型思考）后发起的下一批为下一轮。原型里第 1 轮的 `computer_status` + `run_shell` 并行即此规则。
- **标题**：由首个有信息量的调用推断（命令首段、文件路径、`agent_dispatch` 的 title），如「重跑 clippy + 单测…」；允许用户在看板上手动改名，改名只存本地。绝不假装这是提示词原文——详情里标注「标题为推断」。
- **等待授权**：客户端侧授权弹窗（图 1）服务端不可见。看板能显示的只有：会话已建立但长时间无调用到达时，状态标为「空闲（可能在等模型/授权）」；调用真正到达后才进入「执行中」。状态看板的「等待授权」列因此只放两类真实可见项：LocalMCP 自身权限策略拦截待确认的调用（若有）、以及 `agent_dispatch` 派生任务的 `input_required`（与任务看板联动）。

这套推断对典型场景（一条提示词连续跑几分钟、提示词之间隔几分钟）足够准；边界情况（用户中途插话、模型长思考 > 90 秒）会切错组，靠手动合并/拆分兜底（P2）。

## 4. 信息架构

```text
调用看板页（04 智能体 → 调用看板）
├── 标题行：[04 // CALLS] 调用看板 · N 次调用/M 个会话 | 视图切换（按提示词追踪/状态看板）| 实时刷新开关
├── 统计条：今日调用 / 成功率 / 平均耗时 / 等待授权·执行中 / 活跃会话
├── 筛选：搜索（工具/命令/路径）/ 客户端 / 工具 / 状态 / 工作目录
├── 视图一 · 按提示词追踪（三栏）
│   ├── 左：提示词会话列表（客户端、状态、推断标题、轮数/调用数/总耗时、工作目录）
│   ├── 中：选中会话的追踪时间线（提示词组头 → 第 N 轮 → 调用卡：工具、只读/写入/执行 chip、
│   │        状态、耗时、参数摘要、结果摘要/输出尾巴、长命令进度）
│   └── 右：调用详情抽屉（caller/会话/轮次/目录/鉴权、参数脱敏摘要、结果摘要、复制原始 JSON、跳日志页）
└── 视图二 · 状态看板（四列：等待授权/待发起、执行中、已完成、失败；卡片标注来源提示词）
```

视觉沿用 ZENITH：暖白网格底、黑色选中态、暖金 `#e0ac42` 强调、斜纹列头、`[04 // CALLS]` 编号标签、字号 ≥13px，与任务看板同族。原型 `prototype.html` 已按此实现三栏 + 四列两种视图，Mock 数据取自真实场景（Gemini 跑 clippy 派 Droid 构建、Muse 清理 worktree、Quick 实现 batch_files）。

**工具专属结果渲染**（卡片结果摘要按工具类型定制，而不是一律贴 JSON）：

| 工具 | 参数摘要 | 结果摘要 |
|---|---|---|
| `run_shell` / `run_powershell` / `run_command` | 命令（截断 200 字）+ cwd | exit code + stdout/stderr 尾 5 行 |
| `read_file` / `list_directory` / `search_files` | 路径 / pattern | 字节数 / 条目数 / 命中数 |
| `write_file` / `edit_file` / `apply_patch` | 路径 | ±行数，可展开 diff（复用 `/ui` 的 diff 渲染） |
| `batch_files` | 操作计数（已有 auditSummary） | 成功/失败/跳过计数 |
| `agent_dispatch` | target/engine/title | task_id，卡片可跳转任务看板对应任务 |
| `take_screenshot` / `desktop_*` | 动作类型 | 缩略图（复用 media-preview） |
| 其他 | 参数 JSON 截断 | 结果文本截断 |

## 5. 数据与接口设计

### 5.1 事件模型（在现有 audit 上扩展，不另起炉灶）

`registry.js` 的 `callTool` 在现有结束审计之外，新增开始事件；审计记录扩展字段（白名单式，与 `sanitizeBatchSummary` 同一风格）：

```jsonc
{
  "id": "call_…",            // 新增：单次调用 ID，开始/结束事件共用
  "phase": "start" | "end",  // 新增
  "time": "ISO", "tool": "run_shell", "ok": true,
  "authKind": "secret-key", "durationMs": 1234,
  "caller": "gemini:sess-…", // 已有
  "argsSummary": "cargo clippy …",   // 新增：脱敏截断，见 §6
  "resultSummary": "exit 0 · …",     // 新增：按工具类型生成
  "cwd": "D:\\workspace\\…"           // 新增：能从参数推断时才有
}
```

提示词组与轮次**不在写入时定死**，由查询层按 §3 规则对事件流分组计算（阈值可调、规则可演进，不污染原始记录）。

### 5.2 存储

- 短期：扩展现有内存环（200 → 2000 条）+ `actions.jsonl`，看板默认看今天，够用且零迁移。
- 中期（P2）：独立 `calls.jsonl` 按天轮转保留 7 天，或复用 `src/ui/ui-db.js` 落 SQLite；参数/结果摘要有体积上限（单条 ≤ 2 KB），量级可控。

### 5.3 接口（`src/ui/api.js` 新增，与 `/api/ui/tasks` 同风格）

- `GET /api/ui/calls?client=&tool=&status=&q=&since=` → 提示词组列表（含轮次与调用摘要），服务端完成分组。
- `GET /api/ui/calls/:id` → 单次调用详情。
- 实时：复用现有 SSE 通道（`broadcastSse` / audit SSE），新增 `call_start` / `call_end` 事件，前端增量更新，不轮询。

### 5.4 前端

- 新增 `desktop/renderer-src/components/CallBoard.jsx`，结构对标 `TaskBoard.jsx`（筛选状态、详情抽屉、自动刷新开关、空状态）。
- `App.jsx` 在任务看板子入口下加「调用看板」（`view==="calls"`），导航角标显示执行中/等待数。
- 文案先行：`src/ui/copy.js` 的 zh/en/ja 同步新增 `calls` 词条（AGENTS.md 准则）。
- `/ui` 远程工作台是否同步：P2 再议，接口已是 `/api/ui/*`，复用无障碍。

## 6. 隐私与安全

- 参数/结果摘要走**白名单 + 脱敏 + 截断**：密钥类字段（`secret-key`、token、password、Authorization）永不入摘要；命令与路径截断展示；文件内容不入摘要（只记路径与字节数/diff 行数）。
- 沿用 audit 现有哲学（`sanitizeBatchSummary` 只记计数不记路径）——新摘要是显式放宽，必须有开关：设置里可关闭「记录参数/结果摘要」，关闭后退化为现有审计字段。
- 看板数据只在本机桌面端展示，不经隧道外发；`/api/ui/calls` 走现有 UI 会话鉴权。

## 7. 实施计划

| 阶段 | 内容 | 主要文件 |
|---|---|---|
| P0 原型确认 | 本文档 + `prototype.html`，确认分组规则与布局 | `docs/mcp-call-board/` |
| P1 只读看板 | audit 扩展开始事件与摘要字段；分组查询接口；CallBoard 三栏 + 四列；SSE 实时 | `src/core/audit.js`、`src/tools/registry.js`、`src/ui/call-board.js`（新）、`src/ui/api.js`、`desktop/renderer-src/components/CallBoard.jsx`（新）、`App.jsx`、`src/ui/copy.js` |
| P2 增强 | 7 天持久化、手动改名/合并拆分提示词组、diff 与截图渲染、与任务看板互跳、`/ui` 同步 | 同上 + `src/ui/ui-db.js` |

验证门禁按 AGENTS.md：独立 worktree 开发，`npm run desktop:ui` + `npm run check` + `npm test` 全绿，新增 `scripts/tests/call-board.test.js` 覆盖分组规则（间隔切组、并行同轮、长命令不切组）与脱敏。

## 8. 待确认问题

1. 提示词组切分阈值 90 秒是否合适？（模型长思考、用户中途去点授权都会拉长间隔。）
2. 参数/结果摘要默认开还是默认关？（涉及隐私姿态，建议默认开但可关，摘要严格脱敏。）
3. 保留时长：只看今天（内存+现有 jsonl）还是要 7 天复盘？
4. 导航位置：`04 智能体` 下与任务看板并列（本设计），还是独立成栏？
