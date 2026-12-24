// subscribe.test.mts — 用假 pi 与假 API 做扩展挂载测试：会话状态恢复、订阅命令与 bridge_subscribe 工具。

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HttpError, type CommentItem, type YouTrackApi } from "./api.ts";
import type { LoadedConfig } from "./config.ts";
import { registerBridge, type BridgeDeps } from "./index.ts";
import { STATE_ENTRY_TYPE } from "./logic.ts";

interface FakeCommand {
	handler: (args: string, ctx: ExtensionContext) => Promise<void>;
}

interface FakeTool {
	name: string;
	execute: (...args: any[]) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;
}

function makeEnv(options?: {
	cfg?: Partial<LoadedConfig["config"]>;
	issues?: Record<string, { summary: string; description: string; comments: CommentItem[] }>;
	sharedEntries?: any[];
	uuidSeq?: string[];
}) {
	const entries: any[] = options?.sharedEntries ?? [];
	const issues = options?.issues ?? {};
	const notifications: Array<{ text: string; level?: string }> = [];
	const userMessages: Array<{ text: string; options?: unknown }> = [];
	const commands = new Map<string, FakeCommand>();
	const tools = new Map<string, FakeTool>();
	const handlers = new Map<string, (event: any, ctx: ExtensionContext) => any>();
	const intervals: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];

	const cfg: LoadedConfig = {
		path: "/fake/ytb-config.json",
		warnings: [],
		config: {
			baseUrl: "https://yt.example.com",
			token: "fake-token",
			pollIntervalMs: 15000,
			acceptUnenveloped: true,
			pendingReplyReminder: true,
			...options?.cfg,
		},
	};

	const apiCalls = { getIssueSummary: [] as string[], listCommentsPage: 0, createComment: 0 };
	const fakeApi: YouTrackApi = {
		async getIssueSummary(key) {
			apiCalls.getIssueSummary.push(key);
			const hit = issues[key];
			if (!hit) throw new HttpError(404, "HTTP 404 not found");
			return { idReadable: key, summary: hit.summary, description: hit.description };
		},
		async listCommentsPage(key, top = 100, skip = 0) {
			apiCalls.listCommentsPage++;
			const all = issues[key]?.comments ?? [];
			return all.slice(skip, skip + top);
		},
		async createComment(key, text) {
			apiCalls.createComment++;
			const id = `srv-${apiCalls.createComment}`;
			const c: CommentItem = { id, text, created: Date.now() + apiCalls.createComment };
			(issues[key] ??= { summary: key, description: "", comments: [] }).comments.push(c);
			return { id };
		},
	};

	const ctx = {
		hasUI: true,
		isIdle: () => true,
		ui: {
			notify: (text: string, level?: string) => notifications.push({ text, level }),
			setStatus: () => {},
		},
		sessionManager: {
			getEntries: () => entries,
		},
	} as unknown as ExtensionContext;

	const pi = {
		on: (event: string, fn: any) => {
			handlers.set(event, fn);
		},
		registerCommand: (name: string, opts: FakeCommand) => commands.set(name, opts),
		registerTool: (def: FakeTool) => tools.set(def.name, def),
		appendEntry: (customType: string, data: unknown) => {
			entries.push({ type: "custom", customType, data });
		},
		sendUserMessage: (text: string, opts?: unknown) => {
			userMessages.push({ text, options: opts });
		},
	} as unknown as ExtensionAPI;

	let seq = 0;
	const deps: BridgeDeps = {
		loadConfig: () => cfg,
		createApi: () => fakeApi,
		setIntervalFn: (fn, ms) => {
			const item = { fn, ms, cleared: false };
			intervals.push(item);
			return item;
		},
		clearIntervalFn: (h) => {
			const found = intervals.find((i) => i === h);
			if (found) found.cleared = true;
		},
		randomUuid: options?.uuidSeq
			? () => options.uuidSeq![seq++ % options.uuidSeq!.length]
			: () => `uuid-${Math.random().toString(16).slice(2)}-${++seq}`,
	};

	const ctrl = registerBridge(pi, deps);
	return { entries, notifications, userMessages, commands, tools, handlers, intervals, apiCalls, issues, ctx, pi, deps, ctrl };
}

const comment = (id: string, created: number, text = id): CommentItem => ({ id, text, created });

test("3.1 新会话生成 12 位 peerId 并落盘初始快照；恢复会话还原 peerId/游标且不重复写快照", async () => {
	const sharedEntries: any[] = [];
	const issues = { "DEMO-100": { summary: "任务", description: "背景", comments: [comment("c1", 100)] } };
	const env1 = makeEnv({ issues, sharedEntries, uuidSeq: ["aaaaaaaa1111-0000-0000-0000-000000000000"] });
	await env1.handlers.get("session_start")!({ type: "session_start" }, env1.ctx);

	assert.equal(env1.ctrl.getState().peerId.length, 12);
	const stateEntries1 = sharedEntries.filter((e) => e.customType === STATE_ENTRY_TYPE);
	assert.equal(stateEntries1.length, 1, "新会话初始化写入一次快照");

	await env1.ctrl.watchIssue("DEMO-100", env1.ctx);
	const savedCursor = env1.ctrl.getState().watches["DEMO-100"].cursor.created;
	assert.equal(savedCursor, 100);
	const countAfterWatch = sharedEntries.filter((e) => e.customType === STATE_ENTRY_TYPE).length;
	await env1.handlers.get("session_shutdown")!({ type: "session_shutdown" }, env1.ctx);

	// 同一份 session entries 重新挂载扩展（不同实例、不同内部闭包）
	const env2 = makeEnv({ issues, sharedEntries, uuidSeq: ["bbbbbbbb2222-0000-0000-0000-000000000000"] });
	await env2.handlers.get("session_start")!({ type: "session_start" }, env2.ctx);
	assert.equal(env2.ctrl.getState().peerId, env1.ctrl.getState().peerId, "恢复会话 peerId 必须不变");
	assert.equal(env2.ctrl.getState().watches["DEMO-100"].cursor.created, savedCursor);
	assert.equal(sharedEntries.filter((e) => e.customType === STATE_ENTRY_TYPE).length, countAfterWatch, "恢复相同快照不应重复写 entry");

	// 另一个全新会话的 peerId 与状态相互独立
	const env3 = makeEnv({ issues, uuidSeq: ["bbbbbbbb2222-0000-0000-0000-000000000000"] });
	await env3.handlers.get("session_start")!({ type: "session_start" }, env3.ctx);
	assert.notEqual(env3.ctrl.getState().peerId, env2.ctrl.getState().peerId);
	assert.equal(env3.ctrl.getState().watches["DEMO-100"], undefined);
});

test("3.2 首次订阅不回放历史、多参数订阅、重复订阅幂等、取消订阅移除", async () => {
	const history = Array.from({ length: 20 }, (_, i) => comment(`c${i}`, (i + 1) * 100));
	const env = makeEnv({
		issues: {
			"DEMO-100": { summary: "一", description: "", comments: [...history] },
			"DEMO-101": { summary: "二", description: "", comments: [comment("x1", 500)] },
		},
	});
	await env.handlers.get("session_start")!({ type: "session_start" }, env.ctx);

	// 多参数命令
	await env.commands.get("yt-watch")!.handler("DEMO-100 DEMO-101", env.ctx);
	const st = env.ctrl.getState();
	assert.deepEqual(Object.keys(st.watches).sort(), ["DEMO-100", "DEMO-101"]);
	assert.equal(st.watches["DEMO-100"].cursor.created, 2000, "游标应定位到第 20 条历史评论，不回放");
	assert.equal(env.userMessages.length, 0, "订阅动作本身不向模型注入消息");

	// 重复订阅幂等：不再调 getIssueSummary 也不重复写快照
	const beforeGet = env.apiCalls.getIssueSummary.length;
	const beforeEntries = env.entries.length;
	await env.commands.get("yt-watch")!.handler("DEMO-100", env.ctx);
	assert.equal(env.apiCalls.getIssueSummary.length, beforeGet);
	assert.equal(env.entries.length, beforeEntries);
	assert.equal(Object.keys(env.ctrl.getState().watches).length, 2);

	// 定时器已启动且只有一个（两个 Issue 共用一个轮询定时器）
	assert.equal(env.intervals.filter((i) => !i.cleared).length, 1);

	// 取消订阅
	await env.commands.get("yt-unwatch")!.handler("DEMO-100", env.ctx);
	assert.equal(env.ctrl.getState().watches["DEMO-100"], undefined);
	await env.commands.get("yt-watches")!.handler("", env.ctx);
	const lastNotice = env.notifications[env.notifications.length - 1].text;
	assert.ok(lastNotice.includes("DEMO-101"));
	assert.ok(!lastNotice.includes("DEMO-100"));

	await env.commands.get("yt-unwatch")!.handler("DEMO-101", env.ctx);
	assert.ok(env.intervals.every((i) => i.cleared), "取消全部订阅后应停止定时器");
});

test("3.2 非法参数、无 token、无 baseUrl、Issue 404 均不订阅也不发对应请求", async () => {
	// 无参数与非法格式
	const envBad = makeEnv({ issues: { "DEMO-1": { summary: "s", description: "", comments: [] } } });
	await envBad.handlers.get("session_start")!({ type: "session_start" }, envBad.ctx);
	await envBad.commands.get("yt-watch")!.handler("", envBad.ctx);
	await envBad.commands.get("yt-watch")!.handler("not-an-issue", envBad.ctx);
	assert.deepEqual(envBad.ctrl.getState().watches, {});
	assert.equal(envBad.apiCalls.getIssueSummary.length, 0);

	// 无 token
	const envNoToken = makeEnv({ cfg: { token: "" }, issues: { "DEMO-1": { summary: "s", description: "", comments: [] } } });
	await envNoToken.handlers.get("session_start")!({ type: "session_start" }, envNoToken.ctx);
	const r1 = await envNoToken.ctrl.watchIssue("DEMO-1", envNoToken.ctx);
	assert.equal(r1.ok, false);
	assert.match(r1.message, /YOUTRACK_TOKEN/);
	assert.equal(envNoToken.apiCalls.getIssueSummary.length, 0);

	// 无 baseUrl
	const envNoUrl = makeEnv({ cfg: { baseUrl: "" }, issues: { "DEMO-1": { summary: "s", description: "", comments: [] } } });
	await envNoUrl.handlers.get("session_start")!({ type: "session_start" }, envNoUrl.ctx);
	const r2 = await envNoUrl.ctrl.watchIssue("DEMO-1", envNoUrl.ctx);
	assert.equal(r2.ok, false);
	assert.match(r2.message, /baseUrl/);
	assert.equal(envNoUrl.apiCalls.getIssueSummary.length, 0);

	// Issue 不存在（404）
	const env404 = makeEnv({ issues: {} });
	await env404.handlers.get("session_start")!({ type: "session_start" }, env404.ctx);
	const r3 = await env404.ctrl.watchIssue("DEMO-404", env404.ctx);
	assert.equal(r3.ok, false);
	assert.match(r3.message, /404/);
	assert.deepEqual(env404.ctrl.getState().watches, {});
});

test("3.2 bridge_subscribe 工具支持模型自主订阅与取消", async () => {
	const env = makeEnv({ issues: { "DEMO-200": { summary: "新任务", description: "d", comments: [comment("a", 10)] } } });
	await env.handlers.get("session_start")!({ type: "session_start" }, env.ctx);
	const tool = env.tools.get("bridge_subscribe")!;

	const r1 = await tool.execute("t1", { action: "watch", issue: "demo-200" }, undefined, undefined, env.ctx);
	assert.equal(r1.isError, false);
	assert.ok(env.ctrl.getState().watches["DEMO-200"], "小写输入归一为大写 Issue 前缀");
	assert.equal(env.ctrl.getState().watches["DEMO-200"].cursor.created, 10);

	const r2 = await tool.execute("t2", { action: "unwatch", issue: "DEMO-200" }, undefined, undefined, env.ctx);
	assert.equal(r2.isError, false);
	assert.equal(env.ctrl.getState().watches["DEMO-200"], undefined);
});

