# Design

## Context

架构图（订阅模型、泳道交互、信封过滤与回信闭环）：[pi-bridge-通信架构.excalidraw](./pi-bridge-通信架构.excalidraw)（源文件）与 [pi-bridge-通信架构.html](./pi-bridge-通信架构.html)（双击离线查看/编辑，编辑后 Ctrl+S 另存覆盖同目录同名 `.excalidraw`）。

pi 扩展入口约定为 `extensions/<名字>/index.ts`，同目录辅助模块不会被重复加载；测试用 Node ≥ 22 原生类型剥离跑 `node --test "extensions/**/*.test.mts"`，扩展不得依赖未安装的第三方包。宿主提供的 `@earendil-works/pi-coding-agent` 导出 `getAgentDir()`，扩展上下文提供 `ctx.isIdle()`、`ctx.sessionManager.getEntries()`、`ctx.ui.notify()`、`pi.appendEntry()`、`pi.sendUserMessage()` 与 `pi.registerMessageRenderer()`。

已核实的宿主消息注入语义（pi 本机源码）：
- `pi.sendUserMessage(text, options)` 在会话空闲时立即开启新 turn；streaming 时按 `options.deliverAs` 入队。
- `deliverAs: "steer"` 在当前工具批次全部执行完、下一次请求模型前注入上下文，不会打断正在执行的单条 bash。
- `deliverAs: "followUp"` 在 agent 自然收尾（无剩余工具调用与 steering 消息）后才被取出继续执行。

前期未入库的 Node 脚本原型已验证 YouTrack 评论接口（`GET/POST /api/issues/{key}/comments?fields=id,text,created,author(login)`，Bearer token 认证，需显式处理 UTF-8 分块拼接避免乱码）。`extensions/_shared/kit-config.ts` 尚不存在，本扩展不依赖它。

## Goals / Non-Goals

**Goals:**
- 纯逻辑与 IO/宿主回调解耦：信封编解码、游标筛选推进、评论过滤去重、投递策略与注入文案拼装全部做成不碰网络与 pi API 的纯函数，直接用 `node --test` 覆盖。
- 会话级隔离：订阅关系、游标与 `peerId` 只存在于当前会话，关会话即停轮询，恢复会话可续传。
- 同一 YouTrack 账号下可靠区分本端/对端，杜绝自循环和双向礼貌互回死循环。

**Non-Goals:**
- 不做基于标签或 assignee 的全局任务派发，不修改 Issue 标签、状态或指派人。
- 不支持多 pi 会话共享同一个游标或做跨进程消费队列（多个会话订阅同一 Issue 时各自独立消费是预期行为）。
- 不做大文件附件协议（沿用 YouTrack 评论文本；用户可自行在网页传附件并在评论里放链接）。
- 不在本变更中接入尚未落地的 `kit-config.ts` 统一配置模块，也不发布 npm 版本。

## Decisions

### 1. 目录与模块划分

```
extensions/youtrack-bridge/
  index.ts           # 扩展入口：注册命令/工具/事件/渲染器、定时器生命周期与副作用接线
  logic.ts           # 纯函数：信封解析与生成、游标增量筛选、评论过滤、注入文案与投递决策
  config.ts          # 读取并校验 config.json 与环境变量，路径解析与默认值
  api.ts             # 零依赖 http/https 客户端：封装 fetchComments 分页、createComment、getIssue 摘要
  logic.test.mts     # 纯逻辑单测（游标边界、同毫秒评论、信封容错、去重、kind 文案等）
  config.test.mts    # 配置合并与校验单测（用临时目录/纯函数，不碰真实用户目录）
  README.md          # 配置、命令、工具、协议格式与 TUI 手动调试剧本
```

沿用 `deepseek-web` 的 `logic.ts` 纯函数 + `*.test.mts` 分层方式。不在目录内放 `package.json`。

### 2. 信封格式：纯文本首行 JSON 前缀

评论首行固定为：
```
[yt-bridge] {"v":1,"msgId":"<uuid>","from":"<peerId>","kind":"task","urgent":false}
<空行>
<正文 Markdown>
```
- 首行正则 `^\[yt-bridge\]\s+(\{.*\})\s*$` 匹配后 `JSON.parse`，校验 `msgId`（非空字符串）与 `from`（非空字符串）必填；`kind` 只认 `task`/`reply`/`notice`，缺省或非法值归一为 `task`；`urgent` 缺省 `false`。解析或校验失败一律视为「无信封评论」。
- 为什么用纯文本首行而非 HTML 注释：YouTrack 网页上肉眼可见来源与 msgId，方便联调排查；不依赖 Markdown 渲染器对 HTML 注释的隐藏行为；正文其余行随意写不会干扰解析（只读第一行）。
- 为什么不只用评论 ID 去重而保留 `msgId`：评论 ID 是服务端生成的（写评论前不知道），而 `msgId` 在写评论前生成、可用于内容级幂等去重；两者都记录，双保险。

### 3. 游标模型：服务器 `created` 毫秒 + 同毫秒已见评论 ID 集合

每个订阅 Issue 的游标结构：
```ts
type Cursor = {
  created: number;      // 已消费的最大服务端评论 created（毫秒）
  idsAtCreated: string[]; // created 恰好等于该值且已消费的评论 id
};
```
- **不用本地 `Date.now()` 或本地接收时间做游标**：本地与 YouTrack 服务器可能有时钟偏差，统一用服务端返回的 `created` 比较可免疫时钟漂移。
- **不只用 `>` 比较 `created`**：同一毫秒可能写入多条评论（尤其是批量或脚本写入），用 `c.created > cursor.created || (c.created === cursor.created && !cursor.idsAtCreated.includes(c.id))` 判新，推进游标时取本批最大 `created` 并收集该毫秒全部已消费评论 ID。
- **首次订阅初始化**：订阅时调用一次 `getIssue`（拿 `summary`、`description` 摘要供首次注入背景）和评论列表，取现有评论中最大 `created`（及该毫秒所有评论 ID）作为初始游标；若还没有任何评论，游标为 `{ created: -1, idsAtCreated: [] }`。不用本地时间初始化，避免「服务器时钟快/慢导致漏收订阅后第一条」。
- **拉取与分页**：`api.ts` 用 `GET /api/issues/{key}/comments?fields=id,text,created,author(login)&$top=100&$skip=N` 按 `$skip` 累加循环拉取直到一页返回不足 100 条（另设最大页数保护防接口异常死循环），**分页必须拉到最后一页再过滤游标**——若只在拉到前 1000 条就停止分页，历史评论超过 1000 条的 Issue 会永远漏掉排在末尾的新评论。拉到后本地按 `(created, 字符串id)` 升序排序再过滤游标；单轮「投递处理」的新评论上限默认 1000 条（可调），若超出上限只投递前 1000 条，游标只推进到这 1000 条的最后一条（同毫秒只标记实际投递的 ID），剩余部分下一轮在游标后继续拉取投递。这彻底避开原型「固定 `$top=200` 导致超过 200 条后永远拿不到新评论」的缺陷。

### 4. 会话状态持久化：append-only 快照 + 倒序取最新

- 自定义条目 `customType = "youtrack-bridge-state"`，用 `pi.appendEntry` 写入；恢复时遍历 `ctx.sessionManager.getEntries()` 倒序找第一条匹配条目取 `data`（参照 `model-profiles` 的做法）。
- 每次写入**全量快照**而非增量事件，恢复逻辑无需重放状态机，简单且不会错位：
  ```ts
  type PersistedState = {
    peerId: string;
    watches: Record<string, { cursor: Cursor; backgroundInjected: boolean }>;
    seenMsgIds: string[];      // 有界保留最近 100 个已投递 msgId，防重复注入
    sentCommentIds: string[];  // 有界保留最近 200 条本端已写评论 ID
    lastSourceIssue: string | null;
  };
  ```
- 仅在状态实际变化时（订阅变更、游标推进、成功回信）写快照；无新评论的空轮询不写 entry，避免 session 文件膨胀。
- `peerId` 首次创建会话状态时用 `randomUUID().slice(0, 12)` 生成，之后随快照恢复不变。**按会话而非按机器/安装生成**：同一台机器开两个 pi 窗口、或同一台机器两个不同会话订阅同一对端时，`peerId` 都不同，不会互相把对方当「自己」过滤掉。
- 回退说明：若会话恢复后从 entry 还原的 `sentCommentIds` 之外还有更早本端评论漏拉，信封 `from === peerId` 仍会兜住本端消息，双机制互补。

### 5. 过滤顺序与游标推进时机

对一批拉回来的候选评论按 `(created, id)` 排序后依次处理：
1. 游标过滤（增量边界内）→ 更新本地临时游标位置（确保无论后续是否投递，游标都能往前走，不卡在同一批垃圾消息上）；
2. 本端过滤：信封 `from === 当前 peerId` 或评论 `id ∈ sentCommentIds` → 跳过投递；
3. `msgId` 去重：`msgId ∈ seenMsgIds` → 跳过投递；
4. 无信封评论：若 `config.acceptUnenveloped === false` → 跳过投递；否则标记来源为「网页无信封评论」；
5. `kind === "notice"`：调用 `ctx.ui.notify(..., "info")` 在界面提示（不进模型上下文、不触发 turn），记录 `msgId` 防重复通知；
6. 其余评论入待注入批次：同一轮、同一 Issue 的多条可投递评论**合并成一条用户消息**注入（内部用分隔线逐条列出评论与信封元信息），减少一次涌入多条时连开多个 turn 的开销；不同 Issue 的消息分批注入。

游标和 `seenMsgIds` 在**成功调用 `pi.sendUserMessage`（或 `sendMessage` 排队接口）之后**落盘快照。若 `sendUserMessage` 抛错，游标不推进到该批末尾（保守重拉 + `msgId` 去重兜底，宁可重试也不丢消息）。

### 6. 投递与 turn 触发

- 每轮处理完某个 Issue 的批次后检查 `ctx.isIdle()`：
  - 空闲：`pi.sendUserMessage(payload)`（不传 `deliverAs`）立即触发 turn。
  - 忙碌（streaming）：批次内任一条消息 `urgent === true` 时 `deliverAs: "steer"`，否则 `"followUp"`，调 `pi.sendUserMessage(payload, { deliverAs })`。
- 串行化保护：单轮 `tick` 用运行中标志位防重入（上一次 HTTP 还没返回时下一轮定时器直接跳过），避免慢网络下并发拉取导致重复投递同一批评论；请求超时设为 20 秒（短于轮询退避上限，避免请求悬挂堆积）。
- 兜底提醒（防漏回）：注入含 `kind === "task"` 的消息时把对应 Issue 记入内存 `pendingReplyIssues`。监听 `tool_execution_end`，当 `event.toolName === "bridge_reply"` 且无错误时，将参数 `issue`（或默认解析出的来源 Issue）从 `pendingReplyIssues` 移除。监听 `agent_end`：若 `pendingReplyIssues` 非空且本轮 `stopReason !== "aborted"` 且未触发过本批提醒，则用 `deliverAs: "followUp"` 的 `sendUserMessage` 发一次提醒（列出尚未回信的 Issue，并说明「若无需回复可忽略，无需再次回信」），随后清空这些 Issue 的提醒标记，**绝不因提醒消息本身再次生成 pending**，保证最多提醒一次、不形成提醒循环。

### 7. 注入文案模板（面向模型的契约）

单条消息渲染为以下结构（多条合并时每段重复正文块，共用顶部说明与底部指令）：
```
[YouTrack 消息] Issue: DEMO-123 | 来源: 对端 peerB（kind=task）或「网页无信封评论」或「对端 pi 实例」
首次注入时附加：
Issue 标题：<summary>
任务背景（描述摘要，截断至 2000 字符）：<description>

对方内容：
<评论正文（已剥离信封首行）>

---
处理要求：
- kind=task：完成后调用 bridge_reply 工具把结果写回 DEMO-123（无需手动写文件或执行脚本），不要只在终端输出结论。
- kind=reply：这是对端对你先前消息的回复，请据此继续推进工作；只有还需要对方再做事时才调用 bridge_reply，非必要不再回复。
- 网页无信封评论：视为来自 Issue 评论区的人工补充输入处理。
```

### 8. 命令与工具接口

- `/yt-watch <ISSUE-KEY> [ISSUE-KEY...]`：
  - 校验 token 已配置、参数形如 `/^[A-Z0-9]+-\d+$/i`（统一转大写前缀如 `demo-1` → `DEMO-1`）；
  - 调 `getIssue` 验证 Issue 存在（不存在/404 时提示并不订阅），成功后初始化游标并写快照；
  - 重启定时器（若无订阅则停掉定时器）。返回 TUI 确认信息。
- `/yt-unwatch <ISSUE-KEY>`：移除订阅并写快照；空列表时停止定时器。
- `/yt-watches`：用 `ctx.ui.notify` 或命令返回文本展示每个订阅的 `issue`、`cursor.created` 格式化时间与是否已注入背景。命令输出默认只进 TUI 不进模型上下文（与 `skill-management` 的惯例一致）。
- `bridge_reply` 工具参数（TypeBox）：
  - `issue`（可选 string）：目标 Issue 编号，缺省取 `lastSourceIssue`；两者皆无则返回 `isError` 结果提示必须指定 `issue`。
  - `text`（必填 string）：正文。
  - `kind`（可选 enum `task | reply | notice`，默认 `"reply"`）：模型主动发起新任务给对端时可显式传 `"task"`。
  - `urgent`（可选 boolean，默认 false）。
  成功后记录返回评论 ID 与快照，工具返回 `已回复 DEMO-123（评论 ID: ...）`。
- `bridge_subscribe` 工具参数：`action`（`"watch" | "unwatch"`）与 `issue`（string），复用与命令相同的订阅函数，使模型在对端说「另外开个 DEMO-200 讨论」时能自己订阅新 Issue。

### 9. 配置与 API 客户端

配置文件 `join(getAgentDir(), "extensions", "youtrack-bridge", "config.json")`（与 `deepseek-web` 相同的「用户级扩展数据目录」约定；`getAgentDir()` 兼容自定义 agent 目录）：
```json
{
  "baseUrl": "https://youtrack.example.com",
  "token": "perm:...",
  "pollIntervalMs": 15000,
  "acceptUnenveloped": true,
  "pendingReplyReminder": true
}
```
- 优先级：环境变量 `YOUTRACK_URL` / `YOUTRACK_TOKEN` **覆盖**配置文件同名字段（方便临时切换环境与 CI），其余字段取配置文件，缺省用默认值（`pollIntervalMs` 默认 15000、最小夹紧到 5000 防打爆服务器）。`baseUrl` 与 `token` **均无默认值**，任一未配置时系统不发起 YouTrack 请求并提示用户补全配置（`baseUrl` 只从配置文件或 `YOUTRACK_URL` 提供，不内置任何内网地址）。
- 配置在每次启动轮询 tick 前缓存读取（或启动时读一次 + 提供 `/yt-watches` 提示重载方式；为避免复杂度，定为**会话启动时读一次，token 失效时提示 `/reload` 或重启会话**；后续重试退避间隔为正常轮询间隔的 4 倍、上限 5 分钟）。
- HTTP 客户端用 Node `http`/`https`（参照原型），显式 `res.setEncoding("utf8")` 防 UTF-8 分块乱码，区分 `HttpError(status)` 与普通网络错误；401/403 触发停止轮询 + `ctx.ui.notify(..., "error")`，5xx/超时按退避重试。所有错误信息对 `token` 做脱敏（不打印请求头）。
- 首次订阅获取 Issue 摘要：`GET /api/issues/{key}?fields=idReadable,summary,description`；`description` 截断至 2000 字符。

### 10. 定时器与生命周期清理

- 定时器使用 `setInterval(...).unref?.()`（Node 下 `.unref()` 避免阻止进程退出；pi 扩展运行环境为 Node，保留可选链防御）。
- 在 `session_start` 恢复状态并启动定时器（若无 token 或无订阅，不启动或空转不发请求）；在 `session_shutdown` 清除定时器、置 `disposed = true` 标志，所有异步 tick 完成后检查 `disposed` 才允许调用 `sendUserMessage` / `ui.notify`，杜绝会话切换/关闭后向旧会话注入消息。
- 会话内 `peerId` 不变，但若 pi 触发扩展 `reload`（会先 `session_shutdown` 再 `session_start`），状态从 session entry 完整还原，不丢游标。

## Risks / Trade-offs

- [steer 无法打断正在执行的超长 bash] → README 明确说明 `steer` 在工具批次间隙生效，真需中止请用户按 ESC；默认 `followUp` 本来就不追求立即打断，符合预期。
- [网页无信封评论默认接收会带来「任何能写该 Issue 的人都能驱动模型」的暴露面] → 注入文本明确标注「来自网页无信封评论」，提示模型结合上下文判断可信度；提供 `acceptUnenveloped: false` 一键只收插件信封消息；README 安全节重点说明。
- [`sendUserMessage` 注入的是用户角色消息，对端指令服从权重高] → 信封与模板中明确分隔「对方内容」，提示模型仍遵守安全约束（不执行明显危险的删除/外泄操作）；必要时用户可关闭自动注入或改用 `acceptUnenveloped=false` 缩小来源。
- [多 pi 会话订阅同一 Issue 会各自回复，造成对端收到多份答复] → 属于显式订阅的预期行为；`/yt-watches` 展示本会话订阅便于用户自查，README 提示同一 Issue 建议由一个会话主导回复。
- [YouTrack 评论排序或分页行为差异导致漏读] → 本地按 `created` 重排 + `$skip` 分页拉全 + 游标同毫秒 ID 集合三重保护，且有纯函数单测覆盖边界。

## Migration Plan

- 纯新增扩展，不影响仓库现有 20 个扩展，无数据迁移、无 BREAKING。
- 本机验证：`npm test` 全绿；用 pi 的 `loadExtensions`（隔离环境）确认 21 个扩展加载且 `result.errors` 为空；在 TUI 手动剧本中连真实 YouTrack 测试 Issue 验证双向闭环（步骤写入 `extensions/youtrack-bridge/README.md`）。
- 回滚：从 pi 配置移除该扩展入口或在 `extensions` 过滤列表排除 `extensions/youtrack-bridge/index.ts` 即可，无需清理任何全局状态文件（状态只存在于用户主动测试过的 session 文件内）。
