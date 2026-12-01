import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findBrowser, probeWebGL2 } from './harness/browser.mjs'
import * as sandbox from './harness/dsh-sandbox.mjs'

async function readSceneSnapshot(file) {
  const snapshot = JSON.parse(await readFile(file, 'utf8'))
  const { seed, entries } = snapshot ?? {}
  if (typeof seed !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(seed) ||
      !Array.isArray(entries) || !entries.length || entries.some(entry =>
        !entry || typeof entry.id !== 'string' || !entry.id || typeof entry.name !== 'string' || !entry.name) ||
      new Set(entries.map(entry => entry.id)).size !== entries.length) {
    throw new Error('场景快照须提供种子标识和不重复的 Cordis 业务插件条目。')
  }
  return { seed, entries }
}

async function main() {
  const [flag, value, ...rest] = process.argv.slice(2)
  if (flag !== '--port' || !/^\d+$/.test(value ?? '') || Number(value) > 65_535 ||
      (rest.length && (rest.length !== 2 || rest[0] !== '--scene-snapshot' || !rest[1]))) {
    throw new Error('用法：npm run dialogue:runner -- --port 17864 [--scene-snapshot <快照清单.json>]')
  }
  const sceneSnapshot = rest.length ? await readSceneSnapshot(rest[1]) : undefined
  const browser = findBrowser()
  if (!browser || !(await probeWebGL2(browser.executablePath)).webgl2) {
    throw new Error('隔离运行器需要可创建 WebGL2 上下文的 Chromium。')
  }
  const { startDialogueRunner } = await import('./harness/dialogue-runner.mjs')
  const artifacts = await mkdtemp(join(tmpdir(), 'dsh-dialogue-runner-'))
  const run = await sandbox.createRun('dialogue-runner', artifacts)
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => run.abort.abort(signal))
  let runner
  let clean = false
  try {
    runner = await startDialogueRunner(run, await sandbox.pack(run), browser.executablePath, Number(value), sceneSnapshot)
    console.log(JSON.stringify({ runnerUrl: runner.url, ...runner.environment }))
    if (!run.abort.signal.aborted) await new Promise(resolve => run.abort.signal.addEventListener('abort', resolve, { once: true }))
    clean = true
  } catch (error) {
    if (!run.abort.signal.aborted) throw error
  } finally {
    try {
      await runner?.close()
      await sandbox.stop(run, sandbox.dialogueRunnerScenario)
      const host = run.hosts[sandbox.dialogueRunnerScenario]
      const removed = await sandbox.reclaim(run)
      if (!removed || (host?.pid && (!host.reclaim?.closed || !host.reclaim.groupGone || !host.reclaim.portReleased))) {
        throw new Error('隔离运行器未完全回收。')
      }
    } catch (error) {
      clean = false
      throw error
    } finally {
      if (clean) await rm(artifacts, { recursive: true, force: true })
      else console.error(`诊断目录 ${artifacts}`)
    }
  }
}

await main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
