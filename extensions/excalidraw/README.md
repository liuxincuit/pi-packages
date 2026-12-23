# excalidraw

让模型产出**可离线拖动编辑**的图，并且用户改完能回到模型手里继续改。

## 解决的问题

模型画出来的图通常是一次性的：改一句话就得整张重画，用户在浏览器里调好的位置全丢。

这个扩展把「图」拆成两部分：

- `<name>.excalidraw` — 状态唯一真相（JSON）
- `<name>.html` — 可拖拽的编辑器外壳，双击就能开

用户 Ctrl+S 时 Excalidraw 用 `appState.name` 作默认文件名，正好覆盖 `.excalidraw`。模型下次用 `action: "read"` 读回坐标，再用 `action: "patch"` 只改动目标节点，用户手工拖出来的位置原样保留。

全程没有本地服务、没有端口、没有 Electron，也不要求用户手动导出。

## 工具

`excalidraw`，参数见 `skills/excalidraw/SKILL.md`。

三个动作：

| action | 行为 |
|---|---|
| `create` | 全量重建，不保留旧元素 |
| `patch` | 按 id 增量改；未给坐标的节点继承旧位置/尺寸/形状/配色/文字样式；保留未提及的元素 |
| `render` | 只按当前 `.excalidraw` 重建 HTML，不改元素 |
| `read` | 读回元素摘要（形状及标签、游离文本、连线起终点与连线标签文字） |

输出目录默认是 `<cwd>/.tmp/diagrams/`，可用参数 `dir` 改到 cwd 内其他相对路径；`../` 和绝对路径会被拒绕。

## 生成与协同行为约定

- **首次打开自动居中适配窗口**：HTML 打开时按当前浏览器窗口实际宽高，计算所有未删除元素的包围盒（含箭头 `points`），在扣除顶部工具栏与底部缩放条后的可视区内居中。小图不放大超过 100%，大图自动缩小（下限 0.15），空场景回退默认视口。该计算只改打开时的视口 `scrollX/scrollY/zoom`，不改元素坐标。
- **自动布局**：3 列网格，列宽取该列自动节点最大宽度、行高取同行最大高度，列间距 160、行间距 120，上下左右对齐。同时给了 `x` 和 `y` 的节点视为手工定位，不参与自动排布且不占格位。
- **多行文字**：节点内文字与独立文本的初始高度都按 `行数 × fontSize × lineHeight(1.25)` 计算并垂直居中，不会把多行压进单行高度。
- **连线与连线标签**：
  - 同一对节点间有多条（含对向）连线时，自动按车道平分偏移（相邻车道约 44px），箭头端点精确落在方框或椭圆边界上。
  - 连线标签放在线外侧（与自身线净距至少 8px），由 `logic.ts` 的 `placeEdgeLabels` 统一避让其他标签、所有节点框（含 `patch` 保留的旧节点）与其他连线。标签与箭头用同一个 `groupIds` 编组，浏览器里拖动箭头时标签一起动。
  - **不用 Excalidraw 原生 `containerId` 绑定标签**：实测本 bundle 下程序化生成时标签位置与断线位置会错位；改用编组的独立文本后绘制稳定。
  - 注意 `patch` 的车道偏移只在**本次传入的 `edges`** 内分组：如果要新增或调整一组双向/平行连线，把同组几条边一起传进 `edges`。
- **`patch` 保留样式**：
  - 节点未传 `type` / `color` 时沿用旧形状类型与旧颜色（含用户在浏览器里改的自定义 `strokeColor`/`backgroundColor` 与 `roughness`）。
  - 未传 `x/y/w/h` 时继承旧坐标与尺寸（若新标签行数变多导致框太矮，会自动撑高框高）；复用旧形状原有的文字元素 id（包括用户在浏览器里改出的随机 id 标签），保留字号、字体、字色。
  - 未提及的旧节点和旧连线原样保留；重新传入某条边时，该边的旧标签会被新标签替代，不会一箭双标签。
  - `remove` 除删除指定 id 外，同时删除其子标签与引用这些 id 的 `boundElements` 条目，避免残留悬空绑定。

## 目录结构

```
extensions/excalidraw/
  index.ts                  # 工具实现与 HTML 外壳
  logic.ts                  # 零依赖纯逻辑（布局、连线偏移、标签避让、初始视口、摘要）
  logic.test.mts            # logic.ts 的零依赖单测
  assets/
    excalidraw.bundle.js    # Excalidraw + React 的 IIFE 包（约 8.3MB）
skills/excalidraw/SKILL.md  # 教模型 DSL 与增量改图
```

生成的 HTML 用 `file://` 绝对路径直接引用 `assets/excalidraw.bundle.js`，不往输出目录复制任何资源。路径由 `import.meta.url` 在**运行时**算出，所以每个用户拿到的都是他自己机器上插件的实际位置，不会写死开发机的路径。

## bundle 是怎么来的

没有构建脚本随仓库走，产物是手工打的。要重建时：

1. 建临时目录，`npm i @excalidraw/excalidraw react@18 react-dom@18 esbuild`
2. 写 `entry.jsx`，导出 `mount / serialize / restore`，把 React 与 Excalidraw 一起包进去
3. `esbuild entry.jsx --bundle --format=iife --global-name=ExcalidrawKit --loader:.css=text --conditions=production --minify --outfile=excalidraw.bundle.js`
4. 字体不随包分发。Excalidraw 用 `fetch()` 加载 woff2，`file://` 下同目录也会被 CORS 拦，实测 5 种字体全部 fallback；功能不受影响，只是失去手绘风格。真要字体只能把 woff2 内嵌成 data URI，代价是 HTML 体积暴涨。

要点：

- 必须 `--conditions=production`，否则解析不到 `index.css`
- IIFE 下 worker 会被内联成 `data:text/javascript;base64`，这是离线可用的关键；改配置后要重新检查 bundle 里没有 `import.meta` 残留
- 字体走相对路径 `./fonts/...`，`file://` 下会被 fetch 的 CORS 拦，属于已知限制，不是配置错误

## 调试

纯逻辑单测零依赖直接跑（仓库根 `npm test` 也会跑到）：

```bash
node --test extensions/excalidraw/logic.test.mts
```

扩展逻辑可以脱离 pi 直接跑：

```js
const mod = await import(pathToFileURL('extensions/excalidraw/index.ts').href)
const defs = []
mod.default({ registerTool: (d) => defs.push(d) })
await defs[0].execute('id', { action: 'create', name: '架构图', nodes: [...] }, null, null, {})
```

浏览器侧要人肉验证：

1. 双击 `diagrams/<name>.html`，确认图形渲染、没有左下角红色错误框
2. 拖动一个节点，按 `Ctrl+S`
3. 保持默认文件名保存，确认它覆盖了 `<name>.excalidraw`
4. `action: "read"` 能看到新坐标

## 坑

- **字体加载失败不致命**：`file://` 下 woff2 会被 fetch 的 CORS 拦，文字退回系统字体，手绘风格消失但能编辑。
- **`Ctrl+S` 覆盖的是 HTML 而不是 `.excalidraw`**：那是用户在保存对话框里改了文件名或扩展名。默认名由 `appState.name` 决定，别动它。
- **`patch` / `render` 不会自动刷新已打开的页面**：重新生成 HTML 后要关掉旧页重开或按 F5。**不要在旧页面上先按 `Ctrl+S`**——旧页面内存里还是旧元素，一保存就把磁盘上的新 `.excalidraw` 覆盖回去（且保存出的 `appState` 可能为空 `{}`）。
- **大图截图给模型看时注意缩放伪影**：把整个 1400px+ 宽画布截图喂给模型，图像缩放压缩可能让细线和尖角箭头看起来像双线/重影；排查真实绘制问题应看 `.excalidraw` 数据或读画布原尺寸小区域位图。
- **元素 id 是协同的锚点**：`patch` 时改了 id 等于插入新节点，旧节点会留在原地。SKILL 里已强调，但模型仍可能犯。
- **HTML 依赖插件安装路径**：拷贝到别的机器会失效，需要在新环境重新生成。插件升级只要安装路径不变，旧 HTML 继续可用。
