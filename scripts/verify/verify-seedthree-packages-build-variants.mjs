#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const manifestPath = process.argv[2]
if (!manifestPath || manifestPath === '--help') {
  console.log('Usage: node scripts/verify/verify-seedthree-packages-build-variants.mjs <external-build-manifest.json>')
  process.exit(manifestPath === '--help' ? 0 : 2)
}
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
for (const key of ['sourceCommit', 'sourcePackagePath', 'contractPath', 'releaseDirectory', 'outputDirectory', 'fixedArtifacts', 'variants'])
  if (!manifest[key]) throw new Error(`Build manifest is missing ${key}`)
const repository = resolve(manifest.repository ?? fileURLToPath(new URL('../..', import.meta.url)))
const outputDirectory = resolve(manifest.outputDirectory)
const commit = execFileSync('git', ['rev-parse', manifest.sourceCommit], { cwd: repository, encoding: 'utf8' }).trim()
if (commit !== manifest.sourceCommit) throw new Error('Resolved source commit does not match the manifest pin')

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const packageInfo = file => JSON.parse(execFileSync('tar', ['-xOf', file, 'package/package.json'], { encoding: 'utf8' }))
const fixedArtifacts = {}
for (const [key, artifact] of Object.entries(manifest.fixedArtifacts)) {
  const path = resolve(manifest.releaseDirectory, artifact.file)
  const bytes = await readFile(path)
  const info = packageInfo(path)
  if (info.name !== artifact.name || info.version !== artifact.version || sha256(bytes) !== artifact.sha256)
    throw new Error(`${key}: fixed artifact name/version/SHA-256 does not match the manifest`)
  fixedArtifacts[key] = { path, name: info.name, version: info.version, sha256: artifact.sha256 }
}

await mkdir(outputDirectory, { recursive: true, mode: 0o700 })
async function buildVariant(spec) {
  const workDir = join(outputDirectory, `source-${spec.version}`)
  await mkdir(workDir, { recursive: true, mode: 0o700 })
  const archivePath = join(outputDirectory, `source-${spec.version}.tar`)
  const archive = execFileSync('git', ['archive', '--format=tar', commit, manifest.sourcePackagePath], {
    cwd: repository,
    maxBuffer: manifest.maxArchiveBytes ?? 100 * 1024 * 1024,
  })
  await writeFile(archivePath, archive, { mode: 0o600 })
  execFileSync('tar', ['-xf', archivePath, '-C', workDir])
  const packageDirectory = join(workDir, manifest.sourcePackagePath)
  execFileSync('npm', ['version', spec.version, '--no-git-tag-version'], { cwd: packageDirectory, stdio: 'inherit' })
  if (spec.apiMajor !== manifest.apiMajorBase) {
    const contractPath = join(packageDirectory, manifest.contractPath)
    const contract = await readFile(contractPath, 'utf8')
    const changed = contract.replace(manifest.apiMajorDeclaration, manifest.apiMajorDeclaration.replace(String(manifest.apiMajorBase), String(spec.apiMajor)))
    if (changed === contract || (changed.match(/export const apiMajor\s*=/g) ?? []).length !== 1)
      throw new Error(`Expected one API major declaration in ${manifest.contractPath}`)
    await writeFile(contractPath, changed)
  }
  execFileSync('npm', ['ci', '--ignore-scripts'], { cwd: packageDirectory, stdio: 'inherit' })
  execFileSync('npm', ['pack', '--pack-destination', outputDirectory], { cwd: packageDirectory, stdio: 'inherit' })
  const tgz = join(outputDirectory, `${manifest.packageName}-${spec.version}.tgz`)
  const info = packageInfo(tgz)
  if (info.name !== manifest.packageName || info.version !== spec.version)
    throw new Error(`Packed artifact metadata mismatch: ${tgz}`)
  const contractOutput = execFileSync('tar', ['-xOf', tgz, manifest.packedContractPath], { encoding: 'utf8' })
  if (!contractOutput.includes(manifest.packedApiMajorCheck.replace('{apiMajor}', String(spec.apiMajor))))
    throw new Error(`Packed contract does not expose apiMajor=${spec.apiMajor}`)
  return { path: tgz, name: info.name, version: info.version, apiMajor: spec.apiMajor, sha256: sha256(await readFile(tgz)) }
}

const generated = {}
for (const spec of manifest.variants) generated[spec.id] = await buildVariant(spec)
if (manifest.legacyHost) {
  const spec = manifest.legacyHost
  const legacyCommit = execFileSync('git', ['rev-parse', spec.sourceCommit], { cwd: repository, encoding: 'utf8' }).trim()
  if (legacyCommit !== spec.sourceCommit) throw new Error('Legacy baseline commit does not match its manifest pin')
  const workDir = join(outputDirectory, `source-${spec.id}`)
  await mkdir(workDir, { recursive: true, mode: 0o700 })
  const archivePath = join(outputDirectory, `source-${spec.id}.tar`)
  const archive = execFileSync('git', ['archive', '--format=tar', legacyCommit, ...(spec.paths ?? ['.'])], {
    cwd: repository,
    maxBuffer: manifest.maxArchiveBytes ?? 100 * 1024 * 1024,
  })
  await writeFile(archivePath, archive, { mode: 0o600 })
  execFileSync('tar', ['-xf', archivePath, '-C', workDir])
  const packageDirectory = join(workDir, spec.packagePath ?? '.')
  execFileSync('npm', ['version', spec.version, '--no-git-tag-version', '--allow-same-version'], { cwd: packageDirectory, stdio: 'inherit' })
  execFileSync('npm', ['ci', '--ignore-scripts'], { cwd: packageDirectory, stdio: 'inherit' })
  execFileSync('npm', ['pack', '--pack-destination', outputDirectory], { cwd: packageDirectory, stdio: 'inherit' })
  const tgz = join(outputDirectory, `${spec.packageName}-${spec.version}.tgz`)
  const info = packageInfo(tgz)
  if (info.name !== spec.packageName || info.version !== spec.version)
    throw new Error(`Legacy host package metadata mismatch: ${tgz}`)
  generated[spec.id] = { path: tgz, name: info.name, version: info.version, sourceCommit: legacyCommit, sha256: sha256(await readFile(tgz)) }
}
const report = {
  sourceCommit: commit,
  sourcePackagePath: manifest.sourcePackagePath,
  contractPath: manifest.contractPath,
  fixedArtifacts,
  generatedArtifacts: generated,
  generatedAt: new Date().toISOString(),
}
const reportPath = join(outputDirectory, manifest.reportFile ?? 'artifacts.json')
await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
console.log(JSON.stringify({ report: reportPath, generatedArtifacts: generated }, null, 2))
