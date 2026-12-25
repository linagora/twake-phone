import { createHash } from 'node:crypto'
import pg from 'pg'
import type { SecretProvisioner } from '@twake/telephony-provider-sdk'
import { CALL_GROUPS_SCHEMA, CallGroups, DISPLAY_NAMES_SCHEMA, type CallGroupsOptions } from './call-groups.js'
import { CALL_RULES_SCHEMA, CallRules, type CallRulesOptions } from './call-rules.js'
import { PUSH_TARGETS_SCHEMA, PushTargets, type PushTargetsOptions } from './push-targets.js'
import { DialOutGrants, type DialOutGrantsOptions } from './dial-out-grants.js'
import type { TrunkRegistration } from './events.js'
import { ACC_EXTERNAL_SQL, OutboundTables, type OutboundTablesOptions } from './outbound.js'
import { TRUNK_SCHEMA, TrunkTables, type TrunkTablesOptions } from './trunks.js'
import { VOICEMAIL_BOXES_SCHEMA, VoicemailBoxes, type VoicemailBoxesOptions } from './voicemail-boxes.js'
import { WAZO_LINES_SCHEMA, WazoLines, type WazoLinesOptions } from './wazo-lines.js'
import { CALL_FLOWS_SCHEMA, CallFlows, type CallFlowsOptions } from './call-flows.js'

// Everything about OpenSIPS's `subscriber` table (module auth_db) lives here: the Gateway only sees a SecretProvisioner.

/** Table version OpenSIPS 3.6 expects in its `version` table for `subscriber` (scripts/postgres/auth_db-create.sql). */
export const SUBSCRIBER_TABLE_VERSION = 8
/** Same for the `acc` and `missed_calls` tables of the acc module (scripts/postgres/acc-create.sql). */
export const ACC_TABLE_VERSION = 7
export const MISSED_CALLS_TABLE_VERSION = 5

const hex = (algorithm: string, input: string) => createHash(algorithm).update(input).digest('hex')

/**
 * The digest hashes auth_db compares against (RFC 7616): HA1 = H(username:realm:password) for MD5 and SHA-256,
 * SHA-512/256 truncated. The secret itself is never written: a database dump gives no SIP password away.
 */
export const digestHashes = (username: string, realm: string, secret: string) => {
  const a1 = `${username}:${realm}:${secret}`
  return { ha1: hex('md5', a1), ha1Sha256: hex('sha256', a1), ha1Sha512t256: hex('sha512-256', a1) }
}

/**
 * Which organisation each SIP domain is (ADR 0036): OpenSIPS reads the tenant of a request from the domain it is for,
 * and refuses a domain it does not find. Written by the Gateway from each tenant's stored provider configuration
 * (`SubscriberProvisioner.claimDomain`); a domain is one tenant's only (the key).
 */
export const SIP_DOMAINS_SCHEMA = `
CREATE TABLE IF NOT EXISTS sip_domains (
    domain VARCHAR(253) PRIMARY KEY NOT NULL,
    tenant_id TEXT NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL
);
`

/**
 * The tables keyed by (tenant, extension, number or id) since ADR 0036, and that key's column besides `tenant_id`. A
 * database from before keys them by that column alone, `tenant_id` defaulting to '': TENANT_KEYS_SQL moves
 * the primary key and drops the default, once (a table already keyed so is only read in the catalog). Each row keeps
 * its tenant.
 */
export const TENANT_KEYED_TABLES = [
  ['call_rules', 'extension'],
  ['call_groups', 'number'],
  ['display_names', 'extension'],
  ['push_targets', 'extension'],
  ['voicemail_boxes', 'extension'],
  ['wazo_lines', 'extension'],
  ['call_flows', 'number'],
  ['trunks', 'id'],
  ['dids', 'id']
] as const

/** How many of TENANT_KEYED_TABLES ($1) exist without that key, or with the old default of `tenant_id`. */
const TENANT_KEYS_MISSING = `SELECT count(*)::int AS n FROM unnest($1::text[]) AS t(tab) WHERE to_regclass(t.tab) IS NOT NULL AND (
  NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey) WHERE c.conrelid = to_regclass(t.tab) AND c.contype = 'p' AND a.attname = 'tenant_id')
  OR EXISTS (SELECT 1 FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum WHERE d.adrelid = to_regclass(t.tab) AND a.attname = 'tenant_id'))`

export const TENANT_KEYS_SQL = `DO $twake$
DECLARE
  k RECORD;
  pk TEXT;
BEGIN
  FOR k IN SELECT * FROM (VALUES ${TENANT_KEYED_TABLES.map(([t, c]) => `('${t}', '${c}')`).join(', ')}) AS v(tab, col) LOOP
    CONTINUE WHEN to_regclass(k.tab) IS NULL;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey) WHERE c.conrelid = to_regclass(k.tab) AND c.contype = 'p' AND a.attname = 'tenant_id') THEN
      pk := NULL;
      SELECT c.conname INTO pk FROM pg_constraint c WHERE c.conrelid = to_regclass(k.tab) AND c.contype = 'p';
      IF pk IS NOT NULL THEN
        EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', k.tab, pk);
      END IF;
      EXECUTE format('ALTER TABLE %I ADD PRIMARY KEY (tenant_id, %I)', k.tab, k.col);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum WHERE d.adrelid = to_regclass(k.tab) AND a.attname = 'tenant_id') THEN
      EXECUTE format('ALTER TABLE %I ALTER COLUMN tenant_id DROP DEFAULT', k.tab);
    END IF;
  END LOOP;
END
$twake$;
`

/**
 * The schema OpenSIPS 3.6 ships for PostgreSQL (`subscriber` of auth_db; `acc` and `missed_calls` of acc, the
 * CDRs, with the caller, the extension the call reached and the one dialled as extra columns), plus the rows of the
 * `version` table it checks at startup, and our own tables, read by the script through sqlops (no version row,
 * OpenSIPS does not check them): `call_rules` (forwards and "do not disturb"), `call_groups` (simultaneous ring
 * groups), `display_names` (the directory name of each extension) and `push_targets` (the extensions whose holder has
 * a browser to wake for a call, step 5), and those of the trunks (trunks.ts, step 6: our `trunks` and `dids`, the
 * tables of OpenSIPS's `dispatcher`, `dialplan` and `uac_registrant`, and the numbering plan). `subscriber` has one
 * column OpenSIPS does not read, `holder`: who the Gateway wrote the account for (NULL for a row it did not write). Tables created beforehand (by OpenSIPS's own scripts,
 * or by an earlier version of this schema) lack columns (EXTRA_COLUMNS): `ensureSchema()` adds those that are
 * missing, or every CDR insert, or every write of the rules, would fail.
 */
export const SUBSCRIBER_SCHEMA = `
CREATE TABLE IF NOT EXISTS version (
    table_name VARCHAR(32) NOT NULL,
    table_version INTEGER DEFAULT 0 NOT NULL,
    CONSTRAINT version_t_name_idx UNIQUE (table_name)
);
CREATE TABLE IF NOT EXISTS subscriber (
    id SERIAL PRIMARY KEY NOT NULL,
    username VARCHAR(64) DEFAULT '' NOT NULL,
    domain VARCHAR(64) DEFAULT '' NOT NULL,
    password VARCHAR(25) DEFAULT '' NOT NULL,
    ha1 VARCHAR(64) DEFAULT '' NOT NULL,
    ha1_sha256 VARCHAR(64) DEFAULT '' NOT NULL,
    ha1_sha512t256 VARCHAR(64) DEFAULT '' NOT NULL,
    holder TEXT,
    CONSTRAINT subscriber_account_idx UNIQUE (username, domain)
);
CREATE INDEX IF NOT EXISTS subscriber_username_idx ON subscriber (username);
CREATE INDEX IF NOT EXISTS subscriber_domain_idx ON subscriber (domain);
INSERT INTO version (table_name, table_version) VALUES ('subscriber', ${SUBSCRIBER_TABLE_VERSION})
  ON CONFLICT (table_name) DO NOTHING;

CREATE TABLE IF NOT EXISTS acc (
    id SERIAL PRIMARY KEY NOT NULL,
    method VARCHAR(16) DEFAULT '' NOT NULL,
    from_tag VARCHAR(64) DEFAULT '' NOT NULL,
    to_tag VARCHAR(64) DEFAULT '' NOT NULL,
    callid VARCHAR(64) DEFAULT '' NOT NULL,
    sip_code VARCHAR(3) DEFAULT '' NOT NULL,
    sip_reason VARCHAR(32) DEFAULT '' NOT NULL,
    time TIMESTAMP WITHOUT TIME ZONE NOT NULL,
    duration INTEGER DEFAULT 0 NOT NULL,
    ms_duration INTEGER DEFAULT 0 NOT NULL,
    setuptime INTEGER DEFAULT 0 NOT NULL,
    created TIMESTAMP WITHOUT TIME ZONE DEFAULT NULL,
    caller VARCHAR(64) DEFAULT '' NOT NULL,
    callee VARCHAR(64) DEFAULT '' NOT NULL,
    dialled VARCHAR(64) DEFAULT '' NOT NULL,
    via VARCHAR(16) DEFAULT '' NOT NULL,
    tenant_id TEXT DEFAULT '' NOT NULL
);
CREATE INDEX IF NOT EXISTS acc_callid_idx ON acc (callid);
CREATE TABLE IF NOT EXISTS missed_calls (
    id SERIAL PRIMARY KEY NOT NULL,
    method VARCHAR(16) DEFAULT '' NOT NULL,
    from_tag VARCHAR(64) DEFAULT '' NOT NULL,
    to_tag VARCHAR(64) DEFAULT '' NOT NULL,
    callid VARCHAR(64) DEFAULT '' NOT NULL,
    sip_code VARCHAR(3) DEFAULT '' NOT NULL,
    sip_reason VARCHAR(32) DEFAULT '' NOT NULL,
    time TIMESTAMP WITHOUT TIME ZONE NOT NULL,
    setuptime INTEGER DEFAULT 0 NOT NULL,
    created TIMESTAMP WITHOUT TIME ZONE DEFAULT NULL,
    caller VARCHAR(64) DEFAULT '' NOT NULL,
    callee VARCHAR(64) DEFAULT '' NOT NULL,
    dialled VARCHAR(64) DEFAULT '' NOT NULL,
    via VARCHAR(16) DEFAULT '' NOT NULL,
    tenant_id TEXT DEFAULT '' NOT NULL
);
CREATE INDEX IF NOT EXISTS missed_calls_callid_idx ON missed_calls (callid);
INSERT INTO version (table_name, table_version) VALUES ('acc', ${ACC_TABLE_VERSION}), ('missed_calls', ${MISSED_CALLS_TABLE_VERSION})
  ON CONFLICT (table_name) DO NOTHING;
${SIP_DOMAINS_SCHEMA}${CALL_RULES_SCHEMA}${CALL_GROUPS_SCHEMA}${DISPLAY_NAMES_SCHEMA}${PUSH_TARGETS_SCHEMA}${TRUNK_SCHEMA}${VOICEMAIL_BOXES_SCHEMA}${WAZO_LINES_SCHEMA}${CALL_FLOWS_SCHEMA}`

const ACC_EXTRA = "VARCHAR(64) DEFAULT '' NOT NULL"
/**
 * The columns an existing table may lack: those of `acc` and `missed_calls` that OpenSIPS's own scripts do not create
 * (the acc extras of opensips.cfg.tpl), those `call_rules` gained after its first version (the holders; an older
 * row gets an empty tenant, and the first reconcile drops it), the holder of a `subscriber` row (an older row has
 * none: it is never removed, until the session of its holder writes it again), the life of a `push_targets` row
 * (step 5 first wrote it without: an older row is not alive until the Gateway keeps it so), the `via` of a CDR
 * (step 8: "meet" for a call a room placed) and its `tenant_id` (ADR 0036: whose call it is; '' before).
 */
export const EXTRA_COLUMNS = [
  ['subscriber', 'holder', 'TEXT'],
  ['acc', 'caller', ACC_EXTRA],
  ['acc', 'callee', ACC_EXTRA],
  ['acc', 'dialled', ACC_EXTRA],
  ['acc', 'external', ACC_EXTRA],
  ['missed_calls', 'caller', ACC_EXTRA],
  ['missed_calls', 'callee', ACC_EXTRA],
  ['missed_calls', 'dialled', ACC_EXTRA],
  ['missed_calls', 'external', ACC_EXTRA],
  ['acc', 'via', "VARCHAR(16) DEFAULT '' NOT NULL"],
  ['missed_calls', 'via', "VARCHAR(16) DEFAULT '' NOT NULL"],
  ['acc', 'tenant_id', "TEXT DEFAULT '' NOT NULL"],
  ['missed_calls', 'tenant_id', "TEXT DEFAULT '' NOT NULL"],
  ['call_rules', 'tenant_id', "TEXT DEFAULT '' NOT NULL"],
  ['call_rules', 'holder', "TEXT DEFAULT '' NOT NULL"],
  ['call_rules', 'forward_always_holder', 'TEXT'],
  ['call_rules', 'forward_busy_holder', 'TEXT'],
  ['call_rules', 'forward_noanswer_holder', 'TEXT'],
  ['push_targets', 'alive_until', 'TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL']
] as const

const addColumn = ([table, column, definition]: (typeof EXTRA_COLUMNS)[number]) => `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${definition};`

/**
 * docker/opensips/subscriber.sql: the schema then the extra columns, plainly (it runs once, when the Compose stack
 * creates the database, as its owner).
 */
export const SUBSCRIBER_SQL = `${SUBSCRIBER_SCHEMA.trimEnd()}\n${EXTRA_COLUMNS.map(addColumn).join('\n')}\n${TENANT_KEYS_SQL}${ACC_EXTERNAL_SQL}`

/** How long adding a missing column may wait for its lock (an acc table busy with CDR inserts) before giving up. */
const ALTER_LOCK_TIMEOUT = '2s'
/**
 * The bound of each query of the Gateway to this database, and of opening a connection to it: a lock, a slow or
 * unreachable database fails the write after that long instead of holding the tenant's writes behind it.
 */
export const DEFAULT_QUERY_TIMEOUT_MS = 5_000

/**
 * The bound of a reconciliation of the accounts: it removes at most max(ACCOUNTS_REMOVED_MIN, a quarter of the
 * accounts the Gateway wrote) at once. More is taken for a directory that answered short (a filter, a page lost),
 * not for people who left: nothing is removed, and it is logged.
 */
export const ACCOUNTS_REMOVED_MIN = 10
export const ACCOUNTS_REMOVED_RATIO = 0.25

/** What the provisioner needs to run queries: a pg Pool, or anything with the same `query` (and `connect`). */
export interface Queryable {
  query(text: string, values?: unknown[]): Promise<unknown>
  /** A connection of its own, for a transaction (a pg Pool has it). */
  connect?(): Promise<{ query(text: string, values?: unknown[]): Promise<unknown>; release(): void }>
}

export interface SubscriberProvisionerOptions {
  /** The database OpenSIPS's auth_db reads (`db_url` of the module). May be the Gateway's own database. */
  databaseUrl?: string
  /** An existing pool, for tests or to share the Gateway's. Wins over `databaseUrl`. */
  pool?: Queryable
  /** Digest realm, the SIP domain the softphone registers with: the hashes depend on it. */
  realm: string
  /** `domain` column value: the SIP domain of the tenant's accounts (auth_db and usrloc run with use_domain 1, ADR 0036). The realm when absent. */
  domain?: string
  logger?: { warn(message: string): void }
  /** Bound of each query and of each connection of the pool it opens (not of a `pool` given). */
  queryTimeoutMs?: number
  /** The bound of a reconciliation of the accounts (ACCOUNTS_REMOVED_MIN and ACCOUNTS_REMOVED_RATIO by default). */
  accountsRemoved?: { min: number; ratio: number }
}

/**
 * Keeps one `subscriber` row per extension, with the digest hashes of the secret the Gateway generated.
 * `ensureSchema()` creates the tables when OpenSIPS and the Gateway share a fresh database (dev, CI).
 */
export class SubscriberProvisioner implements SecretProvisioner {
  private readonly pool: Queryable
  private readonly owned: pg.Pool | undefined
  private readonly realm: string
  private readonly domain: string
  private readonly log: { warn(message: string): void }
  private readonly removedBound: { min: number; ratio: number }
  /** Whether `subscriber` has its `holder` column (one that could not be added: accounts written without, none removed). */
  private holderColumn = true
  /** What is wrong with OpenSIPS's tables (schemaProblem). */
  private problem: string | undefined

  constructor(opts: SubscriberProvisionerOptions) {
    if (!opts.realm) throw new Error('SubscriberProvisioner needs the SIP realm')
    if (!opts.pool && !opts.databaseUrl) throw new Error('SubscriberProvisioner needs a database')
    const timeout = opts.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS
    this.owned = opts.pool
      ? undefined
      : new pg.Pool({
          connectionString: opts.databaseUrl,
          max: 2,
          connectionTimeoutMillis: timeout,
          // The server cancels the query; the client gives up a little later if the server does not answer at all.
          statement_timeout: timeout,
          query_timeout: timeout + 1_000
        })
    this.pool = opts.pool ?? this.owned!
    this.realm = opts.realm
    this.domain = opts.domain ?? opts.realm
    this.log = opts.logger ?? console
    // An idle connection closed by Postgres is emitted on the pool: without a listener it ends the process. The pool reconnects on the next query.
    this.owned?.on('error', err => this.log.warn(`postgres closed an idle connection, the pool reconnects on the next query: ${err.message}`))
    // The same for a connection in use, which the pool does not listen to. Nothing to log: its queries reject.
    this.owned?.on('connect', client => void client.on('error', () => undefined))
    this.removedBound = opts.accountsRemoved ?? { min: ACCOUNTS_REMOVED_MIN, ratio: ACCOUNTS_REMOVED_RATIO }
  }

  /**
   * Creates the tables when missing; refuses a table of another version (OpenSIPS owns those rows). Adds the extra
   * columns only where they lack (ALTER TABLE needs to own the table and takes an exclusive lock: not at each
   * start); one that cannot be added is logged, the SIP secrets are still provisioned.
   */
  async ensureSchema() {
    await this.pool.query(SUBSCRIBER_SCHEMA)
    const { rows: present } = (await this.pool.query(
      'SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ANY($1) AND column_name = ANY($2)',
      [[...new Set(EXTRA_COLUMNS.map(c => c[0]))], [...new Set(EXTRA_COLUMNS.map(c => c[1]))]]
    )) as { rows: { table_name: string; column_name: string }[] }
    const missing = EXTRA_COLUMNS.filter(([table, column]) => !present.some(r => r.table_name === table && r.column_name === column))
    this.holderColumn = !missing.some(([table, column]) => table === 'subscriber' && column === 'holder')
    if (missing.length) {
      const added = await this.addColumns(missing).then(
        () => true,
        err => {
          this.log.warn(`OpenSIPS tables: could not add ${missing.map(([t, c]) => `${t}.${c}`).join(', ')} (${err instanceof Error ? err.message : String(err)}); CDRs, call rules, the removal of accounts no longer held or the wake of a browser will not be written until they exist`)
          return false
        }
      )
      if (added) this.holderColumn = true
    }
    // The triggers that count what the calls to the public network used (step 6b), once `external` is there: created
    // where they lack only, waiting 5 s at most for the lock of `acc`.
    this.problem = undefined
    if (missing.some(([table, column]) => (column === 'external' || column === 'via') && (table === 'acc' || table === 'missed_calls')) && !(await this.hasExternal())) {
      this.problem = 'acc.external or acc.via is missing: OpenSIPS cannot write the CDRs nor the missed calls, and the caps count nothing'
      this.log.warn(`OpenSIPS tables: ${this.problem} (add the columns as the owner of acc: docker/opensips/trunk.sql)`)
    } else if (!(await this.hasUsageTriggers())) {
      await this.inTransaction(ACC_EXTERNAL_SQL.replace(/^BEGIN;\n/, '').replace(/COMMIT;\n$/, '')).catch((err: unknown) => {
        this.problem = 'the triggers of acc that count what the calls to the public network use are missing: the minute and call caps count nothing'
        this.log.warn(`OpenSIPS tables: ${this.problem} (${err instanceof Error ? err.message : String(err)})`)
      })
    }
    // The keys of ADR 0036, on a database from before it: only where a table lacks them (an ALTER at each start would
    // lock the tables), waiting as long as for a column.
    const { rows: unkeyed } = (await this.pool.query(TENANT_KEYS_MISSING, [TENANT_KEYED_TABLES.map(([t]) => t)])) as { rows?: { n: number }[] }
    if ((unkeyed?.[0]?.n ?? 0) > 0) {
      await this.inTransaction(`SET LOCAL lock_timeout = '${ALTER_LOCK_TIMEOUT}';\n${TENANT_KEYS_SQL}`).catch((err: unknown) => {
        this.problem ??= 'the tables of the extensions, the trunks and the direct numbers are not all keyed by tenant (ADR 0036): a second organisation cannot have the same extensions or trunks until the Gateway restarts'
        this.log.warn(`OpenSIPS tables: ${this.problem} (${err instanceof Error ? err.message : String(err)})`)
      })
    }
    const { rows } = (await this.pool.query("SELECT table_name, table_version FROM version WHERE table_name IN ('subscriber', 'acc', 'missed_calls')")) as { rows: { table_name: string; table_version: number }[] }
    for (const [table, expected] of [['subscriber', SUBSCRIBER_TABLE_VERSION], ['acc', ACC_TABLE_VERSION], ['missed_calls', MISSED_CALLS_TABLE_VERSION]] as const) {
      const version = rows.find(r => r.table_name === table)?.table_version
      if (version !== expected) throw new Error(`${table} table version ${version} in the database, ${expected} expected`)
    }
  }

  /**
   * What is wrong with OpenSIPS's tables, for the provider's status (DEGRADED): `acc.external` missing (no CDR is
   * written), or the triggers that count the use of the caps. Undefined when nothing is, or before ensureSchema().
   */
  get schemaProblem(): string | undefined {
    return this.problem
  }

  private async hasUsageTriggers() {
    const { rows } = (await this.pool.query("SELECT count(*)::int AS n FROM pg_trigger WHERE (tgname = 'twake_outbound_acc' AND tgrelid = to_regclass('acc')) OR (tgname = 'twake_outbound_missed' AND tgrelid = to_regclass('missed_calls'))")) as { rows: { n: number }[] }
    return rows[0]?.n === 2
  }

  private async hasExternal() {
    const { rows } = (await this.pool.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = current_schema() AND table_name IN ('acc', 'missed_calls') AND column_name IN ('external', 'via')")) as { rows: { n: number }[] }
    return rows[0]?.n === 4
  }

  /** `sql` in one transaction (several statements), rolled back on any failure. */
  private async inTransaction(sql: string) {
    const client = this.pool.connect ? await this.pool.connect() : undefined
    const q = client ?? this.pool
    try {
      await q.query(`BEGIN;\n${sql}COMMIT;`)
    } catch (err) {
      await q.query('ROLLBACK').catch(() => undefined)
      throw err
    } finally {
      client?.release()
    }
  }

  /** In one transaction that waits at most ALTER_LOCK_TIMEOUT for each lock. */
  private async addColumns(columns: readonly (typeof EXTRA_COLUMNS)[number][]) {
    const client = this.pool.connect ? await this.pool.connect() : undefined
    const q = client ?? this.pool
    try {
      await q.query('BEGIN')
      await q.query(`SET LOCAL lock_timeout = '${ALTER_LOCK_TIMEOUT}'`)
      for (const c of columns) await q.query(addColumn(c))
      await q.query('COMMIT')
    } catch (err) {
      await q.query('ROLLBACK').catch(() => undefined)
      throw err
    } finally {
      client?.release()
    }
  }

  /**
   * Writes the account of an extension, for its holder (the Gateway's user id): the reconciliation removes it once
   * that user no longer holds the extension.
   */
  async setSipSecret(extension: string, secret: string, holder?: string) {
    if (!/^[A-Za-z0-9._+-]{1,64}$/.test(extension)) throw Object.assign(new Error('Extension is not a valid SIP user'), { statusCode: 400 })
    const { ha1, ha1Sha256, ha1Sha512t256 } = digestHashes(extension, this.realm, secret)
    if (!this.holderColumn) {
      await this.pool.query(
        `INSERT INTO subscriber (username, domain, password, ha1, ha1_sha256, ha1_sha512t256) VALUES ($1, $2, '', $3, $4, $5)
         ON CONFLICT (username, domain) DO UPDATE SET ha1 = EXCLUDED.ha1, ha1_sha256 = EXCLUDED.ha1_sha256, ha1_sha512t256 = EXCLUDED.ha1_sha512t256`,
        [extension, this.domain, ha1, ha1Sha256, ha1Sha512t256]
      )
      return
    }
    await this.pool.query(
      `INSERT INTO subscriber (username, domain, password, ha1, ha1_sha256, ha1_sha512t256, holder) VALUES ($1, $2, '', $3, $4, $5, $6)
       ON CONFLICT (username, domain) DO UPDATE SET ha1 = EXCLUDED.ha1, ha1_sha256 = EXCLUDED.ha1_sha256, ha1_sha512t256 = EXCLUDED.ha1_sha512t256, holder = EXCLUDED.holder`,
      [extension, this.domain, ha1, ha1Sha256, ha1Sha512t256, holder ?? null]
    )
  }

  /**
   * Makes this provisioner's domain the tenant's in `sip_domains`, what OpenSIPS reads the tenant of a request from: the
   * other domains the tenant had go (its domain changed). Refused, nothing changed, when another tenant has the domain:
   * it would take that tenant's accounts and calls.
   */
  async claimDomain(tenantId: string) {
    // What opensips.cfg.tpl takes (route[tenant]): it refuses any other tenant, and reads the accounts in the
    // lowercase domain its sip_domains gives.
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(tenantId)) throw new Error(`tenant ${tenantId}: OpenSIPS takes letters, digits and . _ : - only (128 at most)`)
    if (this.domain !== this.domain.toLowerCase()) throw new Error(`SIP domain ${this.domain}: write it in lowercase, as OpenSIPS reads its accounts`)
    const domain = this.domain
    const res = (await this.pool.query(
      `INSERT INTO sip_domains (domain, tenant_id) VALUES ($1, $2)
       ON CONFLICT (domain) DO UPDATE SET updated_at = now() WHERE sip_domains.tenant_id = EXCLUDED.tenant_id`,
      [domain, tenantId]
    )) as { rowCount?: number | null } | undefined
    if (res?.rowCount === 0) throw new Error(`SIP domain ${domain} is another tenant's: not given to tenant ${tenantId}`)
    await this.pool.query('DELETE FROM sip_domains WHERE tenant_id = $1 AND domain <> $2', [tenantId, domain])
  }

  /**
   * Takes this provisioner's domain back from the tenant: OpenSIPS no longer serves it (within the 30 s it keeps a
   * domain read; a call under way goes on, its requests follow their route) and its accounts go, written again at each
   * person's next session once the domain is claimed again. Nothing changes when another tenant has the domain.
   * The registrations of its trunks end too, by `disable`, until TrunkTables.set writes them with the domain back. When
   * `disable` fails, the domain goes all the same and this rejects: call it again to end the rest.
   */
  async releaseDomain(tenantId: string, disable?: (registration: TrunkRegistration) => Promise<void>) {
    const client = this.pool.connect ? await this.pool.connect() : undefined
    const q = client ?? this.pool
    const ended: number[] = []
    let failure: { err: unknown } | undefined
    try {
      await q.query('BEGIN')
      // As TrunkTables.set: a write of this tenant under way is over, a later one finds the domain gone.
      await q.query('LOCK TABLE trunks IN SHARE ROW EXCLUSIVE MODE')
      await q.query(
        `WITH released AS (DELETE FROM sip_domains WHERE domain = $1 AND tenant_id = $2)
         DELETE FROM subscriber WHERE domain = $1 AND NOT EXISTS (SELECT 1 FROM sip_domains WHERE domain = $1 AND tenant_id <> $2)`,
        [this.domain, tenantId]
      )
      const { rows } = (await q.query(
        `SELECT id, aor, binding_uri AS contact, registrar FROM registrant
         WHERE state = 0 AND aor IN (SELECT reg_aor FROM trunks WHERE tenant_id = $1 AND reg_aor <> '') AND NOT EXISTS (SELECT 1 FROM sip_domains WHERE tenant_id = $1) ORDER BY id`,
        [tenantId]
      )) as { rows: (TrunkRegistration & { id: number })[] }
      for (const { id, ...registration } of rows) {
        try {
          await disable?.(registration)
          ended.push(id)
        } catch (err) {
          // Not one timeout per trunk: the others wait for the lock.
          failure = { err }
          break
        }
      }
      // After OpenSIPS was asked: a reload that reads it before would drop the registration without ending it.
      if (ended.length) await q.query('UPDATE registrant SET state = 1 WHERE id = ANY($1)', [ended])
      await q.query('COMMIT')
    } catch (err) {
      await q.query('ROLLBACK').catch(() => undefined)
      throw err
    } finally {
      client?.release()
    }
    if (failure) throw failure.err
  }

  /** Forgets an extension: its registrations die at their next refresh. */
  async removeSipSecret(extension: string) {
    await this.pool.query('DELETE FROM subscriber WHERE username = $1 AND domain = $2', [extension, this.domain])
  }

  /** The extensions that have an account, whoever wrote it: the only ones that can register. */
  async extensions(): Promise<string[]> {
    const { rows } = (await this.pool.query('SELECT username FROM subscriber WHERE domain = $1 ORDER BY username', [this.domain])) as { rows: { username: string }[] }
    return rows.map(r => r.username)
  }

  /**
   * Removes the accounts the Gateway wrote (a holder) whose holder no longer holds the extension: nobody holds it,
   * or someone else (their session writes it again, for them). A row it did not write (no holder: by hand, or from
   * before the column) is never touched. An empty mapping removes nothing (a directory that answered nothing is not
   * everybody leaving), nor does one that would remove more than the bound (see ACCOUNTS_REMOVED_MIN): both logged.
   * One statement: an account written meanwhile for its holder stays. Returns the extensions removed.
   * `known`: the people the platform spoke of. For them the mapping is what it said, so their accounts go whatever
   * their number, on an empty mapping too; the two guards are for the accounts of the others.
   */
  async reconcileAccounts(holders: { extension: string; userId: string }[], known: readonly string[] = []): Promise<string[]> {
    if (!this.holderColumn) return []
    if (holders.length === 0 && known.length === 0) {
      this.log.warn('OpenSIPS accounts: the mapping is empty, no account removed')
      return []
    }
    const { rows } = (await this.pool.query(
      `WITH stale AS (
         SELECT s.id, s.holder = ANY($6::text[]) AS known FROM subscriber s
         WHERE s.domain = $3 AND s.holder IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM unnest($1::text[], $2::text[]) AS m(extension, holder) WHERE m.extension = s.username AND m.holder = s.holder)
       ), bound AS (
         SELECT greatest($4::int, floor(count(*) * $5::float8)::int) AS n FROM subscriber WHERE domain = $3 AND holder IS NOT NULL
       ), gone AS (
         DELETE FROM subscriber s
         WHERE s.id IN (SELECT id FROM stale WHERE known OR (cardinality($1::text[]) > 0 AND (SELECT count(*) FROM stale WHERE NOT known) <= (SELECT n FROM bound)))
           AND s.domain = $3 AND s.holder IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM unnest($1::text[], $2::text[]) AS m(extension, holder) WHERE m.extension = s.username AND m.holder = s.holder)
         RETURNING s.username
       )
       SELECT (SELECT count(*) FROM stale WHERE NOT known)::int AS stale, (SELECT n FROM bound) AS bound, coalesce((SELECT array_agg(username ORDER BY username) FROM gone), '{}') AS removed`,
      [holders.map(h => h.extension), holders.map(h => h.userId), this.domain, this.removedBound.min, this.removedBound.ratio, [...known]]
    )) as { rows: { stale: number; bound: number; removed: string[] }[] }
    const { stale, bound, removed } = rows[0]!
    if (removed.length) this.log.warn(`OpenSIPS accounts: ${removed.length} removed, no longer held (${removed.join(', ')})`)
    if (stale && holders.length === 0) this.log.warn(`OpenSIPS accounts: the mapping is empty, ${stale} account${stale > 1 ? 's' : ''} of people the platform said nothing of kept`)
    else if (stale > bound) this.log.warn(`OpenSIPS accounts: ${stale} accounts no longer held, more than ${bound} at once: none removed (a directory that answered short?)`)
    return removed
  }

  /**
   * The `call_rules` of the same database, on the same connections: `ready` runs before each query (the schema
   * check), `tenantId` and `holderOf` say whose extensions these are (see CallRulesOptions).
   */
  callRules(opts: Omit<CallRulesOptions, 'pool'> = {}) {
    return new CallRules({ pool: this.pool, ...opts })
  }

  /** The `call_groups` and `display_names` of the same database, on the same connections (see CallGroupsOptions). */
  callGroups(opts: Omit<CallGroupsOptions, 'pool'> = {}) {
    return new CallGroups({ pool: this.pool, domain: this.domain, ...opts })
  }

  /** The `push_targets` of the same database, on the same connections (see PushTargetsOptions). */
  pushTargets(opts: Omit<PushTargetsOptions, 'pool'> = {}) {
    return new PushTargets({ pool: this.pool, ...opts })
  }

  /** The `voicemail_boxes` of the same database (step 11a), on the same connections (see VoicemailBoxesOptions). */
  voicemailBoxes(opts: Omit<VoicemailBoxesOptions, 'pool'> = {}) {
    return new VoicemailBoxes({ pool: this.pool, ...opts })
  }

  /** The `wazo_lines` of the same database (step 11c-1), on the same connections (see WazoLinesOptions). */
  wazoLines(opts: Omit<WazoLinesOptions, 'pool'> = {}) {
    return new WazoLines({ pool: this.pool, ...opts })
  }

  /** The `call_flows` of the same database (step 11c-2), on the same connections (see CallFlowsOptions). */
  callFlows(opts: Omit<CallFlowsOptions, 'pool'> = {}) {
    return new CallFlows({ pool: this.pool, ...opts })
  }

  /** The grants of the calls Meet's rooms place (step 8), in the same database, on the same connections. */
  dialOutGrants(opts: Omit<DialOutGrantsOptions, 'pool'> = {}) {
    return new DialOutGrants({ pool: this.pool, ...opts })
  }

  /** The trunks and direct numbers of the same database, on the same connections (see TrunkTablesOptions). */
  trunkTables(opts: Omit<TrunkTablesOptions, 'pool'> = {}) {
    return new TrunkTables({ pool: this.pool, domain: this.domain, ...opts })
  }

  /** The outbound policy of the same database (step 6b), on the same connections. */
  outboundTables(opts: Omit<OutboundTablesOptions, 'pool'> = {}) {
    return new OutboundTables({ pool: this.pool, ...opts })
  }

  async close() {
    await this.owned?.end()
  }
}
