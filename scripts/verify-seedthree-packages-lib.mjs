import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile } from 'node:fs/promises'

const execFileAsync = promisify(execFile)

export const PROFILE_IDS = ['host-only', 'old-host-renderer', 'no-renderer', 'package-a', 'package-b', 'api-major-mismatch', 'disabled']
export const LAYOUTS = [
  { id: 'layout-overview', page: '/twin/scene-overview' },
  { id: 'layout-work', page: '/twin/scene-triple' },
]
export const LEGACY_MODULE_PATH = '/twin/formal-scene/assets/seedthree-viewport.js'
export const LEGACY_TEXTURE_PATH = '/twin/formal-scene/assets/seedthree-assets/bark/red_maple_albedo.png'
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

export function assertLoopbackUrl(value, label) {
  let url
  try { url = new URL(value) } catch { throw new Error(`${label} must be an absolute URL`) }
  if (!['http:', 'https:'].includes(url.protocol) || !loopbackHosts.has(url.hostname))
    throw new Error(`${label} must use a loopback HTTP(S) host`)
  if (url.username || url.password) throw new Error(`${label} must not embed credentials`)
  return url
}

export function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') throw new Error('Manifest must be an object')
  if (manifest.hostVersion !== '0.2.0') throw new Error('hostVersion must be pinned to 0.2.0')
  if (!Array.isArray(manifest.profiles)) throw new Error('profiles must be an array')
  const byId = new Map(manifest.profiles.map(profile => [profile?.id, profile]))
  if (byId.size !== PROFILE_IDS.length || PROFILE_IDS.some(id => !byId.has(id)))
    throw new Error(`profiles must contain exactly: ${PROFILE_IDS.join(', ')}`)
  const origins = new Set()
  for (const id of PROFILE_IDS) {
    const profile = byId.get(id)
    const baseUrl = assertLoopbackUrl(profile.baseUrl, `${id}.baseUrl`)
    if (origins.has(baseUrl.origin)) throw new Error('Each case must use an independent DSH origin and port')
    origins.add(baseUrl.origin)
    if (typeof profile.loginUrlEnv !== 'string' || !profile.loginUrlEnv)
      throw new Error(`${id}.loginUrlEnv must name the profile's local login URL environment variable`)
    if (id === 'old-host-renderer' && profile.kind !== 'static-host')
      throw new Error('old-host-renderer.kind must be static-host')
    const shouldHaveRenderer = ['old-host-renderer', 'package-a', 'package-b', 'disabled'].includes(id)
    if (Boolean(profile.expected?.renderer) !== shouldHaveRenderer)
      throw new Error(`${id}.expected.renderer must be ${shouldHaveRenderer ? 'present' : 'absent'}`)
    if (shouldHaveRenderer && (!profile.expected?.version || profile.expected.apiMajor !== 1))
      throw new Error(`${id}.expected must pin package version and apiMajor: 1`)
    if (id === 'package-a' && !profile.expected.packageName)
      throw new Error('package-a.expected.packageName is required')
    if (id === 'package-b' && profile.expected.packageName !== byId.get('package-a').expected.packageName)
      throw new Error('A and B must be independent versions of the same semver package')
    if (id === 'api-major-mismatch' && (!Number.isInteger(profile.expected?.apiMajor) || profile.expected.apiMajor === 1))
      throw new Error('api-major-mismatch.expected.apiMajor must be an integer other than 1')
    if (id === 'old-host-renderer' && profile.hostVersion !== '0.1.0')
      throw new Error('old-host-renderer.hostVersion must pin the 0.1.0 baseline')
    const legacyMode = id === 'old-host-renderer' ? 'original' : ['package-a', 'package-b', 'disabled'].includes(id) ? 'redirect' : 'missing'
    if (profile.expected?.legacyMode !== legacyMode)
      throw new Error(`${id}.expected.legacyMode must be ${legacyMode}`)
    const hasFixture = !['host-only', 'old-host-renderer'].includes(id)
    if (Boolean(profile.fixture) !== hasFixture) throw new Error(`${id}.fixture must be ${hasFixture}`)
    const presetIds = profile.fixture?.acceptancePresetIds ?? []
    if (hasFixture && id !== 'disabled' && presetIds.join(',') !== 'f88c3723-45f4-4362-9d74-28256779dbf4')
      throw new Error(`${id}.fixture must enable only the fixed acceptance preset`)
    if (id === 'disabled' && presetIds.length)
      throw new Error('disabled profile must leave acceptanceEnablePresetIds empty')
    if (['host-only', 'old-host-renderer'].includes(id)) {
      for (const key of ['legacyModule', 'legacyTexture', 'canonicalModule', 'canonicalTexture'])
        if (!profile.expected.paths?.[key]) throw new Error(`${id}.expected.paths.${key} is required`)
    }
  }
  if (byId.get('package-a').expected.version === byId.get('package-b').expected.version)
    throw new Error('package A and B must use different semver versions')
  if (byId.get('package-a').expected.packageName !== byId.get('package-b').expected.packageName)
    throw new Error('A and B must identify the same package')
  return byId
}

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

/** Verify package archives, then hash the resource files served by each profile. */
export async function loadArtifactDigests(artifactsFile, profiles) {
  const artifactManifest = JSON.parse(await readFile(artifactsFile, 'utf8'))
  const artifacts = [
    ...Object.values(artifactManifest.fixedArtifacts ?? {}),
    ...Object.values(artifactManifest.generatedArtifacts ?? {}),
  ]
  const verified = new Map()
  for (const artifact of artifacts) {
    if (!artifact?.path || !/^[a-f0-9]{64}$/.test(artifact.sha256 ?? '')) continue
    const archiveSha256 = sha256(await readFile(artifact.path))
    if (archiveSha256 !== artifact.sha256)
      throw new Error(`Artifact SHA-256 mismatch for ${artifact.name}@${artifact.version}: ${artifact.path}`)
    verified.set(`${artifact.name}@${artifact.version}`, { ...artifact, archiveSha256 })
  }

  async function readMembers(artifact, members, label) {
    if (!artifact) throw new Error(`${label}: artifacts manifest has no required package`)
    const pinned = verified.get(`${artifact.name}@${artifact.version}`)
    if (!pinned || pinned.path !== artifact.path)
      throw new Error(`${label}: input package archive was not SHA-256 verified`)
    const digests = {}
    for (const [kind, member] of Object.entries(members)) {
      const { stdout } = await execFileAsync('tar', ['-xOzf', artifact.path, member], {
        encoding: 'buffer', maxBuffer: 64 * 1024 * 1024,
      })
      digests[kind] = sha256(stdout)
    }
    return { archivePath: artifact.path, archiveSha256: pinned.archiveSha256, members: digests }
  }

  const rendererMembers = {
    module: 'package/dist/public/renderer.js',
    texture: 'package/dist/public/seedthree-assets/bark/red_maple_albedo.png',
  }
  const result = new Map()
  for (const profile of profiles) {
    if (profile.id === 'old-host-renderer') {
      const legacy = await readMembers(artifactManifest.generatedArtifacts?.oldHost, {
        module: 'package/dist/web/seedthree-viewport.js',
        texture: 'package/web/seedthree-assets/bark/red_maple_albedo.png',
      }, profile.id)
      const canonical = await readMembers(
        verified.get(`${profile.expected.packageName}@${profile.expected.version}`), rendererMembers,
        `${profile.id} canonical renderer`,
      )
      result.set(profile.id, {
        archivePath: legacy.archivePath,
        archiveSha256: legacy.archiveSha256,
        members: legacy.members,
        canonicalArtifact: { archivePath: canonical.archivePath, archiveSha256: canonical.archiveSha256 },
        canonicalMembers: canonical.members,
        canonicalPaths: {
          module: `/seedthree/${profile.expected.version}/renderer.js`,
          texture: `/seedthree/${profile.expected.version}/seedthree-assets/bark/red_maple_albedo.png`,
        },
      })
      continue
    }
    if (profile.id === 'api-major-mismatch') {
      const artifact = verified.get('dsh-seedthree-renderer@' +
        artifactManifest.generatedArtifacts?.apiMajorMismatch?.version)
      const canonical = await readMembers(artifact, rendererMembers, profile.id)
      result.set(profile.id, {
        archivePath: canonical.archivePath,
        archiveSha256: canonical.archiveSha256,
        canonicalMembers: canonical.members,
        canonicalPaths: {
          module: `/seedthree/${artifact.version}/renderer.js`,
          texture: `/seedthree/${artifact.version}/seedthree-assets/bark/red_maple_albedo.png`,
        },
      })
      continue
    }
    if (!profile.expected?.renderer) continue
    const artifact = verified.get(`${profile.expected.packageName}@${profile.expected.version}`)
    const canonical = await readMembers(artifact, rendererMembers, profile.id)
    result.set(profile.id, {
      archivePath: canonical.archivePath,
      archiveSha256: canonical.archiveSha256,
      members: canonical.members,
      canonicalMembers: canonical.members,
      canonicalPaths: {
        module: `/seedthree/${profile.expected.version}/renderer.js`,
        texture: `/seedthree/${profile.expected.version}/seedthree-assets/bark/red_maple_albedo.png`,
      },
    })
  }
  return result
}

export function safeUrl(value) {
  const url = new URL(value)
  url.username = ''
  url.password = ''
  for (const key of [...url.searchParams.keys()])
    if (/token|auth|secret|key|code|session/i.test(key)) url.searchParams.set(key, '[redacted]')
  return url.href
}

function bytesEvidence(response, body) {
  return {
    status: response.status(),
    contentType: response.headers()['content-type'] ?? '',
    bytes: body.length,
    sha256: sha256(body),
  }
}

async function getProtected(context, url, timeout = 15000) {
  return context.get(url, { maxRedirects: 0, timeout })
}

async function checkAnonymous(context, url, label, expectedStatuses = [401, 403]) {
  const response = await getProtected(context, url)
  const evidence = { label, status: response.status(), ok: expectedStatuses.includes(response.status()) }
  const challenge = response.headers()['www-authenticate']
  if (challenge) evidence.wwwAuthenticate = challenge
  const location = response.headers().location
  if (location) evidence.location = safeUrl(new URL(location, url).href)
  return evidence
}

function expectedRenderer(profile, description) {
  if (profile.expected.renderer) {
    if (!description || description.apiMajor !== 1 || description.version !== profile.expected.version)
      throw new Error(`${profile.id}: formal-scene did not publish the expected renderer descriptor`)
    if (!description.moduleUrl?.startsWith('/seedthree/') || !description.textureRoot?.startsWith('/seedthree/'))
      throw new Error(`${profile.id}: renderer URLs must use the canonical /seedthree/ namespace`)
    return description
  }
  if (description !== null && description !== undefined)
    throw new Error(`${profile.id}: renderer must be unavailable for this profile`)
  return null
}

async function verifyResource(context, profile, relativePath, kind, expectedSha256 = profile.resourceDigests?.members?.[kind]) {
  const url = new URL(relativePath, profile.baseUrl)
  const response = await getProtected(context, url.href, 20000)
  const body = Buffer.from(await response.body())
  const evidence = bytesEvidence(response, body)
  evidence.path = relativePath
  if (expectedSha256) evidence.expectedSha256 = expectedSha256
  evidence.ok = response.status() === 200
  if (kind === 'module') evidence.ok &&= /javascript|ecmascript/i.test(evidence.contentType)
  if (kind === 'texture') evidence.ok &&= body.length >= 8 && body.subarray(0, 8).equals(pngSignature)
  if (expectedSha256) evidence.ok &&= evidence.sha256 === expectedSha256
  return evidence
}

async function verifyAbsentResource(context, profile, relativePath, label) {
  const response = await getProtected(context, new URL(relativePath, profile.baseUrl).href)
  const evidence = { label, path: relativePath, status: response.status(), ok: response.status() === 404 }
  const contentType = response.headers()['content-type']
  if (contentType) evidence.contentType = contentType
  return evidence
}

/** Verify auth boundaries and real package routes without launching a browser or WebGL. */
export async function verifyProfile(profile, requestApi, env = process.env, resourceDigests = profile.resourceDigests) {
  profile = { ...profile, resourceDigests }
  const base = assertLoopbackUrl(profile.baseUrl, `${profile.id}.baseUrl`)
  const loginValue = env[profile.loginUrlEnv]
  if (!loginValue) throw new Error(`${profile.loginUrlEnv} is not set`)
  const loginUrl = assertLoopbackUrl(loginValue, `${profile.id} login URL`)
  if (loginUrl.origin !== base.origin) throw new Error(`${profile.id} login URL must use the profile origin`)

  const anonymous = await requestApi.newContext()
  const authenticated = await requestApi.newContext()
  const report = {
    id: profile.id,
    baseUrl: base.origin,
    expected: profile.expected,
    authentication: { anonymous: [], loginStatus: null, loginOk: false },
    layouts: [],
    legacy: {},
    renderer: null,
    resources: [],
    canonical: {},
    inputArtifact: profile.resourceDigests ? {
      archivePath: profile.resourceDigests.archivePath,
      archiveSha256: profile.resourceDigests.archiveSha256,
      ...(profile.resourceDigests.canonicalArtifact ? { canonicalArtifact: profile.resourceDigests.canonicalArtifact } : {}),
    } : null,
    success: false,
  }
  try {
    // Request failures from Playwright can include the login URL and its one-time token.
    let loginResponse
    try { loginResponse = await authenticated.get(loginUrl.href, { timeout: 20000 }) }
    catch { throw new Error(`${profile.id}: local DSH login request failed`) }
    report.authentication.loginStatus = loginResponse.status()
    report.authentication.loginOk = loginResponse.ok()
    if (!report.authentication.loginOk) return report
    if (profile.id === 'old-host-renderer') {
      const paths = profile.expected.paths
      for (const [name, path] of Object.entries(paths)) {
        const expectedStatuses = [401, 403]
        const evidence = await checkAnonymous(anonymous, new URL(path, base).href, name, expectedStatuses)
        report.authentication.anonymous.push(evidence)
      }
      for (const [name, path] of Object.entries(paths)) {
        if (name.startsWith('canonical')) {
          const kind = name === 'canonicalModule' ? 'module' : 'texture'
          const canonicalPath = profile.resourceDigests?.canonicalPaths?.[kind] ?? path
          report.canonical[kind] = await verifyResource(
            authenticated, profile, canonicalPath, kind, profile.resourceDigests?.canonicalMembers?.[kind],
          )
          continue
        }
        const response = await getProtected(authenticated, new URL(path, base).href, 20000)
        const body = Buffer.from(await response.body())
        const evidence = bytesEvidence(response, body)
        evidence.name = name
        evidence.path = path
        evidence.ok = response.status() === 200
        if (name.toLowerCase().includes('module')) evidence.ok &&= /javascript|ecmascript/i.test(evidence.contentType)
        if (name.toLowerCase().includes('texture')) evidence.ok &&= body.length >= 8 && body.subarray(0, 8).equals(pngSignature)
        const kind = name.toLowerCase().includes('module') ? 'module' : 'texture'
        const expectedSha256 = profile.resourceDigests?.members?.[kind]
        if (expectedSha256) {
          evidence.expectedSha256 = expectedSha256
          evidence.ok &&= evidence.sha256 === expectedSha256
        }
        report.resources.push(evidence)
        report.legacy[name === 'legacyModule' ? 'legacy-module' : 'legacy-texture'] = evidence
      }
      report.success = report.authentication.anonymous.every(row => row.ok)
        && report.resources.every(row => row.ok)
        && Object.values(report.legacy).every(row => row.ok)
        && Object.values(report.canonical).every(row => row.ok)
      return report
    }

    const probes = [
      ...LAYOUTS.map(layout => ({ name: `page:${layout.id}`, path: layout.page })),
      ...LAYOUTS.map(layout => ({ name: `api:${layout.id}`, path: `/twin/api/formal-scene?layout=${layout.id}` })),
      { name: 'legacy-module', path: LEGACY_MODULE_PATH },
      { name: 'legacy-texture', path: LEGACY_TEXTURE_PATH },
      { name: 'canonical-module', path: profile.resourceDigests?.canonicalPaths?.module ?? profile.expected.paths?.canonicalModule
        ?? `/seedthree/${profile.expected.version ?? '1.0.0'}/renderer.js`, canonical: true },
      { name: 'canonical-texture', path: profile.resourceDigests?.canonicalPaths?.texture ?? profile.expected.paths?.canonicalTexture
        ?? `/seedthree/${profile.expected.version ?? '1.0.0'}/seedthree-assets/bark/red_maple_albedo.png`, canonical: true },
    ]
    for (const probe of probes) {
      const expectedStatuses = probe.canonical
        ? (profile.id === 'host-only' ? [404]
          : profile.expected.renderer || profile.id === 'api-major-mismatch' ? [401, 403] : [401, 403, 404])
        : [401, 403]
      const result = await checkAnonymous(anonymous, new URL(probe.path, base).href, probe.name, expectedStatuses)
      report.authentication.anonymous.push(result)
    }

    for (const layout of LAYOUTS) {
      const pageUrl = new URL(layout.page, base).href
      const pageResponse = await getProtected(authenticated, pageUrl)
      const pageBody = Buffer.from(await pageResponse.body())
      const pageEvidence = bytesEvidence(pageResponse, pageBody)
      pageEvidence.path = layout.page
      pageEvidence.hasFormalEntrypoint = pageBody.toString('utf8').includes('/twin/formal-scene/formal-scene.js')

      const apiPath = `/twin/api/formal-scene?layout=${layout.id}`
      const apiResponse = await getProtected(authenticated, new URL(apiPath, base).href, 30000)
      const apiBody = Buffer.from(await apiResponse.body())
      let payload
      try { payload = JSON.parse(apiBody.toString('utf8')) } catch { payload = null }
      const apiEvidence = bytesEvidence(apiResponse, apiBody)
      apiEvidence.path = apiPath
      apiEvidence.layoutMatches = payload?.id === layout.id
      apiEvidence.renderer = payload?.vegetationRenderer ?? null
      if (profile.id === 'host-only') {
        const expectedSlotCount = layout.id === 'layout-overview' ? 1 : 3
        apiEvidence.slotCount = Array.isArray(payload?.slots) ? payload.slots.length : null
        apiEvidence.emptySlotCount = Array.isArray(payload?.slots)
          ? payload.slots.filter(slot => slot.subject == null && Array.isArray(slot.geometries) && slot.geometries.length === 0).length
          : null
        apiEvidence.slotsMatch = apiEvidence.slotCount === expectedSlotCount
      }
      if (apiResponse.status() !== 200 || !apiEvidence.layoutMatches || !payload)
        throw new Error(`${profile.id}: ${layout.id} API response did not match the requested layout`)
      const renderer = expectedRenderer(profile, apiEvidence.renderer)
      if (layout.id === LAYOUTS[0].id) report.renderer = renderer
      else if (JSON.stringify(renderer) !== JSON.stringify(report.renderer))
        throw new Error(`${profile.id}: renderer descriptor differs between layouts`)
      report.layouts.push({ id: layout.id, page: pageEvidence, api: apiEvidence })
    }

    const hasRenderer = Boolean(profile.expected.renderer)
    for (const [name, path] of [['legacy-module', LEGACY_MODULE_PATH], ['legacy-texture', LEGACY_TEXTURE_PATH]]) {
      const response = await getProtected(authenticated, new URL(path, base).href)
      const row = { name, path, status: response.status(), location: null, ok: false }
      if (response.headers().location) row.location = safeUrl(new URL(response.headers().location, base).href)
      if (profile.expected.legacyMode === 'redirect') {
        const expectedPath = name === 'legacy-module'
          ? report.renderer.moduleUrl
          : report.renderer.textureRoot.replace(/\/$/, '') + '/bark/red_maple_albedo.png'
        row.ok = response.status() === 307 && new URL(response.headers().location ?? '/', base).pathname === expectedPath
      } else if (profile.expected.legacyMode === 'original') {
        const body = Buffer.from(await response.body())
        const mime = response.headers()['content-type'] ?? ''
        row.contentType = mime
        row.bytes = body.length
        row.sha256 = sha256(body)
        row.ok = response.status() === 200 && (name === 'legacy-module'
          ? /javascript|ecmascript/i.test(mime)
          : mime.toLowerCase().includes('image/png') && body.length >= 8 && body.subarray(0, 8).equals(pngSignature))
      } else row.ok = response.status() === 404
      report.legacy[name] = row
    }

    if (hasRenderer) {
      const moduleEvidence = await verifyResource(authenticated, profile, report.renderer.moduleUrl, 'module')
      const texturePath = report.renderer.textureRoot.replace(/\/$/, '') + '/bark/red_maple_albedo.png'
      const textureEvidence = await verifyResource(authenticated, profile, texturePath, 'texture')
      report.resources.push(moduleEvidence, textureEvidence)
    } else if (profile.id === 'api-major-mismatch') {
      report.canonical = {
        module: await verifyResource(authenticated, profile, profile.resourceDigests.canonicalPaths.module,
          'module', profile.resourceDigests.canonicalMembers.module),
        texture: await verifyResource(authenticated, profile, profile.resourceDigests.canonicalPaths.texture,
          'texture', profile.resourceDigests.canonicalMembers.texture),
      }
    } else {
      report.canonical = Object.fromEntries(await Promise.all([
        ['module', probes.at(-2).path], ['texture', probes.at(-1).path],
      ].map(async ([kind, path]) => [kind,
        await verifyAbsentResource(authenticated, profile, path, `canonical-${kind}`)])))
    }

    report.success = report.authentication.anonymous.every(row => row.ok)
      && report.layouts.every(row => row.page.status === 200 && row.page.hasFormalEntrypoint && row.api.layoutMatches
        && (profile.id !== 'host-only' || row.api.slotsMatch))
      && Object.values(report.legacy).every(row => row.ok)
      && Object.values(report.canonical ?? {}).every(row => row.ok)
      && report.resources.every(row => row.ok)
    return report
  } finally {
    await anonymous.dispose()
    await authenticated.dispose()
  }
}
