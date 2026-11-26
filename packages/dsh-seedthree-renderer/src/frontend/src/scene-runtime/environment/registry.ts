/**
 * 本格环境运行注册面（§4.1「新增按 gl 键控的运行注册面」）。
 *
 * `getSceneEnvironment(renderer)` 供 `onBeforeRender`、烘焙和逐帧回调取**当前结果**
 * （React 外读面：材质/烘焙路径没有 hooks）；注册以 gl（WebGLRenderer）为键、
 * **注销只清理自己的 gl/scene**：注销闭包带注册令牌，只删除仍指向本次注册的条目，
 * 不关闭/不清空另一格（另一 gl 的注册不受影响；同 gl 换 scene/重注册后旧注销自动失效）。
 *
 * 本模块零 React、零运行时 three 依赖（仅类型导入）；注册值 = `SceneEnvironmentContext`
 * 同源只读状态的引用，不做第二份解析（渲染器只读结果，可变 GPU 状态按 gl/scene 隔离）。
 */
import type { Scene, WebGLRenderer } from 'three'
import type { SeedthreeLightingZone } from '../../shared/types/seedthree-config'
import type { SceneEnvironmentResolved } from '../../shared/types/scene-environment'

interface SceneEnvironmentRuntimeState {
  zone: SeedthreeLightingZone
  resolved: Pick<SceneEnvironmentResolved, 'config'> | null
}

interface SceneEnvironmentRegistryEntry {
  /** 所属 scene（注销守卫维度：只清理自己的 gl/scene） */
  scene: Scene
  /** 同源只读状态（注册方随渲染更新整体替换引用） */
  state: SceneEnvironmentRuntimeState
  /** 注册令牌（每次 register 递增；旧注销不删新条目） */
  token: number
}

const registry = new Map<WebGLRenderer, SceneEnvironmentRegistryEntry>()
let nextToken = 1

/** 注销函数（幂等；仅清理自己的 gl/scene，不波及另一格） */
export type SceneEnvironmentUnregister = () => void

/**
 * 登记本格环境结果（SceneEnvironmentLights / 宿主注入点调用）。
 * 同一 gl 重复注册 = 替换当前条目（状态随渲染就地更新）；返回的注销函数只删除
 * **仍指向本次注册**的条目。
 */
export function registerSceneEnvironment(
  renderer: WebGLRenderer,
  scene: Scene,
  state: SceneEnvironmentRuntimeState,
): SceneEnvironmentUnregister {
  const token = nextToken
  nextToken += 1
  registry.set(renderer, { scene, state, token })
  let unregistered = false
  return () => {
    if (unregistered) return
    unregistered = true
    const current = registry.get(renderer)
    // 只清理自己的 gl/scene：条目已被同 gl 的新注册/新 scene 替换 ⇒ 不动它
    if (current && current.token === token) registry.delete(renderer)
  }
}

/**
 * 取该 renderer（gl）当前本格环境结果；未登记 ⇒ null（调用方按「无本格结果」处理，
 * 禁止回落其它格/全局旧环境）。
 */
export function getSceneEnvironment(renderer: WebGLRenderer): SceneEnvironmentRuntimeState | null {
  return registry.get(renderer)?.state ?? null
}

/** 测试隔离：清空全部注册（仅测试用；生产注销走 register 返回的闭包） */
export function __resetSceneEnvironmentRegistryForTest(): void {
  registry.clear()
}
