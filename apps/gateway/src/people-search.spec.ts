import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp, type BuildOptions } from './app.js'
import { DevAuthenticator, type Authenticator } from './auth.js'
import type { ContactSearch } from './contact-search.js'
import { MemberAccounts } from './member-events.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'

describe('POST /people/search', () => {
  const opened: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    await Promise.all(opened.splice(0).map(close => close()))
  })

  const ALICE = { 'x-dev-user': 'alice', 'x-dev-tenant': 'acme' }
  const setup = async (options: Partial<BuildOptions> = {}) => {
    const app = await buildApp(new ProviderRegistry([]), { store: new MemoryStore(), auth: new DevAuthenticator(), ...options })
    opened.push(() => app.close())
    return {
      search: (payload: object, headers: Record<string, string> = ALICE) => app.inject({ method: 'POST', url: '/api/v1/people/search', headers, payload }),
      features: async () => (await app.inject({ url: '/api/v1/me', headers: ALICE })).json().features
    }
  }

  it('searches the contacts of the person of the token, whatever the request says', async () => {
    const contactSearch = vi.fn<ContactSearch>(async () => [])
    const { search } = await setup({ contactSearch })
    expect((await search({ q: ' dup ', user: 'bob@twake.local', email: 'bob@twake.local' })).json()).toEqual({ items: [] })
    expect(contactSearch.mock.calls).toEqual([['alice@twake.local', 'dup']])
    expect((await search({ q: 'dup' }, {})).statusCode).toBe(401)
    expect(contactSearch).toHaveBeenCalledOnce()
  })

  it('gives the name and the first email of a contact, or the one it has', async () => {
    const { search } = await setup({ contactSearch: async () => [{ name: 'Paul Dupont', emails: ['paul@example.com', 'p.dupont@example.com'] }, { emails: ['info@example.com'] }, { name: 'Plumber', emails: [] }] })
    expect((await search({ q: 'pa' })).json()).toEqual({ items: [{ name: 'Paul Dupont', email: 'paul@example.com' }, { email: 'info@example.com' }, { name: 'Plumber' }] })
  })

  describe('with members', () => {
    const setupMembers = async (contactSearch: ContactSearch) => {
      const store = new MemoryStore()
      const accounts = new MemberAccounts({ store, reserved: async () => [] })
      const member = (organizationId: string, username: string, fields: object) => accounts.apply('b2b.member.created', { organizationId, username, uuid: `uuid-${username}`, ...fields })
      await member('acme', 'paul', { displayName: 'Paul Dupont', extension: '201', email: 'paul@example.com', workspaceUrl: 'paul.workplace.test' })
      await member('other', 'carol', { displayName: 'Carol Petit', extension: '301', email: 'carol@example.com' })
      return { store, ...(await setup({ store, contactSearch })) }
    }

    it('gives a colleague their extension and their picture, by any of their emails, and nothing of another organisation', async () => {
      const { search } = await setupMembers(async () => [{ name: 'Dupont P.', emails: ['home@example.com', 'paul@example.com'] }, { name: 'Carol', emails: ['carol@example.com'] }])
      expect((await search({ q: 'pa' })).json()).toEqual({
        items: [{ name: 'Paul Dupont', email: 'paul@example.com', extension: '201', avatarUrl: 'https://paul.workplace.test/public/avatar?fallback=404' }, { name: 'Carol', email: 'carol@example.com' }]
      })
    })

    it('still gives the contacts when the members cannot be read', async () => {
      const { search, store } = await setupMembers(async () => [{ name: 'Dupont P.', emails: ['paul@example.com'] }])
      store.listOperatorState = async () => Promise.reject(new Error('down'))
      expect((await search({ q: 'pa' })).json()).toEqual({ items: [{ name: 'Dupont P.', email: 'paul@example.com' }] })
    })
  })

  it.each([{}, { q: 12 }, { q: ' a ' }, { q: 'x'.repeat(101) }])('refuses %j', async body => {
    const contactSearch = vi.fn<ContactSearch>(async () => [])
    const { search } = await setup({ contactSearch })
    const res = await search(body)
    expect([res.statusCode, res.json().code]).toEqual([400, 'PEOPLE_QUERY'])
    expect(contactSearch).not.toHaveBeenCalled()
  })

  it('says when the contacts do not answer, without why', async () => {
    const { search } = await setup({ contactSearch: async () => Promise.reject(new Error('http://side-service:81 refused')) })
    const res = await search({ q: 'pa' })
    expect([res.statusCode, res.json().code]).toEqual([503, 'PEOPLE_UNAVAILABLE'])
    expect(res.body).not.toContain('side-service')
  })

  it('counts the searches of each person', async () => {
    const { search } = await setup({ contactSearch: async () => [] })
    for (let i = 0; i < 60; i++) await search({ q: 'pa' })
    const res = await search({ q: 'pa' })
    expect([res.statusCode, res.json().code]).toEqual([429, 'PEOPLE_RATE'])
    expect((await search({ q: 'pa' }, { 'x-dev-user': 'bob', 'x-dev-tenant': 'acme' })).statusCode).toBe(200)
  })

  it('is off without its setting, or for a token that gives no email, and /me says so', async () => {
    const contactSearch = vi.fn<ContactSearch>(async () => [])
    const auth: Authenticator = { authenticate: async () => ({ userId: 'alice', tenantId: 'acme' }) }
    for (const options of [{}, { contactSearch, auth }]) {
      const { search, features } = await setup(options)
      expect((await search({ q: 'pa' })).statusCode).toBe(501)
      expect(await features()).not.toHaveProperty('peopleSearch')
    }
    expect(contactSearch).not.toHaveBeenCalled()
    expect(await (await setup({ contactSearch })).features()).toMatchObject({ peopleSearch: true })
  })
})
