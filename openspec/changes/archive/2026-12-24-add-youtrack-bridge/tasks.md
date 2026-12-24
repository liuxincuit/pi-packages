# Tasks

## 1. 配置模块与 API 客户端

- [x] 1.1 新建 `extensions/youtrack-bridge/config.ts`，实现配置文件 `join(getAgentDir(), "extensions", "youtrack-bridge", "config.json")` 与环境变量 `YOUTRACK_TOKEN`（覆盖 token）、`YOUTRACK_URL`（覆盖 baseUrl）读取，`token` 与 `baseUrl` 无默认值（必填，缺失时不发起请求并给出提示），其余含默认值（`pollIntervalMs` 默认 15000 且下限夹紧 5000、`acceptUnenveloped` 默认 true、`pendingReplyReminder` 默认 true）、配置错误降级与 token 脱敏工具函数；同时创建 `extensions/youtrack-bridge/README.md` 骨架（配置节写完整）并在根 `README.md` 扩展表登记 `youtrack-bridge` 一行。验证：新增 `extensions/youtrack-bridge/config.test.mts` 用纯函数/临时目录覆盖环境变量覆盖优先级、`baseUrl` 或 token 缺失时拒绝请求、非法 JSON 降级、间隔下限与 token 脱敏，`node --test extensions/youtrack-bridge/config.test.mts` 全绿。
- [x] 1.2 新建 `extensions/youtrack-bridge/api.ts`，用 Node `http`/`https` 实现零依赖客户端（显式 `res.setEncoding("utf8")`、20s 超时、`HttpError` 携带状态码），提供 `getIssueSummary(key)`（`idReadable,summary,description`）、`listCommentsPage(key, top, skip)` 与 `createComment(key, text)`；不打印 token 与请求头。验证：用可注入的本地 `http.createServer` 测试桩写 `api.test.mts`，覆盖 UTF-8 分块不乱码、查询参数 `$top/$skip` 与 fields 正确、401/500 映射为带状态码的 `HttpError`、超时断开，`node --test extensions/youtrack-bridge/api.test.mts` 通过。
- [x] 1.3 在 `extensions/youtrack-bridge/README.md` 补充「API 客户端行为与超时/错误分类」小节。验证：文档中的接口名与 `api.ts` 导出一致。

## 2. 信封、游标与过滤纯逻辑

- [x] 2.1 在 `extensions/youtrack-bridge/logic.ts` 实现信封生成与解析（首行 `[yt-bridge] {...}`，校验 `msgId/from` 必填、`kind` 归一为 `task/reply/notice` 之一且默认 `task`、`urgent` 默认 false，解析失败返回 null 视为无信封）以及评论正文剥离信封首行的函数。验证：`logic.test.mts` 覆盖正常信封、非法 JSON、缺字段、非法 `kind` 回退、正文含类似首行但不在第一行时不误判，`node --test extensions/youtrack-bridge/logic.test.mts` 通过。
- [x] 2.2 在 `logic.ts` 实现游标初始化（空 Issue 返回 `{created: -1, idsAtCreated: []}`，非空取最大服务端 `created` 与该毫秒全部评论 ID）、增量判新筛选（`created > cursor.created` 或同毫秒且 ID 不在 `idsAtCreated`）与游标推进，以及「按 `$skip` 分页循环拉全（单轮安全上限 1000 条）后本地按 `(created, id)` 升序排序」的纯函数编排（HTTP 函数注入）。验证：单测覆盖同毫秒多条新评论不丢、超过 200 条评论分页后能取到新评论且不会固定卡在旧第 200 条、触发上限后游标只推进到已处理末尾、下一轮能续拉剩余评论。
- [x] 2.3 在 `logic.ts` 实现单轮评论分类函数，按顺序输出每条的处置结果：本端信封 `from===peerId` 或评论 ID 在已发集合 → 丢弃；`msgId` 已见 → 跳过；无信封且 `acceptUnenveloped=false` → 忽略（但游标前进）；`kind==="notice"` → 仅终端通知；其余 → 待注入（无信封标注「来自网页的无信封评论」）。同时实现按 Issue 分组的注入文案渲染（含 Issue 编号、来源、首次背景块（描述摘要截断 2000 字符）、按 `task/reply`/网页来源分支的处理要求模板）与投递决策（空闲立即 turn、忙碌默认 `followUp`、批内任一 `urgent` 则 `steer`）。验证：`logic.test.mts` 覆盖上述所有分支及同账号两端 `author` 相同时的过滤正确性，`node --test extensions/youtrack-bridge/logic.test.mts` 全绿。
- [x] 2.4 在 `extensions/youtrack-bridge/README.md` 补充「信封协议格式与游标规则」说明。验证：文档示例首行 JSON 能被 `logic.ts` 解析函数原样解析（用单测或 node 一行命令验证）。

## 3. 会话状态、订阅命令与订阅工具

- [x] 3.1 在 `extensions/youtrack-bridge/index.ts` 建立扩展入口骨架与状态管理：定义 `customType = "youtrack-bridge-state"`，实现快照类型（`peerId`、`watches`（游标与 `backgroundInjected`）、有界 `seenMsgIds`(100)、`sentCommentIds`(200)、`lastSourceIssue`）的恢复（`ctx.sessionManager.getEntries()` 倒序取最新 `custom` 条目）与仅在状态变化时 `pi.appendEntry` 写入；`peerId` 首次用 `randomUUID().slice(0, 12)` 生成并随快照持久化；恢复逻辑拆为纯函数放 `logic.ts` 并补单测（乱序/多条快照取最新、损坏数据回退默认状态）。验证：`node --test extensions/youtrack-bridge/logic.test.mts` 全绿。
- [x] 3.2 实现订阅核心函数 `watchIssue(issue)` / `unwatchIssue(issue)`（Issue key 校验 `/^[A-Z0-9]+-\d+$/i` 并归一前缀大写、幂等、调用 `getIssueSummary` 与首页/全量评论初始化游标、token 缺失时不请求并返回明确中文提示、Issue 不存在时不订阅），并注册 `/yt-watch`（支持多参数）、`/yt-unwatch`、`/yt-watches`（展示 Issue、游标时间与状态）三个命令与 `bridge_subscribe` 工具（`action: "watch" | "unwatch"`, `issue`）。验证：用假 API 客户端与模拟 `pi` 对象做扩展挂载测试（`extensions/youtrack-bridge/subscribe.test.mts`），覆盖订阅不回放历史、多参数订阅、重复订阅幂等、取消后移除、非法参数与无 token 不请求，`node --test extensions/youtrack-bridge/subscribe.test.mts` 通过。
- [x] 3.3 在 `extensions/youtrack-bridge/README.md` 补充「斜杠命令与模型工具用法」表格与示例。验证：文档列出的命令名、参数名与代码注册名逐一一致。

## 4. 后台轮询、消息投递与回信闭环

- [x] 4.1 在 `index.ts` 实现会话级 `peerId` 过滤 + `bridge_reply` 工具：注册 TypeBox 参数（`issue?`、`text`、`kind?` 默认 `"reply"`、`urgent?` 默认 false），`issue` 缺省取 `lastSourceIssue`，两者皆无返回错误且不发送；成功调用 `createComment` 后写入 `sentCommentIds` 并持久化快照，失败向模型返回明确错误。验证：扩展挂载测试覆盖缺省来源 Issue 回写、无来源报错、写评论时首行信封 `from` 为本会话 `peerId`、发送后同评论出现在拉取结果中会被丢弃不注入模型。
- [x] 4.2 实现后台轮询调度与投递接线：`setInterval`（`.unref?.()`）按 `pollIntervalMs` 触发，运行中标志防重入、无订阅不发请求、仅在状态变化时写快照；拉取后复用第 2 组纯逻辑分类并按 Issue 合并批次调用 `pi.sendUserMessage`（`ctx.isIdle()` 决定立即触发或 `followUp`/`steer`），`notice` 调 `ctx.ui.notify` 不触发 turn，成功调用注入接口后才推进并落盘游标；`session_start` 恢复并启动、`session_shutdown` 清理定时器与 `disposed` 标志阻断迟到异步回调注入；401/403 停止轮询并 `ui.notify` error 提示，网络错误/5xx 保留游标并退避重试。验证：扩展挂载测试（注入假定时器与假 `pi`）覆盖投递时机选择、notice 不触发模型、`session_shutdown` 后迟到响应不注入、401 停止重试、5xx 游标不变下轮补齐，对应测试文件全部通过。
- [x] 4.3 实现单轮未回信兜底提醒：注入 `kind==="task"` 时记录 `pendingReplyIssues`；监听 `tool_execution_end`（`bridge_reply` 成功）移除对应 Issue；监听 `agent_end`（排除 `aborted`）对剩余 Issue 最多发一次 `followUp` 提醒（文案明确「若无需回复可忽略」）并清空标记，提醒本身不产生新的 pending。验证：单测覆盖「未回信提醒一次后不循环」「已调 bridge_reply 不提醒」「aborted 不提醒」三种场景，`npm test` 全部扩展测试全绿。
- [x] 4.4 在 `extensions/youtrack-bridge/README.md` 补全「行为细节、错误降级与安全注意事项（同账号信封规则、网页无信封评论风险及关闭方法、steer 不打断长 bash、防互回机制）」。验证：逐项对照 spec 中的 10 条 Requirement 在 README 中均有对应说明。

## 5. 端到端集成验证

- [x] 5.1 运行仓库级检查：`npm test` 全绿；用 pi 自身 `loadExtensions`（Node ≥22，`pathToFileURL` 导入 loader、`cwd` 必填）验证包含新扩展在内的 21 个扩展全部加载且 `result.errors` 为空；运行 `npm pack --dry-run` 确认打包清单包含 `extensions/youtrack-bridge/` 源码与 README 且不包含 `*.test.mts`。验证：三条命令输出均符合预期。
- [x] 5.2 在真实 TUI 会话中按 `extensions/youtrack-bridge/README.md` 的手动验证剧本走通主路径与边界（需要用户真实 token 与测试 Issue）：`/yt-watch` 后由另一 pi 会话（同 YouTrack 账号、不同 `peerId`）或网页评论发消息，验证对端收到为 `task` 并自动 `bridge_reply` 回写、本端收到 `reply` 继续处理且不互相死循环、本端自己的评论不回流、执行中收到消息按 `followUp` 排队、网页手写无信封评论按标注到达；若本环境暂无法连真实 YouTrack，向用户明确说明未做真机验证，不声称真机通过。验证：剧本每一步都有实际观察到的结果记录。
