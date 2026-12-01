import type { CardProps } from 'antd'

/**
 * 前端类型检查（`tsconfig.frontend.json`）所需的环境声明，不参与运行时构建。
 *
 * 仓库未安装 `@types/react`、`@types/react-dom`，React 及其 JSX 命名空间没有类型；
 * 这里只补足让 `tsc --noEmit` 能继续检查组件 props 的最小集合。
 */
declare global {
  namespace JSX {
    /** 未装 `@types/react` 时无法区分组件，标签类型不设限。 */
    type ElementType = any
    interface Element {}
    interface ElementClass {
      render: any
    }
    interface ElementAttributesProperty {
      props: {}
    }
    interface ElementChildrenAttribute {
      children: {}
    }
    /** `key` 由 React 运行时消费，不属于组件 props。 */
    interface IntrinsicAttributes {
      key?: string | number | bigint | null
    }
    interface IntrinsicElements {
      [elemName: string]: any
    }
  }

  interface ImportMeta {
    /** 由构建脚本的 esbuild `define` 注入，见 scripts/build/build-management.mjs。 */
    env: { VITE_API_BASE?: string }
  }
}

/**
 * antd 把 Card 声明为 `interface CardInterface extends typeof InternalCard`。
 * 缺少 `@types/react` 时父类型退化为 any，接口因此没有调用签名，JSX 用法会报 TS2604。
 */
declare module 'antd/es/card/index' {
  interface CardInterface {
    (props: CardProps): unknown
  }
}
