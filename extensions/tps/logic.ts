// logic.ts — 输出速度（TPS）的计算与格式化，无宿主依赖，便于单测。

/**
 * 把一段增量文本估算成 token 数。
 * CJK 字符按约 0.7 token/字，其余字符按约 4 字符/token。
 * 只用于流式期间的实时显示；结束后以 usage.output 为准。
 */
export function estimateTokens(text: string): number {
	if (!text) return 0;
	let cjk = 0;
	let other = 0;
	for (const ch of text) {
		if (isCjk(ch)) cjk++;
		else other++;
	}
	return cjk * 0.7 + other / 4;
}

function isCjk(ch: string): boolean {
	const code = ch.codePointAt(0) ?? 0;
	return (
		(code >= 0x4e00 && code <= 0x9fff) || // CJK 统一汉字
		(code >= 0x3400 && code <= 0x4dbf) || // 扩展 A
		(code >= 0x3000 && code <= 0x303f) || // CJK 标点
		(code >= 0xff00 && code <= 0xffef) || // 全角符号
		(code >= 0x3040 && code <= 0x30ff) // 假名
	);
}

export interface SpeedInput {
	/** 输出 token 数（usage.output 或估算值） */
	outputTokens: number;
	/** 请求发出时刻（毫秒时间戳） */
	startedAt: number;
	/** 首个内容 delta 到达时刻；拿不到时省略 */
	firstTokenAt?: number;
	/** 消息结束时刻 */
	endedAt: number;
}

export interface SpeedStats {
	/** 纯解码速度：outputTokens / (结束 - 首 token)，token/s */
	tps: number;
	/** 首 token 到结束的纯解码时间（毫秒） */
	decodeMs: number;
	/** 请求发出到首 token 的等待时间（毫秒） */
	ttftMs?: number;
	/** 请求发出到结束的总耗时（毫秒） */
	elapsedMs: number;
}

/**
 * 纯解码时间低于这个阈值时不显示 tok/s。
 * 短回复（几个 token）的生成时间只有几毫秒，毫秒级计时会把速度放大成几千 tok/s；
 * 流式显示也等过了这段时间才开始，避免首帧算出荒谬值。
 */
export const MIN_TPS_DECODE_MS = 250;

/**
 * 计算一轮 assistant 输出的速度。
 * 结束时间不晚于开始时、或 token 数无效时返回 undefined（不渲染假数据）。
 */
export function computeStats(input: SpeedInput): SpeedStats | undefined {
	const { outputTokens, startedAt, firstTokenAt, endedAt } = input;
	if (!Number.isFinite(outputTokens) || outputTokens <= 0) return undefined;
	if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt < startedAt) return undefined;

	const decodeStart = firstTokenAt ?? startedAt;
	const decodeMs = Math.max(1, endedAt - decodeStart);
	const ttftMs = firstTokenAt === undefined ? undefined : Math.max(0, firstTokenAt - startedAt);
	return {
		tps: (outputTokens / decodeMs) * 1000,
		decodeMs,
		ttftMs,
		elapsedMs: Math.max(0, endedAt - startedAt),
	};
}

/** 保留一位小数；上到 100 后取整，避免状态行太宽。 */
export function formatTps(tps: number): string {
	if (!Number.isFinite(tps) || tps <= 0) return "0.0";
	return tps >= 100 ? String(Math.round(tps)) : tps.toFixed(1);
}

export function formatTokenCount(tokens: number): string {
	const n = Math.max(0, tokens);
	if (n < 1000) return String(Math.round(n));
	if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
	return `${Math.round(n / 1000)}k`;
}

export function formatMs(ms: number): string {
	const value = Math.max(0, ms);
	if (value < 1000) return `${Math.round(value)}ms`;
	if (value < 60000) return `${(value / 1000).toFixed(1)}s`;
	const m = Math.floor(value / 60000);
	const s = Math.round((value % 60000) / 1000);
	return `${m}m ${s}s`;
}

/** 流式期间的实时状态：`第 3 轮 · ~42.1 token/秒 · 已输出 1.2k token`（估算值，带 ~ 前缀）。 */
export function formatLiveStatus(turn: number, estimatedTokens: number, elapsedMs: number): string {
	const tps = (estimatedTokens / Math.max(1, elapsedMs)) * 1000;
	return `第 ${turn} 轮 · ~${formatTps(tps)} token/秒 · 已输出 ${formatTokenCount(estimatedTokens)} token`;
}

/**
 * 结束后的常驻状态：`第 3 轮 · 平均 42.9 token/秒 · 累计 300 token`。
 * 平均速度 = 累计输出 token / 累计纯解码时间（按 token 加权，不是各轮速度的算术平均）。
 * 累计解码时间太短（< MIN_TPS_DECODE_MS）时省略速度，只留轮数与累计 token。
 * 累计中包含字符估算的轮次时，平均速度前加 ~。
 */
export function formatAverageStatus(turns: number, totalTokens: number, totalDecodeMs: number, estimated: boolean): string {
	const parts = [`第 ${turns} 轮`];
	if (totalDecodeMs >= MIN_TPS_DECODE_MS) {
		const tps = (totalTokens / totalDecodeMs) * 1000;
		parts.push(`${estimated ? "~" : ""}平均 ${formatTps(tps)} token/秒`);
	}
	parts.push(`累计 ${formatTokenCount(totalTokens)} token`);
	return parts.join(" · ");
}

// —— 会话 entry 持久化 ——

/** 存在 session entry 里的自定义类型 */
export const ENTRY_TYPE = "pi-tps";

export interface TpsEntryData {
	tokens: number;
	decodeMs: number;
	estimated: boolean;
}

export interface Totals {
	/** pi-tps entry 条数（= assistant 回复数，不是显示的轮数） */
	messages: number;
	totalTokens: number;
	totalDecodeMs: number;
	/** 累计中是否包含字符估算的轮次 */
	estimated: boolean;
}

export function emptyTotals(): Totals {
	return { messages: 0, totalTokens: 0, totalDecodeMs: 0, estimated: false };
}

export function addTotals(totals: Totals, tokens: number, decodeMs: number, estimated: boolean): Totals {
	return {
		messages: totals.messages + 1,
		totalTokens: totals.totalTokens + tokens,
		totalDecodeMs: totals.totalDecodeMs + decodeMs,
		estimated: totals.estimated || estimated,
	};
}

/** 校验一条 custom entry 的 data；损坏或手改坏的条目直接忽略，不让统计崩掉。 */
export function parseTpsEntry(data: unknown): TpsEntryData | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const record = data as Record<string, unknown>;
	const { tokens, decodeMs } = record;
	if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return undefined;
	if (typeof decodeMs !== "number" || !Number.isFinite(decodeMs) || decodeMs <= 0) return undefined;
	return { tokens, decodeMs, estimated: record.estimated === true };
}

export interface SessionEntryLike {
	type: string;
	customType?: string;
	message?: { role?: string };
	data?: unknown;
}

/**
 * 按当前分支的 entries 重算累计。必须传 getBranch() 的结果，不能传 getEntries()：
 * getEntries() 返回文件里全部条目，包含 /tree 回退掉的旧分支。
 */
export function aggregateTotals(entries: readonly SessionEntryLike[]): Totals {
	let totals = emptyTotals();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
		const data = parseTpsEntry(entry.data);
		if (!data) continue;
		totals = addTotals(totals, data.tokens, data.decodeMs, data.estimated);
	}
	return totals;
}

/**
 * 数当前分支上的用户消息条数。轮数按用户发的消息算，一条用户消息触发多次
 * assistant 回复（工具调用循环）仍算一轮。
 */
export function countUserTurns(entries: readonly SessionEntryLike[]): number {
	let turns = 0;
	for (const entry of entries) {
		if (entry.type === "message" && entry.message?.role === "user") turns += 1;
	}
	return turns;
}
