#!/usr/bin/env node
// 隔离实包回归入口：预检 → 打包 → 装配 → 启动宿主 → 执行用例 → 回收 → 报告。
// 用法：npm run test:e2e:packed（@packed 全集）或 npm run test:e2e:smoke（@smoke 正向子集），可在 -- 后指定 spec 名。
// 退出码：0 全部通过；1 用例失败；2 运行前提缺项、运行被打断，或打包、装配、隔离、回收出了故障。
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, readdir, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { findBrowser, probeWebGL2 } from './harness/browser.mjs'
import * as sandbox from './harness/dsh-sandbox.mjs'

const modes = {
  packed: { grep: '@packed', scenarios: sandbox.scenarios },
  smoke: { grep: '@smoke', scenarios: ['a'] },
}
// 只读核对的两处调用者目录：沙箱一旦漏写，会先落在这里。
const callerDirs = ['dsh-tunnel-view-data', '.dsh/profiles']
const execute = promisify(execFile)
const cell = text => String(text ?? '').replaceAll('|', '｜').replaceAll('\n', ' ')
const list = items => items.map(item => '- ' + item).join('\n')
const verdict = code => code === 0 ? '通过' : code === 1 ? '用例失败' : '运行故障'

/** 候选提交与工作树状态：tarball 取自工作树，含未提交改动时结果不代表该提交。 */
function candidate() {
  const git = args => execFileSync('git', args, { cwd: sandbox.repoRoot, encoding: 'utf8' }).trim()
  return {
    commit: git(['rev-parse', 'HEAD']), branch: git(['rev-parse', '--abbrev-ref', 'HEAD']),
    changes: git(['status', '--porcelain']).split('\n').filter(Boolean),
  }
}

/** 逐项核对运行前提；每项留下实际取值，缺项单独列出。 */
async function preflight(run) {
  const env = { ...process.env, DSH_HOME: join(run.root, 'dsh-home') }
  const command = async (file, args) =>
    execute(file, args, { cwd: sandbox.repoRoot, env }).then(({ stdout }) => stdout.trim(), () => null)
  const dsh = await command('dsh', ['--version']), tar = (await command('tar', ['--version']))?.split('\n')[0]
  let playwright = null
  // 以能否加载为准：没装或装得不完整都算缺项目依赖。
  if (await import('playwright').then(() => true, () => false)) {
    const entry = createRequire(import.meta.url).resolve('playwright')
    playwright = JSON.parse(readFileSync(join(dirname(entry), 'package.json'), 'utf8')).version
  }
  // 浏览器与 WebGL2 都要靠 Playwright 才能检查；缺项目依赖时这两项记为未检查，不算缺项。
  const unchecked = playwright ? null : '缺项目依赖，未检查'
  const found = playwright ? findBrowser() : null
  const webgl = found ? await probeWebGL2(found.executablePath).catch(error => ({ error: error.message.split('\n')[0] })) : null
  const checks = [
    ['Node 24 及以上', Number(process.versions.node.split('.')[0]) >= 24, process.versions.node],
    ['项目依赖', Boolean(playwright), playwright && `playwright ${playwright}`],
    ['DSH CLI', Boolean(dsh), dsh],
    ['tar', Boolean(tar), tar],
    ['浏览器', Boolean(unchecked) || Boolean(found), unchecked ?? (found && `${found.source}：${found.executablePath}`)],
    ['WebGL2', Boolean(unchecked) || webgl?.webgl2 === true,
      unchecked ?? (webgl && (webgl.webgl2 ? `${webgl.version}，${webgl.renderer}` : webgl.error ?? '无法创建 WebGL2 上下文'))],
  ]
  return {
    environment: Object.fromEntries(checks.map(([name, , detail]) => [name, detail])),
    missing: checks.filter(([, ok]) => !ok).map(([name]) => name),
  }
}

/** 调用者目录的只读摘要：逐个文件记相对路径、大小与修改时间，再对整份清单取哈希。 */
async function digest(relative) {
  const root = join(homedir(), relative)
  if (!existsSync(root)) return { path: root, entries: [] }
  const entries = []
  const walk = async (dir, prefix) => {
    const children = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    for (const entry of children) {
      const file = join(dir, entry.name), name = prefix + entry.name
      if (entry.isDirectory()) await walk(file, name + '/')
      // 符号链接只记目标：目标可能已不存在，跟随它会报错。
      else if (entry.isSymbolicLink()) entries.push(`${name}\tlink\t${await readlink(file)}`)
      else {
        const info = await stat(file)
        entries.push(`${name}\t${info.size}\t${info.mtimeMs}`)
      }
    }
  }
  await walk(root, '')
  return { path: root, entries }
}

const summary = ({ path, entries }) =>
  ({ path, files: entries.length, sha256: createHash('sha256').update(entries.join('\n')).digest('hex') })

let runner

/** 执行 Playwright，输出同时落到日志；临时目录指向本轮临时根，浏览器用户目录随之落在那里。 */
function runTests(state, log) {
  const cli = join(dirname(createRequire(import.meta.url).resolve('playwright')), 'cli.js')
  return new Promise(resolve => {
    const output = createWriteStream(log)
    const args = [cli, 'test', '--config', join(sandbox.repoRoot, 'e2e', 'playwright.config.mjs'), '--grep', state.grep]
    args.push(...state.specs.map(spec => spec + '\\.spec\\.mjs$'))
    const child = spawn(process.execPath, args,
      { cwd: sandbox.repoRoot, env: { ...process.env, E2E_RUN: join(state.root, 'state.json'), TMPDIR: join(state.root, 'tmp') },
        stdio: ['ignore', 'pipe', 'pipe'] })
    runner = child
    const tee = chunk => { output.write(chunk); process.stdout.write(chunk) }
    child.stdout.on('data', tee)
    child.stderr.on('data', tee)
    child.on('error', error => { tee(String(error)); output.end(() => resolve(-1)) })
    child.on('close', code => output.end(() => resolve(code)))
  })
}

/** 可读版报告：结论、运行前提、用例表、沙箱与隔离取证的位置。 */
function render(report) {
  const tests = report.tests?.tests ?? []
  const selected = tests.filter(test => test.selected)
  const passed = selected.filter(test => test.status === 'passed').length
  const hosts = Object.values(report.sandbox.hosts)
  const isolation = callerDirs.map(dir => {
    const item = report.isolation[dir]
    return `- \`${dir}\`：${!item ? '未核对' : item.unchanged
      ? `前后摘要一致（${item.after.files} 个文件，sha256 ${item.after.sha256.slice(0, 16)}…）`
      : `运行期间有变动：新增或修改 ${item.changed.length} 个，移除 ${item.removed.length} 个，清单见 report.json 的 isolation`}`
  })
  return `# 隔离实包回归报告：${report.runId}

- 结论：**${report.exitCode == null ? '未完成' : verdict(report.exitCode)}**（退出码 ${report.exitCode ?? '未完成'}）
- 模式：${report.mode}（${report.grep}）
- 文件筛选：${report.specs.length ? report.specs.join('、') : '全部'}
- 候选：${report.candidate ? `${report.candidate.commit}${report.candidate.branch ? `（${report.candidate.branch}）` : ''}；${
    report.candidate.changes.length ? `工作树含 ${report.candidate.changes.length} 处未提交改动，结果不代表该提交` : '工作树干净'}` : '未能读取，见「故障」'}

## 运行前提

${list(Object.entries(report.environment).map(([name, detail]) => `${name}：${detail ?? '缺失'}`))}

## 用例

所选 ${selected.length} 个：通过 ${passed}，其余 ${selected.length - passed}。

| 文件 | 用例 | 结果 | 耗时（ms） | 证据 |
| --- | --- | --- | --- | --- |
${tests.map(test => `| ${test.file} | ${cell(test.title)} | ${test.selected ? test.status ?? '未执行' : '未选'} | ${test.durationMs ?? ''} | ${(test.evidence ?? []).map(path => `\`${path}\``).join('<br>')} |`).join('\n')}

${selected.filter(test => test.errors?.length).map(test => `- ${test.title}\n${list(test.errors.map(error => '  ' + cell(error)))}`).join('\n')}
## 沙箱

- 临时根：${report.sandbox.root}（${report.sandbox.reclaimed?.rootRemoved ? '已回收' : '未确认回收'}）
- 打包：${Object.entries(report.sandbox.tarballs ?? {}).map(([name, file]) => `${name} ${file.file}，${file.bytes} 字节，sha256 ${file.sha256}`).join('；') || '未完成'}
- 安装并启动：${hosts.length ? hosts.map(host => `${host.profile} ${host.origin}，就绪 ${host.readyMs} ms`).join('；') : '未完成'}
- 回收：${hosts.length ? hosts.map(host => `${host.profile} ${host.reclaim?.exitCode ?? `被 ${host.reclaim?.exitSignal} 结束`}，进程组清空 ${host.reclaim?.groupGone}，句柄关闭 ${host.reclaim?.closed}，端口释放 ${host.reclaim?.portReleased}`).join('；') : '无宿主'}
- 命令与日志：report.json 的 \`sandbox.steps\` 记录每条命令的工作目录、退出码、耗时与完整输出；\`hosts/\` 是各宿主的装配补丁与日志；\`tests.log\` 是用例输出。

## 隔离核对

${isolation.join('\n')}

## 故障

${report.failures.length ? list(report.failures) : '无'}
`
}

async function main() {
  const [mode, ...specs] = process.argv.slice(2)
  if (!Object.hasOwn(modes, mode)) {
    console.error('用法：npm run test:e2e:packed 或 npm run test:e2e:smoke，可在 -- 后传入 spec 名（如 03-environment-presets）')
    return 2
  }
  const invalid = specs.find(spec => !/^[a-z0-9-]+$/.test(spec) ||
    !existsSync(join(sandbox.repoRoot, 'e2e', 'specs', spec + '.spec.mjs')))
  if (invalid !== undefined) {
    console.error('找不到 E2E 用例文件：' + invalid)
    return 2
  }
  const { grep, scenarios } = modes[mode]
  const includeDialogue = !specs.length || specs.includes('11-dialogue-workbench')
  const includeDictionaries = !specs.length || specs.includes('12-dictionaries')
  const includeViewport = !specs.length || specs.includes('13-viewport-interaction')
  const runId = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z-' + mode
  const artifacts = join(sandbox.repoRoot, 'e2e', 'artifacts', runId)
  await mkdir(dirname(artifacts), { recursive: true })
  await mkdir(artifacts) // 同名目录已存在时直接失败，不覆盖上一轮的证据
  const run = await sandbox.createRun(runId, artifacts)
  const report = {
    protocol: 'dsh-tunnel-view-e2e-report-v1', runId, mode, grep, specs, startedAt: new Date().toISOString(),
    candidate: null, environment: {}, missing: [],
    sandbox: { root: run.root, tarballs: null, steps: run.steps, hosts: run.hosts, reclaimed: null },
    tests: null, isolation: {}, failures: [], exitCode: null,
  }
  console.log(`本轮 ${runId}：模式 ${mode}（${grep}），证据目录 ${artifacts}`)

  let before = null
  let dialogueRunner
  /** 停宿主、回收临时根、核对调用者目录：主流程收尾时执行一次，这时在途的命令都已结束，没有谁再往临时根里写。 */
  const teardown = async () => {
    await dialogueRunner?.close().catch(error => report.failures.push(`停止会话运行器失败：${error.message}`))
    for (const scenario of Object.keys(run.hosts)) {
      await sandbox.stop(run, scenario).catch(error => report.failures.push(`停止 ${scenario} 的宿主失败：${error.message}`))
    }
    report.sandbox.reclaimed = await sandbox.reclaim(run).then(rootRemoved => ({ rootRemoved }),
      error => ({ rootRemoved: false, error: error.message }))
    // 只核对启动过的宿主：没轮到启动的场景只有装配，没有进程可回收。
    for (const host of Object.values(run.hosts).filter(host => host.pid)) {
      const reclaim = host.reclaim
      if (!reclaim?.groupGone || !reclaim.closed || reclaim.listeners?.length || !reclaim.portReleased) {
        report.failures.push(`${host.profile} 的宿主未回收干净：${JSON.stringify(reclaim)}`)
      }
    }
    if (!report.sandbox.reclaimed.rootRemoved) report.failures.push(`临时根未回收：${JSON.stringify(report.sandbox.reclaimed)}`)
    // 从预检启动前起核对调用者目录。
    for (const [index, dir] of (before ? callerDirs : []).entries()) {
      const after = await digest(dir).catch(error => { report.failures.push(`核对调用者目录 ${dir} 失败：${error.message}`); return null })
      if (!after) continue
      report.isolation[dir] = {
        unchanged: before[index].entries.join('\n') === after.entries.join('\n'),
        changed: after.entries.filter(line => !before[index].entries.includes(line)),
        removed: before[index].entries.filter(line => !after.entries.includes(line)),
        before: summary(before[index]), after: summary(after),
      }
      if (!report.isolation[dir].unchanged) report.failures.push(`调用者目录 ${dir} 在运行期间有变动，清单见 isolation`)
    }
  }

  /** 写下报告并返回退出码；同步写，强制结束的路径也经这里留证。 */
  const finish = () => {
    const selected = (report.tests?.tests ?? []).filter(test => test.selected)
    report.finishedAt = new Date().toISOString()
    report.exitCode = report.failures.length ? 2
      : report.tests?.status !== 'passed' || selected.some(test => test.status !== 'passed') ? 1 : 0
    writeFileSync(join(artifacts, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    writeFileSync(join(artifacts, 'report.md'), render(report))
    console.log(`\n结论：${verdict(report.exitCode)}；所选 ${selected.length} 个用例，故障 ${report.failures.length} 项。报告：${join(artifacts, 'report.md')}`)
    return report.exitCode
  }

  // 第一次信号只登记：在途的命令被强杀，用例进程被叫停，各阶段随即收手，回收留给主流程收尾。
  // 清理途中再收到信号就不再等待：强杀宿主与用例进程，同步清掉临时根并留下报告。
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
    if (run.abort.signal.aborted) {
      runner?.kill('SIGKILL')
      for (const host of Object.values(run.hosts).filter(host => host.pid)) {
        try { process.kill(-host.pid, 'SIGKILL') } catch { /* 已退出 */ }
      }
      report.failures.push(`清理途中再次收到 ${signal}：已强制终止宿主，没有做隔离核对`)
      rmSync(run.root, { recursive: true, force: true })
      report.sandbox.reclaimed = { rootRemoved: !existsSync(run.root), forced: true }
      process.exit(finish())
    }
    run.abort.abort(signal)
    report.failures.push(`运行被 ${signal} 打断`)
    console.error(`\n收到 ${signal}，回收本轮宿主与临时根。`)
    runner?.kill('SIGINT')
  })

  try {
    report.candidate = candidate()
    before = await Promise.all(callerDirs.map(digest))
    Object.assign(report, await preflight(run))
    for (const name of report.missing) report.failures.push(`运行前提缺项：${name}`)
    if (report.candidate.changes.length) {
      console.warn(`注意：工作树有 ${report.candidate.changes.length} 处未提交改动，结果不代表提交 ${report.candidate.commit}`)
    }
    if (!report.failures.length) {
      const tarballs = await sandbox.pack(run)
      report.sandbox.tarballs = tarballs
      for (const scenario of scenarios) await sandbox.install(run, scenario, tarballs)
      if (includeViewport) await sandbox.install(run, sandbox.viewportDefaultScenario, tarballs)
      for (const scenario of scenarios) {
        const host = await sandbox.start(run, scenario)
        console.log(`宿主 ${host.profile} 就绪：${host.origin}（${host.readyMs} ms）`)
      }
      if (includeViewport) {
        const host = await sandbox.start(run, sandbox.viewportDefaultScenario)
        console.log(`宿主 ${host.profile} 就绪：${host.origin}（${host.readyMs} ms）`)
      }
      if (includeDialogue) {
        const { startDialogueRunner } = await import('./harness/dialogue-runner.mjs')
        dialogueRunner = await startDialogueRunner(run, tarballs, findBrowser().executablePath)
        console.log(`会话运行器 ${dialogueRunner.environment.profile} 就绪`)
        await sandbox.install(run, 'dialogue-workbench', tarballs, { runnerUrl: dialogueRunner.url,
          profile: dialogueRunner.environment.profile, seed: dialogueRunner.environment.seed, testLifecycle: true })
        await sandbox.install(run, 'dialogue-empty', tarballs)
        for (const scenario of ['dialogue-workbench', 'dialogue-empty']) {
          const host = await sandbox.start(run, scenario)
          console.log(`宿主 ${host.profile} 就绪：${host.origin}（${host.readyMs} ms）`)
        }
      }
      if (includeDictionaries) {
        await sandbox.install(run, sandbox.dictionariesScenario, tarballs)
        const host = await sandbox.start(run, sandbox.dictionariesScenario)
        console.log(`宿主 ${host.profile} 就绪：${host.origin}（${host.readyMs} ms）`)
      }
      const state = { runId, mode, grep, specs, repoRoot: sandbox.repoRoot, root: run.root, artifacts, candidate: report.candidate,
        environment: report.environment, tarballs, hosts: run.hosts }
      await writeFile(join(run.root, 'state.json'), JSON.stringify(state))
      sandbox.check(run, '执行用例')
      const code = await runTests(state, join(artifacts, 'tests.log'))
      report.tests = await readFile(join(artifacts, 'tests.json'), 'utf8').then(JSON.parse, () => null)
      // 附件已复制进证据目录；用例没跑完时保留原始输出目录。
      if (!['passed', 'failed'].includes(report.tests?.status)) {
        report.failures.push(`用例没有跑完（Playwright 退出码 ${code}，记录状态 ${report.tests?.status ?? '无'}），输出见 tests.log`)
      } else await rm(join(artifacts, 'test-results'), { recursive: true, force: true })
    }
  } catch (error) {
    report.failures.push(String(error.stack ?? error).split('\n').slice(0, 8).join('\n'))
  } finally {
    await teardown().catch(error => { report.failures.push(`回收失败：${error.message}`) })
  }
  return finish()
}

process.exitCode = await main().catch(error => {
  console.error(error)
  return 2
})
