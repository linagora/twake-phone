import { afterEach, describe, expect, it, vi } from 'vitest'
import { contactSearch, contactSearchFromEnv } from './contact-search.js'

const SECRET = 'shared-secret'
const CONFIG = { CONTACTS_SEARCH_URL: 'http://side-service:81/', CONTACTS_SEARCH_SECRET: SECRET, AUTH_MODE: 'oidc' }

const answering = (answer: () => Promise<Response>) => {
  const fetchImpl = vi.fn<typeof fetch>(answer)
  return { fetchImpl, search: contactSearch({ url: 'http://side-service:81/', secret: SECRET, fetchImpl, timeoutMs: 50 }) }
}

describe('contactSearch', () => {
  it('asks for the contacts of the person, with the shared secret', async () => {
    const { fetchImpl, search } = answering(async () => Response.json([]))
    await search('alice@acme.test', 'dup')
    const [url, init] = fetchImpl.mock.calls[0]!
    expect(url).toBe('http://side-service:81/api/people/search')
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${SECRET}`)
    expect(JSON.parse(init?.body as string)).toEqual({ user: 'alice@acme.test', q: 'dup', objectTypes: ['contact'], limit: 20, offset: 0 })
  })

  it('gives every email of a contact, one without an email too, and leaves out what it cannot read', async () => {
    const { search } = answering(async () =>
      Response.json([
        { names: [{ displayName: ' Paul Dupont ' }], emailAddresses: [{ value: 'paul@home.test' }, { value: 'Paul@Acme.test' }] },
        { emailAddresses: [{ value: 'info@shop.test' }] },
        { names: [{ displayName: 'Plumber' }] },
        { names: [], emailAddresses: [{ value: 12 }] },
        null
      ])
    )
    expect(await search('alice@acme.test', 'p')).toEqual([{ name: 'Paul Dupont', emails: ['paul@home.test', 'paul@acme.test'] }, { emails: ['info@shop.test'] }, { name: 'Plumber', emails: [] }])
  })

  it('gives 20 contacts at most, whatever the answer holds', async () => {
    const { search } = answering(async () => Response.json(Array.from({ length: 30 }, (_, i) => ({ emailAddresses: [{ value: `p${i}@acme.test` }] }))))
    expect(await search('alice@acme.test', 'p')).toHaveLength(20)
  })

  it('fails without the secret in the error, on a refusal, another answer or no answer in time', async () => {
    const refusal = await answering(async () => new Response('no', { status: 401 })).search('a@acme.test', 'p').then(() => '', (e: Error) => e.message)
    expect(refusal).toContain('401')
    expect(refusal).not.toContain(SECRET)
    await expect(answering(async () => Response.json({ items: [] })).search('a@acme.test', 'p')).rejects.toThrow()
    const slow = vi.fn<typeof fetch>((_url, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason as Error))))
    await expect(contactSearch({ url: 'http://side-service:81', secret: SECRET, fetchImpl: slow, timeoutMs: 20 })('a@acme.test', 'p')).rejects.toThrow()
  })
})

describe('contactSearchFromEnv', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('is off without its settings', () => {
    expect(contactSearchFromEnv({ AUTH_MODE: 'oidc' })).toBeUndefined()
  })

  it('refuses half of its settings, or an address that is not http, without saying the secret', () => {
    expect(() => contactSearchFromEnv({ ...CONFIG, CONTACTS_SEARCH_SECRET: '' })).toThrow(/CONTACTS_SEARCH_SECRET/)
    expect(() => contactSearchFromEnv({ ...CONFIG, CONTACTS_SEARCH_URL: undefined })).toThrow(/CONTACTS_SEARCH_URL/)
    expect(() => contactSearchFromEnv({ ...CONFIG, CONTACTS_SEARCH_URL: 'side-service:81' })).toThrow(/CONTACTS_SEARCH_URL/)
  })

  it.each(['cozy', 'jwt', 'dev', undefined])('refuses AUTH_MODE %s, where the person may choose their email', AUTH_MODE => {
    expect(() => contactSearchFromEnv({ ...CONFIG, AUTH_MODE })).toThrow(/AUTH_MODE/)
  })

  it('searches with its settings', async () => {
    vi.stubGlobal('fetch', async () => Response.json([{ emailAddresses: [{ value: 'paul@acme.test' }] }]))
    expect(await contactSearchFromEnv(CONFIG)!('alice@acme.test', 'p')).toEqual([{ emails: ['paul@acme.test'] }])
  })
})
