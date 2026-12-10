/**
 * excalidraw 的纯逻辑：配色表、枚举常量与节点字段校验。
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
