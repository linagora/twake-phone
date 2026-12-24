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

const start = async (store: MemoryStore, confirmNumbers = true, check?: (tenantId: string, trunks: Trunk[]) => void, more: { historyWriteTimeoutMs?: number } = {}) => {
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
          check?.(context!.tenantId, trunks)
          handed[context!.tenantId]!.push({ trunks: trunks.map(t => t.id), dids: dids.map(d => d.id) })
        }
      }) as unknown as TelephonyProvider
  }
  const registry = new ProviderRegistry(['A', 'B'].map(tenantId => ({ tenantId, type: 'recording', config: {} })), [factory])
  if (confirmNumbers) await checkNumbersOnce({ MULTI_TENANT: '1' }, store, registry.tenants())
  const app = await buildApp(registry, { ...more, store, confirmNumbers, admin: { adminRole: 'twakephone-admin', adminUsers: new Set(), orgAdminRoles: new Set(['owner']), platformToken: TOKEN } })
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

  it('logs the work number of a member that waits for the platform, then the refusal, and not at each hand-over', async () => {
    const store = await inUse()
    const { app, handed, owner, decide, last } = await start(store)
    await vi.waitFor(() => expect(last('A')).toBeDefined())
    const left: unknown[] = []
    const warn = app.log.warn.bind(app.log)
    app.log.warn = (...args: Parameters<typeof warn>) => {
      if ((args as unknown[])[1] === 'work numbers of members left out') left.push(args[0])
      warn(...args)
    }
    await store.upsertMapping({ tenantId: 'A', userId: 'alice', extension: '101' })
    await store.putOperatorState('A', 'member:alice', { workPhone: n(405) })
    const save = (id: string, first: number) =>
      app.inject({ method: 'PUT', url: `/api/v1/admin/trunks/${id}`, headers: owner('A'), payload: { auth: 'ip', domain: `${id}.example`, sources: [`192.0.2.${first / 10}`], codecs: ['PCMA'], defaultNumber: n(first), numbers: [{ first: n(first), last: n(first + 9) }] } })
    expect((await save('new', 400)).statusCode).toBe(201)
    expect((await save('other', 500)).statusCode).toBe(201)
    expect(left).toEqual([{ tenantId: 'A', reason: 'waiting for the platform', numbers: [n(405)] }])

    const before = handed.A!.length
    expect((await decide('A', { first: n(400), last: n(409), state: 'refused', reason: 'not_yours' })).statusCode).toBe(200)
    await vi.waitFor(() => expect(handed.A!.length).toBeGreaterThan(before), 3000)
    expect(left.slice(1)).toEqual([{ tenantId: 'A', reason: 'refused by the platform', numbers: [n(405)] }])
    await app.close()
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

  it('hands nothing to the SIP server, and takes no change, until the numbers in use are confirmed', async () => {
    const store = await inUse()
    const confirm = store.confirmNumbersInUse.bind(store)
    store.confirmNumbersInUse = async () => {
      throw new Error('the database is away')
    }
    const { app, handed, owner, refused } = await start(store)
    const add = () => app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/new', headers: owner('B'), payload: { auth: 'ip', domain: 'other.example', sources: ['192.0.2.40'], codecs: ['PCMA'], defaultNumber: n(400) } })
    const answer = await add()
    expect(answer.statusCode).toBe(503)
    expect(answer.json()).toMatchObject({ code: 'NUMBERS_NOT_READY' })
    expect(handed).toEqual({ A: [], B: [] })
    expect((await store.listTrunks('B')).map(t => t.id)).toEqual(['operator', 'second'])
    expect(await store.listAllNumberDecisions()).toEqual([])

    // Once they are, a change goes through and its own number waits: it was not in use.
    store.confirmNumbersInUse = confirm
    expect((await add()).statusCode).toBe(201)
    expect(handed.B!.at(-1)!.trunks).toEqual(['second'])
    await vi.waitFor(async () => expect(await refused('B')).toEqual(['operator NUMBERS_WAITING', 'new NUMBERS_WAITING']), 3000)
    await app.close()
  })

  it('answers a change while the confirmation of the numbers in use hangs', async () => {
    const store = await inUse()
    store.confirmNumbersInUse = () => new Promise(() => {})
    const { app, handed, owner } = await start(store, true, undefined, { historyWriteTimeoutMs: 20 })
    const answer = await app.inject({ method: 'DELETE', url: '/api/v1/admin/dids/desk', headers: owner('A') })
    expect([answer.statusCode, answer.json().code]).toEqual([503, 'NUMBERS_NOT_READY'])
    expect(await store.listDids('A')).toHaveLength(1)
    expect(handed).toEqual({ A: [], B: [] })
    await app.close()
  })

  it.each(['NUMBER_OTHER_TENANT', 'REGISTRATION_OTHER_TENANT'])('hands again a trunk refused at the start (%s), once the organisation that still had what it needs was handed its own', async code => {
    const store = await inUse()
    let held = true
    const { app, handed, refused, last } = await start(store, true, (tenant, trunks) => {
      if (tenant === 'B') held = false
      else if (held && trunks.length) throw Object.assign(new Error('another organisation has it'), { statusCode: 409, code, trunkId: 'operator' })
    })
    await vi.waitFor(() => expect(last('A')).toEqual({ trunks: [], dids: [] }))
    expect(await refused('A')).toEqual([`operator ${code}`])
    await vi.waitFor(() => expect(last('A')).toEqual({ trunks: ['operator'], dids: ['desk'] }), 3000)
    expect(await refused('A')).toBeUndefined()
    expect(handed.B).toHaveLength(1)
    await app.close()
  })

  it('says which direct numbers the platform has not confirmed, whether their trunk carries calls or not', async () => {
    const store = await inUse()
    const { app, owner, decide, last } = await start(store)
    await vi.waitFor(() => expect(last('A') && last('B')).toBeDefined())
    const held = async () => (await app.inject({ url: '/api/v1/admin/trunks/status', headers: owner('A') })).json<{ heldDids?: object[] }>().heldDids
    const desk = (last: string) => app.inject({ method: 'PUT', url: '/api/v1/admin/dids/desk', headers: owner('A'), payload: { trunkId: 'operator', first: n(300), last, target: '101' } })
    await store.upsertMapping({ tenantId: 'A', userId: 'olivia', extension: '101' })
    expect(await held()).toBeUndefined()

    // A range shortened then made whole again waits for the numbers it let go, and rings none meanwhile.
    expect((await desk(n(304))).statusCode).toBe(200)
    expect((await desk(n(309))).statusCode).toBe(200)
    expect(last('A')).toEqual({ trunks: ['operator'], dids: [] })
    expect(await held()).toEqual([{ id: 'desk', code: 'NUMBERS_WAITING' }])
    expect((await decide('A', { first: n(305), last: n(309), state: 'refused', reason: 'not_yours' })).statusCode).toBe(200)
    expect(await held()).toEqual([{ id: 'desk', code: 'NUMBERS_REFUSED' }])
    expect((await decide('A', { first: n(305), last: n(309), state: 'confirmed' })).statusCode).toBe(200)
    expect(await held()).toBeUndefined()
    await app.close()
  })

  it('lets another organisation be confirmed for the numbers one no longer declares, and keeps the refusals', async () => {
    const store = await inUse()
    const { app, owner, decide, refused, last } = await start(store)
    await vi.waitFor(() => expect(last('B')).toBeDefined())
    const write = async (tenant: string, method: 'PUT' | 'DELETE', path: string, payload?: object) => (await app.inject({ method, url: `/api/v1/admin/${path}`, headers: owner(tenant), ...(payload ? { payload } : {}) })).statusCode
    const trunk = (defaultNumber: string, numbers?: object[]) => ({ auth: 'ip', domain: 'operator.example', sources: ['192.0.2.40'], codecs: ['PCMA'], defaultNumber, ...(numbers ? { numbers } : {}) })
    const decisions = async (tenant: string) => (await store.listNumberDecisions(tenant)).map(d => `${d.first} ${d.last} ${d.state}`)

    // A write that fails takes no confirmation.
    const kept = store.deleteTrunk.bind(store)
    store.deleteTrunk = async () => {
      throw new Error('the database is away')
    }
    expect(await write('A', 'DELETE', 'trunks/operator')).toBe(500)
    expect(await decisions('A')).toEqual([`${n(100)} ${n(199)} confirmed`, `${n(300)} ${n(309)} confirmed`])
    store.deleteTrunk = kept

    // A block shortened, then a range of direct numbers removed.
    expect(await write('A', 'PUT', 'trunks/operator', trunk(n(100), [{ first: n(100), last: n(149) }]))).toBe(200)
    expect(await decisions('A')).toEqual([`${n(100)} ${n(149)} confirmed`, `${n(300)} ${n(309)} confirmed`])
    expect((await decide('B', { first: n(305), state: 'confirmed' })).statusCode).toBe(409)
    expect(await write('A', 'DELETE', 'dids/desk')).toBe(204)
    expect(await decisions('A')).toEqual([`${n(100)} ${n(149)} confirmed`])
    expect((await decide('B', { first: n(305), state: 'confirmed' })).statusCode).toBe(200)
    await vi.waitFor(() => expect(last('B')!.trunks).toEqual(['operator', 'second']))

    // The trunk removed: its numbers can be confirmed for B, except that what was refused to A stays refused to A.
    expect((await decide('A', { first: n(120), state: 'refused', reason: 'not_yours' })).statusCode).toBe(200)
    expect(await write('A', 'DELETE', 'trunks/operator')).toBe(204)
    expect(await decisions('A')).toEqual([`${n(120)} ${n(120)} refused`])
    expect(await write('B', 'PUT', 'trunks/third', trunk(n(100)))).toBe(201)
    expect(await refused('B')).toEqual(['third NUMBERS_WAITING'])
    expect((await decide('B', { first: n(100), state: 'confirmed' })).statusCode).toBe(200)
    await vi.waitFor(() => expect(last('B')!.trunks).toEqual(['operator', 'second', 'third']))
    expect(await write('A', 'PUT', 'trunks/again', trunk(n(120)))).toBe(201)
    expect(await write('A', 'PUT', 'trunks/other', trunk(n(130)))).toBe(201)
    expect(await refused('A')).toEqual(['again NUMBERS_REFUSED', 'other NUMBERS_WAITING'])
    await app.close()
  })

  it('frees at the next start the numbers it could not free after the change', async () => {
    const store = await inUse()
    const { app, owner, errors, last } = await start(store)
    await vi.waitFor(() => expect(last('A')).toBeDefined())
    const forget = store.forgetUndeclaredNumbers.bind(store)
    store.forgetUndeclaredNumbers = async () => {
      throw new Error('the database is away')
    }
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/admin/trunks/operator', headers: owner('A') })).statusCode).toBe(204)
    expect(await store.listNumberDecisions('A')).toHaveLength(2)
    expect(errors.map(e => e[1])).toContain('numbers no longer declared keep their confirmation for now')
    await app.close()

    store.forgetUndeclaredNumbers = forget
    const again = await start(store)
    await vi.waitFor(async () => expect(await store.listNumberDecisions('A')).toEqual([]))
    expect((await again.decide('B', { first: n(305), state: 'confirmed' })).statusCode).toBe(200)
    await again.app.close()
  })

  it('confirms nothing for a trunk that is being removed', async () => {
    const store = await inUse()
    const { app, owner, decide, last } = await start(store)
    await vi.waitFor(() => expect(last('A')).toBeDefined())
    const remove = store.deleteTrunk.bind(store)
    let release = () => {}
    const removing = new Promise<void>(started => {
      store.deleteTrunk = async (tenantId, id) => {
        started()
        await new Promise<void>(resolve => (release = resolve))
        return remove(tenantId, id)
      }
    })
    const gone = app.inject({ method: 'DELETE', url: '/api/v1/admin/trunks/operator', headers: owner('A') }).then(r => r.statusCode)
    await removing
    const decision = decide('A', { first: n(100), last: n(199), state: 'confirmed' }).then(r => r.statusCode)
    await new Promise(resolve => setTimeout(resolve, 20))
    release()
    expect(await gone).toBe(204)
    expect(await decision).toBe(409)
    expect(await store.listNumberDecisions('A')).toEqual([])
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
