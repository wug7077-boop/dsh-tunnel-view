# 梧桐山地形植被输入

`terrain.json` 是旧实例全线纵览（scene-s0 修订 30）的只读导出。地形匹配前缀、模型、版本和植被字段分别来自以下 GET 路径，均位于旧实例的 `/twin/api/` 下。

| 路径 | 用途 |
| --- | --- |
| `scene-containers/scene-s0` | 读取 terrain meshRef，按容器配置的模型 ID 和名字前缀选面 |
| `models/1` | 选择唯一 isCurrent 版本 9779（v4） |
| `models/1/meshes` | 保留旧 meshNodeId、GLB 路径和 glTF 节点索引 |
| `models/1/material-bindings` | 按 meshNodeId 使用旧服务解析后的绑定 |
| `seedthree/presets` | 原样保留五条预设及其 config |
| `model-versions/9779/download-url` | 下载发布 GLB，核对文件长度、摘要及每个面的 primitive、顶点数和三角数 |

旧实现见 tunnel-view-dsh 的 febf821b4。用以下命令重复导出；目标文件须为新文件。

```sh
npm run vegetation:export -- http://127.0.0.1:3080 /tmp/terrain-export.json
cmp fixtures/vegetation/terrain.json /tmp/terrain-export.json
```

## 绑定和渲染

装配 `dsh-tunnel-view/vegetation` 后，`tunnelSceneVegetation.resolve(modelId, versionId)` 和 `GET /twin/api/vegetation?modelId=1&versionId=9779` 返回同一份数据。传入本次装配的 SceneAsset.modelId 和 versionId。未知版本的服务调用返回 null，HTTP 返回 404。停用插件后路由随之卸载，场景可继续显示地形。环境绑定、解析和切换沿用场景的 `tunnelSceneEnvironment`。

`modelId + versionId + gltfNodeIndex + primitiveIndex` 唯一定位已发布 GLB 中的面。渲染端可通过 GLTFLoader 关联的节点及 primitive 匹配（多 primitive 时节点关联通常在父对象上）。`meshNodeId` 是旧目录行身份，`gltfMeshIndex` 是发布 GLB 的 mesh 索引。名称供展示。模型 1 的 27 个面中有 5 个绑定植被，其余 `presetId` 为 null。节点 71 的 primitive 0 和 1 分别对应 1718568、1718569，仅后者绑定植被。

按 `mesh.presetId` 读取 `presets[].id` 对应的完整 config，两套已绑定预设的顶层 `enabled` 均为 false。旧种植器使用 `trees.seed`（实际均为 8812）和 `trees.placement` 采样；实际树种为 redMaple，最小/最大间距分别为 4/8 米和 5/6 米。树数由采样面和间距决定。`speciesMix`、LOD、草、石、灌木等原始设置保留在 config 内。快照不含预先生成的树位。

## 单独启用验收

独立 DSH profile 安装本包及官方 WebServer 后，将本目录的 `acceptance.patch.yml` 用作该 profile 的 `cordis.patch.yml`，根配置 `cordis.yml` 使用空数组，并保持 profile 的 bundles 为空。在隔离的 DSH_HOME 中启动该 profile（例 `dsh --profile acceptance --no-open`），读取 `http://127.0.0.1:42437/twin/api/vegetation?modelId=1&versionId=9779`。该补丁只为两套已绑定预设显式覆盖 `config.enabled=true`。正常装配省略 `acceptanceEnablePresetIds`。可通过插件配置 `snapshotFile` 指定另一份同格式导出文件。

原始文件 SHA-256 为 `469933526a3a85e788571930366ed8b34281bf67be3bc33505c46fffdc8b067b`，启用覆盖的输入为 `24171ba661d01899a780acb21125a40a1b69cbace8d27ada00c6fb01bb456bbc`。响应的 provenance 记录两个摘要和启用清单。覆盖摘要对去除 provenance 后的输入以 JSON 两空格缩进加末尾换行计算。顶层 sha256 单独标识 GLB。
