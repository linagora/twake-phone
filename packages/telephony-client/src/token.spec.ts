import { afterEach, describe, expect, it, vi } from 'vitest'
import { TelephonyClient } from './index.js'

describe('TelephonyClient and its token', () => {
  afterEach(() => vi.unstubAllGlobals())

  /** A Gateway that takes one token only. */
  const clientWith = (accepted: string, getToken: (refused?: string) => Promise<string>) => {
    const sent: (string | null)[] = []
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const bearer = new Headers(init.headers).get('authorization')
      sent.push(bearer)
      return bearer === `Bearer ${accepted}` ? new Response(JSON.stringify({ id: 'alice' })) : new Response('{}', { status: 401 })
    })
    return { client: new TelephonyClient({ baseUrl: 'https://gw.example.test', getToken }), sent }
  }

  it('sends a request again, once, with the token renewed after the Gateway refused it', async () => {
    const { client, sent } = clientWith('second', async refused => (refused === 'first' ? 'second' : 'first'))
    await expect(client.getMe()).resolves.toEqual({ id: 'alice' })
    expect(sent).toEqual(['Bearer first', 'Bearer second'])
  })

  it('does so for a recording too', async () => {
    const { client, sent } = clientWith('second', async refused => (refused === 'first' ? 'second' : 'first'))
    await expect(client.getVoicemailAudio('1')).resolves.toBeInstanceOf(Blob)
    expect(sent).toEqual(['Bearer first', 'Bearer second'])
  })

  it('gives the refusal when the renewed token is the same', async () => {
    const { client, sent } = clientWith('other', async () => 'first')
    await expect(client.getMe()).rejects.toMatchObject({ status: 401 })
    expect(sent).toEqual(['Bearer first'])
  })

  it('gives the refusal, and why the token could not be renewed', async () => {
    const cause = new Error('signed out')
    const { client, sent } = clientWith('other', async refused => {
      if (refused) throw cause
      return 'first'
    })
    await expect(client.getMe()).rejects.toMatchObject({ message: 'Gateway 401 on /me', status: 401, cause })
    expect(sent).toEqual(['Bearer first'])
  })
})
