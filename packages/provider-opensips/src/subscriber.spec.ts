import { readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, describe, expect, it } from 'vitest'
import { EXTRA_COLUMNS, SUBSCRIBER_SCHEMA, SUBSCRIBER_SQL, SUBSCRIBER_TABLE_VERSION, SubscriberProvisioner, digestHashes } from './subscriber.js'

describe('SUBSCRIBER_SCHEMA', () => {
  it('is the SQL the Compose stack loads into PostgreSQL at first start (docker/opensips/subscriber.sql)', () => {
    const file = readFileSync(new URL('../../../docker/opensips/subscriber.sql', import.meta.url), 'utf8')
    const statements = (sql: string) => sql.split('\n').filter(l => !l.startsWith('--')).join('\n').trim()
    expect(statements(file)).toBe(statements(SUBSCRIBER_SQL))
  })

  it('adds the columns an older table lacks in the file (run once, by the owner), not at each start of the Gateway', () => {
    for (const table of ['acc', 'missed_calls']) {
      for (const column of ['caller', 'callee', 'dialled']) {
        const alter = `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} VARCHAR(64) DEFAULT '' NOT NULL;`
        expect(SUBSCRIBER_SQL).toContain(alter)
        expect(SUBSCRIBER_SCHEMA).not.toContain(alter)
      }
    }
    // call_rules as its first version created it: the tenant and the holders, with a default for the rows it has.
    for (const alter of ["ALTER TABLE call_rules ADD COLUMN IF NOT EXISTS tenant_id TEXT DEFAULT '' NOT NULL;", "ALTER TABLE call_rules ADD COLUMN IF NOT EXISTS holder TEXT DEFAULT '' NOT NULL;", 'ALTER TABLE call_rules ADD COLUMN IF NOT EXISTS forward_busy_holder TEXT;'])
      expect(SUBSCRIBER_SQL).toContain(alter)
  })
})

describe('digestHashes', () => {
  it('computes the HA1 values auth_db compares against (RFC 7616 A1 = user:realm:password)', () => {
    // md5("101:sip.example.test:s3cret"), checked with `printf '101:sip.example.test:s3cret' | md5sum`.
    const h = digestHashes('101', 'sip.example.test', 's3cret')
    expect(h.ha1).toBe('4c72c8368eb8ec309fc6be33755cdccd')
    expect(h.ha1Sha256).toHaveLength(64)
    expect(h.ha1Sha512t256).toHaveLength(64)
    expect(digestHashes('101', 'other.realm', 's3cret').ha1).not.toBe(h.ha1)
  })
})

describe('SubscriberProvisioner', () => {
  it('writes the hashes, never the secret, and upserts on the account', async () => {
    const queries: { text: string; values?: unknown[] }[] = []
    const p = new SubscriberProvisioner({ pool: { query: async (text, values) => void queries.push({ text, values }) }, realm: 'sip.example.test' })
    await p.setSipSecret('101', 's3cret')
    await p.setSipSecret('101', 'another')
    expect(queries).toHaveLength(2)
    expect(queries[0]!.text).toMatch(/INSERT INTO subscriber/)
    expect(queries[0]!.text).toMatch(/ON CONFLICT \(username, domain\)/)
    // In the realm's domain when none is given (use_domain 1, ADR 0036). No holder given: NULL, an account the
    // reconciliation never removes.
    expect(queries[0]!.values).toEqual(['101', 'sip.example.test', '4c72c8368eb8ec309fc6be33755cdccd', expect.any(String), expect.any(String), null])
    expect(JSON.stringify(queries)).not.toContain('s3cret')
    await p.setSipSecret('102', 'x', 'bob')
    expect(queries[2]!.text).toMatch(/holder = EXCLUDED\.holder/)
    expect(queries[2]!.values!.at(-1)).toBe('bob')
  })

  it('refuses an extension that is not a SIP user name', async () => {
    const p = new SubscriberProvisioner({ pool: { query: async () => undefined }, realm: 'r' })
    await expect(p.setSipSecret("101' OR 1=1", 'x')).rejects.toMatchObject({ statusCode: 400 })
    await expect(p.setSipSecret('', 'x')).rejects.toMatchObject({ statusCode: 400 })
  })

  /** A database whose answers the test gives: the columns information_schema lists, the versions OpenSIPS expects. */
  const database = (columns: [string, string][], failAlter = false, triggers = 2) => {
    const queries: string[] = []
    const query = async (text: string) => {
      queries.push(text.trim().split('\n')[0]!)
      if (text.includes('pg_trigger')) return { rows: [{ n: triggers }] }
      if (text.includes("column_name = 'external'")) return { rows: [{ n: columns.filter(([, c]) => c === 'external').length }] }
      if (text.includes('information_schema.columns')) return { rows: columns.map(([table_name, column_name]) => ({ table_name, column_name })) }
      if (text.startsWith('SELECT table_name, table_version')) return { rows: [{ table_name: 'subscriber', table_version: 8 }, { table_name: 'acc', table_version: 7 }, { table_name: 'missed_calls', table_version: 5 }] }
      if (failAlter && text.startsWith('ALTER')) throw new Error('must be owner of table acc')
      return { rows: [] }
    }
    let released = 0
    return { queries, pool: { query, connect: async () => ({ query, release: () => void released++ }) }, released: () => released }
  }

  it('alters a table only for a column it lacks, waiting 2 s at most for the lock, in one transaction', async () => {
    const all = EXTRA_COLUMNS.map(([table, column]): [string, string] => [table, column])
    const complete = database(all)
    await new SubscriberProvisioner({ pool: complete.pool, realm: 'r' }).ensureSchema()
    expect(complete.queries.filter(q => /ALTER|BEGIN|lock_timeout/.test(q))).toEqual([])
    const lacking = database(all.filter(([table, column]) => !(table === 'missed_calls' && column === 'dialled')))
    await new SubscriberProvisioner({ pool: lacking.pool, realm: 'r' }).ensureSchema()
    expect(lacking.queries.slice(2, 6)).toEqual(['BEGIN', "SET LOCAL lock_timeout = '2s'", "ALTER TABLE missed_calls ADD COLUMN IF NOT EXISTS dialled VARCHAR(64) DEFAULT '' NOT NULL;", 'COMMIT'])
    expect(lacking.released()).toBe(1)
    // The triggers that count the caps' use (step 6b), created where they lack only, in a transaction of their own.
    const untriggered = database(all, false, 0)
    const p = new SubscriberProvisioner({ pool: untriggered.pool, realm: 'r' })
    await p.ensureSchema()
    expect(untriggered.queries.filter(q => /^BEGIN/.test(q))).toHaveLength(1)
    expect(untriggered.released()).toBe(1)
    expect(p.schemaProblem).toBeUndefined()
  })

  it('still provisions the secrets when a missing column cannot be added (a table of another owner), and says so', async () => {
    const db = database([], true)
    const warnings: string[] = []
    const p = new SubscriberProvisioner({ pool: db.pool, realm: 'r', logger: { warn: m => warnings.push(m) } })
    await p.ensureSchema()
    expect(db.queries).toContain('ROLLBACK')
    expect(db.released()).toBe(1)
    expect(warnings).toEqual([
      expect.stringMatching(/could not add subscriber\.holder, acc\.caller, acc\.callee, acc\.dialled, acc\.external, missed_calls\.caller, .*, acc\.via, missed_calls\.via, .*, call_rules\.forward_noanswer_holder, push_targets\.alive_until \(must be owner of table acc\)/),
      expect.stringMatching(/acc\.external or acc\.via is missing: OpenSIPS cannot write the CDRs nor the missed calls, and the caps count nothing/)
    ])
    // Said in the provider's status (DEGRADED).
    expect(p.schemaProblem).toMatch(/^acc\.external or acc\.via is missing/)
    // Without the holder column: the accounts are written without it, and none is removed.
    db.queries.length = 0
    await p.setSipSecret('101', 'x', 'alice')
    expect(db.queries).toEqual(['INSERT INTO subscriber (username, domain, password, ha1, ha1_sha256, ha1_sha512t256) VALUES ($1, $2, \'\', $3, $4, $5)'])
    expect(await p.reconcileAccounts([{ extension: '101', userId: 'alice' }])).toEqual([])
    expect(db.queries).toHaveLength(1)
  })

  it('needs a realm and a database', () => {
    expect(() => new SubscriberProvisioner({ pool: { query: async () => undefined }, realm: '' })).toThrow(/realm/)
    expect(() => new SubscriberProvisioner({ realm: 'r' })).toThrow(/database/)
  })
})

// Against a real PostgreSQL (TEST_DATABASE_URL): the schema OpenSIPS expects, and the row it reads.
if (process.env.TEST_DATABASE_URL) {
  describe('SubscriberProvisioner on PostgreSQL', () => {
    const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 })
    afterAll(() => pool.end())

    it('creates the subscriber and version tables and keeps one row per extension', async () => {
      await pool.query('DROP TABLE IF EXISTS subscriber; DROP TABLE IF EXISTS version;')
      const p = new SubscriberProvisioner({ pool, realm: 'sip.example.test' })
      await p.ensureSchema()
      await p.ensureSchema() // idempotent
      await p.setSipSecret('101', 'first')
      await p.setSipSecret('101', 'second')
      await p.setSipSecret('102', 'other')
      // One row per extension of the domain: the realm's, none given (ADR 0036).
      const { rows } = await pool.query("SELECT username, domain, password, ha1 FROM subscriber WHERE username IN ('101', '102') ORDER BY username")
      expect(rows).toEqual([
        { username: '101', domain: 'sip.example.test', password: '', ha1: digestHashes('101', 'sip.example.test', 'second').ha1 },
        { username: '102', domain: 'sip.example.test', password: '', ha1: digestHashes('102', 'sip.example.test', 'other').ha1 }
      ])
      const version = await pool.query("SELECT table_version FROM version WHERE table_name = 'subscriber'")
      expect(version.rows[0]).toEqual({ table_version: SUBSCRIBER_TABLE_VERSION })
      await new SubscriberProvisioner({ pool, realm: 'other.example.test' }).setSipSecret('103', 'elsewhere')
      expect(await p.extensions()).toEqual(['101', '102'])
      await p.removeSipSecret('101')
      expect((await pool.query("SELECT username FROM subscriber WHERE username IN ('101', '102')")).rows).toEqual([{ username: '102' }])
    })

    it("releases a tenant's domain with its accounts, and nothing of another tenant's", async () => {
      await pool.query('DROP SCHEMA IF EXISTS spec_release CASCADE; CREATE SCHEMA spec_release')
      const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1, options: '-c search_path=spec_release' })
      try {
        const a = new SubscriberProvisioner({ pool: own, realm: 'a.sip.example.test' })
        const b = new SubscriberProvisioner({ pool: own, realm: 'b.sip.example.test' })
        await a.ensureSchema()
        await a.claimDomain('spec-A')
        await b.claimDomain('spec-B')
        await a.setSipSecret('101', 'x', 'alice')
        await b.setSipSecret('101', 'y', 'bob')
        const left = async () => ({
          domains: (await own.query('SELECT domain, tenant_id FROM sip_domains ORDER BY domain')).rows,
          accounts: (await own.query('SELECT username, domain FROM subscriber ORDER BY domain')).rows
        })
        const before = await left()
        // Another tenant's domain: neither it nor its accounts go.
        await a.releaseDomain('spec-B')
        expect(await left()).toEqual(before)
        await a.releaseDomain('spec-A')
        await a.releaseDomain('spec-A')
        expect(await left()).toEqual({ domains: [{ domain: 'b.sip.example.test', tenant_id: 'spec-B' }], accounts: [{ username: '101', domain: 'b.sip.example.test' }] })
        // Claimed again: the account comes back with the person's next session.
        await a.claimDomain('spec-A')
        await a.setSipSecret('101', 'x', 'alice')
        expect((await left()).accounts).toHaveLength(2)
      } finally {
        await own.end()
        await pool.query('DROP SCHEMA spec_release CASCADE')
      }
    })

    it("ends the registrations of a tenant's trunks with its domain, keeps them ended while it has none, and starts them again with it", async () => {
      await pool.query('DROP SCHEMA IF EXISTS spec_suspend CASCADE; CREATE SCHEMA spec_suspend')
      const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2, options: '-c search_path=spec_suspend' })
      try {
        const orgs = ['a', 'b'].map((name, i) => {
          const provisioner = new SubscriberProvisioner({ pool: own, realm: `${name}.sip.example.test` })
          const tenantId = `spec-${name}`
          const trunk = { id: 'main', auth: 'register' as const, domain: 'operator.example', username: `${name}-line`, password: 'not-a-real-one', codecs: ['PCMA' as const], numberFormat: 'e164' as const, defaultNumber: `+3319900010${i}` }
          return { provisioner, tenantId, trunk, tables: provisioner.trunkTables({ tenantId, socket: 'udp:192.0.2.1:5070' }) }
        })
        const a = orgs[0]!
        await a.provisioner.ensureSchema()
        for (const o of orgs) {
          await o.provisioner.claimDomain(o.tenantId)
          await o.tables.set([o.trunk], [])
        }
        const states = async () => (await own.query('SELECT username, state FROM registrant ORDER BY username')).rows.map(r => `${r.username} ${r.state}`)
        expect(await states()).toEqual(['a-line 0', 'b-line 0'])

        const asked: unknown[] = []
        await expect(a.provisioner.releaseDomain(a.tenantId, async () => { throw new Error('no reply') })).rejects.toThrow('no reply')
        expect((await own.query('SELECT domain FROM sip_domains')).rows).toEqual([{ domain: 'b.sip.example.test' }])
        expect(await states()).toEqual(['a-line 0', 'b-line 0'])
        // A late write does not hide the registration from the next release.
        await a.tables.set([{ ...a.trunk, registerExpires: 300 }], [])
        await a.tables.set([a.trunk], [])
        expect(await states()).toEqual(['a-line 0', 'b-line 0'])
        const disable = async (r: unknown) => void asked.push(r)
        await a.provisioner.releaseDomain(a.tenantId, disable)
        await a.provisioner.releaseDomain(a.tenantId, disable)
        expect(asked).toEqual([{ aor: 'sip:a-line@operator.example', contact: 'sip:a-line@192.0.2.1:5070', registrar: 'sip:operator.example' }])
        expect(await states()).toEqual(['a-line 1', 'b-line 0'])

        // Nor does one from a Gateway that had not finished start it again.
        expect(await a.tables.set([a.trunk], [])).toMatchObject({ registrant: false })
        await a.tables.set([{ ...a.trunk, registerExpires: 300 }], [])
        expect(await states()).toEqual(['a-line 1', 'b-line 0'])

        await a.provisioner.claimDomain(a.tenantId)
        expect(await a.tables.set([{ ...a.trunk, registerExpires: 300 }], [])).toMatchObject({ registrant: true, dispatcher: false })
        expect(await states()).toEqual(['a-line 0', 'b-line 0'])
      } finally {
        await own.end()
        await pool.query('DROP SCHEMA spec_suspend CASCADE')
      }
    })

    it("removes a tenant's trunks and numbers for good, gives them to another one only once OpenSIPS has dropped them, and no late write brings them back", async () => {
      await pool.query('DROP SCHEMA IF EXISTS spec_remove CASCADE; CREATE SCHEMA spec_remove')
      const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2, options: '-c search_path=spec_remove' })
      try {
        const provisioners = ['a', 'b', 'c'].map(name => new SubscriberProvisioner({ pool: own, realm: `${name}.sip.example.test` }))
        const [a, b, c] = provisioners as [SubscriberProvisioner, SubscriberProvisioner, SubscriberProvisioner]
        await a.ensureSchema()
        for (const [i, p] of provisioners.entries()) await p.claimDomain(`spec-${'abc'[i]}`)
        const tablesOf = (p: SubscriberProvisioner, tenantId: string) => p.trunkTables({ tenantId, socket: 'udp:192.0.2.1:5070' })
        const trunk = { id: 'main', auth: 'register' as const, domain: 'operator.example', username: 'line', password: 'not-a-real-one', codecs: ['PCMA' as const], numberFormat: 'e164' as const, defaultNumber: '+33199000100' }
        const desk = { id: 'desk', trunkId: 'main', first: '+33199000110', last: '+33199000119', target: '101' }
        const site = { id: 'paris', trunkId: 'main', name: 'Paris', address: '1 rue de la Paix, Paris', number: trunk.defaultNumber, members: ['alice'] }
        const handOver = (p: SubscriberProvisioner, tenantId: string) => tablesOf(p, tenantId).set([trunk], [desk], [site])
        await handOver(a, 'spec-a')
        await tablesOf(c, 'spec-c').set([{ ...trunk, username: 'other', defaultNumber: '+33199000200' }], [])
        const count = async (table: string, where = "tenant_id = 'spec-a'") => Number((await own.query(`SELECT count(*) FROM ${table} WHERE ${where}`)).rows[0].count)
        const rows = async () => ({
          trunks: await count('trunks'),
          dids: await count('dids'),
          sites: await count('emergency_sites'),
          people: await count('emergency_site_users'),
          servers: await count('dispatcher', "attrs = 'tenant=spec-a'"),
          registrations: await count('registrant', "username = 'line'")
        })
        expect(Object.values(await rows()).every(n => n > 0)).toBe(true)

        await a.releaseDomain('spec-a')
        const asked: string[][] = []
        const waited: unknown[] = []
        const ended = async (registrations: unknown[]) => void waited.push(...registrations)
        await expect(tablesOf(a, 'spec-a').remove(undefined, async () => { throw new Error('no state') })).rejects.toThrow('no state')
        expect(await rows()).toMatchObject({ trunks: 1, dids: 1, registrations: 1 })
        await expect(tablesOf(a, 'spec-a').remove(async () => { throw new Error('no reply') }, ended)).rejects.toThrow('no reply')
        expect(waited).toEqual([{ trunkId: 'main', aor: 'sip:line@operator.example', contact: 'sip:line@192.0.2.1:5070', registrar: 'sip:operator.example' }])
        expect(await rows()).toMatchObject({ trunks: 1, dids: 1, servers: 0, registrations: 0 })
        await expect(handOver(b, 'spec-b')).rejects.toMatchObject({ code: 'NUMBER_OTHER_TENANT' })
        // Another Gateway hands over what it read before the removal.
        expect(await handOver(a, 'spec-a')).toEqual({ dispatcher: false, registrant: false, forget: [] })
        expect(await rows()).toMatchObject({ servers: 0, registrations: 0 })

        const reload = async (methods: string[]) => void asked.push(methods)
        await tablesOf(a, 'spec-a').remove(reload, ended)
        await tablesOf(a, 'spec-a').remove(reload, ended)
        expect(asked).toEqual([['ds_reload', 'reg_reload']])
        expect(waited).toHaveLength(1)
        const none = { trunks: 0, dids: 0, sites: 0, people: 0, servers: 0, registrations: 0 }
        expect(await rows()).toEqual(none)
        await handOver(a, 'spec-a')
        expect(await rows()).toEqual(none)
        expect(await count('trunks', "tenant_id = 'spec-c'")).toBe(1)
        expect(await count('registrant', "username = 'other'")).toBe(1)

        await handOver(b, 'spec-b')
        // Back, it is refused what the other one has now.
        await a.claimDomain('spec-a')
        await expect(handOver(a, 'spec-a')).rejects.toMatchObject({ code: 'NUMBER_OTHER_TENANT' })
        await expect(tablesOf(a, 'spec-a').set([{ ...trunk, defaultNumber: '+33199000300' }], [])).rejects.toMatchObject({ code: 'REGISTRATION_OTHER_TENANT' })
        expect(await count('trunks', "tenant_id = 'spec-b'")).toBe(1)
      } finally {
        await own.end()
        await pool.query('DROP SCHEMA spec_remove CASCADE')
      }
    })

    it('removes only the accounts it wrote whose holder no longer holds the extension, within a bound, never on an empty mapping', async () => {
      // A subscriber table from before the holder column, with an account written by hand; in a schema of its own:
      // the other specs use the same database at the same time.
      await pool.query('DROP SCHEMA IF EXISTS spec_holder CASCADE; CREATE SCHEMA spec_holder')
      const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1, options: '-c search_path=spec_holder' })
      await own.query("CREATE TABLE subscriber (id SERIAL PRIMARY KEY NOT NULL, username VARCHAR(64) DEFAULT '' NOT NULL, domain VARCHAR(64) DEFAULT '' NOT NULL, password VARCHAR(25) DEFAULT '' NOT NULL, ha1 VARCHAR(64) DEFAULT '' NOT NULL, ha1_sha256 VARCHAR(64) DEFAULT '' NOT NULL, ha1_sha512t256 VARCHAR(64) DEFAULT '' NOT NULL, CONSTRAINT subscriber_account_idx UNIQUE (username, domain))")
      await own.query("INSERT INTO subscriber (username, domain) VALUES ('9000', 'spec-holder')")
      const warnings: string[] = []
      const p = new SubscriberProvisioner({ pool: own, realm: 'sip.example.test', domain: 'spec-holder', logger: { warn: m => warnings.push(m) }, accountsRemoved: { min: 2, ratio: 0.25 } })
      await p.ensureSchema()
      const accounts = async () => (await own.query('SELECT username, holder FROM subscriber ORDER BY username')).rows
      for (const [extension, holder] of [['101', 'alice'], ['102', 'bob'], ['103', 'carol'], ['104', 'dan']]) await p.setSipSecret(extension!, 'pw', holder)
      // Nothing is removed on an empty mapping: a directory that answered nothing is not everybody leaving.
      expect(await p.reconcileAccounts([])).toEqual([])
      expect(warnings.pop()).toMatch(/mapping is empty, no account removed/)
      expect(await accounts()).toHaveLength(5)
      // 102 nobody holds, 103 is erin's now: carol's account goes; 9000 (written by hand) stays.
      expect(await p.reconcileAccounts([{ extension: '101', userId: 'alice' }, { extension: '103', userId: 'erin' }, { extension: '104', userId: 'dan' }])).toEqual(['102', '103'])
      expect(warnings.pop()).toBe('OpenSIPS accounts: 2 removed, no longer held (102, 103)')
      expect(await accounts()).toEqual([
        { username: '101', holder: 'alice' },
        { username: '104', holder: 'dan' },
        { username: '9000', holder: null }
      ])
      // Erin's session writes 103 for her: the next reconciliation keeps it.
      await p.setSipSecret('103', 'pw', 'erin')
      expect(await p.reconcileAccounts([{ extension: '101', userId: 'alice' }, { extension: '103', userId: 'erin' }, { extension: '104', userId: 'dan' }])).toEqual([])
      // A mapping that answered short (three accounts no longer held, more than max(2, a quarter of 3)): none removed.
      expect(await p.reconcileAccounts([{ extension: '999', userId: 'zoe' }])).toEqual([])
      expect(warnings.pop()).toBe('OpenSIPS accounts: 3 accounts no longer held, more than 2 at once: none removed (a directory that answered short?)')
      expect(await accounts()).toHaveLength(4)
      await own.end()
      await pool.query('DROP SCHEMA spec_holder CASCADE')
    })

    it('removes the accounts of the people the platform spoke of whatever their number, on an empty mapping too, and keeps the others as before', async () => {
      await pool.query('DROP SCHEMA IF EXISTS spec_known CASCADE; CREATE SCHEMA spec_known')
      const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1, options: '-c search_path=spec_known' })
      const warnings: string[] = []
      const p = new SubscriberProvisioner({ pool: own, realm: 'sip.example.test', domain: 'spec-known', logger: { warn: m => warnings.push(m) }, accountsRemoved: { min: 2, ratio: 0.25 } })
      await p.ensureSchema()
      const accounts = async () => (await own.query('SELECT username FROM subscriber ORDER BY username')).rows.map(r => r.username as string)
      try {
        // The only holder left: nobody holds an extension, and the platform said so of alice. Not of bob.
        await p.setSipSecret('101', 'pw', 'alice')
        await p.setSipSecret('102', 'pw', 'bob')
        expect(await p.reconcileAccounts([], ['alice'])).toEqual(['101'])
        expect(warnings).toEqual(['OpenSIPS accounts: 1 removed, no longer held (101)', 'OpenSIPS accounts: the mapping is empty, 1 account of people the platform said nothing of kept'])
        expect(await accounts()).toEqual(['102'])
        // Neither is known: as before, nothing on an empty mapping.
        expect(await p.reconcileAccounts([], [])).toEqual([])
        expect(await accounts()).toEqual(['102'])
        // Eleven people the platform removed, past the bound: eleven removals. Five it said nothing of, past the bound
        // too (a quarter of the 17 accounts): kept.
        const gone = Array.from({ length: 11 }, (_, i) => `2${String(i).padStart(2, '0')}`)
        for (const extension of gone) await p.setSipSecret(extension, 'pw', `known-${extension}`)
        for (const extension of ['301', '302', '303', '304']) await p.setSipSecret(extension, 'pw', `other-${extension}`)
        await p.setSipSecret('400', 'pw', 'zoe')
        warnings.length = 0
        expect(await p.reconcileAccounts([{ extension: '400', userId: 'zoe' }], gone.map(e => `known-${e}`))).toEqual(gone)
        expect(warnings.at(-1)).toBe('OpenSIPS accounts: 5 accounts no longer held, more than 4 at once: none removed (a directory that answered short?)')
        expect(await accounts()).toEqual(['102', '301', '302', '303', '304', '400'])
        // Someone the platform spoke of who holds their extension keeps their account.
        expect(await p.reconcileAccounts([{ extension: '400', userId: 'zoe' }], ['zoe'])).toEqual([])
        expect(await accounts()).toContain('400')
      } finally {
        await own.end()
        await pool.query('DROP SCHEMA spec_known CASCADE')
      }
    })

    it('adds caller, callee and dialled to an acc table OpenSIPS created without them', async () => {
      await pool.query('DROP TABLE IF EXISTS acc; CREATE TABLE acc (id SERIAL PRIMARY KEY NOT NULL, callid VARCHAR(64) DEFAULT \'\' NOT NULL, time TIMESTAMP WITHOUT TIME ZONE NOT NULL)')
      await new SubscriberProvisioner({ pool, realm: 'sip.example.test' }).ensureSchema()
      const { rows } = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'acc' AND column_name IN ('caller', 'callee', 'dialled') ORDER BY column_name")
      expect(rows.map(r => r.column_name)).toEqual(['callee', 'caller', 'dialled'])
      // Recreated whole by the next ensureSchema.
      await pool.query('DROP TABLE acc')
    })

    it('bounds each query it runs on a pool of its own: a locked table fails the write instead of holding it', async () => {
      const p = new SubscriberProvisioner({ databaseUrl: process.env.TEST_DATABASE_URL, realm: 'sip.example.test', queryTimeoutMs: 300 })
      await p.ensureSchema()
      const locker = await pool.connect()
      try {
        await locker.query('BEGIN')
        await locker.query('LOCK TABLE call_rules IN ACCESS EXCLUSIVE MODE')
        const started = Date.now()
        await expect(p.callRules({ tenantId: 'T' }).setDnd('101', {}, 'alice')).rejects.toThrow(/statement timeout|Query read timeout/)
        expect(Date.now() - started).toBeLessThan(2_000)
      } finally {
        await locker.query('ROLLBACK')
        locker.release()
        await p.close()
      }
    })
  })

  // The call rules OpenSIPS reads (ADR 0013): here, not in call-rules.spec.ts, so that no other file creates the
  // schema at the same time (two concurrent CREATE TABLE IF NOT EXISTS can collide in PostgreSQL).
  describe('CallRules on PostgreSQL', () => {
    const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 })
    afterAll(() => pool.end())
    /** The test of route[load_rules] (opensips.cfg.tpl): is the "do not disturb" of `extension` in force now? */
    const active = async (extension: string) =>
      (await pool.query("SELECT CASE WHEN dnd AND (dnd_until IS NULL OR dnd_until > now()) THEN 1 ELSE 0 END AS active FROM call_rules WHERE extension = $1", [extension])).rows[0]?.active ?? null

    it('keeps one row per extension while it holds a rule, none after', async () => {
      await pool.query('DROP TABLE IF EXISTS call_rules')
      const provisioner = new SubscriberProvisioner({ pool, realm: 'sip.example.test' })
      await provisioner.ensureSchema()
      const rules = provisioner.callRules()
      await rules.setForwarding('101', { always: '103' }, 'alice')
      await rules.setForwarding('101', { busy: '104', noAnswer: { target: '105', delaySec: 8 } }, 'alice')
      expect(await rules.getForwarding('101')).toEqual({ busy: '104', noAnswer: { target: '105', delaySec: 8 } })
      await rules.setDnd('101', { message: 'En réunion' }, 'alice')
      await rules.setForwarding('101', {}, 'alice')
      // The "do not disturb" still holds the row; lifting it removes it.
      expect((await pool.query('SELECT extension, dnd, dnd_message FROM call_rules')).rows).toEqual([{ extension: '101', dnd: true, dnd_message: 'En réunion' }])
      await rules.setDnd('101', null, 'alice')
      expect((await pool.query('SELECT extension FROM call_rules')).rows).toEqual([])
    })

    it('holds a "do not disturb" until its date on the database clock, and lifts those no one holds', async () => {
      const rules = new SubscriberProvisioner({ pool, realm: 'sip.example.test' }).callRules()
      await rules.setDnd('101', { until: new Date(Date.now() + 3_600_000).toISOString() }, 'alice')
      await rules.setDnd('102', { until: new Date(Date.now() - 1_000).toISOString() }, 'bob')
      await rules.setDnd('103', {}, 'carol')
      await rules.setForwarding('104', { always: '101' }, 'dave')
      expect([await active('101'), await active('102'), await active('103'), await active('104')]).toEqual([1, 0, 1, 0])
      // 102's is past its end: lifted even if kept.
      await rules.clearDndExcept(['102', '103'])
      expect((await pool.query('SELECT extension, dnd FROM call_rules ORDER BY extension')).rows).toEqual([
        { extension: '103', dnd: true },
        { extension: '104', dnd: false }
      ])
      await rules.clearDndExcept([])
      await rules.setForwarding('104', {}, 'dave')
      expect((await pool.query('SELECT extension FROM call_rules')).rows).toEqual([])
    })

    it("upgrades a call_rules table of its first version: its rows are nobody's, and the first reconcile drops them", async () => {
      // The table as the first version of step 4b created it (no tenant, no holders), with a forward OpenSIPS applies.
      await pool.query(`DROP TABLE IF EXISTS call_rules; CREATE TABLE call_rules (
        extension VARCHAR(64) PRIMARY KEY NOT NULL, forward_always VARCHAR(64), forward_busy VARCHAR(64), forward_noanswer VARCHAR(64),
        noanswer_delay INTEGER DEFAULT 20 NOT NULL, dnd BOOLEAN DEFAULT false NOT NULL, dnd_until TIMESTAMP WITH TIME ZONE,
        dnd_message VARCHAR(140) DEFAULT '' NOT NULL, updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL)`)
      await pool.query("INSERT INTO call_rules (extension, forward_always) VALUES ('102', '103')")
      const p = new SubscriberProvisioner({ pool, realm: 'sip.example.test' })
      await p.ensureSchema()
      expect((await pool.query('SELECT extension, tenant_id, holder, forward_always, forward_always_holder FROM call_rules')).rows).toEqual([
        { extension: '102', tenant_id: '', holder: '', forward_always: '103', forward_always_holder: null }
      ])
      const rules = p.callRules({ tenantId: 'A', holderOf: async () => 'carol' })
      expect(await rules.getForwarding('102')).toEqual({})
      await rules.reconcile([{ extension: '102', userId: 'jean' }])
      expect((await pool.query('SELECT extension FROM call_rules')).rows).toEqual([])
      await rules.setForwarding('102', { busy: '103' }, 'jean')
      expect(await rules.getForwarding('102')).toEqual({ busy: '103' })
      await pool.query('DROP TABLE call_rules')
      await p.ensureSchema()
    })

    it('makes the rules follow the person: a new holder inherits nothing, a forward to an extension that changed holder goes', async () => {
      const holders: Record<string, string> = { '101': 'alice', '102': 'bob', '103': 'carol' }
      const rules = new SubscriberProvisioner({ pool, realm: 'sip.example.test' }).callRules({ tenantId: 'A', holderOf: async e => holders[e] })
      const other = new SubscriberProvisioner({ pool, realm: 'sip.example.test' }).callRules({ tenantId: 'B' })
      await rules.setForwarding('101', { always: '103', busy: '102' }, 'alice')
      await rules.setDnd('101', { message: 'En congé' }, 'alice')
      await rules.setDnd('102', { message: 'En réunion' }, 'bob')
      await rules.setForwarding('103', { noAnswer: { target: '102', delaySec: 10 } }, 'carol')
      await other.setDnd('201', { message: 'Autre organisation' }, 'zoe')
      // 102 goes to dave, 103 to nobody: 102's row goes with Bob's "do not disturb", Alice's busy forward to 102
      // and her immediate one to 103 go; 103's own row goes.
      await rules.reconcile([{ extension: '101', userId: 'alice' }, { extension: '102', userId: 'dave' }])
      expect((await pool.query('SELECT extension, tenant_id, holder, forward_always, forward_busy, forward_noanswer, dnd, dnd_message FROM call_rules ORDER BY extension')).rows).toEqual([
        { extension: '101', tenant_id: 'A', holder: 'alice', forward_always: null, forward_busy: null, forward_noanswer: null, dnd: true, dnd_message: 'En congé' },
        { extension: '201', tenant_id: 'B', holder: 'zoe', forward_always: null, forward_busy: null, forward_noanswer: null, dnd: true, dnd_message: 'Autre organisation' }
      ])
      // Another tenant's start lifts only its own.
      await other.clearDndExcept([])
      expect((await pool.query('SELECT extension FROM call_rules ORDER BY extension')).rows).toEqual([{ extension: '101' }])
      // A new holder writing a rule before any reconcile does not take over the previous one's.
      await rules.setForwarding('101', { busy: '102' }, 'erin')
      expect((await pool.query('SELECT holder, dnd, dnd_message, forward_busy FROM call_rules')).rows).toEqual([{ holder: 'erin', dnd: false, dnd_message: '', forward_busy: '102' }])
      await rules.setDnd('101', {}, 'frank')
      expect((await pool.query('SELECT holder, dnd, forward_busy FROM call_rules')).rows).toEqual([{ holder: 'frank', dnd: true, forward_busy: null }])
      await rules.reconcile([])
      expect((await pool.query('SELECT extension FROM call_rules')).rows).toEqual([])
    })
  })
}
