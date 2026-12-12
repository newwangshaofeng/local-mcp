# 开发 Spec：LocalMCP 批量文件工具 `batch_files`

| 项 | 内容 |
| :--- | :--- |
| 需求来源 | `docs/batch-files/REQUIREMENT.md` |
| 目标仓库 / 分支 | `D:\workspace\local-mcp-wt-droid` / `feat/droid` |
| 版本 | v1（spec 草案，2026-12-12） |
| 工作区约束 | 当前有 59 个未提交改动，**禁止整文件覆盖或回滚**；所有改动以 `edit_file` / `apply_patch` 精准插入 |

---

## 1. 背景与目标

Gemini Web 这类客户端对单轮工具调用次数有上限。LocalMCP 现在的 `read_file` / `write_file` 一次只能处理一个文件，探索和建文件阶段调用次数涨得很快。`batch_files` 用 **1 次调用** 顺序执行最多 50 个 `read / write / edit / stat / list` 操作，并返回合并结果。

**非目标（v1 不做）**：删除、移动、shell、跨工具通用 batch、多文件原子事务（原子需求继续用 `apply_patch`）。

---

## 2. 现状调研结论（决定设计的代码事实）

| # | 事实 | 位置 | 对设计的影响 |
| :-- | :--- | :--- | :--- |
| F1 | 5 个单文件工具的逻辑**全部直接写在 handler 里**，没有可复用的内部函数 | `src/tools/filesystem.js` L213–L800 | 必须先把核心逻辑抽成 core 函数（§6.1） |
| F2 | 读权限用 `auth.requireReadAuth(authContext)`，写权限用 `auth.requireCapability("ALLOW_WRITES", config.state.allowWrites, args.control_pin, authContext)` | filesystem.js L233/289/472/545 | 按操作类型组合调用这两个现有函数，不新增鉴权逻辑 |
| F3 | `requireReadAuth` 在 `quickTunnel` 下会拒绝 OAuth，`requireCapability` 不会 | `src/core/auth.js` L434–L459 | 读写混合批量**两个都要校验**，否则会出现"借写权限绕过读校验" |
| F4 | 路径校验统一走 `config.resolveAllowedPath(p, { mustExist, accessMode })`：读模式额外放行技能目录，写模式不放行；同时有 `.env` / `.mcp-*` 私有路径拦截 | `src/core/config.js` L406–L465 | 每个 op 单独调用，读类 op 用 `accessMode: "read"` |
| F5 | 权限的静态表达方式是 `annotations.readOnlyHint/destructiveHint` + `_meta.securitySchemes = CONTROL_SECURITY_SCHEMES` + schema 里的 `control_pin` | filesystem.js、`src/core/protocol.js` | 静态描述按"最高权限（写）"声明，运行时按实际 op 降级（§4.6） |
| F6 | 非 OAuth 会话的 `descriptorsFor` 会剥掉 `_meta` 和 `title`；没有 PIN 时剥掉 `control_pin` | `src/tools/registry.js` L118–L140 | `_meta` 里的分级信息只是给 OAuth 客户端的提示，测试应针对 `registry.tools` 原始描述符 |
| F7 | Ajv 校验失败统一返回 `"Invalid tool arguments."`，不带细节 | registry.js L186 | "超过 50 项要说明上限"**不能靠 schema `maxItems`**，要在 handler 里校验（§4.1、D3） |
| F8 | `orderedNames` 是写死的白名单，缺了会抛 `Missing required tool registration` | registry.js L66–L103 | 必须插入 `batch_files` |
| F9 | 审计 `auditFields()` 只保留白名单字段 `time/tool/ok/authKind/durationMs/caller` | `src/core/audit.js` L5–L7 | 要扩展可选的 `batch` 摘要字段，否则 op 计数写不进日志 |
| F10 | `write_file` 默认 `mode = "overwrite"`；`sha256` 是**本次写入 buffer** 的哈希（append 时不是整个文件）；**没有单文件 content 上限**，只受 HTTP 请求体 4 MiB（`readRpcBody`）限制 | filesystem.js L476–L501、protocol.js `readRpcBody` | 批量写沿用；总入参上限对齐 4 MiB |
| F11 | `read_file` 字节上限 = `min(maxBytes ?? MAX_READ_BYTES(默认 256 KiB), MAX_READ_BYTES, 1 MiB)`；行模式默认 600 行、最多 2000 行，并给出 `truncated/nextLine/nextOffset` | filesystem.js L295–L450 | 读结果复用这套规则；总预算通过收紧每次的 `byteLimit` 实现，分页游标保持正确 |
| F12 | `edit_file` 的返回**没有** `bytesWritten/sha256`；edits 先在内存里全部算完再落盘（失败不落盘） | filesystem.js L555–L658 | 批量 edit 结果要额外补这两个字段 |
| F13 | `transfer_file stat` 对不存在的路径返回 `ok:true, exists:false`；对 ≤50 MB 的文件会计算 sha256 | filesystem.js L727–L748 | 见 D7、D8 |
| F14 | 测试断言工具数：win32 **29** / darwin **24** / linux **23** | `scripts/backend.test.js` L132、L1227 | 各 +1 |
| F15 | `buildDefaultHints` 有三语"改代码优先用 edit_file…"提示，测试断言其中包含 `edit_file` / `Prefer edit_file` | `src/core/context-discovery.js` L499–L506；backend.test.js L1595–L1596 | 追加 batch_files 引导时保留原子串 |
| F16 | `copy.js` 三语 `toolNames` 映射被桌面端日志和信号环直接引用 | copy.js L1201 / L2431 / L3661；App.jsx L388、L3269 | 三语都要加展示名 |
| F17 | `tool-normalizer.js` 的 `classifyToolVariant` 不认识 `batchfiles`，会归到 `others`；read 分支已支持 `obj.paths[]` 多路径摘要 | tool-normalizer.js L123–L205、L1508–L1548 | 新增 batch 分类与多路径摘要 |
| F18 | `mesh.js` 三语技能文案列出文件工具组合 | `src/core/mesh.js` L96/L113/L130 | 同步加入 `batch_files` |
| F19 | 桌面端信号环按工具名正则判断读/写 | `desktop/renderer-src/App.jsx` L2315–L2318 | 可选：按审计里的 `batch.access` 判断（§6.8） |

**工作区已改动、需要格外小心的目标文件**：`src/ui/copy.js`、`src/ui/tool-normalizer.js`、`scripts/backend.test.js`、`README.md`、`docs/README_ZH.md`、`docs/README_JA.md`、`skills/localmcp/SKILL.md`、`desktop/renderer-src/App.jsx`、`AGENTS.md`。
**干净的目标文件**：`src/tools/filesystem.js`、`src/tools/registry.js`、`src/core/audit.js`、`src/core/context-discovery.js`、`src/core/mesh.js`。

---

## 3. 关键设计决策

| ID | 决策 | 理由 |
| :-- | :--- | :--- |
| D1 | 每个 op 的 item schema 用**扁平联合字段 + `op` 枚举**，不用 `oneOf` / `anyOf` | Gemini 等客户端对 `oneOf` 支持差，这个工具首先就是为它们做的；字段适用性在 handler 里校验 |
| D2 | **结构校验整体前置**：任何 op 结构非法（缺必填字段、出现不属于该 op 的字段、edits 为空等），整次调用直接报错，并指明 `operations[i]` | 结构错误属于调用方 bug，提前失败可以避免"跑了一半才发现参数错"带来的部分副作用；路径和文件系统错误仍然逐项处理 |
| D3 | `operations` 数量上限 50、总入参上限都在 **handler 中校验**，schema 里不写 `maxItems` | registry 的 Ajv 报错不带细节（F7），需求要求报错时说明上限；上限写进 description，让模型可见 |
| D4 | 部分失败时 MCP 结果**不设 `isError`**，只把顶层 `ok` 设为 `false`；只有整次拒绝（鉴权、结构、超限）才返回 `isError` | 很多客户端看到 `isError` 会丢弃 `structuredContent`，那样成功项就丢了 |
| D5 | 鉴权按实际 op 组合：有读类 op（read/stat/list）就调 `requireReadAuth`，有写类 op（write/edit）就调 `requireCapability("ALLOW_WRITES", …)`；**两者都有就两个都调**；鉴权在执行任何 op 之前完成 | 满足"纯读按只读、含写按写"，并且不绕过 F3 的读校验 |
| D6 | `dryRun: true` 时写类 op 仍要写权限 | 与 `edit_file` 的 dryRun 行为一致（它在 dryRun 时也先 `requireCapability`），也能真正验证"权限是否够" |
| D7 | `stat` 对不存在的路径返回 `ok: true, exists: false`（沿用 `transfer_file stat`），**不当作失败** | 需求明确要求"同 transfer_file 的 stat"；需求返回示例里的 `ENOENT` 只是示意（见 §10 Q1） |
| D8 | 批量 `stat` **不计算 sha256** | `transfer_file` 会对 ≤50 MB 的文件算哈希，50 个就是最多 2.5 GB 的 IO；需要哈希时用 `transfer_file stat` |
| D9 | 执行**不是原子的**：失败前已经落盘的写不会回滚；description 和返回都说明这一点，原子需求引导到 `apply_patch` | 需求要求"已执行的如实报告"，并且明确不做事务 |
| D10 | `continueOnError: false` 时，失败项之后的 op 也会**占位返回** `status: "skipped"`，保证 `results` 与 `operations` 一一对应 | 满足"一一对应、顺序一致" |
| D11 | dryRun 维护**内存 overlay**，只模拟 write/edit 链：同一批里"先 write 再 edit"、"两次 create 同一路径"能被正确校验；read/stat/list 在 dryRun 下仍读真实磁盘，命中 overlay 路径时附带 `warning` | 不做 overlay 的话，"新建后编辑"在 dryRun 下一定误报不存在 |
| D12 | 返回的 `content[0].text` 用**面向 LLM 的分段文本**，`structuredContent` 放完整 JSON | 把代码 JSON 转义后塞进 text 会让 token 膨胀、可读性变差；不少客户端只读 text |
| D13 | 审计通过新增的可选 hook `tool.auditSummary(args, result)` 实现，registry 把它从对外描述符中剥离 | 不污染 tools/list 和 toolsHash，也不把 content 和路径写进日志 |

---

## 4. 接口规格

### 4.1 工具描述符

```js
{
  name: "batch_files",
  title: "Batch file operations",
  description:
    "Batch read/write/edit/stat/list multiple files in ONE call (max 50 ops, sequential, not atomic). " +
    "Prefer this over repeated single-file calls when touching several files; use apply_patch for atomic multi-file patches.",
  inputSchema: BATCH_FILES_INPUT_SCHEMA,   // §4.2
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: false },
  _meta: {
    ...toolMeta("Running batch file operations", "Batch file operations finished", CONTROL_SECURITY_SCHEMES),
    "localmcp/accessTier": { default: "read", escalatesOn: ["write", "edit"] },
  },
  auditSummary: (args, result) => ({ batch: summarizeBatchForAudit(args, result) }), // registry 会剥离
  async handler(args, { authContext }) { /* §5 */ },
}
```

> description 保持现有工具的简短风格（英文、一句半），关键词 `Batch` / `multiple files` / `ONE call` / `max 50` 都要有。

### 4.2 inputSchema

> **实现修订（2026-12-12）**：为把 tools/list 控制在 17 KB 预算内（仓库预算由 16 KB 放宽到 17 KB，5 处测试阈值同步），实际实现的 schema 精简为只含需求列出的字段：`read` 仅 `encoding/maxBytes/startLine/endLine`，`list` 仅 `depth`；去掉 `offset/limit/byteOffset/maxLines/withLineNumbers/includeHidden` 别名。所有数值范围（`maxBytes` 1–1048576、`startLine/endLine` ≥1、`depth` 1–3）、`path` 非空、`edits` 1–50 项及每项字段（与 `EDIT_ITEM_SCHEMA` 相同规则）都在 handler 的 `validateBatchArgs` 中校验，报错指明 `operations[i]` / `edits[j]`。`batch_files` 描述符约 1011 字符，tools/list 合计约 16890 字符。下方为最初设计稿，保留供参考。

```js
const BATCH_OPS = ["read", "write", "edit", "stat", "list"];

export const BATCH_FILES_INPUT_SCHEMA = {
  type: "object",
  properties: {
    operations: {
      type: "array",
      minItems: 1,                       // 上限 50 在 handler 校验（D3）
      items: {
        type: "object",
        properties: {
          op: { type: "string", enum: BATCH_OPS },
          path: { type: "string", minLength: 1 },
          // read / write
          encoding: { type: "string", enum: ["utf8", "base64"] },
          // read
          maxBytes: { type: "integer", minimum: 1, maximum: 1048576 },
          byteOffset: { type: "integer", minimum: 0 },
          startLine: { type: "integer", minimum: 1 },
          endLine: { type: "integer", minimum: 1 },
          maxLines: { type: "integer", minimum: 1, maximum: 2000 },
          withLineNumbers: { type: "boolean" },
          // read / list（语义随 op：read=行分页，list=条目分页，与单文件工具一致）
          offset: { type: "integer", minimum: 0 },
          limit: { type: "integer", minimum: 1, maximum: 2000 },
          // write
          content: { type: "string" },
          mode: { type: "string", enum: ["create", "overwrite", "append"] },
          // edit（与 edit_file.edits 完全一致）
          edits: {
            type: "array", minItems: 1, maxItems: 50,
            items: {
              type: "object",
              properties: {
                old_string: { type: "string", minLength: 1 },
                new_string: { type: "string" },
                replace_all: { type: "boolean" },
                expected_replacements: { type: "integer", minimum: 1 },
              },
              required: ["old_string", "new_string"],
              additionalProperties: false,
            },
          },
          // list
          depth: { type: "integer", minimum: 1, maximum: 3 },
          includeHidden: { type: "boolean" },
        },
        required: ["op", "path"],
        additionalProperties: false,
      },
    },
    continueOnError: { type: "boolean" },   // 默认 true
    dryRun: { type: "boolean" },            // 默认 false
    control_pin: { type: "string" },        // 无 PIN 场景由 registry 自动剥离
  },
  required: ["operations"],
  additionalProperties: false,
};
```

> `edits.items` 应与 `edit_file` 共用同一个常量 `EDIT_ITEM_SCHEMA`（从现有 schema 提取，`edit_file` 引用同一对象，序列化结果不变）。

### 4.3 op 与字段适用矩阵（handler 结构校验依据）

| op | 必填 | 可选 | 语义来源 |
| :-- | :--- | :--- | :--- |
| `read` | `path` | `encoding` `maxBytes` `offset` `limit` `byteOffset` `startLine` `endLine` `maxLines` `withLineNumbers` | `read_file`（字段语义、默认值、截断规则完全一致） |
| `write` | `path` `content` | `encoding` `mode`（默认 `overwrite`） | `write_file` |
| `edit` | `path` `edits` | — | `edit_file` 的 `edits[]` 分支（v1 不支持 `old_string` 简写和行区间替换） |
| `stat` | `path` | — | `transfer_file action=stat`（不含 sha256，见 D8） |
| `list` | `path` | `depth`（默认 1） `includeHidden` `offset` `limit` | `list_directory` |

出现矩阵外的字段 → 整次拒绝：`operations[3]: field "content" is not allowed for op "read".`

### 4.4 限额常量（放在 filesystem.js 顶部）

| 常量 | 值 | 超限处理 |
| :--- | :--- | :--- |
| `BATCH_MAX_OPERATIONS` | 50 | 整次拒绝：`batch_files: operations exceeds limit of 50 (got 51). Split into multiple calls.` |
| `BATCH_MAX_INPUT_BYTES` | 4 MiB（4 × 1024 × 1024） | 统计所有 `content` 以及 `edits[].old_string/new_string` 的 UTF-8 字节数，超过就整次拒绝并说明上限。与 HTTP `readRpcBody` 的 4 MiB 对齐，兜住非 HTTP 调用路径 |
| 单文件 write content | 与 `write_file` 一致（无额外上限） | — |
| 单个 edit 的 `edits` 数 | 50（与 `edit_file` 一致，schema 校验） | — |
| `BATCH_MAX_RESULT_BYTES` | 2 MiB | 不报错；按 §5.4 截断后续读结果，顶层 `truncated: true` |

### 4.5 返回结构

**structuredContent：**

```jsonc
{
  "ok": false,                 // 全部 status==="ok" 才为 true
  "total": 6,
  "succeeded": 4,
  "failed": 1,
  "skipped": 1,                // continueOnError=false 时失败项之后的数量；否则为 0
  "dryRun": false,
  "continueOnError": false,
  "truncated": false,          // 是否触发 2 MiB 总预算
  "stoppedAt": 4,              // 仅在 continueOnError=false 且发生失败时出现
  "results": [
    { "index": 0, "op": "read",  "path": "D:\\proj\\src\\a.js", "ok": true, "status": "ok",
      "encoding": "utf8", "size": 812, "totalLines": 30, "startLine": 1, "endLine": 30,
      "linesRead": 30, "bytesRead": 812, "nextLine": null, "eof": true, "truncated": false, "content": "..." },
    { "index": 2, "op": "write", "path": "...", "ok": true, "status": "ok",
      "mode": "create", "encoding": "utf8", "bytesWritten": 1234, "totalSize": 1234, "sha256": "..." },
    { "index": 3, "op": "edit",  "path": "...", "ok": true, "status": "ok",
      "editsApplied": 1, "replacements": 1, "totalLinesBefore": 40, "totalLinesAfter": 41,
      "diff": "--- ...", "bytesWritten": 2048, "sha256": "..." },
    { "index": 4, "op": "stat",  "path": "D:\\outside\\x", "ok": false, "status": "error",
      "code": "OUTSIDE_ROOTS", "error": "Path \"D:\\outside\\x\" is outside LOCAL_CONTROL_ROOTS." },
    { "index": 5, "op": "list",  "path": "D:\\proj\\src", "ok": false, "status": "skipped",
      "error": "Skipped: operations[4] failed and continueOnError is false." }
  ]
}
```

**每项公共字段**：`index`、`op`、`path`（解析成功时是规范化后的绝对路径，否则是原始入参）、`ok`、`status`（`ok` | `error` | `skipped`）；失败项加 `error`，能识别时再加 `code`。

**按 op 的成功字段**（来自 core 函数 payload；合并时剔除 core payload 里自带的 `ok` / `action`，避免覆盖）：

| op | 字段 |
| :-- | :--- |
| read | 与 `read_file` payload 完全一致；预算截断时追加 `budgetTruncated: true`，预算已耗尽时追加 `budgetExhausted: true` |
| write | `mode` `encoding` `bytesWritten` `totalSize` `sha256`（与 `write_file` 一致，append 时 sha256 是追加块的哈希）；dryRun 时追加 `wouldCreate: boolean`，`totalSize` 为预测值 |
| edit | `editsApplied` `replacements` `totalLinesBefore` `totalLinesAfter` `diff`，**新增** `bytesWritten`（`Buffer.byteLength(updated)`）和 `sha256`（更新后完整文件内容的哈希）；dryRun 时仍返回这两个预测值 |
| stat | `exists`；存在时再给 `type`（`file`/`directory`/`other`）、`size`、`mtimeMs`、`mtimeIso` |
| list | `root` `offset` `limit` `count` `truncated` `hasMore` `nextOffset` `entries[]` 以及可选的 `unreadableDirs` / `warnings`；预算截断时追加 `budgetTruncated: true` |

**错误码 `code`**（在 core 函数里 `Object.assign(new Error(msg), { code })`，**message 文本不变**，单文件工具输出不受影响）：

| code | 来源 |
| :--- | :--- |
| `ENOENT` / `EEXIST` / `EISDIR` / `EACCES` / `EPERM` | Node fs 原生 `err.code` 直接透传 |
| `OUTSIDE_ROOTS` | `assertAllowedRealPath` |
| `PRIVATE_PATH` | `assertPublicPath` |
| `NOT_A_FILE` | read/edit 目标不是普通文件 |
| `FILE_TOO_LARGE` | 超过 `MAX_LINE_READ_FILE_BYTES`（16 MiB） |
| `EDIT_NOT_FOUND` / `EDIT_AMBIGUOUS` / `EDIT_COUNT_MISMATCH` | edit 三类匹配失败 |

**content[0].text**（D12，示例）：

```text
batch_files: 6 ops · 4 ok · 1 failed · 1 skipped
[0] read OK D:\proj\src\a.js (lines 1-30/30, eof)
<文件内容原样>
[2] write OK D:\proj\src\c.js mode=create bytes=1234 sha256=3f2a…
[3] edit OK D:\proj\src\d.js edits=1 replacements=1 bytes=2048 sha256=9be1…
--- D:\proj\src\d.js
+++ ...
[4] stat ERROR D:\outside\x [OUTSIDE_ROOTS] Path "D:\outside\x" is outside LOCAL_CONTROL_ROOTS.
[5] list SKIPPED (continueOnError=false)
```

read 截断时在头行注明 `truncated, nextLine=601` 或 `nextOffset=262144`，提示模型续读。

### 4.6 权限分级

```js
export const BATCH_READ_OPS = new Set(["read", "stat", "list"]);
export const BATCH_WRITE_OPS = new Set(["write", "edit"]);

export function resolveBatchFilesAccess(operations) {
  const needsRead = operations.some((o) => BATCH_READ_OPS.has(o.op));
  const needsWrite = operations.some((o) => BATCH_WRITE_OPS.has(o.op));
  return { needsRead, needsWrite, tier: needsWrite ? "write" : "read" };
}
```

| 批量组成 | 运行时校验 | 未开 `ALLOW_WRITES` | OAuth 没有 `local.control` |
| :--- | :--- | :--- | :--- |
| 只有 read/stat/list | `requireReadAuth` | ✅ 正常执行 | ✅ 正常执行（与 read_file 相同） |
| 只有 write/edit | `requireCapability("ALLOW_WRITES", …)` | ❌ 整次拒绝 `ALLOW_WRITES is disabled…` | ❌ `Control authorization required…` |
| 读写混合 | 两者都校验（D5） | ❌ 整次拒绝 | ❌ 整次拒绝 |
| 含写 + `dryRun` | 同上（D6） | ❌ | ❌ |

静态元数据按写级声明（`readOnlyHint: false` + `CONTROL_SECURITY_SCHEMES` + `control_pin`），`_meta["localmcp/accessTier"]` 说明"默认只读，遇到 write/edit 升级"。

---

## 5. 执行语义

### 5.1 处理流程

```text
handler(args, { authContext })
 1. validateBatchArgs(args)          // 数量≤50、字段矩阵、必填、总入参≤4MiB → 任一失败 throw（整次 isError）
 2. access = resolveBatchFilesAccess(ops)
    if access.needsRead  → auth.requireReadAuth(authContext)
    if access.needsWrite → auth.requireCapability("ALLOW_WRITES", config.state.allowWrites, args.control_pin, authContext)
 3. ctx = { budgetLeft: BATCH_MAX_RESULT_BYTES, overlay: dryRun ? new Map() : null, truncated: false }
 4. for i in 0..n-1（严格顺序，逐个 await，不并行）
      if stopped → push skipped；continue
      try   payload = await runBatchOp(op, ctx)   // 每个 op 各自 resolveAllowedPath
            push { index, op, path, ok:true, status:"ok", ...payload }
      catch push { index, op, path: err.resolvedPath ?? op.path, ok:false, status:"error", error, code? }
            if continueOnError === false → stopped = true；stoppedAt = i
 5. 汇总 total/succeeded/failed/skipped/ok/truncated
 6. return okResult(renderBatchText(summary), summary)   // 部分失败也不设 isError（D4）
```

### 5.2 各 op 执行细节

| op | 正常执行 | dryRun |
| :-- | :--- | :--- |
| read | `readFileCore(config, op, { byteCap })`，`resolveAllowedPath(p, { mustExist: true, accessMode: "read" })` | 真实读取磁盘；如果路径在 overlay 里，附加 `warning: "dryRun: reflects on-disk state, not pending simulated writes"` |
| write | `writeFileCore(config, op)`，即现有 `mkdir -p` + `writeFile(wx/w)` / `appendFile` | 解析路径（`mustExist: false`）→ 检查目标不是目录、最近的已存在祖先是目录 → `create` 模式下磁盘或 overlay 已存在就报 `EEXIST` → 按 encoding 生成 buffer → 写入 overlay（append = 原内容 + buffer）→ 返回预测的 `bytesWritten/totalSize/sha256/wouldCreate` |
| edit | 读原文 → `computeEdits(original, edits)`（纯函数）→ `writeFile` → 返回 diff 和 `bytesWritten/sha256` | 原文优先取 overlay（overlay 路径用 `mustExist: false` 解析），否则取磁盘 → `computeEdits` → 写回 overlay，不落盘；old_string 不命中、多次命中、计数不符都照常报错 |
| stat | `statPathCore(config, op, { hash: false })` | 同正常执行（只读），命中 overlay 时附加 warning |
| list | `listDirectoryCore(config, op, { byteCap })` | 同正常执行（只读） |

- **同文件依赖**：每个 op 执行时重新解析、重新读取磁盘，所以"先 write 再 read 同一文件"能读到新内容（测试覆盖）。
- **相对路径**：与单文件工具一样，按 `config` 的 cwd 解析。
- **edit 大小**：与 `edit_file` 一致，大于 16 MiB 报 `FILE_TOO_LARGE`。

### 5.3 continueOnError

- `true`（默认）：每项独立，失败只影响该项。
- `false`：第一个失败后的所有 op **不执行**，以 `status: "skipped"` 占位；顶层给出 `stoppedAt`。已执行的写**不回滚**（D9）。

### 5.4 2 MiB 返回预算

- 计入预算的部分：read 的 `content` 字节数（base64 按输出字符数计）、list 的 `JSON.stringify(entries)` 字节数。edit 的 diff 和元数据不计入（单项 diff 本身最多 4000 字符，50 项合计 ≤ 200 KB）。
- read：`byteCap = budgetLeft`（base64 时取 `floor(budgetLeft * 3 / 4)`），作为 `readFileCore` 的额外上限参与 `byteLimit = min(…)`。这样截断仍走 read_file 自己的逻辑，`nextLine` / `nextOffset` 游标保持正确，客户端可以续读。如果实际被预算压缩，标记 `budgetTruncated: true`，顶层 `truncated: true`。
- `budgetLeft < 1`：该 read **不读盘**，返回 `ok: true, content: "", truncated: true, budgetExhausted: true`，并带上续读游标（`nextLine = startLine ?? offset ?? 1`，字节模式为 `nextOffset = byteOffset ?? offset ?? 0`）。
- list：结果超出剩余预算时裁剪 `entries`，相应设置 `truncated/hasMore/nextOffset = offset + 保留条数`，并标记 `budgetTruncated: true`。

---

## 6. 代码改动方案（按文件）

### 6.1 `src/tools/filesystem.js`：先抽 core，再加批量

**第一步：抽 core 函数（模块级，handler 只保留鉴权和结果包装）**

| 新函数 | 来源 | 签名 | 说明 |
| :--- | :--- | :--- | :--- |
| `listDirectoryCore` | list_directory handler L234–L261 | `(config, args, { byteCap } = {}) → payload` | `byteCap` 仅批量使用 |
| `readFileCore` | read_file handler L290–L450 | `(config, args, { byteCap } = {}) → payload` | `byteLimit` 多取一个 `byteCap` 做 min；单文件工具不传，行为不变 |
| `writeFileCore` | write_file handler L476–L501 | `(config, args) → payload` | — |
| `computeEdits` | edit_file L592–L639 的 edits 分支 | `(original, editList, filePath) → { updated, editsApplied, replacements }` | 纯函数；抛带 `code` 的 Error |
| `editFileCore` | edit_file L546–L658 | `(config, args, { dryRun, source } = {}) → payload` | 行区间分支保留在 core 内，供 edit_file 使用；批量只走 edits 分支 |
| `statPathCore` | transfer_file stat L729–L748 | `(config, args, { hash = true } = {}) → payload` | transfer_file 传 `hash: true` 保持原状 |

**硬约束**：单文件工具的 schema、`okResult(text, payload)` 的 text 内容与 payload 字段，改造前后必须**逐字节一致**。重构完先跑现有测试 `upgraded read_file, write_file, edit_file, apply_patch, transfer_file…`（backend.test.js L439）确认全绿，再进入第二步。

**第二步：新增批量实现**

- 常量：`BATCH_MAX_OPERATIONS`、`BATCH_MAX_INPUT_BYTES`、`BATCH_MAX_RESULT_BYTES`、`BATCH_READ_OPS`、`BATCH_WRITE_OPS`、`BATCH_OP_FIELDS`（§4.3 矩阵）
- 函数：`validateBatchArgs`、`resolveBatchFilesAccess`（export）、`runBatchOp`、`renderBatchText`、`summarizeBatchForAudit`
- 在 `createFilesystemTools` 返回的数组里，紧接 `apply_patch` 之后加入 `batch_files` 描述符（§4.1）
- 提取 `EDIT_ITEM_SCHEMA` 常量，`edit_file` 与 `batch_files` 共用

### 6.2 `src/tools/registry.js`

1. `orderedNames` 在 `"apply_patch"` 之后插入 `"batch_files"`。
2. 描述符剥离 hook：
   ```js
   const descriptors = orderedTools.map(({ handler: _h, auditSummary: _a, ...descriptor }) => descriptor);
   ```
3. `callTool` 的成功和 catch 两条审计路径都合并摘要：
   ```js
   const extra = typeof tool.auditSummary === "function" ? safeAuditExtra(() => tool.auditSummary(args, result)) : {};
   await audit.record({ tool: toolName, ok: …, authKind, durationMs, ...(callerId ? { caller } : {}), ...extra });
   ```
   `safeAuditExtra` 用 try/catch 包住，摘要出错时不影响主流程。catch 路径下 `result` 为 `undefined`，摘要只统计入参。

### 6.3 `src/core/audit.js`

`auditFields` 增加可选字段 `batch`，并且只保留白名单里的数字和布尔值：

```js
// batch: { total, ops: { read, write, edit, stat, list }, succeeded, failed, skipped, dryRun, access, truncated }
```

**禁止**写入 `content`、`edits`、`path`（与现有审计不记路径的做法一致，backend.test.js L172 有断言）。`access` 只取 `"read"` 或 `"write"`。

### 6.4 `src/ui/copy.js`（工作区已改，精准插入）

在三处 `toolNames` 的 `apply_patch` 行后插入：

| 语言 | 行（当前） | 词条 |
| :-- | :-- | :--- |
| zh | L1208 后 | `batch_files: "批量文件",` |
| en | L2438 后 | `batch_files: "Batch Files",` |
| ja | L3668 后 | `batch_files: "ファイル一括操作",` |

### 6.5 `src/ui/tool-normalizer.js`（工作区已改，精准插入）

1. `classifyToolVariant`：在 edit 判定之前加：
   ```js
   if (c === "batchfiles") {
     const { obj } = parseArgsSafe(rawArgs);
     const ops = Array.isArray(obj?.operations) ? obj.operations : [];
     return ops.some((o) => o?.op === "write" || o?.op === "edit") ? "edit" : "read";
   }
   ```
2. `resolveCanonicalToolName`：`read` 和 `edit` 两个分支最前面加 `if (c === "batchfiles") return "batch_files";`。
3. 摘要渲染（L1508 read 分支 / L1549 edit 分支）：`obj.operations` 是数组时，复用现有 `obj.paths` 的多路径逻辑。`target` = 前 2 个 basename，`suffix` = `+N`；`stats` 记录 `{ batchOps: { read: n, … } }`。edit 分支不走 patch 解析。

### 6.6 `src/core/context-discovery.js`

`buildDefaultHints` 的三语 `editHint`（**保留原有子串**，F15）：

- en：`Prefer edit_file or apply_patch over full-file write_file overwrites; use batch_files to read/write several files in one call; use search_files for indexed filename lookup and read_file offset/limit for large files.`
- ja：`既存ファイルの変更には edit_file または apply_patch を優先し、複数ファイルの読み書きは batch_files で一括実行、search_files と read_file (offset/limit) を活用してください。`
- zh：`改代码优先用 edit_file 或 apply_patch；读写多个文件用 batch_files 一次完成；找文件用 search_files 毫秒索引，读大文件用 read_file 分页。`

### 6.7 `src/core/mesh.js`

L96 / L113 / L130 三处：

- 写开启：`read_file/write_file/edit_file/apply_patch/batch_files/transfer_file`
- 只读：`list_directory/read_file/batch_files`

改之前先 `rg "apply_patch/transfer_file" scripts` 确认没有测试断言完整字符串；如果有，同步更新。

### 6.8 `desktop/renderer-src/App.jsx`（可选，推荐）

L2315 `isWrite` 改为 `entry?.batch?.access === "write" || /^(?:write_file|…)/.test(toolName)`，让只读批量在信号环中显示为读。改了就要跑 `npm run desktop:ui`。如果本轮不做，`batch_files` 会被一律视为读（不在正则里），在交付清单中注明。

### 6.9 文档同步（工作区已改，精准插入）

| 文件 | 改动 |
| :--- | :--- |
| `README.md` L139 后 | `\| Files & Search \| \`batch_files\` \| Batch read/write/edit/stat/list multiple files in one call \|` |
| `docs/README_ZH.md` L138 后 | `\| 文件与检索 \| \`batch_files\` \| 一次调用批量读写、编辑、查看多个文件 \|` |
| `docs/README_JA.md` 对应行后 | `\| ファイル・検索 \| \`batch_files\` \| 複数ファイルの読み書き・編集を 1 回で一括実行 \|` |
| `skills/localmcp/SKILL.md` L21 | 工具箱列表加 `batch_files`（一次调用批量读写多个文件） |
| `AGENTS.md` §1.1 | "最多 30 个受控本地工具" → "最多 31 个"，文件读写补丁处提及批量 |

---

## 7. 向后兼容保障

1. 7 个已有文件工具（list_directory、read_file、write_file、edit_file、apply_patch、transfer_file、search_files）的 schema、description、annotations、返回 text 与 payload 全部不变。
2. 错误只**追加** `code` 属性，`message` 不变。
3. `orderedNames` 插入新工具会改变 toolsHash，客户端会收到工具列表变化，属于预期行为。
4. 审计 `batch` 是可选字段，旧日志读取（`readLogs`、SSE）忽略未知字段即可。

---

## 8. 测试计划

在 `scripts/backend.test.js` 新增 `test("batch_files batches read/write/edit/stat/list with per-item results", …)`，沿用 L439 的 harness（`createRuntimeConfig` + `createToolRegistry` + `callOk/callErr`，`{ kind: "secret-key" }`）。

| # | 用例 | 关键断言 |
| :-- | :--- | :--- |
| T1 | 批量读 3 个文件（含 1 个 `startLine/endLine`） | `results.length === 3`，`index` 依次为 0/1/2，content 与磁盘一致，行区间正确，`ok === true` |
| T2 | 写 2 个新文件（`create`）+ 编辑 1 个已有文件 | 磁盘内容正确；write 项 `sha256 === sha256(content)`；edit 项 `sha256` 等于新文件哈希，`bytesWritten` 等于新文件大小 |
| T3 | 混合成功/失败（读不存在的文件），`continueOnError` 默认值 | 失败项 `ok:false, status:"error", code:"ENOENT"`，其余项照常执行，顶层 `ok:false`，`failed === 1`，MCP 结果 **不是** `isError` |
| T4 | `continueOnError:false`：`[read 缺失文件, write x.txt]` | 第 2 项 `status:"skipped"`，`x.txt` **不存在**，`stoppedAt === 0`，`skipped === 1` |
| T5 | `dryRun:true`：`write c.txt` + `edit c.txt`（基于 overlay）+ `edit d.txt`（old_string 不命中） | 磁盘上没有 `c.txt`，`d.txt` 未变；前两项 ok，第 3 项 `code:"EDIT_NOT_FOUND"`；`create` 一个已存在文件报 `EEXIST` |
| T6 | 路径越界：`../escape.txt`、`path.dirname(dir)`，以及 `.env` | 对应项 `OUTSIDE_ROOTS` / `PRIVATE_PATH`，同批其他项成功，越界文件没有被创建 |
| T7 | 51 个 op | `callErr` 文本包含 `50`；外加一个总 content 超过 4 MiB 的用例，文本包含 `4 MiB` 或字节上限 |
| T8 | 权限分级 | (a) `registry.tools` 中 batch_files 的 `annotations.readOnlyHint === false`，`_meta.securitySchemes` 存在，`resolveBatchFilesAccess` 对纯读返回 `tier:"read"`、对含写返回 `"write"`；(b) 新建一个**不带** `ALLOW_WRITES` 的 config：纯读批量成功；含写批量 `isError` 且文本含 `ALLOW_WRITES`；含写 + `dryRun` 同样被拒；(c) `{ kind: "oauth", scope: "" }`：纯读成功，含写报 `Control authorization required` |
| T9（补充） | 同一批内先 write 再 read 同一文件 | read 内容等于刚写入的内容 |
| T10（补充） | 2 MiB 预算：`MAX_READ_BYTES=1048576`，3 个 1 MiB 文件逐个读 | 第 3 项 `budgetTruncated` 或 `budgetExhausted`，顶层 `truncated:true`，游标可续读 |
| T11（补充） | 审计 | `actions.jsonl` 最后一条 `tool==="batch_files"`，`batch.ops.read` 等计数正确，不含文件内容 marker 和路径 |
| T12（补充） | 结构校验 | `{op:"read", content:"x"}`、`{op:"write"}`（缺 content）都会整次拒绝，文本含 `operations[0]` |

**同步修改已有断言**：backend.test.js L132、L1227 的工具数 `29 / 24 / 23` → `30 / 25 / 24`。

---

## 9. 验证门禁与交付

1. `npm run check`（全量 `node --check` + 版本漂移检查）
2. `npm test`
3. 如果改了 App.jsx（§6.8）：`npm run desktop:ui`
4. **不 commit、不 push**。交付内容：改动文件清单（区分"新增改动"和"原本就在工作区里的改动"）、上述三项命令的结果摘要、§10 待确认项的最终取舍。
5. 如果中途因为工具调用次数上限需要停下：先输出"已完成 / 未完成"清单，并明确写「回复『继续』即可接着完成」。
6. 实现过程中自己使用 LocalMCP 时也优先批量：`batch_files` 可用之前，用 `run_powershell` 一次读多个文件，用 `apply_patch` 一次改多个文件。

---

## 10. 风险与待确认问题

| ID | 问题 | spec 默认取舍 | 需要确认 |
| :-- | :--- | :--- | :--- |
| Q1 | 需求返回示例里 stat 不存在的路径显示为 `ENOENT` 失败，但需求正文要求"同 transfer_file 的 stat"（不存在时 `ok:true, exists:false`） | 按正文：`exists:false` 视为成功（D7） | ✅ |
| Q2 | 预算耗尽后的 read 算成功还是失败 | 算成功（`budgetExhausted:true`），计入 `succeeded`，顶层 `truncated:true` | ✅ |
| Q3 | dryRun 是否要求写权限 | 要求（D6，与 edit_file 一致） | 可选 |
| Q4 | edit op 是否支持 `old_string` 简写和行区间替换 | v1 不支持，只支持 `edits[]` | 可选 |
| Q5 | App.jsx 信号环是否本轮一起改 | 推荐一起改（§6.8） | 可选 |
| R1 | 重构 5 个 handler 可能引入行为漂移 | 分两步走；第一步只重构，用现有测试做回归门禁 | — |
| R2 | 不是原子事务，可能出现"写了一半" | description 明示；推荐先 `dryRun` 再执行，原子需求用 `apply_patch` | — |
| R3 | 文本和 structuredContent 双份输出，实际传输最大约 4 MiB+ | 与 read_file 现状一致；预算只按 payload 计算 | — |

---

## 11. 实施清单（建议顺序）

- [ ] S1 filesystem.js 抽出 core 函数和 `EDIT_ITEM_SCHEMA`，给错误加 `code` → 跑现有测试回归
- [ ] S2 filesystem.js 加入 batch 常量、校验、执行、渲染、审计摘要以及 `batch_files` 描述符
- [ ] S3 registry.js 加 `orderedNames`、剥离 `auditSummary`、审计合并
- [ ] S4 audit.js 支持 `batch` 字段
- [ ] S5 copy.js 三语、tool-normalizer.js、context-discovery.js、mesh.js
- [ ] S6 backend.test.js 加 T1–T12，更新工具数
- [ ] S7 README ×3、SKILL.md、AGENTS.md
- [ ] S8（可选）App.jsx + `npm run desktop:ui`
- [ ] S9 `npm run check` && `npm test`，输出交付清单
