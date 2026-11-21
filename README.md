# dsh-tunnel-view

DSH 隧道插件。当前仅提供可加载的包入口。

## 本地开发

```sh
npm ci
npm test
```

`npm test` 会先编译 TypeScript，再用 Cordis 加载和卸载插件。单独构建请运行 `npm run build`。

## 文件布局

| 路径 | 用途 |
| --- | --- |
| `src/index.ts` | DSH 宿主入口 |
| `cordis.patch.yml` | 向 DSH 组合中注册插件 |
| `test/plugin.test.js` | 从包的公开入口验证插件生命周期 |

旧仓库 `tunnel-view-dsh` 用作历史参考。每批业务迁移先列出范围、依赖和验收方式，确认后再写入。
