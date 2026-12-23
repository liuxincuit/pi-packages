/**
 * excalidraw 的纯逻辑：配色表、枚举常量、字段校验、文字尺寸、连线偏移与初始视口计算。
 *
 * 单独成文件是为了能被零依赖单测 import——index.ts 依赖 typebox 与 pi 主机类型，
 * 直接 import 会在没装 node_modules 的环境里失败。
 */

/** Excalidraw 官方配色：backgroundColor / strokeColor 成对使用。 */
export const PALETTE: Record<string, { fill: string; stroke: string }> = {
	blue: { fill: "#a5d8ff", stroke: "#1971c2" },
	green: { fill: "#b2f2bb", stroke: "#2f9e44" },
	yellow: { fill: "#ffec99", stroke: "#f08c00" },
	red: { fill: "#ffc9c9", stroke: "#e03131" },
	violet: { fill: "#d0bfff", stroke: "#7048e8" },
	gray: { fill: "#ced4da", stroke: "#495057" },
};

export const NODE_TYPES = ["rect", "ellipse", "diamond", "text"];
export const COLOR_NAMES = Object.keys(PALETTE);

/** 只取校验用到的字段，测试可传裸对象。 */
export type NodeEnumFields = { type?: string; color?: string };

/**
 * 枚举校验放在 execute 里而不是 schema 里：schema 的 union 只会报第一个候选
 * （expected "rect"），既看不出实际传了什么，也看不出字段写串了。
 *
 * 返回 null 表示全部合法，否则返回第一条错误的可读描述。
 */
export function validateNodeEnums(nodes: readonly NodeEnumFields[]): string | null {
	for (const [index, node] of nodes.entries()) {
		if (node.type != null && !NODE_TYPES.includes(node.type)) {
			const hint = COLOR_NAMES.includes(node.type) ? `（"${node.type}" 是颜色，应写到 color 字段）` : "";
			return `nodes[${index}].type = "${node.type}" 不合法，可选 ${NODE_TYPES.join(" / ")}${hint}`;
		}
		if (node.color != null && !COLOR_NAMES.includes(node.color)) {
			return `nodes[${index}].color = "${node.color}" 不合法，可选 ${COLOR_NAMES.join(" / ")}`;
		}
	}
	return null;
}

const FULL_WIDTH_RE = /[\u3000-\u9fff\uff00-\uffef\u2460-\u24ff\u2600-\u27bf\ufe30-\ufe4f]/;

/** 估算单行文字宽度：全角字符（含 ① 等带圈数字）按 1em，其余按 0.55em。 */
function measureSingleLine(text: string, fontSize: number): number {
	let width = 0;
	for (const ch of text) {
		width += FULL_WIDTH_RE.test(ch) ? fontSize : fontSize * 0.55;
	}
	return width;
}

/** 估算文字宽度；多行时取最宽一行，不把多行累加成超宽。 */
export function measureText(text: string, fontSize: number): number {
	const lines = String(text ?? "").split("\n");
	let max = 0;
	for (const line of lines) {
		const w = measureSingleLine(line, fontSize);
		if (w > max) max = w;
	}
	return max;
}

/** 文字框尺寸：高度严格按行数乘行高，避免多行塞进单行高度里互相挤压。 */
export function textBoxSize(text: string, fontSize = 16, lineHeight = 1.25): { width: number; height: number } {
	const lines = String(text ?? "").split("\n");
	return {
		width: Math.ceil(measureText(text, fontSize)),
		height: Math.ceil(lines.length * fontSize * lineHeight),
	};
}

function clampNum(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

/**
 * 平行/对向连线的车道偏移：同一无序节点对的多条边均分车道。
 * 返回值是沿「当前边自身左法线 n = (-uy, ux)」的标量偏移，保证同组边世界位移互不重叠。
 */
export function computeLaneOffsets(edges: ReadonlyArray<{ from: string; to: string }>, spacing = 44): number[] {
	const groups = new Map<string, number[]>();
	edges.forEach((edge, index) => {
		const key = edge.from < edge.to ? `${edge.from}\u0000${edge.to}` : `${edge.to}\u0000${edge.from}`;
		const list = groups.get(key) ?? [];
		list.push(index);
		groups.set(key, list);
	});

	const result = new Array<number>(edges.length).fill(0);
	for (const indices of groups.values()) {
		if (indices.length < 2) continue;
		indices.forEach((edgeIndex, rank) => {
			const worldOffset = (rank - (indices.length - 1) / 2) * spacing;
			result[edgeIndex] = edges[edgeIndex].from < edges[edgeIndex].to ? worldOffset : -worldOffset;
		});
	}
	return result;
}

function preferredNormal(dx: number, dy: number, laneOffset: number): { x: number; y: number } {
	const length = Math.hypot(dx, dy) || 1;
	// 左法线单位向量 (-uy, ux)
	let nx = -dy / length;
	let ny = dx / length;

	if (laneOffset !== 0) {
		// 与车道平移方向一致（外侧），避免两条平行线的标签挤在中间相撞
		const sign = Math.sign(laneOffset);
		nx *= sign;
		ny *= sign;
	} else if (Math.abs(dx) >= Math.abs(dy)) {
		// 横线默认放上方
		if (ny > 0) {
			nx = -nx;
			ny = -ny;
		}
		if (Math.abs(nx) < 1e-9) nx = 0;
	} else {
		// 竖线与陡斜线默认放右侧
		if (nx < 0) {
			nx = -nx;
			ny = -ny;
		}
		if (Math.abs(ny) < 1e-9) ny = 0;
	}
	return { x: nx, y: ny };
}

/**
 * 连线标签中心相对线段中点的偏移（把标签放在线外侧，不需要背景色遮线）。
 * 方向始终取线的单位法线，使「支撑距离 + margin」严格等于标签框到线的垂直净距。
 */
export function labelCenterOffset(
	dx: number,
	dy: number,
	labelWidth: number,
	labelHeight: number,
	laneOffset = 0,
	margin = 8,
): { x: number; y: number } {
	const n = preferredNormal(dx, dy, laneOffset);
	const dist = (Math.abs(n.x) * labelWidth + Math.abs(n.y) * labelHeight) / 2 + margin;
	return { x: n.x * dist, y: n.y * dist };
}

/**
 * 过点 (originX, originY)、单位方向 (dirX, dirY) 的直线与以盒子为界（el.x/y/width/height）的相交区间。
 * 返回参数区间 [tEnter, tExit] 及沿方向的前向边界交点 (xExit, yExit)；不相交返回 null。
 */
export function lineBoxIntersection(
	box: { x: number; y: number; width: number; height: number; ellipse?: boolean },
	originX: number,
	originY: number,
	dirX: number,
	dirY: number,
): { tEnter: number; tExit: number; xExit: number; yExit: number } | null {
	if (box.ellipse) {
		const rx = box.width / 2 || 1e-6;
		const ry = box.height / 2 || 1e-6;
		const ox = (originX - (box.x + box.width / 2)) / rx;
		const oy = (originY - (box.y + box.height / 2)) / ry;
		const dx = dirX / rx;
		const dy = dirY / ry;
		const a = dx * dx + dy * dy;
		const b = 2 * (ox * dx + oy * dy);
		const c = ox * ox + oy * oy - 1;
		const disc = b * b - 4 * a * c;
		if (a <= 0 || disc < 0) return null;
		const tEnter = (-b - Math.sqrt(disc)) / (2 * a);
		const tExit = (-b + Math.sqrt(disc)) / (2 * a);
		return { tEnter, tExit, xExit: originX + tExit * dirX, yExit: originY + tExit * dirY };
	}
	const ox = originX - (box.x + box.width / 2);
	const oy = originY - (box.y + box.height / 2);
	const hx = box.width / 2;
	const hy = box.height / 2;
	let tEnter = -Infinity;
	let tExit = Infinity;
	const slabs: Array<[number, number, number]> = [
		[ox, dirX, hx],
		[oy, dirY, hy],
	];
	for (const [o, d, h] of slabs) {
		if (Math.abs(d) < 1e-12) {
			if (Math.abs(o) > h) return null;
			continue;
		}
		const a = (-h - o) / d;
		const b = (h - o) / d;
		tEnter = Math.max(tEnter, Math.min(a, b));
		tExit = Math.min(tExit, Math.max(a, b));
		if (tEnter > tExit) return null;
	}
	if (!Number.isFinite(tExit)) return null;
	return { tEnter, tExit, xExit: originX + tExit * dirX, yExit: originY + tExit * dirY };
}

export type LabelPlacementItem = {
	id: string;
	startX: number;
	startY: number;
	endX: number;
	endY: number;
	laneOffset: number;
	width: number;
	height: number;
};

type RectBox = { x: number; y: number; width: number; height: number };

function rectOverlapArea(a: RectBox, b: RectBox): number {
	const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
	const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
	return w > 0 && h > 0 ? w * h : 0;
}

/** Liang-Barsky：线段是否与（外扩 pad 后的）矩形相交。 */
function segmentIntersectsBox(
	x1: number,
	y1: number,
	x2: number,
	y2: number,
	box: RectBox,
	pad: number,
): boolean {
	const rx = box.x - pad;
	const ry = box.y - pad;
	const rw = box.width + pad * 2;
	const rh = box.height + pad * 2;
	const dx = x2 - x1;
	const dy = y2 - y1;
	const checks: Array<[number, number]> = [
		[-dx, x1 - rx],
		[dx, rx + rw - x1],
		[-dy, y1 - ry],
		[dy, ry + rh - y1],
	];
	let t0 = 0;
	let t1 = 1;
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

/**
 * 批量摆放连线标签：在各自线外侧的候选位置中挑选不撞其他标签、节点框与其他连线的位置。
 * 两轮/三轮坐标下降保证单调不劣，结果完全确定；返回每个 id 对应的标签左上角坐标。
 */
export function placeEdgeLabels(
	items: readonly LabelPlacementItem[],
	nodeRects: ReadonlyArray<RectBox>,
	obstacleSegments: ReadonlyArray<{ ownerId: string; x1: number; y1: number; x2: number; y2: number }>,
): Map<string, { x: number; y: number }> {
	const tOptions = [0.5, 0.32, 0.68, 0.18, 0.82];
	const marginOptions = [8, 22];

	const candidatesById = new Map<string, { rect: RectBox; prefCost: number }[]>();
	for (const item of items) {
		const dx = item.endX - item.startX;
		const dy = item.endY - item.startY;
		const n = preferredNormal(dx, dy, item.laneOffset);
		const dirs = [
			{ x: n.x, y: n.y, sidePenalty: 0 },
			{ x: -n.x, y: -n.y, sidePenalty: 36 },
		];
		const list: { rect: RectBox; prefCost: number }[] = [];
		for (const d of dirs) {
			for (const t of tOptions) {
				for (const margin of marginOptions) {
					const dist = (Math.abs(d.x) * item.width + Math.abs(d.y) * item.height) / 2 + margin;
					const cx = item.startX + dx * t + d.x * dist;
					const cy = item.startY + dy * t + d.y * dist;
					list.push({
						rect: { x: cx - item.width / 2, y: cy - item.height / 2, width: item.width, height: item.height },
						prefCost: d.sidePenalty + Math.abs(t - 0.5) * 90 + (margin - 8) * 1.5,
					});
				}
			}
		}
		list.sort((a, b) => a.prefCost - b.prefCost);
		candidatesById.set(item.id, list);
	}

	const current = new Map<string, RectBox>();
	for (const item of items) current.set(item.id, candidatesById.get(item.id)![0].rect);

	for (let round = 0; round < 3; round++) {
		for (const item of items) {
			const others: RectBox[] = [];
			for (const [id, r] of current) {
				if (id !== item.id) others.push(r);
			}
			let best = current.get(item.id)!;
			let bestScore = Infinity;
			for (const cand of candidatesById.get(item.id)!) {
				const r = cand.rect;
				let score = cand.prefCost;
				for (const o of others) {
					const area = rectOverlapArea(r, o);
					if (area > 0) score += 100000 + area * 5;
					if (score > bestScore) break;
				}
				if (score <= bestScore) {
					for (const nr of nodeRects) {
						const area = rectOverlapArea(r, { x: nr.x - 3, y: nr.y - 3, width: nr.width + 6, height: nr.height + 6 });
						if (area > 0) score += 50000 + area;
						if (score > bestScore) break;
					}
				}
				if (score <= bestScore) {
					for (const s of obstacleSegments) {
						if (s.ownerId === item.id) continue;
						if (segmentIntersectsBox(s.x1, s.y1, s.x2, s.y2, r, 2)) {
							score += 30000;
							if (score > bestScore) break;
						}
					}
				}
				if (score < bestScore) {
					bestScore = score;
					best = r;
				}
			}
			current.set(item.id, best);
		}
	}

	const out = new Map<string, { x: number; y: number }>();
	for (const [id, r] of current) out.set(id, { x: r.x, y: r.y });
	return out;
}

/** 平行偏移后端点落在节点边框的 focus（[-1,1]，按所附着的边归一化）。 */
export function bindingFocus(
	width: number,
	height: number,
	centerX: number,
	centerY: number,
	pointX: number,
	pointY: number,
	dx: number,
	dy: number,
): number {
	if (Math.abs(dx) >= Math.abs(dy)) {
		return height > 0 ? clampNum((2 * (pointY - centerY)) / height, -0.85, 0.85) : 0;
	}
	return width > 0 ? clampNum((2 * (pointX - centerX)) / width, -0.85, 0.85) : 0;
}

export type LayoutNode = { label: string; x?: number; y?: number; w?: number; h?: number };

/**
 * 列对齐的固定网格自动布局：列宽取该列自动节点最大宽度、行高取该行最大高度，同列左对齐且默认同宽。
 * 同时给了 x 和 y 的节点视为手工定位，跳过且不占格位（与原行为一致）。
 */
export function layoutGrid(
	nodes: LayoutNode[],
	options: { cols?: number; gapX?: number; gapY?: number; fontSize?: number; lineHeight?: number } = {},
): void {
	const cols = options.cols ?? 3;
	const gapX = options.gapX ?? 160;
	const gapY = options.gapY ?? 120;
	const fontSize = options.fontSize ?? 16;
	const lineHeight = options.lineHeight ?? 1.25;
	const minW = 140;
	const minH = 64;
	const padX = 32;
	const padY = 40;

	const estimate = (n: LayoutNode) => ({
		w: Math.max(minW, Math.ceil(measureText(n.label, fontSize)) + padX),
		h: Math.max(minH, textBoxSize(n.label, fontSize, lineHeight).height + padY),
	});

	const autoIndices: number[] = [];
	nodes.forEach((n, i) => {
		if (n.x != null && n.y != null) return;
		autoIndices.push(i);
	});
	if (!autoIndices.length) return;

	const rowCount = Math.ceil(autoIndices.length / cols);
	const colWidths = new Array<number>(cols).fill(minW);
	const rowHeights = new Array<number>(rowCount).fill(minH);
	autoIndices.forEach((nodeIndex, slot) => {
		const col = slot % cols;
		const row = Math.floor(slot / cols);
		const est = estimate(nodes[nodeIndex]);
		const w = nodes[nodeIndex].w ?? est.w;
		const h = nodes[nodeIndex].h ?? est.h;
		if (w > colWidths[col]) colWidths[col] = w;
		if (h > rowHeights[row]) rowHeights[row] = h;
	});

	const colXs: number[] = [];
	let cursorX = 0;
	for (let c = 0; c < cols; c++) {
		colXs.push(cursorX);
		cursorX += colWidths[c] + gapX;
	}
	const rowYs: number[] = [];
	let cursorY = 0;
	for (let r = 0; r < rowCount; r++) {
		rowYs.push(cursorY);
		cursorY += rowHeights[r] + gapY;
	}

	autoIndices.forEach((nodeIndex, slot) => {
		const n = nodes[nodeIndex];
		const col = slot % cols;
		const row = Math.floor(slot / cols);
		const est = estimate(n);
		const finalW = n.w ?? colWidths[col] ?? est.w;
		const finalH = n.h ?? rowHeights[row] ?? est.h;
		n.x = Math.round(colXs[col] + (colWidths[col] - finalW) / 2);
		n.y = Math.round(rowYs[row] + (rowHeights[row] - finalH) / 2);
		n.w = finalW;
		n.h = finalH;
	});
}

export type SummaryElement = {
	id: string;
	type: string;
	x: number;
	y: number;
	width: number;
	height: number;
	text?: string;
	containerId?: string | null;
	startBinding?: { elementId?: string } | null;
	endBinding?: { elementId?: string } | null;
};

/** action="read" 的摘要：连线带上标签文字，文本列表只列真正未归属于形状或连线的游离文本。 */
export function summarizeElements(elements: readonly SummaryElement[]): string {
	const shapes = elements.filter((el) => el.type !== "text" && el.type !== "arrow");
	const arrows = elements.filter((el) => el.type === "arrow");
	const arrowIds = new Set(arrows.map((el) => el.id));

	const shapeLabel = (shapeId: string): string =>
		elements.find((el) => el.type === "text" && el.containerId === shapeId)?.text ?? "";
	const arrowLabel = (arrow: SummaryElement): string => {
		const bound = elements.find((el) => el.type === "text" && el.containerId === arrow.id);
		if (bound) return bound.text ?? "";
		const byConvention = elements.find((el) => el.type === "text" && el.id === `${arrow.id}-label` && el.containerId == null);
		return byConvention?.text ?? "";
	};

	const nodeLines = shapes.map(
		(el) => `- ${el.id} (${el.type}) "${shapeLabel(el.id)}" x=${Math.round(el.x)} y=${Math.round(el.y)} w=${Math.round(el.width)} h=${Math.round(el.height)}`,
	);

	const looseTexts = elements.filter((el) => {
		if (el.type !== "text" || el.containerId) return false;
		if (el.id.endsWith("-label") && arrowIds.has(el.id.slice(0, -6))) return false;
		return true;
	});
	const textLines = looseTexts.map((el) => `- ${el.id} "${el.text ?? ""}" x=${Math.round(el.x)} y=${Math.round(el.y)}`);

	const edgeLines = arrows.map((el) => {
		const from = el.startBinding?.elementId ?? "?";
		const to = el.endBinding?.elementId ?? "?";
		const label = arrowLabel(el);
		return `- ${el.id} ${from} -> ${to}${label ? ` "${label}"` : ""}`;
	});

	return [
		`形状 ${shapes.length}：`,
		...nodeLines,
		`文本 ${looseTexts.length}：`,
		...textLines,
		`连线 ${arrows.length}：`,
		...edgeLines,
	].join("\n");
}

/**
 * 计算 HTML 首次打开时的初始视口：在当前窗口扣除工具栏/底栏后的可视区内居中整图。
 * 小图不放大超过 100%，大图自动缩小；坐标换算满足 screen = (scene + scroll) * zoom。
 *
 * 注意：本函数会通过 .toString() 原样内联进 HTML，函数体必须完全自包含，不得引用模块内常量或函数。
 */
export function computeFitView(
	elements: readonly Record<string, unknown>[],
	viewportWidth: number,
	viewportHeight: number,
): { scrollX: number; scrollY: number; zoom: number } {
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;

	for (const el of elements || []) {
		if (!el || el.isDeleted) continue;
		const x = Number(el.x);
		const y = Number(el.y);
		if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
		const points = el.points as Array<[number, number]> | undefined;
		if (Array.isArray(points) && points.length > 0) {
			for (const pt of points) {
				if (!Array.isArray(pt) || pt.length < 2) continue;
				const px = x + Number(pt[0]);
				const py = y + Number(pt[1]);
				if (Number.isFinite(px) && Number.isFinite(py)) {
					if (px < minX) minX = px;
					if (px > maxX) maxX = px;
					if (py < minY) minY = py;
					if (py > maxY) maxY = py;
				}
			}
			continue;
		}
		const w = Number(el.width) || 0;
		const h = Number(el.height) || 0;
		if (x < minX) minX = x;
		if (x + w > maxX) maxX = x + w;
		if (y < minY) minY = y;
		if (y + h > maxY) maxY = y + h;
	}

	if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
		return { scrollX: 0, scrollY: 0, zoom: 1 };
	}

	const topInset = 96;
	const bottomInset = 64;
	const sideInset = 48;
	const availableW = Math.max(viewportWidth - sideInset * 2, 100);
	const availableH = Math.max(viewportHeight - topInset - bottomInset, 100);
	const boxW = Math.max(maxX - minX, 1);
	const boxH = Math.max(maxY - minY, 1);

	let zoom = Math.min(availableW / boxW, availableH / boxH, 1);
	zoom = Math.max(zoom, 0.15);
	zoom = Math.round(zoom * 1000) / 1000;

	const targetCenterX = sideInset + availableW / 2;
	const targetCenterY = topInset + availableH / 2;
	const scrollX = Math.round((targetCenterX / zoom - (minX + maxX) / 2) * 100) / 100;
	const scrollY = Math.round((targetCenterY / zoom - (minY + maxY) / 2) * 100) / 100;
	return { scrollX, scrollY, zoom };
}
