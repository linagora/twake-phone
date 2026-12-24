import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CallFlows } from './call-flows.js'
import { CallGroups } from './call-groups.js'
import { CallRules } from './call-rules.js'
import { PushTargets } from './push-targets.js'
import { SubscriberProvisioner } from './subscriber.js'
import { TrunkTables } from './trunks.js'
import { VoicemailBoxes } from './voicemail-boxes.js'
import { WazoLines } from './wazo-lines.js'

// ADR 0036: one OpenSIPS database serves every organisation. Extension 101 of two organisations are two extensions:
// each tenant's rows of the same extension (or number) live side by side, and what one tenant writes or removes
// never touches the other's.

/** The tables as the Gateway created them before ADR 0036 (keyed by extension, or number, alone): an existing database. */
const BEFORE_ADR_0036 = `
CREATE TABLE call_rules (
    extension VARCHAR(64) PRIMARY KEY NOT NULL, tenant_id TEXT DEFAULT '' NOT NULL, holder TEXT DEFAULT '' NOT NULL,
    forward_always VARCHAR(64), forward_always_holder TEXT, forward_busy VARCHAR(64), forward_busy_holder TEXT,
    forward_noanswer VARCHAR(64), forward_noanswer_holder TEXT, noanswer_delay INTEGER DEFAULT 20 NOT NULL,
    dnd BOOLEAN DEFAULT false NOT NULL, dnd_until TIMESTAMP WITH TIME ZONE, dnd_message VARCHAR(140) DEFAULT '' NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL);
CREATE TABLE call_groups (
    number VARCHAR(64) PRIMARY KEY NOT NULL, tenant_id TEXT DEFAULT '' NOT NULL, name VARCHAR(64) DEFAULT '' NOT NULL,
    members VARCHAR(64)[] DEFAULT '{}' NOT NULL, updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL);
CREATE TABLE display_names (
    extension VARCHAR(64) PRIMARY KEY NOT NULL, tenant_id TEXT DEFAULT '' NOT NULL, display_name VARCHAR(64) DEFAULT '' NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL);
CREATE TABLE push_targets (
    extension VARCHAR(64) PRIMARY KEY NOT NULL, tenant_id TEXT DEFAULT '' NOT NULL, holder TEXT DEFAULT '' NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, alive_until TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL);
CREATE TABLE voicemail_boxes (
    extension VARCHAR(64) PRIMARY KEY NOT NULL, tenant_id TEXT DEFAULT '' NOT NULL, mailbox VARCHAR(128) NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL);
CREATE TABLE wazo_lines (
    extension VARCHAR(64) PRIMARY KEY NOT NULL, tenant_id TEXT DEFAULT '' NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL);
CREATE TABLE call_flows (
    number VARCHAR(64) PRIMARY KEY NOT NULL, tenant_id TEXT DEFAULT '' NOT NULL, route TEXT NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL);
CREATE TABLE trunks (
    id VARCHAR(32) PRIMARY KEY NOT NULL, tenant_id TEXT DEFAULT '' NOT NULL, setid INTEGER NOT NULL UNIQUE, position INTEGER DEFAULT 0 NOT NULL,
    domain VARCHAR(128) NOT NULL, number_format VARCHAR(16) DEFAULT 'e164' NOT NULL, assert_identity SMALLINT DEFAULT 0 NOT NULL,
    auth_username VARCHAR(64) DEFAULT '' NOT NULL, auth_password VARCHAR(64) DEFAULT '' NOT NULL, auth_realm VARCHAR(128) DEFAULT '' NOT NULL,
    codec_flags VARCHAR(255) DEFAULT '' NOT NULL, default_number VARCHAR(16) NOT NULL, reg_aor VARCHAR(255) DEFAULT '' NOT NULL);
CREATE TABLE dids (
    id VARCHAR(64) PRIMARY KEY NOT NULL, tenant_id TEXT DEFAULT '' NOT NULL, trunk_id VARCHAR(32) NOT NULL,
    first_number VARCHAR(16) NOT NULL, last_number VARCHAR(16) NOT NULL, target VARCHAR(64) DEFAULT '' NOT NULL, suffix_digits SMALLINT DEFAULT 0 NOT NULL);
`

/** The Gateway's view of one tenant, on `pool`. */
const tenant = (pool: pg.Pool, ready: () => Promise<void>, tenantId: string) => ({
  rules: new CallRules({ pool, ready, tenantId }),
  groups: new CallGroups({ pool, ready, tenantId }),
  pushes: new PushTargets({ pool, ready, tenantId }),
  boxes: new VoicemailBoxes({ pool, ready, tenantId }),
  lines: new WazoLines({ pool, ready, tenantId }),
  flows: new CallFlows({ pool, ready, tenantId })
})

if (process.env.TEST_DATABASE_URL) {
  describe('one extension in two organisations, on one OpenSIPS database (ADR 0036)', () => {
    const schema = 'spec_tenant_keys'
    const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4, options: `-c search_path=${schema}` })
    const ready = async () => {
      await pool.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`)
      await new SubscriberProvisioner({ pool, realm: 'sip.example.test' }).ensureSchema()
    }
    beforeAll(async () => {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await ready()
    })
    afterAll(async () => {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await pool.end()
    })
    const a = tenant(pool, ready, 'spec-A')
    const b = tenant(pool, ready, 'spec-B')

    it('an extension has its own forwards and "do not disturb" in each organisation, each changed and removed alone', async () => {
      await a.rules.setForwarding('101', { always: '102' }, 'alice')
      await b.rules.setForwarding('101', { busy: '103' }, 'bruno')
      expect(await a.rules.getForwarding('101')).toEqual({ always: '102' })
      expect(await b.rules.getForwarding('101')).toEqual({ busy: '103' })
      await b.rules.setDnd('101', { message: 'En réunion' }, 'bruno')
      expect(await a.rules.getForwarding('101')).toEqual({ always: '102' })
      expect((await pool.query("SELECT tenant_id, dnd FROM call_rules WHERE extension = '101' ORDER BY tenant_id")).rows).toEqual([
        { tenant_id: 'spec-A', dnd: false },
        { tenant_id: 'spec-B', dnd: true }
      ])
      // A removes its forwards: its row goes, B's stays.
      await a.rules.setForwarding('101', {}, 'alice')
      expect(await a.rules.getForwarding('101')).toEqual({})
      expect(await b.rules.getForwarding('101')).toEqual({ busy: '103' })
      await b.rules.reconcile([])
      expect((await pool.query("SELECT 1 FROM call_rules WHERE extension = '101'")).rowCount).toBe(0)
    })

    it('a ring group number exists in each organisation, each replaced and deleted alone', async () => {
      await a.groups.set({ number: '200', name: 'Accueil', members: ['101', '102'] }, 'create')
      await b.groups.set({ number: '200', name: 'Support', members: ['101'] }, 'create')
      await b.groups.set({ number: '200', name: 'Support', members: ['103'] }, 'replace')
      expect(await a.groups.list()).toEqual([{ number: '200', name: 'Accueil', members: ['101', '102'] }])
      expect(await b.groups.list()).toEqual([{ number: '200', name: 'Support', members: ['103'] }])
      // A group the tenant has already: still refused as such.
      await expect(a.groups.set({ number: '200', name: 'Autre', members: ['101'] }, 'create')).rejects.toMatchObject({ statusCode: 409, code: 'GROUP_EXISTS' })
      expect(await a.groups.delete('200')).toBe(true)
      expect(await b.groups.list()).toEqual([{ number: '200', name: 'Support', members: ['103'] }])
      expect(await b.groups.delete('200')).toBe(true)
    })

    it('an extension has its directory name in each organisation, each replaced and removed alone', async () => {
      await a.groups.reconcile([{ extension: '101', displayName: 'Alice Martin' }])
      await b.groups.reconcile([{ extension: '101', displayName: 'Bruno Petit' }])
      const names = async () => (await pool.query("SELECT tenant_id, display_name FROM display_names WHERE extension = '101' ORDER BY tenant_id")).rows
      expect(await names()).toEqual([
        { tenant_id: 'spec-A', display_name: 'Alice Martin' },
        { tenant_id: 'spec-B', display_name: 'Bruno Petit' }
      ])
      await a.groups.reconcile([{ extension: '101', displayName: 'Alice Durand' }])
      await b.groups.reconcile([])
      expect(await names()).toEqual([{ tenant_id: 'spec-A', display_name: 'Alice Durand' }])
      await a.groups.reconcile([])
    })

    it('an extension can be woken in each organisation, for its own holder, each removed alone', async () => {
      await a.pushes.set([{ extension: '101', userId: 'alice' }])
      await b.pushes.set([{ extension: '101', userId: 'bruno' }])
      expect(await a.pushes.list()).toEqual([{ extension: '101', userId: 'alice' }])
      expect(await b.pushes.list()).toEqual([{ extension: '101', userId: 'bruno' }])
      await b.pushes.setOne({ extension: '101', userId: 'bruno' }, false)
      expect(await a.pushes.list()).toEqual([{ extension: '101', userId: 'alice' }])
      await a.pushes.set([])
    })

    it("an extension has its mailbox in each organisation, each withdrawn alone", async () => {
      await a.boxes.set([{ extension: '101', mailbox: '101@ctx-a' }])
      await b.boxes.set([{ extension: '101', mailbox: '101@ctx-b' }])
      expect(await a.boxes.list()).toEqual([{ extension: '101', mailbox: '101@ctx-a' }])
      expect(await b.boxes.list()).toEqual([{ extension: '101', mailbox: '101@ctx-b' }])
      await b.boxes.withdraw(['101'])
      expect(await a.boxes.list()).toEqual([{ extension: '101', mailbox: '101@ctx-a' }])
      expect(await b.boxes.list()).toEqual([])
      await a.boxes.set([])
    })

    it('an extension has its Wazo line in each organisation, each removed alone', async () => {
      await a.lines.set(['101'])
      await b.lines.set(['101'])
      expect(await a.lines.list()).toEqual(['101'])
      expect(await b.lines.list()).toEqual(['101'])
      await a.lines.set([])
      expect(await b.lines.list()).toEqual(['101'])
      await b.lines.set([])
    })

    it('a call flow number exists in each organisation, each routed and removed alone', async () => {
      expect(await a.flows.set([{ number: '800', route: 'queue|g1|90' }])).toEqual({ skipped: [] })
      expect(await b.flows.set([{ number: '800', route: 'seq|g2|10' }])).toEqual({ skipped: [] })
      expect(await a.flows.list()).toEqual([{ number: '800', route: 'queue|g1|90' }])
      expect(await b.flows.list()).toEqual([{ number: '800', route: 'seq|g2|10' }])
      await b.flows.set([])
      expect(await a.flows.list()).toEqual([{ number: '800', route: 'queue|g1|90' }])
      await a.flows.set([])
    })

    it("creates a group on a number that is an account of another organisation's domain only, never on one of its own", async () => {
      const accountsA = new SubscriberProvisioner({ pool, realm: 'a.example.test', domain: 'a.example.test' })
      const accountsB = new SubscriberProvisioner({ pool, realm: 'b.example.test', domain: 'b.example.test' })
      await accountsB.setSipSecret('1001', 'secret-b', 'bruno')
      await accountsA.setSipSecret('1002', 'secret-a', 'alice')
      const groupsA = accountsA.callGroups({ ready, tenantId: 'spec-A' })
      try {
        await groupsA.set({ number: '1001', name: 'Accueil', members: ['101'] }, 'create')
        expect(await groupsA.list()).toEqual([{ number: '1001', name: 'Accueil', members: ['101'] }])
        await expect(groupsA.set({ number: '1002', name: 'Accueil', members: ['101'] }, 'create')).rejects.toMatchObject({ statusCode: 409, code: 'GROUP_NUMBER_TAKEN' })
      } finally {
        await groupsA.delete('1001')
        await accountsB.removeSipSecret('1001')
        await accountsA.removeSipSecret('1002')
      }
    })

    it('maps each SIP domain to one organisation only (sip_domains, keyed by domain)', async () => {
      await pool.query("INSERT INTO sip_domains (domain, tenant_id) VALUES ('a.example.test', 'spec-A')")
      await expect(pool.query("INSERT INTO sip_domains (domain, tenant_id) VALUES ('a.example.test', 'spec-B')")).rejects.toMatchObject({ code: '23505' })
      await pool.query("DELETE FROM sip_domains WHERE domain = 'a.example.test'")
    })
  })

  describe('an OpenSIPS database from before ADR 0036, once the Gateway starts on it', () => {
    const schema = 'spec_tenant_keys_before'
    const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4, options: `-c search_path=${schema}` })
    const ready = async () => {
      await new SubscriberProvisioner({ pool, realm: 'sip.example.test' }).ensureSchema()
    }
    beforeAll(async () => {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await pool.query(`CREATE SCHEMA ${schema}`)
      await pool.query(BEFORE_ADR_0036)
      await pool.query(`
        INSERT INTO call_rules (extension, tenant_id, holder, forward_always, forward_always_holder) VALUES ('101', 'spec-A', 'alice', '102', 'bob');
        INSERT INTO call_groups (number, tenant_id, name, members) VALUES ('200', 'spec-A', 'Accueil', '{101,102}');
        INSERT INTO display_names (extension, tenant_id, display_name) VALUES ('101', 'spec-A', 'Alice Martin');
        INSERT INTO push_targets (extension, tenant_id, holder) VALUES ('101', 'spec-A', 'alice');
        INSERT INTO voicemail_boxes (extension, tenant_id, mailbox) VALUES ('101', 'spec-A', '101@ctx-a');
        INSERT INTO wazo_lines (extension, tenant_id) VALUES ('101', 'spec-A');
        INSERT INTO call_flows (number, tenant_id, route) VALUES ('800', 'spec-A', 'queue|g1|90');
        INSERT INTO trunks (id, tenant_id, setid, domain, default_number) VALUES ('operator', 'spec-A', 1, 'sip.operator.example', '+33199000100');
        INSERT INTO dids (id, tenant_id, trunk_id, first_number, last_number, target) VALUES ('d1', 'spec-A', 'operator', '+33199000101', '+33199000101', '101');
      `)
      // Twice: a second start finds the tables already as they should be.
      await ready()
      await ready()
    })
    afterAll(async () => {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await pool.end()
    })
    const a = tenant(pool, ready, 'spec-A')
    const b = tenant(pool, ready, 'spec-B')

    it('keeps the rows the organisation had, as they were', async () => {
      expect(await a.rules.getForwarding('101')).toEqual({ always: '102' })
      expect(await a.groups.list()).toEqual([{ number: '200', name: 'Accueil', members: ['101', '102'] }])
      expect((await pool.query("SELECT tenant_id, display_name FROM display_names WHERE extension = '101'")).rows).toEqual([{ tenant_id: 'spec-A', display_name: 'Alice Martin' }])
      expect(await a.pushes.list()).toEqual([{ extension: '101', userId: 'alice' }])
      expect(await a.boxes.list()).toEqual([{ extension: '101', mailbox: '101@ctx-a' }])
      expect(await a.lines.list()).toEqual(['101'])
      expect(await a.flows.list()).toEqual([{ number: '800', route: 'queue|g1|90' }])
    })

    it('lets a second organisation name its trunk and direct numbers as the first one did', async () => {
      const trunks = new TrunkTables({ pool, ready, tenantId: 'spec-B' })
      await trunks.set([{ id: 'operator', auth: 'ip', domain: 'sip.operator.example', codecs: ['PCMA'], numberFormat: 'e164', defaultNumber: '+33199000900' }], [{ id: 'd1', trunkId: 'operator', first: '+33199000901', last: '+33199000901', target: '101' }])
      expect((await pool.query('SELECT tenant_id, id, setid FROM trunks ORDER BY tenant_id')).rows).toEqual([
        { tenant_id: 'spec-A', id: 'operator', setid: 1 },
        { tenant_id: 'spec-B', id: 'operator', setid: 2 }
      ])
      expect((await pool.query("SELECT tenant_id, first_number FROM dids WHERE id = 'd1' ORDER BY tenant_id")).rows).toEqual([
        { tenant_id: 'spec-A', first_number: '+33199000101' },
        { tenant_id: 'spec-B', first_number: '+33199000901' }
      ])
    })

    it("lets a second organisation have the same extensions and numbers, without touching the first one's", async () => {
      await b.rules.setForwarding('101', { busy: '103' }, 'bruno')
      await b.groups.set({ number: '200', name: 'Support', members: ['103'] }, 'create')
      await b.groups.reconcile([{ extension: '101', displayName: 'Bruno Petit' }])
      await b.pushes.set([{ extension: '101', userId: 'bruno' }])
      await b.boxes.set([{ extension: '101', mailbox: '101@ctx-b' }])
      await b.lines.set(['101'])
      await b.flows.set([{ number: '800', route: 'seq|g2|10' }])
      expect(await b.rules.getForwarding('101')).toEqual({ busy: '103' })
      expect(await b.groups.list()).toEqual([{ number: '200', name: 'Support', members: ['103'] }])
      expect(await b.pushes.list()).toEqual([{ extension: '101', userId: 'bruno' }])
      expect(await b.boxes.list()).toEqual([{ extension: '101', mailbox: '101@ctx-b' }])
      expect(await b.lines.list()).toEqual(['101'])
      expect(await b.flows.list()).toEqual([{ number: '800', route: 'seq|g2|10' }])
      expect(await a.rules.getForwarding('101')).toEqual({ always: '102' })
      expect(await a.groups.list()).toEqual([{ number: '200', name: 'Accueil', members: ['101', '102'] }])
      expect((await pool.query("SELECT tenant_id, display_name FROM display_names WHERE extension = '101' ORDER BY tenant_id")).rows).toEqual([
        { tenant_id: 'spec-A', display_name: 'Alice Martin' },
        { tenant_id: 'spec-B', display_name: 'Bruno Petit' }
      ])
      expect(await a.pushes.list()).toEqual([{ extension: '101', userId: 'alice' }])
      expect(await a.boxes.list()).toEqual([{ extension: '101', mailbox: '101@ctx-a' }])
      expect(await a.lines.list()).toEqual(['101'])
      expect(await a.flows.list()).toEqual([{ number: '800', route: 'queue|g1|90' }])
    })
  })
}
