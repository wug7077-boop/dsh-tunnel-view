// 读取 tarball：装配用例据此核对本次打包的产物，不依赖源码树或已安装目录。
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** 条目清单，形如 package/dist/index.js。 */
export async function listTarball(file) {
  const { stdout } = await run('tar', ['-tzf', file], { maxBuffer: 16 * 1024 * 1024 })
  return stdout.split('\n').filter(Boolean)
}

/** 取出一个条目的原始字节；条目不存在时 tar 以非零退出，错误原样抛出。 */
export async function readTarEntry(file, entry) {
  const { stdout } = await run('tar', ['-xOzf', file, entry], { encoding: 'buffer', maxBuffer: 512 * 1024 * 1024 })
  return stdout
}
