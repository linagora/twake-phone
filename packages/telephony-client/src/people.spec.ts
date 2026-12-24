import { afterEach, describe, expect, it, vi } from 'vitest'
import { TelephonyClient } from './index.js'

describe('TelephonyClient and people', () => {
  afterEach(() => vi.unstubAllGlobals())

  const answering = (body: object) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(body))
    vi.stubGlobal('fetch', fetchImpl)
    return { fetchImpl, client: new TelephonyClient({ baseUrl: 'https://gw.example.test', getToken: async () => 'token' }) }
  }

  it('sends what is searched in the body, so that no access log keeps it', async () => {
    const { client, fetchImpl } = answering({ items: [{ email: 'paul@acme.test' }] })
    expect(await client.searchPeople('paul')).toEqual([{ email: 'paul@acme.test' }])
    const [url, init] = fetchImpl.mock.calls[0]!
    expect([url, init?.method, init?.body]).toEqual(['https://gw.example.test/api/v1/people/search', 'POST', '{"q":"paul"}'])
  })

  it('finds the colleague of a number, or nobody', async () => {
    expect(await answering({ person: { name: 'Paul' } }).client.findColleague('201')).toEqual({ name: 'Paul' })
    expect(await answering({}).client.findColleague('202')).toBeUndefined()
  })
})
