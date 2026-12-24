import { describe, expect, it, vi } from 'vitest'
import type { ProviderFactory, TelephonyProvider } from '@twake/telephony-provider-sdk'
import type { DidRange, Trunk } from '@twake/telephony-types'
import { buildApp } from './app.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'
import { checkNumbersOnce } from './trunks.js'

const TOKEN = 'the-token-of-the-platform-service-of-the-tests'
const n = (i: number) => `+33199000${String(i).padStart(3, '0')}`
const config = (defaultNumber: string, numbers?: { first: string; last: string }[]) => ({ auth: 'ip', domain: 'operator.example', codecs: ['PCMA'], numberFormat: 'e164', defaultNumber, ...(numbers ? { numbers } : {}) }) as never

/** A store with what two organisations declared before numbers were confirmed: B declares some of the numbers of A. */
const inUse = async () => {
  const store = new MemoryStore()
  await store.upsertTrunk({ tenantId: 'A', id: 'operator', config: config(n(100), [{ first: n(100), last: n(199) }]) })
  await store.upsertDid({ tenantId: 'A', id: 'desk', trunkId: 'operator', first: n(300), last: n(309), target: '101' })
  await store.upsertTrunk({ tenantId: 'B', id: 'operator', config: config(n(305)) })
  await store.upsertTrunk({ tenantId: 'B', id: 'second', config: config(n(500)) })
  return store
}

const start = async (store: MemoryStore, confirmNumbers = true) => {
  process.env.AUTH_MODE = 'dev'
  const handed: Record<string, { trunks: string[]; dids: string[] }[]> = { A: [], B: [] }
  const factory: ProviderFactory<unknown> = {
    type: 'recording',
    create: (_config, context) =>
      ({
        getStatus: () => 'CONNECTED',
        getCapabilities: async () => ({ trunks: true }),
        subscribe: async function* () {},
        close: async () => {},
        setTrunks: async (trunks: Trunk[], dids: DidRange[]) => {
          handed[context!.tenantId]!.push({ trunks: trunks.map(t => t.id), dids: dids.map(d => d.id) })
        }
      }) as unknown as TelephonyProvider
  }
  const registry = new ProviderRegistry(['A', 'B'].map(tenantId => ({ tenantId, type: 'recording', config: {} })), [factory])
  if (confirmNumbers) await checkNumbersOnce({ MULTI_TENANT: '1' }, store, registry.tenants())
  const app = await buildApp(registry, { store, confirmNumbers, admin: { adminRole: 'twakephone-admin', adminUsers: new Set(), orgAdminRoles: new Set(['owner']), platformToken: TOKEN } })
  const errors: unknown[][] = []
  const write = app.log.error.bind(app.log)
  app.log.error = (...args: Parameters<typeof write>) => (errors.push(args), write(...args))
  registry.startAll()
  const owner = (tenant: string) => ({ 'x-dev-user': 'olivia', 'x-dev-tenant': tenant, 'x-dev-org-role': 'owner' })
  const decide = (tenant: string, payload: object) =>
    app.inject({ method: 'PUT', url: '/api/v1/admin/numbers/decisions', headers: { authorization: `Bearer ${TOKEN}`, 'x-organization-id': tenant }, payload: { decidedBy: 'dashboard:alice', ...payload } })
  const refused = async (tenant: string) => (await app.inject({ url: '/api/v1/admin/trunks/status', headers: owner(tenant) })).json<{ refused?: { id: string; code: string }[] }>().refused?.map(r => `${r.id} ${r.code}`)
  const last = (tenant: string) => handed[tenant]!.at(-1)
  return { app, handed, errors, owner, decide, refused, last }
}

describe('trunks and the numbers the platform confirmed', () => {
  it('confirms the numbers in use at the first start, then holds back what is not confirmed until the platform decides', async () => {
    const store = await inUse()
    const { app, errors, owner, decide, refused, last } = await start(store)
    await vi.waitFor(() => expect(last('B')).toBeDefined())
    // B presents a direct number of A: A, whose trunk is the oldest, keeps it, and that trunk of B waits.
    expect(last('A')).toEqual({ trunks: ['operator'], dids: ['desk'] })
    expect(last('B')).toEqual({ trunks: ['second'], dids: [] })
    expect(errors.map(e => e[0])).toContainEqual({ tenantId: 'B', takenBy: 'A', first: n(305), last: n(305) })
    expect(await refused('A')).toBeUndefined()
    expect(await refused('B')).toEqual(['operator NUMBERS_WAITING'])
    expect((await store.listNumberDecisions('A')).every(d => d.decidedBy === 'migration')).toBe(true)

    // A trunk written afterwards is kept, and waits for its number.
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/new', headers: owner('A'), payload: { auth: 'ip', domain: 'other.example', sources: ['192.0.2.40'], codecs: ['PCMA'], defaultNumber: n(400) } })).statusCode).toBe(201)
    expect(last('A')).toEqual({ trunks: ['operator'], dids: ['desk'] })
    expect(await refused('A')).toEqual(['new NUMBERS_WAITING'])
    expect((await decide('A', { first: n(400), state: 'confirmed' })).statusCode).toBe(200)
    await vi.waitFor(() => expect(last('A')!.trunks).toEqual(['operator', 'new']))
    expect(await refused('A')).toBeUndefined()

    // A refusal takes the trunk back, and the direct numbers refused with a trunk that stays.
    expect((await decide('A', { first: n(400), state: 'refused', reason: 'not_yours' })).statusCode).toBe(200)
    expect((await decide('A', { first: n(300), last: n(309), state: 'refused', reason: 'proof_needed' })).statusCode).toBe(200)
    await vi.waitFor(() => expect(last('A')).toEqual({ trunks: ['operator'], dids: [] }))
    expect(await refused('A')).toEqual(['new NUMBERS_REFUSED'])
    await app.close()

    // Another start: nothing more is confirmed, and what was refused stays so.
    const before = await store.listAllNumberDecisions()
    await store.upsertTrunk({ tenantId: 'B', id: 'third', config: config(n(600)) })
    const again = await start(store)
    await vi.waitFor(() => expect(again.last('B')).toBeDefined())
    expect(again.last('A')).toEqual({ trunks: ['operator'], dids: [] })
    expect(again.last('B')).toEqual({ trunks: ['second'], dids: [] })
    expect(await again.refused('B')).toEqual(['operator NUMBERS_WAITING', 'third NUMBERS_WAITING'])
    expect(await store.listAllNumberDecisions()).toEqual(before)
    expect(again.errors).toEqual([])
    await again.app.close()
  })

  it('starts with the same numbers declared by two organisations: one has them, never both, and the other waits', async () => {
    const store = new MemoryStore()
    const block = { first: n(100), last: n(109) }
    for (const tenantId of ['A', 'B']) {
      await store.upsertTrunk({ tenantId, id: 'operator', config: config(n(100), [block]) })
      await store.upsertDid({ tenantId, id: 'desk', trunkId: 'operator', first: n(105), last: n(105), target: '101' })
    }
    // The first start confirms the numbers in use, the next one finds one organisation confirmed and the other waiting.
    for (let i = 0; i < 2; i++) {
      const { app, refused, last } = await start(store)
      await vi.waitFor(() => expect(last('A') && last('B')).toBeDefined())
      expect(last('A')).toEqual({ trunks: ['operator'], dids: ['desk'] })
      expect(last('B')).toEqual({ trunks: [], dids: [] })
      expect(await refused('B')).toEqual(['operator NUMBERS_WAITING'])
      expect((await store.listNumberDecisions('A')).map(d => [d.first, d.last, d.state])).toEqual([[n(100), n(109), 'confirmed']])
      expect(await store.listNumberDecisions('B')).toEqual([])
      await app.close()
    }
  })

  it('takes nothing from the SIP server while the numbers in use could not be confirmed', async () => {
    const store = await inUse()
    store.confirmNumbersInUse = async () => {
      throw new Error('the database is away')
    }
    const { app, handed, owner, refused } = await start(store)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(handed).toEqual({ A: [], B: [] })
    // A change meanwhile hands every trunk, as before numbers were confirmed.
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/new', headers: owner('B'), payload: { auth: 'ip', domain: 'other.example', sources: ['192.0.2.40'], codecs: ['PCMA'], defaultNumber: n(400) } })).statusCode).toBe(201)
    expect(handed.B!.at(-1)!.trunks).toEqual(['operator', 'second', 'new'])
    expect(await refused('B')).toBeUndefined()
    expect(await store.listAllNumberDecisions()).toEqual([])
    await app.close()
  })

  it('holds nothing back on a platform of one organisation', async () => {
    const store = await inUse()
    const { app, last } = await start(store, false)
    await vi.waitFor(() => expect(last('B')).toBeDefined())
    expect(last('B')!.trunks).toEqual(['operator', 'second'])
    expect(await store.listAllNumberDecisions()).toEqual([])
    await app.close()
  })
})
