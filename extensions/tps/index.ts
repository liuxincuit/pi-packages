// tps.ts — 在 footer 的扩展状态行显示模型输出速度。
//
// 口径：
// - before_provider_request 记请求发出时刻；
// - 首个内容 delta（text/thinking/toolcall）到达记首 token；
// - message_end 用 usage.output 算纯解码速度 = output / (结束 - 首 token)；
// - usage.output 缺失（代理不报 usage）或中断后没有 usage 时退回字符估算，显示带 ~ 前缀；
// - 流式期间 usage 不可用，只能用字符估算每 200ms 刷一次；
// - 每条 assistant 回复结果写成 custom entry（pi-tps）持久化到会话；
// - 状态行显示的「第 N 轮」按用户消息数算（一条用户消息算一轮，工具调用循环不增轮数）；
//   平均速度 = 当前分支所有 pi-tps entry 的总 token / 总解码时间。
// - /tree 切分支、/fork 新会话、/resume 后都按当前分支的 entries 重算（getBranch，不是 getEntries）。
//
// 显示位置：ctx.ui.setStatus("tps", ...) 落在内置 footer 的扩展状态行（stats 行下面一行），
// 不替换内置 footer，pi 升级不会失同步。

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	addTotals,
	aggregateTotals,
	computeStats,
	countUserTurns,
	ENTRY_TYPE,
	emptyTotals,
	estimateTokens,
	formatAverageStatus,
	formatLiveStatus,
	MIN_TPS_DECODE_MS,
} from "./logic.ts";

export const STATUS_KEY = "tps";
const PAINT_INTERVAL_MS = 200;

export default function tps(pi: ExtensionAPI): void {
	let totals = emptyTotals();
	let userTurns = 0;
	let ui: ExtensionContext["ui"] | undefined;
	let requestStartedAt: number | undefined;
	let messageStartedAt: number | undefined;
	let firstTokenAt: number | undefined;
	let streaming = false;
	let estimatedTokens = 0;
	let lastPaintAt = 0;
	let lastStatus: string | undefined;
	let ticker: ReturnType<typeof setInterval> | undefined;

	const writeStatus = (text: string | undefined): void => {
		if (text === lastStatus) return;
		lastStatus = text;
		ui?.setStatus(STATUS_KEY, text);
	};

	const stopTicker = (): void => {
		if (ticker !== undefined) {
			clearInterval(ticker);
			ticker = undefined;
		}
	};

	const paint = (): void => {
		if (!streaming || firstTokenAt === undefined) return;
		const now = Date.now();
		const elapsedMs = now - firstTokenAt;
		// 生成开始后的头几百毫秒里分母太小，速度会高得离谱；等过了阈值再上屏
		if (elapsedMs < MIN_TPS_DECODE_MS) return;
		if (now - lastPaintAt < PAINT_INTERVAL_MS) return;
		lastPaintAt = now;
		writeStatus(formatLiveStatus(Math.max(1, userTurns), estimatedTokens, elapsedMs));
	};

	const startTicker = (): void => {
		if (ticker !== undefined) return;
		ticker = setInterval(paint, PAINT_INTERVAL_MS);
	};

	const resetStream = (): void => {
		streaming = false;
		stopTicker();
		messageStartedAt = undefined;
		firstTokenAt = undefined;
		estimatedTokens = 0;
	};

	/** 按当前分支的 session entries 重算累计并刷新状态（session_start / session_tree 时调用） */
	const refreshFromBranch = (ctx: ExtensionContext): void => {
		ui = ctx.ui;
		const branch = ctx.sessionManager.getBranch();
		totals = aggregateTotals(branch);
		userTurns = countUserTurns(branch);
		writeStatus(
			userTurns > 0 && totals.totalTokens > 0
				? formatAverageStatus(userTurns, totals.totalTokens, totals.totalDecodeMs, totals.estimated)
				: undefined,
		);
	};

	// 启动/恢复/切会话：按当前会话文件当前分支的 entries 恢复累计
	pi.on("session_start", (_event, ctx) => {
		resetStream();
		requestStartedAt = undefined;
		refreshFromBranch(ctx);
	});

	// /tree 切换分支：按新 leaf 的分支重算，被回退掉的旧分支不计入
	pi.on("session_tree", (_event, ctx) => {
		resetStream();
		requestStartedAt = undefined;
		refreshFromBranch(ctx);
	});

	// 请求发出（重试会再次触发，TTFT 只算最后一次尝试）
	pi.on("before_provider_request", () => {
		requestStartedAt = Date.now();
	});

	pi.on("message_start", (event, ctx) => {
		if (event.message.role === "user") {
			// 轮数按用户消息计：一条用户消息 +1，后续工具调用循环产生的 assistant 消息不再增
			ui = ctx.ui;
			userTurns += 1;
			return;
		}
		if (event.message.role !== "assistant") return;
		ui = ctx.ui;
		messageStartedAt = Date.now();
		firstTokenAt = undefined;
		estimatedTokens = 0;
		lastPaintAt = 0;
		streaming = true;
	});

	pi.on("message_update", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const deltaEvent = event.assistantMessageEvent;
		if (!deltaEvent) return;
		const isContentDelta =
			deltaEvent.type === "text_delta" ||
			deltaEvent.type === "thinking_delta" ||
			deltaEvent.type === "toolcall_delta";
		if (!isContentDelta || !streaming) return;
		ui ??= ctx.ui;
		if (firstTokenAt === undefined) {
			firstTokenAt = Date.now();
			startTicker();
		}
		estimatedTokens += estimateTokens(deltaEvent.delta);
		paint();
	});

	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant" || !streaming) return;
		ui ??= ctx.ui;
		const now = Date.now();
		const firstToken = firstTokenAt;
		const estimated = estimatedTokens;
		const startedAt = requestStartedAt ?? messageStartedAt ?? now;
		resetStream();

		const message = event.message;
		const outputTokens = Number(message.usage?.output ?? 0);
		const hasUsage = Number.isFinite(outputTokens) && outputTokens > 0;
		const stopReason = (message as { stopReason?: string }).stopReason;
		if (!hasUsage && (stopReason === "error" || stopReason === "aborted")) {
			// 失败且没有真实 usage：不把中途的估算值当结果留在 footer 里
			writeStatus(undefined);
			requestStartedAt = undefined;
			return;
		}

		const tokens = hasUsage ? outputTokens : estimated;
		const stats = computeStats({ outputTokens: tokens, startedAt, firstTokenAt: firstToken, endedAt: now });
		requestStartedAt = undefined;
		if (!stats) {
			writeStatus(undefined);
			return;
		}
		const estimatedThisTurn = !hasUsage;
		pi.appendEntry(ENTRY_TYPE, { tokens, decodeMs: stats.decodeMs, estimated: estimatedThisTurn });
		totals = addTotals(totals, tokens, stats.decodeMs, estimatedThisTurn);
		writeStatus(
			formatAverageStatus(Math.max(1, userTurns), totals.totalTokens, totals.totalDecodeMs, totals.estimated),
		);
	});

	// 没走到 message_end 就结束（异常/中止路径）：别把实时估算值冻结在 footer 里
	pi.on("agent_settled", () => {
		if (!streaming) return;
		resetStream();
		if (lastStatus?.includes("已输出")) writeStatus(undefined);
	});

	// 会话被换掉时只清状态，不碰 UI（ctx 可能已失效）
	pi.on("session_shutdown", () => {
		resetStream();
		requestStartedAt = undefined;
	});
}
