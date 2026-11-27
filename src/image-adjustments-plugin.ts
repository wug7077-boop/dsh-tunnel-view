import type { Context } from '@deepseek-ai/cordis'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { registerAdminPages } from './admin-pages.js'
import { environmentContainers } from './formal-scene-directory.js'
import { imageAdjustmentsPath, imageAdjustmentsService, type ImageAdjustmentsService,
  type ImageAdjustmentsSnapshot } from './image-adjustments-contract.js'
import { VerificationError } from './scene-baseline.js'
import { allowOrigin, readInput, registerProtectedHandler } from './web-resource.js'

export const name = 'dsh-tunnel-image-adjustments'
export const inject = ['webServer']
export interface Config { stateFile?: string }

export function apply(ctx: Context, config?: Config): void {
  const home = process.env.DSH_HOME ?? join(homedir(), '.local', 'state', 'dsh-tunnel-view')
  const file = config?.stateFile ?? join(home, 'data', 'image-adjustments.sqlite')
  if (file !== ':memory:') {
    if (!isAbsolute(file)) throw new Error('image-adjustments.stateFile 需要绝对路径。')
    mkdirSync(dirname(file), { recursive: true })
  }
  const db = new DatabaseSync(file)
  ctx.effect(() => () => db.close())
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS image_adjustments (
      container_id TEXT PRIMARY KEY,
      smaa INTEGER NOT NULL CHECK(smaa IN (0,1)),
      bloom INTEGER NOT NULL CHECK(bloom IN (0,1)),
      revision INTEGER NOT NULL
    )`)
  const list = db.prepare('SELECT container_id, smaa, bloom, revision FROM image_adjustments')
  const write = db.prepare(`INSERT INTO image_adjustments (container_id, smaa, bloom, revision) VALUES (?, ?, ?, ?)
    ON CONFLICT(container_id) DO UPDATE SET smaa=excluded.smaa, bloom=excluded.bloom, revision=excluded.revision`)

  function read(): ImageAdjustmentsSnapshot {
    const saved = list.all()
    const byId = new Map(saved.map(row => [row.container_id, row]))
    return {
      revision: Math.max(1, ...saved.map(row => Number(row.revision))),
      containers: environmentContainers.map(({ id, name }) => {
        const row = byId.get(id)
        return { id, name, smaa: row?.smaa === 1, bloom: row?.bloom === 1 }
      }),
    }
  }

  function save({ containerId, revision, smaa, bloom }: Record<string, unknown>) {
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 ||
        typeof smaa !== 'boolean' || typeof bloom !== 'boolean' || typeof containerId !== 'string') {
      throw new VerificationError(400, '请提交容器、当前修订和两个有效的开关值。')
    }
    if (!environmentContainers.some(row => row.id === containerId)) throw new VerificationError(404, '找不到正式场景容器。')
    db.exec('BEGIN IMMEDIATE')
    try {
      const current = read()
      if (revision !== current.revision) throw new VerificationError(409, '图像调整已更新，请重新加载后保存。')
      write.run(containerId, Number(smaa), Number(bloom), revision + 1)
      const next = read()
      db.exec('COMMIT')
      return next
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  const service: ImageAdjustmentsService = { read: async () => read() }
  ctx.provide(imageAdjustmentsService, service)
  registerAdminPages(ctx, 'imageAdjustments')
  ctx.effect(() => registerProtectedHandler(ctx, imageAdjustmentsPath, async (req, res) => {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('content-type', 'application/json; charset=utf-8')
    try {
      if (req.method === 'GET') {
        allowOrigin(req)
        res.end(JSON.stringify(read()))
      } else if (req.method === 'POST') {
        res.end(JSON.stringify(save(await readInput(req))))
      } else {
        res.setHeader('allow', 'GET, POST')
        throw new VerificationError(405, '此接口只支持读取和保存图像调整。')
      }
    } catch (error) {
      res.statusCode = error instanceof VerificationError ? error.status : 500
      res.end(JSON.stringify({ message: error instanceof VerificationError ? error.message : '图像调整读取或保存失败。' }))
    }
  }))
}
