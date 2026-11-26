import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, open, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const readJson = async path => JSON.parse(await readFile(path, 'utf8'))
const writeJson = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })

export async function fileSha256(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

/** Install the tarball once. Multiple actual DSH processes can then share this immutable package. */
export async function prepareAdminProfile(root, archive, sourceDir, cli) {
  const install = join(root, 'install')
  await mkdir(install)
  await writeJson(join(install, 'package.json'), {
    private: true,
    dependencies: { 'dsh-tunnel-view': pathToFileURL(archive).href },
  })
  await writeFile(join(install, 'pnpm-workspace.yaml'), "packages: ['.']\nnodeLinker: hoisted\nautoInstallPeers: false\n")
  await run('pnpm', ['install', '--ignore-scripts', '--prefer-offline'], { cwd: install, timeout: 120_000 })
  const modules = join(install, 'node_modules')
  const installed = join(modules, 'dsh-tunnel-view')
  const sourceFile = join(installed, 'fixtures', 'vegetation', 'scene-s0.json')
  const seed = await readJson(sourceFile)
  const dataDir = join(root, 'management')
  await mkdir(join(dataDir, 'assets'), { recursive: true })

  // Materialize just the two required published versions in a disposable local asset catalog.
  // Retain migrated node ids and metadata. Pre-primitive catalog rows exercise GLB reconstruction.
  const original = await readJson(join(sourceDir, 'catalog.json'))
  const state = { schemaVersion: 1, nextId: original.nextId, spaces: [], placements: [], templates: [], models: [], resources: [] }
  for (const captured of seed.models) {
    const model = original.models.find(row => row.id === captured.modelId)
    const resource = original.resources.find(row => row.id === captured.versionId && row.modelId === model?.id)
    assert.equal(model?.currentVersionId, captured.versionId, 'source catalog must contain both published snapshot versions')
    assert.equal(resource?.sha256, captured.sha256)
    assert.equal(basename(resource.fileToken), resource.fileToken)
    const filename = resource.fileToken + '.glb'
    const destination = join(dataDir, 'assets', filename)
    await copyFile(join(sourceDir, 'assets', filename), destination)
    assert.equal(await fileSha256(destination), captured.sha256)
    state.models.push(model)
    state.resources.push(resource)
  }
  await writeJson(join(dataDir, 'catalog.json'), state)
  return { root, cli: await realpath(cli), modules, sourceFile, seed, dataDir, stateFile: join(root, 'vegetation.sqlite') }
}

async function loopbackPort() {
  const server = createServer()
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

/** Only stop process groups created by this verifier. Each restart gets a new port and login cookie. */
export async function startAdminHost(settings, name, options = {}) {
  const { root, modules, cli, dataDir } = settings
  const home = join(root, 'home')
  const profile = join(home, 'profiles', name)
  const port = await loopbackPort()
  const origin = 'http://127.0.0.1:' + port
  await mkdir(profile, { recursive: true })
  await symlink(modules, join(profile, 'node_modules'), 'dir')
  await writeJson(join(profile, 'package.json'), { private: true, name: 'vegetation-' + name,
    dsh: { profile: { bundles: ['dsh-tunnel-view'] } } })
  await writeJson(join(profile, 'cordis.yml'), [])
  await writeJson(join(profile, 'cordis.patch.yml'), [
    { id: 'dsh-tunnel-view', disabled: true },
    { insert: [
      { id: 'webserver', name: '@deepseek-ai/dsh-host-webserver', config: { host: '127.0.0.1', port } },
      { id: 'connection', name: '@deepseek-ai/dsh-client-connection' },
      { id: 'credentials', name: '@deepseek-ai/dsh-credentials-local' },
      { id: 'authentication-token', name: '@deepseek-ai/dsh-host-authentication-token' },
      { id: 'web-runtime', name: '@deepseek-ai/dsh-web-app', config: { openBrowser: false, printUrl: true, surfaceContext: false } },
      { id: 'published-assets', name: 'dsh-tunnel-view/assets', config: { dataDir } },
      { id: 'vegetation', name: 'dsh-tunnel-view/vegetation', config: { stateFile: settings.stateFile, ...options } },
    ] },
  ])
  // The native startup log contains a login token. Keep it inside the private run directory.
  const logPath = join(root, name + '.private.log')
  const log = await open(logPath, 'wx', 0o600)
  const child = spawn(cli, ['--profile', name, '--no-open'], {
    cwd: profile, env: { ...process.env, DSH_HOME: home }, detached: true, stdio: ['ignore', log.fd, log.fd],
  })
  const exited = new Promise(resolve => {
    child.once('error', resolve)
    child.once('exit', resolve)
  })
  await log.close()
  let stopped = false
  async function stop(signal = 'SIGTERM') {
    if (stopped) return
    stopped = true
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    process.kill(-child.pid, signal)
    const timeout = await Promise.race([exited.then(() => false), delay(5000, true, { ref: false })])
    if (timeout) {
      process.kill(-child.pid, 'SIGKILL')
      await exited
    }
  }
  try {
    let loginUrl
    const deadline = Date.now() + 120_000
    while (Date.now() < deadline) {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) throw Error('DSH exited during startup. Inspect ' + logPath)
      const match = (await readFile(logPath, 'utf8')).match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9._~%+-]+/)
      if (match && new URL(match[0]).origin === origin) { loginUrl = match[0]; break }
      await delay(150)
    }
    assert.ok(loginUrl, 'DSH login URL missing. Inspect ' + logPath)
    const login = await fetch(loginUrl, { redirect: 'manual', signal: AbortSignal.timeout(10_000) })
    const cookie = login.headers.getSetCookie().map(line => line.split(';')[0]).join('; ')
    await login.body?.cancel()
    assert.ok(cookie, 'DSH login did not set a session cookie')
    function request(path, init = {}, authenticated = true) {
      const url = new URL(path, origin)
      assert.equal(url.origin, origin, 'a protected request must stay on this DSH origin')
      return fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(45_000), ...init,
        headers: { ...(authenticated ? { cookie } : {}), ...init.headers } })
    }
    return { origin, request, stop }
  } catch (error) {
    await stop()
    throw error
  }
}

export async function dshVersion(cli) {
  const file = join(dirname(await realpath(cli)), '..', 'package.json')
  return (await readJson(file)).version
}
