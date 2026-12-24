import { afterEach, describe, expect, it } from 'vitest'
import { buildApp, type BuildOptions } from './app.js'
import { DevAuthenticator } from './auth.js'
import { MemberAccounts } from './member-events.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'

let close: (() => Promise<unknown>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
})

const PICTURE = 'https://paul.workplace.test/public/avatar?fallback=404'

const setup = async (options: Partial<BuildOptions> = {}) => {
  const store = new MemoryStore()
  const accounts = new MemberAccounts({ store, reserved: async () => [] })
  const member = (organizationId: string, username: string, fields: object) => accounts.apply('b2b.member.created', { organizationId, username, uuid: `uuid-${username}`, ...fields })
  await member('acme', 'paul', { displayName: 'Paul Dupont', extension: '201', workPhone: '+33199000101', email: 'paul@acme.test', workspaceUrl: 'paul.workplace.test' })
  await member('other', 'carol', { displayName: 'Carol Petit', extension: '301', email: 'carol@other.test' })
  const app = await buildApp(new ProviderRegistry([]), { store, auth: new DevAuthenticator(), ...options })
  close = () => app.close()
  const headers = { 'x-dev-user': 'alice', 'x-dev-tenant': 'acme' }
  const post = (url: string, payload: object, as: Record<string, string> = headers) => app.inject({ method: 'POST', url: `/api/v1${url}`, headers: as, payload })
  return { app, store, post, headers }
}

describe('POST /people/lookup', () => {
  it('gives the colleague who has a number, never one of another organisation', async () => {
    const { post } = await setup()
    const paul = { person: { name: 'Paul Dupont', email: 'paul@acme.test', extension: '201', avatarUrl: PICTURE } }
    expect((await post('/people/lookup', { number: '201' })).json()).toEqual(paul)
    expect((await post('/people/lookup', { number: '0199000101' })).json()).toEqual(paul)
    expect((await post('/people/lookup', { number: '301' })).json()).toEqual({})
  })

  it('refuses what is not a number, and who is not signed in', async () => {
    const { post } = await setup()
    expect((await post('/people/lookup', { number: 201 })).statusCode).toBe(400)
    expect((await post('/people/lookup', { number: '2'.repeat(65) })).statusCode).toBe(400)
    expect((await post('/people/lookup', { number: '201' }, {})).statusCode).toBe(401)
  })

  it('counts the numbers each person asks, so that nobody reads every extension', async () => {
    const { post } = await setup()
    for (let i = 0; i < 60; i++) await post('/people/lookup', { number: '201' })
    const res = await post('/people/lookup', { number: '201' })
    expect([res.statusCode, res.json().code]).toEqual([429, 'PEOPLE_RATE'])
  })
})
