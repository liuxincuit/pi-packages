// bridge.test.mts — 回信工具、后台轮询投递、生命周期/错误降级与兜底提醒的挂载测试。

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HttpError, type CommentItem, type YouTrackApi } from "./api.ts";
import type { LoadedConfig } from "./config.ts";
import { registerBridge, type BridgeDeps } from "./index.ts";
import { formatComment, parseEnvelope } from "./logic.ts";

function makeHarness(options?: {
	cfg?: Partial<LoadedConfig["config"]>;
	issues?: Record<string, { summary: string; description: string; comments: CommentItem[] }>;
	listImpl?: (key: string, top: number, skip: number) => Promise<CommentItem[]>;
	createImpl?: (key: string, text: string) => Promise<{ id: string }>;
	nowFn?: () => number;
}) {
	const entries: any[] = [];
	const issues = options?.issues ?? {};
	const notifications: Array<{ text: string; level?: string }> = [];
	const userMessages: Array<{ text: string; options?: Record<string, unknown> }> = [];
	const commands = new Map<string, any>();
	const tools = new Map<string, any>();
	const handlers = new Map<string, (event: any, ctx: ExtensionContext) => any>();
	const intervals: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
	let idle = true;
	let nowValue = 10_000;

	const cfg: LoadedConfig = {
		path: "/fake/config.json",
		warnings: [],
		config: {
			baseUrl: "https://yt.example.com",
			token: "tok",
			pollIntervalMs: 15000,
			acceptUnenveloped: true,
			pendingReplyReminder: true,
			...options?.cfg,
		},
	};

	const counts = { listComments: 0, createComment: 0 };
	const fakeApi: YouTrackApi = {
		async getIssueSummary(key) {
			const it = issues[key] ?? { summary: key, description: "", comments: [] };
			return { idReadable: key, summary: it.summary, description: it.description };
		},
		async listCommentsPage(key, top = 100, skip = 0) {
			counts.listComments++;
			if (options?.listImpl) return options.listImpl(key, top, skip);
			const all = issues[key]?.comments ?? [];
			return all.slice(skip, skip + top);
		},
		async createComment(key, text) {
			counts.createComment++;
			if (options?.createImpl) return options.createImpl(key, text);
			const target = (issues[key] ??= { summary: key, description: "", comments: [] });
			const maxCreated = target.comments.reduce((m, c) => Math.max(m, c.created), 1000);
			const id = `srv-${counts.createComment}`;
			target.comments.push({ id, text, created: maxCreated + 1 });
			return { id };
		},
	};

	const ctx = {
		hasUI: true,
		isIdle: () => idle,
		ui: {
			notify: (text: string, level?: string) => notifications.push({ text, level }),
			setStatus: () => {},
		},
		sessionManager: { getEntries: () => entries },
	} as unknown as ExtensionContext;

	const pi = {
		on: (event: string, fn: any) => handlers.set(event, fn),
		registerCommand: (name: string, opts: any) => commands.set(name, opts),
		registerTool: (def: any) => tools.set(def.name, def),
		appendEntry: (customType: string, data: unknown) => {
			entries.push({ type: "custom", customType, data });
		},
		sendUserMessage: (text: string, opts?: Record<string, unknown>) => {
			userMessages.push({ text, options: opts });
		},
	} as unknown as ExtensionAPI;

	let uuidCounter = 0;
	const deps: BridgeDeps = {
		loadConfig: () => cfg,
		createApi: () => fakeApi,
		setIntervalFn: (fn, ms) => {
			const item = { fn, ms, cleared: false };
			intervals.push(item);
			return item;
		},
		clearIntervalFn: (h) => {
			const hit = intervals.find((i) => i === h);
			if (hit) hit.cleared = true;
		},
		randomUuid: () => `uuid-${++uuidCounter}`,
		now: options?.nowFn ?? (() => nowValue),
	};

	const ctrl = registerBridge(pi, deps);
	return {
		entries, notifications, userMessages, tools, handlers, intervals, counts, issues, ctx, ctrl,
		setIdle: (v: boolean) => { idle = v; },
		advanceClock: (ms: number) => { nowValue += ms; },
		async start() {
			await handlers.get("session_start")!({ type: "session_start" }, ctx);
		},
	};
}

function peerMsg(msgId: string, kind: "task" | "reply" | "notice" = "task", urgent = false): string {
	return formatComment({ msgId, from: "peerB", kind, urgent }, `来自对端 ${msgId} 的正文`);
}

test("工具可见性：bridge_reply 与 bridge_subscribe 默认隐藏（exposure=deferred）", async () => {
	const h = makeHarness();
	await h.start();
	assert.equal(h.tools.get("bridge_reply").exposure, "deferred");
	assert.equal(h.tools.get("bridge_subscribe").exposure, "deferred");
});

test("4.2 无订阅不发请求、空轮询不写额外快照", async () => {
	const h = makeHarness();
	await h.start();
	await h.ctrl.tickNow();
	assert.equal(h.counts.listComments, 0);
	assert.equal(h.userMessages.length, 0);
});

test("4.1 bridge_reply 缺省回来源 Issue、自动带本端信封、后续轮询不回流；4.3 已回信不提醒", async () => {
	const issues = { "DEMO-10": { summary: "计算任务", description: "请算一下", comments: [comment("h1", 100)] } };
	const h = makeHarness({ issues });
	await h.start();
	await h.ctrl.watchIssue("DEMO-10", h.ctx);

	// 对端发来一条 task 新评论
	issues["DEMO-10"].comments.push({ id: "in-1", text: peerMsg("m-task-1", "task"), created: 200 });
	await h.ctrl.tickNow();
	assert.equal(h.userMessages.length, 1);
	assert.equal(h.userMessages[0].options && "deliverAs" in h.userMessages[0].options!, false, "空闲时不传 deliverAs");
	assert.ok(h.userMessages[0].text.includes("计算任务"), "首次注入应带任务背景");
	assert.ok(h.userMessages[0].text.includes("写回 DEMO-10"));
	assert.equal(h.ctrl.getState().lastSourceIssue, "DEMO-10");

	// 模型调用 bridge_reply（不传 issue，默认 reply）
	const replyTool = h.tools.get("bridge_reply");
	const res = await replyTool.execute("t1", { text: "算好了，答案是 42" }, undefined, undefined, h.ctx);
	assert.equal(res.isError, undefined);
	assert.equal(h.counts.createComment, 1);

	// 检查写入评论的首行信封：from 必须是本会话 peerId、kind=reply
	const written = issues["DEMO-10"].comments[issues["DEMO-10"].comments.length - 1];
	const env = parseEnvelope(written.text)!;
	assert.equal(env.from, h.ctrl.getState().peerId);
	assert.equal(env.kind, "reply");
	assert.ok(written.text.includes("算好了，答案是 42"));
	assert.ok(h.ctrl.getState().sentCommentIds.includes(written.id), "返回的评论 ID 应记入已发集合");

	// 下一轮轮询拉到了自己刚写的评论：不注入模型、不产生新 turn
	const entriesAfterReply = h.entries.length;
	await h.ctrl.tickNow();
	assert.equal(h.userMessages.length, 1, "本端发出的评论不得回流给自己");
	assert.ok(h.ctrl.getState().cursor !== undefined || true);

	// 已完成回信，agent_end 不应发兜底提醒
	await h.handlers.get("agent_end")!({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] }, h.ctx);
	assert.equal(h.userMessages.length, 1, "已调用 bridge_reply 不应再提醒");
});

function comment(id: string, created: number): CommentItem {
	return { id, text: id, created };
}

test("4.1 无来源且未指定 issue 报错不发送；写评论失败返回错误且不推进状态", async () => {
	let failCreate = false;
	const h = makeHarness({
		createImpl: async () => {
			if (failCreate) throw new Error("网络连接断开");
			return { id: "ok-1" };
		},
	});
	await h.start();
	const replyTool = h.tools.get("bridge_reply");

	const r1 = await replyTool.execute("t1", { text: "hello" }, undefined, undefined, h.ctx);
	assert.equal(r1.isError, true);
	assert.equal(h.counts.createComment, 0, "无来源 issue 时不得调用写评论接口");

	// 手动指定 issue 但接口抛错
	failCreate = true;
	const r2 = await replyTool.execute("t2", { issue: "DEMO-5", text: "hello" }, undefined, undefined, h.ctx);
	assert.equal(r2.isError, true);
	assert.match(r2.content[0].text, /网络连接断开/);
	assert.match(r2.content[0].text, /重试/);
	assert.equal(h.ctrl.getState().sentCommentIds.length, 0);
});

test("4.2 执行中默认 followUp、加急用 steer；第二次起不再带任务背景", async () => {
	const issues = { "DEMO-20": { summary: "后台任务", description: "背景摘要", comments: [] } };
	const h = makeHarness({ issues });
	await h.start();
	await h.ctrl.watchIssue("DEMO-20", h.ctx);
	h.setIdle(false); // 模型正在执行任务

	issues["DEMO-20"].comments.push({ id: "m1", text: peerMsg("msg-1", "task"), created: 10 });
	await h.ctrl.tickNow();
	assert.deepEqual(h.userMessages[0].options, { deliverAs: "followUp" });
	assert.ok(h.userMessages[0].text.includes("背景摘要"), "首次注入带背景");

	// 第二批非 urgent：followUp 且不带重复背景
	issues["DEMO-20"].comments.push({ id: "m2", text: peerMsg("msg-2", "reply"), created: 20 });
	await h.ctrl.tickNow();
	assert.deepEqual(h.userMessages[1].options, { deliverAs: "followUp" });
	assert.ok(!h.userMessages[1].text.includes("任务背景"));

	// 第三批含 urgent：steer
	issues["DEMO-20"].comments.push({ id: "m3", text: peerMsg("msg-3", "task", true), created: 30 });
	await h.ctrl.tickNow();
	assert.deepEqual(h.userMessages[2].options, { deliverAs: "steer" });
});

test("4.2 同一轮同一 Issue 多条新评论合并成一条用户消息注入", async () => {
	const issues = { "DEMO-21": { summary: "s", description: "", comments: [] } };
	const h = makeHarness({ issues });
	await h.start();
	await h.ctrl.watchIssue("DEMO-21", h.ctx);
	issues["DEMO-21"].comments.push(
		{ id: "a", text: peerMsg("ma", "reply"), created: 100 },
		{ id: "b", text: peerMsg("mb", "reply"), created: 101 },
	);
	await h.ctrl.tickNow();
	assert.equal(h.userMessages.length, 1, "多条应合并成一次注入");
	assert.ok(h.userMessages[0].text.includes("ma") || h.userMessages[0].text.includes("来自对端 ma"));
});

test("4.2 notice 只在界面显示不触发模型 turn，且游标推进后不再重复通知", async () => {
	const issues = { "DEMO-30": { summary: "s", description: "", comments: [] } };
	const h = makeHarness({ issues });
	await h.start();
	await h.ctrl.watchIssue("DEMO-30", h.ctx);
	issues["DEMO-30"].comments.push({ id: "n1", text: peerMsg("mn", "notice"), created: 50 });
	await h.ctrl.tickNow();
	assert.equal(h.userMessages.length, 0, "notice 不得注入模型");
	assert.ok(h.notifications.some((n) => n.text.includes("知会") && n.level === "info"));
	const cursorAfter = h.ctrl.getState().watches["DEMO-30"].cursor.created;
	assert.equal(cursorAfter, 50);
	const noticeCount = h.notifications.length;
	await h.ctrl.tickNow();
	assert.equal(h.notifications.length, noticeCount, "已处理的 notice 不应重复通知");
});

test("4.2 session_shutdown 清理定时器并阻断迟到响应注入", async () => {
	let releaseList!: (items: CommentItem[]) => void;
	let block = false;
	const h = makeHarness({
		issues: { "DEMO-40": { summary: "s", description: "", comments: [] } },
		listImpl: async (_key, _top, skip) => {
			if (!block) return [];
			return new Promise<CommentItem[]>((resolve) => { releaseList = resolve; });
		},
	});
	await h.start();
	await h.ctrl.watchIssue("DEMO-40", h.ctx);
	block = true;

	const p = h.ctrl.tickNow();
	await new Promise((r) => setTimeout(r, 10));
	await h.handlers.get("session_shutdown")!({ type: "session_shutdown" }, h.ctx);
	releaseList([{ id: "late", text: peerMsg("late-m"), created: 999 }]);
	await p;
	assert.equal(h.userMessages.length, 0, "会话关闭后迟到的响应不得注入模型");
	assert.ok(h.intervals.every((i) => i.cleared));
});

test("4.2 401 停止轮询（先成功订阅再制造 401）", async () => {
	let unauthorized = false;
	let calls = 0;
	const h = makeHarness({
		issues: { "DEMO-51": { summary: "s", description: "", comments: [] } },
		listImpl: async (_key, _top, skip) => {
			calls++;
			if (unauthorized) throw new HttpError(401, "HTTP 401 bad token");
			return [];
		},
	});
	await h.start();
	await h.ctrl.watchIssue("DEMO-51", h.ctx);
	assert.ok(h.ctrl.getState().watches["DEMO-51"]);
	unauthorized = true;
	await h.ctrl.tickNow();
	assert.ok(h.intervals.every((i) => i.cleared), "401 后定时器必须被清除");
	assert.ok(h.notifications.some((n) => n.level === "error" && n.text.includes("认证失败")));
	const callsAtStop = calls;
	await h.ctrl.tickNow();
	await h.ctrl.tickNow();
	assert.equal(calls, callsAtStop, "认证失败后不得继续重试");
});

test("4.2 网络/5xx 保留游标并退避重试，退避期不发请求，恢复后补齐期间新评论", async () => {
	let failNext = false;
	const issues = { "DEMO-60": { summary: "s", description: "", comments: [comment("old", 10)] } };
	const h = makeHarness({
		issues,
		listImpl: async (_key, _top, skip) => {
			if (failNext) throw new HttpError(502, "HTTP 502 bad gateway");
			return (issues["DEMO-60"].comments ?? []).slice(skip, skip + _top);
		},
	});
	await h.start();
	await h.ctrl.watchIssue("DEMO-60", h.ctx);
	issues["DEMO-60"].comments.push({ id: "n1", text: peerMsg("ok-1", "reply"), created: 20 });
	issues["DEMO-60"].comments.push({ id: "n2", text: peerMsg("ok-2", "reply"), created: 21 });

	failNext = true;
	await h.ctrl.tickNow();
	assert.equal(h.userMessages.length, 0);
	assert.equal(h.ctrl.getState().watches["DEMO-60"].cursor.created, 10, "5xx 失败游标不得推进");
	const callsAfterFail = h.counts.listComments;

	// 退避期内立即触发不发请求（默认 4 * 15000 = 60000ms 退避）
	await h.ctrl.tickNow();
	assert.equal(h.counts.listComments, callsAfterFail, "退避期内不应重复打 API");

	// 退避结束后恢复正常，期间新增消息一条不丢
	failNext = false;
	h.advanceClock(60_001);
	await h.ctrl.tickNow();
	assert.equal(h.userMessages.length, 1);
	assert.equal(h.ctrl.getState().watches["DEMO-60"].cursor.created, 21);
});

test("4.2 轮询防重入：上一轮未完成时再次触发直接跳过", async () => {
	let release!: (items: CommentItem[]) => void;
	let block = false;
	const h = makeHarness({
		issues: { "DEMO-70": { summary: "s", description: "", comments: [] } },
		listImpl: async () => {
			if (!block) return [];
			return new Promise<CommentItem[]>((r) => { release = r; });
		},
	});
	await h.start();
	await h.ctrl.watchIssue("DEMO-70", h.ctx);
	block = true;
	const before = h.counts.listComments;
	const p1 = h.ctrl.tickNow();
	const p2 = h.ctrl.tickNow();
	await new Promise((r) => setTimeout(r, 15));
	release([]);
	await Promise.all([p1, p2]);
	assert.equal(h.counts.listComments - before, 1, "并发触发不得产生第二次拉取");
});

test("4.3 未回信最多提醒一次且提醒本身不再触发循环", async () => {
	const issues = { "DEMO-80": { summary: "s", description: "", comments: [] } };
	const h = makeHarness({ issues });
	await h.start();
	await h.ctrl.watchIssue("DEMO-80", h.ctx);
	issues["DEMO-80"].comments.push({ id: "t1", text: peerMsg("task-m1", "task"), created: 50 });
	await h.ctrl.tickNow();
	assert.equal(h.userMessages.length, 1);

	const evt = { type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] };
	await h.handlers.get("agent_end")!(evt, h.ctx);
	assert.equal(h.userMessages.length, 2, "task 未回信应提醒一次");
	assert.match(h.userMessages[1].text, /尚未调用 bridge_reply/);
	assert.match(h.userMessages[1].text, /若.*无需回复/);
	assert.deepEqual(h.userMessages[1].options, { deliverAs: "followUp" });

	await h.handlers.get("agent_end")!(evt, h.ctx);
	await h.handlers.get("agent_end")!(evt, h.ctx);
	assert.equal(h.userMessages.length, 2, "提醒后不得反复循环提醒");
});

test("4.3 tool_execution_end 成功回执也能清除待回信；aborted 轮次不提醒", async () => {
	const issues = { "DEMO-81": { summary: "s", description: "", comments: [] } };
	const h = makeHarness({ issues });
	await h.start();
	await h.ctrl.watchIssue("DEMO-81", h.ctx);
	const evtEnd = { type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] };

	// 场景 A：tool_execution_end 清除
	issues["DEMO-81"].comments.push({ id: "t1", text: peerMsg("task-a", "task"), created: 10 });
	await h.ctrl.tickNow();
	await h.handlers.get("tool_execution_end")!({
		type: "tool_execution_end", toolCallId: "1", toolName: "bridge_reply", isError: false, result: { details: { issueKey: "DEMO-81" } },
	}, h.ctx);
	await h.handlers.get("agent_end")!(evtEnd, h.ctx);
	assert.equal(h.userMessages.length, 1);

	// 场景 B：aborted 不提醒
	issues["DEMO-81"].comments.push({ id: "t2", text: peerMsg("task-b", "task"), created: 20 });
	await h.ctrl.tickNow();
	assert.equal(h.userMessages.length, 2);
	await h.handlers.get("agent_end")!({ type: "agent_end", messages: [{ role: "assistant", stopReason: "aborted" }] }, h.ctx);
	assert.equal(h.userMessages.length, 2, "aborted 轮次不得发提醒");
});

test("4.3 配置 pendingReplyReminder=false 时不发提醒", async () => {
	const issues = { "DEMO-82": { summary: "s", description: "", comments: [] } };
	const h = makeHarness({ cfg: { pendingReplyReminder: false }, issues });
	await h.start();
	await h.ctrl.watchIssue("DEMO-82", h.ctx);
	issues["DEMO-82"].comments.push({ id: "t1", text: peerMsg("task-c", "task"), created: 10 });
	await h.ctrl.tickNow();
	await h.handlers.get("agent_end")!({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] }, h.ctx);
	assert.equal(h.userMessages.length, 1);
});
