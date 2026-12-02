# 调查事实记录：b-inv-i1-i2-summary

## 稳定引用与适用基准

- 原决定：scene-container-composition-v1
- Run / 任务 / 派工：run_859b11283d48 / task_64c95a86e6fc / ctx_0d1b6b11c479
- 仓库 / 主题："wug7077-boop/dsh-tunnel-view" / "scene-container-composition"
- 固定草稿：959537f6894cdbb8d7db7bb6bd51fe76263cca93:.scratch/scene-container-composition/spec.md（blob fe04fb3cc12ee838bd1ac0a64e731cc5762baadf）
- 冻结代码基准："0d744d595901d4a548b7611b13e771ab0c7c4a40"
- 回报基准："0d744d595901d4a548b7611b13e771ab0c7c4a40"
- 边界影响：same-scope

## 结论

已完成 Q-I1 与 Q-I2 全量逐文件取证：定位出受影响的 8 组 E2E（01/02/03/04/06/07/13/14）、10 组单测、3 个验证脚本（verify-open-design/verify-scene-stage/verify-container-spaces）与 3 个构建治理文件（build-viewport.mjs/package.json/check-architecture.mjs）的精确改动清单，并识别出 10 项增量工程约束（含 legacy-bundle/index 互斥标记陷阱、-contract 导出命名约束、environment 可选 webServer 不声明 inject、bindSpaces 兼容 5 组 E2E 与 dialogue-runner、内置验证预设保留、check-architecture 放宽边界与架构图锚点清单）。全部发现未改变既定 T1～T8 产品边界（same-scope），须作为硬约束补入 T1～T8 任务票。

## 受影响条目

- "D1"
- "D2"
- "D3"
- "D4"
- "D5"
- "D6"
- "D7"
- "D8"
- "D9"

## 已回答的调查问题

- I1 "Q-I1：e2e/specs/01~14 与 test/*.test.js 中哪些用例强依赖 /twin/image-adjustments、/twin/environment-presets 菜单项或 /twin/scene-containers 中的 scene-stage 表单？"
- I2 "Q-I2：scripts/build/build-viewport.mjs、package.json files 与 scripts/checks/check-architecture.mjs 在新增四插件内部面板与容器插槽模块时需要哪些精确改动？"

## 原始证据

来源："e2e/specs/{01,02,03,04,06,07,13,14}-*.spec.mjs, test/{workspace-shell,plugin,plugin-manager,legacy-bundle,environment-editor,preset-references,storage-isolation,panorama-docs,product-flows,architecture}.test.js, scripts/build/build-viewport.mjs, scripts/checks/check-architecture.mjs, scripts/verify/{verify-open-design,verify-scene-stage,verify-container-spaces}.mjs, package.json, src/{index,legacy-bundle-plugin,scene-environment-plugin,admin-pages,formal-scene-contract,plugin-manager-runtime}.ts"

```text
1) Q-I1：01-packed-assembly:17-22,39-42,73(redirect:manual 要求 200); 02-workspace-shell:9-20,49-51,142,199-200(菜单全等与14卡片); 03-environment-presets:5,31-40,66-70,158-236; 04-image-adjustments:21-25; 06-formal-boards:143-153; 07-scene-verification:120-146,256-293; 13-viewport-interaction:152,370-424,445,476-483,542-547,795-837; 14-terrain:111,155-171,279-320; verify-open-design:28,46-67(原型与真实#nav链接数相等); verify-scene-stage:122-184; verify-container-spaces:15,27-79; seed-minimal:243-260(bindSpaces被03/06/09/11/13与dialogue-runner共用)。2) Q-I2：build-viewport.mjs:10-31(每插件独立 entry 落 dist/web/<plugin>/，禁止复用根 config-panel); package.json:7-145(新契约导出须以 -contract 结尾以通过 plugin-manager.test.js:69-75; files 加 !web/<plugin> 与夹具); check-architecture.mjs:6-54,84-167,178-212,294-376(srcLayers/private/publicExports/moduleId 登记; environment 放宽 web-resource 与 environment-preset-admin 但必须继续拒 index.ts/formal-scene.ts/management/; environment 保持不声明 inject 改用 ctx.get('webServer', false) 以免破坏 required=[] 校验)。3) 关键陷阱：src/index.ts:20 与 src/legacy-bundle-plugin.ts:76 靠 shell.has('environment') 做互斥守卫，T7 清理环境寄宿时必须迁移为独立互斥标记并同步 test/legacy-bundle.test.js:151-155; scene-environment-plugin.ts:195,276,312,325 内置验证预设须保留以兼容 E2E 07; test/plugin-manager.test.js:482-523 逐符号校验 12 插件架构图锚点。
```
