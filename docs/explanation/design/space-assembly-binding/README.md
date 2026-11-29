# 空间管理与装配管理设计

本文说明空间归属与业务绑定的职责、两页原型入口以及同尺寸验收方法。

## 对象关系和业务绑定

空间管理维护单体、线路和段的层级，以及摆放实例的归属与定位。一个摆放最多归属一个段，也能在所属线路和单体的递归装配视图中查看。待归属摆放可从空间管理进入归属与定位表单。

装配管理按对象类型与 ID 读取空间关系。每个空间节点或摆放最多绑定一个业务实例，每个业务实例最多绑定一个空间对象。业务实例维护类型、状态和资料。摆放改段后仍使用原摆放 ID，资料始终按原业务实例查阅。已解除绑定的实例也可以在业务实例目录中打开。

普通模型的每个摆放可独立定型。例如，同一个标牌模型的两处摆放可分别定为疏散指示牌和限速标志，只能绑定同类型的业务实例。元模型摆放沿用元模型类型和原实例编号。定型与空间编辑分别校验各自的修订号。

## 两页 Open Design 底稿

- 空间管理展示空间树、摆放列表和绑定摘要，可演示改段及前往装配详情。 [空间管理原型](space-management.html) · [生成清单](space-management.html.artifact.json)
- 装配管理展示直属成员、递归摆放和业务资料，可演示定型、同类型绑定及返回空间表单。 [装配管理原型](assembly-management.html) · [生成清单](assembly-management.html.artifact.json)

原型使用合成数据，可直接打开 HTML。把 HTML、CSS 和交互脚本保存在同一目录。原始材料由 Open Design 的 `frontend-design` 生成。 [定版方案与原始材料](https://github.com/wug7077-boop/dsh-tunnel-view/blob/3868de46c5f2689cf8984e30d6ff8fba74f08a32/.scratch/assembly-space-business-binding/spec.md)

## 实包对照

在包含空间联动和摆放定型的候选上，将 `TUNNEL_OPEN_DESIGN_BINDING_DIR` 指向本目录，复跑相关浏览器用例。验收核对 1440×1000 和 390×844 的两页布局，并检查 320×844 的空间树与列表。 [验收命令与用例](../../../../e2e/README.md) · [交付工单 #39](https://github.com/wug7077-boop/dsh-tunnel-view/issues/39)

```sh
TUNNEL_OPEN_DESIGN_BINDING_DIR="$PWD/docs/explanation/design/space-assembly-binding" \
  npm run test:e2e:smoke -- 08-assembly-management 10-assembly-business-binding
```
