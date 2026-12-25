import pg from 'pg'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { SubscriberProvisioner } from '@twake/provider-opensips'
import { parseKey } from './crypto.js'
import { refuseOwnDatabase, storedOpensipsFactory, turnFromEnv } from './providers.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'

const key = parseKey('0'.repeat(64))
const browser = { id: 'b', type: 'browser' as const, label: 'Browser' }

describe('refuseOwnDatabase', () => {
  const saved = (tenantId: string, subscriberDbUrlRef: string) => ({ tenantId, type: 'opensips', config: { websocketUrl: 'wss://sip.test/ws', domain: 'sip.test', subscriberDbUrlRef } })

  it('names the organisations whose saved provider reads the SIP accounts with DATABASE_URL', () => {
    expect(() => refuseOwnDatabase([saved('acme', 'env:DATABASE_URL'), saved('beta', 'env:OPENSIPS_DB_URL'), saved('globex', 'env:DATABASE_URL')])).toThrow(/acme, globex/)
  })

  it('accepts a saved provider with an address of its own, and one of another type', () => {
    expect(() => refuseOwnDatabase([saved('acme', 'env:OPENSIPS_DB_URL'), { tenantId: 'beta', type: 'asterisk', config: null }])).not.toThrow()
  })
})

describe('turnFromEnv', () => {
  const secret = 's'.repeat(32)

  it('is nothing without its two settings, and an hour of credential by default with them', () => {
    expect(turnFromEnv({})).toBeUndefined()
    expect(turnFromEnv({ TURN_URLS: 'turns:turn.test:443?transport=tcp, turn:turn.test:3478', TURN_SECRET: secret })).toEqual({ urls: ['turns:turn.test:443?transport=tcp', 'turn:turn.test:3478'], secret, ttlSec: 3600 })
    expect(turnFromEnv({ TURN_URLS: 'turns:turn.test', TURN_SECRET: secret, TURN_TTL_SEC: '600' })?.ttlSec).toBe(600)
  })

  it('refuses one setting without the other, a short secret, another kind of URL and a life out of bounds', () => {
    expect(() => turnFromEnv({ TURN_URLS: 'turns:turn.test' })).toThrow(/go together/)
    expect(() => turnFromEnv({ TURN_SECRET: secret })).toThrow(/go together/)
    expect(() => turnFromEnv({ TURN_URLS: 'turns:turn.test', TURN_SECRET: 'short' })).toThrow(/32 characters/)
    expect(() => turnFromEnv({ TURN_URLS: 'stun:stun.test', TURN_SECRET: secret })).toThrow(/TURN_URLS/)
    for (const ttl of ['299', '86401', '12.5', 'soon']) expect(() => turnFromEnv({ TURN_URLS: 'turns:turn.test', TURN_SECRET: secret, TURN_TTL_SEC: ttl })).toThrow(/TURN_TTL_SEC/)
  })
})

describe('storedOpensipsFactory', () => {
  const setup = () => {
    const store = new MemoryStore()
    const queries: string[] = []
    const values: unknown[][] = []
    const provisioner = new SubscriberProvisioner({
      pool: {
        query: async (text, params) => {
          queries.push(text)
          values.push(params ?? [])
          // The version check of ensureSchema() reads the row OpenSIPS's schema holds.
          if (/SELECT table_name, table_version/.test(text)) return { rows: [{ table_name: 'subscriber', table_version: 8 }, { table_name: 'acc', table_version: 7 }, { table_name: 'missed_calls', table_version: 5 }] }
          // The reconciliation of the accounts (SubscriberProvisioner.reconcileAccounts, run on PostgreSQL in its spec).
          return /WITH stale AS/.test(text) ? { rows: [{ stale: 0, bound: 10, removed: [] }] } : { rows: [], rowCount: 1 }
        }
      },
      realm: 'sip.test'
    })
    const factory = storedOpensipsFactory({ store, key, env: { OPENSIPS_DB_URL: 'postgres://x' }, provisionerFor: () => provisioner })
    const provider = factory.create({ websocketUrl: 'wss://sip.test/ws', domain: 'sip.test', subscriberDbUrlRef: 'env:OPENSIPS_DB_URL' }, { tenantId: 't', site: 'default' })
    return { store, queries, values, provider }
  }

  it('creates the schema once, provisions the secret at every session and hands the same one out again', async () => {
    const { store, queries, provider } = setup()
    await store.upsertMapping({ tenantId: 't', userId: 'alice', extension: '101' })
    const user = { id: 'alice', tenantId: 't', displayName: 'Alice', extension: '101' }
    const first = await provider.getSession!(user, browser)
    const second = await provider.getSession!(user, browser)
    expect(first).toMatchObject({ type: 'sip-webrtc', websocketUrl: 'wss://sip.test/ws', domain: 'sip.test', username: '101' })
    expect((first as { credential: string }).credential).toBe((second as { credential: string }).credential)
    expect(queries.filter(q => /CREATE TABLE/.test(q))).toHaveLength(1)
    // Re-provisioned at every session (same hashes): a `subscriber` table wiped under the Gateway heals itself.
    expect(queries.filter(q => /INSERT INTO subscriber/.test(q))).toHaveLength(2)
    // The store keeps the secret encrypted, never in clear.
    const stored = await store.getSipSecret('t', 'alice')
    expect(stored?.secretEnc).not.toContain((first as { credential: string }).credential)
  })

  it('forwards through the call_rules of the same database, once the schema is there, with the tenant and who holds each extension', async () => {
    const { store, queries, values, provider } = setup()
    await store.upsertMapping({ tenantId: 't', userId: 'alice', extension: '101' })
    await store.upsertMapping({ tenantId: 't', userId: 'bob', extension: '102' })
    expect((await provider.getCapabilities()).forwarding).toBe(true)
    await provider.setForwarding!({ id: 'alice', tenantId: 't', displayName: 'Alice', extension: '101' }, { always: '102', busy: '103' })
    const create = queries.findIndex(q => /CREATE TABLE IF NOT EXISTS call_rules/.test(q))
    const insert = queries.findIndex(q => /INSERT INTO call_rules/.test(q))
    expect(create).toBeGreaterThanOrEqual(0)
    expect(insert).toBeGreaterThan(create)
    // 103 is nobody's: its holder is empty, the next reconcile drops that forward.
    expect(values[insert]).toEqual(['101', 't', 'alice', '102', 'bob', '103', '', null, null, 20])
  })

  it('keeps the ring groups and the directory names in the same database, for its tenant', async () => {
    const { queries, values, provider } = setup()
    expect((await provider.getCapabilities()).groups).toBe(true)
    await provider.setGroup!({ number: '200', name: 'Accueil', members: ['101', '102'] }, 'create')
    const create = queries.findIndex(q => /CREATE TABLE IF NOT EXISTS call_groups/.test(q))
    const insert = queries.findIndex(q => /INSERT INTO call_groups/.test(q))
    expect(create).toBeGreaterThanOrEqual(0)
    expect(insert).toBeGreaterThan(create)
    // Created only where OpenSIPS has no account of that number in the tenant's domain.
    expect(queries[insert]).toMatch(/NOT EXISTS \(SELECT 1 FROM subscriber/)
    expect(values[insert]).toEqual(['200', 't', 'Accueil', ['101', '102'], 'sip.test'])
    await provider.syncExtensions!([{ extension: '101', userId: 'alice', displayName: 'Alice Martin' }])
    const names = queries.findIndex(q => /INSERT INTO display_names/.test(q))
    expect(values[names]).toEqual(['t', ['101'], ['Alice Martin']])
  })

  it('writes each SIP account for its holder, and reconciles the accounts with who holds each extension', async () => {
    const { store, queries, values, provider } = setup()
    await store.upsertMapping({ tenantId: 't', userId: 'alice', extension: '101' })
    await provider.getSession!({ id: 'alice', tenantId: 't', displayName: 'Alice', extension: '101' }, browser)
    // The account says whom it was written for: the reconciliation removes it once alice no longer holds 101.
    const insert = queries.findIndex(q => /INSERT INTO subscriber/.test(q))
    expect(queries[insert]).toMatch(/holder = EXCLUDED\.holder/)
    expect(values[insert]![0]).toBe('101')
    // In the domain of the tenant (ADR 0036: OpenSIPS authenticates with use_domain 1).
    expect(values[insert]![1]).toBe('sip.test')
    expect(values[insert]!.at(-1)).toBe('alice')
    const reconciles = () => queries.flatMap((q, i) => (/WITH stale AS/.test(q) ? [values[i]] : []))
    await provider.syncExtensions!([{ extension: '101', userId: 'carol' }, { extension: '102', userId: 'bob' }], ['alice'])
    // The extensions and their holders, the domain the provisioner writes, the bound of the removals, whom the platform spoke of.
    expect(reconciles()).toEqual([[['101', '102'], ['carol', 'bob'], 'sip.test', 10, 0.25, ['alice']]])
    // An empty mapping with nobody the platform spoke of removes nothing: no query.
    await provider.syncExtensions!([])
    expect(reconciles()).toHaveLength(1)
    await provider.syncExtensions!([], ['alice'])
    expect(reconciles()).toHaveLength(2)
    expect(queries.some(q => /DELETE FROM subscriber/.test(q) && !/WITH stale AS/.test(q))).toBe(false)
  })

  it('refuses an extension nobody is mapped to', async () => {
    const { provider } = setup()
    await expect(provider.getSession!({ id: 'x', tenantId: 't', displayName: 'X', extension: '999' }, browser)).rejects.toMatchObject({ statusCode: 404 })
  })

  it('lets several organisations share one OpenSIPS database, each on its own SIP domain (ADR 0036)', async () => {
    const versions = { rows: [{ table_name: 'subscriber', table_version: 8 }, { table_name: 'acc', table_version: 7 }, { table_name: 'missed_calls', table_version: 5 }] }
    const provisioner = new SubscriberProvisioner({ pool: { query: async (text: string) => (/SELECT table_name, table_version/.test(text) ? versions : { rows: [] }) }, realm: 'sip.test' })
    const env = { A_DB: 'postgres://gw:one@db.example.test/opensips', B_DB: 'postgres://other:two@DB.example.test:5432/opensips' }
    const factory = storedOpensipsFactory({ store: new MemoryStore(), key, env, provisionerFor: () => provisioner })
    const config = (ref: string, domain: string) => ({ websocketUrl: `wss://${domain}/ws`, domain, subscriberDbUrlRef: ref })
    const a = factory.create(config('env:A_DB', 'acme.sip.test'), { tenantId: 'acme', site: 'default' })
    const b = factory.create(config('env:B_DB', 'beta.sip.test'), { tenantId: 'beta', site: 'default' })
    // The same tenant again (a provider recreated) is fine too.
    const a2 = factory.create(config('env:A_DB', 'acme.sip.test'), { tenantId: 'acme', site: 'default' })
    for (const p of [a, b, a2]) await p.close()
  })

  it("refuses an organisation on the SIP domain another one has on the same database: it would take the other's accounts", () => {
    const versions = { rows: [{ table_name: 'subscriber', table_version: 8 }, { table_name: 'acc', table_version: 7 }, { table_name: 'missed_calls', table_version: 5 }] }
    const provisioner = new SubscriberProvisioner({ pool: { query: async (text: string) => (/SELECT table_name, table_version/.test(text) ? versions : { rows: [] }) }, realm: 'sip.test' })
    const env = { A_DB: 'postgres://gw:one@db.example.test/opensips', B_DB: 'postgres://other:two@DB.example.test:5432/opensips' }
    const factory = storedOpensipsFactory({ store: new MemoryStore(), key, env, provisionerFor: () => provisioner })
    const config = (ref: string, domain: string) => ({ websocketUrl: `wss://${domain}/ws`, domain, subscriberDbUrlRef: ref })
    factory.create(config('env:A_DB', 'acme.sip.test'), { tenantId: 'acme', site: 'default' })
    expect(() => factory.create(config('env:B_DB', 'ACME.sip.test'), { tenantId: 'beta', site: 'default' })).toThrow()
  })

  it('refuses to start without the secrets key', () => {
    const factory = storedOpensipsFactory({ store: new MemoryStore(), env: { OPENSIPS_DB_URL: 'postgres://x' } })
    expect(() => factory.create({ websocketUrl: 'wss://sip.test/ws', domain: 'sip.test', subscriberDbUrlRef: 'env:OPENSIPS_DB_URL' })).toThrow(/SECRETS_KEY/)
  })
})

// Against a real PostgreSQL (TEST_DATABASE_URL): what OpenSIPS reads to know whose a request is (ADR 0036).
if (process.env.TEST_DATABASE_URL) {
  describe('storedOpensipsFactory on PostgreSQL', () => {
    const schema = 'spec_sip_domains'
    const url = new URL(process.env.TEST_DATABASE_URL!)
    url.searchParams.set('options', `-c search_path=${schema}`)
    const pool = new pg.Pool({ connectionString: url.toString(), max: 2 })
    afterAll(async () => {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await pool.end()
    })
    const domains = async () => {
      const exists = (await pool.query("SELECT to_regclass('sip_domains') IS NOT NULL AS ok")).rows[0].ok
      return exists ? (await pool.query('SELECT domain, tenant_id FROM sip_domains ORDER BY domain')).rows : null
    }

    it("maps each organisation's SIP domain to it in sip_domains, follows a change of domain, and writes its accounts in that domain", async () => {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await pool.query(`CREATE SCHEMA ${schema}`)
      const store = new MemoryStore()
      const factory = storedOpensipsFactory({ store, key, env: { OPENSIPS_DB_URL: url.toString() } })
      const config = (domain: string) => ({ websocketUrl: `wss://${domain}/ws`, domain, subscriberDbUrlRef: 'env:OPENSIPS_DB_URL' })
      const acme = factory.create(config('acme.sip.test'), { tenantId: 'acme', site: 'default' })
      const beta = factory.create(config('beta.sip.test'), { tenantId: 'beta', site: 'default' })
      let acme2: typeof acme | undefined
      try {
        await vi.waitFor(async () => expect(await domains()).toEqual([
          { domain: 'acme.sip.test', tenant_id: 'acme' },
          { domain: 'beta.sip.test', tenant_id: 'beta' }
        ]), { timeout: 5_000, interval: 100 })
        // acme moves to another domain (its provider is rebuilt with the new configuration): the old one is no longer its.
        await acme.close()
        acme2 = factory.create(config('acme2.sip.test'), { tenantId: 'acme', site: 'default' })
        await vi.waitFor(async () => expect(await domains()).toEqual([
          { domain: 'acme2.sip.test', tenant_id: 'acme' },
          { domain: 'beta.sip.test', tenant_id: 'beta' }
        ]), { timeout: 5_000, interval: 100 })
        // The same extension in both: two accounts, each in its organisation's domain.
        await store.upsertMapping({ tenantId: 'acme', userId: 'alice', extension: '101' })
        await store.upsertMapping({ tenantId: 'beta', userId: 'bruno', extension: '101' })
        await acme2.getSession!({ id: 'alice', tenantId: 'acme', displayName: 'Alice', extension: '101' }, browser)
        await beta.getSession!({ id: 'bruno', tenantId: 'beta', displayName: 'Bruno', extension: '101' }, browser)
        expect((await pool.query("SELECT domain, holder FROM subscriber WHERE username = '101' ORDER BY domain")).rows).toEqual([
          { domain: 'acme2.sip.test', holder: 'alice' },
          { domain: 'beta.sip.test', holder: 'bruno' }
        ])
      } finally {
        await acme2?.close()
        await beta.close()
      }
    })
  })
}

describe('ProviderRegistry', () => {
  it('skips, and reports, a tenant whose provider type this Gateway no longer builds (an asterisk row from before step 4c)', () => {
    const created: string[] = []
    const factory = { type: 'opensips', create: (_: unknown, ctx?: { tenantId: string }) => (created.push(ctx!.tenantId), { close: async () => {} }) as never }
    const registry = new ProviderRegistry(
      [
        { tenantId: 'old', type: 'asterisk', config: {} },
        { tenantId: 'new', type: 'opensips', config: {} }
      ],
      [factory]
    )
    const warnings: string[] = []
    registry.startAll(w => void warnings.push(w))
    expect(created).toEqual(['new'])
    expect(warnings).toEqual(['Tenant old: no provider of type "asterisk" in this Gateway; remove or replace its provider_configs row'])
    expect([registry.serves('old'), registry.serves('new'), registry.serves('none')]).toEqual([false, true, false])
    expect(() => registry.forTenant('old')).toThrow(expect.objectContaining({ statusCode: 404 }))
  })
})
