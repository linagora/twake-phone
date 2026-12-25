import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import pg from 'pg'
import type { DidRange, Trunk } from '@twake/telephony-types'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { SUBSCRIBER_SCHEMA, SUBSCRIBER_SQL, type Queryable } from './subscriber.js'
import { DEFAULT_TRUNK_SOCKET, SOURCES_SET, TRUNK_SCHEMA, TRUNK_SQL, TrunkTables, codecFlags, projectSites, projectTrunks, trunkSecret, trunkStatusFrom } from './trunks.js'

// Fictional numbers only (ARCEP's ranges for fiction); the operator's names are reserved for documentation (RFC 2606).
const OPERATOR: Trunk & { password: string } = {
  id: 'operator',
  auth: 'register',
  domain: 'sip.operator.example',
  proxies: ['sbc1.operator.example:5060', 'sbc2.operator.example'],
  sources: ['192.0.2.10'],
  username: '0033199000100',
  password: 'not-a-real-password',
  realm: 'operator.example',
  codecs: ['PCMA', 'PCMU'],
  numberFormat: 'international-00',
  defaultNumber: '+33199000100'
}
const DIDS: DidRange[] = [
  { id: 'd2', trunkId: 'operator', first: '+33199000110', last: '+33199000119', suffixDigits: 3 },
  { id: 'd1', trunkId: 'operator', first: '+33199000101', last: '+33199000101', target: '101' }
]
/** Another organisation's trunk, at the same operator and with the same name. */
const OPERATOR_B = { ...OPERATOR, username: '0033199000900', defaultNumber: '+33199000900' }
const DIDS_B: DidRange[] = [{ id: 'd1', trunkId: 'operator', first: '+33199000901', last: '+33199000909', target: '101' }]

describe('TRUNK_SQL', () => {
  it('is what entrypoint.sh runs before OpenSIPS starts (docker/opensips/trunk.sql), and part of the schema of the Gateway', () => {
    expect(readFileSync(new URL('../../../docker/opensips/trunk.sql', import.meta.url), 'utf8')).toBe(TRUNK_SQL)
    expect(SUBSCRIBER_SCHEMA).toContain(TRUNK_SCHEMA.trim())
    expect(SUBSCRIBER_SQL).toContain('CREATE TABLE IF NOT EXISTS dids')
    expect(TRUNK_SQL).toContain("('dispatcher', 9), ('dialplan', 5), ('registrant', 3)")
  })
})

describe('projectSites', () => {
  const site = { id: 'paris', name: 'Paris', address: '1 rue de Rivoli', trunkId: 'operator', number: '+33199000101', members: ['u2', 'u1'] }
  it('writes each site on a trunk that exists, its people by code-unit order, one site each (step 6c)', () => {
    expect(projectSites([site, { ...site, id: 'lyon', number: '+33199000350', members: ['u3'] }], [OPERATOR])).toEqual({
      sites: [['lyon', 'operator', '+33199000350'], ['paris', 'operator', '+33199000101']],
      users: [['u1', 'paris'], ['u2', 'paris'], ['u3', 'lyon']]
    })
    expect(() => projectSites([{ ...site, trunkId: 'nope' }], [OPERATOR])).toThrow(/no trunk nope/)
    expect(() => projectSites([{ ...site, number: '0199000101' }], [OPERATOR])).toThrow(/not E.164/)
    expect(() => projectSites([{ ...site, id: 'Paris!' }], [OPERATOR])).toThrow(/not valid/)
    expect(() => projectSites([site, { ...site, id: 'lyon' }], [OPERATOR])).toThrow(/in two sites/)
    expect(() => projectSites([{ ...site, members: [''] }], [OPERATOR])).toThrow(/empty user/)
  })
})

describe('projectTrunks', () => {
  it("writes the operator's servers in order, probed, its other addresses only recognised, and the registration", () => {
    const p = projectTrunks([OPERATOR], DIDS, 'udp:192.0.2.1:5070')
    const ha1 = `0x${createHash('md5').update('0033199000100:operator.example:not-a-real-password').digest('hex')}`
    expect(p.trunks).toEqual([['operator', 1, 0, 'sip.operator.example', 'international-00', 0, '0033199000100', ha1, 'operator.example', 'codec-strip-all codec-except-PCMA codec-except-PCMU codec-except-telephone-event', '+33199000100', 'sip:0033199000100@sip.operator.example', ',fixed,mobile,freephone,standard-rate,', '', '']])
    // The dispatcher tries the highest priority first (algorithm 8): the first server gets the calls, the second one
    // takes over. The other addresses: in a set of their own that no call is sent to (ds_select_dst is only ever given
    // a trunk's own set), never probed: with every server down, a call fails at once rather than going to one of them.
    expect(p.dispatcher).toEqual([
      [1, 'sip:sbc1.operator.example:5060', 'udp:192.0.2.1:5070', 0, 1, '1', 2, '', 'operator'],
      [1, 'sip:sbc2.operator.example', 'udp:192.0.2.1:5070', 0, 1, '1', 1, '', 'operator'],
      [1 + SOURCES_SET, 'sip:192.0.2.10', 'udp:192.0.2.1:5070', 0, 0, '1', 0, '', 'operator']
    ])
    const sets = (trunks: Trunk[]) => projectTrunks(trunks, [], DEFAULT_TRUNK_SOCKET).dispatcher.map(r => [r[0], r[1]])
    expect(sets([OPERATOR, { ...OPERATOR, id: 'backup', proxies: ['192.0.2.20'], sources: ['192.0.2.21', '192.0.2.22'] }])).toEqual([
      [1, 'sip:sbc1.operator.example:5060'],
      [1, 'sip:sbc2.operator.example'],
      [1 + SOURCES_SET, 'sip:192.0.2.10'],
      [2, 'sip:192.0.2.20'],
      [2 + SOURCES_SET, 'sip:192.0.2.21'],
      [2 + SOURCES_SET, 'sip:192.0.2.22']
    ])
    // Registered from the trunk socket, with no other address declared (ARCHITECTURE §13), through the first server.
    expect(p.registrant).toEqual([['sip:sip.operator.example', 'sip:sbc1.operator.example:5060', 'sip:0033199000100@sip.operator.example', '0033199000100', ha1, 'sip:0033199000100@192.0.2.1:5070', 600, 'udp:192.0.2.1:5070']])
    expect(p.dids).toEqual([
      ['d2', 'operator', '+33199000110', '+33199000119', '', 3, ''],
      ['d1', 'operator', '+33199000101', '+33199000101', '101', 0, '']
    ])
  })

  it('keeps the password itself when the realm is unknown, and registers nothing for a trunk that trusts addresses', () => {
    const p = projectTrunks([{ ...OPERATOR, auth: 'ip', realm: undefined, proxies: undefined, sources: undefined }], [], DEFAULT_TRUNK_SOCKET)
    expect(p.trunks[0]![7]).toBe('not-a-real-password')
    expect(p.registrant).toEqual([])
    expect(p.dispatcher).toEqual([[1, 'sip:sip.operator.example', DEFAULT_TRUNK_SOCKET, 0, 1, '1', 1, '', 'operator']])
    expect(trunkSecret('u', 'r', 'p')).toMatch(/^0x[0-9a-f]{32}$/)
  })

  it('lets a trunk call what its administrator allows of the classes a trunk may call, the default ones otherwise', () => {
    const row = (t: Partial<Trunk>) => projectTrunks([{ ...OPERATOR, ...t }], [], DEFAULT_TRUNK_SOCKET).trunks[0]![12]
    expect(row({})).toBe(',fixed,mobile,freephone,standard-rate,')
    expect(row({ allowed: ['fixed', 'mobile', 'overseas'] })).toBe(',fixed,mobile,overseas,')
    expect(row({ allowed: ['international'], countries: ['44'] })).toBe(',international,')
    for (const allowed of [['premium'], ['emergency'], ['fixed', 'Mobile']]) expect(() => row({ allowed: allowed as Trunk['allowed'] }), allowed.join()).toThrow(/allowed/)
  })

  it('calls abroad only the countries a trunk lists, never a whole world, France, its overseas or a code of no country', () => {
    const row = (t: Partial<Trunk>) => projectTrunks([{ ...OPERATOR, ...t }], [], DEFAULT_TRUNK_SOCKET).trunks[0]![13]
    expect(row({})).toBe('')
    expect(row({ allowed: ['fixed', 'international'], countries: ['44', '32', '1'] })).toBe(',44,32,1,')
    // The North American plan per area: `1` for the United States and Canada, Jamaica by its own (1876).
    expect(row({ allowed: ['international'], countries: ['1', '1876'] })).toBe(',1,1876,')
    // `international` without countries would be every country: refused, as countries without it.
    expect(() => row({ allowed: ['international'] })).toThrow(/countries/)
    expect(() => row({ allowed: ['international'], countries: [] })).toThrow(/countries/)
    expect(() => row({ countries: ['44'] })).toThrow(/countries/)
    for (const c of ['33', '262', '590', '689', '870', '881', '882', '883', '979', '800', '808', '991', '0', '044', '+44', '1034', '12345', '18', '', '4 4', "4'"])
      expect(() => row({ allowed: ['international'], countries: [c] }), c).toThrow(/countries/)
  })

  it('binds the registration to the address OpenSIPS announces on the trunk socket, when it announces one', () => {
    const binding = (advertise?: string) => projectTrunks([OPERATOR], [], 'udp:192.0.2.1:5070', advertise).registrant[0]![5]
    expect(binding()).toBe('sip:0033199000100@192.0.2.1:5070')
    expect(binding('203.0.113.7')).toBe('sip:0033199000100@203.0.113.7:5070')
    expect(binding('203.0.113.7:5080')).toBe('sip:0033199000100@203.0.113.7:5080')
    expect(binding('pbx.example.test')).toBe('sip:0033199000100@pbx.example.test:5070')
    for (const bad of ['[2001:db8::1]:5070', 'a b', '203.0.113.7:x']) expect(() => binding(bad), bad).toThrow(/advertised/)
    expect(() => new TrunkTables({ pool: { query: async () => ({}) }, advertise: '2001:db8::1' })).toThrow(/advertised/)
  })

  it('takes IPv4 only, as the trunk socket of entrypoint.sh: an operator could not reach an IPv6 address there', () => {
    expect(() => projectTrunks([OPERATOR], [], 'udp:[2001:db8::1]:5070')).toThrow(/udp:IPv4:PORT/)
    expect(() => projectTrunks([{ ...OPERATOR, sources: ['2001:db8::10'] }], [], DEFAULT_TRUNK_SOCKET)).toThrow(/source/)
    expect(() => projectTrunks([{ ...OPERATOR, proxies: ['[2001:db8::20]:5060'] }], [], DEFAULT_TRUNK_SOCKET)).toThrow(/server/)
  })

  it('refuses what could not go into the tables, or into a query of the script', () => {
    const bad: [Partial<Trunk & { password?: string }>, RegExp][] = [
      [{ id: 'Operator' }, /id/],
      [{ domain: "x' OR '1" }, /domain/],
      [{ domain: 'sip.example:5060' }, /domain/],
      [{ defaultNumber: '0199000100' }, /default number/],
      [{ username: 'a b' }, /user name/],
      [{ proxies: ['sip:x'] }, /server/],
      [{ sources: ['operator.example'] }, /source/],
      [{ password: undefined }, /registering/],
      [{ realm: undefined, password: 'x'.repeat(65) }, /64/]
    ]
    for (const [change, message] of bad) expect(() => projectTrunks([{ ...OPERATOR, ...change }], [], DEFAULT_TRUNK_SOCKET), JSON.stringify(change)).toThrow(message)
    const did = (d: Partial<DidRange>) => () => projectTrunks([OPERATOR], [{ ...DIDS[1]!, ...d }], DEFAULT_TRUNK_SOCKET)
    expect(did({ trunkId: 'other' })).toThrow(/no trunk/)
    expect(did({ first: '0199000101' })).toThrow(/E.164/)
    expect(did({ last: '+3319900010' })).toThrow(/E.164/)
    expect(did({ last: '+33199000100' })).toThrow(/E.164/)
    expect(did({ target: "1' --" })).toThrow(/target/)
    expect(did({ target: '101', suffixDigits: 3 })).toThrow(/target/)
    expect(did({ target: undefined, suffixDigits: 7 })).toThrow(/target/)
    expect(() => new TrunkTables({ pool: { query: async () => ({}) }, socket: 'udp:0.0.0.0' })).toThrow(/udp:IPv4:PORT/)
  })

  it('names the trunk at fault in its refusals, for the Gateway to hand the others over without it', () => {
    const backup = { ...OPERATOR, id: 'backup' }
    const site = { id: 'paris', name: 'Paris', address: '1 rue de Rivoli', trunkId: 'backup', number: '0199000101', members: [] }
    const refusals: [string, () => unknown][] = [
      ['a trunk', () => projectTrunks([OPERATOR, { ...backup, domain: 'a b' }], [], DEFAULT_TRUNK_SOCKET)],
      ['its fallback', () => projectTrunks([OPERATOR, { ...backup, fallbackTarget: '112' }], [], DEFAULT_TRUNK_SOCKET)],
      ['a direct number', () => projectTrunks([OPERATOR, backup], [{ ...DIDS[1]!, trunkId: 'backup', target: 'a b' }], DEFAULT_TRUNK_SOCKET)],
      ['a site', () => projectSites([site], [OPERATOR, backup])]
    ]
    for (const [what, refused] of refusals) expect(refused, what).toThrow(expect.objectContaining({ statusCode: 400, trunkId: 'backup' }))
  })

  it('keeps the trunk side of rtpengine to the codecs chosen and DTMF events', () => {
    expect(codecFlags(['G722'])).toBe('codec-strip-all codec-except-G722 codec-except-telephone-event')
  })
})

const SCRIPT = readFileSync(new URL('../../../docker/opensips/opensips.cfg.tpl', import.meta.url), 'utf8')
/**
 * A query of opensips.cfg.tpl (`$var(name) = "..." + $var(x) + "...";`) with the script's variables given; `$avp(tenant)`
 * and `$avp(domain)` (the request's organisation, ADR 0036) are given the same way.
 */
const scriptQuery = (name: string, vars: Record<string, string>, nth = 0) => {
  const line = [...SCRIPT.matchAll(new RegExp(`\\$var\\(${name}\\) = (".*");$`, 'gm'))][nth]?.[1]
  if (!line) throw new Error(`no $var(${name}) in opensips.cfg.tpl`)
  return line.slice(1, -1).replace(/" \+ \$(?:var|avp)\((\w+)\) \+ "/g, (_, v: string) => {
    if (!(v in vars)) throw new Error(`$var(${v}) or $avp(${v}) not given`)
    return vars[v]!
  })
}

describe('trunkStatusFrom', () => {
  const sets = [{ id: 'operator', setid: 1 }]
  const ds = (state: string) => ({ PARTITIONS: [{ name: 'default', SETS: [{ id: 1, Destinations: [{ URI: 'sip:sbc1.operator.example:5060', state }] }] }] })
  const reg = (state: string, enabled = 'yes') => new Map([['operator', { state, enabled }]])
  const none = new Map<string, undefined>()

  it("says each of uac_registrant's states in the words of the contract", () => {
    const states: [string, string][] = [
      ['REGISTERED_STATE', 'registered'],
      ['REGISTERING_STATE', 'registering'],
      ['AUTHENTICATING_STATE', 'registering'],
      ['NOT_REGISTERED_STATE', 'unregistered'],
      ['UNREGISTERING_STATE', 'unregistered'],
      ['AUTHENTICATING_UNREGISTER_STATE', 'unregistered'],
      ['WRONG_CREDENTIALS_STATE', 'refused'],
      ['REGISTER_TIMEOUT_STATE', 'timeout'],
      ['REGISTRAR_ERROR_STATE', 'error'],
      ['INTERNAL_ERROR_STATE', 'error']
    ]
    for (const [state, said] of states) expect(trunkStatusFrom(sets, ds('Active'), reg(state))[0]!.registration, state).toEqual({ state: said })
    expect(trunkStatusFrom(sets, ds('Active'), reg('REGISTERED_STATE', 'no'))[0]!.registration).toEqual({ state: 'disabled' })
    // A state of a later OpenSIPS, or no record (not loaded yet): no registration said rather than a wrong one.
    expect(trunkStatusFrom(sets, ds('Active'), reg('SOMETHING_NEW'))[0]!.registration).toBeUndefined()
    expect(trunkStatusFrom(sets, ds('Active'), none)[0]!.registration).toBeUndefined()
  })

  it("says each of dispatcher's states, and leaves out what it cannot read", () => {
    expect(trunkStatusFrom(sets, ds('Active'), none)[0]!.servers).toEqual([{ address: 'sbc1.operator.example:5060', state: 'up' }])
    expect(trunkStatusFrom(sets, ds('Probing'), none)[0]!.servers).toEqual([{ address: 'sbc1.operator.example:5060', state: 'probing' }])
    expect(trunkStatusFrom(sets, ds('Inactive'), none)[0]!.servers).toEqual([{ address: 'sbc1.operator.example:5060', state: 'disabled' }])
    expect(trunkStatusFrom(sets, ds('Weird'), none)[0]!.servers).toEqual([])
    expect(trunkStatusFrom(sets, null, none)).toEqual([{ id: 'operator', servers: [] }])
  })

  it('reads what a real OpenSIPS 3.6 answers for a refused, a silent, a disabled and a registered trunk (review 7 n°10)', () => {
    // Captured from OpenSIPS 3.6.9 (uac_registrant, dispatcher, MI over a datagram) with a registrar refusing every
    // login, one that never answers, a registrant disabled in its table (state 1) and one accepted; servers: one
    // answering OPTIONS, one never answering (state 2, probing), one disabled in the table (state 1). Only the
    // addresses were replaced by documentation ones (RFC 5737, RFC 2606), nothing else of the answers.
    const { reg_list: regList, ds_list: dsList } = JSON.parse(readFileSync(new URL('../test/opensips-3.6-trunk-status.json', import.meta.url), 'utf8')) as { reg_list: { Records: { AOR: string; state: string; enabled: string }[] }; ds_list: unknown }
    const said = trunkStatusFrom(
      ['refused', 'silent', 'off', 'good', 'ip'].map(id => ({ id, setid: 1 })),
      dsList,
      new Map(regList.Records.map(r => [/^sip:(\w+)@/.exec(r.AOR)![1]!, r]))
    )
    expect(said.map(t => [t.id, t.registration?.state])).toEqual([
      ['refused', 'refused'],
      ['silent', 'timeout'],
      ['off', 'disabled'],
      ['good', 'registered'],
      ['ip', undefined]
    ])
    expect(said[0]!.servers).toEqual([
      { address: '192.0.2.20:5060', state: 'up' },
      { address: '192.0.2.21:5060', state: 'probing' },
      { address: '192.0.2.22:5060', state: 'disabled' }
    ])
  })
})

// Against a real PostgreSQL (TEST_DATABASE_URL): the SQL itself, and the queries of opensips.cfg.tpl on what it writes.
if (process.env.TEST_DATABASE_URL) {
  describe('TrunkTables on PostgreSQL', () => {
    const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2, options: '-c search_path=spec_trunks' })
    afterAll(async () => {
      await pool.query('DROP SCHEMA IF EXISTS spec_trunks CASCADE')
      await pool.end()
    })
    const ready = async () => undefined
    beforeAll(async () => {
      await pool.query('DROP SCHEMA IF EXISTS spec_trunks CASCADE; CREATE SCHEMA spec_trunks')
      // The tables the outbound rules read too (`subscriber`, `acc`: step 6b), as the Compose stack creates them.
      await pool.query(SUBSCRIBER_SQL)
      await pool.query(TRUNK_SQL)
      // Twice: what entrypoint.sh does at each start.
      await pool.query(TRUNK_SQL)
    })

    beforeEach(() => pool.query('ALTER SEQUENCE trunk_sets RESTART'))

    it('writes the projection once, and nothing when it holds already (no reload, no registration sent again)', async () => {
      const tables = new TrunkTables({ pool, ready, tenantId: 'spec-A', socket: 'udp:192.0.2.1:5070' })
      expect(await tables.set([OPERATOR], DIDS)).toEqual({ dispatcher: true, registrant: true, forget: ['*did_org:*'] })
      expect(await tables.set([OPERATOR], [...DIDS].reverse())).toEqual({ dispatcher: false, registrant: false, forget: [] })
      // A new number: only our tables change, and OpenSIPS forgets whose that number was, no other.
      const forgotten = { forget: ['*did_org:*+33199000120'] }
      expect(await tables.set([OPERATOR], [...DIDS, { id: 'd3', trunkId: 'operator', first: '+33199000120', last: '+33199000120', target: '200' }])).toEqual({ dispatcher: false, registrant: false, ...forgotten })
      const { rows } = await pool.query('SELECT count(*)::int AS n FROM dids')
      expect(rows[0].n).toBe(3)
      // Another expiry: the registration only. The number leaves the tenant.
      expect(await tables.set([{ ...OPERATOR, registerExpires: 300 }], DIDS)).toEqual({ dispatcher: false, registrant: true, ...forgotten })
      // A number of its own inside a range, then both gone: each number of the range, that one too.
      const inside: DidRange = { id: 'd4', trunkId: 'operator', first: '+33199000113', last: '+33199000113', target: '200' }
      const trunk = { ...OPERATOR, registerExpires: 300 }
      expect((await tables.set([trunk], [...DIDS, inside])).forget).toEqual([])
      expect((await tables.set([trunk], [DIDS[1]!])).forget).toEqual(Array.from({ length: 10 }, (_, i) => `*did_org:*+3319900011${i}`))
      // Too many to say one by one.
      expect((await tables.set([trunk], [DIDS[1]!, { ...DIDS[0]!, last: '+33199000199' }])).forget).toEqual(['*did_org:*'])
      const reg = await pool.query('SELECT aor, binding_uri, expiry, forced_socket, state FROM registrant')
      expect(reg.rows).toEqual([{ aor: 'sip:0033199000100@sip.operator.example', binding_uri: 'sip:0033199000100@192.0.2.1:5070', expiry: 300, forced_socket: 'udp:192.0.2.1:5070', state: 0 }])
      // Step 7: the set and the registration of each trunk, by which OpenSIPS is asked for their status.
      expect(await tables.sets()).toEqual([{ id: 'operator', setid: 1, registration: { aor: 'sip:0033199000100@sip.operator.example', contact: 'sip:0033199000100@192.0.2.1:5070', registrar: 'sip:sip.operator.example' } }])
      // Not in OpenSIPS's table: a trunk without a registration to ask for.
      await pool.query('DELETE FROM registrant')
      expect(await tables.sets()).toEqual([{ id: 'operator', setid: 1 }])
      expect(await tables.set([trunk], DIDS)).toMatchObject({ registrant: true })
      expect(await new TrunkTables({ pool, ready, tenantId: 'spec-B' }).sets()).toEqual([])
      // No trunk any more: everything of the tenant goes.
      expect(await tables.set([], [])).toMatchObject({ dispatcher: true, registrant: true })
      for (const t of ['trunks', 'dids', 'dispatcher', 'registrant']) expect((await pool.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n, t).toBe(0)
      const dp = await pool.query('SELECT count(*)::int AS n FROM dialplan')
      expect(dp.rows[0].n).toBeGreaterThan(10)
    })

    it('writes trunks with sources and countries once, and nothing when they hold already', async () => {
      const tables = new TrunkTables({ pool, ready, tenantId: 'spec-A', socket: 'udp:192.0.2.1:5070' })
      const trunks = [
        { ...OPERATOR, allowed: ['fixed' as const, 'international' as const], countries: ['44', '32'] },
        { ...OPERATOR, id: 'backup', auth: 'ip' as const, proxies: ['192.0.2.20', '192.0.2.23'], sources: ['192.0.2.22', '192.0.2.21'] }
      ]
      expect(await tables.set(trunks, DIDS)).toMatchObject({ dispatcher: true, registrant: true })
      expect(await tables.set(trunks, DIDS)).toEqual({ dispatcher: false, registrant: false, forget: [] })
      expect((await pool.query('SELECT setid, destination, state, probe_mode FROM dispatcher ORDER BY setid, priority DESC, id')).rows).toEqual([
        { setid: 1, destination: 'sip:sbc1.operator.example:5060', state: 0, probe_mode: 1 },
        { setid: 1, destination: 'sip:sbc2.operator.example', state: 0, probe_mode: 1 },
        { setid: 2, destination: 'sip:192.0.2.20', state: 0, probe_mode: 1 },
        { setid: 2, destination: 'sip:192.0.2.23', state: 0, probe_mode: 1 },
        { setid: 1 + SOURCES_SET, destination: 'sip:192.0.2.10', state: 0, probe_mode: 0 },
        { setid: 2 + SOURCES_SET, destination: 'sip:192.0.2.22', state: 0, probe_mode: 0 },
        { setid: 2 + SOURCES_SET, destination: 'sip:192.0.2.21', state: 0, probe_mode: 0 }
      ])
      expect((await pool.query('SELECT id, countries FROM trunks ORDER BY position')).rows).toEqual([
        { id: 'operator', countries: ',44,32,' },
        { id: 'backup', countries: '' }
      ])
      // Removing a trunk takes its sources too.
      expect(await tables.set([trunks[0]!], DIDS)).toMatchObject({ dispatcher: true, registrant: false })
      expect((await pool.query('SELECT setid FROM dispatcher ORDER BY setid')).rows.map(r => r.setid)).toEqual([1, 1, 1 + SOURCES_SET])
      await tables.set([], [])
      expect((await pool.query('SELECT count(*)::int AS n FROM dispatcher')).rows[0].n).toBe(0)
    })

    it('never gives a new trunk the set of one that is gone, which OpenSIPS may still have in memory for its tenant', async () => {
      const a = new TrunkTables({ pool, ready, tenantId: 'spec-A' })
      const b = new TrunkTables({ pool, ready, tenantId: 'spec-B' })
      try {
        await a.set([OPERATOR], [])
        await a.set([], [])
        await b.set([OPERATOR_B], [])
        expect((await b.sets()).map(s => s.setid)).toEqual([2])
        await a.set([OPERATOR], [])
        expect((await a.sets()).map(s => s.setid)).toEqual([3])
      } finally {
        for (const t of [a, b]) await t.set([], [])
      }
    })

    it('takes no set for trunks it refuses', async () => {
      const a = new TrunkTables({ pool, ready, tenantId: 'spec-A' })
      const b = new TrunkTables({ pool, ready, tenantId: 'spec-B' })
      try {
        await a.set([OPERATOR], [])
        for (let i = 0; i < 3; i++) {
          await expect(b.set([{ ...OPERATOR_B, defaultNumber: OPERATOR.defaultNumber }], [])).rejects.toMatchObject({ statusCode: 409 })
          await expect(b.set([{ ...OPERATOR_B, defaultNumber: '12' }], [])).rejects.toThrow()
        }
        await b.set([OPERATOR_B], [])
        expect((await b.sets()).map(s => s.setid)).toEqual([2])
      } finally {
        for (const t of [a, b]) await t.set([], [])
      }
    })

    it('passes over the sets given before they were counted', async () => {
      const a = new TrunkTables({ pool, ready, tenantId: 'spec-A' })
      const b = new TrunkTables({ pool, ready, tenantId: 'spec-B' })
      try {
        await a.set([OPERATOR], [])
        await pool.query('ALTER SEQUENCE trunk_sets RESTART')
        await b.set([OPERATOR_B], [])
        expect((await b.sets()).map(s => s.setid)).toEqual([2])
      } finally {
        for (const t of [a, b]) await t.set([], [])
      }
    })

    it('never gives one set to two tenants that write their first trunks at once', async () => {
      // Each waits a moment once it has read which sets are taken, as a slow writer would.
      const slow = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4, options: '-c search_path=spec_trunks' })
      const delayed: Queryable = {
        query: (text, values) => slow.query(text, values),
        connect: async () => {
          const c = await slow.connect()
          return {
            query: async (text: string, values?: unknown[]) => {
              const r = await c.query(text, values)
              if (text.startsWith('SELECT tenant_id, id, setid FROM trunks')) await new Promise(resolve => setTimeout(resolve, 300))
              return r
            },
            release: () => c.release()
          }
        }
      }
      try {
        const a = new TrunkTables({ pool: delayed, ready, tenantId: 'spec-A' })
        const b = new TrunkTables({ pool: delayed, ready, tenantId: 'spec-B' })
        await Promise.all([a.set([OPERATOR], []), b.set([OPERATOR_B], [])])
        expect((await pool.query('SELECT setid FROM trunks ORDER BY setid')).rows).toEqual([{ setid: 1 }, { setid: 2 }])
      } finally {
        for (const t of ['spec-A', 'spec-B']) await new TrunkTables({ pool, ready, tenantId: t }).set([], [])
        await slow.end()
      }
    })

    it('answers the queries of opensips.cfg.tpl: the direct number called, the trunk and number of a caller', async () => {
      const tables = new TrunkTables({ pool, ready, tenantId: 'spec-A' })
      const ORG = { tenant: 'spec-A', domain: 'a.example.test' }
      await tables.set([OPERATOR, { ...OPERATOR, id: 'backup', auth: 'ip', defaultNumber: '+33199000200' }], DIDS)
      // route[trunk_in], as the script builds it: the Request-URI's number first, then the To's (the To's first when
      // the Request-URI names the login a trunk registers with).
      const DND = { dnd_sql: scriptQuery('dnd_sql', {}), dnd_now: scriptQuery('dnd_now', {}) }
      const didRow = async (n1: string, n2: string, ruUser = '', org = ORG) => (await pool.query({ text: scriptQuery('did_query', { n1, n2, ru_user: ruUser, ...DND, ...org }), rowMode: 'array' })).rows[0] as unknown[] | undefined
      const inbound = async (n1: string, n2: string, ruUser = '') => {
        const row = await didRow(n1, n2, ruUser)
        return row ? { target: row[0] } : undefined
      }
      expect(await inbound('+33199000101', '')).toMatchObject({ target: '101' })
      expect(await inbound('', '+33199000113')).toMatchObject({ target: '113' })
      expect(await inbound('+33199000100', '+33199000113')).toMatchObject({ target: '113' })
      expect(await inbound('+33199000101', '+33199000113')).toMatchObject({ target: '101' })
      expect(await inbound('+33199000101', '+33199000113', '0033199000100')).toMatchObject({ target: '113' })
      expect(await inbound('+33199000120', '')).toBeUndefined()
      expect(await inbound('+331990001011', '')).toBeUndefined()
      // A number of spec-A arriving for another organisation (ADR 0036): not its number.
      expect(await didRow('+33199000101', '', '', { tenant: 'spec-B', domain: 'b.example.test' })).toBeUndefined()
      // route[trunk_out], as the script builds it: the trunk of the caller's direct number and that number, else the
      // first trunk and its own; what it may call; and, for a number called that is one of ours, what it rings.
      // `emergency`: what the script adds for an emergency call (step 6c): the number and trunk of the caller's site.
      const outbound = async (ext: string, called = '+33639980001', emergency = false, org = ORG) => {
        const nth = emergency ? 1 : 0
        const vars = { ext, called, presented: scriptQuery('presented', {}, nth), site_join: scriptQuery('site_join', { ext, ...org }, nth), site_order: scriptQuery('site_order', {}, nth), site_col: scriptQuery('site_col', {}, nth), ...org }
        return (await pool.query(scriptQuery('trunk_query', vars))).rows[0] as Record<string, unknown> | undefined
      }
      expect(await outbound('101')).toMatchObject({ setid: 1, presented: '+33199000101', number_format: 'international-00', allowed: ',fixed,mobile,freephone,standard-rate,', internal: null })
      // A caller of another organisation never goes out on spec-A's trunks (ADR 0036).
      expect(await outbound('101', '+33639980001', false, { tenant: 'spec-B', domain: 'b.example.test' })).toBeUndefined()
      // Nothing of step 6b in it (review 6b, n°2): the rights and caps are a query of their own, never an emergency call's.
      expect(Object.keys((await outbound('101'))!)).not.toContain('rights')
      expect(await outbound('115')).toMatchObject({ setid: 1, presented: '+33199000115' })
      expect(await outbound('102')).toMatchObject({ setid: 1, presented: '+33199000100' })
      expect(await outbound('1150')).toMatchObject({ presented: '+33199000100' })
      expect(await outbound('102', '+33199000101')).toMatchObject({ internal: '101' })
      // A number of the range given to someone else, as the Gateway hands it (the range cut around it): it rings them,
      // from outside and inside, and they alone present it.
      const [team, desk] = DIDS as [DidRange, DidRange]
      const own: DidRange = { id: 'work:+33199000113', trunkId: 'operator', first: '+33199000113', last: '+33199000113', target: '205' }
      const cut = [{ ...team, last: '+33199000112' }, { ...team, id: 'd3', first: '+33199000114' }, own, desk]
      const backup = { ...OPERATOR, id: 'backup', auth: 'ip' as const, defaultNumber: '+33199000200' }
      // The numbers are the tenant's before and after: OpenSIPS forgets nothing of whose they are.
      expect((await tables.set([OPERATOR, backup], cut)).forget).toEqual([])
      expect([await inbound('+33199000112', ''), await inbound('+33199000113', ''), await inbound('+33199000114', '')]).toEqual([{ target: '112' }, { target: '205' }, { target: '114' }])
      expect(await outbound('102', '+33199000113')).toMatchObject({ internal: '205' })
      for (const emergency of [false, true])
        expect([await outbound('205', '+33639980001', emergency), await outbound('113', '+33639980001', emergency), await outbound('114', '+33639980001', emergency)]).toMatchObject([{ presented: '+33199000113' }, { presented: '+33199000100' }, { presented: '+33199000114' }])
      // The number an administrator gave them stays the one they present, on its trunk, whatever the order.
      const given = (trunkId: string, first: string): DidRange => ({ id: 'given', trunkId, first, last: first, target: '205' })
      await tables.set([OPERATOR, backup], [...cut, given('operator', '+33199000500')])
      expect(await outbound('205')).toMatchObject({ setid: 1, presented: '+33199000500' })
      await tables.set([OPERATOR, backup], [...cut, given('backup', '+33199000500')])
      expect(await outbound('205')).toMatchObject({ setid: 2, presented: '+33199000500' })
      await tables.set([OPERATOR, backup], DIDS)
      expect(await outbound('102', '+33199000113')).toMatchObject({ internal: '113' })
      expect(await outbound('102', '+33199000120')).toMatchObject({ internal: null })
      expect(await outbound('102', '+331990001131')).toMatchObject({ internal: null })
      expect(await outbound('102', '112')).toMatchObject({ internal: null, presented: '+33199000100' })
      expect(await outbound('102', '')).toMatchObject({ internal: null })
      // An emergency call (step 6c) is the same, for a caller who is in no site, and for a call that is not one, whatever
      // sites there are (they are written below).
      expect(await outbound('102', '112', true)).toMatchObject({ setid: 1, presented: '+33199000100' })
      expect(await outbound('101', '112', true)).toMatchObject({ setid: 1, presented: '+33199000101' })
      // The countries of the trunk, for its international numbers.
      await tables.set([{ ...OPERATOR, allowed: ['international'], countries: ['44'] }], DIDS)
      expect(await outbound('101', '+442079460123')).toMatchObject({ allowed: ',international,', countries: ',44,' })
      await tables.set([], [])
    })

    it('writes the sites once, and the script reads the number and the trunk of the caller\'s site for an emergency call only (step 6c)', async () => {
      const tables = new TrunkTables({ pool, ready, tenantId: 'spec-A' })
      const trunks = [OPERATOR, { ...OPERATOR, id: 'backup', auth: 'ip' as const, defaultNumber: '+33199000200' }]
      const dids = [...DIDS, { id: 'lyon', trunkId: 'backup', first: '+33199000350', last: '+33199000359', target: '105' }]
      const sites = [
        { id: 'paris', name: 'Paris', address: '1 rue de Rivoli', trunkId: 'operator', number: '+33199000101', members: ['alice'] },
        { id: 'lyon', name: 'Lyon', address: '2 place Bellecour', trunkId: 'backup', number: '+33199000350', members: ['bob', 'carol'] }
      ]
      const ORG = { tenant: 'spec-A', domain: 'a.example.test' }
      await pool.query("INSERT INTO subscriber (username, domain, holder) VALUES ('101', 'a.example.test', 'alice'), ('102', 'a.example.test', 'bob'), ('103', 'a.example.test', 'carol'), ('104', 'a.example.test', 'dave')")
      try {
        // Whether the account is written for the person (the join of the sites): not for another, not for an account without holder.
        await pool.query("INSERT INTO subscriber (username, domain) VALUES ('105', 'a.example.test')")
        expect([await tables.holdsAccount('101', 'alice'), await tables.holdsAccount('101', 'bob'), await tables.holdsAccount('105', 'alice'), await tables.holdsAccount('999', 'alice')]).toEqual([true, false, false, false])
        // In the tenant's domain only (ADR 0036): alice's 101 is no account of another domain.
        const inDomain = (domain: string) => new TrunkTables({ pool, ready, tenantId: 'spec-A', domain })
        expect([await inDomain('a.example.test').holdsAccount('101', 'alice'), await inDomain('b.example.test').holdsAccount('101', 'alice')]).toEqual([true, false])
        await tables.set(trunks, dids, sites)
        expect((await pool.query('SELECT id, trunk_id, number FROM emergency_sites ORDER BY id')).rows).toEqual([
          { id: 'lyon', trunk_id: 'backup', number: '+33199000350' },
          { id: 'paris', trunk_id: 'operator', number: '+33199000101' }
        ])
        expect((await pool.query('SELECT user_id, site_id FROM emergency_site_users ORDER BY user_id')).rows).toEqual([
          { user_id: 'alice', site_id: 'paris' },
          { user_id: 'bob', site_id: 'lyon' },
          { user_id: 'carol', site_id: 'lyon' }
        ])
        const outbound = async (ext: string, emergency: boolean) => {
          const nth = emergency ? 1 : 0
          const vars = { ext, called: '112', presented: scriptQuery('presented', {}, nth), site_join: scriptQuery('site_join', { ext, ...ORG }, nth), site_order: scriptQuery('site_order', {}, nth), site_col: scriptQuery('site_col', {}, nth), ...ORG }
          return (await pool.query(scriptQuery('trunk_query', vars))).rows[0] as Record<string, unknown>
        }
        // 102 (bob) has no direct number: his site's trunk and number, in place of the first trunk's number.
        expect(await outbound('102', true)).toMatchObject({ setid: 2, presented: '+33199000350', site: '+33199000350' })
        // Any other call of his: the first trunk and its number, as without a site.
        expect(await outbound('102', false)).toMatchObject({ setid: 1, presented: '+33199000100', site: null })
        // 101 (alice) has a direct number: her site's number, the same here; 104 (dave) is in no site.
        expect(await outbound('101', true)).toMatchObject({ setid: 1, presented: '+33199000101' })
        expect(await outbound('104', true)).toMatchObject({ setid: 1, presented: '+33199000100' })
        // The site's number comes before the direct number, and the site's trunk before the direct number's trunk.
        await tables.set(trunks, dids, [{ ...sites[0]!, number: '+33199000100', members: ['alice', 'bob'] }, { ...sites[1]!, members: ['carol'] }])
        expect(await outbound('101', true)).toMatchObject({ setid: 1, presented: '+33199000100' })
        expect(await outbound('102', true)).toMatchObject({ setid: 1, presented: '+33199000100' })
        expect(await outbound('101', false)).toMatchObject({ presented: '+33199000101' })
        // Written once, and nothing when it holds already; a person moved is a change; a trunk removed takes no site along (the Gateway drops them).
        const again = [{ ...sites[0]!, number: '+33199000100', members: ['bob', 'alice'] }, { ...sites[1]!, members: ['carol'] }]
        const versions = async () => (await pool.query('SELECT xmin::text AS x FROM emergency_sites ORDER BY id')).rows
        const before = await versions()
        await tables.set(trunks, dids, again)
        expect(await versions()).toEqual(before)
        await tables.set(trunks, dids, [])
        expect((await pool.query('SELECT count(*)::int AS n FROM emergency_sites')).rows[0].n).toBe(0)
        expect((await pool.query('SELECT count(*)::int AS n FROM emergency_site_users')).rows[0].n).toBe(0)
      } finally {
        await pool.query("DELETE FROM subscriber WHERE holder IN ('alice', 'bob', 'carol', 'dave') OR username = '105'")
        await tables.set([], [])
      }
    })

    it('reads with a direct number called its fallback inside: the number\'s own, else its trunk\'s, what it is, and whether the number is anyone\'s (review 6b, n°1, n°9)', async () => {
      const tables = new TrunkTables({ pool, ready, tenantId: 'spec-A' })
      await tables.set([{ ...OPERATOR, fallbackTarget: '300' }], [DIDS[0]!, { ...DIDS[1]!, fallbackTarget: '113' }])
      await pool.query("INSERT INTO subscriber (username, domain) VALUES ('101', 'a.example.test'), ('113', 'a.example.test'), ('114', 'a.example.test')")
      await pool.query("INSERT INTO call_groups (number, tenant_id, name, members) VALUES ('300', 'spec-A', 'Accueil', '{113,114,115}')")
      try {
        const DND = { dnd_sql: scriptQuery('dnd_sql', {}), dnd_now: scriptQuery('dnd_now', {}) }
        const did = async (n: string) => {
          const row = (await pool.query({ text: scriptQuery('did_query', { n1: n, n2: '', ru_user: '', ...DND, tenant: 'spec-A', domain: 'a.example.test' }), rowMode: 'array' })).rows[0] as unknown[]
          return { target: row[0], fallback: row[2], kind: row[3], members: row[4], assigned: row[5] }
        }
        expect(await did('+33199000101')).toEqual({ target: '101', fallback: '113', kind: 'extension', members: '', assigned: 1 })
        // The trunk's: a group, its members in their order.
        expect(await did('+33199000113')).toEqual({ target: '113', fallback: '300', kind: 'group', members: '113|114|115', assigned: 1 })
        // A number of the range nobody holds: not found (404), no fallback rung.
        expect(await did('+33199000110')).toMatchObject({ target: '110', assigned: 0 })
        // "Do not disturb": an extension in it is no fallback; a member in it is not rung.
        await pool.query("INSERT INTO call_rules (extension, tenant_id, dnd) VALUES ('113', 'spec-A', true), ('114', 'spec-A', true)")
        expect(await did('+33199000101')).toMatchObject({ fallback: '113', kind: '' })
        expect(await did('+33199000113')).toMatchObject({ kind: 'group', members: '115' })
        // Another organisation's "do not disturb" on its own 113 and 115 changes nothing here (ADR 0036).
        await pool.query("DELETE FROM call_rules WHERE extension IN ('113', '114')")
        await pool.query("INSERT INTO call_rules (extension, tenant_id, dnd) VALUES ('113', 'spec-B', true), ('115', 'spec-B', true)")
        expect(await did('+33199000101')).toMatchObject({ fallback: '113', kind: 'extension' })
        expect(await did('+33199000113')).toMatchObject({ kind: 'group', members: '113|114|115' })
      } finally {
        await pool.query("DELETE FROM call_rules WHERE extension IN ('113', '114', '115'); DELETE FROM call_groups WHERE number = '300'; DELETE FROM subscriber WHERE username IN ('101', '113', '114')")
        await tables.set([], [])
      }
    })

    describe('with trunks of two organisations (ADR 0036)', () => {
      const a = new TrunkTables({ pool, ready, tenantId: 'spec-A' })
      const b = new TrunkTables({ pool, ready, tenantId: 'spec-B' })
      const UNCHANGED = { dispatcher: false, registrant: false, forget: [] }
      const setsOf = async (t: TrunkTables) => (await t.sets()).map(s => [s.id, s.setid])
      afterEach(async () => {
        await a.set([], [])
        await b.set([], [])
        await pool.query('DELETE FROM dispatcher')
      })

      it('gives each its own sets, with the same trunk and range names, and changes and removes one alone', async () => {
        await a.set([OPERATOR], DIDS)
        expect(await b.set([OPERATOR_B], DIDS_B)).toMatchObject({ dispatcher: true, registrant: true })
        expect([await setsOf(a), await setsOf(b)]).toEqual([[['operator', 1]], [['operator', 2]]])
        expect((await pool.query('SELECT DISTINCT setid, attrs FROM dispatcher ORDER BY setid')).rows).toEqual([
          { setid: 1, attrs: 'tenant=spec-A' },
          { setid: 2, attrs: 'tenant=spec-B' },
          { setid: 1 + SOURCES_SET, attrs: 'tenant=spec-A' },
          { setid: 2 + SOURCES_SET, attrs: 'tenant=spec-B' }
        ])
        expect([await a.set([OPERATOR], DIDS), await b.set([OPERATOR_B], DIDS_B)]).toEqual([UNCHANGED, UNCHANGED])
        await a.set([], [])
        expect(await b.set([OPERATOR_B], DIDS_B)).toEqual(UNCHANGED)
        expect((await pool.query('SELECT aor FROM registrant')).rows).toEqual([{ aor: 'sip:0033199000900@sip.operator.example' }])
      })

      it('keeps the set of a trunk whatever its place, and gives a new one a set of its own', async () => {
        const backup = { ...OPERATOR, id: 'backup', auth: 'ip' as const }
        await a.set([OPERATOR], DIDS)
        await b.set([OPERATOR_B], [])
        await a.set([OPERATOR, backup], DIDS)
        expect(await setsOf(a)).toEqual([['operator', 1], ['backup', 3]])
        // Another default trunk: the sets hold as they are, OpenSIPS reloads nothing.
        expect(await a.set([backup, OPERATOR], DIDS)).toMatchObject({ dispatcher: false, registrant: false })
        expect(await setsOf(a)).toEqual([['backup', 3], ['operator', 1]])
      })

      it('refuses a number or a registration another organisation has, and keeps what each had', async () => {
        await a.set([OPERATOR], DIDS)
        const refused = { statusCode: 409, code: 'NUMBER_OTHER_TENANT' }
        const range = (first: string, last = first): DidRange[] => [{ id: 'x', trunkId: 'operator', first, last, target: '101' }]
        await b.set([OPERATOR_B], DIDS_B)
        // Part of a range, a direct number, the number its trunk presents; and the number presented, the other way round.
        for (const dids of [range('+33199000115', '+33199000125'), range('+33199000101'), range('+33199000100')]) await expect(b.set([OPERATOR_B], dids)).rejects.toMatchObject(refused)
        await expect(b.set([{ ...OPERATOR_B, defaultNumber: '+33199000112' }], [])).rejects.toMatchObject(refused)
        await expect(b.set([{ ...OPERATOR_B, username: OPERATOR.username }], [])).rejects.toMatchObject({ statusCode: 409, code: 'REGISTRATION_OTHER_TENANT' })
        await expect(b.set([{ ...OPERATOR_B, username: OPERATOR.username, domain: 'SIP.operator.example' }], [])).rejects.toMatchObject({ code: 'REGISTRATION_OTHER_TENANT' })
        // A longer number that starts the same is another one.
        await b.set([OPERATOR_B], range('+331990001011'))
        await b.set([OPERATOR_B], DIDS_B)
        expect([await a.set([OPERATOR], DIDS), await b.set([OPERATOR_B], DIDS_B)]).toEqual([UNCHANGED, UNCHANGED])
      })

      it('names the trunk whose number or registration another organisation has, which its other trunks go without', async () => {
        await a.set([OPERATOR], DIDS)
        const backup = { ...OPERATOR_B, id: 'backup', username: 'backup-b' }
        const taken: DidRange = { id: 'x', trunkId: 'backup', first: '+33199000101', last: '+33199000101', target: '101' }
        await expect(b.set([OPERATOR_B, backup], [...DIDS_B, taken])).rejects.toMatchObject({ code: 'NUMBER_OTHER_TENANT', trunkId: 'backup' })
        await expect(b.set([OPERATOR_B, { ...backup, defaultNumber: OPERATOR.defaultNumber }], DIDS_B)).rejects.toMatchObject({ code: 'NUMBER_OTHER_TENANT', trunkId: 'backup' })
        await expect(b.set([OPERATOR_B, { ...backup, username: OPERATOR.username }], DIDS_B)).rejects.toMatchObject({ code: 'REGISTRATION_OTHER_TENANT', trunkId: 'backup' })
        // Every range at fault, by its first number, for the Gateway to go without those it may.
        const second = { ...taken, id: 'y', first: '+33199000112', last: '+33199000112' }
        const refusal = await b.set([OPERATOR_B, backup], [...DIDS_B, taken, second]).catch((err: { numbers?: string[] }) => err.numbers)
        expect([...(refusal as string[])].sort()).toEqual(['+33199000101', '+33199000112'])
        expect(await b.set([OPERATOR_B], DIDS_B)).toMatchObject({ dispatcher: true, registrant: true })
      })

      it('replaces the servers written before they named their organisation, those of no other', async () => {
        await a.set([OPERATOR], DIDS)
        await b.set([OPERATOR_B], DIDS_B)
        await pool.query("UPDATE dispatcher SET attrs = '', setid = CASE WHEN setid = 1 THEN 1 ELSE 1001 END WHERE attrs = 'tenant=spec-A'")
        expect(await b.set([OPERATOR_B], DIDS_B)).toEqual(UNCHANGED)
        expect(await a.set([OPERATOR], DIDS)).toMatchObject({ dispatcher: true, registrant: false })
        expect((await pool.query('SELECT count(*)::int AS n FROM dispatcher')).rows[0].n).toBe(6)
        expect((await pool.query("SELECT 1 FROM dispatcher WHERE attrs = '' OR setid = 1001")).rowCount).toBe(0)
      })
    })

    it('writes the binding of the registration with the address announced', async () => {
      const tables = new TrunkTables({ pool, ready, tenantId: 'spec-A', socket: 'udp:192.0.2.1:5070', advertise: '203.0.113.7' })
      await tables.set([OPERATOR], [])
      expect((await pool.query('SELECT binding_uri FROM registrant')).rows).toEqual([{ binding_uri: 'sip:0033199000100@203.0.113.7:5070' }])
      expect((await pool.query("SELECT allowed FROM trunks")).rows).toEqual([{ allowed: ',fixed,mobile,freephone,standard-rate,' }])
      await tables.set([], [])
    })
  })
}
