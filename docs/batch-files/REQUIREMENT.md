# 需求：给 LocalMCP 新增批量文件工具 `batch_files`

> 目标仓库：`D:\workspace\local-mcp-wt-droid`（当前分支 `feat/droid`，工作区已有未提交改动，不要覆盖或回滚它们）
> 背景：Gemini Web 等聊天客户端对单轮工具调用次数有上限。LocalMCP 现在 `read_file` / `write_file` 一次只能处理一个文件，探索和新建文件阶段调用次数涨得很快，一轮干不了多少活就被客户端截断。`apply_patch` 已支持多文件批量修改，`edit_file` 已支持单文件多处编辑（`edits[]`，上限 50），缺的是批量读、批量写和混合批量操作。

## 目标

新增一个 MCP 工具 `batch_files`，一次调用执行多个文件操作并返回合并结果，让客户端用 1 次调用完成原来 N 次调用的工作。

## 工具设计

### 入参

```json
{
  "operations": [
    { "op": "read",  "path": "D:\\proj\\src\\a.js" },
    { "op": "read",  "path": "D:\\proj\\src\\b.js", "startLine": 1, "endLine": 200 },
    { "op": "write", "path": "D:\\proj\\src\\c.js", "content": "...", "mode": "create" },
    { "op": "edit",  "path": "D:\\proj\\src\\d.js", "edits": [{ "old_string": "...", "new_string": "..." }] },
    { "op": "stat",  "path": "D:\\proj\\src\\e.js" },
    { "op": "list",  "path": "D:\\proj\\src" }
  ],
  "continueOnError": true,
  "dryRun": false
}
```

- `operations`：数组，1–50 项。`op` 取值：`read` / `write` / `edit` / `stat` / `list`。
- 每种 op 的字段与现有单文件工具保持一致，复用其参数语义：
  - `read`：`path`，可选 `startLine` / `endLine` / `maxBytes` / `encoding`（同 `read_file`）。
  - `write`：`path` / `content`，可选 `mode`（`create` / `overwrite` / `append`，默认 `overwrite`？与 `write_file` 默认保持一致）、`encoding`。
  - `edit`：`path` + `edits[]`（同 `edit_file` 的 edits 数组语义，含 `replace_all` / `expected_replacements`）。
  - `stat`：`path`，返回大小、修改时间、是否目录（同 `transfer_file` 的 stat）。
  - `list`：`path`，返回目录条目（同 `list_directory` 的核心字段，深度默认 1）。
- `continueOnError`：默认 `true`。为 `false` 时任一操作失败即停止后续操作，已执行的如实报告。
- `dryRun`：默认 `false`。为 `true` 时只校验（路径、权限、edit 的 old_string 是否命中、write 的 mode 冲突），不落盘。
- v1 不做：删除、移动、shell、跨工具通用 batch。删除类操作风险高，不进批量工具。

### 返回

```json
{
  "ok": true,
  "total": 6,
  "succeeded": 5,
  "failed": 1,
  "results": [
    { "index": 0, "op": "read", "path": "...", "ok": true, "content": "...", "truncated": false },
    { "index": 2, "op": "write", "path": "...", "ok": true, "bytesWritten": 1234, "sha256": "..." },
    { "index": 4, "op": "stat", "path": "...", "ok": false, "error": "ENOENT: ..." }
  ]
}
```

- `results` 与 `operations` 一一对应、顺序一致，每项带 `index` / `op` / `path` / `ok`，失败项带 `error`。
- 顶层 `ok` = 全部成功；部分失败时 `ok: false` 但仍返回全部已执行结果，不要抛异常丢掉成功项。
- 读结果沿用 `read_file` 的截断规则并标注 `truncated`；另外设总返回大小上限（建议 2 MB），超出时对后续 read 结果截断并在顶层标注 `truncated: true`，避免撑爆客户端上下文。
- 写 / 编辑结果带 `bytesWritten` 与 `sha256`（与 `write_file` 现有返回一致）。

### 语义与安全

- 顺序执行（不并行），保证同一文件先写后读等依赖关系可预期。
- 每个路径都走现有的 allowed roots 校验与路径规范化，任一路径越界只让该项失败（或在 `continueOnError: false` 时中止），不能绕过现有文件工具的任何校验。
- 权限分级：只要 operations 里含 `write` / `edit`，整次调用按写操作走现有授权流程；纯 `read` / `stat` / `list` 按只读处理。工具的权限元数据要能表达这一点，参考现有工具在 registry 里的分级方式。
- 审计日志：一次调用记一条日志，包含操作数、各 op 计数、成功/失败数；不要把文件 content 写进日志。
- 单次 operations 上限 50、单文件 write content 上限与 `write_file` 一致、总入参大小设合理上限，超限时整次调用直接报错并说明上限。

## 实现要点（按现有代码结构）

- 实现放在 `src/tools/filesystem.js`，复用现有 read/write/edit/stat/list 的内部函数，不要复制一份逻辑；如果现有实现是直接挂在工具 handler 上的，先抽内部函数再让单文件工具和批量工具共用。
- 在 `src/tools/registry.js` 注册新工具：name、description（英文，简洁，写明 batch / multiple files 关键词，方便模型选工具）、inputSchema、权限分级。
- 检查 `src/ui/copy.js`（三语文案）、`src/ui/tool-normalizer.js`、`src/core/context-discovery.js` 里是否有工具清单 / 展示名 / 分类需要同步新增 `batch_files`，有则一并补齐三语。
- 工具描述里明确引导模型：需要读 / 写多个文件时优先用 `batch_files` 一次完成，不要逐个调用单文件工具；多文件修改仍可用 `apply_patch`。
- 不改现有单文件工具的行为与 schema，保证向后兼容。

## 测试

在现有测试体系（`scripts/backend.test.js` 或合适的测试文件）新增用例，至少覆盖：

1. 批量读 3 个文件，结果顺序与内容正确。
2. 批量写 2 个新文件 + 编辑 1 个文件，落盘内容正确，返回含 sha256。
3. 混合成功/失败（读不存在的文件），`continueOnError: true` 时其余照常执行，失败项带 error，顶层 `ok: false`。
4. `continueOnError: false` 时失败后后续操作未执行。
5. `dryRun: true` 不落盘，且能报出 edit 的 old_string 不命中。
6. 路径越界（allowed roots 之外）被拒绝。
7. operations 超过 50 项被拒绝。
8. 纯读批量不触发写授权分级，含写操作时按写分级（按现有测试方式验证元数据即可）。

验证门禁（仓库 AGENTS.md 要求）：`npm run check`、`npm test` 全过；若动了桌面端 UI 文案，再跑 `npm run desktop:ui`。

## 交付要求

- 不要提交 commit，不要推送；完成后给出改动文件清单、测试结果摘要。
- 如果中途因工具调用次数上限需要停下，先输出已完成 / 未完成清单，并明确写「回复『继续』即可接着完成」，不要默默停。
- 后续自己使用 LocalMCP 工具时也请优先批量：探索阶段用 `batch_files` 一次读多个文件，新建多个文件一次写完，减少调用次数。
