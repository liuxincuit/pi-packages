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
| `patch` | 按 id 增量改；未给坐标的节点继承旧位置；保留未提及的元素 |
| `read` | 读回元素摘要（id、类型、标签、坐标、连线朝向） |

输出目录默认是 `<cwd>/.tmp/diagrams/`，可用参数 `dir` 改到 cwd 内其他相对路径；`../` 和绝对路径会被拒绕。

## 目录结构

```
extensions/excalidraw/
  index.ts                  # 工具实现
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
- **`patch` 不会自动刷新已打开的页面**：重新生成 HTML 后要让用户 F5。
- **元素 id 是协同的锚点**：`patch` 时改了 id 等于插入新节点，旧节点会留在原地。SKILL 里已强调，但模型仍可能犯。
- **HTML 依赖插件安装路径**：拷贝到别的机器会失效，需要在新环境重新生成。插件升级只要安装路径不变，旧 HTML 继续可用。
