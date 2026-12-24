import { describe, expect, it } from 'vitest'
import { buildApp } from './app.js'
import { parseDecision } from './number-routes.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'

const TOKEN = 'the-token-of-the-platform-service-of-the-tests'
const n = (i: number) => `+33199000${String(i).padStart(3, '0')}`
const by = { decidedBy: 'dashboard:alice' }

const setup = async () => {
  process.env.AUTH_MODE = 'dev'
  const store = new MemoryStore()
  for (const tenantId of ['A', 'B']) {
    await store.upsertTrunk({ tenantId, id: 'operator', config: { name: 'Operator', defaultNumber: n(100), numbers: [{ first: n(100), last: n(199) }] } as never })
  }
  await store.upsertDid({ tenantId: 'A', id: 'alice', trunkId: 'operator', first: n(300), last: n(300), target: '101' })
  const app = await buildApp(new ProviderRegistry([]), { store, admin: { adminRole: 'twakephone-admin', adminUsers: new Set(), orgAdminRoles: new Set(['owner']), platformToken: TOKEN } })
  const platform = (organization: string, token = TOKEN) => ({ authorization: `Bearer ${token}`, 'x-organization-id': organization })
  const owner = (tenant: string) => ({ 'x-dev-user': 'olivia', 'x-dev-tenant': tenant, 'x-dev-org-role': 'owner' })
  const claims = async (headers: Record<string, string>) => (await app.inject({ url: '/api/v1/admin/numbers/claims', headers })).json<{ items: Record<string, unknown>[] }>().items
  const decide = (headers: Record<string, string>, payload: object) => app.inject({ method: 'PUT', url: '/api/v1/admin/numbers/decisions', headers, payload })
  return { app, store, platform, owner, claims, decide }
}

describe('parseDecision', () => {
  it('takes a range in E.164 confirmed, or refused for a reason of the list, and who decided', () => {
    expect(parseDecision({ first: n(100), state: 'confirmed', ...by })).toEqual({ first: n(100), last: n(100), state: 'confirmed', ...by })
    expect(parseDecision({ first: n(100), last: n(199), state: 'refused', reason: 'not_yours', ...by })).toEqual({ first: n(100), last: n(199), state: 'refused', reason: 'not_yours', ...by })
    for (const body of [
      undefined,
      { first: '0199000100', state: 'confirmed', ...by },
      { first: n(199), last: n(100), state: 'confirmed', ...by },
      { first: n(100), last: `${n(100)}0`, state: 'confirmed', ...by },
      { first: n(100), state: 'waiting', ...by },
      { first: n(100), state: 'refused', ...by },
      { first: n(100), state: 'refused', reason: 'because', ...by },
      { first: n(100), state: 'confirmed', reason: 'other', ...by },
      { first: n(100), state: 'confirmed' },
      { first: n(100), state: 'confirmed', decidedBy: 'a b' },
      { first: n(100), state: 'confirmed', decidedBy: 'x'.repeat(129) }
    ]) {
      expect(() => parseDecision(body), JSON.stringify(body)).toThrow(expect.objectContaining({ statusCode: 400, code: 'NUMBERS_INVALID' }))
    }
  })
})

describe('the numbers of an organisation and the platform', () => {
  it('shows the administrators of an organisation and the platform where its numbers stand, and no one else', async () => {
    const { app, platform, owner, claims } = await setup()
    const waiting = [
      { trunkId: 'operator', first: n(100), last: n(199), state: 'waiting' },
      { trunkId: 'operator', first: n(300), last: n(300), state: 'waiting' }
    ]
    expect(await claims(owner('A'))).toEqual(waiting)
    expect(await claims(platform('A'))).toEqual(waiting)
    expect(await claims(platform('B'))).toEqual([waiting[0]])
    const url = '/api/v1/admin/numbers/claims'
    expect((await app.inject({ url, headers: { 'x-dev-user': 'bob', 'x-dev-tenant': 'A' } })).statusCode).toBe(403)
    expect((await app.inject({ url, headers: platform('A', `${TOKEN}x`) })).statusCode).toBe(401)
    expect((await app.inject({ url })).statusCode).toBe(401)
  })

  it('lets the platform alone decide, for the organisation it names', async () => {
    const { store, platform, owner, claims, decide } = await setup()
    const confirm = { first: n(100), last: n(149), state: 'confirmed', ...by }
    for (const [headers, status] of [[owner('A'), 403], [{ 'x-dev-user': 'root', 'x-dev-tenant': 'A', 'x-dev-roles': 'twakephone-admin' }, 403], [platform('A', `${TOKEN}x`), 401], [{}, 401]] as const) {
      expect((await decide(headers, confirm)).statusCode).toBe(status)
    }
    expect(await store.listAllNumberDecisions()).toEqual([])
    const res = await decide(platform('A'), confirm)
    expect(res.statusCode).toBe(200)
    expect(res.json().items[0]).toEqual({ trunkId: 'operator', first: n(100), last: n(199), state: 'waiting', confirmed: [{ first: n(100), last: n(149) }] })
    expect((await store.listNumberDecisions('A'))[0]).toMatchObject({ tenantId: 'A', state: 'confirmed', decidedBy: 'dashboard:alice' })
    expect((await decide(platform('A'), { first: n(150), last: n(199), state: 'confirmed', ...by })).json().items[0]).toMatchObject({ state: 'confirmed' })
    expect((await decide(platform('A'), { first: n(300), state: 'refused', reason: 'proof_needed', ...by })).json().items[1]).toMatchObject({ state: 'refused', reason: 'proof_needed' })
    // What the organisation reads: its own numbers, the reason of the list, nothing of who decided.
    expect(await claims(owner('A'))).toEqual([
      { trunkId: 'operator', first: n(100), last: n(199), state: 'confirmed' },
      { trunkId: 'operator', first: n(300), last: n(300), state: 'refused', reason: 'proof_needed' }
    ])
    expect((await claims(owner('B')))[0]).toMatchObject({ state: 'waiting' })
  })

  it('refuses a decision on numbers the organisation does not declare, or confirmed for another one', async () => {
    const { store, platform, decide } = await setup()
    for (const range of [{ first: n(300) }, { first: n(190), last: n(205) }, { first: n(400), last: n(410) }]) {
      const res = await decide(platform('B'), { ...range, state: 'confirmed', ...by })
      expect([res.statusCode, res.json().code], JSON.stringify(range)).toEqual([409, 'NUMBERS_NOT_DECLARED'])
    }
    expect((await decide(platform('B'), { first: n(100), state: 'bad', ...by })).json()).toMatchObject({ statusCode: 400, code: 'NUMBERS_INVALID' })
    expect((await decide(platform('A'), { first: n(100), last: n(120), state: 'confirmed', ...by })).statusCode).toBe(200)
    const taken = await decide(platform('B'), { first: n(120), last: n(130), state: 'confirmed', ...by })
    expect(taken.json()).toMatchObject({ statusCode: 409, code: 'NUMBERS_TAKEN' })
    expect(await store.listNumberDecisions('B')).toEqual([])
    // Refusing them for B is still possible: it takes nothing from A.
    expect((await decide(platform('B'), { first: n(120), last: n(130), state: 'refused', reason: 'not_yours', ...by })).statusCode).toBe(200)
    expect((await store.listNumberDecisions('A')).map(d => `${d.first} ${d.last} ${d.state}`)).toEqual([`${n(100)} ${n(120)} confirmed`])
  })
})
