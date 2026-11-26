export const seedThreeRenderer = 'seedThreeRenderer'

export const apiMajor = 1

export interface SeedThreeRendererDescription {
  apiMajor: typeof apiMajor
  version: string
  moduleUrl: string
  textureRoot: string
}

export interface SeedThreeRendererService {
  describe(): SeedThreeRendererDescription
}
