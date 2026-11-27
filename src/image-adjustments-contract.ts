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
