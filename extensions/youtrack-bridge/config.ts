// config.ts — youtrack-bridge 配置读取与校验。
//
// 配置文件位于 <agentDir>/extensions/youtrack-bridge/config.json（默认 agentDir 由宿主 getAgentDir() 提供）。
// token 与 baseUrl 均无内置默认值，缺失时由 validateConfigForRequest 拦截，保证不发往未知地址。

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const DEFAULT_POLL_INTERVAL_MS = 15_000;
export const MIN_POLL_INTERVAL_MS = 5_000;

export interface BridgeConfig {
	/** 无默认值；为空表示未配置。 */
	baseUrl: string;
	/** 无默认值；为空表示未配置。 */
	token: string;
	/** 轮询间隔（毫秒），最小 5000。 */
	pollIntervalMs: number;
	/** 是否接收无信封的网页手写评论，默认 true。 */
	acceptUnenveloped: boolean;
	/** 是否启用 task 未回信的一次性兜底提醒，默认 true。 */
	pendingReplyReminder: boolean;
}

export interface LoadedConfig {
	config: BridgeConfig;
	warnings: string[];
	path: string;
}

export function getConfigPath(agentDir?: string): string {
	return join(agentDir ?? getAgentDir(), "extensions", "youtrack-bridge", "config.json");
}

function nonEmptyString(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

/**
 * 从配置文本与环境变量解析配置（纯函数，不碰文件系统）。
 * 环境变量 YOUTRACK_TOKEN / YOUTRACK_URL 非空时覆盖配置文件 token / baseUrl。
 */
export function resolveConfig(
	rawText: string | null,
	env: Record<string, string | undefined> = process.env,
): { config: BridgeConfig; warnings: string[] } {
	const warnings: string[] = [];
	let raw: Record<string, unknown> = {};

	if (rawText !== null) {
		try {
			const parsed: unknown = JSON.parse(rawText);
			if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
				raw = parsed as Record<string, unknown>;
			} else {
				warnings.push("配置文件内容不是 JSON 对象，已回退到默认可选参数");
			}
		} catch {
			warnings.push("配置文件不是合法 JSON，已回退到默认可选参数");
		}
	}

	const token = nonEmptyString(env.YOUTRACK_TOKEN) || nonEmptyString(raw.token);
	const baseUrlRaw = nonEmptyString(env.YOUTRACK_URL) || nonEmptyString(raw.baseUrl);
	const baseUrl = baseUrlRaw.replace(/\/+$/, "");

	let pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
	if (raw.pollIntervalMs !== undefined) {
		if (typeof raw.pollIntervalMs === "number" && Number.isFinite(raw.pollIntervalMs) && raw.pollIntervalMs > 0) {
			pollIntervalMs = Math.max(MIN_POLL_INTERVAL_MS, Math.floor(raw.pollIntervalMs));
			if (raw.pollIntervalMs < MIN_POLL_INTERVAL_MS) {
				warnings.push(`pollIntervalMs 小于最小值，已夹紧到 ${MIN_POLL_INTERVAL_MS}ms`);
			}
		} else {
			warnings.push(`pollIntervalMs 非法，已回退默认 ${DEFAULT_POLL_INTERVAL_MS}ms`);
		}
	}

	const acceptUnenveloped =
		typeof raw.acceptUnenveloped === "boolean" ? raw.acceptUnenveloped : true;
	const pendingReplyReminder =
		typeof raw.pendingReplyReminder === "boolean" ? raw.pendingReplyReminder : true;

	return {
		config: { baseUrl, token, pollIntervalMs, acceptUnenveloped, pendingReplyReminder },
		warnings,
	};
}

export function loadConfig(
	agentDir?: string,
	env: Record<string, string | undefined> = process.env,
): LoadedConfig {
	const path = getConfigPath(agentDir);
	let rawText: string | null = null;
	if (existsSync(path)) {
		try {
			rawText = readFileSync(path, "utf8");
		} catch {
			rawText = null;
		}
	}
	const { config, warnings } = resolveConfig(rawText, env);
	return { config, warnings, path };
}

/**
 * 返回非空字符串表示缺少必需配置、禁止发起请求；返回 null 表示配置齐全可请求。
 */
export function validateConfigForRequest(
	config: BridgeConfig,
	configPath = "配置文件",
): string | null {
	const missing: string[] = [];
	if (!config.baseUrl) missing.push("baseUrl（或环境变量 YOUTRACK_URL）");
	if (!config.token) missing.push("token（或环境变量 YOUTRACK_TOKEN）");
	if (missing.length === 0) return null;
	return `缺少必需配置：${missing.join("、")}。请在 ${configPath} 中补齐后再试（本次未发起任何 YouTrack 请求）。`;
}

/** 把错误文案中可能出现的 token 明文替换为 ***，防止写进日志或通知。 */
export function redactToken(text: string, token: string): string {
	if (!token) return text;
	return text.split(token).join("***");
}
