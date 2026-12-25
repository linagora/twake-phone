import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProviderContext, ProviderFactory, TelephonyProvider } from '@twake/telephony-provider-sdk'
import type { DidRange, Trunk } from '@twake/telephony-types'
import { buildApp } from './app.js'
import { OrganisationPhones } from './organisation-phones.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'

const TOKEN = 'the-token-of-the-platform-service-of-the-tests'
const KEY = Buffer.alloc(32, 7)
const n = (i: number) => `+33199000${String(i).padStart(3, '0')}`
const LINE = { auth: 'register', domain: 'operator.example', username: 'line', password: 'not-a-real-one', codecs: ['PCMA'], defaultNumber: n(100), numbers: [{ first: n(100), last: n(109) }] }

let close: (() => Promise<unknown>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
})

/** Two organisations, `old` with a trunk and a direct number in use, on a SIP server that gives a number to one of them only. */
const setup = async (confirmNumbers = true) => {
  process.env.AUTH_MODE = 'dev'
  const store = new MemoryStore()
  const server = { numbers: new Map<string, string[]>(), registrations: new Map<string, string[]>(), ended: [] as string[], down: false }
  const factory: ProviderFactory<unknown> = {
    type: 'recording',
    create: (_config, context?: ProviderContext) =>
      ({
        getStatus: () => 'CONNECTED',
        getCapabilities: async () => ({ trunks: true }),
        subscribe: async function* () {},
        close: async () => undefined,
        setTrunks: async (trunks: Trunk[], dids: DidRange[]) => {
          const mine = [...trunks.map(t => ({ trunkId: t.id, number: t.defaultNumber })), ...dids.map(d => ({ trunkId: d.trunkId, number: d.first }))]
          const taken = mine.find(({ number }) => [...server.numbers].some(([tenant, theirs]) => tenant !== context!.tenantId && theirs.includes(number)))
          if (taken) throw Object.assign(new Error('another organisation has it'), { statusCode: 409, code: 'NUMBER_OTHER_TENANT', trunkId: taken.trunkId, numbers: [taken.number] })
          server.numbers.set(context!.tenantId, mine.map(m => m.number))
          server.registrations.set(context!.tenantId, trunks.flatMap(t => t.username ?? []))
        }
      }) as unknown as TelephonyProvider,
    release: async (_config, { tenantId }) => void server.ended.push(tenantId),
    forget: async (_config, { tenantId }) => {
      if (server.down) throw new Error('no reply')
      server.numbers.delete(tenantId)
      server.registrations.delete(tenantId)
    }
  }
  const registry = new ProviderRegistry([], [factory])
  const phones = new OrganisationPhones({ store, registry, settingsFor: () => ({ type: 'recording', config: {} }) })
  const app = await buildApp(registry, { store, secretsKey: KEY, confirmNumbers, admin: { adminRole: 'twakephone-admin', adminUsers: new Set(), orgAdminRoles: new Set(['owner']), platformToken: TOKEN } })
  close = () => app.close()
  let minute = 0
  const now = () => `2026-12-24T10:${String(minute++).padStart(2, '0')}:00.000Z`
  const seats = (organizationId: string, phoneSeats: number) => phones.apply('b2b.organization.updated', { organizationId, phoneSeats, timestamp: now() })
  const deleted = (timestamp = now()) => phones.apply('b2b.organization.deleted', { organizationId: 'old', timestamp })
  const owner = (tenant: string) => ({ 'x-dev-user': 'olivia', 'x-dev-tenant': tenant, 'x-dev-org-role': 'owner' })
  const answer = async (res: Promise<{ statusCode: number; json: () => { code?: string } }>) => {
    const { statusCode, json } = await res
    return statusCode < 300 ? 'done' : json().code
  }
  const save = (tenant: string, payload: object = LINE) => answer(app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/main', headers: owner(tenant), payload }))
  const confirm = (tenant: string, first: string, last = first) =>
    answer(app.inject({ method: 'PUT', url: '/api/v1/admin/numbers/decisions', headers: { authorization: `Bearer ${TOKEN}`, 'x-organization-id': tenant }, payload: { first, last, state: 'confirmed', decidedBy: 'dashboard:alice' } }))
  const refused = async (tenant: string) => (await app.inject({ url: '/api/v1/admin/trunks/status', headers: owner(tenant) })).json<{ refused?: { id: string; code: string }[] }>().refused?.map(r => `${r.id} ${r.code}`)
  const served = (tenant: string) => server.numbers.get(tenant)
  const read = async <T,>(tenant: string, path: string) => (await app.inject({ url: `/api/v1/admin/${path}`, headers: owner(tenant) })).json<T>()
  const ask = (tenant: string, method: 'PUT' | 'DELETE', path: string, role?: string) =>
    answer(app.inject({ method, url: `/api/v1/admin/${path}`, headers: role ? { 'x-dev-user': 'olivia', 'x-dev-tenant': tenant, 'x-dev-roles': role } : owner(tenant), ...(method === 'PUT' ? { payload: {} } : {}) }))

  await seats('old', 5)
  await seats('new', 5)
  await vi.waitFor(() => expect([...server.numbers.keys()].sort()).toEqual(['new', 'old']))
  await store.upsertMapping({ tenantId: 'old', userId: 'alice', extension: '101' })
  expect(await save('old')).toBe('done')
  expect(await confirm('old', n(100), n(109))).toBe('done')
  expect(await answer(app.inject({ method: 'PUT', url: '/api/v1/admin/dids/desk', headers: owner('old'), payload: { trunkId: 'main', first: n(105), last: n(105), target: '101' } }))).toBe('done')
  await vi.waitFor(() => expect(served('old')).toEqual([n(100), n(105)]))
  return { store, server, phones, seats, deleted, save, confirm, refused, served, read, ask }
}

describe('the numbers of a deleted organisation', () => {
  it('are free for another one, with the registration, and its trunks and direct numbers stay kept', async () => {
    const { store, server, deleted, save, confirm, served } = await setup()
    await store.decideNumbers({ tenantId: 'old', first: n(109), last: n(109), state: 'refused', reason: 'not_yours', decidedAt: '2026-12-24T09:00:00.000Z', decidedBy: 'platform' })
    expect(await save('new')).toBe('REGISTRATION_OTHER_TENANT')
    expect(await deleted()).toBe('applied')
    expect(server.ended).toEqual(['old'])
    expect(served('old')).toBeUndefined()
    expect((await store.listNumberDecisions('old')).map(d => `${d.first} ${d.state}`)).toEqual([`${n(109)} refused`])
    expect((await store.listTrunks('old'))[0]).toMatchObject({ id: 'main', config: { username: 'line', defaultNumber: n(100), numbers: LINE.numbers }, passwordEnc: expect.any(String) })
    expect(await store.listDids('old')).toMatchObject([{ id: 'desk', first: n(105) }])

    expect(await save('new')).toBe('done')
    expect(await confirm('new', n(100), n(109))).toBe('done')
    await vi.waitFor(() => expect(served('new')).toEqual([n(100)]))
    expect(server.registrations.get('new')).toEqual(['line'])
  })

  it('stay its own while it is suspended without seats', async () => {
    const { store, seats, save, confirm, served } = await setup()
    await seats('old', 0)
    expect(served('old')).toEqual([n(100), n(105)])
    expect(await save('new')).toBe('REGISTRATION_OTHER_TENANT')
    expect(await save('new', { ...LINE, username: 'other' })).toBe('done')
    expect(await confirm('new', n(100))).toBe('NUMBERS_TAKEN')
    await seats('old', 5)
    expect((await store.listTrunks('old'))[0]!.config.freed).toBeUndefined()
  })

  it('are not taken back when it returns: its trunk waits to be saved again, then for the platform, and what another one took is refused', async () => {
    const { server, seats, deleted, save, confirm, refused, served, read } = await setup()
    await deleted()
    // Its session outlives it a while. Said to have no seat after that, it is deleted still.
    expect(await save('old')).toBe('ORGANISATION_DELETED')
    await seats('old', 0)
    expect(await save('old')).toBe('ORGANISATION_DELETED')
    await save('new')
    await confirm('new', n(100), n(109))
    await vi.waitFor(() => expect(served('new')).toEqual([n(100)]))

    await seats('old', 5)
    await vi.waitFor(() => expect(served('old')).toEqual([]))
    expect(await refused('old')).toEqual(['main TRUNK_FREED'])
    expect(await read('old', 'trunks/status')).toMatchObject({ heldDids: [{ id: 'desk', code: 'TRUNK_FREED' }] })
    expect(await read('old', 'numbers/free')).toEqual({ items: [], total: 0 })
    expect(await confirm('old', n(100))).toBe('NUMBERS_NOT_DECLARED')
    expect(await save('old')).toBe('REGISTRATION_OTHER_TENANT')
    expect(await refused('old')).toEqual(['main TRUNK_FREED'])
    expect(await save('old', { ...LINE, username: 'other' })).toBe('done')
    expect(await refused('old')).toEqual(['main NUMBERS_WAITING'])
    expect(await confirm('old', n(100))).toBe('NUMBERS_TAKEN')
    expect([served('new'), server.registrations.get('new'), served('old')]).toEqual([[n(100)], ['line'], []])

    expect(await save('old', { ...LINE, username: 'other', defaultNumber: n(200), numbers: [{ first: n(200), last: n(209) }] })).toBe('done')
    expect(await confirm('old', n(200), n(209))).toBe('done')
    await vi.waitFor(() => expect(served('old')).toEqual([n(200)]))
    expect(await refused('old')).toBeUndefined()
  })

  it('are read and no longer changed once it is deleted, with its trunks, its sites and its settings', async () => {
    const { store, deleted, ask, read } = await setup()
    await deleted()
    const kept = async () => [await store.listTrunks('old'), await store.listDids('old')]
    const before = await kept()
    for (const [method, path] of [['PUT', 'dids/desk'], ['DELETE', 'dids/desk'], ['DELETE', 'trunks/main'], ['DELETE', 'trunks/main/operator/fallback']] as const)
      expect([path, await ask('old', method, path)]).toEqual([path, 'ORGANISATION_DELETED'])
    for (const [method, path] of [['PUT', 'sites/hq'], ['DELETE', 'sites/hq'], ['PUT', 'operator/config'], ['DELETE', 'operator/config'], ['PUT', 'voicemail/config'], ['DELETE', 'voicemail/config']] as const)
      expect([path, await ask('old', method, path, 'twakephone-admin')]).toEqual([path, 'ORGANISATION_DELETED'])
    expect(await kept()).toEqual(before)
    expect((await read<{ items: unknown[] }>('old', 'trunks')).items).toHaveLength(1)
    expect((await read<{ items: unknown[] }>('old', 'dids')).items).toHaveLength(1)
  })

  it('lets go of what it still owed at the operator, so that nothing is sent there if it returns', async () => {
    const { store, seats, deleted } = await setup()
    await store.putOperatorState('old', 'remove:0033199000100', { id: 'r1', since: '2026-12-24T09:00:00.000Z', trunkId: 'gone' })
    await deleted()
    await seats('old', 5)
    expect(await store.listOperatorState('old', 'remove:')).toEqual([])
    expect(await store.listOperatorState('old', 'removed:')).toMatchObject([{ key: 'removed:0033199000100', value: { outcome: 'abandoned', trunkId: 'gone' } }])
  })

  it('wait for the trunk to be saved again on a platform that does not confirm numbers too', async () => {
    const { seats, deleted, save, refused, served } = await setup(false)
    await deleted()
    await seats('old', 5)
    await vi.waitFor(() => expect(served('old')).toEqual([]))
    expect(await refused('old')).toEqual(['main TRUNK_FREED'])
    expect(await save('old')).toBe('done')
    await vi.waitFor(() => expect(served('old')).toEqual([n(100), n(105)]))
    expect(await refused('old')).toBeUndefined()
  })

  it('are not free until the SIP server has removed them, and the same deletion given again changes nothing more', async () => {
    const { store, server, deleted, save, confirm, served } = await setup()
    const at = '2026-12-24T12:00:00.000Z'
    server.down = true
    await expect(deleted(at)).rejects.toThrow('no reply')
    expect(await save('new', { ...LINE, username: 'other' })).toBe('done')
    expect(await confirm('new', n(100))).toBe('NUMBERS_TAKEN')
    server.down = false
    expect(await deleted(at)).toBe('unchanged')
    expect(await confirm('new', n(100))).toBe('done')
    await vi.waitFor(() => expect(served('new')).toEqual([n(100)]))
    const before = [await store.listTrunks('old'), await store.listTrunks('new'), await store.listAllNumberDecisions()]
    expect(await deleted(at)).toBe('unchanged')
    expect([await store.listTrunks('old'), await store.listTrunks('new'), await store.listAllNumberDecisions()]).toEqual(before)
    expect(served('new')).toEqual([n(100)])
  })

  it.each(['this Gateway', 'another one'])('go to the organisation that was refused them on the SIP server, once %s has removed them', async remover => {
    const { server, phones, deleted, save, confirm, refused, served } = await setup()
    await save('new', { ...LINE, username: 'other', defaultNumber: n(300), numbers: [] })
    server.numbers.set('old', [n(300)])
    await confirm('new', n(300))
    await vi.waitFor(async () => expect(await refused('new')).toEqual(['main NUMBER_OTHER_TENANT']))
    if (remover === 'this Gateway') await deleted()
    else {
      server.numbers.delete('old')
      await phones.follow()
    }
    await vi.waitFor(() => expect(served('new')).toEqual([n(300)]), 3_000)
  })
})
