// 隔离实包沙箱：从候选检出打出两份 tarball，经 `dsh plugin add` 装进本轮临时 DSH_HOME，启动宿主并回收。
// 临时根、profile、数据目录与端口按轮现场分配；除临时根外不写调用者的任何目录。
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { call, leftLine, line, tunnel, writeSeed, writeViewportSeed } from './seed-minimal.mjs'

export const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const rendererPackage = 'packages/dsh-seedthree-renderer'
// 重复挂载由主插件入口的守卫报出，宿主随后把这一条目标记为未激活。
export const guardMessage = '资产与空间插件已在当前作用域装配，请勿重复挂载。'
export const guardEntry = 'tunnel-core (dsh-tunnel-view)'
// ready-http 等页面接口可访问；guard-fail 另要求重复挂载守卫报错、冲突项未激活。
// legacy 只挂旧组合入口（不含线路域）；其余为显式条目，C 让主插件保留资产模块后再另挂独立资产。
const assemblies = {
  a: { profile: 'e2e-a', mode: 'ready-http', chat: true },
  b: { profile: 'e2e-b', mode: 'ready-http', legacy: true },
  'c-core-first': { profile: 'e2e-c-core-first', mode: 'guard-fail' },
  'c-assets-first': { profile: 'e2e-c-assets-first', mode: 'guard-fail', assetsFirst: true },
}
export const scenarios = Object.keys(assemblies)
export const dialogueRunnerScenario = 'dialogue-runner'
const dialogueAssemblies = {
  [dialogueRunnerScenario]: { profile: 'e2e-dialogue-runner', chat: true, minimal: true, mode: 'ready-http' },
  'dialogue-workbench': { profile: 'e2e-dialogue-workbench', chat: true, minimal: true, workbench: true, mode: 'ready-http' },
  'dialogue-empty': { profile: 'e2e-dialogue-empty', workbench: true, empty: true, mode: 'ready-http' },
}
// 仅装配数据字典的宿主：没有资产与线路域，核对独立装配与原型对照；与资产联动的用例在 A 上执行。
export const dictionariesScenario = 'dictionaries-standalone'
export const viewportDefaultScenario = 'viewport-default'
const standaloneAssemblies = {
  [dictionariesScenario]: { profile: 'e2e-dictionaries-standalone', dictionariesOnly: true, mode: 'ready-http' },
  [viewportDefaultScenario]: { profile: 'e2e-viewport-default', mode: 'ready-http', chat: true, defaultBundle: true },
}
const assemblyOf = scenario => assemblies[scenario] ?? dialogueAssemblies[scenario] ?? standaloneAssemblies[scenario]
// 宿主子进程句柄与退出状态不能写进报告，按场景另行持有。
const processes = new Map()

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(predicate, timeoutMs, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(intervalMs)
  }
  return Boolean(await predicate())
}

/** 建立本轮临时根：tarball、pnpm 存储、DSH_HOME、数据目录、日志与子进程临时目录都在其下。 */
export async function createRun(runId, artifacts) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tunnel-view-e2e-'))
  for (const name of ['tmp', 'cache', 'npm-cache', 'logs', 'run']) await mkdir(join(root, name))
  return { runId, root, artifacts, steps: [], hosts: {}, abort: new AbortController() }
}

/** 本轮被打断（收到信号）时返回要抛的错，`what` 说明是哪一步没有做完。 */
const interruption = (run, what) =>
  run.abort.signal.aborted ? new Error(`${what}：运行被 ${run.abort.signal.reason} 打断`) : null

/** 各阶段的入口与等待循环里核对：打断后不再启动新的命令或宿主，由主流程去回收。 */
export function check(run, what) {
  const error = interruption(run, what)
  if (error) throw error
}

/** 子进程环境：DSH_HOME、临时目录与 npm、pnpm 的缓存和日志都指向本轮临时根。 */
const childEnv = (run, scenario) => ({
  ...process.env,
  // DSH 会话、工作区和设置属于 home；仅切换 profile 会让多个宿主共用这些状态。
  DSH_HOME: Object.hasOwn(dialogueAssemblies, scenario) ? join(run.root, 'dialogue-homes', scenario) : join(run.root, 'dsh-home'),
  TMPDIR: join(run.root, 'tmp'), XDG_CACHE_HOME: join(run.root, 'cache'),
  npm_config_cache: join(run.root, 'npm-cache'), npm_config_logs_dir: join(run.root, 'logs', 'npm'),
})

/** 运行一条外部命令并留证：命令、工作目录、退出码、耗时与完整输出。
 * 命令自成进程组：本轮被打断时整组强杀，它不会再往临时根里写；被打断的命令以拒绝返回。 */
function exec(run, name, command, args, { cwd = repoRoot, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const signal = run.abort.signal
    const startedAt = Date.now(), output = []
    if (signal.aborted) return reject(interruption(run, name))
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    // 命令结束后摘掉监听：之后它的进程号可能被别的进程占用。
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL') } catch { /* 已退出 */ } }
    signal.addEventListener('abort', kill, { once: true })
    child.stdout.on('data', chunk => output.push(chunk))
    child.stderr.on('data', chunk => output.push(chunk))
    let settled = false
    const finish = exitCode => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', kill)
      const step = { name, command: [command, ...args].join(' '), cwd, startedAt, durationMs: Date.now() - startedAt,
        exitCode, output: Buffer.concat(output).toString() }
      run.steps.push(step)
      const error = interruption(run, name)
      if (error) reject(error); else resolve(step)
    }
    // 输出列表里只能放 Buffer：错误监听器若在这里抛出，异常不会成为未捕获异常，这条命令的 promise 永远了结不了。
    child.on('error', error => { output.push(Buffer.from(error.message + '\n')); finish(-1) })
    child.on('close', (code, exitSignal) => finish(code ?? exitSignal))
  })
}

async function sha256(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

/** 从候选检出打出主包与渲染包；npm pack 的 prepack 会先完成构建。 */
export async function pack(run) {
  const destination = join(run.root, 'pack'), env = childEnv(run)
  await mkdir(destination, { recursive: true })
  const steps = {
    main: await exec(run, '打包主包', 'npm', ['pack', '--pack-destination', destination], { env }),
    renderer: await exec(run, '打包渲染包', 'npm', ['pack', '--pack-destination', destination],
      { cwd: join(repoRoot, rendererPackage), env }),
  }
  const tarballs = {}
  for (const [name, step] of Object.entries(steps)) {
    if (step.exitCode !== 0) throw new Error(`${step.name}失败（退出码 ${step.exitCode}）`)
    const { name: id, version } = JSON.parse(await readFile(join(step.cwd, 'package.json'), 'utf8'))
    const file = `${id}-${version}.tgz`, path = join(destination, file)
    tarballs[name] = { file, path, bytes: (await stat(path)).size, sha256: await sha256(path) }
  }
  return tarballs
}

function entries(scenario, host, port) {
  if (host.sceneSnapshot) return host.sceneSnapshot.entries
  const { legacy, assetsFirst, mode, chat, minimal, workbench, empty, dictionariesOnly } = assemblyOf(scenario)
  const { seed, workbenchConfig, testLifecycle, dictionariesConfig } = host
  if (scenario === viewportDefaultScenario) return []
  const spaceSeed = { id: tunnel.id, name: tunnel.name, lineIds: [line.tagId, leftLine.tagId] }
  const web = chat ? [] : [
    { id: 'local-web', name: '@deepseek-ai/dsh-host-webserver', config: { host: '127.0.0.1', port } },
  ]
  const workbenchEntry = { id: 'tunnel-dialogue-workbench', name: 'dsh-tunnel-view/dialogue-workbench', config: workbenchConfig }
  const dictionaries = { id: 'tunnel-dictionaries', name: 'dsh-tunnel-view/dictionaries', config: dictionariesConfig }
  if (empty) return [...web, workbenchEntry]
  if (dictionariesOnly) return [...web, dictionaries]
  const stage = { sceneVerification: { baselineFile: seed.baseline, runsDir: seed.runs },
    sceneStage: { catalogFile: seed.stage, editableCatalogFile: seed.stageEditable } }
  if (legacy) return [...web, { id: 'tunnel-legacy-bundle', name: 'dsh-tunnel-view/legacy-bundle',
    config: { management: { dataDir: seed.management, spaceSeed }, formalScene: { stateFile: seed.formalState }, ...stage } }]
  const core = { id: 'tunnel-core', name: 'dsh-tunnel-view', config: {
    modules: mode === 'guard-fail' ? { formal: false } : { assets: false, formal: false },
    lineSnapshotFiles: seed.lines, formalScene: { stateFile: seed.formalState, environmentBindingsFile: seed.formalEnvironment } } }
  const assets = { id: 'tunnel-assets', name: 'dsh-tunnel-view/assets', config: { dataDir: seed.management, spaceSeed } }
  const formal = { id: 'tunnel-formal-scene', name: 'dsh-tunnel-view/formal-scene', config: {
    stateFile: seed.formalState, environmentBindingsFile: seed.formalEnvironment, spaceBindingsFile: seed.formalSpaces } }
  const renderer = { id: 'seedthree-renderer', name: 'dsh-seedthree-renderer' }
  const business = [...web, ...(assetsFirst ? [assets, core] : [core, assets]), formal]
  if (minimal) return [...business, renderer, ...(workbench ? [workbenchEntry] : []),
    ...(testLifecycle ? [{ id: 'dialogue-lifecycle-fixture', name: './dialogue-lifecycle-fixture.mjs' }] : [])]
  return [...business,
    { id: 'tunnel-scene-verification', name: 'dsh-tunnel-view/scene-verification', config: stage },
    { id: 'tunnel-scene-environment', name: 'dsh-tunnel-view/environment', config: {
      catalogFile: seed.environment, editableCatalogFile: seed.environmentEditable, ambienceAssetsDir: seed.audio,
      shadowComparison: true, fogComparison: true, skyComparison: true, appearanceComparison: true,
      ambienceComparison: true, cloudComparison: true, sunTintComparison: true } },
    { id: 'tunnel-vegetation', name: 'dsh-tunnel-view/vegetation', config: { stateFile: seed.vegetation } },
    { id: 'tunnel-image-adjustments', name: 'dsh-tunnel-view/image-adjustments', config: { stateFile: seed.imageAdjustments } },
    // 数据字典排在资产之后装配，核对可选依赖晚于使用方上线时的联动。
    ...(scenario === 'a' ? [{ id: 'tunnel-plugin-manager', name: 'dsh-tunnel-view/plugin-manager' }, dictionaries] : []),
    renderer]
}

/** 经 `dsh plugin add` 把两份 tarball 装进本轮的临时 DSH_HOME，并生成最小种子。 */
export async function install(run, scenario, tarballs, {
  runnerUrl, profile: targetProfile, seed: seedVersion, testLifecycle = false, sceneSnapshot,
} = {}) {
  const { profile, mode, chat, workbench, empty, dictionariesOnly, defaultBundle } = assemblyOf(scenario), env = childEnv(run, scenario)
  if (sceneSnapshot && scenario !== dialogueRunnerScenario) throw new Error('场景快照仅用于对话运行器。')
  const step = await exec(run, `安装 ${profile}`, 'dsh', ['plugin', '--profile', profile, 'add',
    '--store-dir', join(run.root, 'pnpm-store'), tarballs.main.path, tarballs.renderer.path], { env })
  if (step.exitCode !== 0) throw new Error(`${step.name}失败（退出码 ${step.exitCode}）`)
  const profileDir = join(env.DSH_HOME, 'profiles', profile)
  // 默认视口场景保留安装得到的 bundle，其余场景使用显式入口。
  const manifest = join(profileDir, 'package.json'), json = JSON.parse(await readFile(manifest, 'utf8'))
  const dshWeb = chat ? ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] : []
  json.dsh.profile.bundles = defaultBundle ? [...new Set([...dshWeb, ...json.dsh.profile.bundles])] : dshWeb
  await writeFile(manifest, JSON.stringify(json, null, 2) + '\n')
  if (chat) {
    await copyFile(new URL('./assembly-chat-model.mjs', import.meta.url), join(profileDir, 'assembly-chat-model.mjs'))
  }
  if (testLifecycle) {
    await copyFile(new URL('./dialogue-lifecycle-fixture.mjs', import.meta.url), join(profileDir, 'dialogue-lifecycle-fixture.mjs'))
  }
  const dataDir = join(run.root, 'data', scenario)
  const seed = empty || dictionariesOnly || sceneSnapshot ? null : await writeSeed(dataDir, repoRoot)
  const viewportCatalog = defaultBundle ? await writeViewportSeed(seed, repoRoot) : undefined
  // 数据字典的状态文件落在各场景数据目录的根下，不进资产的数据目录。
  if (dictionariesOnly) {
    await mkdir(dataDir, { recursive: true })
    // 模拟旧库中已停用的固定协议项，启动补种保留其启停状态。
    await writeFile(join(dataDir, 'dictionaries.json'), JSON.stringify({
      schemaVersion: 1, nextCategoryId: 3, nextItemId: 3,
      categories: [
        { id: 1, code: 'assembly_type', name: '顶层类型', remark: '装配与业务对象的顶层分类。', isBuiltin: true, revision: 1 },
        { id: 2, code: 'point_quality', name: '点位数据质量', remark: '物理点位采集质量状态的中文名称。', isBuiltin: true, revision: 1 },
      ],
      items: [
        { id: 1, categoryId: 2, key: 'good', label: '正常', sortOrder: 10, enabled: false, isBuiltin: true, revision: 1 },
        { id: 2, categoryId: 2, key: 'stale', label: '过期', sortOrder: 30, enabled: false, isBuiltin: true, revision: 1 },
      ],
    }))
  }
  const workbenchConfig = workbench ? { stateFile: join(dataDir, 'cases.json'), runnerUrl, profile: targetProfile, seed: seedVersion } : undefined
  run.hosts[scenario] = { profile, profileDir, mode, seed, workbenchConfig, testLifecycle, sceneSnapshot, viewportCatalog,
    dictionariesConfig: { stateFile: join(dataDir, 'dictionaries.json') } }
  return run.hosts[scenario]
}

const read = path => { try { return readFileSync(path, 'utf8') } catch { return null } }
const webLaunch = /^dsh web: (https?:\/\/[^\s]+)$/m
const redactLaunchToken = log => log.replace(/([?&]token=)[^\s&#]+/g, '$1[redacted]')

export function readWebLaunch({ origin, log }) {
  const address = read(log)?.match(webLaunch)?.[1]
  if (!address || new URL(address).origin !== origin) throw new Error('未找到本轮隔离 DSH Web 的启动地址。')
  return address
}

/** 监听该回环端口的进程号；依赖 /proc，非 Linux 返回 null，此时只按端口与接口探活。 */
export function portListeners(port) {
  if (!existsSync('/proc/net/tcp')) return null
  const inodes = new Set()
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    for (const row of (read(table) ?? '').split('\n').slice(1)) {
      const cells = row.trim().split(/\s+/)
      if (cells[3] === '0A' && Number.parseInt(cells[1].slice(cells[1].indexOf(':') + 1), 16) === port) inodes.add(cells[9])
    }
  }
  if (!inodes.size) return []
  const owners = []
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    // 其它用户进程的文件描述符不可读，属正常情况。
    let links
    try { links = readdirSync(`/proc/${entry}/fd`) } catch { continue }
    const sockets = links.map(link => { try { return readlinkSync(`/proc/${entry}/fd/${link}`) } catch { return '' } })
    if (sockets.some(target => target.startsWith('socket:[') && inodes.has(target.slice(8, -1)))) owners.push(Number(entry))
  }
  return owners
}

/** 各进程所在的进程组；依赖 /proc，非 Linux 返回 null。 */
function processGroups() {
  if (!existsSync('/proc/self/stat')) return null
  const groups = new Map()
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    const stat = read(`/proc/${entry}/stat`)
    if (!stat) continue
    const [state, , group] = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')
    if (state !== 'Z') groups.set(Number(entry), Number(group))
  }
  return groups
}

function portOpen(port) {
  return new Promise(resolve => {
    const socket = connect({ port, host: '127.0.0.1' })
    socket.setTimeout(1000)
    const done = open => { socket.destroy(); resolve(open) }
    socket.on('connect', () => done(true))
    socket.on('timeout', () => done(false))
    socket.on('error', () => done(false))
  })
}

const freePort = () => new Promise((resolve, reject) => {
  const server = createServer()
  server.on('error', reject)
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address()
    server.close(() => resolve(port))
  })
})

async function startOnce(run, scenario) {
  const host = run.hosts[scenario]
  const { chat, workbench, empty, dictionariesOnly } = assemblyOf(scenario)
  const what = `宿主 ${host.profile}`
  const port = await freePort()
  const cwd = join(run.root, 'run', scenario)
  await mkdir(cwd, { recursive: true })
  const patches = [{ insert: entries(scenario, host, port) }]
  if (scenario === viewportDefaultScenario) {
    const { seed } = host
    patches.push({ id: 'dsh-tunnel-view', config: {
      lineSnapshotFiles: seed.lines,
      management: { dataDir: seed.management, spaceSeed: { id: tunnel.id, name: tunnel.name, lineIds: [line.tagId, leftLine.tagId] } },
      formalScene: { stateFile: seed.formalState, catalogFile: host.viewportCatalog, spaceBindingsFile: seed.formalSpaces },
    } })
  }
  if (chat) patches.push(
    { insert: [{ id: 'assembly-chat-model', name: './assembly-chat-model.mjs',
      config: { versionedJob: scenario === dialogueRunnerScenario } }] },
    { id: 'agent-default-model', config: { provider: 'e2e-assembly', model: 'assembly-fixture' } },
    { id: 'workspace-controller', config: { documentsDirectory: cwd } },
    { id: 'session-title-llm', disabled: true },
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'llm-pi-ai', disabled: true },
  )
  await writeFile(join(host.profileDir, 'cordis.patch.yml'), JSON.stringify(patches, null, 2) + '\n')
  check(run, what)
  const log = join(run.root, 'logs', scenario + '.log'), output = openSync(log, 'w')
  // detached 让宿主自成进程组：回收时整组终止，宿主拉起的子进程不残留。
  const args = ['--profile', host.profile, '--no-open']
  if (chat) args.push('--host', '127.0.0.1', '--port', String(port))
  const child = spawn('dsh', args, { cwd, detached: true,
    stdio: ['ignore', output, output], env: { ...childEnv(run, scenario), DSH_TELEMETRY_DISABLED: '1', DSH_GATEWAY_SECRET_PACKED_FIXTURE: 'local-e2e' } })
  closeSync(output)
  let spawnError
  const state = { child, exited: false }
  child.on('error', error => { spawnError = error.message })
  child.on('close', (code, signal) => Object.assign(state, { exited: true, exitCode: code, exitSignal: signal }))
  processes.set(scenario, state)
  Object.assign(host, { origin: `http://127.0.0.1:${port}`, port, cwd, log, pid: child.pid,
    command: ['dsh', ...args].join(' '), startedAt: Date.now() })
  const logText = () => redactLaunchToken(read(log) ?? '')
  // 探活须命中本轮实例：端口由本轮进程组监听、页面接口返回 200 才算就绪。
  const listening = async () => {
    const listeners = portListeners(port)
    if (listeners === null) return portOpen(port)
    if (!listeners.length) return false
    const groups = processGroups()
    return listeners.some(pid => groups.get(pid) === child.pid) ? true : 'other'
  }
  const deadline = Date.now() + 60_000
  let bound = false
  while (!bound && Date.now() < deadline) {
    check(run, what)
    const status = await listening()
    if (state.exited) throw new Error(`宿主 ${host.profile} 启动即退出${spawnError ? '：' + spawnError : ''}\n${logText()}`)
    if (status === 'other') throw Object.assign(new Error(`端口 ${port} 被其它进程占用`), { conflict: true })
    bound = status === true
    if (!bound) await sleep(250)
  }
  if (!bound) throw new Error(`宿主 ${host.profile} 60 秒内未监听端口：\n${logText()}`)
  // 空态与仅数据字典的宿主没有线路与资产域，不探这两个页面接口。
  const probes = empty || dictionariesOnly ? [] : ['/twin/meta-models', '/twin/scene-overview']
  if (scenario === 'a') probes.push('/twin/api/plugins', '/twin/api/dictionaries')
  if (scenario === viewportDefaultScenario) probes.push('/twin/api/plugins', '/twin/api/viewport-interaction')
  if (workbench) probes.push('/twin/dialogue-workbench', '/twin/api/dialogue-workbench/catalog')
  if (dictionariesOnly) probes.push('/twin/dictionaries', '/twin/api/dictionaries')
  const served = async () => (await Promise.all(probes.map(path =>
    call(host.origin, path).then(response => response.status, () => null)))).every(status => status === 200)
  if (!await until(() => { check(run, what); return served() }, 60_000)) throw new Error(`宿主 ${host.profile} 的页面接口未就绪：\n${logText()}`)
  if (chat && !await until(() => logText().match(webLaunch), 30_000)) {
    throw new Error(`宿主 ${host.profile} 未发布 DSH Web 启动地址：\n${logText()}`)
  }
  if (host.mode === 'guard-fail' && !await until(() => { check(run, what); return logText().includes(guardMessage) }, 15_000)) {
    throw new Error(`宿主 ${host.profile} 未报重复挂载守卫：\n${logText()}`)
  }
  host.readyMs = Date.now() - host.startedAt
  return host
}

/** 终止宿主的进程组并等它退出：先 SIGTERM，宽限期后还在的整组 SIGKILL；等进程组清空与等句柄关闭都设上限。 */
async function terminate(run, scenario) {
  const host = run.hosts[scenario], state = processes.get(scenario)
  if (!state) return
  processes.delete(scenario)
  const signalGroup = signal => {
    try { process.kill(-host.pid, signal) } catch (error) { if (error.code !== 'ESRCH') throw error }
  }
  const signal = state.exited ? null : 'SIGTERM'
  if (signal) signalGroup(signal)
  const alive = async () => {
    const groups = processGroups()
    if (groups) return [...groups.values()].includes(host.pid)
    try { process.kill(-host.pid, 0); return true } catch { return false }
  }
  const graceful = await until(async () => !(await alive()), 10_000, 100)
  // 宽限期后还在的整组 SIGKILL。信号按本轮建立的进程组发，不依赖 /proc：组长由本进程收尸，没收尸时进程号不会复用；
  // 组内还有成员时组号也不会分给别人。
  if (!graceful) signalGroup('SIGKILL')
  const groupGone = graceful || await until(async () => !(await alive()), 5_000, 100)
  const closed = state.exited || await until(async () => state.exited, 5_000, 100)
  host.reclaim = { signal, exitCode: state.exitCode, exitSignal: state.exitSignal,
    groupGone, closed, forced: !graceful }
}

/** 启动一个场景的宿主并等它就绪；端口被抢占时重新分配。 */
export async function start(run, scenario) {
  for (let attempt = 1; ; attempt++) {
    try { return await startOnce(run, scenario) } catch (error) {
      await terminate(run, scenario)
      if (!error.conflict || attempt === 3) throw error
      run.steps.push({ name: `端口冲突后重新分配（${run.hosts[scenario].profile}）`, output: error.message, attempt })
    }
  }
}

/** 停止宿主并取证：进程组退出、端口释放。 */
export async function stop(run, scenario) {
  const host = run.hosts[scenario]
  if (!host?.pid || (host.reclaim?.groupGone && host.reclaim.closed && host.reclaim.portReleased)) return
  await terminate(run, scenario)
  if (host.reclaim) Object.assign(host.reclaim, { listeners: portListeners(host.port), portReleased: !await portOpen(host.port) })
}

/** 回收临时根；宿主日志与装配补丁先复制到证据目录。 */
export async function reclaim(run) {
  await mkdir(join(run.artifacts, 'hosts'), { recursive: true })
  for (const host of Object.values(run.hosts)) {
    const patch = join(host.profileDir, 'cordis.patch.yml')
    const evidence = suffix => join(run.artifacts, 'hosts', host.profile + '.' + suffix)
    if (existsSync(patch)) await copyFile(patch, evidence('cordis.patch.yml'))
    if (host.log && existsSync(host.log)) {
      await writeFile(evidence('host.log'), redactLaunchToken(await readFile(host.log, 'utf8')))
    }
  }
  await rm(run.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  return !existsSync(run.root)
}
