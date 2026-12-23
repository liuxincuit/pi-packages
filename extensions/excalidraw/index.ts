/**
 * excalidraw — 让模型产出可离线编辑的 Excalidraw 图。
 *
 * 工具只写两种文件到 <cwd>/.tmp/diagrams/（或 dir 指定目录）：
 *   <name>.excalidraw  状态唯一真相，用户 Ctrl+S 覆盖它
 *   <name>.html        编辑器外壳，内嵌当前场景，引用同目录的引擎与字体
 *
 * 用户改完按 Ctrl+S，Excalidraw 用 appState.name 作默认文件名，正好覆盖
 * <name>.excalidraw，模型下次 read 就能看到改动。全程无本地服务、无外部程序。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	COLOR_NAMES,
	NODE_TYPES,
	PALETTE,
	bindingFocus,
	computeFitView,
	computeLaneOffsets,
	layoutGrid,
	lineBoxIntersection,
	measureText,
	placeEdgeLabels,
	summarizeElements,
	textBoxSize,
	validateNodeEnums,
} from "./logic.ts";

const ASSETS_DIR = fileURLToPath(new URL("./assets", import.meta.url));
// 直接引用插件内的引擎，不往输出目录复制：file:// 下 script 跨目录加载可用。
const BUNDLE_URL = pathToFileURL(path.join(ASSETS_DIR, "excalidraw.bundle.js")).href;
// 字体在 file:// 下会被 fetch 的 CORS 拦，设了也是 fallback，但保留尝试。
const ASSET_BASE_URL = pathToFileURL(ASSETS_DIR).href + "/";
/** 默认输出目录，相对 cwd。用户可传 dir 覆盖，但不得跳呪 cwd。 */
const DEFAULT_OUT_DIR = ".tmp/diagrams";

const DEFAULT_FONT_SIZE = 16;
const DEFAULT_LINE_HEIGHT = 1.25;
const PADDING_Y = 40;
const LANE_SPACING = 44;

const NodeSchema = Type.Object({
	id: Type.Optional(Type.String({ description: "稳定 id，patch 靠它定位；省略则用 label 生成" })),
	label: Type.String({ description: "节点文字" }),
	type: Type.Optional(Type.String({ description: `形状，可选 ${NODE_TYPES.join(" / ")}，默认 rect；patch 时省略则保留原形状` })),
	x: Type.Optional(Type.Number({ description: "左上角 x，省略则自动布局" })),
	y: Type.Optional(Type.Number({ description: "左上角 y，省略则自动布局" })),
	w: Type.Optional(Type.Number({ description: "宽度，省略按文字长度估" })),
	h: Type.Optional(Type.Number({ description: "高度，省略按文字长度估" })),
	color: Type.Optional(Type.String({ description: `配色，可选 ${COLOR_NAMES.join(" / ")}，默认 blue；patch 时省略则保留原颜色` })),
});

const EdgeSchema = Type.Object({
	id: Type.Optional(Type.String({ description: "稳定 id，patch 靠它定位" })),
	from: Type.String({ description: "起点节点的 id" }),
	to: Type.String({ description: "终点节点的 id" }),
	label: Type.Optional(Type.String({ description: "连线旁的文字（自动放在线外侧，不压线）" })),
	style: Type.Optional(
		Type.Union([Type.Literal("solid"), Type.Literal("dashed"), Type.Literal("dotted")], { description: "线型，默认 solid" }),
	),
	arrow: Type.Optional(Type.Boolean({ description: "是否带箭头，默认 true；false 为直线" })),
});

const ExcalidrawParams = Type.Object({
	action: Type.Union([Type.Literal("create"), Type.Literal("patch"), Type.Literal("read"), Type.Literal("render")], {
		description: "create 全量生成；patch 按 id 增量改；read 读回当前状态；render 只重建 HTML 不改元素",
	}),
	name: Type.String({ description: "图表名，决定文件名，例如 架构图" }),
	dir: Type.Optional(
		Type.String({
			description: "输出目录，相对当前工作目录，默认 .tmp/diagrams；不允许跳出 cwd",
		}),
	),
	nodes: Type.Optional(Type.Array(NodeSchema, { description: "节点列表" })),
	edges: Type.Optional(Type.Array(EdgeSchema, { description: "连线列表" })),
	remove: Type.Optional(Type.Array(Type.String(), { description: "要删除的元素 id 列表" })),
});

type DslNode = {
	id?: string;
	label: string;
	type?: string;
	x?: number;
	y?: number;
	w?: number;
	h?: number;
	color?: string;
};

type DslEdge = {
	id?: string;
	from: string;
	to: string;
	label?: string;
	style?: "solid" | "dashed" | "dotted";
	arrow?: boolean;
};

type AnyElement = Record<string, unknown> & { id: string; type: string; x: number; y: number; width: number; height: number };

let nonce = 1;
function nextNonce(): number {
	return (nonce = (nonce + 0x9e3779b9) % 0x7fffffff);
}

type TextStyleSource = {
	fontSize?: unknown;
	fontFamily?: unknown;
	strokeColor?: unknown;
	lineHeight?: unknown;
};

function textStyleOf(prev?: TextStyleSource) {
	return {
		fontSize: typeof prev?.fontSize === "number" && prev.fontSize > 0 ? prev.fontSize : DEFAULT_FONT_SIZE,
		fontFamily: prev?.fontFamily ?? 2,
		strokeColor: typeof prev?.strokeColor === "string" ? prev.strokeColor : "#1e1e1e",
		lineHeight: typeof prev?.lineHeight === "number" && prev.lineHeight > 0 ? prev.lineHeight : DEFAULT_LINE_HEIGHT,
	};
}

function dslTypeOf(elementType: string): string | undefined {
	if (elementType === "ellipse") return "ellipse";
	if (elementType === "diamond") return "diamond";
	if (elementType === "text") return "text";
	if (elementType === "rectangle") return "rect";
	return undefined;
}

function baseElement(type: string, id: string, x: number, y: number, width: number, height: number) {
	return {
		id,
		type,
		x,
		y,
		width,
		height,
		angle: 0,
		strokeColor: "#1e1e1e",
		backgroundColor: "transparent",
		fillStyle: "solid",
		strokeWidth: 2,
		strokeStyle: "solid",
		roughness: 1,
		opacity: 100,
		groupIds: [] as string[],
		frameId: null,
		roundness: null as { type: number } | null,
		seed: Math.floor(Math.random() * 2 ** 31),
		version: 1,
		versionNonce: nextNonce(),
		isDeleted: false,
		boundElements: [] as { type: string; id: string }[],
		updated: Date.now(),
		link: null,
		locked: false,
	};
}

function makeNodeElement(
	node: DslNode,
	id: string,
	x: number,
	y: number,
	w: number,
	h: number,
	labelId: string,
	prevText?: TextStyleSource,
): AnyElement {
	const pal = PALETTE[node.color || "blue"] || PALETTE.blue;
	const shape = node.type === "ellipse" ? "ellipse" : node.type === "diamond" ? "diamond" : "rectangle";
	const style = textStyleOf(prevText);

	if (node.type === "text") {
		const { height } = textBoxSize(node.label, style.fontSize, style.lineHeight);
		return {
			...baseElement("text", id, x, y + (h - height) / 2, w, height),
			text: node.label,
			originalText: node.label,
			fontSize: style.fontSize,
			fontFamily: style.fontFamily,
			textAlign: "center",
			verticalAlign: "middle",
			containerId: null,
			autoResize: true,
			lineHeight: style.lineHeight,
			strokeColor: style.strokeColor,
		} as AnyElement;
	}

	const el: AnyElement = {
		...baseElement(shape, id, x, y, w, h),
		strokeColor: pal.stroke,
		backgroundColor: pal.fill,
		roundness: shape === "rectangle" ? { type: 3 } : null,
	} as AnyElement;

	// 文字与形状合并成一个可拖拽整体：矩形持有 boundElements，文本用 containerId 反指。
	(el.boundElements as { type: string; id: string }[]).push({ type: "text", id: labelId });
	return el;
}

function makeTextElement(node: DslNode, id: string, containerEl: AnyElement, prevText?: TextStyleSource): AnyElement {
	const style = textStyleOf(prevText);
	const { height } = textBoxSize(node.label, style.fontSize, style.lineHeight);
	return {
		...baseElement(
			"text",
			id,
			containerEl.x + 8,
			containerEl.y + (containerEl.height - height) / 2,
			Math.max(20, containerEl.width - 16),
			height,
		),
		text: node.label,
		originalText: node.label,
		fontSize: style.fontSize,
		fontFamily: style.fontFamily,
		textAlign: "center",
		verticalAlign: "middle",
		containerId: containerEl.id,
		autoResize: true,
		lineHeight: style.lineHeight,
		strokeColor: style.strokeColor,
	} as AnyElement;
}

function addBinding(el: AnyElement, item: { type: string; id: string }): void {
	const list = el.boundElements as { type: string; id: string }[];
	if (!list.some((existing) => existing.id === item.id)) list.push(item);
}

function makeArrowElement(
	edge: DslEdge,
	id: string,
	from: AnyElement,
	to: AnyElement,
	laneOffset = 0,
): { arrow: AnyElement; start: { x: number; y: number }; end: { x: number; y: number } } {
	const fcx = from.x + from.width / 2;
	const fcy = from.y + from.height / 2;
	const tcx = to.x + to.width / 2;
	const tcy = to.y + to.height / 2;
	const centerDist = Math.hypot(tcx - fcx, tcy - fcy) || 1;
	const ux = (tcx - fcx) / centerDist;
	const uy = (tcy - fcy) / centerDist;
	const nx = -uy;
	const ny = ux;

	// 对平移后的真实直线求与两端形状边界的精确交点，避免端点悬空或与 focus 不一致。
	const originX = (fcx + tcx) / 2 + nx * laneOffset;
	const originY = (fcy + tcy) / 2 + ny * laneOffset;
	const fromHit = lineBoxIntersection(
		{ x: from.x, y: from.y, width: from.width, height: from.height, ellipse: from.type === "ellipse" },
		originX,
		originY,
		ux,
		uy,
	);
	const toHit = lineBoxIntersection(
		{ x: to.x, y: to.y, width: to.width, height: to.height, ellipse: to.type === "ellipse" },
		originX,
		originY,
		ux,
		uy,
	);
	const start = fromHit
		? { x: originX + fromHit.tExit * ux, y: originY + fromHit.tExit * uy }
		: { x: fcx + nx * laneOffset, y: fcy + ny * laneOffset };
	const end = toHit
		? { x: originX + toHit.tEnter * ux, y: originY + toHit.tEnter * uy }
		: { x: tcx + nx * laneOffset, y: tcy + ny * laneOffset };
	const dx = end.x - start.x;
	const dy = end.y - start.y;

	const groupId = `grp-${id}`;
	const arrow: AnyElement = {
		...baseElement("arrow", id, start.x, start.y, Math.abs(dx), Math.abs(dy)),
		strokeColor: "#1e1e1e",
		strokeWidth: 2,
		strokeStyle: edge.style || "solid",
		groupIds: edge.label ? [groupId] : [],
		points: [
			[0, 0],
			[dx, dy],
		],
		lastCommittedPoint: null,
		startBinding: { elementId: from.id, focus: bindingFocus(from.width, from.height, fcx, fcy, start.x, start.y, dx, dy), gap: 4 },
		endBinding: { elementId: to.id, focus: bindingFocus(to.width, to.height, tcx, tcy, end.x, end.y, dx, dy), gap: 4 },
		startArrowhead: null,
		endArrowhead: edge.arrow === false ? null : "arrow",
		elbowed: false,
	} as AnyElement;

	addBinding(from, { type: "arrow", id });
	addBinding(to, { type: "arrow", id });
	return { arrow, start, end };
}

function slugifyId(text: string, index: number): string {
	const ascii = text
		.toLowerCase()
		.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return ascii ? `${ascii}-${index}` : `node-${index}`;
}

function dslToElements(
	nodes: DslNode[],
	edges: DslEdge[],
	mode: "create" | "patch",
	existing: AnyElement[] = [],
): AnyElement[] {
	// patch 的关键：用户没重申坐标的节点，继承他拖好的位置与尺寸，否则会被自动布局覆盖。
	if (mode === "patch") {
		for (const node of nodes) {
			const prev = node.id ? existing.find((el) => el.id === node.id) : undefined;
			if (!prev) continue;
			node.x = node.x ?? prev.x;
			node.y = node.y ?? prev.y;
			node.w = node.w ?? prev.width;
			const minHeightForLabel = textBoxSize(node.label, DEFAULT_FONT_SIZE, DEFAULT_LINE_HEIGHT).height + PADDING_Y;
			node.h = node.h ?? Math.max(prev.height, minHeightForLabel);
			node.type = node.type ?? dslTypeOf(prev.type);
		}
	}

	layoutGrid(nodes);

	const produced: AnyElement[] = [];
	const nodeEls = new Map<string, AnyElement>();

	nodes.forEach((node, index) => {
		const id = node.id || slugifyId(node.label, index);
		const prev = mode === "patch" ? existing.find((el) => el.id === id) : undefined;
		const prevText =
			node.type === "text" && prev?.type === "text"
				? prev
				: existing.find((el) => el.type === "text" && el.containerId === id) ??
					existing.find((el) => el.type === "text" && el.id === `${id}-label`);
		const labelId = node.type !== "text" && prevText?.id ? String(prevText.id) : `${id}-label`;
		const w = node.w ?? layoutNodeWidthFallback(node.label);
		const h = node.h ?? layoutNodeHeightFallback(node.label);
		const x = node.x ?? 0;
		const y = node.y ?? 0;
		const shape = makeNodeElement(node, id, x, y, w, h, labelId, prevText);

		// patch 未显式传 color / 形状样式时保留旧图配色与手绘参数，避免只改文字把黄椭圆洗成蓝矩形。
		if (prev && node.type !== "text") {
			if (node.color == null) {
				shape.strokeColor = prev.strokeColor;
				shape.backgroundColor = prev.backgroundColor;
			}
			shape.roughness = prev.roughness;
			for (const binding of (prev.boundElements as { type: string; id: string }[] | null) || []) {
				if (binding.type !== "text") addBinding(shape, binding);
			}
		}

		produced.push(shape);
		if (node.type !== "text") {
			produced.push(makeTextElement(node, labelId, shape, prevText));
		}
		nodeEls.set(id, shape);
		nodeEls.set(node.label, shape);
	});

	// patch 时把本次没重述的旧节点放进解析表，否则新连线找不到端点。
	if (mode === "patch") {
		for (const el of existing) {
			if (el.type === "text" || el.type === "arrow") continue;
			if (!nodeEls.has(el.id)) nodeEls.set(el.id, el);
			const oldLabel = existing.find((t) => t.type === "text" && t.containerId === el.id);
			if (oldLabel && typeof oldLabel.text === "string" && !nodeEls.has(oldLabel.text)) nodeEls.set(oldLabel.text, el);
		}
	}

	const preparedEdges: { edge: DslEdge; id: string; from: AnyElement; to: AnyElement }[] = [];
	for (const [index, edge] of edges.entries()) {
		const from = nodeEls.get(edge.from);
		const to = nodeEls.get(edge.to);
		if (!from || !to) continue;
		preparedEdges.push({ edge, id: edge.id || `edge-${index}`, from, to });
	}
	const laneOffsets = computeLaneOffsets(
		preparedEdges.map((p) => ({ from: p.from.id, to: p.to.id })),
		LANE_SPACING,
	);

	type LabelSpec = {
		id: string;
		label: string;
		startX: number;
		startY: number;
		endX: number;
		endY: number;
		laneOffset: number;
		width: number;
		height: number;
		groupIds: string[];
	};
	const labelSpecs: LabelSpec[] = [];

	preparedEdges.forEach((item, index) => {
		const { arrow, start, end } = makeArrowElement(item.edge, item.id, item.from, item.to, laneOffsets[index]);
		produced.push(arrow);
		if (item.edge.label) {
			const box = textBoxSize(item.edge.label, DEFAULT_FONT_SIZE, DEFAULT_LINE_HEIGHT);
			labelSpecs.push({
				id: item.id,
				label: item.edge.label,
				startX: start.x,
				startY: start.y,
				endX: end.x,
				endY: end.y,
				laneOffset: laneOffsets[index],
				width: Math.max(28, box.width + 12),
				height: box.height,
				groupIds: [`grp-${item.id}`],
			});
		}
	});

	// patch 保留用户手工添加、本次没提到的元素；create 则整图重建。
	if (mode === "patch") {
		const replacedIds = new Set<string>(produced.map((el) => el.id));
		for (const s of labelSpecs) {
			replacedIds.add(`${s.id}-label`);
			replacedIds.add(s.id);
		}
		for (const el of existing) {
			if (replacedIds.has(el.id)) continue;
			// 重生成容器（形状或箭头）的旧文本标签已被新标签替代，不再保留以免一框双标签。
			if (el.type === "text" && el.containerId != null && replacedIds.has(String(el.containerId))) continue;
			produced.push(el);
		}
	}

	// 全部节点与线就位后统一摆放标签：避让其他标签、所有节点框（含旧图保留的）和其他连线（含旧图保留的）。
	if (labelSpecs.length > 0) {
		const nodeRects = produced
			.filter((el) => el.type !== "text" && el.type !== "arrow")
			.map((el) => ({ x: el.x, y: el.y, width: el.width, height: el.height }));
		const obstacleSegments: { ownerId: string; x1: number; y1: number; x2: number; y2: number }[] = [];
		for (const el of produced) {
			if (el.type !== "arrow" || !Array.isArray(el.points)) continue;
			const pts = el.points as Array<[number, number]>;
			for (let k = 1; k < pts.length; k++) {
				obstacleSegments.push({
					ownerId: el.id,
					x1: el.x + pts[k - 1][0],
					y1: el.y + pts[k - 1][1],
					x2: el.x + pts[k][0],
					y2: el.y + pts[k][1],
				});
			}
		}

		const placed = placeEdgeLabels(labelSpecs, nodeRects, obstacleSegments);
		for (const s of labelSpecs) {
			const pos = placed.get(s.id)!;
			produced.push({
				...baseElement("text", `${s.id}-label`, pos.x, pos.y, s.width, s.height),
				text: s.label,
				originalText: s.label,
				fontSize: DEFAULT_FONT_SIZE,
				fontFamily: 2,
				textAlign: "center",
				verticalAlign: "middle",
				containerId: null,
				backgroundColor: "transparent",
				autoResize: false,
				lineHeight: DEFAULT_LINE_HEIGHT,
				groupIds: s.groupIds,
			} as AnyElement);
		}
	}

	return produced;
}

function layoutNodeWidthFallback(label: string): number {
	return Math.max(140, Math.ceil(measureText(label, DEFAULT_FONT_SIZE)) + 32);
}

function layoutNodeHeightFallback(label: string): number {
	return Math.max(64, textBoxSize(label, DEFAULT_FONT_SIZE, DEFAULT_LINE_HEIGHT).height + PADDING_Y);
}

function readScene(file: string): { elements: AnyElement[]; appState: Record<string, unknown>; files: Record<string, unknown> } | null {
	if (!fs.existsSync(file)) return null;
	const raw = JSON.parse(fs.readFileSync(file, "utf8"));
	return {
		elements: (raw.elements || []) as AnyElement[],
		appState: (raw.appState || {}) as Record<string, unknown>,
		files: (raw.files || {}) as Record<string, unknown>,
	};
}

function escapeHtml(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function renderHtml(sceneName: string, scene: { elements: unknown[]; appState: Record<string, unknown>; files: Record<string, unknown> }): string {
	const payload = JSON.stringify({
		type: "excalidraw",
		version: 2,
		source: "pi-excalidraw",
		elements: scene.elements,
		appState: { ...scene.appState, name: sceneName },
		files: scene.files,
	})
		.replace(/</g, "\\u003c")
		.replace(/>/g, "\\u003e");

	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${escapeHtml(sceneName)}</title>
<style>
  html, body { margin: 0; height: 100%; font-family: system-ui, sans-serif; }
  #root { height: 100vh; }
  #err {
    position: fixed; left: 8px; bottom: 8px; right: 8px; max-height: 30vh; overflow: auto;
    background: #fff1f0; color: #a8071a; border: 1px solid #ffa39e; padding: 8px;
    font: 12px/1.5 monospace; white-space: pre-wrap; display: none; z-index: 99999;
  }
  #hint {
    position: fixed; right: 8px; bottom: 8px; background: #e6f4ff; border: 1px solid #91caff;
    color: #0958d9; padding: 6px 10px; font: 12px/1.4 monospace; border-radius: 4px; z-index: 99999;
  }
</style>
</head>
<body>
<div id="root"></div>
<div id="hint">改完按 Ctrl+S，保存为 ${escapeHtml(sceneName)}.excalidraw</div>
<div id="err"></div>
<script>
  window.EXCALIDRAW_ASSET_PATH = ${JSON.stringify(ASSET_BASE_URL)};
  window.onerror = function (msg, src, line, col) {
    var e = document.getElementById('err');
    e.style.display = 'block';
    e.textContent += '[error] ' + msg + ' @' + (src || '') + ':' + line + ':' + col + '\\n';
  };
  window.addEventListener('unhandledrejection', function (ev) {
    var e = document.getElementById('err');
    e.style.display = 'block';
    e.textContent += '[promise] ' + (ev.reason && ev.reason.message || ev.reason) + '\\n';
  });
</script>
<script src=${JSON.stringify(BUNDLE_URL)}></script>
<script type="application/json" id="scene-data">${payload}</script>
<script>
(function () {
  try {
    var computeFitView = ${computeFitView.toString()};
    var scene = ExcalidrawKit.restore(JSON.parse(document.getElementById('scene-data').textContent));
    var fit = computeFitView(scene.elements, window.innerWidth || 1280, window.innerHeight || 800);
    var initialAppState = Object.assign({}, scene.appState, {
      scrollX: fit.scrollX,
      scrollY: fit.scrollY,
      zoom: { value: fit.zoom }
    });
    ExcalidrawKit.mount(document.getElementById('root'), {
      initialData: { elements: scene.elements, appState: initialAppState, files: scene.files },
      onChange: function () {}
    });
  } catch (e) {
    var el = document.getElementById('err');
    el.style.display = 'block';
    el.textContent += '[mount] ' + (e && e.stack || e) + '\\n';
  }
})();
</script>
</body>
</html>
`;
}

export default function excalidrawExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "excalidraw",
		label: "Excalidraw 画图",
		description:
			"生成可离线编辑的 Excalidraw 图。create 按节点/连线生成 <name>.excalidraw 与 <name>.html（默认落在 <cwd>/.tmp/diagrams/，可用 dir 改到 cwd 内其他目录）；用户双击 HTML 拖动编辑后按 Ctrl+S 覆盖 .excalidraw；patch 按 id 增量修改并保留用户调好的坐标；read 读回当前元素摘要。改已有图前必须先 read。",
		promptSnippet: "生成/修改可拖拽编辑的 Excalidraw 图，输出 HTML",
		promptGuidelines: [
			"改动已存在的图时先调用 action=read，再用 action=patch 只改目标节点，不要用 create 整体覆盖，否则会丢掉用户手工拖出来的坐标。",
			"节点和连线都要给稳定 id；id 是 patch 定位的唯一依据，中途改名会让后续 patch 失效。",
			"不要给每个节点手写 x/y，留空让工具自动布局；只在用户明确要求位置时给坐标。",
			"生成后告诉用户双击 <dir>/<name>.html，编辑完按 Ctrl+S 覆盖同名 .excalidraw。",
			"patch 时节点省略 type/color 会保留原形状与颜色；新增或调整一组双向/平行连线时把同组边一起传入 edges。",
		],
		parameters: ExcalidrawParams,

		async execute(_toolCallId, params) {
			const cwd = process.cwd();
			const outDir = path.resolve(cwd, params.dir ?? DEFAULT_OUT_DIR);
			const rel = path.relative(cwd, outDir);
			if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep)) {
				return {
					content: [{ type: "text", text: `dir 必须落在当前工作目录内：${cwd}` }],
					isError: true,
				};
			}
			const sceneName = params.name.replace(/[\\/:*?"<>|]/g, "_").trim() || "图";
			const sceneFile = path.join(outDir, `${sceneName}.excalidraw`);
			const htmlFile = path.join(outDir, `${sceneName}.html`);

			if (params.action === "read") {
				const scene = readScene(sceneFile);
				if (!scene) {
					return { content: [{ type: "text", text: `还没生成过 ${sceneFile}` }], isError: true };
				}
				return {
					content: [
						{
							type: "text",
							text: `${sceneName}（${scene.elements.length} 个元素）\n${summarizeElements(scene.elements as never)}\n\n完整数据在 ${sceneFile}`,
						},
					],
				};
			}

			if (params.action === "render") {
				const scene = readScene(sceneFile);
				if (!scene) {
					return { content: [{ type: "text", text: `还没生成过 ${sceneFile}` }], isError: true };
				}
				fs.mkdirSync(outDir, { recursive: true });
				fs.writeFileSync(htmlFile, renderHtml(sceneName, scene), "utf8");
				return {
					content: [
						{ type: "text", text: `已重建 ${htmlFile}（${scene.elements.length} 个元素，元素未改动）` },
					],
				};
			}

			if (!params.nodes || params.nodes.length === 0) {
				return { content: [{ type: "text", text: "nodes 不能为空" }], isError: true };
			}

			const enumError = validateNodeEnums(params.nodes);
			if (enumError) {
				return { content: [{ type: "text", text: enumError }], isError: true };
			}

			fs.mkdirSync(outDir, { recursive: true });

			const existingScene = params.action === "patch" ? readScene(sceneFile) : null;
			const existing = existingScene?.elements ?? [];

			let elements = dslToElements(
				params.nodes,
				params.edges || [],
				params.action === "patch" ? "patch" : "create",
				existing,
			);

			if (params.remove && params.remove.length > 0) {
				const doomed = new Set(params.remove);
				const doomedIds = new Set<string>();
				for (const el of elements) {
					if (
						doomed.has(el.id) ||
						doomed.has(String(el.id).replace(/-label$/, "")) ||
						(el.containerId != null && doomed.has(String(el.containerId)))
					) {
						doomedIds.add(el.id);
					}
				}
				elements = elements
					.filter((el) => !doomedIds.has(el.id))
					.map((el) => {
						const bindings = el.boundElements as { type: string; id: string }[] | null | undefined;
						if (!Array.isArray(bindings)) return el;
						const kept = bindings.filter((b) => !doomedIds.has(b.id));
						return kept.length === bindings.length ? el : { ...el, boundElements: kept };
					});
			}

			const scene = {
				elements,
				appState: {
					...(existingScene?.appState ?? { gridSize: 20, gridStep: 5, gridModeEnabled: false, viewBackgroundColor: "#ffffff" }),
					name: sceneName,
				},
				files: existingScene?.files ?? {},
			};

			fs.writeFileSync(sceneFile, JSON.stringify({ type: "excalidraw", version: 2, source: "pi-excalidraw", ...scene }, null, 2), "utf8");
			fs.writeFileSync(htmlFile, renderHtml(sceneName, scene), "utf8");

			const verb = params.action === "patch" ? "已增量更新" : "已生成";
			return {
				content: [
					{
						type: "text",
						text: `${verb} ${sceneName}：${elements.length} 个元素\n- 状态：${sceneFile}\n- 打开：${htmlFile}\n\n告诉用户双击 HTML 打开，拖动调整后按 Ctrl+S 覆盖同名 .excalidraw。`,
					},
				],
			};
		},
	});
}
