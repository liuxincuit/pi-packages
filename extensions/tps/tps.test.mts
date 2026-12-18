// tps.test.mts — 纯逻辑与事件流行为单测。零依赖：`npm test` 覆盖。

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import tps, { STATUS_KEY } from "./index.ts";
import {
	aggregateTotals,
	computeStats,
	countUserTurns,
	ENTRY_TYPE,
	estimateTokens,
	formatAverageStatus,
	formatLiveStatus,
	formatMs,
	formatTokenCount,
	formatTps,
	parseTpsEntry,
} from "./logic.ts";

// —— logic ——

test("estimateTokens：空串为 0，中文按字、英文按 4 字符估算", () => {
	assert.equal(estimateTokens(""), 0);
	assert.equal(estimateTokens("hello"), 1.25);
	assert.equal(estimateTokens("你好世界"), 2.8);
	assert.equal(estimateTokens("ab你好"), 1.9); // 2/4 + 2*0.7
});

test("computeStats：TPS 按首 token 到结束的纯解码时间算，TTFT 单列", () => {
	const stats = computeStats({ outputTokens: 100, startedAt: 1000, firstTokenAt: 1500, endedAt: 3000 });
	assert.ok(stats);
	assert.equal(stats.tps, 100 / 1.5);
	assert.equal(stats.decodeMs, 1500);
	assert.equal(stats.ttftMs, 500);
	assert.equal(stats.elapsedMs, 2000);
});

test("computeStats：缺首 token 时退回从请求发出计时，TTFT 省略", () => {
	const stats = computeStats({ outputTokens: 50, startedAt: 1000, endedAt: 2000 });
	assert.ok(stats);
	assert.equal(stats.tps, 50);
	assert.equal(stats.ttftMs, undefined);
});

test("computeStats：无 token、时间倒流返回 undefined", () => {
	assert.equal(computeStats({ outputTokens: 0, startedAt: 1000, endedAt: 2000 }), undefined);
	assert.equal(computeStats({ outputTokens: 10, startedAt: 2000, endedAt: 1000 }), undefined);
	assert.equal(computeStats({ outputTokens: 10, startedAt: 1000, firstTokenAt: 1600, endedAt: 1600 })?.tps, 10000);
});

test("formatTps：<100 保留一位小数，>=100 取整", () => {
	assert.equal(formatTps(41.234), "41.2");
	assert.equal(formatTps(99.96), "100.0");
	assert.equal(formatTps(123.4), "123");
	assert.equal(formatTps(0), "0.0");
});

test("formatTokenCount：千位缩写", () => {
	assert.equal(formatTokenCount(512), "512");
	assert.equal(formatTokenCount(1234), "1.2k");
	assert.equal(formatTokenCount(12345), "12k");
});

test("formatMs：毫秒 / 秒 / 分秒", () => {
	assert.equal(formatMs(500), "500ms");
	assert.equal(formatMs(1200), "1.2s");
	assert.equal(formatMs(65000), "1m 5s");
});

test("formatLiveStatus 带轮数与 ~ 前缀；formatAverageStatus 按估算与否加 ~", () => {
	assert.equal(formatLiveStatus(3, 50, 1000), "第 3 轮 · ~50.0 token/秒 · 已输出 50 token");
	assert.equal(formatAverageStatus(3, 300, 7000, false), "第 3 轮 · 平均 42.9 token/秒 · 累计 300 token");
	assert.equal(formatAverageStatus(3, 300, 7000, true), "第 3 轮 · ~平均 42.9 token/秒 · 累计 300 token");
});

test("formatAverageStatus：累计解码时间太短时省略速度，只显示轮数与累计 token", () => {
	assert.equal(formatAverageStatus(1, 4, 1, false), "第 1 轮 · 累计 4 token");
});

test("parseTpsEntry：校验损坏的 entry 数据", () => {
	assert.deepEqual(parseTpsEntry({ tokens: 10, decodeMs: 500, estimated: false }), {
		tokens: 10,
		decodeMs: 500,
		estimated: false,
	});
	assert.equal(parseTpsEntry(null), undefined);
	assert.equal(parseTpsEntry({ tokens: 0, decodeMs: 500 }), undefined);
	assert.equal(parseTpsEntry({ tokens: 10, decodeMs: -1 }), undefined);
	assert.equal(parseTpsEntry({ tokens: "10", decodeMs: 500 }), undefined);
	assert.equal(parseTpsEntry({ tokens: 10, decodeMs: 500 })?.estimated, false);
});

test("aggregateTotals：只累加 pi-tps custom entry，忽略其他 entry 与坏数据", () => {
	const totals = aggregateTotals([
		{ type: "custom", customType: ENTRY_TYPE, data: { tokens: 60, decodeMs: 1000, estimated: false } },
		{ type: "message" },
		{ type: "custom", customType: "other", data: { tokens: 999, decodeMs: 1 } },
		{ type: "custom", customType: ENTRY_TYPE, data: { tokens: -5, decodeMs: 100 } },
		{ type: "custom", customType: ENTRY_TYPE, data: { tokens: 140, decodeMs: 4000, estimated: true } },
	]);
	assert.deepEqual(totals, { messages: 2, totalTokens: 200, totalDecodeMs: 5000, estimated: true });
});

test("countUserTurns：只数 user 消息，一条用户消息里多条 assistant 回复不增轮数", () => {
	const entries = [
		{ type: "message", message: { role: "user" } },
		{ type: "message", message: { role: "assistant" } },
		{ type: "custom", customType: ENTRY_TYPE, data: { tokens: 60, decodeMs: 1000 } },
		{ type: "message", message: { role: "toolResult" } },
		{ type: "message", message: { role: "assistant" } },
		{ type: "message", message: { role: "user" } },
	];
	assert.equal(countUserTurns(entries), 2);
	assert.equal(countUserTurns([]), 0);
});

// —— 扩展事件流 ——

type Handler = (event: any, ctx: any) => void;

function setup(initialEntries: Array<{ type: string; customType?: string; message?: unknown; data?: unknown }> = []) {
	const handlers = new Map<string, Handler>();
	const statuses: Array<string | undefined> = [];
	// 模拟当前分支：appendEntry 会挂到当前 leaf 上，/tree 回退就是 snip 掉尾部
	const entries = [...initialEntries];
	const appended: Array<{ customType: string; data: unknown }> = [];
	const pi = {
		on(name: string, handler: Handler) {
			handlers.set(name, handler);
		},
		appendEntry(customType: string, data?: unknown) {
			appended.push({ customType, data });
			entries.push({ type: "custom", customType, data });
		},
	};
	const ctx = {
		ui: {
			setStatus(key: string, text: string | undefined) {
				assert.equal(key, STATUS_KEY);
				statuses.push(text);
			},
		},
		sessionManager: {
			getBranch: () => entries,
		},
	};
	tps(pi as any);
	const emit = (name: string, event: any = {}) => {
		const handler = handlers.get(name);
		assert.ok(handler, `未注册事件 ${name}`);
		handler(event, ctx);
	};
	return { emit, statuses, entries, appended };
}

let now = 0;
const realNow = Date.now;
afterEach(() => {
	Date.now = realNow;
});

test("完整一轮：流式显示估算值，结束后用 usage.output 落准确值", () => {
	Date.now = () => now;
	now = 1000;
	const { emit, statuses } = setup();

	emit("message_start", { message: { role: "user" } });
	emit("before_provider_request");
	now = 1300;
	emit("message_start", { message: { role: "assistant" } });
	now = 1500;
	emit("message_update", {
		message: { role: "assistant" },
		assistantMessageEvent: { type: "text_delta", delta: "hello world" },
	});
	// 首 token 时刻（elapsed=0）不画实时值，等过了 MIN_TPS_DECODE_MS 再上屏
	assert.deepEqual(statuses, []);
	now = 1800;
	emit("message_update", {
		message: { role: "assistant" },
		assistantMessageEvent: { type: "text_delta", delta: " hello" },
	});
	assert.equal(statuses.at(-1), formatLiveStatus(1, estimateTokens("hello world hello"), 300));

	now = 3000;
	emit("message_end", {
		message: { role: "assistant", stopReason: "stop", usage: { output: 100 } },
	});
	assert.equal(statuses.at(-1), "第 1 轮 · 平均 66.7 token/秒 · 累计 100 token");
});

test("代理不报 usage：退回字符估算并带 ~ 前缀", () => {
	Date.now = () => now;
	now = 1000;
	const { emit, statuses } = setup();

	emit("before_provider_request");
	emit("message_start", { message: { role: "assistant" } });
	now = 2000;
	emit("message_update", {
		message: { role: "assistant" },
		assistantMessageEvent: { type: "text_delta", delta: "你好世界" },
	});
	now = 3000;
	emit("message_end", {
		message: { role: "assistant", stopReason: "stop", usage: { output: 0 } },
	});
	assert.equal(statuses.at(-1), "第 1 轮 · ~平均 2.8 token/秒 · 累计 3 token");
});

test("错误/中止且无 usage：清掉状态，不保留中途估算", () => {
	Date.now = () => now;
	now = 1000;
	const { emit, statuses } = setup();

	emit("before_provider_request");
	emit("message_start", { message: { role: "assistant" } });
	now = 1200;
	emit("message_update", {
		message: { role: "assistant" },
		assistantMessageEvent: { type: "text_delta", delta: "partial" },
	});
	now = 2000;
	emit("message_end", { message: { role: "assistant", stopReason: "error", usage: { output: 0 } } });
	assert.equal(statuses.at(-1), undefined);
});

test("thinking_delta 与 toolcall_delta 也计入输出", () => {
	Date.now = () => now;
	now = 1000;
	const { emit, statuses } = setup();

	emit("before_provider_request");
	emit("message_start", { message: { role: "assistant" } });
	now = 2000;
	emit("message_update", {
		message: { role: "assistant" },
		assistantMessageEvent: { type: "thinking_delta", delta: "abcd" },
	});
	emit("message_update", {
		message: { role: "assistant" },
		assistantMessageEvent: { type: "toolcall_delta", delta: "abcdefgh" },
	});
	now = 3000;
	emit("message_end", {
		message: { role: "assistant", stopReason: "toolUse", usage: { output: 20 } },
	});
	assert.equal(statuses.at(-1), "第 1 轮 · 平均 20.0 token/秒 · 累计 20 token");
});

test("用户消息与工具结果消息不触发计时", () => {
	Date.now = () => now;
	now = 1000;
	const { emit, statuses } = setup();

	emit("message_start", { message: { role: "user" } });
	emit("message_update", {
		message: { role: "user" },
		assistantMessageEvent: { type: "text_delta", delta: "x" },
	});
	emit("message_end", { message: { role: "user" } });
	assert.deepEqual(statuses, []);
});

test("agent_settled 兜底：流没走到 message_end 时清掉实时估算值", () => {
	Date.now = () => now;
	now = 1000;
	const { emit, statuses } = setup();

	emit("before_provider_request");
	emit("message_start", { message: { role: "assistant" } });
	now = 2000;
	emit("message_update", {
		message: { role: "assistant" },
		assistantMessageEvent: { type: "text_delta", delta: "hello" },
	});
	now = 2300;
	emit("message_update", {
		message: { role: "assistant" },
		assistantMessageEvent: { type: "text_delta", delta: "!" },
	});
	assert.match(statuses.at(-1) ?? "", /^第 1 轮 · ~/);
	emit("agent_settled", { aborted: true });
	assert.equal(statuses.at(-1), undefined);
	emit("session_shutdown");
});

test("多轮累计：显示轮数与总平均速度（按 token 加权，不是各轮算术平均）", () => {
	Date.now = () => now;
	const { emit, statuses, entries } = setup();

	// 第 1 轮：60 token / 1s = 60 token/秒
	now = 1000;
	entries.push({ type: "message", message: { role: "user" } });
	emit("message_start", { message: { role: "user" } });
	emit("before_provider_request");
	emit("message_start", { message: { role: "assistant" } });
	now = 1500;
	emit("message_update", {
		message: { role: "assistant" },
		assistantMessageEvent: { type: "text_delta", delta: "x" },
	});
	now = 2500;
	emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { output: 60 } } });
	assert.equal(statuses.at(-1), "第 1 轮 · 平均 60.0 token/秒 · 累计 60 token");

	// 第 2 轮：140 token / 4s = 35 token/秒 → 总 200 token / 5s = 40.0 token/秒（算术平均是 47.5）
	now = 10000;
	entries.push({ type: "message", message: { role: "user" } });
	emit("message_start", { message: { role: "user" } });
	emit("before_provider_request");
	emit("message_start", { message: { role: "assistant" } });
	now = 10500;
	emit("message_update", {
		message: { role: "assistant" },
		assistantMessageEvent: { type: "text_delta", delta: "y" },
	});
	now = 14500;
	emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { output: 140 } } });
	assert.equal(statuses.at(-1), "第 2 轮 · 平均 40.0 token/秒 · 累计 200 token");
});

test("session_start 按当前分支 entries 恢复累计（空会话则清空）", () => {
	Date.now = () => now;
	const { emit, statuses, entries } = setup();

	now = 1000;
	entries.push({ type: "message", message: { role: "user" } });
	emit("message_start", { message: { role: "user" } });
	emit("before_provider_request");
	emit("message_start", { message: { role: "assistant" } });
	now = 2000;
	emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { output: 30 } } });
	assert.equal(statuses.at(-1), "第 1 轮 · 平均 30.0 token/秒 · 累计 30 token");

	// 恢复同一会话：entries 还在，状态不变
	emit("session_start", {});
	assert.equal(statuses.at(-1), "第 1 轮 · 平均 30.0 token/秒 · 累计 30 token");

	// 新会话：分支里没有 entry → 清空
	entries.length = 0;
	emit("session_start", {});
	assert.equal(statuses.at(-1), undefined);
});

test("message_end 把本轮结果写成 pi-tps custom entry", () => {
	Date.now = () => now;
	const { emit, appended } = setup();

	now = 1000;
	emit("before_provider_request");
	emit("message_start", { message: { role: "assistant" } });
	now = 1500;
	emit("message_update", {
		message: { role: "assistant" },
		assistantMessageEvent: { type: "text_delta", delta: "x" },
	});
	now = 2500;
	emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { output: 60 } } });
	assert.deepEqual(appended, [{ customType: ENTRY_TYPE, data: { tokens: 60, decodeMs: 1000, estimated: false } }]);
});

test("session_tree 按当前分支重算：/tree 回退后的轮次不计入", () => {
	Date.now = () => now;
	const { emit, statuses, entries } = setup();

	// 第 1 轮：60 token / 1s
	now = 1000;
	entries.push({ type: "message", message: { role: "user" } });
	emit("message_start", { message: { role: "user" } });
	emit("before_provider_request");
	emit("message_start", { message: { role: "assistant" } });
	now = 1500;
	emit("message_update", {
		message: { role: "assistant" },
		assistantMessageEvent: { type: "text_delta", delta: "x" },
	});
	now = 2500;
	emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { output: 60 } } });
	// 第 2 轮：140 token / 4s → 累计 200 token / 5s = 40.0
	now = 10000;
	entries.push({ type: "message", message: { role: "user" } });
	emit("message_start", { message: { role: "user" } });
	emit("before_provider_request");
	emit("message_start", { message: { role: "assistant" } });
	now = 10500;
	emit("message_update", {
		message: { role: "assistant" },
		assistantMessageEvent: { type: "text_delta", delta: "y" },
	});
	now = 14500;
	emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { output: 140 } } });
	assert.equal(statuses.at(-1), "第 2 轮 · 平均 40.0 token/秒 · 累计 200 token");
	assert.equal(entries.length, 4); // 每轮 1 条 user 消息 + 1 条 pi-tps entry

	// 模拟 /tree 回到第 1 轮结束处（丢弃第 2 轮的 user 消息与 pi-tps entry）
	entries.splice(2);
	emit("session_tree", {});
	assert.equal(statuses.at(-1), "第 1 轮 · 平均 60.0 token/秒 · 累计 60 token");
});

test("session_start 从 fork/恢复的 entries 重建累计", () => {
	Date.now = () => now;
	const forkEntries = [
		{ type: "message", message: { role: "user" } },
		{ type: "custom", customType: ENTRY_TYPE, data: { tokens: 60, decodeMs: 1000, estimated: false } },
		{ type: "message", message: { role: "user" } },
		{ type: "custom", customType: ENTRY_TYPE, data: { tokens: 140, decodeMs: 4000, estimated: false } },
	];
	const { emit, statuses } = setup(forkEntries);

	emit("session_start", {});
	assert.equal(statuses.at(-1), "第 2 轮 · 平均 40.0 token/秒 · 累计 200 token");
});

test("轮数按用户消息计：一条用户消息里的两次工具调用回复仍是同一轮", () => {
	Date.now = () => now;
	const { emit, statuses, entries } = setup();

	now = 1000;
	entries.push({ type: "message", message: { role: "user" } });
	emit("message_start", { message: { role: "user" } });

	// 第一次 assistant 回复（工具调用）60 token / 1s
	emit("before_provider_request");
	emit("message_start", { message: { role: "assistant" } });
	now = 1500;
	emit("message_update", {
		message: { role: "assistant" },
		assistantMessageEvent: { type: "text_delta", delta: "x" },
	});
	now = 2500;
	emit("message_end", { message: { role: "assistant", stopReason: "toolUse", usage: { output: 60 } } });
	assert.equal(statuses.at(-1), "第 1 轮 · 平均 60.0 token/秒 · 累计 60 token");

	// 同一用户消息的第二条 assistant 回复 140 token / 4s，轮数不变
	now = 3000;
	emit("before_provider_request");
	emit("message_start", { message: { role: "assistant" } });
	now = 3500;
	emit("message_update", {
		message: { role: "assistant" },
		assistantMessageEvent: { type: "text_delta", delta: "y" },
	});
	now = 7500;
	emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { output: 140 } } });
	assert.equal(statuses.at(-1), "第 1 轮 · 平均 40.0 token/秒 · 累计 200 token");

	// 第二条用户消息才进入第 2 轮
	now = 8000;
	entries.push({ type: "message", message: { role: "user" } });
	emit("message_start", { message: { role: "user" } });
	emit("before_provider_request");
	emit("message_start", { message: { role: "assistant" } });
	now = 8500;
	emit("message_update", {
		message: { role: "assistant" },
		assistantMessageEvent: { type: "text_delta", delta: "z" },
	});
	now = 9000;
	emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { output: 10 } } });
	assert.equal(statuses.at(-1), "第 2 轮 · 平均 38.2 token/秒 · 累计 210 token");
});
