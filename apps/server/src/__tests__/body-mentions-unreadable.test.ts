import { describe, expect, it, vi } from 'vitest'

vi.mock('@wikistead/macro-render', async (original) => ({
  ...(await original<typeof import('@wikistead/macro-render')>()),
  extractMemberMentions: (md: string) => {
    if (md.includes('unreadable')) throw new RangeError('Maximum call stack size exceeded')
    return []
  },
}))

vi.resetModules() // the suite's setup has loaded the real module already
const { enqueueBodyMentions } = await import('../mention-scan.js')

describe('a text whose mentions cannot be read', () => {
  const args = { tenantId: 't', pageId: 'p', revisionId: 'r', actorSub: 'a', valkey: {} as never }
  const tx = (() => { throw new Error('no query expected') }) as never

  it.each([
    ['the new text', 'before', 'unreadable'],
    ['the text it replaces', 'unreadable', 'after'],
  ])('does not stop the publish: %s', async (_name, previousMd, nextMd) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(enqueueBodyMentions(tx, { ...args, previousMd, nextMd })).resolves.toEqual({ outboxId: null, notNotified: 0 })
    expect(logged.mock.calls).toEqual([[expect.any(String), { pageId: 'p', error: 'RangeError' }]])
    logged.mockRestore()
  })
})
