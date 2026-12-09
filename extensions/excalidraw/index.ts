/**
 * excalidraw — 让模型产出可离线编辑的 Excalidraw 图。
 *
 * 工具只写两种文件到 <cwd>/diagrams/：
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

const ASSETS_DIR = fileURLToPath(new URL("./assets", import.meta.url));
// 直接引用插件内的引擎，不往输出目录复制：file:// 下 script 跨目录加载可用。
const BUNDLE_URL = pathToFileURL(path.join(ASSETS_DIR, "excalidraw.bundle.js")).href;
// 字体在 file:// 下会被 fetch 的 CORS 拦，设了也是 fallback，但保留尝试。
const ASSET_BASE_URL = pathToFileURL(ASSETS_DIR).href + "/";
/** 默认输出目录，相对 cwd。用户可传 dir 覆盖，但不得跳呪 cwd。 */
const DEFAULT_OUT_DIR = ".tmp/diagrams";

/** Excalidraw 官方配色：backgroundColor / strokeColor 成对使用。 */
const PALETTE: Record<string, { fill: string; stroke: string }> = {
	blue: { fill: "#a5d8ff", stroke: "#1971c2" },
	green: { fill: "#b2f2bb", stroke: "#2f9e44" },
	yellow: { fill: "#ffec99", stroke: "#f08c00" },
	red: { fill: "#ffc9c9", stroke: "#e03131" },
	violet: { fill: "#d0bfff", stroke: "#7048e8" },
	gray: { fill: "#ced4da", stroke: "#495057" },
};

const DEFAULT_FONT_SIZE = 16;
const PADDING_X = 32;
const PADDING_Y = 40;
const MIN_W = 140;
const MIN_H = 64;
const GAP_X = 80;
const GAP_Y = 72;
const COLS = 3;

const NodeSchema = Type.Object({
	id: Type.Optional(Type.String({ description: "稳定 id，patch 靠它定位；省略则用 label 生成" })),
	label: Type.String({ description: "节点文字" }),
	type: Type.Optional(
		Type.Union([Type.Literal("rect"), Type.Literal("ellipse"), Type.Literal("diamond"), Type.Literal("text")], {
			description: "形状，默认 rect",
		}),
	),
	x: Type.Optional(Type.Number({ description: "左上角 x，省略则自动布局" })),
	y: Type.Optional(Type.Number({ description: "左上角 y，省略则自动布局" })),
	w: Type.Optional(Type.Number({ description: "宽度，省略按文字长度估" })),
	h: Type.Optional(Type.Number({ description: "高度，省略按文字长度估" })),
	color: Type.Optional(
		Type.Union(
			[Type.Literal("blue"), Type.Literal("green"), Type.Literal("yellow"), Type.Literal("red"), Type.Literal("violet"), Type.Literal("gray")],
			{ description: "配色，默认 blue" },
		),
	),
});

const EdgeSchema = Type.Object({
	id: Type.Optional(Type.String({ description: "稳定 id，patch 靠它定位" })),
	from: Type.String({ description: "起点节点的 id" }),
	to: Type.String({ description: "终点节点的 id" }),
	label: Type.Optional(Type.String({ description: "连线上的文字" })),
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
	type?: "rect" | "ellipse" | "diamond" | "text";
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

/** 粗略估算文字宽度：中日韩字符按 1em，其余按 0.55em。 */
function measureText(text: string, fontSize: number): number {
	let width = 0;
	for (const ch of text) {
		width += /[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? fontSize : fontSize * 0.55;
	}
	return width;
}

function estimateSize(node: DslNode): { w: number; h: number } {
	const textWidth = measureText(node.label, DEFAULT_FONT_SIZE);
	const lines = node.label.split("\n").length;
	return {
		w: Math.max(MIN_W, Math.round(textWidth + PADDING_X)),
		h: Math.max(MIN_H, Math.round(lines * DEFAULT_FONT_SIZE * 1.4 + PADDING_Y)),
	};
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

function makeNodeElement(node: DslNode, id: string, x: number, y: number, w: number, h: number): AnyElement {
	const pal = PALETTE[node.color || "blue"] || PALETTE.blue;
	const shape = node.type === "ellipse" ? "ellipse" : node.type === "diamond" ? "diamond" : "rectangle";

	if (node.type === "text") {
		return {
			...baseElement("text", id, x, y + h / 2 - DEFAULT_FONT_SIZE * 0.7, w, DEFAULT_FONT_SIZE * 1.4),
			text: node.label,
			originalText: node.label,
			fontSize: DEFAULT_FONT_SIZE,
			fontFamily: 2,
			textAlign: "center",
			verticalAlign: "middle",
			containerId: null,
			autoResize: true,
			lineHeight: 1.25,
		} as AnyElement;
	}

	const el: AnyElement = {
		...baseElement(shape, id, x, y, w, h),
		strokeColor: pal.stroke,
		backgroundColor: pal.fill,
		roundness: shape === "rectangle" ? { type: 3 } : null,
	} as AnyElement;

	// 文字与形状合并成一个可拖拽整体：矩形持有 boundElements，文本用 containerId 反指。
	(el.boundElements as { type: string; id: string }[]).push({ type: "text", id: `${id}-label` });
	return el;
}

function makeTextElement(node: DslNode, id: string, containerEl: AnyElement): AnyElement {
	return {
		...baseElement("text", id, containerEl.x + 8, containerEl.y + containerEl.height / 2 - DEFAULT_FONT_SIZE * 0.7, containerEl.width - 16, DEFAULT_FONT_SIZE * 1.4),
		text: node.label,
		originalText: node.label,
		fontSize: DEFAULT_FONT_SIZE,
		fontFamily: 2,
		textAlign: "center",
		verticalAlign: "middle",
		containerId: containerEl.id,
		autoResize: true,
		lineHeight: 1.25,
		strokeColor: "#1e1e1e",
	} as AnyElement;
}

/** 中心连线与矩形边界的交点，用作箭头端点。 */
function boundaryPoint(el: AnyElement, toward: { x: number; y: number }): { x: number; y: number } {
	const cx = el.x + el.width / 2;
	const cy = el.y + el.height / 2;
	const dx = toward.x - cx;
	const dy = toward.y - cy;
	if (dx === 0 && dy === 0) return { x: cx, y: cy };
	const tx = dx === 0 ? Number.POSITIVE_INFINITY : el.width / 2 / Math.abs(dx);
	const ty = dy === 0 ? Number.POSITIVE_INFINITY : el.height / 2 / Math.abs(dy);
	const t = Math.min(tx, ty);
	return { x: cx + dx * t, y: cy + dy * t };
}

function addBinding(el: AnyElement, item: { type: string; id: string }): void {
	const list = el.boundElements as { type: string; id: string }[];
	if (!list.some((existing) => existing.id === item.id)) list.push(item);
}

function makeEdgeElement(edge: DslEdge, id: string, from: AnyElement, to: AnyElement): { arrow: AnyElement; labelEl?: AnyElement } {
	const start = boundaryPoint(from, { x: to.x + to.width / 2, y: to.y + to.height / 2 });
	const end = boundaryPoint(to, { x: from.x + from.width / 2, y: from.y + from.height / 2 });
	const dx = end.x - start.x;
	const dy = end.y - start.y;

	const arrow: AnyElement = {
		...baseElement("arrow", id, start.x, start.y, Math.abs(dx), Math.abs(dy)),
		strokeColor: "#1e1e1e",
		strokeWidth: 2,
		strokeStyle: edge.style || "solid",
		points: [
			[0, 0],
			[dx, dy],
		],
		lastCommittedPoint: null,
		startBinding: { elementId: from.id, focus: 0, gap: 4 },
		endBinding: { elementId: to.id, focus: 0, gap: 4 },
		startArrowhead: null,
		endArrowhead: edge.arrow === false ? null : "arrow",
	} as AnyElement;

	addBinding(from, { type: "arrow", id });
	addBinding(to, { type: "arrow", id });

	if (!edge.label) return { arrow };

	const midX = (start.x + end.x) / 2;
	const midY = (start.y + end.y) / 2;
	const labelWidth = Math.max(40, Math.round(measureText(edge.label, DEFAULT_FONT_SIZE)));
	const labelEl: AnyElement = {
		...baseElement("text", `${id}-label`, midX - labelWidth / 2 - 6, midY - DEFAULT_FONT_SIZE * 0.9, labelWidth + 12, DEFAULT_FONT_SIZE * 1.8),
		text: edge.label,
		originalText: edge.label,
		fontSize: DEFAULT_FONT_SIZE,
		fontFamily: 2,
		textAlign: "center",
		verticalAlign: "middle",
		containerId: null,
		backgroundColor: "#ffffff",
		fillStyle: "solid",
		autoResize: true,
		lineHeight: 1.25,
	} as AnyElement;
	return { arrow, labelEl };
}

/** 未显式给坐标的节点，按固定列宽网格排布。 */
function autoLayout(nodes: DslNode[]): void {
	let cursorX = 0;
	let cursorY = 0;
	let rowHeight = 0;
	let col = 0;
	for (const node of nodes) {
		if (node.x != null && node.y != null) continue;
		const size = node.w != null && node.h != null ? { w: node.w, h: node.h } : estimateSize(node);
		if (col >= COLS) {
			cursorX = 0;
			cursorY += rowHeight + GAP_Y;
			rowHeight = 0;
			col = 0;
		}
		node.x = cursorX;
		node.y = cursorY;
		node.w = node.w ?? size.w;
		node.h = node.h ?? size.h;
		cursorX += (node.w ?? size.w) + GAP_X;
		rowHeight = Math.max(rowHeight, node.h ?? size.h);
		col++;
	}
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
			node.h = node.h ?? prev.height;
		}
	}

	autoLayout(nodes);

	const produced: AnyElement[] = [];
	const nodeEls = new Map<string, AnyElement>();

	nodes.forEach((node, index) => {
		const id = node.id || slugifyId(node.label, index);
		const size = {
			w: node.w ?? estimateSize(node).w,
			h: node.h ?? estimateSize(node).h,
		};
		const x = node.x ?? 0;
		const y = node.y ?? 0;
		const shape = makeNodeElement(node, id, x, y, size.w, size.h);
		// patch 重生成节点时，把旧图上已绑定的箭头接回来，否则旧连线会脱吸附。
		const prev = mode === "patch" ? existing.find((el) => el.id === id) : undefined;
		if (prev) {
			for (const binding of (prev.boundElements as { type: string; id: string }[] | null) || []) addBinding(shape, binding);
		}
		produced.push(shape);
		if (node.type !== "text") {
			produced.push(makeTextElement(node, `${id}-label`, shape));
		}
		nodeEls.set(id, shape);
		nodeEls.set(node.label, shape);
	});

	// patch 时把本次没重述的旧节点放进解析表，否则新连线找不到端点。
	if (mode === "patch") {
		for (const el of existing) {
			if (el.type === "text" || el.type === "arrow") continue;
			if (!nodeEls.has(el.id)) nodeEls.set(el.id, el);
		}
	}

	for (const [index, edge] of edges.entries()) {
		const from = nodeEls.get(edge.from);
		const to = nodeEls.get(edge.to);
		if (!from || !to) continue;
		const id = edge.id || `edge-${index}`;
		const { arrow, labelEl } = makeEdgeElement(edge, id, from, to);
		produced.push(arrow);
		if (labelEl) produced.push(labelEl);
	}

	// patch 保留用户手工添加、本次没提到的元素；create 则整图重建。
	if (mode === "patch") {
		const producedIds = new Set(produced.map((el) => el.id));
		for (const el of existing) {
			if (!producedIds.has(el.id)) produced.push(el);
		}
	}

	return produced;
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
    var scene = ExcalidrawKit.restore(JSON.parse(document.getElementById('scene-data').textContent));
    ExcalidrawKit.mount(document.getElementById('root'), {
      initialData: { elements: scene.elements, appState: scene.appState, files: scene.files },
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

function summarize(elements: AnyElement[]): string {
	const shapes = elements.filter((el) => el.type !== "text" && el.type !== "arrow");
	const texts = elements.filter((el) => el.type === "text" && !String(el.id).endsWith("-label"));
	const arrows = elements.filter((el) => el.type === "arrow");
	const labelOf = (shapeId: string) =>
		String((elements.find((el) => el.type === "text" && (el as { containerId?: string }).containerId === shapeId) as { text?: string } | undefined)?.text ?? "");
	const nodeLines = shapes.map(
		(el) =>
			`- ${el.id} (${el.type}) "${labelOf(el.id)}" x=${Math.round(el.x)} y=${Math.round(el.y)} w=${Math.round(el.width)} h=${Math.round(el.height)}`,
	);
	const textLines = texts.map((el) => `- ${el.id} "${String((el as { text?: string }).text ?? "")}" x=${Math.round(el.x)} y=${Math.round(el.y)}`);
	const edgeLines = arrows.map((el) => `- ${el.id} ${(el as { startBinding?: { elementId?: string } }).startBinding?.elementId ?? "?"} -> ${(el as { endBinding?: { elementId?: string } }).endBinding?.elementId ?? "?"}`);
	return [
		`形状 ${shapes.length}：`,
		...nodeLines,
		`文本 ${texts.length}：`,
		...textLines,
		`连线 ${arrows.length}：`,
		...edgeLines,
	].join("\n");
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
							text: `${sceneName}（${scene.elements.length} 个元素）\n${summarize(scene.elements)}\n\n完整数据在 ${sceneFile}`,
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
				elements = elements.filter((el) => !doomed.has(el.id) && !doomed.has(String(el.id).replace(/-label$/, "")));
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
