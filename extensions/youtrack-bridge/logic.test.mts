// logic.test.mts — youtrack-bridge 纯逻辑单测。

import assert from "node:assert/strict";
import { test } from "node:test";
import type { CommentItem } from "./api.ts";
import {
	advanceCursor,
	classifyComments,
	decideDelivery,
	fetchNewBatch,
	formatComment,
	initCursorFromComments,
	isCommentAfterCursor,
	normalizeState,
	parseEnvelope,
	renderUserMessage,
	restoreState,
	STATE_ENTRY_TYPE,
	stripEnvelope,
	type Cursor,
} from "./logic.ts";

test("信封生成与解析往返一致（默认 urgent=false）", () => {
	const text = formatComment({ msgId: "m-1", from: "peerA", kind: "task" }, "第一行\n第二行");
	const env = parseEnvelope(text);
	assert.deepEqual(env, { msgId: "m-1", from: "peerA", kind: "task", urgent: false });
	assert.equal(stripEnvelope(text), "第一行\n第二行");
});

test("CRLF 信封也能正确解析与剥离", () => {
	const text = '[yt-bridge] {"msgId":"m2","from":"p1","kind":"reply","urgent":true}\r\n\r\n\r\n正文\r\n行2';
	const env = parseEnvelope(text);
	assert.equal(env?.msgId, "m2");
	assert.equal(env?.kind, "reply");
	assert.equal(env?.urgent, true);
	assert.equal(stripEnvelope(text), "正文\n行2");
});

test("非法信封返回 null：非 JSON、缺 msgId、缺 from、空字符串字段、无信封", () => {
	const bad = [
		"[yt-bridge] {broken",
		'[yt-bridge] {"from":"p1","kind":"task"}',
		'[yt-bridge] {"msgId":"m1","kind":"task"}',
		'[yt-bridge] {"msgId":"  ","from":"p1"}',
		'[yt-bridge] {"msgId":"m1","from":""}',
		"普通网页评论没有信封",
		"",
	];
	for (const b of bad) {
		assert.equal(parseEnvelope(b), null, `应当判为无信封: ${b}`);
		assert.equal(stripEnvelope(b), b.replace(/\r\n/g, "\n"));
	}
});

test("非法 kind 归一为 task，非 true 的 urgent 归一为 false", () => {
	const env = parseEnvelope('[yt-bridge] {"msgId":"m1","from":"p1","kind":"bogus","urgent":"yes"}');
	assert.deepEqual(env, { msgId: "m1", from: "p1", kind: "task", urgent: false });
});

test("正文里出现类似信封的第二行不会被误判", () => {
	const body = "正文第一行\n[yt-bridge] {\"msgId\":\"fake\",\"from\":\"other\"}\n末尾";
	const text = formatComment({ msgId: "real", from: "peerB", kind: "task" }, body);
	assert.equal(parseEnvelope(text)?.msgId, "real");
	assert.equal(stripEnvelope(text), body);
});

function c(id: string, created: number, text = id): CommentItem {
	return { id, text, created, authorLogin: "same-user" };
}

/** 构造一个模拟服务端分页（页内/页间顺序任意）的 listPage 函数。 */
function pagedSource(serverOrder: CommentItem[], calls?: Array<{ top: number; skip: number }>) {
	return async (top: number, skip: number) => {
		calls?.push({ top, skip });
		return serverOrder.slice(skip, skip + top);
	};
}

test("游标初始化：空 Issue 为 -1/空数组，非空取最大 created 与同毫秒全部 ID", () => {
	assert.deepEqual(initCursorFromComments([]), { created: -1, idsAtCreated: [] });
	const cur = initCursorFromComments([c("a", 10), c("b", 30), c("c", 30), c("d", 20)]);
	assert.deepEqual(cur, { created: 30, idsAtCreated: ["b", "c"] });
});

test("同毫秒多条新评论不丢：同一 created 下未见的 ID 仍能判新并累积推进", () => {
	let cursor: Cursor = { created: 100, idsAtCreated: ["a"] };
	assert.equal(isCommentAfterCursor(c("a", 100), cursor), false);
	assert.equal(isCommentAfterCursor(c("b", 100), cursor), true);
	assert.equal(isCommentAfterCursor(c("old", 50), cursor), false);

	const batch = [c("c", 100), c("b", 100)]; // 故意乱序传入
	cursor = advanceCursor(cursor, batch);
	assert.deepEqual(cursor, { created: 100, idsAtCreated: ["a", "b", "c"] });
	// 同毫秒稍后又来一条 d，依然不会被漏掉
	assert.equal(isCommentAfterCursor(c("d", 100), cursor), true);
});

test("超过 200 条评论且服务端乱序分页时仍能拉到最新评论（不卡在旧第 200 条）", async () => {
	const history: CommentItem[] = [];
	for (let i = 1; i <= 260; i++) history.push(c(`id-${String(i).padStart(4, "0")}`, i * 1000));
	const cursor = initCursorFromComments(history); // 订阅时已有 260 条历史，游标停在最末一条
	// 订阅后又新增 3 条，且服务端返回顺序完全打乱（例如按 updated 排）
	const fresh = [c("new-1", 261000), c("new-2", 262000), c("new-3", 263000)];
	const reversed = [...history].reverse();
	const shuffled = [...reversed.slice(0, 130), ...fresh, ...reversed.slice(130)];
	const { items } = await fetchNewBatch(pagedSource(shuffled), cursor);
	assert.deepEqual(items.map((x) => x.id), ["new-1", "new-2", "new-3"]);
	const after = advanceCursor(cursor, items);
	assert.equal(after.created, 263000);
});

test("分页拉全后单轮处理超上限时，游标只推进到已处理末尾，下轮续拉不丢同毫秒项", async () => {
	const server: CommentItem[] = [];
	for (let i = 1; i <= 12; i++) server.push(c(`c${i}`, 1000 + Math.floor(i / 2))); // 每两条同一毫秒
	let cursor: Cursor = { created: -1, idsAtCreated: [] };
	const got: string[] = [];

	for (let round = 0; round < 5; round++) {
		const { items, hasMore } = await fetchNewBatch(pagedSource(server), cursor, { pageSize: 4, maxPerBatch: 5 });
		if (items.length === 0) break;
		got.push(...items.map((x) => x.id));
		cursor = advanceCursor(cursor, items);
		if (!hasMore) {
			// 再拉一轮验证不重复
			const again = await fetchNewBatch(pagedSource(server), cursor, { pageSize: 4, maxPerBatch: 5 });
			assert.equal(again.items.length, 0);
			break;
		}
	}

	assert.equal(got.length, 12);
	assert.deepEqual([...got].sort(), server.map((x) => x.id).sort());
	assert.equal(new Set(got).size, 12, "不得有重复消费");
});

const BASE_CTX = { peerId: "self-peer", sentCommentIds: [], seenMsgIds: [], acceptUnenveloped: true };

test("分类：同账号 author 下本端 from 丢弃、对端 from 接收", () => {
	const selfMsg = formatComment({ msgId: "m-self", from: "self-peer", kind: "task" }, "我发的");
	const peerMsg = formatComment({ msgId: "m-peer", from: "other-peer", kind: "task" }, "对端发的");
	const { items, nextCursor, msgIdsToRecord } = classifyComments(
		[c("1", 100, selfMsg), c("2", 200, peerMsg)],
		{ created: -1, idsAtCreated: [] },
		BASE_CTX,
	);
	assert.deepEqual(items.map((i) => i.disposition), ["drop", "inject"]);
	assert.equal(nextCursor.created, 200, "本端消息丢弃后游标同样前进");
	assert.deepEqual(msgIdsToRecord, ["m-peer"], "被丢弃的本端消息不应把对端去重表搞脏");
});

test("分类：sentCommentIds 命中丢弃、seenMsgIds 及同批重复 msgId 跳过", () => {
	const m1 = formatComment({ msgId: "dup", from: "other", kind: "task" }, "a");
	const m2 = formatComment({ msgId: "dup", from: "other", kind: "task" }, "a 重发");
	const m3 = formatComment({ msgId: "seen-before", from: "other", kind: "task" }, "b");
	const { items } = classifyComments(
		[c("c-new", 1, m1), c("c-dup", 2, m2), c("c-sent", 3, formatComment({ msgId: "m-x", from: "other", kind: "task" }, "x")), c("c-seen", 4, m3)],
		{ created: -1, idsAtCreated: [] },
		{ ...BASE_CTX, sentCommentIds: ["c-sent"], seenMsgIds: ["seen-before"] },
	);
	assert.deepEqual(items.map((i) => i.disposition), ["inject", "drop", "drop", "drop"]);
});

test("分类：网页无信封评论按 acceptUnenveloped 决定注入或忽略，忽略时游标仍推进", () => {
	const on = classifyComments([c("w1", 500, "网页手写")], { created: -1, idsAtCreated: [] }, BASE_CTX);
	assert.equal(on.items[0].disposition, "inject");
	const onText = renderUserMessage({ issueKey: "DEMO-1", items: on.items, includeBackground: false });
	assert.ok(onText.includes("来自网页的无信封评论"));
	assert.ok(onText.includes("调用 bridge_reply 工具"), "无信封评论应提示调用 bridge_reply 工具回写");
	assert.ok(onText.includes("tool_search"), "应提示未加载 bridge_reply 时先搜索工具");

	const off = classifyComments([c("w2", 600, "网页手写")], on.nextCursor, { ...BASE_CTX, acceptUnenveloped: false });
	assert.equal(off.items[0].disposition, "ignore");
	assert.equal(off.nextCursor.created, 600);
});

test("分类与渲染：notice 只通知不注入；task/reply 标注类型与回写方式", () => {
	const notice = formatComment({ msgId: "n1", from: "other", kind: "notice" }, "纯知会");
	const n = classifyComments([c("n", 10, notice)], { created: -1, idsAtCreated: [] }, BASE_CTX);
	assert.equal(n.items[0].disposition, "notice");
	assert.equal(n.msgIdsToRecord.length, 1);

	const task = formatComment({ msgId: "t1", from: "other", kind: "task" }, "请做 A");
	const reply = formatComment({ msgId: "r1", from: "other", kind: "reply" }, "A 的结果收到了");
	const { items } = classifyComments([c("t", 20, task), c("r", 30, reply)], n.nextCursor, BASE_CTX);
	const text = renderUserMessage({ issueKey: "DEMO-9", items, includeBackground: false });
	assert.ok(text.includes("需要处理并回写结果的任务"));
	assert.ok(text.includes("tool_search"), "应提示未加载 bridge_reply 时先搜索工具");
	assert.ok(text.includes("调用 bridge_reply 工具"));
	assert.ok(text.includes("据此继续推进工作"));
	assert.ok(text.includes("写回 DEMO-9"));
});

test("渲染：首次注入附标题与截断 2000 字符背景，后续不重复背景；正文已剥离信封", () => {
	const body = formatComment({ msgId: "m", from: "p", kind: "task" }, "正文内容");
	const item = { comment: c("1", 1, body), envelope: parseEnvelope(body)! };
	const first = renderUserMessage({ issueKey: "DEMO-1", items: [item], includeBackground: true, summary: "任务标题", description: "长".repeat(2500) });
	assert.ok(first.includes("任务标题"));
	assert.ok(first.includes("正文内容"));
	assert.ok(!first.includes("[yt-bridge]"), "注入正文不应残留信封首行");
	assert.ok(!first.includes("长".repeat(2001)));

	const later = renderUserMessage({ issueKey: "DEMO-1", items: [item], includeBackground: false });
	assert.ok(!later.includes("任务背景"));
});

test("投递决策：空闲不传 deliverAs；忙碌默认 followUp；含 urgent 用 steer", () => {
	const plain = { envelope: { msgId: "1", from: "p", kind: "task" as const, urgent: false } };
	const urgent = { envelope: { msgId: "2", from: "p", kind: "task" as const, urgent: true } };
	assert.deepEqual(decideDelivery(true, [plain]), {});
	assert.deepEqual(decideDelivery(false, [plain]), { deliverAs: "followUp" });
	assert.deepEqual(decideDelivery(false, [plain, urgent]), { deliverAs: "steer" });
});

test("快照恢复：倒序取最新合法快照，跳过损坏快照，无快照时回退默认状态并生成 peerId", () => {
	let seq = 0;
	const gen = () => `peer-${++seq}`;
	const e = (customType: string, data: unknown) => ({ type: "custom", customType, data });
	const other = { type: "message", data: {} };

	const s1 = { peerId: "p1", watches: {}, seenMsgIds: [], sentCommentIds: [], lastSourceIssue: null };
	const s2 = { ...s1, lastSourceIssue: "DEMO-9" };
	const restored = restoreState([
		e(STATE_ENTRY_TYPE, s1),
		other,
		e(STATE_ENTRY_TYPE, s2),
		e(STATE_ENTRY_TYPE, { watches: "broken" }), // 最新一条损坏，应回退到上一条完好快照 s2
	], gen);
	assert.equal(restored.source, "restored");
	assert.equal(restored.state.lastSourceIssue, "DEMO-9");
	assert.equal(restored.state.peerId, "p1");

	const fresh = restoreState([e(STATE_ENTRY_TYPE, { peerId: 123 }), other], gen);
	assert.equal(fresh.source, "new");
	assert.equal(fresh.state.peerId, "peer-1");
});

test("快照归一化：seenMsgIds 夹紧到 100、sentCommentIds 夹紧到 200，非法 watch 项被剔除", () => {
	const raw = {
		peerId: "p",
		watches: {
			"DEMO-1": { cursor: { created: 10, idsAtCreated: ["a", "a"] }, backgroundInjected: true },
			"DEMO-BAD": { cursor: { created: "no" } },
		},
		seenMsgIds: Array.from({ length: 150 }, (_, i) => `m${i}`),
		sentCommentIds: Array.from({ length: 250 }, (_, i) => `c${i}`),
		lastSourceIssue: "DEMO-1",
	};
	const s = normalizeState(raw)!;
	assert.equal(s.seenMsgIds.length, 100);
	assert.equal(s.seenMsgIds[s.seenMsgIds.length - 1], "m149");
	assert.equal(s.sentCommentIds.length, 200);
	assert.deepEqual(Object.keys(s.watches), ["DEMO-1"]);
	assert.deepEqual(s.watches["DEMO-1"].cursor.idsAtCreated, ["a"]);
});
