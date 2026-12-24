// youtrack-bridge — 按命令订阅指定 YouTrack Issue，新回复作为用户消息注入模型，并用工具回信。
//
// 所有可变状态都放在扩展工厂函数内部（不在模块顶层），避免 pi 父会话与子代理会话共享状态。

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import {
	createYouTrackApi,
	DEFAULT_TIMEOUT_MS,
	HttpError,
	type YouTrackApi,
} from "./api.ts";
import {
	loadConfig,
	redactToken,
	validateConfigForRequest,
	type BridgeConfig,
	type LoadedConfig,
} from "./config.ts";
import {
	MAX_SENT_COMMENT_IDS,
	MAX_SEEN_MSG_IDS,
	STATE_ENTRY_TYPE,
	classifyComments,
	decideDelivery,
	fetchAllPages,
	fetchNewBatch,
	formatComment,
	formatWatchesReport,
	initCursorFromComments,
	normalizeKind,
	pushBounded,
	renderUserMessage,
	restoreState,
	stripEnvelope,
	type PersistedState,
} from "./logic.ts";

export interface BridgeDeps {
	loadConfig?: () => LoadedConfig;
	createApi?: (cfg: BridgeConfig) => YouTrackApi;
	setIntervalFn?: (fn: () => void, ms: number) => unknown;
	clearIntervalFn?: (handle: unknown) => void;
	randomUuid?: () => string;
	now?: () => number;
}

export interface BridgeController {
	tickNow: () => Promise<void>;
	getState: () => PersistedState;
	watchIssue: (rawIssue: string, ctx?: ExtensionContext) => Promise<{ ok: boolean; message: string }>;
	unwatchIssue: (rawIssue: string) => { ok: boolean; message: string };
}

const ISSUE_KEY_RE = /^[A-Z0-9]+-\d+$/;
const MAX_BACKOFF_MS = 5 * 60 * 1_000;

function normalizeIssueKey(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const key = raw.trim().toUpperCase();
	return ISSUE_KEY_RE.test(key) ? key : null;
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function lastAssistantStopReason(messages: Array<{ role?: string; stopReason?: string }>): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "assistant") return messages[i].stopReason;
	}
	return undefined;
}

export function registerBridge(pi: ExtensionAPI, deps: BridgeDeps = {}): BridgeController {
	const uuid = deps.randomUuid ?? (() => randomUUID());
	const now = deps.now ?? (() => Date.now());
	const readConfig = deps.loadConfig ?? (() => loadConfig());
	const setIntervalFn = deps.setIntervalFn ?? ((fn: () => void, ms: number) => {
		const handle = setInterval(fn, ms);
		handle.unref?.();
		return handle;
	});
	const clearIntervalFn = deps.clearIntervalFn ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));

	let state: PersistedState | null = null;
	let lastSavedJson = "";
	let loadedCfg: LoadedConfig | null = null;
	let cachedApi: YouTrackApi | null = null;
	let cachedApiKey = "";
	let timer: unknown = null;
	let sessionCtx: ExtensionContext | null = null;
	let disposed = false;
	let inFlight = false;
	let authFailed = false;
	let nextRetryAt = 0;
	const pendingReplyIssues = new Set<string>();

	function makePeerId(): string {
		return uuid().replace(/-/g, "").slice(0, 12);
	}

	function requireState(): PersistedState {
		if (!state) {
			state = restoreState([], makePeerId).state;
			lastSavedJson = JSON.stringify(state);
		}
		return state;
	}

	function persistState(): void {
		const s = requireState();
		const json = JSON.stringify(s);
		if (json === lastSavedJson) return;
		// 深拷贝快照，避免后续原地修改 state 污染已写入 session 的 entry 引用
		pi.appendEntry(STATE_ENTRY_TYPE, JSON.parse(json));
		lastSavedJson = json;
	}

	function currentCfg(): LoadedConfig {
		if (!loadedCfg) loadedCfg = readConfig();
		return loadedCfg;
	}

	function apiFor(cfg: BridgeConfig): YouTrackApi {
		const key = `${cfg.baseUrl}\n${cfg.token}`;
		if (cachedApi && key === cachedApiKey) return cachedApi;
		cachedApi = deps.createApi
			? deps.createApi(cfg)
			: createYouTrackApi({ baseUrl: cfg.baseUrl, token: cfg.token, timeoutMs: DEFAULT_TIMEOUT_MS });
		cachedApiKey = key;
		return cachedApi;
	}

	function stopTimer(): void {
		if (timer !== null) {
			clearIntervalFn(timer);
			timer = null;
		}
	}

	function ensureTimer(): void {
		if (timer !== null) return;
		const s = requireState();
		if (Object.keys(s.watches).length === 0) return;
		const cfg = currentCfg().config;
		timer = setIntervalFn(() => {
			void runTick().catch(() => {
				// runTick 内部已处理并分类错误，这里兜底防未捕获 rejection
			});
		}, cfg.pollIntervalMs);
	}

	async function watchIssue(rawIssue: string, ctx?: ExtensionContext): Promise<{ ok: boolean; message: string }> {
		const key = normalizeIssueKey(rawIssue);
		if (!key) {
			return { ok: false, message: `Issue 编号格式不正确：「${String(rawIssue)}」（应形如 DEMO-123），未订阅。` };
		}
		const s = requireState();
		if (s.watches[key]) {
			return { ok: true, message: `${key} 已在监听中（游标时间戳 ${s.watches[key].cursor.created}），无需重复订阅。` };
		}

		const loaded = currentCfg();
		const cfgErr = validateConfigForRequest(loaded.config, loaded.path);
		if (cfgErr) return { ok: false, message: cfgErr };

		const api = apiFor(loaded.config);
		try {
			await api.getIssueSummary(key); // 验证 Issue 存在且有权限访问
			const all = await fetchAllPages((top, skip) => api.listCommentsPage(key, top, skip));
			s.watches[key] = { cursor: initCursorFromComments(all), backgroundInjected: false };
			persistState();
			ensureTimer();
			ctx?.ui.setStatus?.("youtrack-bridge", `监听 ${Object.keys(s.watches).length} 个 Issue`);
			return {
				ok: true,
				message: `已开始监听 ${key}：从当前最新评论起算（不回放历史评论），有回复将作为用户消息发给你。`,
			};
		} catch (err) {
			if (err instanceof HttpError && err.status === 404) {
				return { ok: false, message: `Issue ${key} 不存在或无权访问（HTTP 404），未订阅。` };
			}
			const msg = redactToken(errorMessage(err), loaded.config.token);
			return { ok: false, message: `读取 ${key} 失败：${msg}，未订阅。` };
		}
	}

	function unwatchIssue(rawIssue: string): { ok: boolean; message: string } {
		const key = normalizeIssueKey(rawIssue);
		if (!key) {
			return { ok: false, message: `Issue 编号格式不正确：「${String(rawIssue)}」（应形如 DEMO-123）。` };
		}
		const s = requireState();
		if (!s.watches[key]) {
			return { ok: false, message: `当前未在监听 ${key}，无需取消。` };
		}
		delete s.watches[key];
		pendingReplyIssues.delete(key);
		persistState();
		if (Object.keys(s.watches).length === 0) {
			stopTimer();
			sessionCtx?.ui.setStatus?.("youtrack-bridge", undefined);
		} else {
			sessionCtx?.ui.setStatus?.("youtrack-bridge", `监听 ${Object.keys(s.watches).length} 个 Issue`);
		}
		return { ok: true, message: `已停止监听 ${key}。` };
	}

	async function pollOneIssue(
		key: string,
		loaded: LoadedConfig,
		api: YouTrackApi,
		ctx: ExtensionContext,
	): Promise<void> {
		const s = requireState();
		const watch = s.watches[key];
		if (!watch) return;

		const cfg = loaded.config;
		const { items } = await fetchNewBatch((top, skip) => api.listCommentsPage(key, top, skip), watch.cursor);
		if (disposed || !sessionCtx) return;

		const { items: classified, nextCursor, msgIdsToRecord } = classifyComments(items, watch.cursor, {
			peerId: s.peerId,
			sentCommentIds: s.sentCommentIds,
			seenMsgIds: s.seenMsgIds,
			acceptUnenveloped: cfg.acceptUnenveloped,
		});

		// 1. notice：仅界面通知，不触发模型；标记其 msgId 已处理
		for (const item of classified) {
			if (item.disposition === "notice" && !disposed && sessionCtx) {
				ctx.ui.notify(`[YouTrack ${key} 知会] ${stripEnvelope(item.comment.text)}`, "info");
			}
		}

		const injectItems = classified.filter((i) => i.disposition === "inject");
		if (injectItems.length === 0) {
			// 本批没有要交给模型的消息（全是丢弃/忽略/知会），直接推进游标防卡住
			watch.cursor = nextCursor;
			if (msgIdsToRecord.length > 0) {
				s.seenMsgIds = pushBounded(s.seenMsgIds, msgIdsToRecord, MAX_SEEN_MSG_IDS);
			}
			persistState();
			return;
		}

		let background: { summary?: string; description?: string } = {};
		if (!watch.backgroundInjected) {
			try {
				const summary = await api.getIssueSummary(key);
				background = { summary: summary.summary, description: summary.description };
			} catch {
				background = {};
			}
			if (disposed || !sessionCtx) return;
		}

		const text = renderUserMessage({
			issueKey: key,
			items: injectItems.map((i) => ({ comment: i.comment, envelope: i.envelope })),
			includeBackground: !watch.backgroundInjected,
			summary: background.summary,
			description: background.description,
		});
		const options = decideDelivery(ctx.isIdle(), injectItems);

		// pi.sendUserMessage 内部 fire-and-forget；包 Promise.resolve 兼容 Promise 实现，同步抛错时不推进游标
		await Promise.resolve(pi.sendUserMessage(text, options));
		if (disposed || !sessionCtx) return;

		// 注入被接受后才推进游标、登记去重并落盘
		watch.cursor = nextCursor;
		watch.backgroundInjected = true;
		s.seenMsgIds = pushBounded(s.seenMsgIds, msgIdsToRecord, MAX_SEEN_MSG_IDS);
		s.lastSourceIssue = key;
		if (injectItems.some((i) => i.envelope?.kind === "task") && cfg.pendingReplyReminder) {
			pendingReplyIssues.add(key);
		}
		persistState();
	}

	async function runTick(): Promise<void> {
		if (disposed || inFlight || authFailed) return;
		const s = requireState();
		const keys = Object.keys(s.watches).sort();
		if (keys.length === 0) {
			stopTimer();
			return;
		}
		const loaded = currentCfg();
		if (validateConfigForRequest(loaded.config, loaded.path)) return;
		if (now() < nextRetryAt) return;
		if (!sessionCtx) return;

		inFlight = true;
		try {
			const api = apiFor(loaded.config);
			for (const key of keys) {
				if (disposed || authFailed || !sessionCtx) break;
				if (!s.watches[key]) continue; // 上一轮处理期间被取消订阅
				try {
					await pollOneIssue(key, loaded, api, sessionCtx);
					nextRetryAt = 0;
				} catch (err) {
					if (err instanceof HttpError && (err.status === 401 || err.status === 403)) {
						authFailed = true;
						stopTimer();
						if (!disposed) {
							sessionCtx?.ui.notify(
								`YouTrack 认证失败（HTTP ${err.status}），已停止自动轮询。请检查 ${loaded.path} 或 YOUTRACK_TOKEN 后 /reload。`,
								"error",
							);
						}
						break;
					}
					// 网络错误或 5xx：游标未推进，按退避等待（4 倍轮询间隔、上限 5 分钟）
					const backoff = Math.min(loaded.config.pollIntervalMs * 4, MAX_BACKOFF_MS);
					nextRetryAt = now() + backoff;
					break;
				}
			}
		} finally {
			inFlight = false;
		}
	}

	// —— 注册命令 ——

	pi.registerCommand("yt-watch", {
		description: "监听指定的 YouTrack Issue：/yt-watch <ISSUE-KEY> [ISSUE-KEY...]",
		handler: async (args, ctx) => {
			sessionCtx = ctx;
			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts.length === 0) {
				ctx.ui.notify("用法：/yt-watch <ISSUE-KEY> [ISSUE-KEY...]（例如 /yt-watch DEMO-123）", "warning");
				return;
			}
			for (const part of parts) {
				const res = await watchIssue(part, ctx);
				if (disposed) return;
				ctx.ui.notify(res.message, res.ok ? "info" : "warning");
			}
		},
	});

	pi.registerCommand("yt-unwatch", {
		description: "取消监听指定 YouTrack Issue：/yt-unwatch <ISSUE-KEY>",
		handler: async (args, ctx) => {
			sessionCtx = ctx;
			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts.length === 0) {
				ctx.ui.notify("用法：/yt-unwatch <ISSUE-KEY>（例如 /yt-unwatch DEMO-123）", "warning");
				return;
			}
			for (const part of parts) {
				const res = unwatchIssue(part);
				ctx.ui.notify(res.message, res.ok ? "info" : "warning");
			}
		},
	});

	pi.registerCommand("yt-watches", {
		description: "查看当前会话正在监听的 YouTrack Issue 与游标状态",
		handler: async (_args, ctx) => {
			sessionCtx = ctx;
			ctx.ui.notify(formatWatchesReport(requireState()), "info");
		},
	});

	// —— 注册模型工具 ——

	pi.registerTool({
		name: "bridge_reply",
		label: "YouTrack 回信",
		exposure: "deferred",
		description:
			"向 YouTrack Issue 评论区写入回复（自动附加来源标识信封，防止被对端当成自己发出的消息丢弃）。需要向 YouTrack 写入回复或评论时只能用此工具，不要用其他脚本或接口。处理来自 YouTrack 的 task 消息后完成后应调用此工具回写结果。",
		promptGuidelines: [
			"当收到的用户消息来自 YouTrack（标记 [YouTrack 消息]）且属于需要处理/答复的 task 时，处理完成后调用 bridge_reply 将结果写回对应 Issue，不要只在终端输出结论。",
			"需要向 YouTrack 写入任何回复或评论时都只调用 bridge_reply，不要通过 skill 脚本（如 add_comment.js）、curl 或直接调接口等其他方式（绕过信封会被当作网页新评论回流）。",
			"对端回复的 reply 消息查收后继续推进原任务即可，非必要不要再用 bridge_reply 互相客套。",
		],
		parameters: Type.Object({
			issue: Type.Optional(Type.String({ description: "目标 Issue 编号（如 DEMO-123）；缺省为最近收到消息的来源 Issue" })),
			text: Type.String({ description: "回复正文（支持 Markdown）" }),
			kind: Type.Optional(
				Type.Union([Type.Literal("task"), Type.Literal("reply"), Type.Literal("notice")], {
					description: "消息类型：reply（默认，普通答复）/ task（主动给对方派新任务）/ notice（纯知会）",
				}),
			),
			urgent: Type.Optional(Type.Boolean({ description: "是否加急（对端忙碌时在工具批间隙 steer 注入），默认 false" })),
		}),
		async execute(_toolCallId, params): Promise<{
			content: Array<{ type: "text"; text: string }>;
			isError?: boolean;
			details: { ok: boolean; issueKey?: string; commentId?: string; msgId?: string };
		}> {
			const s = requireState();
			const rawTarget = (params.issue && params.issue.trim()) || s.lastSourceIssue || "";
			const key = normalizeIssueKey(rawTarget);
			if (!key) {
				return {
					content: [{ type: "text" as const, text: "未指定目标 Issue 或格式不正确，且当前没有可用的消息来源 Issue。请显式传入 issue 参数（如 DEMO-123）。" }],
					isError: true,
					details: { ok: false },
				};
			}

			const loaded = currentCfg();
			const cfgErr = validateConfigForRequest(loaded.config, loaded.path);
			if (cfgErr) {
				return { content: [{ type: "text" as const, text: cfgErr }], isError: true, details: { ok: false } };
			}

			const kind = params.kind ? normalizeKind(params.kind) : "reply";
			const msgId = uuid();
			const body = formatComment({ msgId, from: s.peerId, kind, urgent: params.urgent === true }, params.text);

			try {
				const res = await apiFor(loaded.config).createComment(key, body);
				if (res.id) {
					s.sentCommentIds = pushBounded(s.sentCommentIds, [res.id], MAX_SENT_COMMENT_IDS);
				}
				s.seenMsgIds = pushBounded(s.seenMsgIds, [msgId], MAX_SEEN_MSG_IDS);
				pendingReplyIssues.delete(key);
				persistState();
				return {
					content: [{ type: "text" as const, text: `已回复 ${key}（评论 ID: ${res.id || "已创建"}）` }],
					details: { ok: true, issueKey: key, commentId: res.id, msgId },
				};
			} catch (err) {
				const msg = redactToken(errorMessage(err), loaded.config.token);
				return {
					content: [{ type: "text" as const, text: `回复 ${key} 失败：${msg}。可稍后重试调用 bridge_reply。` }],
					isError: true,
					details: { ok: false },
				};
			}
		},
	});

	pi.registerTool({
		name: "bridge_subscribe",
		label: "订阅 YouTrack Issue",
		exposure: "deferred",
		description: "订阅或取消订阅当前 pi 会话对某个 YouTrack Issue 的监听（订阅后该 Issue 的新评论会作为用户消息发来）。",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("watch"), Type.Literal("unwatch")], {
				description: "watch 订阅，unwatch 取消订阅",
			}),
			issue: Type.String({ description: "Issue 编号（如 DEMO-123）" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const res = params.action === "watch" ? await watchIssue(params.issue, ctx) : unwatchIssue(params.issue);
			return {
				content: [{ type: "text" as const, text: res.message }],
				isError: !res.ok,
				details: { ok: res.ok },
			};
		},
	});

	// —— 事件与生命周期 ——

	pi.on("session_start", async (_event, ctx) => {
		disposed = false;
		inFlight = false;
		authFailed = false;
		nextRetryAt = 0;
		pendingReplyIssues.clear();
		sessionCtx = ctx;

		loadedCfg = readConfig();
		for (const warning of loadedCfg.warnings) {
			ctx.ui.notify(`[youtrack-bridge] ${warning}`, "warning");
		}

		const restored = restoreState(ctx.sessionManager.getEntries(), makePeerId);
		state = restored.state;
		lastSavedJson = restored.source === "restored" ? JSON.stringify(state) : "";
		if (restored.source === "new") {
			persistState(); // 首次会话立即落盘 peerId，确保后续重开不变
		}
		if (Object.keys(state.watches).length > 0) {
			ensureTimer();
		}
	});

	pi.on("session_shutdown", async () => {
		disposed = true;
		sessionCtx = null;
		stopTimer();
		pendingReplyIssues.clear();
	});

	pi.on("tool_execution_end", async (event) => {
		if (event.toolName !== "bridge_reply" || event.isError) return;
		const details = (event.result as { details?: { issueKey?: unknown } } | undefined)?.details;
		const key = typeof details?.issueKey === "string" ? normalizeIssueKey(details.issueKey) : null;
		if (key) pendingReplyIssues.delete(key);
	});

	pi.on("agent_end", async (event, ctx) => {
		if (disposed) return;
		const cfg = currentCfg().config;
		if (!cfg.pendingReplyReminder) return;
		if (lastAssistantStopReason(event.messages) === "aborted") return;
		if (pendingReplyIssues.size === 0) return;

		const keys = [...pendingReplyIssues].sort();
		pendingReplyIssues.clear(); // 先清空并保证本提醒不再生成 pending，最多提醒一次
		await Promise.resolve(
			pi.sendUserMessage(
				`[YouTrack 桥接提醒] 上一轮处理了来自 ${keys.join("、")} 的 task 消息，但尚未调用 bridge_reply 写回结果。若需要反馈给对端请调用 bridge_reply 工具（不要用其他脚本或接口方式）；若该消息无需回复可忽略本条提醒。`,
				{ deliverAs: "followUp" },
			),
		);
		void ctx;
	});

	return {
		tickNow: runTick,
		getState: () => requireState(),
		watchIssue: (rawIssue, ctx) => watchIssue(rawIssue, ctx),
		unwatchIssue,
	};
}

export default function (pi: ExtensionAPI) {
	registerBridge(pi);
}
