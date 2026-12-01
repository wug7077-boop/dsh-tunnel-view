#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { request } from 'playwright'
import { loadArtifactDigests, PROFILE_IDS, validateManifest, verifyProfile } from './verify-seedthree-packages-lib.mjs'

const [manifestPath, outputArg, selectedProfile] = process.argv.slice(2)
if (!manifestPath || manifestPath === '--help') {
  console.log('Usage: node scripts/verify/verify-seedthree-packages.mjs <manifest.json> [evidence-root] [profile-id]')
  console.log('Reads local DSH profiles only. Login URLs are supplied through each profile.loginUrlEnv.')
  process.exit(manifestPath === '--help' ? 0 : 2)
}

const manifestBytes = await readFile(manifestPath)
const manifest = JSON.parse(manifestBytes.toString('utf8'))
const profiles = validateManifest(manifest)
if (!manifest.artifactsFile) throw new Error('Manifest must identify artifactsFile for package byte verification')
const artifactsFile = isAbsolute(manifest.artifactsFile)
  ? manifest.artifactsFile : resolve(dirname(manifestPath), manifest.artifactsFile)
const resourceDigests = await loadArtifactDigests(artifactsFile, [...profiles.values()])
for (const [id, profile] of profiles) profile.resourceDigests = resourceDigests.get(id)
const authFilePath = process.env.ISSUE8_AUTH_FILE
const authFileValues = authFilePath ? JSON.parse(await readFile(authFilePath, 'utf8')) : {}
const authEnvironment = { ...process.env, ...authFileValues }
if (selectedProfile && !profiles.has(selectedProfile)) throw new Error(`Unknown profile: ${selectedProfile}`)
const evidenceRoot = outputArg ?? manifest.evidenceRoot
if (!evidenceRoot) throw new Error('Pass an evidence-root argument or set it in the external manifest')
await mkdir(evidenceRoot, { recursive: true, mode: 0o700 })
const runDir = join(evidenceRoot, new Date().toISOString().replaceAll(':', '').replaceAll('.', '-') + '-' + process.pid)
await mkdir(runDir, { recursive: true, mode: 0o700 })
const report = {
  protocol: 'issue-8-seedthree-packages-http-v1',
  startedAt: new Date().toISOString(),
  hostVersion: manifest.hostVersion,
  manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
  scope: selectedProfile ? `HTTP only; selected profile ${selectedProfile}; no WebGL or GPU launched`
    : 'HTTP only; no browser page, WebGL, or GPU launched',
  profiles: [],
  success: false,
}
for (const id of selectedProfile ? [selectedProfile] : PROFILE_IDS) {
  try {
    report.profiles.push(await verifyProfile(profiles.get(id), request, authEnvironment, profiles.get(id).resourceDigests))
  } catch (error) {
    report.profiles.push({ id, success: false, error: error instanceof Error ? error.message : String(error) })
  }
  const interim = {
    ...report,
    success: report.profiles.length === (selectedProfile ? 1 : PROFILE_IDS.length) && report.profiles.every(profile => profile.success),
  }
  await writeFile(join(runDir, 'report.json'), JSON.stringify(interim, null, 2) + '\n', { mode: 0o600 })
}
report.finishedAt = new Date().toISOString()
report.success = report.profiles.length === (selectedProfile ? 1 : PROFILE_IDS.length) && report.profiles.every(profile => profile.success)
await writeFile(join(runDir, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
await writeFile(join(evidenceRoot, 'latest'), runDir + '\n', { mode: 0o600 })
console.log(JSON.stringify({ report: join(runDir, 'report.json'), success: report.success,
  profiles: report.profiles.map(({ id, success, error }) => ({ id, success, error })) }, null, 2))
if (!report.success) process.exitCode = 1
