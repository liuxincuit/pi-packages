# attic/unused

归置不再使用、但暂时保留备查的扩展、skill 和提示词，不直接删除。

## 目录约定

```text
attic/unused/
  extensions/<名字>/    # 原 extensions/<名字>/ 整个目录
  skills/<名字>/        # 原 skills/<名字>/ 整个目录
  prompts/<名字>.md     # 原 prompts/<名字>.md
```

这些路径不在根 `package.json` 的 `pi` 字段（`./extensions`、`./skills`、`./prompts/*.md`）和 `files` 白名单内，因此不会被 pi 加载，也不会随 npm 包发布。

## 当前清单

| 路径 | 原路径 | 停用原因 |
|---|---|---|
| `extensions/inject-model-name/` | `extensions/inject-model-name/` | pi 已内置 `<model>` 段并随切模型增量更新；扩展返回拼接的 `systemPrompt` 会触发 `forceSystemPrompt`，冗余且干扰增量提示更新 |
