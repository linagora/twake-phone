import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp, type BuildOptions } from './app.js'
import { DevAuthenticator, type Authenticator } from './auth.js'
import type { ContactSearch } from './contact-search.js'
import { MEMBER, MemberAccounts, type MemberRecord } from './member-events.js'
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
      return { store, member, ...(await setup({ store, contactSearch })) }
    }
    const names = async (res: Promise<{ json: () => { items: { name?: string; email?: string }[] } }>) => (await res).json().items.map(p => p.name ?? p.email)

    it.each(['élo', 'ELO', 'garcia elo', 'e.garcia', 'e.garcia@example.com'])('finds a colleague who is not a contact with %j', async q => {
      const { search, member } = await setupMembers(async () => [])
      await member('acme', 'elodie', { displayName: 'Élodie García', extension: '202', email: 'E.Garcia@example.com' })
      expect((await search({ q })).json()).toEqual({ items: [{ name: 'Élodie García', email: 'e.garcia@example.com', extension: '202' }] })
    })

    it.each([
      ['Łukasz Sørensen', 'lukasz sorensen'],
      ["Sean O'Brien", 'O’Brien'],
      ["Sean O'Brien", 'obrien'],
      ['Jean-Pierre Groß', 'jean pierre gross'],
      ['Jean Pierre', 'jean-pierre']
    ])('finds %s with %s', async (displayName, q) => {
      const { search, member } = await setupMembers(async () => [])
      await member('acme', 'x', { displayName, email: 'x@example.com' })
      expect(await names(search({ q }))).toEqual([displayName])
    })

    it.each(['carol', 'example', 'example.com', '201', '--'])('finds no colleague with %j', async q => {
      const { search } = await setupMembers(async () => [])
      expect(await names(search({ q }))).toEqual([])
    })

    it('no longer finds a colleague who left or whose account is off', async () => {
      const { store } = await setupMembers(async () => [])
      const [paul] = await store.listOperatorState('acme', MEMBER)
      for (const gone of [{ deleted: true }, { disabled: true }]) {
        store.listOperatorState = async () => [{ ...paul!, value: { ...(paul!.value as MemberRecord), ...gone } }]
        const app = await setup({ store, contactSearch: async () => [] })
        expect(await names(app.search({ q: 'paul' }))).toEqual([])
      }
    })

    it('gives the colleagues first, one row for each email, 20 at most', async () => {
      const others = Array.from({ length: 19 }, (_, i) => ({ name: `Pat ${i}`, emails: [`pat${i}@example.org`] }))
      const { search, member } = await setupMembers(async () => [others[0]!, ...others, { name: 'Dupont P.', emails: ['paul@example.com'] }])
      await member('acme', 'pam', { displayName: 'Pam Adam', extension: '203', email: 'pam@example.com' })
      const found = await names(search({ q: 'pa' }))
      expect(found.slice(0, 4)).toEqual(['Pam Adam', 'Paul Dupont', 'Pat 0', 'Pat 1'])
      expect([found.length, new Set(found).size]).toEqual([20, 20])
    })

    it('keeps those who can be called when more than 20 colleagues match', async () => {
      const { search, member } = await setupMembers(async () => [])
      for (let i = 0; i < 25; i++) await member('acme', `mar${i}`, { displayName: `Marc ${i}`, email: `mar${i}@example.com` })
      await member('acme', 'marie', { displayName: 'Marie Zimmer', extension: '204', email: 'marie@example.com' })
      const found = await names(search({ q: 'mar' }))
      expect([found.length, found[0]]).toEqual([20, 'Marie Zimmer'])
    })

    it('still gives the colleagues when the contacts do not answer', async () => {
      const { search } = await setupMembers(async () => Promise.reject(new Error('down')))
      expect(await names(search({ q: 'paul' }))).toEqual(['Paul Dupont'])
      expect((await search({ q: 'nobody' })).statusCode).toBe(503)
    })

    it('does not say that nobody matches when the members cannot be read', async () => {
      const { search, store } = await setupMembers(async () => [])
      store.listOperatorState = async () => Promise.reject(new Error('down'))
      expect((await search({ q: 'paul' })).statusCode).toBe(503)
    })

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
