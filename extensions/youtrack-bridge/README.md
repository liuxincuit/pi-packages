# youtrack-bridge

让一个 pi 终端按需「监听」指定的 YouTrack Issue：订阅后的新回复会被当作**用户消息**注入当前会话的大模型，模型处理完调用工具把结果写回该 Issue 评论区。不依赖标签切换、不监听全局任务，支持多个终端共用同一个 YouTrack 账号。

## 配置

配置文件路径（用户级扩展数据目录，目录名固定 `youtrack-bridge`）：

```
<agentDir>/extensions/youtrack-bridge/config.json
```

默认 `agentDir` 为 pi 的 agent 目录（通常为 `~/.pi/agent`，由宿主 `getAgentDir()` 决定）。完整示例：

```json
{
  "baseUrl": "https://youtrack.example.com",
  "token": "perm:你的令牌",
  "pollIntervalMs": 15000,
  "acceptUnenveloped": true,
  "pendingReplyReminder": true
}
```

| 字段 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `baseUrl` | 是 | 无 | YouTrack 服务根地址（末尾 `/` 会自动去掉），不内置任何默认地址 |
| `token` | 是 | 无 | YouTrack API Bearer Token，日志与通知中会自动脱敏 |
| `pollIntervalMs` | 否 | `15000` | 后台轮询间隔毫秒数，最小 `5000`（小于 5000 自动夹紧到 5000） |
| `acceptUnenveloped` | 否 | `true` | 是否接收网页手写、无插件信封的评论（关闭后忽略但仍推进游标） |
| `pendingReplyReminder` | 否 | `true` | 收到 `task` 后若模型一轮结束仍未调用回信工具，最多提醒一次 |

环境变量覆盖（非空时优先于配置文件对应项，方便临时切换环境）：

| 环境变量 | 覆盖字段 |
| --- | --- |
| `YOUTRACK_TOKEN` | `token` |
| `YOUTRACK_URL` | `baseUrl` |

配置在会话启动（`session_start`）时读取一次；修改配置后请执行 `/reload` 或重开会话使其生效。若 `token` 或 `baseUrl` 任一缺失，扩展不会发起任何 YouTrack 请求，并提示缺失项与配置文件路径。配置文件 JSON 语法错误或不是对象时会降级使用默认可选参数并给出警告，不会导致扩展加载失败。

安全提醒：配置文件里含明文 token，请确保文件权限仅本人可读，不要提交进 git 仓库。

## API 客户端行为与超时/错误分类

客户端由 `createYouTrackApi({ baseUrl, token, timeoutMs? })` 创建（`api.ts` 导出），返回三个方法：

- `getIssueSummary(key)`：请求 `GET /api/issues/{key}?fields=idReadable,summary,description`，返回 `{ idReadable, summary, description }`。
- `listCommentsPage(key, top = 100, skip = 0)`：请求 `GET /api/issues/{key}/comments`，查询参数带 `fields=id,text,created,author(login)`、`$top`、`$skip`，返回 `CommentItem[]`（非数组响应返回空数组）。
- `createComment(key, text)`：`POST /api/issues/{key}/comments?fields=id`，正文 JSON 为 `{ text }`，返回 `{ id }`。

行为约定：

1. **编码**：响应显式使用 `res.setEncoding("utf8")` 流式解码，多字节汉字/Emoji 跨分块也不会出现 `U+FFFD` 乱码。
2. **超时**：默认 `20_000ms`（常量 `DEFAULT_TIMEOUT_MS`），可用 `timeoutMs` 覆盖；超时后销毁底层 socket 并以「请求超时」错误 reject。
3. **错误分类**：HTTP 非 2xx 抛出 `HttpError`（`err.status` 为状态码，如 401/403 表示认证或权限失败、5xx 表示服务端错误）；超时与网络层断开抛出普通 `Error`。所有错误消息均经 `redactToken` 处理，不会打印请求头或 token 明文。

## 信封协议格式与游标规则

### 评论信封格式

插件写出的每条评论第一行固定为 `[yt-bridge] ` 后跟单行紧凑 JSON，空一行后接正文 Markdown。示例：

```text
[yt-bridge] {"v":1,"msgId":"3f9a1c2e-1234-4abc-9def-0123456789ab","from":"a1b2c3d4e5f6","kind":"task","urgent":false}

请帮忙看一下这个方案的并发处理是否合理。
```

字段说明：

| 字段 | 说明 |
| --- | --- |
| `v` | 协议版本号，当前为 `1` |
| `msgId` | 写入前生成的 UUID，用于跨进程去重（本端记住最近 100 个已处理 msgId） |
| `from` | 发送方 pi 会话的 `peerId`（12 位十六进制随机串，会话内固定、不同会话不同） |
| `kind` | `task`（任务/提问，需处理并回写）/ `reply`（回复，缺省回写类型）/ `notice`（纯知会，不触发模型）；非法或缺省归一为 `task` |
| `urgent` | 仅布尔 `true` 视为加急；其他值一律为 `false` |

解析规则：只读取评论**第一行**，匹配 `^\[yt-bridge\]\s+(\{.*\})\s*$` 后做 JSON 解析；`msgId` 与 `from` 必须为非空字符串。任何不满足条件的首行（含网页手写评论、正文后续行里出现的 `[yt-bridge]` 字样）都视为无信封评论，注入模型前会剥离合法信封首行，只把正文交给模型。

### 游标与增量拉取规则

1. **游标结构**：每个订阅 Issue 保存 `{ created, idsAtCreated }`：`created` 为已消费的最大服务端评论时间戳（毫秒），`idsAtCreated` 为该时间戳上已消费的评论 ID 集合。
2. **首次订阅不回放历史**：订阅时刻分页读完现有评论，取最大 `created` 作为初始游标（无评论时为 `-1`）。不使用本地时钟，免疫本机与服务器时钟差。
3. **同毫秒不丢消息**：新评论判新条件为 `created > 游标.created`，或 `created == 游标.created` 且评论 ID 不在 `idsAtCreated` 中。同一毫秒连发多条评论也能逐条收齐。
4. **分页拉全 + 单轮投递上限**：每次轮询用 `$top=100` 配合 `$skip` 分页一直拉到最后一页（默认最多 500 页安全阀），在本地按 `(created, id)` 升序重排后再过滤游标，不受服务端排序或超过 200 条截断的影响。单轮投递处理的新评论默认最多 1000 条，超出的部分游标停在已处理末尾，下一轮接着续拉。
5. **推进时机**：只有在本端消息/重复消息/按配置忽略的消息（直接推进）以及模型消息成功交给 `sendUserMessage` 之后，游标和已处理 `msgId` 才持久化到会话快照。网络失败、`sendUserMessage` 抛错或 `bridge_reply` 发送失败都不会误推进游标。

## 斜杠命令与模型工具用法

### 斜杠命令（仅当前会话生效）

| 命令 | 参数 | 作用 |
| --- | --- | --- |
| `/yt-watch` | `<ISSUE-KEY> [ISSUE-KEY...]` | 订阅一个或多个指定 Issue（如 `/yt-watch DEMO-123 DEMO-124`）。前缀大小写不敏感（`demo-123` 会自动归一为 `DEMO-123`）。重复订阅幂等 |
| `/yt-unwatch` | `<ISSUE-KEY>` | 取消订阅指定 Issue（如 `/yt-unwatch DEMO-123`）。全部取消后自动停止轮询定时器 |
| `/yt-watches` | 无 | 在界面显示当前会话 `peerId`、所有监听中的 Issue、游标时间与是否已注入背景 |

命令结果通过界面通知展示，不会作为消息写入模型上下文。订阅状态与游标保存在当前会话文件中，重开/恢复同一会话会继续监听；新建会话不共享订阅。

### 工具默认隐藏与按需搜索加载

`bridge_reply` 和 `bridge_subscribe` 注册时设置了 **`exposure: "deferred"`**：它们不是常用工具，**默认不声明给模型**（不出现在模型的工具列表、不占初始上下文，也不出现在 codemode 的工具清单里）。

- **想让模型主动使用时**：直接告诉模型用工具搜索找它们，例如「用工具搜索加载 bridge_reply」。`tool_search` 和 codemode 里的 `searchTools()` 都能搜到并激活（激活状态按会话分支记录，重开/分支切换保持一致）。
- **收到评论需要回信时**：注入文本的「处理要求」附带提示——需要回复时调用 `bridge_reply` 工具；若模型当前工具列表还没有 `bridge_reply`，先通过工具搜索（`tool_search` 或 `searchTools`）加载它再调用。具体的回写约束（只准用 `bridge_reply`，禁止 skill 脚本如 `add_comment.js`、`curl`、直接调接口等其他方式）写在工具加载后的 `promptGuidelines` 里，不重复放在每条注入消息中。这样平时模型完全不知道有这两个工具，收到消息时也能自助找到回信工具完成闭环，避免其他方式绕过信封造成回流。

### 模型工具

| 工具名 | 参数 | 说明 |
| --- | --- | --- |
| `bridge_reply` | `text`（必填 string）、`issue`（可选 string）、`kind`（可选 `"reply" \| "task" \| "notice"`，默认 `"reply"`）、`urgent`（可选 boolean，默认 `false`） | 向目标 Issue 写评论并自动加首行信封。`issue` 缺省取最近一次收到消息的来源 Issue；两者都没有时返回错误且不发送。发送成功返回评论 ID |
| `bridge_subscribe` | `action`（必填 `"watch" \| "unwatch"`）、`issue`（必填 string） | 供模型在对话中自行订阅或取消订阅某个 Issue（效果同 `/yt-watch` / `/yt-unwatch`） |

调用示例（模型侧）：

- 处理完对端任务后回信：`bridge_reply({ text: "已检查，建议把锁粒度改到行级……" })`（自动写回来源 Issue，类型为 `reply`）
- 主动给对端派一个新任务并期望回复：`bridge_reply({ issue: "DEMO-124", kind: "task", text: "请评估方案 B 的耗时" })`
- 模型发现需要跟进另一个 Issue：`bridge_subscribe({ action: "watch", issue: "DEMO-125" })`

## 行为细节、错误降级与安全注意事项

### 身份识别：同一账号下看信封，不看作者

多个 pi 终端（甚至同一台机器上的多个窗口）完全可能共用同一个 YouTrack 账号，评论的 `author.login` 完全相同。本扩展**绝不使用作者字段区分本端与对端**：

1. **本端身份标识 `peerId`**：每个会话首次启动时生成 12 位随机 ID 并写入会话快照，同一会话恢复后保持不变，不同会话互不相同。
2. **双保险防回流**：
   - 信封 `from` 等于本会话 `peerId` 的评论一律丢弃，绝不注入模型；
   - `bridge_reply` 返回的评论 ID 也会记入本会话已发评论集合（最多保留最近 200 条），与信封共同防止「自己刚发的评论绕一圈又当用户消息发给自己」。
3. **去重**：信封 `msgId` 已处理过的评论不再重复投递（最多保留最近 100 个 `msgId`）。两条 `author` 相同的评论只要 `from`（`peerId`）不同，就会正常作为对端消息接收。

### 回复注入与投递时机

- 新评论以**用户消息**（`pi.sendUserMessage`）注入模型，同一 Issue 同一轮的多条评论会合并成一条消息，按时间先后排列，减少连开多个 turn 的开销。
- **首次注入带背景**：某订阅 Issue 第一次向模型投递评论时会附带 Issue 标题与描述摘要（截断至 2000 字符）；之后只带评论正文。
- **回写方式约束**：注入消息只保留「需要回复时调用 `bridge_reply`（缺省写回本 Issue），未加载先搜 `tool_search`/`searchTools`」这一指针及本次评论类型/上下文信息；「禁止用 skill 脚本（如 `add_comment.js`）、`curl`、直接调接口等其他方式」「不要只在终端输出结论」「reply 非必要不再回复」等固定约束写在 `bridge_reply` 的 `promptGuidelines`，工具加载后由系统提示注入，避免每条消息重复。
- **投递策略**：
  - 会话空闲（`ctx.isIdle()` 为真）：立即触发新 turn。
  - 模型正在执行任务：默认以 `followUp` 排队，等本轮自然结束（没有后续工具调用）后再处理。
  - 加急（信封 `urgent: true`）：以 `steer` 排队，在当前工具批次执行完后、下一次请求模型前插入上下文。
- **注意 `steer` 不是硬中断**：它不能打断一条正在运行的长 bash 命令（例如跑 10 分钟的构建），只能等当前工具批次结束。遇到紧急失控请用户在终端按 `ESC` 中止。
- **轮询不碰标签**：本扩展只读写评论，不会新增、移除或切换 Issue 的任何标签，也没有「切标签交接所有权」的竞态。

### 用 `kind` 防两个 AI 礼貌互回死循环

| 收到评论的 `kind` | 对模型的处理 | 对界面的处理 |
| --- | --- | --- |
| `task`（缺省） | 作为任务/问题处理，注入文本明确要求完成后调用 `bridge_reply` 写回该 Issue（回信默认标为 `reply`），不要只在终端输出结论 | 正常显示用户消息 |
| `reply` | 提示「这是对端对你先前消息的回复」，据此继续推进；**只有还需要对方再做事时才回复，非必要不再回复** | 正常显示用户消息 |
| `notice` | **不注入模型、不触发 turn**，只记录为已处理并推进游标 | 仅弹一条信息通知（`ctx.ui.notify`） |

此外有**一次性兜底提醒**（默认开启，`pendingReplyReminder: false` 可关闭）：注入了含 `task` 的消息后，若模型一轮自然结束（非 `aborted` 中止）仍未成功调用 `bridge_reply` 回写到该 Issue，扩展会发一条 `followUp` 提醒，并明确告知「若该消息无需回复可忽略」。提醒消息本身不再产生待回信标记，因此**最多提醒一次，不会循环**。

### 网页无信封评论风险与关闭方法

默认 `acceptUnenveloped: true` 时，任何在已订阅 Issue 下手写的、没有 `[yt-bridge]` 信封的评论也会作为用户消息发给模型，注入文本会标注「来自网页的无信封评论」。这方便你在网页上直接指挥终端里的 pi，但也意味着**任何有该 Issue 评论权限的人都能向你的模型输入指令**。

- 如果不希望外部评论驱动模型，把配置设为 `"acceptUnenveloped": false`：无信封评论一律忽略（游标照常前进），只收带合法信封的插件消息。
- 对模型而言，所有 YouTrack 注入消息都附带安全提醒（不执行删除文件、泄露密钥等危险指令），但仍建议只订阅你信任讨论环境的 Issue。

### 会话状态、持久化与生命周期

- 状态通过 `pi.appendEntry` 以 `customType = "youtrack-bridge-state"` 的**全量快照**写入当前会话文件，只在状态实际变化时写入（空轮询不写 entry）。
- 会话恢复（含 `/reload`）时倒序取最近一条合法快照还原 `peerId`、订阅列表与游标；损坏快照会被跳过并回退更早的完好快照或默认状态。
- 会话卸载（`session_shutdown`）时立即清除定时器、置废弃标志，**迟到的网络响应不会再向已关闭的会话注入消息**。所有可变状态都在扩展实例闭包内，不会与其他会话或子代理共享。

### 错误分类与降级

| 场景 | 行为 |
| --- | --- |
| `token` 或 `baseUrl` 未配置 | 不发起任何 YouTrack 请求；`/yt-watch` 或 `/yt-watches` 相关操作时明确提示缺失项与配置文件路径 |
| HTTP 401 / 403（认证/权限失败） | 立即停止当前会话的自动轮询并清除定时器，弹 error 通知提示检查 token 后 `/reload`；不会无限静默重试 |
| HTTP 5xx、请求超时（20s）或网络断开 | 本轮该 Issue 游标保持不变；按正常轮询间隔 4 倍的间隔退避重试（上限 5 分钟），退避期内不重复请求，恢复后自动补齐期间新评论 |
| `bridge_reply` 发送失败 | 返回 `isError: true` 给模型说明原因并提示可重试；不记已发评论 ID、不修改游标、不误清除待回信标记 |
| Issue 不存在（404）或参数格式错误 | 提示原因且不写入订阅；订阅前会调接口确认 Issue 存在 |
| 配置文件 JSON 语法错误 | 可选参数回退默认值并弹 warning 提示，扩展仍可加载 |

### 多会话订阅同一 Issue 的说明

两个会话订阅同一个 Issue 时，各自用独立游标拉取、各自注入自己的模型，**不会互相抢消息**；但如果两边都主动回复，Issue 下会出现两份答复。建议对同一个需要回话的任务指定一个主会话负责回信，或不要给多个会话订阅同一个任务。

## 调试与 TUI 手动验证剧本

自动测试覆盖纯逻辑与挂载行为，以下剧本用于在真实 TUI + 真实 YouTrack 环境做端到端验证。开始前请准备两个你有权限评论的测试 Issue（下文用 `<A>`、`<B>` 指代它们的编号，如 `PROJ-101`），并在配置文件或环境变量中配好 `baseUrl` 与 `token`。

前置准备：

```bash
npm test
pi install .   # 仓库根本地路径安装（仅本地开发机器；改完代码在 TUI 里 /reload）
```

主路径与边界验证步骤：

1. **订阅不回放历史**：在 `<A>` 下先手动写一条网页评论。启动 pi 执行 `/yt-watch <A>`。预期：提示已开始监听、从最新评论起算；模型**不会**收到刚才那条历史评论。
2. **网页无信封评论到达（默认接收）**：在 YouTrack 网页给 `<A>` 再发一条评论「请回复当前时间戳，并写一句话总结你的状态」。预期：几秒内终端收到 `[YouTrack 消息]`（含 `Issue: <A>` 且来源标注「来自网页的无信封评论」）的用户消息，首次消息附带 `<A>` 标题与描述背景。
3. **模型自动回信闭环**：让模型处理上一步的请求（注意工具默认隐藏）。预期：模型若尚未加载 `bridge_reply` 会先通过工具搜索找到并加载它，随后自动调用（`issue` 未传时默认写回 `<A>`）；你查看 `<A>` 评论区能看到一条首行带 `[yt-bridge] {"v":1,...}` 信封的回复；本端终端**不会**把自己刚发的这条评论再当成新用户消息触发第二轮（无自循环）。
4. **双 pi 互发且同账号不互丢**：另开一个 pi 窗口（可用不同 cwd 或 `--session-dir` 隔离会话）执行 `/yt-watch <B>`。在窗口 1 里告诉模型「请用 bridge_reply 向 `<B>` 发一条 kind 为 task 的消息，请对方算 7*8 并回给你」。预期：窗口 2 收到 `kind=task` 消息、自动算出 56 并调用 `bridge_reply` 回写；窗口 1 收到这条 `kind=reply` 回复并继续工作，随后两边停止互回（无礼貌互回死循环）。两边评论的 `author` 虽然是同一个账号，但都能正确收到对方消息、忽略自己的消息。
5. **执行中收到消息排队**：在窗口 1 让模型跑一个稍长的任务（如 `sleep 20` 后输出结果），趁执行中由另一窗口通过 `bridge_reply` 发一条普通消息到 `<A>`。预期：消息先以 `followUp` 排队，等当前轮结束后再注入模型；若发的是 `urgent: true` 的 `kind: "task"`，则在当前工具批结束后于下一模型请求前注入（正在跑的 bash 本身不被打断）。
6. **notice 不触发模型**：用 `bridge_reply({ issue: "<A>", kind: "notice", text: "仅同步进度，无需处理" })` 从另一窗口发一条知会。预期：本端只弹界面通知，不启动新的模型 turn，`/yt-watches` 中游标已推进。
7. **持久化与恢复**：执行 `/yt-watches` 记下 `<A>` 游标；退出 pi 后重新恢复该会话（`pi --continue` 或会话选择器），再次 `/yt-watches`。预期：`peerId` 与游标与退出前一致；此时网页发一条新评论仍能收到。执行 `/yt-unwatch <A>` 后再发评论，不再收到。
8. **认证失败降级**：临时把环境变量 `YOUTRACK_TOKEN` 改成无效值并 `/reload`，触发一次轮询。预期：弹一次认证失败 error 通知、轮询停止，不会每 15 秒刷错误。
9. **关闭网页评论接收**：在配置中设 `"acceptUnenveloped": false` 并 `/reload`，在网页手写一条评论。预期：该评论不进入模型，游标照常前进；而带信封的对端消息仍能收到。




