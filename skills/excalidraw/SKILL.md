---
name: excalidraw
description: 用 excalidraw 工具画可拖拽编辑的架构图/流程图。用户要求画图、改图、调整图表布局，且 `Available tools` 中存在 excalidraw 工具时使用。产出 .excalidraw 状态文件与可离线编辑的 HTML。
---

# Excalidraw 画图

`excalidraw` 工具把节点/连线 DSL 转成 Excalidraw 场景，默认写到 `<cwd>/.tmp/diagrams/`（可用 `dir` 改到 cwd 内其他目录）：

- `<name>.excalidraw` — 状态唯一真相
- `<name>.html` — 双击即可打开的离线编辑器

用户在浏览器里拖动调整后按 `Ctrl+S`，默认文件名就是 `<name>.excalidraw`，直接覆盖。之后用 `action: "read"` 就能读回他的改动。

## 参数

| 字段 | 说明 |
|---|---|
| `action` | `create` 全量生成 / `patch` 增量改 / `read` 读回 |
| `name` | 图表名，决定文件名 |
| `dir` | 可选，输出目录（相对 cwd），默认 `.tmp/diagrams`；不允许跳出 cwd |
| `nodes` | 节点数组，见下 |
| `edges` | 连线数组，见下 |
| `remove` | 要删除的元素 id 数组，仅 `patch` 用 |

节点字段：

- `id`（强烈建议给）— patch 定位的唯一依据，稳定不变
- `label` — 显示文字
- `type` — `rect`（默认）/ `ellipse` / `diamond` / `text`
- `x` `y` `w` `h` — 可选，省略则自动网格布局
- `color` — `blue`（默认）/ `green` / `yellow` / `red` / `violet` / `gray`

连线字段：

- `id` — 同样建议给
- `from` `to` — 节点 id（也接受节点 label）
- `label` — 线上的文字
- `style` — `solid`（默认）/ `dashed` / `dotted`
- `arrow` — 默认 `true`，设 `false` 为直线

## 工作流

**第一次画图**

```json
{
  "action": "create",
  "name": "架构图",
  "nodes": [
    { "id": "client", "label": "客户端" },
    { "id": "gw", "label": "API 网关", "color": "yellow" },
    { "id": "svc", "label": "用户服务" },
    { "id": "db", "label": "数据库", "type": "ellipse", "color": "green" }
  ],
  "edges": [
    { "id": "e1", "from": "client", "to": "gw", "label": "HTTPS" },
    { "id": "e2", "from": "gw", "to": "svc" },
    { "id": "e3", "from": "svc", "to": "db", "label": "读写" }
  ]
}
```

然后告诉用户：双击 `diagrams/架构图.html`，拖完按 Ctrl+S。

**用户说「改好了」「你看看」**

先 `action: "read"`，看元素当前坐标，再决定改什么。

**改图**

用 `action: "patch"`，只写要动的节点。**不要用 create 重画**——create 会整图重建，用户手工拖出来的坐标全部丢失。

```json
{
  "action": "patch",
  "name": "架构图",
  "nodes": [
    { "id": "svc", "label": "用户服务（主）", "color": "green" },
    { "id": "cache", "label": "缓存", "type": "ellipse" }
  ],
  "edges": [
    { "id": "e3", "from": "svc", "to": "db", "label": "主从同步", "style": "dashed" }
  ],
  "remove": ["e2"]
}
```

`patch` 时没给 `x`/`y` 的节点会**继承用户拖好的位置**，这条规则是协同能成立的前提。

## 坑

- **id 一旦给出就不要改**。改 id 等于换了个人，patch 会当成新节点插入，旧节点留在原地变成幽灵。
- **不要在 `patch` 里顺手重排所有节点**。只写需要动的。
- **坐标不要手算**。省略 `x`/`y` 用自动布局，比猜坐标整齐。
- `patch` 后 HTML 会重新生成，但用户浏览器里开着的是旧页面，需要刷新（F5）才能看到新图。
- 输出目录默认 `<cwd>/.tmp/diagrams/`，只写 `.excalidraw` 和 `.html` 两个文件；引擎由 HTML 直接引用插件内的绝对路径，不复制。
- `dir` 只能是 cwd 内的相对路径，`../` 和绝对路径会被拒绕。
- `patch` 和 `read` 必须带与 `create` 相同的 `dir`，否则会找不到文件。

## 给用户的收尾话术

生成或更新后说明三件事：文件在哪、双击哪个 HTML、改完按 Ctrl+S 覆盖同名 `.excalidraw`。
