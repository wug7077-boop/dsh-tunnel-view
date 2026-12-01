import { DatabaseSync } from 'node:sqlite'
import { HttpDomainError } from './domain-error.js'
import type { ViewportInteractionConfig } from './viewport-interaction-contract.js'
import { defaultViewportInteractionConfig, parseViewportInteractionConfig } from './viewport-interaction-rules.js'

interface StoredConfig {
  revision: number
  config: ViewportInteractionConfig
}

export function openViewportInteractionStore(stateFile: string) {
  const db = new DatabaseSync(stateFile)
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS viewport_interaction_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        body TEXT NOT NULL CHECK (json_valid(body))
      ) STRICT`)
    db.prepare(`INSERT INTO viewport_interaction_config (id, revision, body) VALUES (1, 1, ?)
      ON CONFLICT(id) DO NOTHING`).run(JSON.stringify(defaultViewportInteractionConfig()))

    const select = db.prepare('SELECT revision, body FROM viewport_interaction_config WHERE id = 1')
    const write = db.prepare(`UPDATE viewport_interaction_config SET revision = revision + 1, body = ?
      WHERE id = 1 AND revision = ? RETURNING revision`)

    function read(): StoredConfig {
      const row = select.get()!
      return { revision: Number(row.revision), config: JSON.parse(String(row.body)) }
    }

    function conflict(): never {
      throw new HttpDomainError(409, '视口交互配置已更新，请重新读取后提交。')
    }

    function update(expectRevision: number, change: (current: ViewportInteractionConfig) => unknown): StoredConfig {
      db.exec('BEGIN IMMEDIATE')
      try {
        const current = read()
        if (current.revision !== expectRevision) return conflict()
        const config = parseViewportInteractionConfig(change(current.config))
        const saved = write.get(JSON.stringify(config), expectRevision)
        if (!saved) return conflict()
        db.exec('COMMIT')
        return { revision: Number(saved.revision), config }
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }

    return { read, update, close: () => db.close() }
  } catch (error) {
    db.close()
    throw error
  }
}
