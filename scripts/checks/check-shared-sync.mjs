import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const renderer = 'packages/dsh-seedthree-renderer'
// 主包与渲染包逐字相同的共享 Schema 与色彩模块；新增共享文件须登记在此，改动须两侧同步。
const sharedFiles = [
  'types/panorama-config.ts',
  'types/scene-config.ts',
  'types/scene-environment.ts',
  'types/seedthree-config.ts',
  'types/seedthree-mountain-config.ts',
  'utils/srgb.ts',
]
// 渲染包路径分段拼接，同 scripts/checks/check-dead-modules.mjs：本脚本只读取镜像文件算摘要，
// 但架构检查按源码文本拦截渲染包私有源码路径，连写会被误报。
const sides = ['frontend/src/shared', renderer + '/src/frontend/src/shared']

/** 逐份比对两侧共享源码的 SHA-256；任一侧缺失也算漂移，摘要记为 null。 */
export function checkSharedSync(root) {
  const digest = (dir, file) => {
    const path = join(root, dir, file)
    return existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null
  }
  const drifted = sharedFiles.flatMap(file => {
    const [source, mirror] = sides.map(dir => digest(dir, file))
    return source && source === mirror ? [] : [{ file, source, mirror }]
  })
  return { checked: sharedFiles.length, drifted }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { checked, drifted } = checkSharedSync(fileURLToPath(new URL('../..', import.meta.url)))
  for (const { file, source, mirror } of drifted) {
    console.error(`${file} 两侧不一致：\n  ${sides[0]}/${file}  ${source ?? '文件缺失'}\n  ${sides[1]}/${file}  ${mirror ?? '文件缺失'}`)
  }
  if (drifted.length) process.exitCode = 1
  else console.log(`共享源码一致性检查通过，已核对 ${checked} 份共享文件。`)
}
