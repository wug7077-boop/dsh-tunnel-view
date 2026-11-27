// 运行上下文：运行器在启动 Playwright 前写下本轮状态，用例只从这里取得宿主地址、tarball 与证据目录。
import { readFileSync } from 'node:fs'

export function runContext() {
  if (!process.env.E2E_RUN) throw new Error('缺少 E2E_RUN：请经 npm run test:e2e:packed 或 npm run test:e2e:smoke 运行。')
  return JSON.parse(readFileSync(process.env.E2E_RUN, 'utf8'))
}
