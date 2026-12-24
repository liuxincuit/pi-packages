# Proposal

## Why

前期的 Node 脚本原型（未入库）已验证「用 YouTrack 评论在内外网两个 pi 终端之间传递消息」可行，但它按全局标签（`bridge-to-int` / `bridge-to-ext`）互斥切换的模型不适合做成插件：标签切换存在所有权竞态与重启重投，阻塞式 `wait` 会占住 bash 工具调用，只取最新 1 个 issue 和最后 1 条评论会漏消息。更关键的是，两个终端往往使用**同一个 YouTrack 账号**，`author` 都是同一个账号，插件无法靠作者字段区分本端与对端消息。

新扩展改为「命令订阅指定 Issue」模型：用户显式让当前 pi 会话监听某个或某些 Issue，新评论经过去重与身份过滤后作为用户消息注入模型，模型处理完通过工具回写到该 Issue。

## What Changes

- 新增扩展 `extensions/youtrack-bridge/`（入口 `index.ts`、纯逻辑 `logic.ts`、配置 `config.ts`、YouTrack API 客户端 `api.ts`、零依赖单测 `*.test.mts`、`README.md`），不修改任何现有扩展行为，无 BREAKING 变更。
- 新增斜杠命令：`/yt-watch <ISSUE-KEY> [ISSUE-KEY...]` 订阅指定 Issue、`/yt-unwatch <ISSUE-KEY>` 取消订阅、`/yt-watches` 查看当前会话订阅与游标状态。
- 新增模型工具：
  - `bridge_reply`：向指定 Issue（缺省为消息来源 Issue）写评论，自动写入首行信封（`from` 会话级 `peerId`、唯一 `msgId`、`kind`），并记录已发评论 ID 防止本端回流。
  - `bridge_subscribe`：让模型在对话中自行订阅或取消订阅一个 Issue（弥补不再按标签自动发现新 Issue 的不足）。
- 后台定时轮询（不阻塞终端工具调用）：按每个已订阅 Issue 的评论游标增量拉取全部新评论（跨评论批量，不再只取最后一条），从订阅时刻起只听新评论、不回放历史。
- 身份与去重规则：以评论首行信封的 `peerId` 区分本端/对端，不以 `author.login` 判断；`from` 等于本会话 `peerId` 或命中已处理 `msgId` / 本端已发评论 ID 的消息丢弃；网页手写无信封评论默认接收并在注入文本中标注来源为网页（可配置关闭）。
- 回复注入为 `pi.sendUserMessage` 用户消息：携带 Issue 背景（首次注入附标题与描述摘要）、信封元信息与回信指令；空闲时立即触发 turn，执行中默认 `deliverAs: "followUp"`，仅加急消息用 `"steer"`。
- 消息信封支持 `kind`（`task` / `reply` / `notice`），注入模板按类型给出不同回复要求，防止两个 AI 互相礼貌回复造成死循环；可选启用单轮未回信兜底提醒（最多一次）。
- 订阅状态与游标通过 `pi.appendEntry` 写入当前会话文件，`session_start` 时恢复、`session_shutdown` 时停止定时器，避免跨会话串台。
- 配置读取：`getAgentDir()/extensions/youtrack-bridge/config.json`（`token`、`baseUrl`、轮询间隔、`acceptUnenveloped` 等），环境变量 `YOUTRACK_TOKEN` 与 `YOUTRACK_URL` 覆盖配置文件对应项；`token` 与 `baseUrl` 均无内置默认值；401/403 认证错误停止轮询并通知用户，网络超时/5xx 退避重试。
- 文档同步：新增 `extensions/youtrack-bridge/README.md`，并在根 `README.md` 扩展表中登记一行。

## Capabilities

### New Capabilities

- `youtrack-bridge`: 会话级的指定 Issue 订阅、基于游标的批量增量拉取与去重、同一账号下的信封身份过滤、回复的用户消息投递与工具回写闭环。

### Modified Capabilities

无。

## Impact

- **新增代码**：`extensions/youtrack-bridge/` 目录（遵循仓库一层子目录只认 `index.ts` 的加载约定，辅助模块不与入口冲突；不新增 `package.json`）。
- **仓库文档**：根 `README.md` 扩展表新增 `youtrack-bridge` 条目；扩展自带 `README.md` 写清配置、命令、工具与 TUI 手动验证步骤。
- **用户运行时数据**：配置放在 `getAgentDir()/extensions/youtrack-bridge/config.json`；订阅与游标状态保存在各会话自身的 session 文件中（`customType` 自定义条目），不写全局共享状态文件。
- **外部系统与依赖**：调用 YouTrack REST API（`/api/issues/{id}/comments` 等）；仅使用 Node 内置模块、`typebox` 与 pi 宿主提供的包，不新增 `dependencies`。
- **与进行中变更的关系**：不依赖尚未实施的 `unified-extension-config`（`extensions/_shared/kit-config.ts` 目前不存在）；配置文件路径直接落在 `extensions/youtrack-bridge/` 目录名下，与仓库数据目录约定一致，将来若统一配置模块落地可平滑迁移。
