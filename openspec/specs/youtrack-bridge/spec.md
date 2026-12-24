# youtrack-bridge Specification

## Purpose

让单个 pi 会话按需订阅指定的 YouTrack Issue，把对端（即使与本端共用同一个 YouTrack 账号）或网页用户的新评论安全、不遗漏地作为用户消息交给模型处理，并通过受控的回信工具把处理结果写回原 Issue，形成不依赖全局标签、不会自循环或互相死循环的对话闭环。

## Requirements

### Requirement: 命令订阅指定 Issue 且不回放历史
系统 SHALL 支持通过 `/yt-watch <ISSUE-KEY> [ISSUE-KEY...]` 为一个 pi 会话订阅一个或多个指定 Issue，通过 `/yt-unwatch <ISSUE-KEY>` 取消订阅，通过 `/yt-watches` 查看当前订阅列表与游标状态。首次订阅某 Issue 时 MUST 以订阅时刻的最新评论位置作为初始游标，不回放订阅前的历史评论。重复订阅同一 Issue MUST 幂等，不得产生重复轮询或重复投递。系统 SHALL 支持通过模型工具 `bridge_subscribe` 执行等效的订阅与取消订阅。

#### Scenario: 首次订阅不回放历史
- **WHEN** Issue `DEMO-100` 已有 20 条评论，用户执行 `/yt-watch DEMO-100` 时尚无新评论
- **THEN** 系统登记订阅并将游标定位到当前最新评论，模型不收到这 20 条历史评论

#### Scenario: 一次订阅多个 Issue 与重复订阅
- **WHEN** 用户执行 `/yt-watch DEMO-100 DEMO-101` 后再次执行 `/yt-watch DEMO-100`
- **THEN** 当前会话只订阅 `DEMO-100` 与 `DEMO-101` 两个 Issue，且各自只被轮询一次

#### Scenario: 非法参数不生效
- **WHEN** 用户执行不带参数的 `/yt-watch` 或传入不符合 Issue 编号格式的参数
- **THEN** 系统提示正确用法或参数错误，不新增任何订阅

#### Scenario: 取消订阅后不再投递
- **WHEN** 用户执行 `/yt-unwatch DEMO-100` 后 `DEMO-100` 出现新评论
- **THEN** 系统不再拉取或投递 `DEMO-100` 的消息，`/yt-watches` 中不再包含该 Issue

### Requirement: 基于游标的批量增量拉取
系统 SHALL 在后台按固定间隔轮询已订阅 Issue 的评论，只拉取游标之后的新评论，并在一次轮询中取出游标后的全部新评论而非仅最后一条。消息投递或入队成功后游标 MUST 推进到本批最新一条评论；轮询不得依赖或修改 Issue 上的任何标签。

#### Scenario: 一次拉到多条新评论
- **WHEN** 自上次游标之后 Issue 新增了 3 条符合条件的评论
- **THEN** 系统在同一轮中取回全部 3 条评论并按时间顺序处理，游标推进到最后一条评论位置

#### Scenario: 不修改 Issue 标签
- **WHEN** 系统拉取并投递订阅 Issue 的新评论
- **THEN** 系统不新增、不移除、不切换该 Issue 的任何 YouTrack 标签

### Requirement: 同一账号下按信封 peerId 区分本端与对端
系统 SHALL 以评论首行信封中的实例标识 `peerId` 区分消息来源，MUST NOT 使用 `author.login` 判断消息是否由本端发出。信封 `from` 等于本会话 `peerId` 的评论或评论 ID 属于本端已发送记录的评论 MUST 被丢弃，不得投递给模型。

#### Scenario: 两端 author 相同时不互相丢弃
- **WHEN** 两个 pi 终端使用同一个 YouTrack 账号，对端发出的评论信封 `from` 为对端 `peerId` 且与本端 `peerId` 不同
- **THEN** 本端正常接收并投递该评论，不因 `author.login` 相同而丢弃

#### Scenario: 本端发出的评论不回流给自己
- **WHEN** 本端通过回信工具写入的评论出现在后续轮询返回的新评论中（信封 `from` 等于本端 `peerId` 且评论 ID 在已发记录内）
- **THEN** 系统丢弃该评论，不将其作为用户消息注入模型，且不触发新的模型 turn

### Requirement: 消息去重与会话级状态恢复
系统 SHALL 按信封 `msgId` 对插件消息去重，已处理过的 `msgId` MUST NOT 重复投递。订阅列表、各 Issue 游标与本会话 `peerId` MUST 持久化在当前会话数据中，并在会话恢复时还原；不同会话 MUST 使用互不相同的 `peerId` 与独立的订阅状态。

#### Scenario: 重复 msgId 不重复投递
- **WHEN** 两条新评论携带相同信封 `msgId`（或重启后轮询重叠区间再次拉到已处理 `msgId`）
- **THEN** 系统只向模型投递一次该 `msgId` 对应的内容

#### Scenario: 会话恢复后继续监听且不串会话
- **WHEN** 订阅了 `DEMO-100` 的会话被关闭后重新打开（恢复会话）
- **THEN** 系统从恢复的游标位置继续拉取新评论，且 `peerId` 与该会话原先一致；另一个并行会话拥有不同的 `peerId` 和独立订阅列表

### Requirement: 网页无信封评论的处理策略
对于无合法信封的评论（如网页手写评论），系统默认 SHALL 作为用户消息接收并在注入文本中明确标注「来自网页的无信封评论」；当配置 `acceptUnenveloped` 为 `false` 时，系统 MUST 忽略此类评论但仍推进游标。

#### Scenario: 默认接收网页手写评论
- **WHEN** 有人用同一 YouTrack 账号在网页上给已订阅 Issue 写了一条无信封评论
- **THEN** 模型收到该评论内容作为用户消息，且文本中标注其来自网页而非对端 pi 实例

#### Scenario: 配置关闭后忽略网页评论
- **WHEN** 配置 `acceptUnenveloped` 为 `false` 时出现无信封新评论
- **THEN** 该评论不注入模型，游标正常前进到最新位置

### Requirement: 回复作为用户消息注入并按运行状态投递
系统 SHALL 将过滤后的回复内容包装为用户消息注入当前会话，内容 MUST 包含 Issue 编号、来源标识与评论正文；订阅后的首次注入 MUST 附带该 Issue 标题与任务描述摘要作为背景。会话空闲时系统 MUST 立即触发模型 turn；模型正在执行任务（streaming）时默认 SHALL 以 `followUp` 方式排队，仅当消息信封标记加急时才以 `steer` 方式注入。

#### Scenario: 空闲时立即触发
- **WHEN** 会话处于空闲状态时收到一条对端新回复
- **THEN** 系统立即注入用户消息并开始新的模型 turn

#### Scenario: 执行中默认排队不抢断
- **WHEN** 模型正在执行任务（streaming）时收到一条未标加急的对端新回复
- **THEN** 消息以 `followUp` 排队，不在当前工具批次中途插入上下文，待本轮自然结束后继续处理

#### Scenario: 加急消息在工具批间隙注入
- **WHEN** 模型正在执行任务时收到信封标记加急的对端新回复
- **THEN** 消息以 `steer` 方式排队，在当前工具批次完成后、下一次请求模型前进入上下文

#### Scenario: 首次注入携带任务背景
- **WHEN** 某订阅 Issue 在本会话中第一次向模型注入评论
- **THEN** 注入文本包含该 Issue 编号、标题与描述摘要，后续注入不重复携带完整背景

### Requirement: 回信工具自动封装信封并防回流
系统 SHALL 提供 `bridge_reply` 工具供模型向 YouTrack Issue 写评论。工具 MUST 自动在评论首行写入包含唯一 `msgId`、本会话 `peerId` 与 `kind` 的信封；未显式传入 `issue` 参数时 MUST 默认发往消息来源 Issue，若既无显式 `issue` 又无可用来源 Issue 则 MUST 报错且不发送。发送成功后系统 MUST 记录返回的评论 ID 用于防回流；发送失败时 MUST 向模型返回明确错误且不修改游标。

#### Scenario: 缺省回复到来源 Issue
- **WHEN** 模型在处理来自 `DEMO-100` 的消息后调用 `bridge_reply` 且只传 `text`
- **THEN** 评论写入 `DEMO-100`，首行为本端信封，且返回的评论 ID 被记入本端已发记录

#### Scenario: 无来源且未指定 Issue 时报错
- **WHEN** 当前会话没有任何已投递的来源 Issue，模型调用 `bridge_reply` 时也未传 `issue`
- **THEN** 工具返回参数错误说明，不调用 YouTrack 写评论接口

#### Scenario: 写评论失败返回错误
- **WHEN** `bridge_reply` 调用 YouTrack 接口返回错误或超时
- **THEN** 工具向模型返回失败原因，提示可重试，不将本次视为已回复成功

### Requirement: 按消息 kind 防止双向回复死循环
系统信封 SHALL 支持 `kind` 字段，取值为 `task`、`reply` 或 `notice`（缺省按 `task` 处理）。注入指令 MUST 按 `kind` 区分：收到 `task` 时提示处理完成后调用 `bridge_reply` 回写；收到 `reply` 时提示查收并继续推进、非必要不再回复；收到 `notice` 时系统默认只在终端界面展示知会，不注入模型消息、不触发 turn。`bridge_reply` 写出的消息默认 `kind` 为 `reply`，除非调用方显式指定其他 `kind`。

#### Scenario: task 触发处理后回写
- **WHEN** 模型收到 `kind` 为 `task` 的注入消息
- **THEN** 注入文本明确要求处理完成后调用 `bridge_reply` 回写到对应 Issue，而非只在终端输出结论

#### Scenario: reply 不强制再回
- **WHEN** 模型收到对端回过来的 `kind` 为 `reply` 的消息
- **THEN** 注入文本说明这是对端回复、可据此继续工作，且未要求必须再次调用 `bridge_reply`

#### Scenario: notice 只显示不触发模型
- **WHEN** 收到一条 `kind` 为 `notice` 的新评论
- **THEN** 系统仅在终端界面展示该知会内容，不注入用户消息、不启动模型 turn

### Requirement: 轮询生命周期与错误降级
后台轮询 MUST 在扩展加载后的会话生命周期内独立运行，不得阻塞或占用终端工具调用；没有订阅 Issue 时 MUST NOT 发起轮询请求；会话关闭时 MUST 停止定时器与进行中的轮询副作用。遇到 HTTP 401/403 时系统 MUST 停止自动轮询并明确提示认证失败；遇到网络超时或 5xx 错误时 MUST 保留原游标并退避重试。

#### Scenario: 无订阅不发请求
- **WHEN** 当前会话没有任何订阅 Issue
- **THEN** 后台定时器到期时不调用 YouTrack 评论查询接口

#### Scenario: 会话关闭清理轮询
- **WHEN** 会话关闭或切换导致扩展会话卸载
- **THEN** 所有轮询定时器被清除，不再向已卸载会话注入消息

#### Scenario: 认证失败停止重试并提示
- **WHEN** 轮询返回 HTTP 401 或 403
- **THEN** 系统停止该会话自动轮询并通知用户检查 token 配置，而不是无限静默重试

#### Scenario: 网络抖动不丢消息
- **WHEN** 某次轮询因超时或 HTTP 502 失败
- **THEN** 游标保持不变，系统按退避间隔重试，恢复后能拉到失败期间产生的全部新评论

### Requirement: 配置解析与凭据读取
系统 SHALL 从 `getAgentDir()/extensions/youtrack-bridge/config.json` 读取配置（如 `token`、`baseUrl`、轮询间隔、`acceptUnenveloped`），并支持环境变量 `YOUTRACK_TOKEN` 与 `YOUTRACK_URL` 覆盖对应配置项。轮询间隔、`acceptUnenveloped` 等可选参数在缺失或非法时 MUST 回退到默认值；`token` 与 `baseUrl` MUST NOT 内置默认值，任一缺失时系统 MUST NOT 发起请求并提示用户配置。日志与通知中 MUST NOT 输出 token 明文。

#### Scenario: 环境变量提供 token
- **WHEN** 配置文件已提供 `baseUrl` 但无 token，同时设置了环境变量 `YOUTRACK_TOKEN`
- **THEN** 系统使用该环境变量 token 与配置的 `baseUrl` 正常发起请求

#### Scenario: 未配置 token 不请求并提示
- **WHEN** 既无配置文件 token 也无环境变量 `YOUTRACK_TOKEN`（且 `baseUrl` 已配置），用户执行 `/yt-watch DEMO-100`
- **THEN** 系统提示缺少 `YOUTRACK_TOKEN` 配置，不发起 YouTrack 请求

#### Scenario: 未配置 baseUrl 不请求并提示
- **WHEN** `token` 已配置，但配置文件无 `baseUrl` 且未设置环境变量 `YOUTRACK_URL`
- **THEN** 系统提示需要配置 `baseUrl`（或环境变量 `YOUTRACK_URL`），不发起任何 YouTrack 请求

### Requirement: 桥接工具默认隐藏与按需搜索加载
`bridge_reply` 与 `bridge_subscribe` 工具 MUST 以非默认激活的延迟暴露方式注册，使它们默认不出现在声明给模型的工具列表中，但可通过宿主的工具搜索能力检索并加载后调用。当模型收到需要回写的任务消息且尚未加载回信工具时，注入指令 MUST 提示其先搜索并加载回信工具。

#### Scenario: 默认不向模型声明桥接工具
- **WHEN** 会话加载扩展且模型未通过搜索加载工具
- **THEN** 声明给模型的工具列表中不包含 bridge_reply 与 bridge_subscribe

#### Scenario: 工具搜索后可发现并使用
- **WHEN** 模型通过工具搜索查询 bridge_reply
- **THEN** 搜索结果返回该工具并激活它，后续模型调用可直接调用 bridge_reply
