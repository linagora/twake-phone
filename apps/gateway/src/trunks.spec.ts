import { randomBytes } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { ProviderFactory, TelephonyProvider } from '@twake/telephony-provider-sdk'
import type { DidRange, EmergencySite, Trunk } from '@twake/telephony-types'
import { buildApp, type BuildOptions } from './app.js'
import { TicketStore } from './auth.js'
import { decrypt } from './crypto.js'
import { StoreDirectory } from './directory.js'
import { EventBus } from './events.js'
import { MemberAccounts } from './member-events.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'
import { checkPublicAddresses, type TrunkAddresses, type TrunkDns } from './trunk-addresses.js'
import { defaultTrunk, freeNumbers, parseDid, parseSite, parseTrunk, providerTrunks, publicTrunk, trunkFromEnv, trunkRecord } from './trunks.js'
import { parseNetworks } from './webhook-delivery.js'

// Fictional numbers only (ARCEP: 01 99 00 xx xx, 06 39 98 xx xx), documentation addresses (RFC 5737) and names.
const trunk = { auth: 'register', domain: 'operator.example', proxies: ['192.0.2.20', 'sip2.operator.example:5070'], username: '0033199000100', password: 'not-a-real-one', codecs: ['PCMA', 'PCMU'], defaultNumber: '+33199000100' }

describe('parseTrunk', () => {
  it('refuses blocks of numbers that are not numbers, go backwards or share one', () => {
    const block = (...numbers: unknown[]) => () => parseTrunk({ ...trunk, numbers })
    expect(block('+33199000100')).toThrow(/^numbers/)
    expect(block({ first: '0199000100' })).toThrow(/^first/)
    expect(block({ first: '+33199000105', last: '+33199000101' })).toThrow(/^last/)
    expect(block({ first: '+33199000100', last: '+33199000105' }, { first: '+33199000105' })).toThrow(/each number in one block/)
  })

  it('keeps what an operator needs, in order, and the password apart', () => {
    expect(parseTrunk({ ...trunk, name: ' Opérateur ', realm: 'operator.example', registerExpires: 900, assertIdentity: true, numberFormat: 'national' })).toEqual({
      config: { name: 'Opérateur', auth: 'register', domain: 'operator.example', proxies: ['192.0.2.20', 'sip2.operator.example:5070'], username: '0033199000100', realm: 'operator.example', registerExpires: 900, codecs: ['PCMA', 'PCMU'], numberFormat: 'national', assertIdentity: true, defaultNumber: '+33199000100' },
      password: 'not-a-real-one'
    })
    // Recognised by its address: no login needed; the format is E.164 by default.
    expect(parseTrunk({ auth: 'ip', domain: 'operator.example', sources: ['192.0.2.30', '192.0.2.31'], codecs: ['G722', 'PCMA'], defaultNumber: '+33199000100' })).toEqual({
      config: { auth: 'ip', domain: 'operator.example', sources: ['192.0.2.30', '192.0.2.31'], codecs: ['G722', 'PCMA'], numberFormat: 'e164', defaultNumber: '+33199000100' },
      password: undefined
    })
    // A trunk that registers may name the addresses its operator calls from too (its SBCs are not always its
    // servers); what it may call, and whether it is the default one.
    expect(parseTrunk({ ...trunk, sources: ['192.0.2.30'], allowed: ['fixed', 'mobile', 'overseas'], default: true }).config).toMatchObject({ sources: ['192.0.2.30'], allowed: ['fixed', 'mobile', 'overseas'], default: true })
    expect(parseTrunk({ ...trunk, default: false }).config).not.toHaveProperty('default')
  })

  it('refuses anything that could not go into a SIP message or the database of the SIP server, naming the field', () => {
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ auth: 'digest' }, /^auth/],
      [{ domain: '' }, /^domain/],
      [{ domain: 'operator.example:5060' }, /^domain/],
      [{ domain: 'operator.example;lr' }, /^domain/],
      [{ proxies: ['192.0.2.20:99999'] }, /^proxies/],
      [{ proxies: ['a', 'b', 'c', 'd', 'e'] }, /^proxies/],
      [{ proxies: ['192.0.2.20', '192.0.2.20'] }, /^proxies/],
      [{ username: "0033' OR 1=1" }, /^username/],
      [{ realm: 'a"b' }, /^realm/],
      [{ registerExpires: 30 }, /^registerExpires/],
      [{ codecs: [] }, /^codecs/],
      [{ codecs: ['PCMA', 'GSM'] }, /^codecs/],
      [{ codecs: ['PCMA', 'PCMA'] }, /^codecs/],
      [{ numberFormat: 'local' }, /^numberFormat/],
      [{ defaultNumber: '0199000100' }, /^defaultNumber/],
      // « +33 (0)1 … » of the business cards: no French number has a 0 after +33 (review 7 n°4).
      [{ defaultNumber: '+330199000100' }, /^defaultNumber/],
      [{ password: 'two\nlines' }, /^password/],
      [{ password: 'x'.repeat(65) }, /^password/],
      [{ password: undefined }, /registers needs a username and a password/],
      [{ username: undefined }, /registers needs a username and a password/],
      [{ sources: ['2001:db8::1'] }, /^sources/],
      [{ proxies: ['[2001:db8::20]:5060'] }, /^proxies/],
      [{ registrar: '[2001:db8::20]' }, /^registrar/],
      [{ allowed: [] }, /^allowed/],
      [{ allowed: ['premium'] }, /^allowed/],
      [{ allowed: ['emergency'] }, /^allowed/],
      [{ allowed: ['fixed', 'fixed'] }, /^allowed/],
      [{ default: 'yes' }, /^default/],
      [{ name: 'two\nlines' }, /^name/]
    ]
    for (const [change, error] of bad) {
      const body = { ...trunk, ...change }
      expect(() => parseTrunk(body), JSON.stringify(change)).toThrow(error)
      try {
        parseTrunk(body)
      } catch (err) {
        expect(err).toMatchObject({ statusCode: 400, code: 'TRUNK_INVALID' })
      }
    }
    expect(() => parseTrunk(null)).toThrow(/JSON object/)
  })

  it('calls abroad only the countries listed with international, never every country nor a code of no country', () => {
    expect(parseTrunk({ ...trunk, allowed: ['fixed', 'international'], countries: ['44', '32', '1'] }).config).toMatchObject({ allowed: ['fixed', 'international'], countries: ['44', '32', '1'] })
    // The North American plan per area: `1` (the United States and Canada) does not start Jamaica's 1876, listed apart.
    expect(parseTrunk({ ...trunk, allowed: ['international'], countries: ['1', '1876'] }).config).toMatchObject({ countries: ['1', '1876'] })
    const bad: [Record<string, unknown>, RegExp][] = [
      // `international` alone would be the whole world.
      [{ allowed: ['international'] }, /^countries: .* required with international/],
      [{ allowed: ['international'], countries: [] }, /^countries/],
      [{ allowed: ['fixed'], countries: ['44'] }, /^countries: only with international/],
      [{ countries: ['44'] }, /^countries: only with international/],
      // France and its overseas have classes of their own; satellites, international networks and premium rate,
      // international freephone and shared cost: never.
      ...['33', '262', '508', '590', '594', '596', '687', '689', '681', '870', '878', '881', '882', '883', '888', '979', '800', '808', '991'].map(c => [{ allowed: ['international'], countries: [c] }, /^countries/] as [Record<string, unknown>, RegExp]),
      [{ allowed: ['international'], countries: ['+44'] }, /^countries/],
      [{ allowed: ['international'], countries: ['044'] }, /^countries/],
      [{ allowed: ['international'], countries: ['4444'] }, /^countries/],
      // An area of the North American plan is four digits, 1 then its area code (2 to 9 first).
      [{ allowed: ['international'], countries: ['1034'] }, /^countries/],
      [{ allowed: ['international'], countries: ['18'] }, /^countries/],
      [{ allowed: ['international'], countries: ['18765'] }, /^countries/],
      [{ allowed: ['international'], countries: ['*'] }, /^countries/],
      [{ allowed: ['international'], countries: ['44', '44'] }, /^countries/],
      // A code that starts another would call it too.
      [{ allowed: ['international'], countries: ['4', '44'] }, /^countries: .*none the start of another/],
      [{ allowed: ['international'], countries: Array.from({ length: 65 }, (_, i) => String(200 + i)) }, /^countries/]
    ]
    for (const [change, error] of bad) {
      expect(() => parseTrunk({ ...trunk, ...change }), JSON.stringify(change)).toThrow(error)
      try {
        parseTrunk({ ...trunk, ...change })
      } catch (err) {
        expect(err).toMatchObject({ statusCode: 400, code: 'TRUNK_INVALID' })
      }
    }
  })

  it('keeps the current password unless a new one is given, and removes it on null', () => {
    const key = randomBytes(32)
    const first = trunkRecord('A', 'operator', parseTrunk(trunk), undefined, key)
    expect(decrypt(first.passwordEnc!, key)).toBe('not-a-real-one')
    const { password: _password, ...withoutPassword } = trunk
    const same = trunkRecord('A', 'operator', parseTrunk(withoutPassword, first), first, key)
    expect(same.passwordEnc).toBe(first.passwordEnc)
    expect(() => parseTrunk({ ...withoutPassword, password: null }, first)).toThrow(/registers needs a username and a password/)
    const ip = trunkRecord('A', 'operator', parseTrunk({ ...withoutPassword, auth: 'ip', password: null }, first), first, key)
    expect(ip.passwordEnc).toBeUndefined()
    for (const elsewhere of [{ domain: 'other.example' }, { proxies: ['other.example'] }, { registrar: 'other.example' }, { username: 'other' }, { realm: 'other' }]) {
      expect(() => parseTrunk({ ...withoutPassword, ...elsewhere }, first)).toThrow(/^password: required again/)
      expect(parseTrunk({ ...trunk, ...elsewhere }, first).password).toBe('not-a-real-one')
    }
    // Never shown; handed in clear to the provider only.
    expect(publicTrunk(first)).toEqual({ id: 'operator', ...parseTrunk(trunk).config, hasPassword: true })
    expect(JSON.stringify(publicTrunk(first))).not.toContain('not-a-real-one')
    expect(providerTrunks([first, ip], key)).toEqual([{ id: 'operator', ...parseTrunk(trunk).config, password: 'not-a-real-one' }, { id: 'operator', ...ip.config }])
    // Without SECRETS_KEY: a trunk without a password only.
    expect(() => trunkRecord('A', 'operator', parseTrunk(trunk), undefined, undefined)).toThrow(/SECRETS_KEY/)
    expect(() => providerTrunks([first], undefined)).toThrow(/SECRETS_KEY/)
  })

  it('hands the default trunk first (the one marked, else the first one): its number is presented by whoever has none', () => {
    const ip = { auth: 'ip', domain: 'operator.example', codecs: ['PCMA'], defaultNumber: '+33199000100' }
    const a = trunkRecord('A', 'a', parseTrunk(ip), undefined, undefined)
    const b = trunkRecord('A', 'b', parseTrunk({ ...ip, defaultNumber: '+33199000200' }), undefined, undefined)
    const c = trunkRecord('A', 'c', parseTrunk({ ...ip, default: true }), undefined, undefined)
    expect(defaultTrunk([a, b])?.id).toBe('a')
    expect(defaultTrunk([a, b, c])?.id).toBe('c')
    expect(providerTrunks([a, b, c], undefined).map(t => t.id)).toEqual(['c', 'a', 'b'])
    expect(providerTrunks([], undefined)).toEqual([])
  })
})

describe('parseSite', () => {
  const trunks = [{ id: 'operator', config: { defaultNumber: '+33199000100' } }] as unknown as Parameters<typeof parseSite>[2]
  const dids: DidRange[] = [{ id: 'desk', trunkId: 'operator', first: '+33199000350', last: '+33199000359', target: '101' }, { id: 'other', trunkId: 'backup', first: '+33199000400', last: '+33199000400', target: '102' }]
  const site = { name: ' Paris ', address: '1 rue de Rivoli', trunkId: 'operator', number: '+33199000355', members: ['u2', 'u1'] }
  it('keeps the site checked, its people sorted, and its number only when it is one of its trunk', () => {
    expect(parseSite('paris', site, trunks, dids)).toEqual({ id: 'paris', name: 'Paris', address: '1 rue de Rivoli', trunkId: 'operator', number: '+33199000355', members: ['u1', 'u2'] })
    expect(parseSite('paris', { ...site, number: '+33199000100', members: undefined }, trunks, dids).members).toEqual([])
    for (const [change, error] of [
      [{ number: '+33199000400' }, /neither a direct number/],
      [{ number: '+33199000999' }, /neither a direct number/],
      [{ number: '0199000355' }, /^number/],
      [{ number: '+330199000355' }, /^number/],
      [{ trunkId: 'backup' }, /^trunkId/],
      [{ name: '' }, /^name/],
      [{ name: 'a\nb' }, /^name/],
      [{ address: 'x'.repeat(201) }, /^address/],
      [{ members: ['u1', 'u1'] }, /each person once/],
      [{ members: [''] }, /^members/],
      [{ members: 'u1' }, /^members/]
    ] as [Record<string, unknown>, RegExp][])
      expect(() => parseSite('paris', { ...site, ...change }, trunks, dids), JSON.stringify(change)).toThrow(error)
    expect(() => parseSite('Paris!', site, trunks, dids)).toThrow(/^id/)
    expect(() => parseSite('paris', [], trunks, dids)).toThrow(/JSON object/)
  })
})

describe('parseDid', () => {
  const trunks = [{ id: 'operator' }]
  it('takes one number or a range, and an extension, a group, or the last digits of the number called', () => {
    expect(parseDid('reception', { trunkId: 'operator', first: '+33199000101', target: '101' }, trunks, [])).toEqual({ id: 'reception', trunkId: 'operator', first: '+33199000101', last: '+33199000101', target: '101' })
    expect(parseDid('sales', { trunkId: 'operator', first: '+33199000130', last: '+33199000139', suffixDigits: 3 }, trunks, [])).toEqual({ id: 'sales', trunkId: 'operator', first: '+33199000130', last: '+33199000139', suffixDigits: 3 })
  })

  it('refuses a number of no trunk, no E.164, a backward or oversized range, both or neither target', () => {
    const bad: [string, Record<string, unknown>, RegExp][] = [
      ['Sales', { trunkId: 'operator', first: '+33199000101', target: '101' }, /^id/],
      ['x', { trunkId: 'other', first: '+33199000101', target: '101' }, /^trunkId/],
      ['x', { trunkId: 'operator', first: '0199000101', target: '101' }, /^first/],
      ['x', { trunkId: 'operator', first: '+330199000101', target: '101' }, /^first/],
      ['x', { trunkId: 'operator', first: '+33199000109', last: '+33199000101', target: '101' }, /^last/],
      ['x', { trunkId: 'operator', first: '+33199000101', last: '+331990001011', target: '101' }, /^last/],
      ['x', { trunkId: 'operator', first: '+33199000000', last: '+33199099999', suffixDigits: 5 }, /10000 numbers/],
      ['x', { trunkId: 'operator', first: '+33199000101', target: "101' --" }, /^target/],
      // An extension or a group of the internal plan (2 to 6 digits, the first not 0), never a number of the public network.
      ...['0101', '0199000101', '+33199000101', '1234567', '7', 'alice'].map(target => ['x', { trunkId: 'operator', first: '+33199000101', target }, /^target/] as [string, Record<string, unknown>, RegExp]),
      ['x', { trunkId: 'operator', first: '+33199000101' }, /one of them/],
      ['x', { trunkId: 'operator', first: '+33199000101', target: '101', suffixDigits: 3 }, /one of them/],
      ['x', { trunkId: 'operator', first: '+33199000101', suffixDigits: 7 }, /^suffixDigits/]
    ]
    for (const [id, body, error] of bad) expect(() => parseDid(id, body, trunks, []), JSON.stringify(body)).toThrow(error)
  })

  it('never makes a direct number ring an emergency number or another short number of the French plan', () => {
    const reserved = (body: Record<string, unknown>) => {
      try {
        parseDid('x', { trunkId: 'operator', ...body }, trunks, [])
      } catch (err) {
        return err as Error & { statusCode?: number; code?: string }
      }
      return undefined
    }
    for (const target of ['15', '17', '18', '112', '114', '115', '119', '191', '196', '197', '116000', '116006', '118218'])
      expect(reserved({ first: '+33199000101', target }), target).toMatchObject({ statusCode: 400, code: 'DID_RESERVED' })
    // The last digits of the numbers called make the extension: a range whose suffixes cross one is refused, naming them.
    const range = reserved({ first: '+33199000100', last: '+33199000199', suffixDigits: 3 })
    expect(range).toMatchObject({ statusCode: 400, code: 'DID_RESERVED' })
    expect(range?.message).toContain('112, 114, 115, 119, 191, 196, 197')
    expect(reserved({ first: '+33199000010', last: '+33199000019', suffixDigits: 2 })?.message).toContain('15, 17, 18')
    expect(reserved({ first: '+33199116000', last: '+33199116009', suffixDigits: 6 })?.code).toBe('DID_RESERVED')
    // Their neighbours are extensions like any other.
    expect(reserved({ first: '+33199000100', last: '+33199000109', suffixDigits: 3 })).toBeUndefined()
    expect(reserved({ first: '+33199000120', last: '+33199000189', suffixDigits: 3 })).toBeUndefined()
    expect(reserved({ first: '+33199000101', target: '1120' })).toBeUndefined()
  })

  it('gives no number to two ranges (409), a range being free to change itself', () => {
    const others: DidRange[] = [{ id: 'sales', trunkId: 'operator', first: '+33199000130', last: '+33199000139', suffixDigits: 3 }]
    expect(() => parseDid('x', { trunkId: 'operator', first: '+33199000139', target: '101' }, trunks, others)).toThrow(expect.objectContaining({ statusCode: 409, code: 'DID_OVERLAP' }))
    expect(() => parseDid('x', { trunkId: 'operator', first: '+33199000100', last: '+33199000130', target: '101' }, trunks, others)).toThrow(/sales/)
    expect(parseDid('x', { trunkId: 'operator', first: '+33199000120', target: '101' }, trunks, others).first).toBe('+33199000120')
    expect(parseDid('sales', { trunkId: 'operator', first: '+33199000130', last: '+33199000135', suffixDigits: 3 }, trunks, others).last).toBe('+33199000135')
  })
})

describe('trunkFromEnv', () => {
  it('reads a first trunk and its direct numbers from TRUNK_*, and nothing without TRUNK_DOMAIN', () => {
    expect(trunkFromEnv({})).toBeUndefined()
    const seed = trunkFromEnv({
      TRUNK_DOMAIN: 'operator.example',
      TRUNK_PROXIES: '192.0.2.20, 192.0.2.21:5070',
      TRUNK_USERNAME: '0033199000100',
      TRUNK_PASSWORD: 'not-a-real-one',
      TRUNK_DEFAULT_NUMBER: '+33199000100',
      TRUNK_SOURCES: '192.0.2.40',
      TRUNK_DIDS: '+33199000101=101, +33199000130..+33199000139=last:3'
    })
    expect(seed).toEqual({
      id: 'operator',
      parsed: { config: { auth: 'register', domain: 'operator.example', proxies: ['192.0.2.20', '192.0.2.21:5070'], sources: ['192.0.2.40'], username: '0033199000100', codecs: ['PCMA', 'PCMU'], numberFormat: 'e164', defaultNumber: '+33199000100' }, password: 'not-a-real-one' },
      dids: [
        { id: 'operator-1', trunkId: 'operator', first: '+33199000101', last: '+33199000101', target: '101' },
        { id: 'operator-2', trunkId: 'operator', first: '+33199000130', last: '+33199000139', suffixDigits: 3 }
      ]
    })
    expect(trunkFromEnv({ TRUNK_DOMAIN: 'operator.example', TRUNK_AUTH: 'ip', TRUNK_DEFAULT_NUMBER: '+33199000100', TRUNK_ALLOWED: 'fixed, mobile,overseas' })?.parsed.config.allowed).toEqual(['fixed', 'mobile', 'overseas'])
    expect(() => trunkFromEnv({ TRUNK_DOMAIN: 'operator.example', TRUNK_AUTH: 'ip', TRUNK_DEFAULT_NUMBER: '+33199000100', TRUNK_ALLOWED: 'premium' })).toThrow(/^TRUNK_\*: allowed/)
    expect(trunkFromEnv({ TRUNK_DOMAIN: 'operator.example', TRUNK_AUTH: 'ip', TRUNK_DEFAULT_NUMBER: '+33199000100', TRUNK_ALLOWED: 'fixed,international', TRUNK_COUNTRIES: '44, 32' })?.parsed.config).toMatchObject({ allowed: ['fixed', 'international'], countries: ['44', '32'] })
    expect(() => trunkFromEnv({ TRUNK_DOMAIN: 'operator.example', TRUNK_AUTH: 'ip', TRUNK_DEFAULT_NUMBER: '+33199000100', TRUNK_ALLOWED: 'international' })).toThrow(/^TRUNK_\*: countries/)
    expect(() => trunkFromEnv({ TRUNK_DOMAIN: 'operator.example', TRUNK_AUTH: 'ip', TRUNK_DEFAULT_NUMBER: '+33199000100', TRUNK_DIDS: '+33199000100..+33199000199=last:3' })).toThrow(/^TRUNK_DIDS .*112, 114/)
    expect(() => trunkFromEnv({ TRUNK_DOMAIN: 'operator.example', TRUNK_DEFAULT_NUMBER: '+33199000100' })).toThrow(/^TRUNK_\*: a trunk that registers needs/)
    expect(() => trunkFromEnv({ TRUNK_DOMAIN: 'operator.example', TRUNK_AUTH: 'ip', TRUNK_DEFAULT_NUMBER: '+33199000100', TRUNK_DIDS: '+33199000101' })).toThrow(/^TRUNK_DIDS: "\+33199000101" is not/)
    expect(() => trunkFromEnv({ TRUNK_DOMAIN: 'operator.example', TRUNK_AUTH: 'ip', TRUNK_DEFAULT_NUMBER: '+33199000100', TRUNK_DIDS: '+33199000101=101,+33199000101=102' })).toThrow(/^TRUNK_DIDS \+33199000101=102: .*operator-1/)
  })
})

const PLATFORM_TOKEN = 'the-token-of-the-platform-service-of-the-tests'

describe('trunk routes', () => {
  const setup = async (opts: { withTrunks?: boolean; noProvider?: boolean; key?: Buffer | null; store?: MemoryStore; refuse?: (trunks: Trunk[], dids: DidRange[]) => Error | undefined; memberAccounts?: MemberAccounts; holds?: (extension: string, userId: string) => boolean; status?: () => Promise<unknown>; statusCacheMs?: number; logged?: unknown[][]; trunkAddresses?: BuildOptions['trunkAddresses']; trunkAddressesMs?: number; writeLimits?: BuildOptions['trunkWriteLimits'] } = {}) => {
    process.env.AUTH_MODE = 'dev'
    const store = opts.store ?? new MemoryStore()
    // Who holds the extensions the direct numbers ring (tenant A), and its ring group 200.
    await store.upsertMapping({ tenantId: 'A', userId: 'alice', extension: '101' })
    await store.upsertMapping({ tenantId: 'A', userId: 'jean', extension: '102' })
    const handed: { trunks: (Trunk & { password?: string })[]; dids: DidRange[] }[] = []
    const handedSites: EmergencySite[][] = []
    // fail: what the provider throws at the next set it is handed (written, then not reloaded: a 502).
    const control: { fail?: Error } = {}
    const provider = {
      getStatus: () => 'CONNECTED',
      getCapabilities: async () => ({ trunks: opts.withTrunks !== false }),
      subscribe: async function* () {},
      close: async () => {},
      listGroups: async () => [{ number: '200', name: 'Accueil', members: ['101'] }],
      ...(opts.status ? { getTrunkStatus: opts.status } : {}),
      ...(opts.holds ? { holdsAccount: async (extension: string, userId: string) => opts.holds!(extension, userId) } : {}),
      ...(opts.withTrunks !== false
        ? {
            setTrunks: async (trunks: (Trunk & { password?: string })[], dids: DidRange[], sites: EmergencySite[] = []) => {
              const refusal = opts.refuse?.(trunks, dids)
              if (refusal) throw refusal
              handed.push({ trunks, dids })
              handedSites.push(structuredClone(sites))
              const fail = control.fail
              control.fail = undefined
              if (fail) throw fail
            }
          }
        : {})
    }
    const factory: ProviderFactory<unknown> = { type: 'recording', create: () => provider as unknown as TelephonyProvider }
    const registry = new ProviderRegistry(opts.noProvider ? [] : ['A', 'B'].map(tenantId => ({ tenantId, type: 'recording', config: {} })), [factory])
    const key = opts.key === null ? undefined : (opts.key ?? randomBytes(32))
    const app = await buildApp(registry, {
      store,
      bus: new EventBus(),
      directory: new StoreDirectory(store),
      tickets: new TicketStore(),
      admin: { adminRole: 'twakephone-admin', adminUsers: new Set(), orgAdminRoles: new Set(['owner', 'admin']), platformToken: PLATFORM_TOKEN },
      ...(key ? { secretsKey: key } : {}),
      ...(opts.memberAccounts ? { memberAccounts: opts.memberAccounts } : {}),
      ...(opts.trunkAddresses ? { trunkAddresses: opts.trunkAddresses } : {}),
      ...(opts.trunkAddressesMs ? { trunkAddressesMs: opts.trunkAddressesMs } : {}),
      ...(opts.writeLimits ? { trunkWriteLimits: opts.writeLimits } : {}),
      ...(opts.statusCacheMs !== undefined ? { trunkStatusCacheMs: opts.statusCacheMs } : {})
    })
    const logged = opts.logged
    if (logged) {
      for (const level of ['error', 'warn', 'info'] as const) {
        const write = app.log[level].bind(app.log)
        app.log[level] = (...args: Parameters<typeof write>) => {
          logged.push([level, ...args])
          return write(...args)
        }
      }
    }
    registry.startAll()
    const as = (user: string, roles?: string, tenant = 'A') => ({ 'x-dev-user': user, 'x-dev-tenant': tenant, ...(roles ? { 'x-dev-roles': roles } : {}) })
    return { app, as, admin: as('root', 'twakephone-admin'), handed, handedSites, store, key, control, registry }
  }

  it('hands the provider a trunk saved while the organisation gets it', async () => {
    const meanwhile: { run?: () => Promise<void> } = {}
    const { app, admin, handed, registry } = await setup({ noProvider: true, trunkAddresses: async () => meanwhile.run?.() })
    // While the addresses of the trunk are checked, the organisation gets its provider, which is handed what is kept: nothing yet.
    meanwhile.run = async () => {
      await registry.follow([{ tenantId: 'A', type: 'recording', config: {} }])
      await vi.waitFor(() => expect(handed).toHaveLength(1))
    }
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: admin, payload: trunk })).statusCode).toBe(201)
    expect(handed.at(-1)?.trunks.map(t => t.id)).toEqual(['operator'])
  })

  it('lets the owner and the administrators of an organisation write its trunks and numbers, not its members, and nothing else of the administration', async () => {
    const { app, as, store } = await setup()
    const role = (orgRole: string, tenant = 'A') => ({ ...as('olivia', undefined, tenant), 'x-dev-org-role': orgRole })
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: role('owner'), payload: trunk })).statusCode).toBe(201)
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/dids/alice', headers: role('admin'), payload: { trunkId: 'operator', first: '+33199000101', target: '101' } })).statusCode).toBe(201)
    expect((await app.inject({ url: '/api/v1/admin/trunks', headers: role('admin', 'B') })).json()).toEqual({ items: [] })
    expect((await app.inject({ url: '/api/v1/admin/trunks', headers: role('member') })).statusCode).toBe(403)
    for (const url of ['/api/v1/admin/users', '/api/v1/admin/sites']) expect((await app.inject({ url, headers: role('owner') })).statusCode).toBe(403)
    expect((await app.inject({ url: '/api/v1/me', headers: role('owner') })).json().features.admin).toBe(false)
    expect(await store.listTrunks('B')).toEqual([])
  })

  it('opens every trunk and direct number route to both, and no other administration route', async () => {
    const { app, as } = await setup()
    const owner = { ...as('olivia'), 'x-dev-org-role': 'owner' }
    const platform = { authorization: `Bearer ${PLATFORM_TOKEN}`, 'x-organization-id': 'A' }
    const status = async (method: 'GET' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>) => (await app.inject({ method, url: `/api/v1/admin/${url}`, headers })).statusCode
    for (const headers of [owner, platform]) {
      const refused = headers === owner ? 403 : 401
      for (const [method, url] of [['GET', 'trunks'], ['GET', 'trunks/status'], ['DELETE', 'trunks/none'], ['DELETE', 'trunks/none/operator/fallback'], ['GET', 'dids'], ['DELETE', 'dids/none'], ['GET', 'numbers/free']] as const)
        expect([401, 403], `${method} ${url}`).not.toContain(await status(method, url, headers))
      for (const url of ['users', 'sites', 'groups', 'flows', 'operator', 'voicemail']) expect(await status('GET', url, headers), url).toBe(refused)
    }
  })

  it('bounds how often an organisation writes its trunks and its direct numbers, whoever writes, refused changes included', async () => {
    const { app, as, admin, handed } = await setup({ writeLimits: { trunks: 3, dids: 2 }, refuse: trunks => (trunks.some(t => t.name === 'refused') ? Object.assign(new Error('refused'), { statusCode: 409, code: 'NUMBER_OTHER_TENANT' }) : undefined) })
    const status = async (method: 'PUT' | 'DELETE', url: string, payload?: object, headers: Record<string, string> = admin) => {
      const r = await app.inject({ method, url: `/api/v1/admin/${url}`, headers, ...(payload ? { payload } : {}) })
      return r.statusCode === 429 ? `429 ${r.json<{ code: string }>().code}` : r.statusCode
    }
    expect(await status('PUT', 'trunks/operator', trunk)).toBe(201)
    expect(await status('PUT', 'trunks/operator', { ...trunk, name: 'refused' })).toBe(409)
    expect(await status('DELETE', 'trunks/none')).toBe(404)
    const before = handed.length
    expect(await status('PUT', 'trunks/operator', trunk, { ...as('olivia'), 'x-dev-org-role': 'owner' })).toBe('429 TRUNK_RATE')
    expect(await status('DELETE', 'trunks/operator')).toBe('429 TRUNK_RATE')
    expect(await status('DELETE', 'trunks/operator/operator/fallback')).toBe('429 TRUNK_RATE')
    expect(handed).toHaveLength(before)
    // Counted apart, and for this organisation only.
    expect(await status('PUT', 'dids/alice', { trunkId: 'operator', first: '+33199000101', target: '101' })).toBe(201)
    expect(await status('DELETE', 'dids/alice')).toBe(204)
    expect(await status('DELETE', 'dids/alice')).toBe('429 TRUNK_RATE')
    expect(await status('PUT', 'trunks/operator', { ...trunk, username: '0033199000200' }, as('root', 'twakephone-admin', 'B'))).toBe(201)
    expect((await app.inject({ url: '/api/v1/admin/trunks', headers: admin })).statusCode).toBe(200)
  })

  it("lets the platform's service write the trunks of the organisation it names, and nothing else", async () => {
    const { app, store } = await setup()
    const platform = (organization?: string, token = PLATFORM_TOKEN) => ({ authorization: `Bearer ${token}`, ...(organization ? { 'x-organization-id': organization } : {}) })
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: platform('B'), payload: trunk })).statusCode).toBe(201)
    expect((await store.listTrunks('B')).map(t => t.id)).toEqual(['operator'])
    expect(await store.listTrunks('A')).toEqual([])
    expect((await app.inject({ url: '/api/v1/admin/trunks', headers: platform() })).json()).toMatchObject({ code: 'ORGANIZATION_REQUIRED' })
    expect((await app.inject({ url: '/api/v1/admin/trunks', headers: platform('B', `${PLATFORM_TOKEN}x`) })).statusCode).toBe(401)
    expect((await app.inject({ url: '/api/v1/admin/sites', headers: platform('B') })).statusCode).toBe(401)
  })

  it('keeps the trunks and numbers of an organisation without a provider, and hands them to the one it gets', async () => {
    const store = new MemoryStore()
    const key = randomBytes(32)
    const { app, admin } = await setup({ store, key, noProvider: true })
    const call = (method: 'GET' | 'PUT' | 'DELETE', url: string, payload?: object) => app.inject({ method, url: `/api/v1/admin/${url}`, headers: admin, ...(payload ? { payload } : {}) })
    expect((await call('GET', 'trunks')).json()).toEqual({ items: [] })
    expect((await call('PUT', 'trunks/operator', { ...trunk, numbers: [{ first: '+33199000101', last: '+33199000102' }] })).statusCode).toBe(201)
    expect((await call('PUT', 'trunks/spare', { ...trunk, defaultNumber: '+33199000200' })).statusCode).toBe(201)
    expect((await call('DELETE', 'trunks/spare')).statusCode).toBe(204)
    expect((await call('PUT', 'dids/alice', { trunkId: 'operator', first: '+33199000101', target: '101' })).statusCode).toBe(201)
    expect((await call('PUT', 'dids/nobody', { trunkId: 'operator', first: '+33199000102', target: '999' })).json()).toMatchObject({ code: 'DID_TARGET' })
    expect((await call('GET', 'trunks')).json().items).toMatchObject([{ id: 'operator', hasPassword: true }])
    expect((await call('GET', 'trunks/status')).json()).toEqual({ available: false, active: false, items: [] })
    expect((await call('GET', 'numbers/free')).json()).toEqual({ items: [{ number: '+33199000102', trunkId: 'operator' }], total: 1 })

    // Two Gateways started on the same store: each hands the whole set over, once, and the store does not change. That
    // the second one writes nothing is the provider's own (« nothing when they hold already », provider-opensips).
    for (const { handed } of await Promise.all([setup({ store, key }), setup({ store, key })]))
      await vi.waitFor(() => expect(handed.filter(set => set.trunks.length)).toMatchObject([{ trunks: [{ id: 'operator', password: 'not-a-real-one' }], dids: [{ id: 'alice' }] }]))
    expect(await store.listTrunks('A')).toHaveLength(1)
    expect(await store.listDids('A')).toHaveLength(1)
  })

  it('checks a trunk without a provider as it does with one', async () => {
    // The documentation addresses are refused too: only the internal one is given to the check.
    const { app, as, admin, store } = await setup({ noProvider: true, trunkAddresses: async t => (t.proxies?.includes('10.0.0.1') ? checkPublicAddresses(t, parseNetworks('')) : undefined) })
    const put = async (id: string, change: Record<string, unknown>, headers: Record<string, string> = admin) => (await app.inject({ method: 'PUT', url: `/api/v1/admin/trunks/${id}`, headers, payload: { ...trunk, domain: '203.0.113.20', proxies: ['203.0.113.20'], ...change } })).json()
    expect(await put('operator', { proxies: ['10.0.0.1'] })).toMatchObject({ code: 'TRUNK_ADDRESS' })
    expect(await put('operator', { numbers: [{ first: '+33199000101' }] })).toMatchObject({ id: 'operator' })
    expect(await put('operator', { proxies: ['203.0.113.21'], password: undefined })).toMatchObject({ code: 'TRUNK_INVALID' })
    expect(await put('spare', { numbers: [{ first: '+33199000101' }] })).toMatchObject({ code: 'NUMBERS_OVERLAP' })
    expect((await app.inject({ url: '/api/v1/admin/trunks', headers: as('root', 'twakephone-admin', 'B') })).json()).toEqual({ items: [] })
    expect(await store.listTrunks('A')).toHaveLength(1)
  })

  it('says that the trunks are not active, and logs an error, while the provider does not take them', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const logged: unknown[][] = []
      const { app, admin } = await setup({ refuse: () => new Error('the database is late'), logged })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(logged.filter(([level]) => level === 'error')).toEqual([])
      await vi.advanceTimersByTimeAsync(60_000)
      expect(logged.filter(([level]) => level === 'error').map(([, fields]) => (fields as { tenantId: string }).tenantId)).toEqual(['A', 'B'])
      expect((await app.inject({ url: '/api/v1/admin/trunks/status', headers: admin })).json()).toEqual({ available: false, active: false, items: [] })
    } finally {
      vi.useRealTimers()
    }
  })

  it('hands the other trunks over without those the provider refuses, and lets each of them be corrected', async () => {
    const store = new MemoryStore()
    const key = randomBytes(32)
    const saved = await setup({ store, key, noProvider: true })
    const write = (app: typeof saved.app, id: string, change: object) => app.inject({ method: 'PUT', url: `/api/v1/admin/trunks/${id}`, headers: saved.admin, payload: { ...trunk, ...change } })
    const [good, bad, worse] = ['+33199000100', '+33199000200', '+33199000300'].map(defaultNumber => ({ defaultNumber }))
    for (const [id, change] of [['good', good], ['bad', { ...bad, name: 'refused' }], ['worse', { ...worse, name: 'refused' }]] as const) expect((await write(saved.app, id, change!)).statusCode).toBe(201)
    for (const [id, trunkId, first] of [['alice', 'good', '+33199000101'], ['jean', 'bad', '+33199000201']]) expect((await saved.app.inject({ method: 'PUT', url: `/api/v1/admin/dids/${id}`, headers: saved.admin, payload: { trunkId, first, target: '101' } })).statusCode).toBe(201)

    const logged: unknown[][] = []
    const refuse = (trunks: Trunk[]) => {
      const t = trunks.find(x => x.name === 'refused')
      return t && Object.assign(new Error(`Trunk ${t.id}: refused`), { statusCode: 409, code: 'NUMBER_OTHER_TENANT', trunkId: t.id })
    }
    const { app, as, admin, handed } = await setup({ store, key, refuse, logged })
    await vi.waitFor(() => expect(handed.filter(set => set.trunks.length)).toMatchObject([{ trunks: [{ id: 'good' }], dids: [{ id: 'alice' }] }]))
    const status = async (headers = admin) => (await app.inject({ url: '/api/v1/admin/trunks/status', headers })).json()
    const refusal = (id: string) => ({ id, code: 'NUMBER_OTHER_TENANT', message: `Trunk ${id}: refused` })
    // Said even when the provider cannot say how the others are doing.
    expect(await status()).toEqual({ available: false, active: true, items: [], refused: [refusal('bad'), refusal('worse')] })
    expect(await status(as('root', 'twakephone-admin', 'B'))).not.toHaveProperty('refused')
    expect(logged.filter(([level]) => level === 'error').map(([, fields]) => (fields as { trunkId: string }).trunkId)).toEqual(['bad', 'worse'])

    // The other one still refused keeps neither a change nor a correction from being made; a trunk refused as it is
    // being saved is not left out in silence.
    expect((await write(app, 'good', { ...good, name: 'Renamed' })).statusCode).toBe(200)
    expect(handed.at(-1)!.trunks.map(t => t.id)).toEqual(['good'])
    expect((await write(app, 'bad', { ...bad, name: 'refused', domain: 'other.example' })).statusCode).toBe(409)
    expect((await write(app, 'good', { ...good, name: 'refused' })).statusCode).toBe(409)
    expect((await status()).refused).toEqual([refusal('bad'), refusal('worse')])
    expect((await write(app, 'bad', { ...bad, name: 'Corrected' })).statusCode).toBe(200)
    expect((await status()).refused).toEqual([refusal('worse')])
    expect(handed.at(-1)).toMatchObject({ trunks: [{ id: 'good', name: 'Renamed' }, { id: 'bad' }], dids: [{ id: 'alice' }, { id: 'jean' }] })
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/admin/trunks/worse', headers: admin })).statusCode).toBe(204)
    expect(await status()).not.toHaveProperty('refused')
    expect(logged.filter(([level]) => level === 'error')).toHaveLength(2)
  })

  it('lists the numbers of the trunks that lead nowhere, and keeps the blocks a change does not say', async () => {
    const { app, admin } = await setup()
    const put = (url: string, payload: unknown) => app.inject({ method: 'PUT', url: `/api/v1/admin/${url}`, headers: admin, payload: payload as object })
    const free = async (query = '') => (await app.inject({ url: `/api/v1/admin/numbers/free${query}`, headers: admin })).json()
    expect((await put('trunks/operator', { ...trunk, numbers: [{ first: '+33199000100', last: '+33199000104' }, { first: '+33199000110' }] })).statusCode).toBe(201)
    expect((await put('dids/alice', { trunkId: 'operator', first: '+33199000101', last: '+33199000102', target: '101' })).statusCode).toBe(201)
    const numbers = ['+33199000103', '+33199000104', '+33199000110'].map(number => ({ number, trunkId: 'operator' }))
    // +33199000100 is the number the trunk presents.
    expect(await free()).toEqual({ items: numbers, total: 3 })
    expect(await free('?limit=1')).toEqual({ items: numbers.slice(0, 1), total: 3 })
    expect((await app.inject({ url: '/api/v1/admin/numbers/free?limit=0', headers: admin })).statusCode).toBe(400)

    expect((await put('trunks/operator', { ...trunk, name: 'Renamed' })).json().numbers).toHaveLength(2)
    expect((await put('trunks/second', { ...trunk, defaultNumber: '+33199000200', numbers: [{ first: '+33199000104' }] })).json()).toMatchObject({ code: 'NUMBERS_OVERLAP' })
    expect((await put('trunks/operator', { ...trunk, numbers: null })).json().numbers).toBeUndefined()
    expect(await free()).toEqual({ items: [], total: 0 })
  })

  const withMembers = async (refuse?: (trunks: Trunk[], dids: DidRange[]) => Error | undefined) => {
    const store = new MemoryStore()
    const memberAccounts = new MemberAccounts({ store, reserved: async () => [] })
    const logged: unknown[][] = []
    const s = await setup({ store, memberAccounts, logged, ...(refuse ? { refuse } : {}) })
    const member = (username: string, fields: object, event = 'updated') => memberAccounts.apply(`b2b.member.${event}`, { organizationId: 'A', username, uuid: username, ...fields })
    const call = async (method: 'PUT' | 'DELETE', url: string, payload?: object) => (await s.app.inject({ method, url: `/api/v1/admin/${url}`, headers: s.admin, ...(payload ? { payload } : {}) })).statusCode
    const rings = () => Object.fromEntries((s.handed.at(-1)?.dids ?? []).filter(d => d.target).map(d => [d.first, d.target]))
    return { ...s, logged, member, call, rings }
  }
  const covering = { ...trunk, numbers: [{ first: '+33199000101', last: '+33199000102' }] }

  it('makes the work number of a member ring their extension as soon as it is known, and says it is not free', async () => {
    const { app, admin, handed, member, call, rings } = await withMembers()
    expect(await call('PUT', 'trunks/operator', covering)).toBe(201)
    await member('alice', { workPhone: '+33199000101' })
    await vi.waitFor(() => expect(rings()).toEqual({ '+33199000101': '101' }), 3000)
    expect((await app.inject({ url: '/api/v1/admin/numbers/free', headers: admin })).json()).toEqual({ items: [{ number: '+33199000102', trunkId: 'operator' }], total: 1 })
    expect((await app.inject({ url: '/api/v1/admin/dids', headers: admin })).json()).toEqual({ items: [] })

    // Several members in a row: the provider is handed the set once.
    const before = handed.length
    await Promise.all([member('alice', { workPhone: '' }), member('jean', { workPhone: '+33199000102' })])
    await vi.waitFor(() => expect(rings()).toEqual({ '+33199000102': '102' }), 3000)
    expect(handed.length).toBe(before + 1)
  })

  it("lets the administrator's entry win over the work number of a member, which comes back once it is removed", async () => {
    const { member, call, rings } = await withMembers()
    await member('alice', { workPhone: '+33199000101' })
    expect(await call('PUT', 'trunks/operator', covering)).toBe(201)
    expect(rings()).toEqual({ '+33199000101': '101' })
    expect(await call('PUT', 'dids/desk', { trunkId: 'operator', first: '+33199000101', target: '200' })).toBe(201)
    expect(rings()).toEqual({ '+33199000101': '200' })
    expect(await call('DELETE', 'dids/desk')).toBe(204)
    expect(rings()).toEqual({ '+33199000101': '101' })
  })

  it('takes for a site the number of a range that rings a member by their work number, whoever has its last digits', async () => {
    const { member, call } = await withMembers()
    expect(await call('PUT', 'trunks/operator', trunk)).toBe(201)
    expect(await call('PUT', 'dids/team', { trunkId: 'operator', first: '+33199000150', last: '+33199000159', suffixDigits: 3 })).toBe(201)
    const site = { name: 'Paris', address: '1 rue de Rivoli, 75001 Paris', trunkId: 'operator', number: '+33199000155', members: [] }
    expect(await call('PUT', 'sites/paris', site)).toBe(400)
    await member('alice', { workPhone: '+33199000155' })
    expect(await call('PUT', 'sites/paris', site)).toBe(201)
  })

  it('goes without the work numbers another organisation has, and keeps the trunk and the others', async () => {
    const taken = '+33199000101'
    const { member, call, handed, logged, rings } = await withMembers((_trunks, dids) => {
      const d = dids.find(x => x.first <= taken && taken <= x.last)
      return d && Object.assign(new Error(`${taken}: another organisation has some of these numbers`), { statusCode: 409, code: 'NUMBER_OTHER_TENANT', trunkId: d.trunkId, numbers: [d.first] })
    })
    await member('alice', { workPhone: taken })
    await member('jean', { workPhone: '+33199000102' })
    expect(await call('PUT', 'trunks/operator', covering)).toBe(201)
    expect(rings()).toEqual({ '+33199000102': '102' })
    expect(handed.at(-1)!.trunks.map(t => t.id)).toEqual(['operator'])
    expect(logged.filter(([, , message]) => /work number/.test(String(message)))).toHaveLength(1)
    // The same number entered by an administrator is refused to them.
    expect(await call('PUT', 'dids/desk', { trunkId: 'operator', first: taken, target: '200' })).toBe(409)
  })

  it('logs why a work number rings nobody, once for each change of the reason', async () => {
    const { member, call, logged, handed } = await withMembers()
    const left = () => logged.flatMap(([, fields, message]) => (message === 'work numbers of members left out' ? [fields] : []))
    const [first, second, mobile] = ['+33199000101', '+33199000102', '+33639980001']
    await member('alice', { workPhone: first })
    await member('jean', { workPhone: mobile })
    expect(await call('PUT', 'trunks/operator', covering)).toBe(201)
    expect(left()).toEqual([{ tenantId: 'A', reason: 'no trunk covers it', numbers: [mobile] }])
    expect(await call('PUT', 'dids/desk', { trunkId: 'operator', first, target: '200' })).toBe(201)
    expect(await call('PUT', 'dids/desk', { trunkId: 'operator', first, target: '102' })).toBe(200)
    expect(left().slice(1)).toEqual([{ tenantId: 'A', reason: 'an administrator gave it a target', numbers: [first] }])
    // Given to the member who has it as their work number: it rings them.
    expect(await call('PUT', 'dids/desk', { trunkId: 'operator', first, target: '101' })).toBe(200)
    expect(await call('DELETE', 'dids/desk')).toBe(204)
    expect(left()).toHaveLength(2)
    const before = handed.length
    await Promise.all([member('alice', { workPhone: second }), member('jean', { workPhone: second })])
    await vi.waitFor(() => expect(handed.length).toBeGreaterThan(before), 3000)
    expect(left().slice(2)).toEqual([{ tenantId: 'A', reason: 'several members have it', numbers: [second] }])
  })

  it('logs the work numbers whose trunk is left out', async () => {
    let refusing = false
    const { member, call, logged, handed } = await withMembers(trunks => (refusing && trunks.length ? Object.assign(new Error('refused'), { code: 'TRUNK_INVALID', trunkId: 'operator' }) : undefined))
    expect(await call('PUT', 'trunks/operator', covering)).toBe(201)
    refusing = true
    await member('alice', { workPhone: '+33199000101' })
    await vi.waitFor(() => expect(handed.at(-1)!.trunks).toEqual([]), 3000)
    expect(logged).toContainEqual(['warn', { tenantId: 'A', reason: 'its trunk is left out', numbers: ['+33199000101'] }, 'work numbers of members left out'])
  })

  it('counts the free numbers of the largest blocks without going through them, direct numbers across their ends included', () => {
    const blocks = Array.from({ length: 20 }, (_, i) => ({ first: `+3319${String(i).padStart(2, '0')}00000`, last: `+3319${String(i).padStart(2, '0')}09999` }))
    const { config, password } = parseTrunk({ ...trunk, defaultNumber: '+33190005000', numbers: blocks })
    const record = trunkRecord('A', 'operator', { config, password }, undefined, randomBytes(32))
    const did = (first: string, last: string): DidRange => ({ id: first.slice(1), trunkId: 'operator', first, last, target: '101' })
    const { items, total } = freeNumbers([record], [did('+33190000001', '+33190000010'), did('+33190009990', '+33190010005'), did('+33190005000', '+33190005000')], 3)
    expect(items.map(i => i.number)).toEqual(['+33190000000', '+33190000011', '+33190000012'])
    expect(total).toBe(200_000 - 10 - 10 - 1)
  })

  it('goes on with the other changes of the organisation while the DNS is slow to answer for a trunk', async () => {
    let answer = () => {}
    const slow = new Promise<void>(resolve => (answer = resolve))
    const trunkAddresses = vi.fn((t: { domain: string }) => (t.domain === 'slow.example' ? slow : Promise.resolve()))
    const { app, admin, store } = await setup({ trunkAddresses })
    const put = async (id: string, payload: object) => app.inject({ method: 'PUT', url: `/api/v1/admin/trunks/${id}`, headers: admin, payload })
    const waiting = put('slow', { ...trunk, domain: 'slow.example', defaultNumber: '+33199000200' })
    await vi.waitFor(() => expect(trunkAddresses).toHaveBeenCalled())
    expect((await put('operator', trunk)).statusCode).toBe(201)
    answer()
    expect((await waiting).statusCode).toBe(201)
    expect((await store.listTrunks('A')).map(t => t.id).sort()).toEqual(['operator', 'slow'])
  })

  it('keeps nothing of a trunk whose addresses the platform refuses, and takes any address without that rule', async () => {
    const internal = { ...trunk, domain: '10.0.0.5', proxies: ['10.0.0.5'] }
    const shared = await setup({ trunkAddresses: t => checkPublicAddresses(t, parseNetworks('')) })
    const refused = await shared.app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: shared.admin, payload: internal })
    expect(refused.statusCode).toBe(400)
    expect(refused.json()).toMatchObject({ code: 'TRUNK_ADDRESS' })
    expect(await shared.store.listTrunks('A')).toEqual([])

    const single = await setup()
    expect((await single.app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: single.admin, payload: internal })).statusCode).toBe(201)
  })

  describe('checks the addresses of the saved trunks again', () => {
    const PUBLIC = '9.9.9.9'
    /** Two trunks saved, `main` the default one, each with a direct number and a site; `zone` is what the DNS answers from then on. */
    const twoTrunks = async (recheck = true) => {
      const zone: Record<string, string[]> = { 'main.example': [PUBLIC], 'backup.example': [PUBLIC] }
      const nothing = () => Promise.reject(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }))
      const dns = { resolve4: ((name: string) => (zone[name] ? Promise.resolve(zone[name]) : nothing())) as unknown as TrunkDns['resolve4'], resolveSrv: nothing, resolveNaptr: nothing }
      const checks = vi.fn((t: TrunkAddresses) => checkPublicAddresses(t, parseNetworks(''), dns))
      const logged: unknown[][] = []
      const made = await setup({ logged, ...(recheck ? { trunkAddresses: checks, trunkAddressesMs: 20 } : {}) })
      const put = (url: string, payload: object) => made.app.inject({ method: 'PUT', url: `/api/v1/admin/${url}`, headers: made.admin, payload })
      const trunks = { main: { ...trunk, domain: 'main.example', proxies: [], default: true }, backup: { ...trunk, domain: 'backup.example', proxies: [], defaultNumber: '+33199000200' } }
      for (const [id, body] of Object.entries(trunks)) expect((await put(`trunks/${id}`, body)).statusCode).toBe(201)
      for (const [id, first] of [['main', '+33199000101'], ['backup', '+33199000201']]) {
        expect((await put(`dids/${id}`, { trunkId: id, first, target: '101' })).statusCode).toBe(201)
        expect((await put(`sites/${id}`, { trunkId: id, name: id, number: first, address: '1 rue de la Paix, 75002 Paris', members: id === 'main' ? ['alice'] : [] })).statusCode).toBe(201)
      }
      const last = () => ({ trunks: made.handed.at(-1)!.trunks.map(t => t.id), dids: made.handed.at(-1)!.dids.map(d => d.id).sort(), sites: made.handedSites.at(-1)!.map(s => s.id).sort() })
      const refused = async () => (await made.app.inject({ url: '/api/v1/admin/trunks/status', headers: made.admin })).json().refused
      return { ...made, zone, checks, logged, put, trunks, last, refused }
    }
    const said = (logged: unknown[][]) => logged.filter(([, fields]) => (fields as { trunkId?: string }).trunkId).map(([level, fields]) => [level, (fields as { trunkId: string }).trunkId])
    const soon = { timeout: 4_000 }
    const both = { trunks: ['main', 'backup'], dids: ['backup', 'main'], sites: ['backup', 'main'] }
    const withoutMain = { trunks: ['backup'], dids: ['backup'], sites: ['backup'] }

    // The first trunk handed over is the default one of the SIP server, which its emergency calls take.
    it('leaves out the default trunk once its name turns private, with its numbers, and puts the other one first; then takes it back', async () => {
      const { app, as, zone, logged, put, trunks, last, refused } = await twoTrunks()
      const site = async () => (await app.inject({ url: '/api/v1/me/emergency-site', headers: as('alice') })).json().site
      expect(last()).toEqual(both)
      expect(await site()).toMatchObject({ name: 'main' })
      zone['main.example'] = ['10.0.0.5']
      await vi.waitFor(() => expect(last()).toEqual(withoutMain), soon)
      expect(await site()).toBeUndefined()
      expect(await refused()).toEqual([{ id: 'main', code: 'TRUNK_ADDRESS', message: 'domain: main.example is not a public address, the only ones a trunk may have on this platform' }])

      // A change of the other one goes through, and brings back nothing.
      expect((await put('trunks/backup', { ...trunks.backup, name: 'Renamed' })).statusCode).toBe(200)
      expect(last()).toEqual(withoutMain)
      expect(said(logged)).toEqual([['warn', 'main']])

      zone['main.example'] = [PUBLIC]
      await vi.waitFor(() => expect(last()).toEqual(both), soon)
      expect(await refused()).toBeUndefined()
      expect(said(logged)).toEqual([['warn', 'main'], ['info', 'main']])
      await app.close()
    })

    it('takes back at once a trunk saved with a public address', async () => {
      const { app, zone, put, trunks, last, refused } = await twoTrunks()
      zone['main.example'] = ['10.0.0.5']
      await vi.waitFor(() => expect(last()).toEqual(withoutMain), soon)
      zone['other.example'] = [PUBLIC]
      expect((await put('trunks/main', { ...trunks.main, domain: 'other.example' })).statusCode).toBe(200)
      expect(last()).toEqual(both)
      expect(await refused()).toBeUndefined()
      await app.close()
    })

    it('leaves every trunk in place after one refusal alone, and without that rule', async () => {
      const { app, checks, handed, logged } = await twoTrunks()
      const sets = handed.length
      const before = checks.mock.calls.length
      checks.mockRejectedValueOnce(Object.assign(new Error('domain: main.example is not a public address'), { code: 'TRUNK_ADDRESS' }))
      await vi.waitFor(() => expect(checks.mock.calls.length).toBeGreaterThan(before + 8), soon)
      expect(said(logged)).toEqual([])
      expect(handed).toHaveLength(sets)
      await app.close()

      const single = await twoTrunks(false)
      expect(single.checks).not.toHaveBeenCalled()
      expect(single.last()).toEqual(both)
      await single.app.close()
    })
  })

  it('lets an administrator set a trunk and its direct numbers, hands them whole to the provider, never shows the password', async () => {
    const { app, admin, handed, store, key } = await setup()
    const put = await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: admin, payload: trunk })
    expect(put.statusCode).toBe(201)
    expect(put.json()).toMatchObject({ id: 'operator', domain: 'operator.example', hasPassword: true })
    expect(put.body).not.toContain('not-a-real-one')
    expect(handed.at(-1)!.trunks).toEqual([expect.objectContaining({ id: 'operator', password: 'not-a-real-one' })])
    expect(decrypt((await store.listTrunks('A'))[0]!.passwordEnc!, key!)).toBe('not-a-real-one')
    // Changed without a password: the one kept stays.
    const { password: _password, ...withoutPassword } = trunk
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: admin, payload: { ...withoutPassword, registerExpires: 900 } })).statusCode).toBe(200)
    expect(handed.at(-1)!.trunks[0]).toMatchObject({ registerExpires: 900, password: 'not-a-real-one' })
    // Sent elsewhere without a password: refused, and nothing reaches the provider.
    const before = handed.length
    const elsewhere = await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: admin, payload: { ...withoutPassword, proxies: ['192.0.2.99'] } })
    expect([elsewhere.statusCode, elsewhere.json().code]).toEqual([400, 'TRUNK_INVALID'])
    expect(handed).toHaveLength(before)
    expect((await store.listTrunks('A'))[0]!.config.proxies).toEqual(trunk.proxies)

    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/dids/reception', headers: admin, payload: { trunkId: 'operator', first: '+33199000101', target: '101' } })).statusCode).toBe(201)
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/dids/sales', headers: admin, payload: { trunkId: 'operator', first: '+33199000130', last: '+33199000139', suffixDigits: 3 } })).statusCode).toBe(201)
    const clash = await app.inject({ method: 'PUT', url: '/api/v1/admin/dids/other', headers: admin, payload: { trunkId: 'operator', first: '+33199000135', target: '102' } })
    expect(clash.statusCode).toBe(409)
    expect(clash.json()).toMatchObject({ code: 'DID_OVERLAP' })
    expect(handed.at(-1)!.dids.map(d => d.id)).toEqual(['reception', 'sales'])
    const list = await app.inject({ url: '/api/v1/admin/trunks', headers: admin })
    expect(list.json().items).toEqual([expect.objectContaining({ id: 'operator', hasPassword: true })])
    expect(list.body).not.toContain('not-a-real-one')
    expect(list.body).not.toContain('passwordEnc')
    expect((await app.inject({ url: '/api/v1/admin/dids', headers: admin })).json().items.map((d: DidRange) => d.id)).toEqual(['reception', 'sales'])

    expect((await app.inject({ method: 'DELETE', url: '/api/v1/admin/dids/reception', headers: admin })).statusCode).toBe(204)
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/admin/dids/reception', headers: admin })).statusCode).toBe(404)
    // A trunk goes with its numbers.
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/admin/trunks/operator', headers: admin })).statusCode).toBe(204)
    expect(handed.at(-1)).toEqual({ trunks: [], dids: [] })
    expect(await store.listDids('A')).toEqual([])
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/admin/trunks/operator', headers: admin })).statusCode).toBe(404)
  })

  it('lets an administrator set the sites of the emergency calls, hands them with the trunks to the provider, and tells each person hers (step 6c)', async () => {
    const { app, admin, as, handed, handedSites, store, control } = await setup()
    await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: admin, payload: trunk })
    await app.inject({ method: 'PUT', url: '/api/v1/admin/dids/reception', headers: admin, payload: { trunkId: 'operator', first: '+33199000350', last: '+33199000359', target: '101' } })
    const paris = { name: 'Paris', address: '1 rue de Rivoli, 75001 Paris', trunkId: 'operator', number: '+33199000350', members: ['alice'] }
    const put = (id: string, payload: unknown, headers = admin) => app.inject({ method: 'PUT', url: `/api/v1/admin/sites/${id}`, headers, payload: payload as object })
    expect((await put('paris', paris, as('bob'))).statusCode).toBe(403)
    const created = await put('paris', paris)
    expect(created.statusCode).toBe(201)
    expect(created.json()).toEqual({ id: 'paris', ...paris })
    expect(handedSites.at(-1)).toEqual([{ id: 'paris', ...paris }])
    // A number must be of the trunk (the operator takes no other as the caller) and ring someone: its default number alone rings nobody.
    expect((await put('lyon', { ...paris, name: 'Lyon', number: '+33199000355', members: ['jean', 'nobody'] })).json()).toMatchObject({ code: 'SITE_MEMBER' })
    expect((await put('lyon', { ...paris, name: 'Lyon', number: '+33199000100', members: [] })).json()).toMatchObject({ code: 'SITE_NUMBER_RINGS_NOBODY' })
    expect((await put('lyon', { ...paris, name: 'Lyon', number: '+33199000999', members: [] })).json()).toMatchObject({ code: 'SITE_NUMBER' })
    expect((await put('lyon', { ...paris, name: 'Lyon', trunkId: 'nope', members: [] })).statusCode).toBe(400)
    expect(handedSites.at(-1)).toEqual([{ id: 'paris', ...paris }])
    // One site a person: alice moves to the site that names her, which the provider is handed with the other emptied.
    const lyon = { ...paris, name: 'Lyon', number: '+33199000355', members: ['alice', 'jean'] }
    expect((await put('lyon', lyon)).statusCode).toBe(201)
    expect([...handedSites.at(-1)!].sort((a, b) => a.id.localeCompare(b.id))).toEqual([{ id: 'lyon', ...lyon }, { id: 'paris', ...paris, members: [] }])
    expect((await store.listSites('A')).map(x => `${x.id}:${x.members.join(',')}`)).toEqual(['lyon:alice,jean', 'paris:'])
    expect((await app.inject({ url: '/api/v1/admin/sites', headers: admin })).json().items.map((x: EmergencySite) => x.id)).toEqual(['lyon', 'paris'])
    // What the person is told, in the app.
    expect((await app.inject({ url: '/api/v1/me/emergency-site', headers: as('alice') })).json()).toEqual({ enabled: true, site: { name: 'Lyon', address: paris.address, number: '+33199000355' } })
    expect((await app.inject({ url: '/api/v1/me/emergency-site', headers: as('carol') })).json()).toEqual({ enabled: true })
    // The provider refuses (or fails to reload): the request fails, the store keeps nothing and the provider is handed the set it had.
    const before = structuredClone(handedSites.at(-1)!)
    control.fail = Object.assign(new Error('OpenSIPS did not reload'), { statusCode: 502 })
    expect((await put('rome', { ...paris, name: 'Rome', members: [] })).statusCode).toBe(502)
    expect((await store.listSites('A')).map(x => x.id)).toEqual(['lyon', 'paris'])
    expect([...handedSites.at(-1)!].sort((a, b) => a.id.localeCompare(b.id))).toEqual([...before].sort((a, b) => a.id.localeCompare(b.id)))
    // A site goes alone; its trunk goes only without sites.
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/admin/sites/paris', headers: admin })).statusCode).toBe(204)
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/admin/sites/paris', headers: admin })).statusCode).toBe(404)
    expect(handedSites.at(-1)!.map(x => x.id)).toEqual(['lyon'])
    const kept = await app.inject({ method: 'DELETE', url: '/api/v1/admin/trunks/operator', headers: admin })
    expect(kept.statusCode).toBe(409)
    expect(kept.json()).toMatchObject({ code: 'TRUNK_HAS_SITES' })
    expect((await store.listSites('A')).map(x => x.id)).toEqual(['lyon'])
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/admin/sites/lyon', headers: admin })).statusCode).toBe(204)
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/admin/trunks/operator', headers: admin })).statusCode).toBe(204)
    expect(handed.at(-1)).toEqual({ trunks: [], dids: [] })
    expect(handedSites.at(-1)).toEqual([])
  })

  it('refuses a change of the trunk or of its direct numbers that would leave a site a number its operator would refuse (step 6c, review n°1)', async () => {
    const { app, admin, handedSites, store } = await setup()
    await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: admin, payload: trunk })
    await app.inject({ method: 'PUT', url: '/api/v1/admin/dids/reception', headers: admin, payload: { trunkId: 'operator', first: '+33199000350', last: '+33199000359', target: '101' } })
    await app.inject({ method: 'PUT', url: '/api/v1/admin/dids/second', headers: admin, payload: { trunkId: 'operator', first: '+33199000360', target: '102' } })
    const site = { name: 'Paris', address: '1 rue de Rivoli', trunkId: 'operator', number: '+33199000355', members: ['alice'] }
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/sites/paris', headers: admin, payload: site })).statusCode).toBe(201)
    const refused = (r: { statusCode: number; json(): unknown }) => {
      expect(r.statusCode).toBe(409)
      expect(r.json()).toMatchObject({ code: 'SITE_NUMBER_IN_USE' })
    }
    // The range removed, shortened below the number, or moved; the default number of the trunk changed (the site on it).
    refused(await app.inject({ method: 'DELETE', url: '/api/v1/admin/dids/reception', headers: admin }))
    refused(await app.inject({ method: 'PUT', url: '/api/v1/admin/dids/reception', headers: admin, payload: { trunkId: 'operator', first: '+33199000350', last: '+33199000354', target: '101' } }))
    // Nothing was written: the store and the provider hold what they held.
    expect((await store.listDids('A')).map(d => d.last).sort()).toEqual(['+33199000359', '+33199000360'])
    expect(handedSites.at(-1)!.map(x => x.number)).toEqual(['+33199000355'])
    // The site says another number first: then the range goes.
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/sites/paris', headers: admin, payload: { ...site, number: '+33199000360' } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/admin/dids/reception', headers: admin })).statusCode).toBe(204)
    refused(await app.inject({ method: 'DELETE', url: '/api/v1/admin/dids/second', headers: admin }))
  })

  it('lets a site be saved again once someone of it left the directory, and tells only the site that OpenSIPS will apply (step 6c, review n°4, n°5)', async () => {
    let holds = true
    const { app, admin, as, store } = await setup({ holds: () => holds })
    await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: admin, payload: trunk })
    await app.inject({ method: 'PUT', url: '/api/v1/admin/dids/reception', headers: admin, payload: { trunkId: 'operator', first: '+33199000350', target: '101' } })
    const site = { name: 'Paris', address: '1 rue de Rivoli', trunkId: 'operator', number: '+33199000350', members: ['alice', 'jean'] }
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/sites/paris', headers: admin, payload: site })).statusCode).toBe(201)
    // The account of alice has no holder (written before): the app does not say the site, OpenSIPS would not apply it.
    holds = false
    expect((await app.inject({ url: '/api/v1/me/emergency-site', headers: as('alice') })).json()).toEqual({ enabled: true })
    holds = true
    expect((await app.inject({ url: '/api/v1/me/emergency-site', headers: as('alice') })).json().site).toMatchObject({ name: 'Paris' })
    // jean left the directory: the site is saved again, without him; a stranger who was not in it is still refused.
    await store.deleteMapping('A', 'jean')
    const saved = await app.inject({ method: 'PUT', url: '/api/v1/admin/sites/paris', headers: admin, payload: site })
    expect(saved.statusCode).toBe(200)
    expect(saved.json().members).toEqual(['alice'])
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/sites/paris', headers: admin, payload: { ...site, members: ['alice', 'nobody'] } })).json()).toMatchObject({ code: 'SITE_MEMBER' })
  })

  it('says nothing of sites without trunks', async () => {
    const { app, as, admin } = await setup({ withTrunks: false })
    expect((await app.inject({ url: '/api/v1/me/emergency-site', headers: as('alice') })).json()).toEqual({ enabled: false })
    expect((await app.inject({ url: '/api/v1/admin/sites', headers: admin })).statusCode).toBe(501)
  })

  it('says how the trunks are doing as the provider tells it, and that it does not know when it cannot tell (step 7)', async () => {
    const said = [{ id: 'operator', registration: { state: 'registered' }, servers: [{ address: '192.0.2.20', state: 'up' }] }]
    let answer: () => Promise<unknown> = async () => said
    const { app, admin, as } = await setup({ status: () => answer(), statusCacheMs: 0 })
    expect((await app.inject({ url: '/api/v1/admin/trunks/status', headers: as('bob') })).statusCode).toBe(403)
    expect((await app.inject({ url: '/api/v1/admin/trunks/status', headers: admin })).json()).toEqual({ available: true, active: true, items: said })
    // No control channel: unknown; no answer: unknown too, never an error page for a status.
    answer = async () => undefined
    expect((await app.inject({ url: '/api/v1/admin/trunks/status', headers: admin })).json()).toEqual({ available: false, active: true, items: [] })
    answer = async () => {
      throw new Error('MI timeout')
    }
    const failed = await app.inject({ url: '/api/v1/admin/trunks/status', headers: admin })
    expect(failed.statusCode).toBe(200)
    expect(failed.json()).toEqual({ available: false, active: true, items: [] })
    // A provider that cannot say at all, and one without trunks.
    expect((await (await setup()).app.inject({ url: '/api/v1/admin/trunks/status', headers: admin })).json()).toEqual({ available: false, active: true, items: [] })
    expect((await (await setup({ withTrunks: false })).app.inject({ url: '/api/v1/admin/trunks/status', headers: admin })).statusCode).toBe(501)
  })

  it('reads the state once for every screen open within a few seconds, and logs a failure when it starts and ends (review 7 n°5)', async () => {
    let reads = 0
    let fail = false
    const logged: unknown[][] = []
    const { app, admin, as } = await setup({
      logged,
      status: async () => {
        reads++
        if (fail) throw new Error('MI timeout')
        return [{ id: 'operator', registration: { state: 'registered' }, servers: [] }]
      }
    })
    // Three screens at once, then one more within the window: one read of the SIP server.
    const answers = await Promise.all([admin, admin, as('carol', 'twakephone-admin')].map(headers => app.inject({ url: '/api/v1/admin/trunks/status', headers })))
    expect(answers.map(a => a.json().available)).toEqual([true, true, true])
    expect((await app.inject({ url: '/api/v1/admin/trunks/status', headers: admin })).json().available).toBe(true)
    expect(reads).toBe(1)
    // Another tenant has its own state.
    expect((await app.inject({ url: '/api/v1/admin/trunks/status', headers: as('root', 'twakephone-admin', 'B') })).statusCode).toBe(200)
    expect(reads).toBe(2)
    // A trunk saved, or removed, within the window: the next screen reads the state again (review 7 bis, n°7).
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: admin, payload: trunk })).statusCode).toBe(201)
    await app.inject({ url: '/api/v1/admin/trunks/status', headers: admin })
    expect(reads).toBe(3)
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/admin/trunks/operator', headers: admin })).statusCode).toBe(204)
    await app.inject({ url: '/api/v1/admin/trunks/status', headers: admin })
    expect(reads).toBe(4)
    // Saving one, refused: nothing changed, the state read stays.
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: admin, payload: { ...trunk, domain: '' } })).statusCode).toBe(400)
    await app.inject({ url: '/api/v1/admin/trunks/status', headers: admin })
    expect(reads).toBe(4)

    const { app: failing, admin: root } = await setup({ logged, statusCacheMs: 0, status: async () => (fail ? Promise.reject(new Error('MI timeout')) : []) })
    fail = true
    for (let i = 0; i < 4; i++) expect((await failing.inject({ url: '/api/v1/admin/trunks/status', headers: root })).json()).toEqual({ available: false, active: true, items: [] })
    const about = () => logged.filter(l => typeof l[2] === 'string' && l[2].startsWith('trunks: the SIP server')).map(l => l[0])
    expect(about()).toEqual(['warn'])
    fail = false
    for (let i = 0; i < 3; i++) await failing.inject({ url: '/api/v1/admin/trunks/status', headers: root })
    expect(about()).toEqual(['warn', 'info'])
    fail = true
    await failing.inject({ url: '/api/v1/admin/trunks/status', headers: root })
    expect(about()).toEqual(['warn', 'info', 'warn'])
  })

  it('says why it refuses one trunk or one range too many, with a code the app puts into words (step 7)', async () => {
    const { app, admin } = await setup()
    const { password: _password, ...ip } = { ...trunk, auth: 'ip' }
    for (let i = 0; i < 8; i++) expect((await app.inject({ method: 'PUT', url: `/api/v1/admin/trunks/t${i}`, headers: admin, payload: ip })).statusCode).toBe(201)
    const more = await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/t8', headers: admin, payload: ip })
    expect(more.statusCode).toBe(409)
    expect(more.json()).toMatchObject({ code: 'TRUNK_LIMIT' })
  })

  it('with If-None-Match: *, creates a trunk and never replaces one, two saves at the same moment included', async () => {
    const { app, admin, as, store, handed } = await setup()
    const save = (name: string, headers: Record<string, string>, username = trunk.username) => app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers, payload: { ...trunk, name, username } })
    const onlyNew = { ...admin, 'if-none-match': '*' }
    const answers = await Promise.all([save('First', onlyNew), save('Second', onlyNew)])
    expect(answers.map(a => a.statusCode)).toEqual([201, 412])
    expect(answers[1].json()).toMatchObject({ code: 'TRUNK_EXISTS' })
    expect((await store.listTrunks('A')).map(t => t.config.name)).toEqual(['First'])
    expect(handed.flatMap(h => h.trunks.map(t => t.name))).toEqual(['First'])
    // The trunk of another organisation is not in the way, and a save without the header still replaces.
    expect((await save('Theirs', { ...as('root', 'twakephone-admin', 'B'), 'if-none-match': '*' }, '0033199000200')).statusCode).toBe(201)
    expect((await save('Third', admin)).statusCode).toBe(200)
  })

  it('keeps out whoever is not an administrator, and each tenant to its own trunks', async () => {
    const { app, as, admin, store } = await setup()
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: as('bob'), payload: trunk })).statusCode).toBe(403)
    expect((await app.inject({ url: '/api/v1/admin/trunks', headers: as('bob') })).statusCode).toBe(403)
    expect((await app.inject({ url: '/api/v1/admin/dids' })).statusCode).toBe(401)
    await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: admin, payload: trunk })
    const otherAdmin = as('root', 'twakephone-admin', 'B')
    expect((await app.inject({ url: '/api/v1/admin/trunks', headers: otherAdmin })).json().items).toEqual([])
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/dids/x', headers: otherAdmin, payload: { trunkId: 'operator', first: '+33199000101', target: '101' } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/admin/trunks/operator', headers: otherAdmin })).statusCode).toBe(404)
    expect(await store.listTrunks('A')).toHaveLength(1)
  })

  it('keeps nothing the provider refused, nor an invalid trunk, and says 501 where trunks are not available', async () => {
    const refused = await setup({ refuse: () => Object.assign(new Error('refused by the SIP server'), { statusCode: 400 }) })
    expect((await refused.app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: refused.admin, payload: trunk })).statusCode).toBe(400)
    expect(await refused.store.listTrunks('A')).toEqual([])
    const { app, admin, store } = await setup()
    const res = await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: admin, payload: { ...trunk, codecs: ['GSM'] } })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ code: 'TRUNK_INVALID' })
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/Bad_Id', headers: admin, payload: trunk })).statusCode).toBe(400)
    expect(await store.listTrunks('A')).toEqual([])
    const none = await setup({ withTrunks: false })
    expect((await none.app.inject({ url: '/api/v1/admin/trunks', headers: none.admin })).statusCode).toBe(501)
    expect((await none.app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: none.admin, payload: trunk })).statusCode).toBe(501)
    // No SECRETS_KEY: no password to keep.
    const keyless = await setup({ key: null })
    expect((await keyless.app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: keyless.admin, payload: trunk })).statusCode).toBe(501)
    const { password: _password, ...withoutPassword } = trunk
    expect((await keyless.app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: keyless.admin, payload: { ...withoutPassword, auth: 'ip' } })).statusCode).toBe(201)
  })

  it('rings only an extension someone holds or a ring group of the tenant', async () => {
    const { app, admin, store } = await setup()
    await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: admin, payload: trunk })
    const nobody = await app.inject({ method: 'PUT', url: '/api/v1/admin/dids/x', headers: admin, payload: { trunkId: 'operator', first: '+33199000150', target: '150' } })
    expect(nobody.statusCode).toBe(400)
    expect(nobody.json()).toMatchObject({ code: 'DID_TARGET' })
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/dids/group', headers: admin, payload: { trunkId: 'operator', first: '+33199000120', target: '200' } })).statusCode).toBe(201)
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/dids/jean', headers: admin, payload: { trunkId: 'operator', first: '+33199000102', target: '102' } })).statusCode).toBe(201)
    expect((await store.listDids('A')).map(d => d.id).sort()).toEqual(['group', 'jean'])
  })

  it('lets an administrator choose the default trunk, and never removes it while another trunk is left', async () => {
    const { app, admin, handed, store } = await setup()
    const ip = { auth: 'ip', domain: 'operator.example', codecs: ['PCMA'], defaultNumber: '+33199000100' }
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/main', headers: admin, payload: ip })).statusCode).toBe(201)
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/backup', headers: admin, payload: { ...ip, defaultNumber: '+33199000200' } })).statusCode).toBe(201)
    expect(handed.at(-1)!.trunks.map(t => t.id)).toEqual(['main', 'backup'])
    // The first one is the default: removing it would change the number everyone presents.
    const refused = await app.inject({ method: 'DELETE', url: '/api/v1/admin/trunks/main', headers: admin })
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({ code: 'TRUNK_DEFAULT' })
    // Another one made the default: handed first, the mark taken from the one that had it.
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/backup', headers: admin, payload: { ...ip, defaultNumber: '+33199000200', default: true } })).statusCode).toBe(200)
    expect(handed.at(-1)!.trunks.map(t => t.id)).toEqual(['backup', 'main'])
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/main', headers: admin, payload: { ...ip, default: true } })).statusCode).toBe(200)
    expect(handed.at(-1)!.trunks.map(t => t.id)).toEqual(['main', 'backup'])
    expect((await store.listTrunks('A')).map(t => `${t.id}:${t.config.default ?? false}`)).toEqual(['main:true', 'backup:false'])
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/admin/trunks/main', headers: admin })).statusCode).toBe(409)
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/admin/trunks/backup', headers: admin })).statusCode).toBe(204)
    // The last one goes.
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/admin/trunks/main', headers: admin })).statusCode).toBe(204)
  })

  it('keeps the default trunk marked when a change does not say, and never unmarks it without another one marked', async () => {
    const { app, admin, handed, store } = await setup()
    const ip = { auth: 'ip', domain: 'operator.example', codecs: ['PCMA'], defaultNumber: '+33199000100' }
    await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/main', headers: admin, payload: ip })
    await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/backup', headers: admin, payload: { ...ip, defaultNumber: '+33199000200', default: true } })
    expect(handed.at(-1)!.trunks.map(t => t.id)).toEqual(['backup', 'main'])
    // Another field of the default trunk changed, `default` not given: still the default.
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/backup', headers: admin, payload: { ...ip, defaultNumber: '+33199000201' } })).statusCode).toBe(200)
    expect(handed.at(-1)!.trunks.map(t => t.id)).toEqual(['backup', 'main'])
    expect((await store.listTrunks('A')).find(t => t.id === 'backup')?.config.default).toBe(true)
    // `default: false` on the default trunk: which one would be? Another one is marked instead.
    const unmark = await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/backup', headers: admin, payload: { ...ip, defaultNumber: '+33199000201', default: false } })
    expect(unmark.statusCode).toBe(409)
    expect(unmark.json()).toMatchObject({ code: 'TRUNK_DEFAULT' })
    expect(handed.at(-1)!.trunks.map(t => t.id)).toEqual(['backup', 'main'])
    // On another trunk, `default: false` changes nothing.
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/main', headers: admin, payload: { ...ip, default: false } })).statusCode).toBe(200)
    expect(handed.at(-1)!.trunks.map(t => t.id)).toEqual(['backup', 'main'])
  })

  it('moves the default mark in one write: a store that fails keeps the mark where it was', async () => {
    const { app, admin, handed, store } = await setup()
    const ip = { auth: 'ip', domain: 'operator.example', codecs: ['PCMA'], defaultNumber: '+33199000100' }
    await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/main', headers: admin, payload: { ...ip, default: true } })
    await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/backup', headers: admin, payload: { ...ip, defaultNumber: '+33199000200' } })
    // The store writes several trunks at once, all or none (PostgreSQL: one transaction).
    const upsertTrunks = store.upsertTrunks.bind(store)
    let writes = 0
    store.upsertTrunks = async records => {
      writes++
      expect(records.map(r => `${r.id}:${r.config.default ?? false}`).sort()).toEqual(['backup:true', 'main:false'])
      throw new Error('database down')
    }
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/backup', headers: admin, payload: { ...ip, defaultNumber: '+33199000200', default: true } })).statusCode).toBe(500)
    expect(writes).toBe(1)
    store.upsertTrunks = upsertTrunks
    expect((await store.listTrunks('A')).map(t => `${t.id}:${t.config.default ?? false}`)).toEqual(['main:true', 'backup:false'])
    expect(handed.at(-1)!.trunks.map(t => t.id)).toEqual(['main', 'backup'])
  })

  it('fails a change OpenSIPS did not apply (502), keeps the store and the provider on the previous set, the same when the store fails', async () => {
    const { app, admin, handed, store, control } = await setup()
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: admin, payload: trunk })).statusCode).toBe(201)
    control.fail = Object.assign(new Error('OpenSIPS did not reload the trunks'), { statusCode: 502, code: 'TRUNK_RELOAD_FAILED' })
    const res = await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: admin, payload: { ...trunk, registerExpires: 900 } })
    expect(res.statusCode).toBe(502)
    expect(res.json()).toMatchObject({ code: 'TRUNK_RELOAD_FAILED' })
    expect((await store.listTrunks('A'))[0]!.config.registerExpires).toBeUndefined()
    // Handed the new set, then the previous one again.
    expect(handed.slice(-2).map(h => h.trunks[0]!.registerExpires)).toEqual([900, undefined])
    // The store fails after the provider took the set: the provider is handed the previous one.
    const upsertDid = store.upsertDid.bind(store)
    store.upsertDid = async () => {
      throw new Error('database down')
    }
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/dids/reception', headers: admin, payload: { trunkId: 'operator', first: '+33199000101', target: '101' } })).statusCode).toBe(500)
    expect(handed.slice(-2).map(h => h.dids.length)).toEqual([1, 0])
    store.upsertDid = upsertDid
    expect(await store.listDids('A')).toEqual([])
  })

  it('takes as a fallback an extension someone holds or a ring group, on the trunk or a range, never one that does not exist nor the number\'s own target (review 6b, n°1)', async () => {
    const { app, admin, handed } = await setup()
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: admin, payload: { ...trunk, fallbackTarget: '200' } })).statusCode).toBe(201)
    expect(handed.at(-1)!.trunks[0]).toMatchObject({ fallbackTarget: '200' })
    const nobody = await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: admin, payload: { ...trunk, fallbackTarget: '199' } })
    expect(nobody.statusCode).toBe(400)
    expect(nobody.json()).toMatchObject({ code: 'FALLBACK_TARGET' })
    const outside = await app.inject({ method: 'PUT', url: '/api/v1/admin/trunks/operator', headers: admin, payload: { ...trunk, fallbackTarget: '+33199000199' } })
    expect(outside.statusCode).toBe(400)
    expect(outside.json()).toMatchObject({ code: 'TRUNK_INVALID' })
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/dids/desk', headers: admin, payload: { trunkId: 'operator', first: '+33199000101', target: '101', fallbackTarget: '102' } })).statusCode).toBe(201)
    expect(handed.at(-1)!.dids).toEqual([{ id: 'desk', trunkId: 'operator', first: '+33199000101', last: '+33199000101', target: '101', fallbackTarget: '102' }])
    const loop = await app.inject({ method: 'PUT', url: '/api/v1/admin/dids/desk', headers: admin, payload: { trunkId: 'operator', first: '+33199000101', target: '101', fallbackTarget: '101' } })
    expect(loop.statusCode).toBe(409)
    expect(loop.json()).toMatchObject({ code: 'FALLBACK_LOOP' })
    const missing = await app.inject({ method: 'PUT', url: '/api/v1/admin/dids/desk', headers: admin, payload: { trunkId: 'operator', first: '+33199000101', target: '101', fallbackTarget: '198' } })
    expect(missing.statusCode).toBe(400)
    expect(missing.json()).toMatchObject({ code: 'FALLBACK_TARGET' })
    expect(handed.at(-1)!.dids[0]).toMatchObject({ fallbackTarget: '102' })
  })

  it('hands the provider the trunks the store kept as soon as it starts', async () => {
    const key = randomBytes(32)
    const store = new MemoryStore()
    await store.upsertTrunk(trunkRecord('A', 'operator', parseTrunk(trunk), undefined, key))
    await store.upsertDid({ tenantId: 'A', id: 'reception', trunkId: 'operator', first: '+33199000101', last: '+33199000101', target: '101' })
    const { handed } = await setup({ store, key })
    const until = Date.now() + 2000
    while (handed.length < 2 && Date.now() < until) await new Promise(r => setTimeout(r, 10))
    // Tenant A's, and B's (none).
    expect(handed).toContainEqual({ trunks: [expect.objectContaining({ id: 'operator', password: 'not-a-real-one' })], dids: [{ id: 'reception', trunkId: 'operator', first: '+33199000101', last: '+33199000101', target: '101' }] })
    expect(handed).toContainEqual({ trunks: [], dids: [] })
  })
})
