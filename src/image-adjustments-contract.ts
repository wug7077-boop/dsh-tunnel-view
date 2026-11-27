export const imageAdjustmentsService = 'tunnelImageAdjustments'
export const imageAdjustmentsPath = '/twin/api/image-adjustments'

export interface ImageAdjustments {
  smaa: boolean
  bloom: boolean
}

export interface ImageAdjustmentsSnapshot {
  revision: number
  containers: (ImageAdjustments & { id: string; name: string })[]
}

export interface ImageAdjustmentsService {
  read(): Promise<ImageAdjustmentsSnapshot>
}

// 图像调整插件提供；正式大屏按需读取，未装配时为 undefined。
declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelImageAdjustments: ImageAdjustmentsService
  }
}
