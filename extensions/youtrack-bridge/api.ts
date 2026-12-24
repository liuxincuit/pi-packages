// api.ts — YouTrack REST API 零依赖客户端。
//
// 只发起 HTTP 请求与解析响应，不做轮询、重试或游标逻辑（分别由 logic.ts / index.ts 编排）。
// 所有错误信息经过 token 脱敏，调用方可以放心把错误文案展示给用户或模型。

import http from "node:http";
import https from "node:https";
import { redactToken } from "./config.ts";

export const DEFAULT_TIMEOUT_MS = 20_000;

export interface IssueSummary {
	idReadable: string;
	summary: string;
	description: string;
}

export interface CommentItem {
	id: string;
	text: string;
	created: number;
	authorLogin?: string;
}

export interface YouTrackApi {
	getIssueSummary(key: string): Promise<IssueSummary>;
	listCommentsPage(key: string, top?: number, skip?: number): Promise<CommentItem[]>;
	createComment(key: string, text: string): Promise<{ id: string }>;
}

export interface ApiClientOptions {
	baseUrl: string;
	token: string;
	timeoutMs?: number;
}

export class HttpError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.name = "HttpError";
		this.status = status;
	}
}

function requestJson(
	opts: ApiClientOptions,
	method: string,
	pathAndQuery: string,
	body?: unknown,
): Promise<unknown> {
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const base = opts.baseUrl.replace(/\/+$/, "");
	const fullUrl = `${base}${pathAndQuery}`;
	const parsed = new URL(fullUrl);
	const lib = parsed.protocol === "https:" ? https : http;
	const payload = body === undefined ? null : JSON.stringify(body);

	return new Promise((resolve, reject) => {
		const headers: Record<string, string | number> = {
			Authorization: `Bearer ${opts.token}`,
			Accept: "application/json",
			"User-Agent": "pi-kit-youtrack-bridge/1.0",
		};
		if (payload !== null) {
			headers["Content-Type"] = "application/json";
			headers["Content-Length"] = Buffer.byteLength(payload);
		}

		const req = lib.request(
			{
				protocol: parsed.protocol,
				hostname: parsed.hostname,
				port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
				path: parsed.pathname + parsed.search,
				method,
				headers,
			},
			(res) => {
				// 必须显式 utf8：按 data 分块 Buffer 拼接会把多字节字符切断成 U+FFFD
				res.setEncoding("utf8");
				let data = "";
				res.on("data", (chunk: string) => {
					data += chunk;
				});
				res.on("end", () => {
					const status = res.statusCode ?? 0;
					if (status >= 200 && status < 300) {
						if (!data) {
							resolve(null);
							return;
						}
						try {
							resolve(JSON.parse(data));
						} catch {
							resolve(data);
						}
						return;
					}
					const msg = redactToken(`HTTP ${status} ${method} ${parsed.pathname} :: ${data.slice(0, 300)}`, opts.token);
					reject(new HttpError(status, msg));
				});
			},
		);

		req.setTimeout(timeoutMs, () => {
			req.destroy(new Error(`请求超时（${timeoutMs}ms）：${method} ${parsed.pathname}`));
		});
		req.on("error", (err) => {
			reject(new Error(redactToken(err.message, opts.token)));
		});
		if (payload !== null) req.write(payload);
		req.end();
	});
}

export function createYouTrackApi(opts: ApiClientOptions): YouTrackApi {
	return {
		async getIssueSummary(key: string): Promise<IssueSummary> {
			const q = new URLSearchParams({ fields: "idReadable,summary,description" });
			const data = (await requestJson(
				opts,
				"GET",
				`/api/issues/${encodeURIComponent(key)}?${q.toString()}`,
			)) as Record<string, unknown> | null;
			const obj = data && typeof data === "object" ? data : {};
			return {
				idReadable: typeof obj.idReadable === "string" ? obj.idReadable : key,
				summary: typeof obj.summary === "string" ? obj.summary : "",
				description: typeof obj.description === "string" ? obj.description : "",
			};
		},

		async listCommentsPage(key: string, top = 100, skip = 0): Promise<CommentItem[]> {
			const q = new URLSearchParams({
				fields: "id,text,created,author(login)",
				$top: String(top),
				$skip: String(skip),
			});
			const data = await requestJson(
				opts,
				"GET",
				`/api/issues/${encodeURIComponent(key)}/comments?${q.toString()}`,
			);
			if (!Array.isArray(data)) return [];
			const out: CommentItem[] = [];
			for (const item of data) {
				if (!item || typeof item !== "object") continue;
				const raw = item as Record<string, unknown>;
				const author = raw.author as { login?: unknown } | undefined;
				out.push({
					id: typeof raw.id === "string" ? raw.id : String(raw.id ?? ""),
					text: typeof raw.text === "string" ? raw.text : "",
					created: typeof raw.created === "number" ? raw.created : 0,
					authorLogin: author && typeof author.login === "string" ? author.login : undefined,
				});
			}
			return out;
		},

		async createComment(key: string, text: string): Promise<{ id: string }> {
			const q = new URLSearchParams({ fields: "id" });
			const data = (await requestJson(
				opts,
				"POST",
				`/api/issues/${encodeURIComponent(key)}/comments?${q.toString()}`,
				{ text },
			)) as { id?: unknown } | null;
			return { id: data && typeof data.id === "string" ? data.id : "" };
		},
	};
}
