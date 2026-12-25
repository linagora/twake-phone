import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { OvhOperator } from '@twake/provider-ovh'
import type { ProviderFactory, TelephonyProvider, VoicemailProvider } from '@twake/telephony-provider-sdk'
import type { Voicemail } from '@twake/telephony-types'
import { startFakeOvh, type FakeOvh } from '../../../packages/provider-ovh/test/fake-ovh.mjs'
import { buildApp } from './app.js'
import { TicketStore } from './auth.js'
import { StoreDirectory } from './directory.js'
import { EventBus } from './events.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'

// Infra brief A7: the operator (OVHcloud) and the voicemail (Wazo) of each organisation are configured per tenant in
// the database, secrets encrypted with SECRETS_KEY; the environment seeds DEFAULT_TENANT only, only when nothing is
// stored. Fictional numbers (ARCEP 01 99 00 xx xx), documentation hosts, and keys that are the fakes' own.
//
// The surface these specs fix (the code must follow it):
//  - buildApp option `integrations: { ovhFor?(cfg): OperatorProvider; wazoFor?(cfg): VoicemailProvider }`, built from
//    the tenant's stored configuration, secrets decrypted with `secretsKey`; `cfg` for OVH is { applicationKey,
//    applicationSecret, consumerKey, billingAccount, endpoint? }, for Wazo { url, username, password, wazoTenant? }.
//  - Store: getTenantIntegration(tenantId, kind), listTenantIntegrations(kind), upsertTenantIntegration(record),
//    deleteTenantIntegration(tenantId, kind) (contract.ts); kind is 'operator' | 'voicemail'.
//  - Admin routes (administrators only): GET|PUT|DELETE /api/v1/admin/operator/config and /api/v1/admin/voicemail/config.
//  - seedIntegrationsFromEnv({ store, tenantId, env, key }) in ./tenant-integrations.js, for main.ts.

const KEY = randomBytes(32)
const OVH = {
  A: { account: 'aa11111-ovh-1', line: '0033199000100', keys: { applicationKey: 'app-key-A', applicationSecret: 'app-secret-A', consumerKey: 'consumer-key-A' } },
  B: { account: 'bb22222-ovh-1', line: '0033199000200', keys: { applicationKey: 'app-key-B', applicationSecret: 'app-secret-B', consumerKey: 'consumer-key-B' } }
}
const ovhBody = (o: (typeof OVH)['A']) => ({ type: 'ovh', ...o.keys, billingAccount: o.account })
const WAZO = {
  A: { url: 'https://wazo-a.example.test', username: 'gateway-A', password: 'wazo-password-A', wazoTenant: 'tenant-a' },
  B: { url: 'https://wazo-b.example.test', username: 'gateway-B', password: 'wazo-password-B', wazoTenant: 'tenant-b' }
}
const SECRETS = [...Object.values(OVH).flatMap(o => [o.keys.applicationSecret, o.keys.consumerKey]), WAZO.A.password, WAZO.B.password, 'env-app-secret', 'env-consumer-key', 'env-wazo-password']

const fakes: FakeOvh[] = []
afterEach(async () => {
  for (const f of fakes.splice(0)) await f.stop()
})
const fakeOvh = async (o: (typeof OVH)['A']) => {
  const f = await startFakeOvh({ ...o.keys, accounts: { [o.account]: { lines: { [o.line]: {} } } } })
  fakes.push(f)
  return f
}

const message = (id: string): Voicemail => ({ id, from: '+33639980001', receivedAt: '2026-12-16T10:00:00.000Z', durationSec: 12, unread: true })
/** A Wazo tenant's voicemail server in memory: its own messages, and a count of what it was asked. */
const fakeVoicemail = (label: string, ids: string[]) => {
  const asked: string[] = []
  const vm: VoicemailProvider = {
    id: `wazo-${label}`,
    getStatus: () => 'CONNECTED',
    probe: async () => {},
    syncMailboxes: async (list: { extension: string }[]) => ({ boxes: list.map((h: { extension: string }) => ({ extension: h.extension, mailbox: `${h.extension}@${label}` })), failed: 0 }),
    owns: async () => true,
    mailboxIsOf: () => true,
    listMessages: async () => (asked.push('list'), ids.map(message)),
    getRecording: async (_o: unknown, id: string) => {
      asked.push(`audio ${id}`)
      return ids.includes(id) ? { contentType: 'audio/wav', body: (async function* () { yield new TextEncoder().encode(`RIFF-${label}`) })() } : undefined
    },
    markRead: async () => true,
    deleteMessage: async () => true,
    eraseMessages: async () => 0,
    purgeMessages: async () => 0,
    subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<never>>(() => {}) }) }) as never,
    close: async () => {}
  } as unknown as VoicemailProvider
  return { vm, asked }
}

const TENANTS = ['A', 'B', 'acme', 'beta']
const provider = { getStatus: () => 'CONNECTED', getCapabilities: async () => ({ trunks: true }), subscribe: async function* () {}, close: async () => {}, setTrunks: async () => {}, setVoicemailBoxes: async () => ({}) }
const factory: ProviderFactory<unknown> = { type: 'sip', create: () => provider as unknown as TelephonyProvider }

interface Rig {
  fakeA: FakeOvh
  fakeB: FakeOvh
  ovhSeen: Record<string, string>[]
  wazoSeen: Record<string, string>[]
  vmA: ReturnType<typeof fakeVoicemail>
  vmB: ReturnType<typeof fakeVoicemail>
}
const rig = async (): Promise<Rig> => ({
  fakeA: await fakeOvh(OVH.A),
  fakeB: await fakeOvh(OVH.B),
  ovhSeen: [],
  wazoSeen: [],
  vmA: fakeVoicemail('tenant-a', ['msg-a1']),
  vmB: fakeVoicemail('tenant-b', ['msg-b1', 'msg-b2'])
})

const PLATFORM_TOKEN = 'p'.repeat(40)
const platform = (organization: string) => ({ authorization: `Bearer ${PLATFORM_TOKEN}`, 'x-organization-id': organization })
const gateway = async (r: Rig, over: { store?: MemoryStore; secretsKey?: Buffer | null; shared?: boolean } = {}) => {
  process.env.AUTH_MODE = 'dev'
  const store = over.store ?? new MemoryStore()
  for (const [t, user] of [['A', 'alice'], ['B', 'bob'], ['acme', 'carol'], ['beta', 'dave']] as const) await store.upsertMapping({ tenantId: t, userId: user, extension: '101' })
  const accounts = new Map([[OVH.A.account, r.fakeA], [OVH.B.account, r.fakeB]])
  const registry = new ProviderRegistry(TENANTS.map(tenantId => ({ tenantId, type: 'sip', config: {} })), [factory])
  const app = await buildApp(registry, {
    store,
    bus: new EventBus(),
    directory: new StoreDirectory(store),
    tickets: new TicketStore(),
    admin: { adminRole: 'twakephone-admin', adminUsers: new Set(), ...(over.shared ? { platformToken: PLATFORM_TOKEN } : {}) },
    ...(over.shared ? { sharedPlatform: true } : {}),
    ...(over.secretsKey === null ? {} : { secretsKey: over.secretsKey ?? KEY }),
    operatorSyncMs: 0,
    voicemailSyncMs: 0,
    voicemailChangeMs: 0,
    voicemailPurgeMs: 0,
    integrations: {
      ovhFor: (cfg: Record<string, string>) => {
        r.ovhSeen.push(cfg)
        const fake = accounts.get(cfg.billingAccount!)
        if (!fake) throw new Error(`no fake OVH for ${cfg.billingAccount}`)
        return new OvhOperator({ applicationKey: cfg.applicationKey!, applicationSecret: cfg.applicationSecret!, consumerKey: cfg.consumerKey!, billingAccount: cfg.billingAccount!, baseUrl: fake.url })
      },
      wazoFor: (cfg: Record<string, string>) => {
        r.wazoSeen.push(cfg)
        return (cfg.url ?? cfg.authUrl ?? '').includes('wazo-b') ? r.vmB.vm : r.vmA.vm
      }
    }
  } as never)
  registry.startAll()
  const as = (user: string, tenant: string, roles?: string) => ({ 'x-dev-user': user, 'x-dev-tenant': tenant, ...(roles ? { 'x-dev-roles': roles } : {}) })
  const admin = (tenant: string) => as('root', tenant, 'twakephone-admin')
  const put = (tenant: string, what: 'operator' | 'voicemail', payload: unknown) => app.inject({ method: 'PUT', url: `/api/v1/admin/${what}/config`, headers: admin(tenant), payload: payload as never })
  const lines = (tenant: string, names: string[]) => app.inject({ method: 'POST', url: '/api/v1/admin/operator/lines', headers: admin(tenant), payload: { lines: names } })
  return { app, store, as, admin, put, lines }
}

const paths = (f: FakeOvh) => f.requests.map(q => q.path)

describe('the operator of each organisation (OVHcloud, per tenant)', () => {
  it('reads the lines of tenant B with B\'s keys and billing account, never A\'s', async () => {
    const r = await rig()
    const g = await gateway(r)
    expect((await g.put('A', 'operator', ovhBody(OVH.A))).statusCode).toBe(200)
    expect((await g.put('B', 'operator', ovhBody(OVH.B))).statusCode).toBe(200)
    const res = await g.lines('B', [OVH.B.line])
    expect(res.statusCode).toBe(200)
    expect(res.json().items[0]).toMatchObject({ line: OVH.B.line, forwards: {} })
    expect(res.json().items[0].error).toBeUndefined()
    expect(paths(r.fakeB).length).toBeGreaterThan(0)
    expect(paths(r.fakeB).every(p => p.includes(OVH.B.account) || p === '/auth/time')).toBe(true)
    expect(r.fakeA.requests).toHaveLength(0)
    // A's line is not in B's billing account: B does not reach A's operator account.
    const other = await g.lines('B', [OVH.A.line])
    expect(other.json().items[0].error).toBe('not-found')
    expect(r.fakeA.requests).toHaveLength(0)
  })

  it('reads the records of calls of tenant B at B\'s operator only, in a round of its own', async () => {
    const r = await rig()
    const g = await gateway(r)
    await g.put('A', 'operator', ovhBody(OVH.A))
    await g.put('B', 'operator', ovhBody(OVH.B))
    const trunk = (tenantId: string, line: string) => ({ tenantId, id: 'main', config: { auth: 'ip' as const, domain: 'operator.example', codecs: ['PCMA' as const], numberFormat: 'e164' as const, defaultNumber: '+33199000200', operator: { lines: [line] } } })
    await g.store.upsertTrunks([trunk('A', OVH.A.line), trunk('B', OVH.B.line)])
    const res = await g.app.inject({ method: 'POST', url: '/api/v1/admin/operator/sync', headers: g.admin('B') })
    expect(res.statusCode).toBe(200)
    expect(paths(r.fakeB).some(p => p.includes('/voiceConsumption'))).toBe(true)
    expect(paths(r.fakeB).every(p => p.includes(OVH.B.account) || p === '/auth/time')).toBe(true)
    expect(r.fakeA.requests).toHaveLength(0)
  })

  it('uses the new keys of a tenant as soon as an administrator changes them', async () => {
    const r = await rig()
    const g = await gateway(r)
    await g.put('B', 'operator', ovhBody(OVH.B))
    await g.lines('B', [OVH.B.line])
    await g.put('B', 'operator', { ...ovhBody(OVH.B), consumerKey: 'consumer-key-B2' })
    await g.lines('B', [OVH.B.line])
    expect(r.ovhSeen.at(-1)).toMatchObject({ consumerKey: 'consumer-key-B2', billingAccount: OVH.B.account })
  })

  it('serves a configuration another Gateway wrote in the shared store', async () => {
    const r = await rig()
    const store = new MemoryStore()
    const first = await gateway(r, { store })
    const second = await gateway(r, { store })
    await first.put('B', 'operator', ovhBody(OVH.B))
    const res = await second.lines('B', [OVH.B.line])
    expect(res.statusCode).toBe(200)
    expect(res.json().items[0].error).toBeUndefined()
    expect(r.fakeA.requests).toHaveLength(0)
  })

  it('says "not configured" for a tenant that has none, without falling back on another tenant\'s operator', async () => {
    const r = await rig()
    const g = await gateway(r)
    await g.put('A', 'operator', ovhBody(OVH.A))
    expect((await g.app.inject({ url: '/api/v1/admin/operator', headers: g.admin('B') })).json()).toEqual({ configured: false })
    expect((await g.app.inject({ url: '/api/v1/admin/operator/config', headers: g.admin('B') })).json()).toEqual({ configured: false })
    for (const [method, url, payload] of [['POST', '/api/v1/admin/operator/lines', { lines: [OVH.A.line] }], ['POST', '/api/v1/admin/operator/sync', undefined]] as const) {
      const res = await g.app.inject({ method, url, headers: g.admin('B'), ...(payload ? { payload } : {}) })
      expect(res.statusCode).toBe(409)
      expect(res.json().code).toBe('OPERATOR_NONE')
    }
    expect(r.fakeA.requests).toHaveLength(0)
    expect(r.fakeB.requests).toHaveLength(0)
  })

  it('removes the operator of a tenant on request, and nobody else\'s', async () => {
    const r = await rig()
    const g = await gateway(r)
    await g.put('A', 'operator', ovhBody(OVH.A))
    await g.put('B', 'operator', ovhBody(OVH.B))
    expect((await g.app.inject({ method: 'DELETE', url: '/api/v1/admin/operator/config', headers: g.admin('B') })).statusCode).toBe(204)
    expect((await g.app.inject({ url: '/api/v1/admin/operator/config', headers: g.admin('B') })).json()).toEqual({ configured: false })
    expect((await g.lines('B', [OVH.B.line])).statusCode).toBe(409)
    expect((await g.lines('A', [OVH.A.line])).statusCode).toBe(200)
    expect((await g.app.inject({ method: 'DELETE', url: '/api/v1/admin/operator/config', headers: g.admin('B') })).statusCode).toBe(404)
  })

  it('keeps the keys encrypted in the store and never returns them', async () => {
    const r = await rig()
    const g = await gateway(r)
    const put = await g.put('B', 'operator', { ...ovhBody(OVH.B), endpoint: 'ovh-eu' })
    expect(put.json()).toMatchObject({ configured: true, type: 'ovh', billingAccount: OVH.B.account, endpoint: 'ovh-eu' })
    const row = await g.store.getTenantIntegration('B', 'operator')
    expect(row).toMatchObject({ tenantId: 'B', kind: 'operator', type: 'ovh' })
    expect(JSON.stringify(row)).toContain(OVH.B.account)
    for (const secret of [OVH.B.keys.applicationSecret, OVH.B.keys.consumerKey]) {
      expect(JSON.stringify(row)).not.toContain(secret)
      for (const res of [put, await g.app.inject({ url: '/api/v1/admin/operator/config', headers: g.admin('B') }), await g.app.inject({ url: '/api/v1/admin/operator', headers: g.admin('B') })]) expect(res.body).not.toContain(secret)
    }
  })

  it('refuses a configuration that is incomplete, names no known endpoint, or comes from someone else than an administrator', async () => {
    const r = await rig()
    const g = await gateway(r)
    const { consumerKey: _gone, ...incomplete } = ovhBody(OVH.B)
    expect((await g.put('B', 'operator', incomplete)).statusCode).toBe(400)
    expect((await g.put('B', 'operator', { ...ovhBody(OVH.B), endpoint: 'https://api.evil.example' })).statusCode).toBe(400)
    expect((await g.put('B', 'operator', { ...ovhBody(OVH.B), billingAccount: '../other' })).statusCode).toBe(400)
    expect(await g.store.getTenantIntegration('B', 'operator')).toBeUndefined()
    const asUser = { method: 'PUT' as const, url: '/api/v1/admin/operator/config', payload: ovhBody(OVH.B) as never }
    expect((await g.app.inject({ ...asUser, headers: g.as('bob', 'B') })).statusCode).toBe(403)
    expect((await g.app.inject({ ...asUser })).statusCode).toBe(401)
  })

  it('refuses to keep keys without SECRETS_KEY (501), as it does a trunk password', async () => {
    const r = await rig()
    const g = await gateway(r, { secretsKey: null })
    expect((await g.put('B', 'operator', ovhBody(OVH.B))).statusCode).toBe(501)
    expect(await g.store.getTenantIntegration('B', 'operator')).toBeUndefined()
  })
})

describe('the voicemail of each organisation (a Wazo tenant per tenant)', () => {
  const putBoth = async (g: Awaited<ReturnType<typeof gateway>>) => {
    expect((await g.put('A', 'voicemail', WAZO.A)).statusCode).toBe(200)
    expect((await g.put('B', 'voicemail', WAZO.B)).statusCode).toBe(200)
  }

  it('lists the messages of tenant B from B\'s Wazo tenant, with B\'s account, never A\'s', async () => {
    const r = await rig()
    const g = await gateway(r)
    await putBoth(g)
    const res = await g.app.inject({ url: '/api/v1/voicemails', headers: g.as('bob', 'B') })
    expect(res.statusCode).toBe(200)
    expect(res.json().items.map((m: { id: string }) => m.id)).toEqual(['msg-b1', 'msg-b2'])
    expect(r.vmA.asked).toEqual([])
    expect(r.wazoSeen.filter(c => c.url === WAZO.B.url)[0]).toMatchObject({ username: WAZO.B.username, password: WAZO.B.password, wazoTenant: WAZO.B.wazoTenant })
    const a = await g.app.inject({ url: '/api/v1/voicemails', headers: g.as('alice', 'A') })
    expect(a.json().items.map((m: { id: string }) => m.id)).toEqual(['msg-a1'])
  })

  it('plays the recording of tenant B from B\'s Wazo tenant (the one its transcriptions are read from)', async () => {
    const r = await rig()
    const g = await gateway(r)
    await putBoth(g)
    const res = await g.app.inject({ url: '/api/v1/voicemails/msg-b1/audio', headers: g.as('bob', 'B') })
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe('RIFF-tenant-b')
    expect(r.vmA.asked).toEqual([])
    // A message of A is no message of B's.
    expect((await g.app.inject({ url: '/api/v1/voicemails/msg-a1/audio', headers: g.as('bob', 'B') })).statusCode).toBe(404)
  })

  it('says "not configured" (501) for a tenant that has none, without falling back on another tenant\'s voicemail', async () => {
    const r = await rig()
    const g = await gateway(r)
    expect((await g.put('A', 'voicemail', WAZO.A)).statusCode).toBe(200)
    const res = await g.app.inject({ url: '/api/v1/voicemails', headers: g.as('bob', 'B') })
    expect(res.statusCode).toBe(501)
    expect((await g.app.inject({ url: '/api/v1/admin/voicemail/config', headers: g.admin('B') })).json()).toEqual({ configured: false })
    expect(r.vmA.asked).toEqual([])
    expect(r.vmB.asked).toEqual([])
  })

  it('serves a configuration another Gateway wrote in the shared store, and stops serving one removed', async () => {
    const r = await rig()
    const store = new MemoryStore()
    const first = await gateway(r, { store })
    const second = await gateway(r, { store })
    await first.put('B', 'voicemail', WAZO.B)
    expect((await second.app.inject({ url: '/api/v1/voicemails', headers: second.as('bob', 'B') })).statusCode).toBe(200)
    expect((await first.app.inject({ method: 'DELETE', url: '/api/v1/admin/voicemail/config', headers: first.admin('B') })).statusCode).toBe(204)
    expect((await first.app.inject({ url: '/api/v1/voicemails', headers: first.as('bob', 'B') })).statusCode).toBe(501)
  })

  it('keeps the password encrypted in the store and never returns it', async () => {
    const r = await rig()
    const g = await gateway(r)
    const put = await g.put('B', 'voicemail', WAZO.B)
    expect(put.json()).toMatchObject({ configured: true, type: 'wazo', url: WAZO.B.url, username: WAZO.B.username, wazoTenant: WAZO.B.wazoTenant })
    const row = await g.store.getTenantIntegration('B', 'voicemail')
    expect(row).toMatchObject({ tenantId: 'B', kind: 'voicemail', type: 'wazo' })
    expect(JSON.stringify(row)).not.toContain(WAZO.B.password)
    for (const res of [put, await g.app.inject({ url: '/api/v1/admin/voicemail/config', headers: g.admin('B') }), await g.app.inject({ url: '/api/v1/admin/voicemail', headers: g.admin('B') })]) expect(res.body).not.toContain(WAZO.B.password)
  })

  it('refuses a configuration without a password, with a URL that is no http(s) address or carries credentials, or from a non-administrator', async () => {
    const r = await rig()
    const g = await gateway(r)
    const { password: _gone, ...noPassword } = WAZO.B
    expect((await g.put('B', 'voicemail', noPassword)).statusCode).toBe(400)
    expect((await g.put('B', 'voicemail', { ...WAZO.B, url: 'ftp://wazo.example.test' })).statusCode).toBe(400)
    expect((await g.put('B', 'voicemail', { ...WAZO.B, url: 'https://user:pass@wazo.example.test' })).statusCode).toBe(400)
    expect(await g.store.getTenantIntegration('B', 'voicemail')).toBeUndefined()
    expect((await g.app.inject({ method: 'PUT', url: '/api/v1/admin/voicemail/config', headers: g.as('bob', 'B'), payload: WAZO.B as never })).statusCode).toBe(403)
  })

  it('on a platform shared by organisations, takes the voicemail server from the platform\'s service only: administrators read it, and still set their operator', async () => {
    const r = await rig()
    const g = await gateway(r, { shared: true })
    const config = '/api/v1/admin/voicemail/config'
    for (const method of ['PUT', 'DELETE'] as const) {
      const res = await g.app.inject({ method, url: config, headers: g.admin('B'), ...(method === 'PUT' ? { payload: WAZO.B as never } : {}) })
      expect(res.statusCode, method).toBe(403)
      expect(res.json().code).toBe('PLATFORM_SETTING')
    }
    expect(await g.store.getTenantIntegration('B', 'voicemail')).toBeUndefined()
    expect((await g.app.inject({ method: 'PUT', url: config, headers: { ...platform('B'), authorization: 'Bearer wrong' }, payload: WAZO.B as never })).statusCode).toBe(403)
    expect((await g.app.inject({ method: 'PUT', url: config, headers: platform('B'), payload: WAZO.B as never })).statusCode).toBe(200)
    expect((await g.app.inject({ url: config, headers: g.admin('B') })).json()).toMatchObject({ configured: true, url: WAZO.B.url })
    expect((await g.app.inject({ url: config, headers: g.admin('A') })).json()).toEqual({ configured: false })
    expect((await g.app.inject({ url: config, headers: platform('B') })).json()).toMatchObject({ configured: true })
    expect((await g.app.inject({ url: '/api/v1/voicemails', headers: g.as('bob', 'B') })).statusCode).toBe(200)
    expect((await g.put('B', 'operator', ovhBody(OVH.B))).statusCode).toBe(200)
    expect((await g.app.inject({ method: 'DELETE', url: config, headers: platform('B') })).statusCode).toBe(204)
    expect(await g.store.getTenantIntegration('B', 'voicemail')).toBeUndefined()
  })

  const APIS = { authUrl:'https://wazo-b.example.test:9497/0.1', confdUrl: 'https://wazo-b.example.test:9486/1.1', calldUrl: 'https://wazo-b.example.test:9500/1.0', websocketdUrl: 'wss://wazo-b.example.test:9502/' }
  const { url: _base, ...account } = WAZO.B

  it('takes the URL of each Wazo API instead of one base URL, as WAZO_AUTH_URL and the others do', async () => {
    const r = await rig()
    const g = await gateway(r)
    const put = await g.put('B', 'voicemail', { ...account, ...APIS })
    expect(put.statusCode).toBe(200)
    expect(put.json()).toMatchObject({ configured: true, type: 'wazo', ...APIS })
    await g.app.inject({ url: '/api/v1/voicemails', headers: g.as('bob', 'B') })
    expect(r.wazoSeen.at(-1)).toMatchObject({ ...APIS, username: WAZO.B.username, password: WAZO.B.password })
  })

  it('refuses the URL of an API that is not http(s) (ws(s) for websocketd) or carries credentials, and a set of them that is incomplete', async () => {
    const r = await rig()
    const g = await gateway(r)
    // The same set, valid, is taken: what follows is refused for what is wrong in it, not for the shape.
    expect((await g.put('B', 'voicemail', { ...account, ...APIS })).statusCode).toBe(200)
    await g.app.inject({ method: 'DELETE', url: '/api/v1/admin/voicemail/config', headers: g.admin('B') })
    for (const bad of [
      { confdUrl: 'ftp://wazo.example.test/1.1' },
      { calldUrl: 'wss://wazo-b.example.test/1.0' },
      { websocketdUrl: 'https://wazo-b.example.test:9502/' },
      { authUrl: 'https://user:pass@wazo-b.example.test/0.1' }
    ])
      expect((await g.put('B', 'voicemail', { ...account, ...APIS, ...bad })).statusCode).toBe(400)
    const { calldUrl: _gone, ...three } = APIS
    expect((await g.put('B', 'voicemail', { ...account, ...three })).statusCode).toBe(400)
    expect(await g.store.getTenantIntegration('B', 'voicemail')).toBeUndefined()
  })

  it('refuses to keep the password without SECRETS_KEY (501)', async () => {
    const r = await rig()
    const g = await gateway(r, { secretsKey: null })
    expect((await g.put('B', 'voicemail', WAZO.B)).statusCode).toBe(501)
    expect(await g.store.getTenantIntegration('B', 'voicemail')).toBeUndefined()
  })
})

describe('the environment seeds DEFAULT_TENANT only, and only when nothing is stored', () => {
  const ENV_OVH = { OVH_APPLICATION_KEY: 'env-app-key', OVH_APPLICATION_SECRET: 'env-app-secret', OVH_CONSUMER_KEY: 'env-consumer-key', OVH_BILLING_ACCOUNT: OVH.A.account }
  const ENV_WAZO = { WAZO_URL: WAZO.A.url, WAZO_USER: 'env-gateway', WAZO_PASSWORD: 'env-wazo-password' }
  const seed = async (store: MemoryStore, tenantId: string, env: NodeJS.ProcessEnv, key: Buffer | null = KEY) => {
    const { seedIntegrationsFromEnv } = await import('./tenant-integrations.js')
    await seedIntegrationsFromEnv({ store, tenantId, env, key: key ?? undefined })
  }

  it('stores the OVH and Wazo configuration of the environment for the default tenant, secrets encrypted', async () => {
    const store = new MemoryStore()
    await seed(store, 'acme', { ...ENV_OVH, ...ENV_WAZO })
    const operator = await store.getTenantIntegration('acme', 'operator')
    const voicemail = await store.getTenantIntegration('acme', 'voicemail')
    expect(operator).toMatchObject({ tenantId: 'acme', kind: 'operator', type: 'ovh' })
    expect(voicemail).toMatchObject({ tenantId: 'acme', kind: 'voicemail', type: 'wazo' })
    expect(JSON.stringify(operator)).toContain(OVH.A.account)
    for (const secret of SECRETS) expect(JSON.stringify([operator, voicemail])).not.toContain(secret)
  })

  it('leaves every other tenant without configuration: the pilot\'s operator is not theirs', async () => {
    const r = await rig()
    const store = new MemoryStore()
    await seed(store, 'acme', { ...ENV_OVH, ...ENV_WAZO })
    expect((await store.listTenantIntegrations('operator')).map(i => i.tenantId)).toEqual(['acme'])
    expect((await store.listTenantIntegrations('voicemail')).map(i => i.tenantId)).toEqual(['acme'])
    const g = await gateway(r, { store })
    expect((await g.lines('acme', [OVH.A.line])).statusCode).toBe(200)
    expect((await g.lines('beta', [OVH.A.line])).statusCode).toBe(409)
    expect((await g.app.inject({ url: '/api/v1/voicemails', headers: g.as('carol', 'acme') })).statusCode).toBe(200)
    expect((await g.app.inject({ url: '/api/v1/voicemails', headers: g.as('dave', 'beta') })).statusCode).toBe(501)
    expect(r.wazoSeen[0]).toMatchObject({ url: WAZO.A.url, username: 'env-gateway', password: 'env-wazo-password' })
  })

  it('seeds the URL of each Wazo API from WAZO_AUTH_URL, WAZO_CONFD_URL, WAZO_CALLD_URL and WAZO_WEBSOCKETD_URL, which reach the provider', async () => {
    const r = await rig()
    const store = new MemoryStore()
    const urls = { authUrl: 'https://wazo-a.example.test:9497/0.1', confdUrl: 'https://wazo-a.example.test:9486/1.1', calldUrl: 'https://wazo-a.example.test:9500/1.0', websocketdUrl: 'wss://wazo-a.example.test:9502/' }
    await seed(store, 'acme', { WAZO_AUTH_URL: urls.authUrl, WAZO_CONFD_URL: urls.confdUrl, WAZO_CALLD_URL: urls.calldUrl, WAZO_WEBSOCKETD_URL: urls.websocketdUrl, WAZO_USER: 'env-gateway', WAZO_PASSWORD: 'env-wazo-password' })
    expect(await store.getTenantIntegration('acme', 'voicemail')).toMatchObject({ type: 'wazo', config: urls })
    const g = await gateway(r, { store })
    expect((await g.app.inject({ url: '/api/v1/voicemails', headers: g.as('carol', 'acme') })).statusCode).toBe(200)
    expect(r.wazoSeen[0]).toMatchObject({ ...urls, username: 'env-gateway', password: 'env-wazo-password' })
  })

  it('does not overwrite what is stored: neither a second start, nor what an administrator set since', async () => {
    const r = await rig()
    const store = new MemoryStore()
    await seed(store, 'acme', ENV_OVH)
    const g = await gateway(r, { store })
    expect((await g.put('acme', 'operator', ovhBody(OVH.B))).statusCode).toBe(200)
    await seed(store, 'acme', { ...ENV_OVH, OVH_BILLING_ACCOUNT: 'cc33333-ovh-1' })
    expect((await g.app.inject({ url: '/api/v1/admin/operator/config', headers: g.admin('acme') })).json()).toMatchObject({ billingAccount: OVH.B.account })
  })

  it('stores nothing when the environment names neither OVH nor Wazo', async () => {
    const store = new MemoryStore()
    await seed(store, 'acme', {})
    expect(await store.listTenantIntegrations('operator')).toEqual([])
    expect(await store.listTenantIntegrations('voicemail')).toEqual([])
  })

  it('refuses an incomplete OVH environment, naming the variable, as before', async () => {
    const { OVH_CONSUMER_KEY: _gone, ...partial } = ENV_OVH
    await expect(seed(new MemoryStore(), 'acme', partial)).rejects.toThrow(/OVH_CONSUMER_KEY/)
  })

  it('refuses secrets in the environment without SECRETS_KEY, naming it', async () => {
    const store = new MemoryStore()
    await expect(seed(store, 'acme', ENV_OVH, null)).rejects.toThrow(/SECRETS_KEY/)
    expect(await store.listTenantIntegrations('operator')).toEqual([])
  })
})
