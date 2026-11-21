import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from 'dsh-tunnel-view'

test('Cordis 可加载和卸载包入口', async () => {
  const ctx = new Context()
  try {
    assert.equal(plugin.name, 'dsh-tunnel-view')
    const fiber = ctx.plugin(plugin)
    await fiber.await()
    await fiber.dispose()
  } finally {
    await ctx.fiber.dispose()
  }
})
