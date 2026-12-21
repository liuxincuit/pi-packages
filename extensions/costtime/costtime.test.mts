// costtime.test.mts — 纯逻辑单测。零依赖：`npm test` 覆盖。

import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDuration, formatTimestamp } from "./index.ts";

test("formatDuration：0 值单位省略，全 0 给 0s", () => {
	assert.equal(formatDuration(45_000), "45s");
	assert.equal(formatDuration(65_000), "1m 5s");
	assert.equal(formatDuration(3_723_000), "1h 2m 3s");
	assert.equal(formatDuration(3_600_000), "1h");
	assert.equal(formatDuration(0), "0s");
	assert.equal(formatDuration(999), "0s");
	assert.equal(formatDuration(-5), "0s");
});

test("formatTimestamp：ISO 时间戳转本地 YYYY-MM-DD HH:mm:ss", () => {
	const local = new Date(2026, 8, 13, 14, 32, 5, 123);
	assert.equal(formatTimestamp(local.toISOString()), "2026-09-13 14:32:05");
});

test("formatTimestamp：个位数月日时分秒补零", () => {
	const local = new Date(2026, 0, 2, 3, 4, 5);
	assert.equal(formatTimestamp(local.toISOString()), "2026-01-02 03:04:05");
});

test("formatTimestamp：无效值返回空串", () => {
	assert.equal(formatTimestamp(""), "");
	assert.equal(formatTimestamp("not-a-date"), "");
	assert.equal(formatTimestamp(undefined), "");
	assert.equal(formatTimestamp(12345), "");
});
