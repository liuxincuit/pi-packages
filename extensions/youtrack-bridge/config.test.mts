// config.test.mts — 配置解析与校验单测（零外部依赖，用临时目录测文件读取）。

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	DEFAULT_POLL_INTERVAL_MS,
	getConfigPath,
	loadConfig,
	redactToken,
	resolveConfig,
	validateConfigForRequest,
} from "./config.ts";

test("环境变量非空时覆盖配置文件 token 与 baseUrl", () => {
	const raw = JSON.stringify({ baseUrl: "http://cfg.local:8099/", token: "cfg-token", pollIntervalMs: 20000 });
	const { config } = resolveConfig(raw, {
		YOUTRACK_TOKEN: "env-token",
		YOUTRACK_URL: "https://env.example.com/base/",
	});
	assert.equal(config.token, "env-token");
	assert.equal(config.baseUrl, "https://env.example.com/base");
	assert.equal(config.pollIntervalMs, 20000);
});

test("环境变量为空白时不覆盖配置文件，可选参数使用默认值", () => {
	const raw = JSON.stringify({ baseUrl: "http://cfg.local:8099/", token: "cfg-token" });
	const { config } = resolveConfig(raw, { YOUTRACK_TOKEN: "   ", YOUTRACK_URL: "" });
	assert.equal(config.token, "cfg-token");
	assert.equal(config.baseUrl, "http://cfg.local:8099");
	assert.equal(config.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS);
	assert.equal(config.acceptUnenveloped, true);
	assert.equal(config.pendingReplyReminder, true);
});

test("baseUrl 缺失时 validateConfigForRequest 拦截并提示，不发请求", () => {
	const { config } = resolveConfig(JSON.stringify({ token: "tok" }), {});
	const err = validateConfigForRequest(config, "/tmp/cfg.json");
	assert.ok(err);
	assert.match(err!, /baseUrl/);
	assert.ok(!err!.includes("token（"), "仅缺 baseUrl 时不应把 token 也列为缺失");
});

test("token 缺失时 validateConfigForRequest 拦截", () => {
	const { config } = resolveConfig(JSON.stringify({ baseUrl: "http://cfg.local" }), {});
	const err = validateConfigForRequest(config);
	assert.ok(err);
	assert.match(err!, /YOUTRACK_TOKEN/);
});

test("非法 JSON 与非对象 JSON 降级到默认可选参数且不抛错", () => {
	for (const bad of ["{not json", "[1,2,3]", "null"]) {
		const { config, warnings } = resolveConfig(bad, {});
		assert.ok(warnings.length >= 1);
		assert.equal(config.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS);
		assert.equal(config.acceptUnenveloped, true);
	}
});

test("pollIntervalMs 小于 5000 夹紧到 5000，非法值回退默认 15000", () => {
	const clamped = resolveConfig(JSON.stringify({ pollIntervalMs: 3000 }), {});
	assert.equal(clamped.config.pollIntervalMs, 5000);
	assert.ok(clamped.warnings.length >= 1);

	for (const bad of [-1, 0, "abc", Number.NaN]) {
		const r = resolveConfig(JSON.stringify({ pollIntervalMs: bad }), {});
		assert.equal(r.config.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS);
	}
});

test("redactToken 替换全部明文且不破坏其他文本", () => {
	const token = "perm:secret.token-123";
	const out = redactToken(`401 失败 token=${token}，再次=${token}，done`, token);
	assert.equal(out, "401 失败 token=***，再次=***，done");
	assert.equal(redactToken("普通错误", ""), "普通错误");
});

test("loadConfig 从指定 agentDir 下的固定路径读取配置文件", () => {
	const dir = mkdtempSync(join(tmpdir(), "ytb-cfg-"));
	try {
		const p = getConfigPath(dir);
		assert.equal(p, join(dir, "extensions", "youtrack-bridge", "config.json"));
		mkdirSync(join(dir, "extensions", "youtrack-bridge"), { recursive: true });
		writeFileSync(p, JSON.stringify({ baseUrl: "https://yt.example.com", token: "t-from-file", acceptUnenveloped: false }), "utf8");
		const loaded = loadConfig(dir, {});
		assert.equal(loaded.path, p);
		assert.equal(loaded.config.token, "t-from-file");
		assert.equal(loaded.config.acceptUnenveloped, false);
		assert.equal(validateConfigForRequest(loaded.config, loaded.path), null);

		const missing = loadConfig(join(dir, "nonexistent"), {});
		assert.match(validateConfigForRequest(missing.config)!, /缺少必需配置/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
