/**
 * logic.ts 的单元测试。零依赖，直接跑：
 *
 *   node --test extensions/excalidraw/logic.test.mts
 *
 * 用 .mts 后缀是为了让 Node 按 ESM 解析，避免仓库 package.json 缺 "type": "module"
 * 时的重解析警告。
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { COLOR_NAMES, NODE_TYPES, PALETTE, validateNodeEnums } from "./logic.ts";

test("每种形状与每种颜色都合法", () => {
	for (const type of NODE_TYPES) {
		assert.equal(validateNodeEnums([{ type }]), null, `type=${type} 应合法`);
	}
	for (const color of COLOR_NAMES) {
		assert.equal(validateNodeEnums([{ color }]), null, `color=${color} 应合法`);
	}
});

test("省略 type 与 color 时合法", () => {
	assert.equal(validateNodeEnums([{}]), null);
});

test("空节点列表合法", () => {
	assert.equal(validateNodeEnums([]), null);
});

test("非法 type 报出索引、实际值与可选值", () => {
	const message = validateNodeEnums([{}, { type: "circle" }]);
	assert.ok(message);
	assert.match(message, /nodes\[1\]\.type = "circle"/);
	assert.match(message, /rect \/ ellipse \/ diamond \/ text/);
});

test("type 误填颜色时提示应写到 color", () => {
	const message = validateNodeEnums([{ type: "red" }]);
	assert.ok(message);
	assert.match(message, /"red" 是颜色，应写到 color 字段/);
});

test("非法 color 报出索引与实际值", () => {
	const message = validateNodeEnums([{ color: "pink" }, { color: "pink" }]);
	assert.ok(message);
	assert.match(message, /nodes\[0\]\.color = "pink"/);
	assert.match(message, /blue \/ green \/ yellow \/ red \/ violet \/ gray/);
});

test("同一节点 type 与 color 都非法时只报 type", () => {
	const message = validateNodeEnums([{ type: "circle", color: "pink" }]);
	assert.ok(message);
	assert.match(message, /\.type = "circle"/);
	assert.doesNotMatch(message, /\.color/);
});

test("COLOR_NAMES 与 PALETTE 的键保持同源", () => {
	assert.deepEqual(COLOR_NAMES, Object.keys(PALETTE));
});
