# 开发 Spec：任务看板任务卡片 Todo 进度展示

| 项 | 内容 |
| :--- | :--- |
| 需求来源 | 用户需求：任务看板（Task Board）任务卡片直观展示 Todo 任务进度（对应任务详情抽屉「执行计划」Todo 列表） |
| 目标 Worktree / 分支 | `D:\workspace\local-mcp-wt-todo-progress` / `feat/todo-progress`（从最新 `main` 切出，遵循 AGENTS.md §5 工作树隔离规范） |
| 版本 | v1（spec 草案，2026-12-12） |
| 设计依据 | `docs/task-board/DESIGN.md`（看板信息架构）、`docs/batch-files/SPEC.md`（Spec 文档风格） |
| 工作区约束 | 主工作树可能存在其他会话的未提交改动（`desktop/build/*`、`scripts/prefetch-release-bins.mjs`、`skills/localmcp-build/`、`package.json`），**严禁修改、暂存或回滚这些文件**；本特性在独立 Worktree 内实施，所有改动精准插入，禁止整文件覆盖 |

---

## 1. 背景与目标

任务看板已上线五列视图（排队中 / 执行中 / 等待授权 / 已完成 / 失败 · 已取消），但任务卡片上的 Todo 进度展示存在两个问题：一是信息量不足——只看得到 `0/5` 这样的数字和一条极简进度条，看不到当前正在执行的 Todo 项，也看不到清单明细；二是覆盖面不全——进度条只在「执行中且有当前动作」时才出现，任务一旦进入等待授权、完成、失败等状态，Todo 进度就整块消失。此外部分任务执行了多步工具调用后进度仍停留在 `0/5`，需要从数据链路上排查根因。

**目标**：

1. 任务卡片在所有列状态下（只要有 Todo 数据）都展示进度：`done/total` 徽标、进度条、百分比、当前 `in_progress` 条目、紧凑清单预览与展开/收起。
2. 后端把 plan（Todo）条目明细与当前进行中项完整传给卡片层，而不是只传 `{ done, total }`。
3. 修复 Todo 进度「停留在 0/5 或中途消失」的数据链路缺陷（`acp-runner.js` 对 `plan` / `plan_update` 的解析与覆盖逻辑）。
4. 三语文案同步、状态值归一化，详情抽屉「执行计划」与卡片进度共用同一套归一化结果。

**非目标（v1 不做）**：

- 不在看板上编辑 / 勾选 Todo 项（plan 是 agent → client 的单向通知，客户端无法回写）。
- 不渲染 ACP `plan_update` 的 `markdown` 型计划内容（v1 只消费 `items` 型清单；markdown 型仅做不破坏处理，见 §3.7）。
- 不为多个 `planId` 维护多清单视图（看板卡片只展示最近一条 items 清单；`planId` 维度留给后续版本）。
- 不改动看板列结构、筛选、分页与实时刷新机制（SSE 链路已可用，见 F10）。

---

## 2. 现状调研结论（代码事实与根因分析）

### 2.1 数据链路全景

```text
ACP 引擎 (droid/codex/claude/gemini…)
  │  session/update 通知（sessionUpdate: "plan" | "plan_update" | …）
  ▼
src/agents/acp-client.js  _handleAgentNotification (L744) → _applySessionUpdate (L761)
  │  维护 sessionState.plan（items 型才更新，L807–816）；把 update 原样抛给 runner
  ▼
src/agents/acp-runner.js  entry.onUpdate (L1082)
  │  kind === "plan" / "plan_update" (L1126–1152)：
  │  解析 entries → run.plan = entries（无条件覆盖）→ 本轮 plan item 原地替换/追加
  │  → _persistTimelineNow 落盘 <taskDir>/acp-events.json（items[] + 顶层 plan 字段，L864–878）
  ▼
src/ui/task-board.js
  │  queryBoardFromStore / getDetailFromStore → 读取 live timeline 或 acp-events.json
  │  buildTaskCard (L244)：progress = extractProgressFromTimeline(acpEvents)   ← 只剩 {done,total}
  │  buildExecutionTimeline (L317)：plan item → 步骤 planEntries（详情抽屉「执行计划」数据源）
  ▼
desktop/renderer-src/components/TaskBoard.jsx
  │  TaskCard (L200)：仅 isWorking && currentAction?.text 时渲染极简进度条 + done/total
  │  详情抽屉 (L1529)：planEntries 逐行 [status] content
  ▼
实时刷新：task_updated SSE → 150ms debounce → fetchBoard/fetchDetail (L711–729)  ✅ 链路已通
```

### 2.2 关键代码事实

| # | 事实 | 位置 | 对设计的影响 |
| :-- | :-- | :--- | :--- |
| F1 | `extractProgressFromTimeline` 只返回 `{ done, total }`：倒序找最新非空 `plan` item（回退顶层 `acpEvents.plan`），`done` 仅计 `completed`/`done` 两种状态，**丢弃 entries 明细与 in_progress 当前项** | `src/ui/task-board.js` L139–159 | 后端接口必须扩展（§3.3），且不能破坏既有字段 |
| F2 | `buildTaskCard` 对**所有列**都调用 `extractProgressFromTimeline`（L253），但 `currentAction` 仅在 `working`/`queued` 列计算（L252） | task-board.js L244–315 | 进度数据与当前动作是两条独立通道；进度展示不该绑定 currentAction |
| F3 | TaskCard 进度块渲染条件 `isWorking && task.currentAction?.text`：进度条与 `done/total` 内嵌在当前动作框底部 | TaskBoard.jsx L300–321 | `input_required` / `completed` / `failed` / 无 currentAction 时进度整块消失（RC2） |
| F4 | 详情抽屉「执行计划」来自 `buildExecutionTimeline` 的 `planEntries`（`{content, status}` 原始字符串），渲染 `[status] content`，状态未归一化未本地化 | task-board.js L388–410；TaskBoard.jsx L1529–1537 | 抽屉与卡片应共用同一套状态归一化（§3.6） |
| F5 | runner 解析：`plan` 取 `update.entries`（顶层），`plan_update` 取 `update.plan?.entries`（嵌套） | acp-runner.js L1126–1135 | 与 ACP v1 官方 schema **一致**（F6），解析方向没有反 |
| F6 | ACP v1 官方 schema：`plan` 事件 entries 在顶层；`plan_update` 携带 `plan: { type: "items"\|"markdown", planId, entries \| content }`，需客户端 initialize 时声明 `plan` 能力；**items 型每次必须整表重发含当前状态；空 entries 数组是合法清空；client MAY 隐藏空清单**；v1 PlanEntryStatus 仅 `pending`/`in_progress`/`completed`（v2 增 `cancelled`） | https://agentclientprotocol.com/protocol/v1/agent-plan | 归一化以 v1 三态为主、v2 `cancelled` 为扩展（§3.1）；「整表重发」语义决定 progress 永远取最新快照 |
| F7 | **runner 不校验 `plan_update` 的 `p.type === "items"`，而 acp-client 校验**（`if (p.type === "items" && …)`）：markdown 型 / 自定义型 / 畸形形状的 plan 事件在 runner 侧解析为 `entries = []` | acp-runner.js L1126–1135；acp-client.js L807–816 | 两层解析分歧：client 保留旧清单，runner 却覆盖为空（RC3 的代码侧根因） |
| F8 | `run.plan = entries` **无条件赋值**（含空数组），且本轮已有 plan item 会被原地替换为空 entries item → 已捕获清单在持久化 timeline 中被抹掉 | acp-runner.js L1135、L1143–1148 | 修复后：仅合法 items 快照可替换；非法形状不覆盖（§3.7） |
| F9 | plan item 每轮单条：`existingPlanIdx` 只在本轮范围内搜索（`i > run.turnStartIdx`）并原地替换；跨轮保留旧 plan item，倒序查找总能取到最新非空 | acp-runner.js L1136–1148 | 进度回退到旧轮快照是既有兜底行为，保留 |
| F10 | 前端实时链路已通：`task_updated` SSE → 150ms debounce → 静默刷新 board 与详情；自动刷新关闭时停留在快照 | TaskBoard.jsx L711–729 | 进度数据能到前端，展示层是唯一瓶颈；无需新增接口 |
| F11 | `src/ui/sessions/droid.js` 的 `parseDroidTodoEntries` 已有更宽的状态归一化词表（`completed\|done\|x` → completed；`in_progress\|in-progress\|active\|/` → in_progress；其余 → pending），但仅用于智能体会话页，看板未复用 | droid.js L93–180 | 归一化词表以其为基准扩展（§3.1），词表来源一致避免两套口径 |
| F12 | 测试锁定旧形状：`assert.deepEqual(waitingCard.progress, { done: 1, total: 2 })`；另有三语完整性 + `>=13px` 排版契约（禁 `text-xs` 与 `text-[Npx]`（N<13）） | scripts/tests/task-board.test.js L391、L443–462 | 扩展 progress 必须同步改断言（T4）；新 UI 自动受 13px 契约约束 |
| F13 | TaskCard 已有 `e.stopPropagation()` 先例（快速回答按钮组、删除按钮，onClick + onKeyDown 双阻断） | TaskBoard.jsx L331–332、L436–440 | 展开按钮照抄该模式，防误开右侧详情抽屉 |
| F14 | 卡片既有视觉令牌：暖金 `#e0ac42` / dark `#dfb053`（执行中强调），绿 `#1b8a5a` / dark `#3fb984`（完成），`destructive`（失败），`amber-600/400`（等待授权）；文字一律 `text-[13px]` + `font-mono` + `tabular-nums` | TaskBoard.jsx COLUMNS L57–63、StatusBadge L147–175 | 新区块复用同一批令牌，不新增色值（§4.5） |
| F15 | 列映射 `mapTaskToBoardColumn` 与终态集合 `TERMINAL_TASK_STATUSES`（`completed`/`failed`/`cancelled`） | task-board.js L76–90；store.js L22–28 | 终态卡片的进度展示规则以此为准（§3.5） |
| F16 | 离线磁盘快照 `listDiskBoardTasks` / `readDiskTaskDetail` 复用 `queryBoardFromStore` / `getDetailFromStore` | task-board.js L988–1010 | 后端改一处，离线快照路径自动生效，需回归验证 |
| F17 | `sanitizeSensitiveText` 脱敏（`secret-key`、`ANTIGRAVITY_CSRF_TOKEN`、`csrfToken` 三类正则）已是 timeline 全链路标配 | store.js L36–41；task-board.js L185、L199 | Todo 条目文案沿用同一脱敏（§6） |

### 2.3 根因分析：「进度停留 0/5 / 中途消失 / 展示缺失」

| ID | 根因 | 证据 | 结论 |
| :-- | :-- | :--- | :--- |
| RC1 | 后端把 entries 明细与 in_progress 当前项丢弃，只传 `{ done, total }` | F1 | 前端「看不到当前 Todo 项与清单明细」的直接原因；`extractCurrentActionFromTimeline` 的 plan 分支（L197–203）只在该 plan item 恰好是时间线最新条目时才命中，首个工具调用发生后即被 tool 分支抢占，**in_progress 的 Todo 文案在卡片上永远不可见** |
| RC2 | 前端渲染条件过窄：`isWorking && task.currentAction?.text` | F3 | 等待授权（很常见的中途状态）、已完成、失败、排队或无动作文本时进度整块消失 |
| RC3 | `plan_update` 解析未过滤 `type === "items"`，且空数组无条件覆盖 `run.plan` 并原地清空本轮 plan item | F7、F8 | markdown 型 / 畸形 plan 事件到达时：已捕获的 5 条清单被抹掉 → `extractProgressFromTimeline` 回退旧轮快照（陈旧计数）或为 null（进度块消失）→ 用户看到「多步工具调用后仍 0/5 或进度突然没了」的**代码侧根因** |
| RC4 | agent 侧只发一次初始 plan（状态全 `pending`）且不再整表重发 | F6（v1 用 SHOULD 而非 MUST 描述整表重发） | **数据侧根因**：部分引擎（尤其第三方 ACP 适配器）不遵守 SHOULD。此时 0/5 是数据的真实状态，看板只能如实展示并用 currentAction（工具/思考摘要）补充语境，不得伪造 done 数；修复 RC3 + 展示 RC1/RC2 后至少能看清「计划是什么、卡在哪一条」 |
| RC5 | 测试 `deepEqual` 锁死 `{ done, total }` 形状 | F12 | 扩展结构必须同步更新断言，否则 `npm test` 直接红 |

---

## 3. 数据模型与后端接口变更（`src/ui/task-board.js` + `src/agents/acp-runner.js`）

### 3.1 Todo 状态归一化（单一词表，导出供测试复用）

新增导出 `normalizeTodoStatus(raw)`，词表以 F11 的 droid 归一化为基准，补充 ACP v1/v2 与常见变体：

| 原始值（trim + lowercase 后匹配） | 归一化结果 |
| :-- | :-- |
| `completed` `done` `x` | `"completed"` |
| `in_progress` `in-progress` `running` `active` `/` | `"in_progress"` |
| `pending` `todo` `planned` `queued` | `"pending"` |
| `cancelled` `canceled` `skipped` | `"cancelled"` |
| 其他（含空、未知、`_` 前缀自定义值） | `"pending"` |

新增导出 `normalizePlanEntries(rawEntries)`：逐条 `{ content, status }` → `{ index, content, status }`；`content` 取 `e?.content || e?.title || e?.step || e?.text`（与 droid.js L116 字段优先级一致），`sanitizeSensitiveText` 后 `slice(0, 120)`（与 currentAction 的 120 字符上限对齐，F17）；空文本条目直接丢弃（不占 index）；status 过 `normalizeTodoStatus`。

### 3.2 `task.progress` 扩展结构

`buildTaskCard` 返回的 `progress` 从 `{ done, total }` 扩展为：

```jsonc
{
  "done": 2,            // status === "completed" 的条数（cancelled 不计入 done）
  "total": 5,           // 归一化后全部条数（含 cancelled，如实反映清单规模）
  "percent": 40,        // Math.round(done / total * 100)，total > 0 时有效
  "current": {           // 首个 status === "in_progress" 的条目；无则为 null
    "index": 2,          // 在 entries 中的下标（0 基）
    "content": "正在重构 acp-runner.js 的 plan 解析"   // 已脱敏 + 截断 120
  },
  "entries": [           // 归一化清单（截断后，见 §3.4）
    { "index": 0, "content": "调研现有代码", "status": "completed" },
    { "index": 1, "content": "编写修复方案", "status": "completed" },
    { "index": 2, "content": "正在重构 acp-runner.js 的 plan 解析", "status": "in_progress" },
    { "index": 3, "content": "补充单元测试", "status": "pending" }
  ],
  "entriesTruncated": 1  // 因截断未包含进 entries 的条数（total - entries.length），0 省略
}
```

兼容性约束：`done` / `total` 字段名与语义不变（既有 `pct` 计算 TaskBoard.jsx L226–229 继续工作）；无 plan 数据时 `progress === null` 不变（前端隐藏区块）。

### 3.3 `extractProgressFromTimeline` 重写

```js
export function extractProgressFromTimeline(acpEvents) {
  // 1. 倒序找最新 entries 非空的 plan item（既有逻辑保留，F1/F9）；
  //    找不到再回退顶层 acpEvents.plan（Array.isArray && length > 0）。
  // 2. normalizePlanEntries(entries) → 归一化列表（无有效条目 → return null，保持空态）
  // 3. done = count(status === "completed")；total = entries.length
  // 4. current = first(status === "in_progress") ? { index, content } : null
  // 5. percent = total > 0 ? Math.round(done / total * 100) : 0
  // 6. 截断（§3.4）→ { done, total, percent, current, entries, entriesTruncated? }
}
```

导出该函数（当前为模块私有），便于单测直接覆盖；`buildTaskCard` 内唯一调用点签名不变。

### 3.4 条目上限与截断策略（payload 控制）

| 常量 | 值 | 说明 |
| :-- | :-- | :-- |
| `PROGRESS_CARD_MAX_ENTRIES` | 12 | 非终态卡（`queued` / `working` / `input_required`）entries 上限 |
| `PROGRESS_CARD_TERMINAL_ENTRIES` | 3 | 终态卡（`completed` / `failed` / `cancelled`）entries 上限 |
| 单条 `content` | ≤ 120 字符 | §3.1 归一化时截断 |

- 截断取**前 N 条**（不取窗口）：`current` 是独立字段永远可见，不需要靠 entries 携带；`entriesTruncated = total - N` 由前端渲染 `+{n}` 提示行。
- 终态卡收紧到 3 条的原因：看板单次最多扫描 `MAX_TASK_SCAN = 500` 个任务（task-board.js L10），每个终态卡带 12 条 × 120 字符会显著膨胀 `/api/ui/tasks` 响应；终态卡默认只显示汇总，完整清单在详情抽屉（`getTaskDetail` 不受此限制）。
- `buildTaskCard` 按 `TERMINAL_TASK_STATUSES.has(task.status)` 选择上限（F15）。

### 3.5 各列状态下的进度计算与兜底规则

| 任务状态（列） | progress 计算 | 兜底规则 |
| :-- | :-- | :-- |
| `queued` | 最新 plan 快照（任务可能复用会话续跑，已有历史 plan） | 无 plan → `null`，区块隐藏 |
| `working` | 最新 plan 快照 | 同上；进度不依赖 `currentAction`（RC2 修复点） |
| `input_required` | 最新 plan 快照（等待授权期间冻结在断点值） | 授权通过后 agent 整表重发，SSE 自然推进 |
| `completed` | 最新 plan 快照，**如实显示**（agent 未发终态 plan 时可能是 3/5，不伪造 100%） | 卡片以 `resultSummary` 为主、进度为辅（§4.2 弱化样式）；完整终态清单看抽屉 |
| `failed` / `cancelled` | 最新 plan 快照（停在断点） | `current` 条目保留展示（标示中断位置），用弱化样式 |

### 3.6 `buildExecutionTimeline`（详情抽屉）同步归一化

plan 分支（L388–410）的 `entries` 改用 `normalizePlanEntries`（去掉重复的 map 逻辑），`planEntries` 的 `status` 变为四态归一化值；`done` 计数、`target`（`done/total`）、`outputPreview` 文本格式不变。抽屉渲染端（TaskBoard.jsx L1529–1537）把 `[status]` 裸字符串换成状态图标 + `title` 本地化标签（§4.6），数据侧零新增字段。

### 3.7 `src/agents/acp-runner.js` plan 事件解析修复（RC3）

`kind === "plan" || kind === "plan_update"` 分支（L1126–1152）改为：

```js
if (kind === "plan" || kind === "plan_update") {
  let entries = null;
  if (kind === "plan" && Array.isArray(update.entries)) {
    entries = update.entries;                       // v1 顶层形状，合法
  } else if (kind === "plan_update" && update.plan && typeof update.plan === "object") {
    const p = update.plan;
    const isItems = p.type === "items" || (p.type === undefined && Array.isArray(p.entries));
    if (isItems && Array.isArray(p.entries)) {
      entries = p.entries;                           // items 型快照（含合法的空数组清空）
    }
  }
  if (entries === null) {
    // markdown / 自定义 / 畸形形状：与 acp-client._applySessionUpdate 的 type 过滤对齐，
    // 保留已捕获清单，不覆盖 run.plan、不落盘空 plan item。
    return;
  }
  run.plan = entries;
  // ……以下原地替换 / 追加 plan item 的既有逻辑不变（L1136–1150）
}
```

修复语义表：

| 事件 | 修复前 | 修复后 |
| :-- | :--- | :--- |
| `plan`，`update.entries` 为数组（含空数组） | 覆盖 | 覆盖（不变；空数组按 v1 是合法清空） |
| `plan`，`update.entries` 缺失 / 非数组 | **覆盖为 `[]`，抹掉本轮清单** | 忽略，保留旧清单 |
| `plan_update`，`plan.type === "items"` | 覆盖 | 覆盖（不变） |
| `plan_update`，`plan.type === "markdown"` / 自定义型 | **解析为 `[]` 并覆盖，抹掉 items 清单** | 忽略，保留旧清单（v1 不展示 markdown 计划，非目标） |
| `plan_update`，`plan` 缺失 / 畸形 | **覆盖为 `[]`** | 忽略 |

> 该修复与 acp-client 的会话状态层（L807–816）行为对齐：会话页与看板从此不再对同一事件产生两种状态。`plan_removed`（L817–818 仅 client 处理）维持现状不动。

### 3.8 离线快照与响应体积影响评估

- 离线路径（F16）：`listDiskBoardTasks` / `readDiskTaskDetail` 复用同一构建函数，自动获得新结构，无需单独改动，仅需回归测试。
- 响应体积：非终态卡 ≤ 12 条 × ~140B ≈ 1.7KB / 卡，终态卡 ≤ 3 条 ≈ 0.4KB / 卡；典型看板（< 20 个活跃任务 + 40 个终态卡）增量 < 50KB，可接受。病态上限（500 全活跃）不在现实范围。

---

## 4. 前端任务卡片 UI 与交互设计（`desktop/renderer-src/components/TaskBoard.jsx`）

### 4.1 区块布局与信息层级

现有「当前动作框」（L300–321）保留动作行（`Loader2` + 文本），**移除其内嵌的进度条与 `done/total`**；紧随其后新增独立的 Todo 进度区块：

```text
┌─ 卡片 ────────────────────────────────────────────┐
│ [droid] #a1b2c3d4                       ● 12s     │  顶栏（不变）
│ 修复任务看板 Todo 进度展示                          │  标题（不变）
│ 📂 local-mcp   [Amazon Quick]                       │  项目 + 来源（不变）
│ ⟳ 正在读取 acp-runner.js 搜索 plan 解析逻辑…        │  当前动作框（保留，去内嵌进度）
│ ┌───────────────────────────────────────────┐    │
│ │ ☑ 执行计划                      2/5 · 40%  │ ①  │  头行：ListChecks + 标题 + 徽标
│ │ ▓▓▓▓▓▓▓▓░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░  │ ②  │  进度条 h-1.5
│ │ ⟳ 正在重构 acp-runner.js 的 plan 解析      │ ③  │  当前项（金色高亮，仅非终态卡）
│ │ ✓ 调研现有代码与 ACP 官方 schema          │ ④  │  预览行 1（完成 → 绿 Check）
│ │ ○ 补充单元测试                            │ ⑤  │  预览行 2（待办 → muted Circle）
│ │              [ 展开全部 5 项  ⌄ ]          │ ⑥  │  展开按钮（stopPropagation）
│ └───────────────────────────────────────────┘    │
│ （等待授权卡：琥珀色授权块 … 现有交互不变）            │
└───────────────────────────────────────────────────┘
```

行规则：③ 仅当 `progress.current` 存在且列允许时渲染；④⑤ 为 `progress.entries` 中从 `current` 起的最多 2 条未完成预览（不足则向前取已完成条目）；`total ≤ 3 && entriesTruncated === 0` 时省略 ⑥。

### 4.2 各列状态展示规则与高度控制

| 列 | 徽标 + 百分比 | 进度条 | 当前项行 ③ | 预览行 ④⑤ | 展开按钮 ⑥ | 备注 |
| :-- | :-- | :-- | :-- | :--- | :--- | :--- |
| 排队中 | ✓ | 暖金静态 | ✓（如有 current） | 最多 2 条 | ✓ | 复用会话的历史 plan |
| 执行中 | ✓ | 暖金 `#e0ac42` / dark `#dfb053` + `transition-all` | ✓ 金色高亮 + 旋转图标 | 最多 2 条 | ✓ | 主场景 |
| 等待授权 | ✓ | 暖金静态（冻结断点） | ✓ | **默认不渲染**（授权块优先，防卡片过高） | ✓ | 展开后才出现清单行 |
| 已完成 | ✓ | 绿 `#1b8a5a` / dark `#3fb984`，按实际 `percent` | ✗ | 最多 2 条（已完成样式） | ✓（后端仅 3 条 + `+N`） | `resultSummary` 仍为主信息 |
| 失败 / 已取消 | ✓ | `muted`（`bg-muted-foreground/50`，不再增长） | ✓ 弱化（`text-muted-foreground` + `Square` 停止图标） | 默认不渲染 | ✓（仅 3 条 + `+N`） | `errorSummary` 仍为主信息 |

高度控制（防单卡撑爆列滚动）：

1. 折叠态最多渲染 ③④⑤ 三行 entry，区块总高度 ≤ 约 6 行文本。
2. 展开态清单容器 `max-h-44 overflow-y-auto`（约 6 行可见，内部滚动），卡片本体不无限增高。
3. 折叠态 entry 行 `truncate`（单行 + `title` 悬停全文）；展开态 `line-clamp-2`。
4. `progress === null || total === 0` → 整块不渲染（现状空态保持）。

### 4.3 展开 / 收起交互与防误触

- 展开状态用 `TaskCard` 内部 `useState`（`key={task.taskId}` 稳定，卡片跨列迁移时重挂载自动收起，符合「列变化重置临时态」直觉）。
- 展开按钮 `onClick` 与 `onKeyDown` 均先 `e.stopPropagation()`（照抄 F13 删除按钮模式），**不得**冒泡触发卡片根节点的 `onSelect`（打开右侧详情抽屉）。
- 区块其余区域保持可点击冒泡（整卡可点开抽屉的既有行为不变）；清单行本身纯展示、无独立交互。
- 展开后按钮文案切换为「收起清单」+ `ChevronDown`；未展开为「展开全部 {n} 项」+ `ChevronRight`；`entriesTruncated > 0` 时清单底部渲染 `+{n} 项` 提示行。
- 可达性：区块 `role="group"` + `aria-label={progressAria}`；展开按钮 `aria-expanded`；状态不只靠颜色区分（每行都有图标 + `title` 文字标签）。

### 4.4 状态图标映射（区块内统一）

| 归一化 status | 图标（Lucide，`ICON_SIZE.xs`） | 颜色 |
| :-- | :--- | :--- |
| `completed` | `Check` | `text-[#1b8a5a] dark:text-[#3fb984]` |
| `in_progress` | `Loader2` + `animate-spin`（终态卡用 `Square`） | `text-[#b8821e] dark:text-[#dfb053]` |
| `pending` | `Circle` | `text-muted-foreground` |
| `cancelled` | `XCircle` | `text-destructive`，文字加 `line-through` |

### 4.5 视觉令牌与字号（严格遵循 ZENITH / ECLIPSE）

- 复用 F14 既有令牌，**不新增色值**：区块容器 `rounded-[2px] border border-border bg-muted/35 px-2 py-1.5`（与当前动作框同款）；进度条轨道 `bg-foreground/12`、`h-1.5`、`rounded-[1px]`；徽标与百分比 `font-mono text-[13px] tabular-nums text-muted-foreground`。
- 头行标题 `text-[13px] font-medium text-foreground/90`；entry 行文本 `text-[13px] text-foreground/85`（当前项 `text-foreground` + 左侧 2px 暖金竖条高亮 `border-l-2 border-[#e0ac42] dark:border-[#dfb053]`）。
- 全部可见文字 ≥ 13px：仓库契约测试（F12）以正则扫描 `TaskBoard.jsx` 源码，禁 `text-xs` 与 `text-[Npx]`（N < 13），实现时不得引入。
- 图标统一 `ICON_SIZE.xs` / `ICON_STROKE`（`@/lib/icons`），`ListChecks` 承担区块标识（与抽屉 plan 步骤图标一致，TaskBoard.jsx L130）。

### 4.6 详情抽屉「执行计划」行同步（小改）

抽屉 plan 步骤展开区（L1529–1537）：`[{pe.status}]` 裸字符串替换为 §4.4 的状态图标 + `title={todo 状态标签}`；数据来自 §3.6 归一化后的 `planEntries`。抽屉结构、展开逻辑、其余步骤渲染不动。

---

## 5. 三语文案变更（`src/ui/copy.js`）

`tasks` 段新增 `todo` 子对象（三语镜像，插入位置见下表；词条先定稿、后写组件，遵循「先定文案后写组件」准则）：

```js
// zh（插在 tasks.stepsUnit 行之后）
todo: {
  heading: "执行计划",
  currentLabel: "进行中",
  pendingLabel: "待办",
  completedLabel: "已完成",
  cancelledLabel: "已取消",
  expandBtn: "展开全部 {n} 项",
  collapseBtn: "收起清单",
  moreSuffix: "+{n} 项",
  progressAria: "执行计划进度 {done}/{total}",
},
```

```js
// en
todo: {
  heading: "Execution Plan",
  currentLabel: "In Progress",
  pendingLabel: "Pending",
  completedLabel: "Done",
  cancelledLabel: "Cancelled",
  expandBtn: "Show All {n} Items",
  collapseBtn: "Collapse",
  moreSuffix: "+{n} more",
  progressAria: "Plan progress {done}/{total}",
},
```

```js
// ja
todo: {
  heading: "実行プラン",
  currentLabel: "進行中",
  pendingLabel: "未着手",
  completedLabel: "完了",
  cancelledLabel: "キャンセル",
  expandBtn: "全{n}件を表示",
  collapseBtn: "折りたたむ",
  moreSuffix: "+{n}件",
  progressAria: "プラン進捗 {done}/{total}",
},
```

| 语言 | 段落起点 | 插入锚点（该行之后） |
| :-- | :--- | :--- |
| zh | `tasks:` L575 | `stepsUnit: "{n} 步",`（L611） |
| en | `tasks:` L1824 | `stepsUnit` 对应镜像行 |
| ja | `tasks:` L3073 | `stepsUnit` 对应镜像行 |

使用约定：`{n}` 由 `.replace("{n}", String(value))` 填充（与既有 `stepsUnit` L426、`deletedToast` 同款机制）；`heading` 与抽屉 `stepKinds.plan`（「执行计划」/「Plan」/「実行計画」）语义一致但独立成词（卡片区块标题 vs 时间线步骤标签，不复用避免耦合）；`percent` 直接渲染数字 + `%`（无语言差异，不设词条）。

---

## 6. 边界条件与异常处理

| # | 场景 | 处理 |
| :-- | :-- | :--- |
| E1 | 无 Todo 数据（CLI 非 ACP 任务、agent 不发 plan、`acp-events.json` 缺失） | `progress === null` → 区块整体隐藏（现状保持）；卡片其余信息不受影响 |
| E2 | items 清单被合法清空（`entries: []`） | `extractProgressFromTimeline` 返回 `null`（既有 `length > 0` 检查保留）→ 区块消失，符合 v1「client MAY hide empty plan」 |
| E3 | markdown / 自定义 / 畸形 plan 事件 | §3.7 修复后不覆盖已捕获清单，卡片继续显示最后有效 items 快照 |
| E4 | 超长条目文本 | 后端 `sanitizeSensitiveText` + `slice(0, 120)`；前端 `truncate` / `line-clamp-2` + `title` 悬停 |
| E5 | 大量条目（> 12 / > 3） | §3.4 截断 + `entriesTruncated` → 前端 `+{n} 项` 提示行；`current` 独立字段不受截断影响 |
| E6 | 敏感信息（secret-key、csrf token 等） | `sanitizeSensitiveText` 全链路复用（F17），归一化阶段即脱敏 |
| E7 | 多轮任务（追加指令） | 每轮独立 plan item，倒序取最新非空（F9）；新一轮尚无 plan 时显示上一轮快照（如实） |
| E8 | agent 不更新状态（RC4，数据停在 0/5） | 如实显示；当前项行无 `in_progress` 时省略 ③，由当前动作框（工具摘要）提供语境；不得伪造进度 |
| E9 | `input_required` 长时间等待 | 进度冻结在断点值正常显示；授权后 SSE 自动推进（F10） |
| E10 | 自动刷新关闭 / 服务离线 | 停留在快照数据；离线走 `listDiskBoardTasks`（F16）自动获得新结构 |
| E11 | 非法 status 值（`_` 前缀自定义、拼写错误） | §3.1 归一化为 `pending`（不丢条目） |
| E12 | 卡片跨列迁移（授权通过等） | TaskCard 重挂载，展开态自动收起（§4.3） |

---

## 7. 测试与验收标准

### 7.1 单测与集成用例（`scripts/tests/task-board.test.js` 扩展）

沿用现有 harness（`makeTempDir` + `createRuntimeConfig` + `createAgentHub` + mock ACP agent + `httpJson`），mock agent 仿照 `HOLD_FOR_CANCEL` 的 `text.includes(...)` 分支模式扩展事件序列：

| # | 用例 | 关键断言 |
| :-- | :-- | :--- |
| T1 | `normalizeTodoStatus` 全词表 | §3.1 每行映射逐一断言（含大小写、空格、未知值兜底 `pending`） |
| T2 | `normalizePlanEntries` | 字段优先级（content > title > step > text）、空文本丢弃后 index 重排、120 字符截断、脱敏标记 `[REDACTED]` |
| T3 | `extractProgressFromTimeline` 扩展结构 | 多 plan item 取最新非空；`acpEvents.plan` 回退；`done/total/percent` 数值；`current` 提取首个 `in_progress`；`entries` 截断与 `entriesTruncated` |
| T4 | **改写既有断言 L391** | `deepEqual` → 分字段：`progress.done === 1 && total === 2 && percent === 50`、`current.content === "Run verification command"`、`entries.length === 2` |
| T5 | 等待授权卡进度完整（既有流复用） | `input_required` 列卡片带完整 `progress`（RC2 前端条件已解除的后端佐证）；批准后 `completed` 卡 `progress` 保留（done/total 不丢） |
| T6 | markdown 型 `plan_update` 不清空 | mock：先发 items plan（2 条）→ 再发 `{type:"markdown", planId, content}` → 断言 board 卡片 `progress.total === 2` 仍在（RC3 修复核心） |
| T7 | items 型二次整表重发推进 | mock：plan（2 pending）→ plan_update items（1 completed + 1 in_progress）→ 断言 `done === 1`、`current.content` 更新 |
| T8 | 畸形 plan 形状不覆盖 | mock：plan（2 条）→ `plan` 事件但 `entries: "oops"`（字符串）→ 断言 `progress.total === 2` |
| T9 | 三语 `todo.*` 词条完整性 | 在 L443 三语测试中追加 `copy.desktop?.tasks?.todo?.heading` 等 9 个 key 的存在性断言（zh/en/ja 循环） |
| T10 | 超 12 条截断 | 构造 15 条 plan → 非终态卡 `entries.length === 12 && entriesTruncated === 3`；终态卡 `entries.length === 3`；`current` 仍存在 |
| 回归 | 既有断言 | 列映射、筛选分页、派发 → 授权 → 完成、取消、删除、13px 契约（L443–462 自动覆盖新 UI）、离线快照（`listDiskBoardTasks` 卡片含新 progress 字段） |

### 7.2 验证门禁（AGENTS.md §5 / §6 合并前门禁，按序执行）

1. `npm run desktop:ui`（TaskBoard.jsx 变更后重建桌面端静态产物）
2. `npm run check`（全仓语法、`renderer-dist` 唯一入口、版本直链一致性）
3. `npm test`（桌面热更新会话内先清空 `LOCAL_MCP_BUNDLED_APP_DIR` 与 `LOCAL_MCP_HOT_OVERRIDE_ACTIVE`）
4. 手工真机验收（安装版预览，按 AGENTS.md §3 分级同步 `src/` + `self_update reload`、`desktop:ui` 产物同步）：
   - 派发真实 droid 任务 → 执行中卡片出现 Todo 区块，徽标 / 进度条 / 当前项随 `plan_update` 推进；
   - 任务请求授权 → 卡片移入「等待授权」列，Todo 进度仍可见（冻结断点）；
   - markdown 计划型 agent（如有）→ 进度不消失；
   - 完成 / 失败任务 → 进度如实停在终值，展开可看清单（终态 3 条 + `+N`）；
   - 展开按钮点击不打开详情抽屉；卡片其余区域点击仍打开抽屉；
   - 三语切换（zh/en/ja）区块文案正确。

### 7.3 验收标准（对应需求逐条）

- 任务卡片在排队 / 执行 / 等待授权 / 完成 / 失败所有列状态下，只要有 Todo 数据即展示进度区块（RC2 解除）。
- 区块包含 `done/total` 徽标、进度条、百分比、当前 `in_progress` 条目高亮、紧凑预览与展开收起（RC1 补齐明细）。
- 多步工具调用后进度不再意外停留 / 消失于代码侧原因（RC3 修复；RC4 数据侧如实展示）。
- 展开不误触抽屉（stopPropagation 契约）。
- 单卡高度受控，不撑爆列滚动。
- 全部文字 ≥ 13px、ZENITH / ECLIPSE 令牌一致、三语文案完整。

---

## 8. 代码改动方案（按文件）

| 文件 | 改动 | 工作区状态 |
| :-- | :--- | :--- |
| `src/ui/task-board.js` | §3.1 归一化导出、§3.2–3.3 `extractProgressFromTimeline` 重写与导出、§3.4 截断常量、§3.6 抽屉 planEntries 归一化 | 干净，精准插入 |
| `src/agents/acp-runner.js` | §3.7 plan / plan_update 解析修复 | 干净，精准插入 |
| `desktop/renderer-src/components/TaskBoard.jsx` | §4.1–4.5 卡片 Todo 区块、§4.6 抽屉行图标化 | 干净，精准插入 |
| `src/ui/copy.js` | §5 三语 `todo` 子对象 × 3 处 | 干净（当前 HEAD），注意与其他会话改动的合并冲突，仅做行级插入 |
| `scripts/tests/task-board.test.js` | §7.1 T1–T10 + L391 改写 | 干净，精准插入 |

### 实施清单（建议顺序）

- [ ] S1 Worktree：`git worktree add ../local-mcp-wt-todo-progress -b feat/todo-progress`（自最新 `main`）
- [ ] S2 `task-board.js`：`normalizeTodoStatus` / `normalizePlanEntries` / 截断常量 + `extractProgressFromTimeline` 重写导出
- [ ] S3 `task-board.js`：`buildTaskCard` 接线（全列 progress、终态截断）+ `buildExecutionTimeline` planEntries 归一化
- [ ] S4 `acp-runner.js`：§3.7 解析修复
- [ ] S5 `copy.js` 三语 `todo` 词条
- [ ] S6 `TaskBoard.jsx`：卡片 Todo 区块 + 展开交互 + 抽屉行图标化
- [ ] S7 测试 T1–T10 + L391 改写
- [ ] S8 门禁：`npm run desktop:ui` → `npm run check` → `npm test`，真机手测 §7.2-4
- [ ] S9 合并回 `main` 前同步最新 `main` 解冲突复测；合并后 `git worktree remove` + `git branch -d` 回收

---

## 9. 风险与待确认问题

| ID | 问题 | spec 默认取舍 | 需要确认 |
| :-- | :-- | :--- | :-- |
| Q1 | `completed` 卡片 plan 未满（agent 不发终态 plan）时，显示实际 `done/total` 还是兜底 100% | 如实显示实际值，不伪造 100%（E8 原则） | 可选 |
| Q2 | 终态卡 entries 收紧到 3 条是否影响体验 | 详情抽屉有完整清单，卡片只做汇总；payload 优先 | 可选 |
| Q3 | 抽屉 planEntries 归一化 + 图标化是否随本特性交付 | 是（§3.6 / §4.6，低风险小改，保证两视图口径一致） | 可选 |
| Q4 | `acp-runner.js` 修复是否随本特性同分支交付 | 是（RC3 是「进度消失」根因之一，拆开会造成看板改进与数据修复不同步） | 可选 |
| Q5 | droid `.jsonl` 会话页（`sessions/droid.js`）是否统一改用 `normalizeTodoStatus` | v1 不改（词表已对齐，避免触碰会话页回归面）；后续统一时机另议 | 可选 |
| R1 | `plan` 空数组覆盖行为保留（合法清空）可能仍让部分引擎清空进度 | 与 v1 spec 一致（「An empty entries array empties the plan」），不能替 agent 违规兜底 | — |
| R2 | progress 扩展字段增加 `/api/ui/tasks` 响应体积 | §3.4 截断策略控制，典型增量 < 50KB | — |
| R3 | React.memo 的 TaskCard 增加内部展开状态，boardData 轮询刷新可能重置展开态 | 按 taskId 稳定 key + 同列内组件身份保持，展开态在轮询间保持；跨列迁移重置（E12，可接受） | — |
