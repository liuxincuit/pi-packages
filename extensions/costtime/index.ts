// costtime.ts — 每轮耗时显示插件
//
// 运行中：输入框里的 working 行显示 `Working 1m 12s`，每秒刷新
// 结束：往会话追加一条 custom entry，在对话流里渲染成
//       `Worked 1h 15m 3s · 2026-09-13 14:32:05`（完成时刻来自 entry.timestamp）
//
// 计时口径是整个用户轮次：agent_start → agent_before_settle（含工具执行、重试、
// 自动继续）。中途 agent_end 不停表——它之后可能还有重试或继续，只有 settle
// 边界才是真的结束。
//
// 用 working 行而不是输入框上方的 widget：working 行本来就占位（流式期间显示），
// 不额外占行；它在 dock 里排在所有 widget 之前（pendingMessages → status →
// widgetsAbove → editor），天然位于 rpiv-todos、agents 之上，也就不必靠扩展加载
// 顺序去抢位置。`setWorkingMessage` 内部走 Loader.setMessage → 自带
// requestRender，所以每秒重写就能跳动（pi 自己的重试倒计时也是这个模式）。

import type { ExtensionAPI, ExtensionContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

const ENTRY_TYPE = "pi-costtime";
const TICK_MS = 1000;

// 结束后的条目颜色：耗时是辅助信息，用灰色。写语义色名而不是 hex，深浅主题各自解析。
const COLOR: ThemeColor = "muted";

/** 毫秒 → `NhNmNs`；值为 0 的单位省略（`1h`、`1m 5s`、`59s`），全 0 时给 `0s`。 */
export function formatDuration(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const parts: string[] = [];
	const h = Math.floor(total / 3600);
	const m = Math.floor(total / 60) % 60;
	const s = total % 60;
	if (h > 0) parts.push(`${h}h`);
	if (m > 0) parts.push(`${m}m`);
	if (s > 0 || parts.length === 0) parts.push(`${s}s`);
	return parts.join(" ");
}

/** 时间戳 → 本地时间 `YYYY-MM-DD HH:mm:ss`；无效值返回空串。 */
export function formatTimestamp(timestamp: unknown): string {
	if (typeof timestamp !== "string") return "";
	const date = new Date(timestamp);
	if (Number.isNaN(date.getTime())) return "";
	const pad = (n: number): string => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export default function costtime(pi: ExtensionAPI): void {
	let startedAt: number | undefined;
	let ticker: ReturnType<typeof setInterval> | undefined;
	let ui: ExtensionContext["ui"] | undefined;

	const paint = (): void => {
		if (startedAt === undefined) return;
		ui?.setWorkingMessage(`Working ${formatDuration(Date.now() - startedAt)}`);
	};

	const stopTicker = (): void => {
		if (ticker !== undefined) {
			clearInterval(ticker);
			ticker = undefined;
		}
	};

	/** 停表；本轮在计时时返回耗时（毫秒）。 */
	const stop = (): number | undefined => {
		const ms = startedAt === undefined ? undefined : Date.now() - startedAt;
		startedAt = undefined;
		stopTicker();
		ui?.setWorkingMessage();
		return ms;
	};

	pi.on("agent_start", (_event, ctx) => {
		ui = ctx.ui;
		if (startedAt !== undefined) return; // 重试、自动继续不重置起点
		startedAt = Date.now();
		paint();
		ticker ??= setInterval(paint, TICK_MS);
	});

	pi.on("agent_before_settle", (event) => {
		const ms = stop();
		if (ms === undefined) return;
		return {
			entries: [...event.entries, { type: "custom", customType: ENTRY_TYPE, data: { ms } }],
		};
	});

	// 兜底：settle 边界没走到时也要停表，别让 working 行挂着上一轮的耗时。
	pi.on("agent_settled", () => {
		stop();
	});

	// 会话在运行中被换掉时清掉定时器；这里不碰 UI，避免用到已经失效的 ctx。
	pi.on("session_shutdown", () => {
		startedAt = undefined;
		stopTicker();
	});

	pi.registerEntryRenderer(ENTRY_TYPE, (entry, _options, theme) => {
		const data = entry.data as { ms?: unknown } | undefined;
		if (typeof data?.ms !== "number") return undefined;
		const finishedAt = formatTimestamp(entry.timestamp);
		const label = `Worked ${formatDuration(data.ms)}`;
		return new Text(theme.fg(COLOR, finishedAt ? `${label} · ${finishedAt}` : label), 1, 0);
	});
}
