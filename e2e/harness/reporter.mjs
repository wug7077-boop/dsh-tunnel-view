// 记录器：把所选与实际执行的用例、结果和证据位置写成 tests.json，运行器并入总报告。
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, extname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const e2eRoot = fileURLToPath(new URL('..', import.meta.url))
const slug = text => text.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 60)
const extensions = { 'image/png': '.png', 'application/json': '.json', 'application/zip': '.zip', 'text/markdown': '.md' }

export default class EvidenceReporter {
  constructor() {
    this.tests = []
    this.copies = []
  }

  async onBegin(config, suite) {
    const context = JSON.parse(await readFile(process.env.E2E_RUN, 'utf8'))
    this.artifacts = context.artifacts
    this.evidence = join(context.artifacts, 'evidence')
    const grep = [].concat(config.grep ?? [])
    // 记下全部用例及是否入选；运行器据此核对「所选」与「实际执行」是否一致。
    this.tests = suite.allTests().map(test => ({
      file: relative(e2eRoot, test.location.file), title: test.title, tags: test.tags,
      selected: grep.every(pattern => pattern.test(test.titlePath().join(' '))),
    }))
    await this.write({ status: 'running' })
  }

  // 附件复制不阻塞后面的用例，onEnd 时一并等完。
  onTestEnd(test, result) {
    const file = relative(e2eRoot, test.location.file)
    const item = this.tests.find(entry => entry.file === file && entry.title === test.title)
    Object.assign(item, { status: result.status, durationMs: result.duration,
      errors: result.errors.map(error => String(error.message ?? error).split('\n')[0]) })
    const folder = join(this.evidence, basename(file, extname(file)), slug(item.title))
    const names = new Set()
    for (const attachment of result.attachments) {
      const stem = slug(attachment.name)
      let name = stem, serial = 1
      while (names.has(name)) name = `${stem}-${++serial}`
      names.add(name)
      const target = join(folder, name + (attachment.path ? extname(attachment.path) : extensions[attachment.contentType] ?? ''))
      ;(item.evidence ??= []).push(relative(this.artifacts, target))
      this.copies.push(mkdir(folder, { recursive: true })
        .then(() => attachment.path ? copyFile(attachment.path, target) : writeFile(target, attachment.body))
        .then(() => attachment.name === 'network' ? readFile(target, 'utf8') : null)
        .then(text => { if (text) item.network = JSON.parse(text) }))
    }
  }

  async onEnd(result) {
    await Promise.all(this.copies)
    await this.write({ status: result.status, startedAt: result.startTime?.toISOString(), durationMs: result.duration })
  }

  write(summary) {
    return writeFile(join(this.artifacts, 'tests.json'), JSON.stringify({ ...summary, tests: this.tests }, null, 2) + '\n')
  }
}
