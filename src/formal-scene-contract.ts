export const formalContainerDirectoryService = 'tunnelFormalContainerDirectory'

/** 正式场景目录里对外可见的一个容器。 */
export interface FormalContainer {
  id: string
  name: string
}

/** 正式场景插件发布的只读容器目录；依赖它的插件经此取容器，不读取正式场景的目录文件。 */
export interface FormalContainerDirectoryService {
  containers: readonly FormalContainer[]
}

// 正式场景插件提供；图像调整等消费方按需读取，未装配时为 undefined。
declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelFormalContainerDirectory: FormalContainerDirectoryService
  }
}
