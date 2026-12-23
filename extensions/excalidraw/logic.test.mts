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

import {
	COLOR_NAMES,
	NODE_TYPES,
	PALETTE,
	bindingFocus,
	computeFitView,
	computeLaneOffsets,
	labelCenterOffset,
	layoutGrid,
	lineBoxIntersection,
	measureText,
	placeEdgeLabels,
	summarizeElements,
	textBoxSize,
	validateNodeEnums,
} from "./logic.ts";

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

test("measureText 按最宽一行计算，① 等带圈数字按全角计宽", () => {
	const wide = measureText("① 发送", 16);
	assert.equal(wide, measureText("一 发送", 16), "① 应与汉字同按全角计宽");
	assert.ok(wide > measureText("1 发送", 16), "① 不应按半角数字计宽");
	assert.equal(measureText("abcd\nab", 16), measureText("abcd", 16), "多行宽度取最宽一行而非累加");
	assert.equal(measureText("中文", 16), 32);
});

test("textBoxSize 多行高度按行数乘行高计算", () => {
	assert.deepEqual(textBoxSize("一行", 16, 1.25), { width: textBoxSize("一行", 16, 1.25).width, height: 20 });
	const three = textBoxSize("第一行\n第二行\n第三行", 16, 1.25);
	assert.equal(three.height, 60);
	const two = textBoxSize("第一行\n第二行", 16, 1.25);
	assert.equal(two.height, 40);
});

test("computeFitView 小图不放大、水平居中且避开顶部工具栏", () => {
	const els = [{ type: "rectangle", x: 0, y: 0, width: 200, height: 100 }];
	const view = computeFitView(els, 1400, 900);
	assert.equal(view.zoom, 1, "小图不应放大超过 100%");
	// 屏幕位置公式：screenX = (sceneX + scrollX) * zoom
	const boxLeft = (0 + view.scrollX) * view.zoom;
	const boxRight = (200 + view.scrollX) * view.zoom;
	const boxTop = (0 + view.scrollY) * view.zoom;
	assert.ok(Math.abs((boxLeft + boxRight) / 2 - 700) < 1, `水平中心应为 700，实际 ${(boxLeft + boxRight) / 2}`);
	assert.ok(boxTop >= 90, `图形顶部 ${boxTop} 不应进入顶部工具栏区域`);
});

test("computeFitView 大图自动缩小放得下且居中", () => {
	const els = [{ type: "rectangle", x: 1000, y: 500, width: 2000, height: 1200 }];
	const view = computeFitView(els, 1200, 800);
	assert.ok(view.zoom < 1, "大图应缩小");
	const left = (1000 + view.scrollX) * view.zoom;
	const right = (3000 + view.scrollX) * view.zoom;
	const top = (500 + view.scrollY) * view.zoom;
	const bottom = (1700 + view.scrollY) * view.zoom;
	assert.ok(left >= 40 && right <= 1160, `水平方向应在留白内：${left}..${right}`);
	assert.ok(top >= 90 && bottom <= 750, `垂直方向应避开工具栏与底栏：${top}..${bottom}`);
	assert.ok(Math.abs((top + bottom) / 2 - (96 + (800 - 64)) / 2) < 1.5, "垂直方向应在扣除工具栏后的可视区居中");
});

test("computeFitView 按 points 计算箭头包围盒、忽略已删除元素与空场景兜底", () => {
	const els = [
		{ type: "arrow", x: 100, y: 100, width: 200, height: 0, points: [[0, 0], [-200, 0]] },
		{ type: "rectangle", x: 99999, y: 99999, width: 10, height: 10, isDeleted: true },
	];
	const view = computeFitView(els, 1000, 800);
	const xs = [100, -100].map((sx) => (sx + view.scrollX) * view.zoom);
	assert.ok(Math.abs((xs[0] + xs[1]) / 2 - 500) < 1, "应以箭头真实左右端点居中");
	assert.deepEqual(computeFitView([], 1000, 800), { scrollX: 0, scrollY: 0, zoom: 1 });
	assert.deepEqual(computeFitView([{ type: "text", x: 0, y: 0, width: 10, height: 10, isDeleted: true }], 1000, 800), {
		scrollX: 0,
		scrollY: 0,
		zoom: 1,
	});
});

test("computeFitView 可以脱离模块作用域自包含执行（供 HTML 内联）", () => {
	const fn = new Function(`return (${computeFitView.toString()});`)() as typeof computeFitView;
	const els = [{ type: "rectangle", x: 10, y: 20, width: 300, height: 200 }];
	assert.deepEqual(fn(els, 1200, 800), computeFitView(els, 1200, 800));
});

test("computeLaneOffsets：单边不偏移，同对节点双向边的二维世界平移对称分开", () => {
	assert.deepEqual(computeLaneOffsets([{ from: "a", to: "b" }], 44), [0]);
	const pts: Record<string, [number, number]> = { a: [0, 0], b: [200, 0] };
	const worldShift = (from: string, to: string, localOffset: number) => {
		const [x1, y1] = pts[from];
		const [x2, y2] = pts[to];
		const len = Math.hypot(x2 - x1, y2 - y1);
		return [(-(y2 - y1) / len) * localOffset, ((x2 - x1) / len) * localOffset];
	};
	for (const edges of [
		[
			{ from: "a", to: "b" },
			{ from: "b", to: "a" },
		],
		[
			{ from: "b", to: "a" },
			{ from: "a", to: "b" },
		],
	]) {
		const offsets = computeLaneOffsets(edges, 44);
		const w0 = worldShift(edges[0].from, edges[0].to, offsets[0]);
		const w1 = worldShift(edges[1].from, edges[1].to, offsets[1]);
		assert.ok(Math.abs(w0[0] + w1[0]) < 1e-9 && Math.abs(w0[1] + w1[1]) < 1e-9, "两条边的世界平移应等大反向");
		assert.ok(Math.abs(Math.hypot(w0[0], w0[1]) - 22) < 1e-9, "各自偏离中心线 22px");
	}
});

test("labelCenterOffset：横线标签在线上方、竖线在线右侧，标签框与线净距达标", () => {
	// 横线向右 dx=200, dy=0：法线偏移方向应朝上（dy 为负）
	const h = labelCenterOffset(200, 0, 120, 20, 0, 8);
	assert.ok(h.y < 0, `横线标签应在线上方，实际偏移 ${JSON.stringify(h)}`);
	assert.equal(h.x, 0);
	assert.ok(-h.y - 20 / 2 >= 8 - 1e-6, "标签框底边与线净距应至少 8px");

	// 竖线向下 dx=0, dy=200：标签应在线右侧（x 为正）
	const v = labelCenterOffset(0, 200, 100, 20, 0, 8);
	assert.ok(v.x > 0, "竖线标签应在线右侧");
	assert.equal(v.y, 0);
	assert.ok(v.x - 100 / 2 >= 8 - 1e-6);

	// 平行双向线：laneOffset 一上一下时标签分居线的外侧，不挤在两线中间
	const top = labelCenterOffset(200, 0, 100, 20, 26, 8); // 假设 offset 沿法线 (-0,1) 为下
	const bottom = labelCenterOffset(200, 0, 100, 20, -26, 8);
	assert.ok(Math.sign(top.y) !== Math.sign(bottom.y), "平行线标签应在各自车道外侧");
	assert.ok(Math.abs(top.y) - 10 >= 8 - 1e-6);
});

test("layoutGrid：同列宽度与左边缘对齐，手工定位节点不占格位", () => {
	const nodes = [
		{ label: "短" },
		{ label: "第二列很长很长很长的文字内容" },
		{ label: "手工节点", x: 500, y: 500 },
		{ label: "第三列" },
		{ label: "第一列第二行长一点文字" },
		{ label: "第二列短" },
		{ label: "第三列短" },
	];
	layoutGrid(nodes as Array<{ label: string; x?: number; y?: number; w?: number; h?: number }>, { cols: 3, gapX: 160, gapY: 120 });
	assert.equal(nodes[2].x, 500);
	assert.equal(nodes[2].y, 500);
	// 未手工定位的槽位依次是 0,1,3,4,5,6：第一列自动节点为 0（短）与 4（第一列第二行…）
	assert.equal(nodes[0].x, nodes[4].x);
	assert.equal(nodes[0].w, nodes[4].w);
	// 第二列第一个自动节点是 1（长文字），第二个是 5（第二列短）
	assert.equal(nodes[1].x, nodes[5].x);
	assert.equal(nodes[1].w, nodes[5].w);
	// 竖向相邻两行同一列左边缘对齐且间距 >= gapY
	assert.ok(nodes[4].y! >= nodes[0].y! + nodes[0].h! + 100);
	// 第 1 行的自动节点为 4, 5, 6，行内同一 y
	assert.equal(nodes[5].y, nodes[4].y);
	assert.equal(nodes[6].y, nodes[4].y);
});

test("bindingFocus 横边按纵向位置归一、竖边按横向位置归一并限幅", () => {
	assert.ok(bindingFocus(200, 100, 100, 50, 200, 40, 100, 0) < 0);
	assert.ok(bindingFocus(200, 100, 100, 50, 110, 100, 0, 100) >= 0);
	assert.ok(bindingFocus(200, 100, 100, 50, 200, 200, 100, 0) <= 0.85);
});

test("summarizeElements：连线带标签、原生随机 id 绑定标签不混入游离文本、游离文本保留", () => {
	const out = summarizeElements([
		{ id: "s1", type: "ellipse", x: 0, y: 0, width: 100, height: 80 },
		{ id: "rand-shape-label", type: "text", x: 30, y: 30, width: 40, height: 25, text: "pi 1", containerId: "s1" },
		{ id: "e1", type: "arrow", x: 100, y: 40, width: 100, height: 0, startBinding: { elementId: "s1" }, endBinding: { elementId: "s2" } },
		{ id: "rand-arrow-label", type: "text", x: 130, y: 20, width: 50, height: 25, text: "① 发送", containerId: "e1" },
		{ id: "e2", type: "arrow", x: 0, y: 200, width: 100, height: 0, startBinding: { elementId: "s2" }, endBinding: { elementId: "s1" } },
		{ id: "e2-label", type: "text", x: 30, y: 180, width: 60, height: 20, text: "回复", containerId: null },
		{ id: "loose1", type: "text", x: 0, y: 300, width: 80, height: 20, text: "说明文字", containerId: null },
	]);
	assert.match(out, /- s1 \(ellipse\) "pi 1"/);
	assert.match(out, /文本 1：\n- loose1 "说明文字"/);
	assert.match(out, /- e1 s1 -> s2 "① 发送"/);
	assert.match(out, /- e2 s2 -> s1 "回复"/);
	assert.doesNotMatch(out, /rand-arrow-label/);
	assert.doesNotMatch(out, /- e2-label/);
});

function overlapArea(a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) {
	const w = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
	const h = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
	return w * h;
}

function segIntersectsRect(s: { x1: number; y1: number; x2: number; y2: number }, r: { x: number; y: number; width: number; height: number }) {
	// Liang-Barsky
	let t0 = 0, t1 = 1;
	const dx = s.x2 - s.x1, dy = s.y2 - s.y1;
	const checks: Array<[number, number]> = [
		[-dx, s.x1 - r.x],
		[dx, r.x + r.width - s.x1],
		[-dy, s.y1 - r.y],
		[dy, r.y + r.height - s.y1],
	];
	for (const [p, q] of checks) {
		if (p === 0) {
			if (q < 0) return false;
		} else {
			const t = q / p;
			if (p < 0) t0 = Math.max(t0, t);
			else t1 = Math.min(t1, t);
			if (t0 > t1) return false;
		}
	}
	return true;
}

test("placeEdgeLabels：斜线穿过横线标签候选区时，标签互不重叠且避开非自身的线", () => {
	// 横线 e2 在 y=100 从 (400,100) 到 (150,100)，斜线 e4 从 (180,260) 斜穿到 (410,80)，正好穿过 e2 中点下方标签区
	const items = [
		{ id: "e2", startX: 400, startY: 100, endX: 150, endY: 100, laneOffset: -22, width: 112, height: 20 },
		{ id: "e4", startX: 180, startY: 260, endX: 410, endY: 80, laneOffset: 0, width: 112, height: 20 },
	];
	const nodes = [
		{ x: 0, y: 60, width: 140, height: 90 },
		{ x: 420, y: 60, width: 140, height: 90 },
		{ x: 60, y: 250, width: 120, height: 80 },
		{ x: 420, y: 10, width: 140, height: 90 },
	];
	const segs = [
		{ ownerId: "e1", x1: 150, y1: 45, x2: 400, y2: 45 },
		{ ownerId: "e2", x1: 400, y1: 100, x2: 150, y2: 100 },
		{ ownerId: "e4", x1: 180, y1: 260, x2: 410, y2: 80 },
	];
	const placed = placeEdgeLabels(items, nodes, segs);
	const r2 = placed.get("e2")!;
	const r4 = placed.get("e4")!;
	const box2 = { x: r2.x, y: r2.y, width: 112, height: 20 };
	const box4 = { x: r4.x, y: r4.y, width: 112, height: 20 };
	assert.equal(overlapArea(box2, box4), 0, `两标签不应重叠：${JSON.stringify([box2, box4])}`);
	for (const [own, box] of [
		["e2", box2],
		["e4", box4],
	] as const) {
		for (const s of segs) {
			if (s.ownerId === own) continue;
			assert.equal(segIntersectsRect(s, box), false, `${own} 标签不应被 ${s.ownerId} 的线穿过`);
		}
		for (const nr of nodes) {
			assert.equal(overlapArea(box, nr), 0, `${own} 标签不应压住节点框`);
		}
	}
	// 标签仍应贴近自身线段中点附近（不飞到离谱的远处）
	const midDist = (b: typeof box2, ax: number, ay: number, bx: number, by: number) => {
		const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
		const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy);
		return Math.abs((cx - ax) * (-dy / L) + (cy - ay) * (dx / L));
	};
	// 框中心距离 < 80px（标签仍贴近自己的线），且框到自身线的净距 >= 8px
	const ownClearance = (b: typeof box2, ax: number, ay: number, bx: number, by: number) => {
		const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy);
		const nx = -dy / L, ny = dx / L;
		const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
		return Math.abs((cx - ax) * nx + (cy - ay) * ny) - (Math.abs(nx) * b.width + Math.abs(ny) * b.height) / 2;
	};
	assert.ok(midDist(box2, 400, 100, 150, 100) < 80);
	assert.ok(midDist(box4, 180, 260, 410, 80) < 80);
	assert.ok(ownClearance(box2, 400, 100, 150, 100) >= 7.9, "横线标签框与自身线净距 >=8");
	assert.ok(ownClearance(box4, 180, 260, 410, 80) >= 7.9, "斜线标签框与自身线净距 >=8");
	// 确定性
	assert.deepEqual(placeEdgeLabels(items, nodes, segs), placed);
});

test("lineBoxIntersection：偏移平行线与目标方框的真实交点落在边框上且在直线上", () => {
	const box = { x: 100, y: 100, width: 200, height: 100 }; // 中心 (200,150)，右边界 x=300
	const r = lineBoxIntersection(box, 50, 120, 1, 0);
	assert.ok(r, "应相交");
	assert.ok(Math.abs(r.xExit - 300) < 1e-6 && Math.abs(r.yExit - 120) < 1e-6);
	const rLeft = lineBoxIntersection(box, 50, 120, -1, 0);
	assert.ok(rLeft && Math.abs(rLeft.xExit - 100) < 1e-6 && Math.abs(rLeft.yExit - 120) < 1e-6);

	const o1 = lineBoxIntersection(box, 10, 0, 0.8, 0.6)!;
	const onBorder = (px: number, py: number) =>
		Math.min(Math.abs(Math.abs(px - 200) - 100), Math.abs(Math.abs(py - 150) - 50)) < 1e-6;
	assert.ok(onBorder(o1.xExit, o1.yExit), `交点 (${o1.xExit},${o1.yExit}) 应在方框边界上`);
	assert.ok(o1.tExit >= o1.tEnter, "区间有效");
	assert.equal(lineBoxIntersection(box, 0, 500, 1, 0), null);
	const er = lineBoxIntersection({ x: 0, y: 0, width: 200, height: 100, ellipse: true }, -500, 50, 1, 0)!;
	assert.ok(Math.abs(er.xExit - 200) < 1e-6 && Math.abs(er.yExit - 50) < 1e-6);
	assert.ok(Math.abs((-500 + er.tEnter) - 0) < 1e-6, "椭圆入点为左顶点 x=0");
});
