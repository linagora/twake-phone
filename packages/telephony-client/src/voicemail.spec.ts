import { afterEach, describe, expect, it, vi } from 'vitest'
import { TelephonyClient } from './index.js'

describe('TelephonyClient and the mailboxes held back', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('confirms the counts it read, and nothing else of what was read', async () => {
    const heldBack = { park: 6, of: 20, waiting: 2, noneReached: true, since: '2026-10-18T08:00:00.000Z' }
    const fetchImpl = vi.fn<typeof fetch>(async (_, init) => (init?.method === 'POST' ? Response.json({ release: 'asked' }, { status: 202 }) : Response.json({ heldBack })))
    vi.stubGlobal('fetch', fetchImpl)
    const client = new TelephonyClient({ baseUrl: 'https://gw.example.test', getToken: async () => 'token' })
    const read = await client.getHeldBackMailboxes()
    await client.releaseHeldBackMailboxes(read.heldBack!)
    expect(fetchImpl.mock.calls[0]![0]).toBe('https://gw.example.test/api/v1/admin/voicemail')
    const [url, init] = fetchImpl.mock.calls[1]!
    expect([url, init?.method]).toEqual(['https://gw.example.test/api/v1/admin/voicemail/release', 'POST'])
    expect(JSON.parse(init?.body as string)).toEqual({ park: 6, of: 20 })
  })
})
