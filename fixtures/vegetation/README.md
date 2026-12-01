# 全线纵览植被输入

`scene-s0.json` 是旧实例全线纵览（修订 30）的多模型只读导出。模型 1 的 27 个地形面有 5 个植被绑定，模型 9757 的左右林带种植面各有 1 个。旧五套预设在全库的反向引用共 7 条，均落在这两个模型。三套实际绑定的预设在原始输入中均停用。

## 数据和摆放来源

以下路径均为旧实例的 `GET /twin/api/` 读面。导出先对五套预设逐一反查，再与容器实际引用取交集。对指定 Mesh 范围取命中的面，对普通整模型取所有生效植被绑定的面。

| 路径 | 用途 |
| --- | --- |
| `scene-containers/scene-s0` | 保存 assetRefs，展开普通模型、标签及 Mesh 范围引用 |
| `seedthree/presets`、`models/material-bindings/by-preset?presetId=…` | 保存完整配置，收集所有植被绑定的候选模型（含组绑定） |
| `tags`、`models/versions` | 以当前版本的标签和容器的递归标志判断模型归属 |
| `reference-points/:tagId/positioning` | 保存命中标签的旧定位结果，包括来源、位移、旋转、锚点链、冲突状态 |
| `models/:modelId/meshes`、`models/:modelId/material-bindings` | 按旧 meshNodeId 核对实际生效预设和 GLB 路径 |
| `model-versions/:versionId/download-url`、`models/:modelId` | 按版本和对象路径下载 GLB，核对长度、摘要、节点、primitive、顶点数和三角数，再检查当前发布身份 |

总览的 tagRef 包含标签 10863，模型 9757 的当前版本 9764（v2）通过该标签进入原场景。旧定位来源为 `legacy-offset-v1`，坐标为 `[0,105.2,70]`，旋转为 `[0,0,0]`。正式目录已有同一摆放。若场景显式选择空间，仍按空间过滤普通模型。复跑全线原范围时，隔离 profile 应使用独立、无覆盖的正式空间绑定文件。

| 模型 / 版本 | GLB SHA-256 | Mesh 行、glTF 节点 / mesh / primitive |
| --- | --- | --- |
| 1 / 9779（v4） | `9aea5b9c9662000f4dbf7a546dcd0f85f6f88978a7c04c71a26e180f5c90ef67` | 27 个地形面，含节点 71 的两个 primitive，只有 primitive 1 绑定 |
| 9757 / 9764（v2），13,205,300 字节 | `ae97ca834968b05c798101fd5f1e0c9b015cb4b83065af930e47b4db5950efda` | 右面 1716538，20 / 18 / 0；左面 1716520，2 / 2 / 0 |

旧实现位于 tunnel-view-dsh 的 febf821b4。用以下命令重复导出；目标文件须为新文件。旧 mesh 目录按模型发布，无法认证历史 pinned 版本时导出报错。

```sh
npm run vegetation:export -- http://127.0.0.1:3080 /tmp/vegetation-export.json
cmp fixtures/vegetation/scene-s0.json /tmp/vegetation-export.json
```

## 渲染接线

装配 `dsh-tunnel-view/vegetation` 后，对场景已选的 SceneAsset 使用 `tunnelSceneVegetation.hasBindings(modelId, versionId)` 判断是否有绑定。该方法涵盖地形和普通 GLB，也涵盖配置已关闭的面。`resolve(modelId, versionId)` 和 `GET /twin/api/vegetation?modelId=9757&versionId=9764` 始终返回一个模型版本。未知版本的服务结果为 null，HTTP 状态为 404。停用插件后路由随之卸载。环境绑定和切换沿用场景的 `tunnelSceneEnvironment`。

`modelId + versionId + gltfNodeIndex + primitiveIndex` 唯一定位已发布 GLB 中的面。多 primitive 时，GLTFLoader 的节点关联通常在父对象上。`meshNodeId` 是旧目录行身份，`gltfMeshIndex` 是发布 GLB 的 mesh 索引。`mesh.presetId` 对应 `presets[].id`；null 表示无植被绑定。树位来自 `trees.seed`、`trees.placement` 和实际种植面。原数据中三套绑定均为 redMaple、seed 8812。右林带与另外两个地形面共用 5/6 米间距；左林带为 11/12 米。

## 隔离启用和摘要核验

独立 DSH profile 安装本包及官方 WebServer 后，将本目录的 `acceptance.patch.yml` 用作该 profile 的 `cordis.patch.yml`，根配置 `cordis.yml` 使用空数组，profile 的 bundles 为空。在隔离 DSH_HOME 中启动该 profile（例 `dsh --profile acceptance --no-open`）。端口为 42437，该补丁只覆盖两套预设的 `config.enabled=true`，因此 7 个绑定中启用 6 个，左林带保持关闭。正常装配省略 `acceptanceEnablePresetIds`。

| 摘要对象 | 原始 SHA-256 | 两预设启用后的 SHA-256 |
| --- | --- | --- |
| 完整目录（含 assetRefs、placements、所有模型及共享预设） | `d00b2ef41e72d3f53da5bc3512657550342dd210b56e5b606b69be69142eba88` | `c9fe91355b012b0d52609ce05cefa7d3dae3e49d693675e51796c3dcf1d73a5b` |
| 1 / 9779 单模型视图 | `469933526a3a85e788571930366ed8b34281bf67be3bc33505c46fffdc8b067b` | `24171ba661d01899a780acb21125a40a1b69cbace8d27ada00c6fb01bb456bbc` |
| 9757 / 9764 单模型视图 | `9e28e2ce7e8ad53c2018a1a0eedb970d1b77b79315f0761e3678f0b76d1accca` | `9c872c4a31bc4cfe0e7a4a1d8133ca5c25c898f04794e112835d0399a710acc0` |

表中各值对应初装目录。原始目录字节决定 `provenance.catalogSourceSha256`。对保存的目录应用当前 profile 的启用覆盖后，以 `JSON.stringify(catalog, null, 2) + '\n'` 的 UTF-8 字节计算 `catalogEffectiveSha256`。单模型的 `effectiveSha256` 使用同一序列化规则，输入是模型、绑定与预设快照；`provenance` 和按需附加的地表定义 `surfacePresets` 均是响应附属字段。导入版本的 `sourceSha256` 取该版本在初装文件中的快照摘要；后来从资产服务纳入的模型以发布 GLB 的 SHA-256 标识来源。修改预设或绑定后的当前修订可从管理目录和导出接口读取。

## 植被编辑器词表

`editor-v1.json` 固定旧工作台的 20 种物种、各自的字段描述、空白预设和可选表面着色器。物种及字段来自旧实例的 `seedthree/species` 和 `seedthree/schema/:key`，包含旧服务对 LOD 最大值的修订。表面预设来自旧实例的 `shaders` 读取接口，保留材质类型和配置。空白预设直接取自旧工作台使用的 `DEFAULT_SEEDTHREE_PRESET_CONFIG`，树形和 LOD 的覆盖字典均为空。

以下命令在本仓执行。第二个参数指向旧仓源码，复现此版本时使用提交 `febf821b4fd16f0f3168cd770b911662d2f5b6cc` 并连接相应的本地旧实例。先导出副本，再比较结果。

```sh
node scripts/tools/export-vegetation-vocabulary.mjs http://127.0.0.1:3080 /path/to/tunnel-view-dsh /tmp/editor-v1.json
cmp /tmp/editor-v1.json fixtures/vegetation/editor-v1.json
```

当前文件 SHA-256 为 `dac98eed594fc3d2a9b2656371843a667e10a2c6385846603d38d00741ea9fb4`。植被插件的受保护接口 `GET /twin/api/vegetation/vocabulary` 提供此文件，普通编辑无需加载 Three 或渲染插件。
