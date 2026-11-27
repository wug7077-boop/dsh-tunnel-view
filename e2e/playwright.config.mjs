// 隔离实包用例的运行配置：串行执行、只连本轮宿主，证据落进运行器指定的目录。
import { join } from 'node:path'
import { defineConfig } from 'playwright/test'
import { findBrowser, launchArgs } from './harness/browser.mjs'
import { runContext } from './harness/run-context.mjs'

const context = runContext()
const browser = findBrowser()

export default defineConfig({
  testDir: './specs',
  // 用例共用同一个宿主里的数据，按文件顺序串行执行。
  workers: 1,
  fullyParallel: false,
  timeout: 120_000,
  // 默认执行 @packed 全集；冒烟入口经 --grep @smoke 改选正向子集。
  grep: /@packed/,
  outputDir: join(context.artifacts, 'test-results'),
  reporter: [['list'], ['./harness/reporter.mjs']],
  use: {
    baseURL: context.hosts.a.origin,
    headless: true,
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    launchOptions: { executablePath: browser?.executablePath, args: launchArgs },
  },
})
