# tps

在 footer 的扩展状态行显示当前分支的用户轮数、平均输出速度（TPS）与累计 token 数，每条 assistant 回复的结果持久化到会话。

## 做什么

| 阶段 | 表现 |
|---|---|
| 流式输出中 | `第 3 轮 · ~42.1 token/秒 · 已输出 1.2k token`（字符估算，每 200ms 刷新） |
| 一条 assistant 回复结束 | `第 3 轮 · 平均 42.9 token/秒 · 累计 300 token`（写入 `pi-tps` entry 并常驻） |

显示位置是 `ctx.ui.setStatus("tps", ...)` 写入的**扩展状态行**：内置 footer 在 stats 行（`↑36k ↓4.1k ...`）下面新增的一行，与其他扩展状态按 key 字母序用空格拼接。不替换内置 footer，pi 升级不会失同步。

## 口径

- **轮** = 一条用户消息。一条用户消息触发多次工具调用（多条 assistant 回复）仍算同一轮；失败且没有 `usage` 的回复不写 entry、不计入 token 与平均。
- **平均 TPS** = 累计输出 token / 累计纯解码时间（按 token 加权，不是各轮速度的算术平均）。纯解码时间指首 token 到 `message_end`；每轮的 `usage.output` 由 provider 报，包含 thinking 和工具调用参数（与 pi footer 里 `↓` 的口径同源）。
- **流式期间的「第 N 轮」** = 当前分支的用户消息数（本条消息已计入）；`~42.1 token/秒` 是字符估算（CJK 字符按 0.7 token/字、其他按 4 字符/token），`usage` 要等 `message_end` 才准确（结束时由准确值替换）。
- 代理不报 `usage.output`（值为 0）时，该轮沿用字符估算；只要累计里有过估算轮次，平均速度前就带 `~`（`~平均 42.9 token/秒`）。
- **累计纯解码时间不足 250ms（`MIN_TPS_DECODE_MS`）时不显示速度**，只留 `第 1 轮 · 累计 4 token`。短回复的生成时间只有几毫秒，毫秒级计时会把速度放大成几千 token/秒；流式显示也等过了这 250ms 才上屏。

## 持久化与分支

每条 assistant 回复结束时通过 `pi.appendEntry("pi-tps", { tokens, decodeMs, estimated })` 写一条 custom entry（不参与 LLM 上下文，模型看不到）；用户轮数来自分支上的 user 消息（`entry.type === "message" && message.role === "user"`）。`session_start` / `session_tree` 时用 `ctx.sessionManager.getBranch()` 读**当前分支**的 entries 重算：

| 操作 | 效果 |
|---|---|
| `/reload`、重启、`/resume` | 从会话文件当前分支恢复用户轮数、累计 token 与平均速度 |
| `/tree` 回退到旧节点 | 按新 leaf 的分支重算：轮数数分支上的 user 消息，token/平均取分支上的 `pi-tps` entries；回退点之后的回复与用户消息不计入；旧分支切回去会恢复 |
| 回退后继续聊 | 从回退点继续累加，新内容属于新分支 |
| `/fork` 到早期 user message | 新会话只复制 root → fork 点的路径：轮数含 fork 点那条 user 消息，累计 token 只含它之前的回复 |
| `/clone` | 复制当前完整会话，统计一起带过去 |
| `/new` 新会话 | 没有 entries，状态清空，从第 1 轮开始 |

entry 在 `message_end` handler 里写入（此时 assistant 消息本身还没落盘），所以在 session 树里它位于对应 assistant 消息**之前**，是它的父节点。`/tree` 默认视图隐藏 custom entries；切换到 `all` 过滤能看到 `[custom: pi-tps]`。回退到那条 assistant 消息（或更后的节点）时该轮计入；回退到它之前的 user 消息时不计入。

## 配置

无。

## 调试

1. 发一条普通消息：流式期间 `第 1 轮 · ~xx token/秒 · 已输出 xx token` 每 200ms 跳动，结束后变成 `第 1 轮 · 平均 xx token/秒 · 累计 N token`。
2. 再发一条：轮数变成 `第 2 轮`，平均速度是两轮合起来的总 token / 总解码时间。
3. 验证 short 回复：累计解码不足 250ms 时只显示 `第 1 轮 · 累计 N token`。
4. 验证 `/reload` 与 `/resume`：重载后状态行恢复为之前的轮数与平均，而不是从 0 开始。
5. 验证轮数口径：发一条引发工具调用的消息，工具循环中的多条 assistant 回复应始终是同一个 `第 N 轮`，只有再发一条用户消息才 +1。
6. 验证 `/tree`：回到第 1 轮结束处，轮数应退回 `第 1 轮`；切回原分支应恢复 `第 2 轮`。
7. 验证 `/fork`：选择早期 user message 创建新会话，新会话的轮数停在 fork 点那条 user 消息。
8. 验证中断：流式中 `Esc`/`Ctrl+C`，没有 `usage.output` 时状态清空，不把估算值计入。
9. 验证重置：`/new` 后状态清空、轮数回到 1。

## 陷阱

**轮数不是 `pi-tps` entry 数**：轮数 = 分支上的 user 消息条数；`pi-tps` entry 每条 assistant 回复写一条（工具调用循环会写多条，但轮数不变）。累计 token / 平均速度则把分支上所有 `pi-tps` entries 求和。

**必须用 `getBranch()`，不能用 `getEntries()`**：session 是 append-only 文件，`getEntries()` 返回文件中所有条目，包括 `/tree` 回退掉和旧分支的条目；用它重算会把已经回退的轮次也算进去。`getBranch()` 默认从当前 leaf 沿 parentId 回溯到 root。

**entry 写在 assistant 消息之前**：`message_end` 扩展事件先于 pi 的 session 持久化触发，因此 `pi.appendEntry` 产生的 custom entry 是这条 assistant message 的父节点。这不是巧合下的错误——它保证「回退到该 assistant 消息则计入，回退到其之前的 user 消息则不计入」。

**平均是加权不是算术平均**：平均 TPS = `累计 token / 累计解码时间`，短轮只有几个 token，对总平均影响很小。

**只能靠字符估算流式速度**：`usage` 在流中没有可靠值。估算函数 `estimateTokens` 在 `logic.ts`；结束后优先用 `usage.output`。

**坏 entry 数据会被忽略**：`parseTpsEntry` 校验 tokens/decodeMs 必须是正的有限数，手改坏的条目不计入，不会让扩展抛错。

**失败且没有 `usage` 时不显示也不计数**：`stopReason` 为 `error` / `aborted` 且 `usage.output <= 0` 时清掉状态，不写 entry。

**print / JSON 模式看不到**：`ctx.ui.setStatus` 在 `hasUI=false` 时是空操作；RPC 模式会发 `extension_ui_request`。

**`agent_settled` 只清实时估算值**：正常结束时不触发这里（`streaming` 已为 false）；只有流没走到 `message_end` 就结束的异常路径才会把「已输出」的实时状态清掉。
