import { afterEach, describe, expect, it, vi } from 'vitest'
import { TelephonyClient, type TrunkInput } from './index.js'

describe('TelephonyClient and trunks', () => {
  afterEach(() => vi.unstubAllGlobals())

  const trunk = { domain: 'sip.operator.example' } as TrunkInput
  const sent = async (onlyNew?: boolean) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ id: 'main' }))
    vi.stubGlobal('fetch', fetchImpl)
    const client = new TelephonyClient({ baseUrl: 'https://gw.example.test', getToken: async () => 'token' })
    await client.setTrunk('main', trunk, onlyNew === undefined ? undefined : { onlyNew })
    const [url, init] = fetchImpl.mock.calls[0]!
    return { url, method: init?.method, onlyNew: new Headers(init?.headers).get('if-none-match') }
  }

  it('creates a trunk and never replaces one when asked for a new one only', async () => {
    expect(await sent(true)).toEqual({ url: 'https://gw.example.test/api/v1/admin/trunks/main', method: 'PUT', onlyNew: '*' })
    expect((await sent(false)).onlyNew).toBeNull()
    expect((await sent()).onlyNew).toBeNull()
  })
})
