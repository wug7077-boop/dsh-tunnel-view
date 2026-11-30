import { openBoard } from './boards.mjs'
import { readWebLaunch } from './dsh-sandbox.mjs'

const replyPrefix = 'E2E_ASSEMBLY_RESULT '
export const assemblyClientPath = '/twin/api/formal-scene/client'

export async function openAssemblyChat(chat, host) {
  await chat.goto(readWebLaunch(host))
  const preview = chat.getByRole('dialog', { name: 'Preview Notice' })
  const composer = chat.locator('[data-composer-input][contenteditable="true"]')
  await preview.or(composer).first().waitFor({ state: 'visible', timeout: 30_000 })
  if (await preview.isVisible()) await preview.getByRole('button', { name: 'Continue', exact: true }).click()
  await composer.waitFor({ state: 'visible', timeout: 30_000 })
  const send = chat.getByRole('button', { name: 'Send message', exact: true })
  let lastCall
  return async phrase => {
    await chat.bringToFront()
    await composer.click({ timeout: 15_000 })
    await chat.keyboard.insertText(phrase)
    await send.click({ timeout: 15_000 })
    const value = await chat.waitForFunction(([prefix, previous]) => {
      const output = [...document.querySelectorAll('pre code')].findLast(element => element.textContent.startsWith(prefix))
      try {
        const reply = JSON.parse(output?.textContent.slice(prefix.length))
        return reply.callId && reply.callId !== previous && reply
      } catch {
        return false
      }
    }, [replyPrefix, lastCall], { timeout: 35_000 })
    try {
      const reply = await value.jsonValue()
      lastCall = reply.callId
      return reply
    } finally {
      await value.dispose()
    }
  }
}

export async function openAssemblyBoard(page, origin, path, layoutId) {
  const events = page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.pathname === assemblyClientPath && url.searchParams.get('layout') === layoutId && response.ok()
  }, { timeout: 45_000 })
  await Promise.all([events, openBoard(page, path, origin)])
  await page.waitForFunction(() => [...document.querySelectorAll('.formal-part')].every(part =>
    part.dataset.phase === 'settled' || part.dataset.phase === 'error'), null, { timeout: 30_000 })
}

export function observeAssemblyReceipts(context) {
  const receipts = []
  context.on('response', response => {
    const request = response.request()
    if (new URL(response.url()).pathname === assemblyClientPath && request.method() === 'POST' && response.ok()) {
      receipts.push({ path: new URL(request.frame().url()).pathname, ...request.postDataJSON() })
    }
  })
  return receipts
}
