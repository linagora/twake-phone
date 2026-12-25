import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.js'
import { TicketStore } from './auth.js'
import { StoreDirectory } from './directory.js'
import { EventBus } from './events.js'
import { MemberAccounts } from './member-events.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'

const closing: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const close of closing.splice(0)) await close()
})

const start = async () => {
  process.env.AUTH_MODE = 'dev'
  const store = new MemoryStore()
  const accounts = new MemberAccounts({ store, reserved: async () => [] })
  const app = await buildApp(new ProviderRegistry([], []), {
    store,
    bus: new EventBus(),
    directory: new StoreDirectory(store),
    tickets: new TicketStore(),
    memberAccounts: accounts,
    admin: { adminRole: 'twakephone-admin', adminUsers: new Set(['A:alice']) },
    sessionCheckMs: 20
  })
  closing.push(() => app.close())
  let minute = 0
  const said = (event: string, uuid: string, over: object = {}) => accounts.apply(`b2b.member.${event}`, { organizationId: 'A', uuid, timestamp: `2026-12-25T10:${String(minute++).padStart(2, '0')}:00.000Z`, ...over })
  const ask = (user: string, method: 'GET' | 'POST', url: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${url}`, headers: { 'x-dev-user': user, 'x-dev-tenant': 'A' }, ...(payload ? { payload } : {}) })
  return { app, said, ask }
}

const ROUTES: ['GET' | 'POST', string, object?][] = [
  ['GET', '/me'],
  ['GET', '/calls/history'],
  ['GET', '/me/endpoints'],
  ['POST', '/people/search', { q: 'bob' }],
  ['POST', '/people/lookup', { number: '102' }],
  ['POST', '/ws-ticket'],
  ['GET', '/admin/members']
]

describe('a member the platform deleted or disabled', () => {
  it.each(['deleted', 'disabled'])('is refused on every route once %s, an administrator too', async event => {
    const { said, ask } = await start()
    await said('created', 'alice', { extension: '101' })
    for (const [method, url, payload] of ROUTES) expect((await ask('alice', method, url, payload)).statusCode, url).not.toBe(403)
    await said(event, 'alice')
    for (const [method, url, payload] of ROUTES) {
      const res = await ask('alice', method, url, payload)
      expect(res.statusCode, url).toBe(403)
      expect(res.json(), url).toMatchObject({ code: 'MEMBER_INACTIVE' })
    }
  })

  it('is let in again once enabled, and someone the platform never spoke of is let in as before', async () => {
    const { said, ask } = await start()
    await said('created', 'alice', { extension: '101' })
    await said('disabled', 'alice')
    expect((await ask('alice', 'GET', '/me')).statusCode).toBe(403)
    await said('enabled', 'alice')
    expect((await ask('alice', 'GET', '/me')).json()).toMatchObject({ id: 'alice', extension: '101' })
    expect((await ask('carol', 'GET', '/me')).statusCode).toBe(200)
  })

  it('has their open event stream closed, and no new one opened', async () => {
    const { app, said, ask } = await start()
    await said('created', 'alice', { extension: '101' })
    await app.listen({ port: 0 })
    const port = (app.server.address() as { port: number }).port
    const ticket = async () => (await ask('alice', 'POST', '/ws-ticket')).json<{ ticket: string }>().ticket
    const open = (t: string) =>
      new Promise<{ closed: Promise<number> }>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws?ticket=${t}`)
        const closed = new Promise<number>(done => (ws.onclose = e => (done(e.code), reject(new Error(`closed ${e.code}`)))))
        ws.onmessage = () => resolve({ closed })
      })
    // A ticket taken just before: it opens nothing afterwards.
    const [first, late] = [await ticket(), await ticket()]
    const stream = await open(first)
    await said('deleted', 'alice')
    expect(await stream.closed).toBe(1008)
    await expect(open(late)).rejects.toThrow('closed 1008')
  })
})
