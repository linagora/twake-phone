import { createHash } from 'node:crypto'
import { TRUNK_COUNTRY, TRUNK_COUNTRY_EXCLUDED, TRUNK_OUTBOUND_CLASSES, TRUNK_OUTBOUND_DEFAULT, isValidExtension, type DidRange, type EmergencySite, type Trunk, type TrunkRegistrationState, type TrunkServerState, type TrunkStatus } from '@twake/telephony-types'
import { DIALPLAN_SQL } from './numbering.js'
import { DIAL_OUT_GRANTS_SCHEMA } from './dial-out-grants.js'
import { ACC_EXTERNAL_SQL, OUTBOUND_SCHEMA } from './outbound.js'
import type { Registrant, TrunkRegistration } from './events.js'
import type { Queryable } from './subscriber.js'

// Everything about the trunks in OpenSIPS's database lives here (step 6, ADR 0016). The Gateway keeps the trunks and
// the direct numbers (its store, the passwords encrypted); this writes their projection: our own `trunks` and `dids`
// (read by opensips.cfg.tpl through sqlops at each external call), and the tables of OpenSIPS's modules,
// `dispatcher` (the operator's servers: OPTIONS every 15 s, failover, the addresses its calls may come from),
// `registrant` (uac_registrant: the registrations to the operator) and `dialplan` (numbering.ts). OpenSIPS loads
// them at its start and on MI ds_reload, reg_reload and dp_reload (the provider asks once a projection changed).

/** Table versions OpenSIPS 3.6 checks in `version` (scripts/postgres/{dispatcher,dialplan,registrant}-create.sql). */
export const DISPATCHER_TABLE_VERSION = 9
export const DIALPLAN_TABLE_VERSION = 5
export const REGISTRANT_TABLE_VERSION = 3

/**
 * OpenSIPS's own tables as its scripts create them, our two, and the numbering plan. `trunks`: one row per trunk,
 * with what the script needs for an outbound call (where, as whom, how numbers are written, which codecs, the number
 * presented by default, the kinds of numbers it may call as `,fixed,mobile,`, the country codes of the international
 * ones as `,32,44,`) and `setid`, its set of `dispatcher` (its servers; the other addresses its calls may come from are
 * in set `setid + SOURCES_SET`, which no call is ever sent to), and the fallback of its direct numbers (step 6b,
 * `fallback`: an extension or a ring group, '' none). `dids`: the direct numbers, a range of E.164 numbers of the same
 * length, to an extension or group (`target`) or to the extension that ends with their last `suffix_digits` digits,
 * and their own fallback. `tenant_id` is whose they are (ADR 0036): OpenSIPS reads those of the call's tenant only
 * (found by route[trunk_in] for a call from the operator). `setid` is unique in the database, whatever the tenant. Then
 * the tables of the outbound policy (outbound.ts, step 6b) and
 * the grants of the calls Meet's rooms place (dial-out-grants.ts, step 8). `emergency_sites` and `emergency_site_users` (step 6c,
 * ADR 0024): the number each site presents for an emergency call, on its trunk, and the people of each site (joined to
 * `subscriber.holder` at the call, as `outbound_users`).
 * Run as a whole by docker/opensips/entrypoint.sh before OpenSIPS starts (a database created before step 6 has none
 * of these tables, and OpenSIPS would not start without them) and at each start of the Gateway.
 */
export const TRUNK_SCHEMA = `
CREATE TABLE IF NOT EXISTS dispatcher (
    id SERIAL PRIMARY KEY NOT NULL,
    setid INTEGER DEFAULT 0 NOT NULL,
    destination VARCHAR(192) DEFAULT '' NOT NULL,
    socket VARCHAR(128) DEFAULT NULL,
    state INTEGER DEFAULT 0 NOT NULL,
    probe_mode INTEGER DEFAULT 0 NOT NULL,
    weight VARCHAR(64) DEFAULT 1 NOT NULL,
    priority INTEGER DEFAULT 0 NOT NULL,
    attrs VARCHAR(128) DEFAULT NULL,
    description VARCHAR(64) DEFAULT NULL
);
CREATE TABLE IF NOT EXISTS dialplan (
    id SERIAL PRIMARY KEY NOT NULL,
    dpid INTEGER NOT NULL,
    pr INTEGER DEFAULT 0 NOT NULL,
    match_op INTEGER NOT NULL,
    match_exp VARCHAR(64) NOT NULL,
    match_flags INTEGER DEFAULT 0 NOT NULL,
    subst_exp VARCHAR(64) DEFAULT NULL,
    repl_exp VARCHAR(32) DEFAULT NULL,
    timerec VARCHAR(255) DEFAULT NULL,
    disabled INTEGER DEFAULT 0 NOT NULL,
    attrs VARCHAR(255) DEFAULT NULL
);
CREATE TABLE IF NOT EXISTS registrant (
    id SERIAL PRIMARY KEY NOT NULL,
    registrar VARCHAR(255) DEFAULT '' NOT NULL,
    proxy VARCHAR(255) DEFAULT NULL,
    aor VARCHAR(255) DEFAULT '' NOT NULL,
    third_party_registrant VARCHAR(255) DEFAULT NULL,
    username VARCHAR(64) DEFAULT NULL,
    password VARCHAR(64) DEFAULT NULL,
    binding_URI VARCHAR(255) DEFAULT '' NOT NULL,
    binding_params VARCHAR(64) DEFAULT NULL,
    expiry INTEGER DEFAULT NULL,
    forced_socket VARCHAR(64) DEFAULT NULL,
    cluster_shtag VARCHAR(64) DEFAULT NULL,
    state INTEGER DEFAULT 0 NOT NULL,
    CONSTRAINT registrant_registrant_idx UNIQUE (aor, binding_URI, registrar)
);
INSERT INTO version (table_name, table_version) VALUES ('dispatcher', ${DISPATCHER_TABLE_VERSION}), ('dialplan', ${DIALPLAN_TABLE_VERSION}), ('registrant', ${REGISTRANT_TABLE_VERSION})
  ON CONFLICT (table_name) DO NOTHING;
CREATE TABLE IF NOT EXISTS trunks (
    id VARCHAR(32) NOT NULL,
    tenant_id TEXT NOT NULL,
    setid INTEGER NOT NULL UNIQUE,
    position INTEGER DEFAULT 0 NOT NULL,
    domain VARCHAR(128) NOT NULL,
    number_format VARCHAR(16) DEFAULT 'e164' NOT NULL,
    assert_identity SMALLINT DEFAULT 0 NOT NULL,
    auth_username VARCHAR(64) DEFAULT '' NOT NULL,
    auth_password VARCHAR(64) DEFAULT '' NOT NULL,
    auth_realm VARCHAR(128) DEFAULT '' NOT NULL,
    codec_flags VARCHAR(255) DEFAULT '' NOT NULL,
    default_number VARCHAR(16) NOT NULL,
    reg_aor VARCHAR(255) DEFAULT '' NOT NULL,
    PRIMARY KEY (tenant_id, id)
);
ALTER TABLE trunks ADD COLUMN IF NOT EXISTS allowed VARCHAR(128) DEFAULT ',${TRUNK_OUTBOUND_DEFAULT.join(',')},' NOT NULL;
ALTER TABLE trunks ADD COLUMN IF NOT EXISTS countries VARCHAR(1024) DEFAULT '' NOT NULL;
CREATE SEQUENCE IF NOT EXISTS trunk_sets AS INTEGER MAXVALUE 999999;
CREATE TABLE IF NOT EXISTS dids (
    id VARCHAR(64) NOT NULL,
    tenant_id TEXT NOT NULL,
    trunk_id VARCHAR(32) NOT NULL,
    first_number VARCHAR(16) NOT NULL,
    last_number VARCHAR(16) NOT NULL,
    target VARCHAR(64) DEFAULT '' NOT NULL,
    suffix_digits SMALLINT DEFAULT 0 NOT NULL,
    PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS dids_first_number_idx ON dids (first_number);
ALTER TABLE trunks ADD COLUMN IF NOT EXISTS fallback VARCHAR(16) DEFAULT '' NOT NULL;
ALTER TABLE dids ADD COLUMN IF NOT EXISTS fallback VARCHAR(16) DEFAULT '' NOT NULL;
CREATE TABLE IF NOT EXISTS emergency_sites (
    tenant_id TEXT NOT NULL,
    id VARCHAR(32) NOT NULL,
    trunk_id VARCHAR(32) NOT NULL,
    number VARCHAR(16) NOT NULL,
    PRIMARY KEY (tenant_id, id)
);
CREATE TABLE IF NOT EXISTS emergency_site_users (
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    site_id VARCHAR(32) NOT NULL,
    PRIMARY KEY (tenant_id, user_id)
);
${OUTBOUND_SCHEMA}${DIAL_OUT_GRANTS_SCHEMA}${DIALPLAN_SQL}`

/**
 * docker/opensips/trunk.sql, which entrypoint.sh runs before each start of OpenSIPS (psql): the tables its modules
 * need for the trunks, and the numbering plan, on a database created before step 6 too (the `version` table first,
 * on an empty one).
 */
export const TRUNK_SQL = `-- Generated from packages/provider-opensips/src/trunks.ts (TRUNK_SQL): do not edit, a unit test compares them.
CREATE TABLE IF NOT EXISTS version (
    table_name VARCHAR(32) NOT NULL,
    table_version INTEGER DEFAULT 0 NOT NULL,
    CONSTRAINT version_t_name_idx UNIQUE (table_name)
);
${TRUNK_SCHEMA.trim()}
${ACC_EXTERNAL_SQL}`

/**
 * The set of `dispatcher` that holds the other addresses a trunk's calls may come from (`sources`): its own set plus
 * this. ds_is_in_list() (the trunk socket's check) reads every set; ds_select_dst() is only ever asked for a trunk's own
 * set: no call goes to a source, whatever state the dispatcher gives it. Above every set of a trunk: `trunk_sets` counts
 * from 1 to 999999.
 */
export const SOURCES_SET = 1_000_000
/** What it was with one organisation's trunks per database: rows written then have no `attrs` either. */
const SOURCES_SET_BEFORE = 1000

/** The UDP socket of OpenSIPS for the trunks (`udp:IP:PORT`): where it registers and sends from, never 5060 by default. */
export const DEFAULT_TRUNK_SOCKET = 'udp:127.0.0.1:5070'

// IPv4 only, as entrypoint.sh's TRUNK_LISTEN_IP: an operator's address in IPv6 could never reach an IPv4 socket.
const SOCKET = /^udp:([0-9]{1,3}(?:\.[0-9]{1,3}){3}):(\d{1,5})$/
const HOST_PORT = /^([A-Za-z0-9.-]+)(:\d{1,5})?$/
const IP = /^[0-9]{1,3}(\.[0-9]{1,3}){3}$/
const E164 = /^\+[1-9][0-9]{6,14}$/
/** What may go into a SIP URI's user part or a quoted SQL literal here, and nothing else. */
const SIP_USER = /^[A-Za-z0-9._+-]{1,64}$/

/**
 * The flags of rtpengine for the trunk's side: plain RTP (RTP/AVP, no ICE, no DTLS nor SDES, RTCP on its own port),
 * only the trunk's codecs, and DTMF as RFC 4733 events.
 */
export const codecFlags = (codecs: readonly string[]) => ['codec-strip-all', ...codecs.map(c => `codec-except-${c}`), 'codec-except-telephone-event'].join(' ')

/**
 * The password as OpenSIPS keeps it for this trunk: the digest HA1 (MD5 of user:realm:password, "0x" and 32 hex
 * digits, which uac_auth recognises) when the realm is known, so that a dump of its database gives the password away
 * for that realm only; the password itself otherwise (OpenSIPS needs it to answer the operator's challenges).
 */
export const trunkSecret = (username: string, realm: string | undefined, password: string) => (realm ? `0x${createHash('md5').update(`${username}:${realm}:${password}`).digest('hex')}` : password)

interface Projection {
  trunks: unknown[][]
  dids: unknown[][]
  dispatcher: unknown[][]
  registrant: unknown[][]
}

/** `trunkId`: the trunk at fault, so that the Gateway can hand the others over without it. */
const invalid = (message: string, trunkId?: string) => Object.assign(new Error(message), { statusCode: 400, ...(trunkId ? { trunkId } : {}) })
const invalidOf = (trunkId: string) => (message: string) => invalid(message, trunkId)

/**
 * A fallback (FR-C8) is an extension or a ring group of the organisation, rung inside: the internal plan, never a
 * number that goes out (the operator's own forward is set at the operator, ADR 0017).
 */
const checkFallback = (target: string, what: string, trunkId: string) => {
  if (!isValidExtension(target)) throw invalidOf(trunkId)(`${what}: the fallback is an extension or a ring group (2 to 6 digits, the first not 0, not a short number of the French plan)`)
}

/**
 * Rows of the four tables for these trunks and numbers, the first trunk the one of those without a direct number;
 * throws on anything that could not go into them. `advertise` (`host[:port]`, TRUNK_ADVERTISE of entrypoint.sh): the
 * address OpenSIPS announces on the trunk socket, which the registrations bind to. `setids`: the set of each trunk.
 */
export const projectTrunks = (trunks: (Trunk & { password?: string })[], dids: DidRange[], socket: string, advertise?: string, setids: readonly number[] = trunks.map((_, i) => i + 1)): Projection => {
  const s = SOCKET.exec(socket)
  if (!s) throw new Error(`Trunk socket ${socket} is not udp:IPv4:PORT`)
  if (advertise !== undefined && !HOST_PORT.test(advertise)) throw new Error(`Trunk advertised address ${advertise} is not host[:port]`)
  const bindingHost = advertise ? (advertise.includes(':') ? advertise : `${advertise}:${s[2]}`) : `${s[1]}:${s[2]}`
  const out: Projection = { trunks: [], dids: [], dispatcher: [], registrant: [] }
  trunks.forEach((t, position) => {
    const invalid = invalidOf(t.id)
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(t.id)) throw invalid(`Trunk id ${t.id} is not valid`)
    if (!HOST_PORT.test(t.domain) || t.domain.includes(':')) throw invalid(`Trunk ${t.id}: domain is not a host name`)
    if (!E164.test(t.defaultNumber)) throw invalid(`Trunk ${t.id}: the default number is not E.164`)
    const username = t.username ?? ''
    if (username && !SIP_USER.test(username)) throw invalid(`Trunk ${t.id}: user name is not a SIP user`)
    const secret = t.password ? trunkSecret(username, t.realm, t.password) : ''
    if (secret.length > 64) throw invalid(`Trunk ${t.id}: password longer than 64 characters`)
    const setid = setids[position]!
    const servers = t.proxies?.length ? t.proxies : [t.domain]
    for (const p of servers) if (!HOST_PORT.test(p)) throw invalid(`Trunk ${t.id}: server ${p} is not host[:port]`)
    for (const ip of t.sources ?? []) if (!IP.test(ip)) throw invalid(`Trunk ${t.id}: source ${ip} is not an IP address`)
    const register = t.auth === 'register'
    if (register && !(username && t.password)) throw invalid(`Trunk ${t.id}: registering needs a user name and a password`)
    const aor = register ? `sip:${username}@${t.domain}` : ''
    const allowed = t.allowed ?? TRUNK_OUTBOUND_DEFAULT
    if (!allowed.every(c => (TRUNK_OUTBOUND_CLASSES as readonly string[]).includes(c))) throw invalid(`Trunk ${t.id}: allowed is some of ${TRUNK_OUTBOUND_CLASSES.join(', ')}`)
    const countries = t.countries ?? []
    if (!countries.every(c => TRUNK_COUNTRY.test(c) && !TRUNK_COUNTRY_EXCLUDED.test(c))) throw invalid(`Trunk ${t.id}: countries are country codes of one to three digits or areas of the North American plan (1876), neither France nor its overseas ones, nor a code of no country`)
    if (allowed.includes('international') !== countries.length > 0) throw invalid(`Trunk ${t.id}: international numbers are called to the countries listed only (countries), and countries go with international`)
    const fallback = t.fallbackTarget ?? ''
    if (fallback) checkFallback(fallback, `Trunk ${t.id}`, t.id)
    out.trunks.push([t.id, setid, position, t.domain, t.numberFormat, t.assertIdentity ? 1 : 0, username, secret, t.realm ?? '', codecFlags(t.codecs), t.defaultNumber, aor, `,${allowed.join(',')},`, countries.length ? `,${countries.join(',')},` : '', fallback])
    // The operator's servers, in order, each probed with OPTIONS (probe_mode 1): it keeps the NAT open towards each
    // (ARCHITECTURE §13). The dispatcher tries the highest priority first (algorithm 8): the first server has the
    // highest. Its other addresses: in a set of their own that no call is sent to (SOURCES_SET), never probed, only
    // recognised by the trunk socket.
    servers.forEach((p, i) => out.dispatcher.push([setid, `sip:${p}`, socket, 0, 1, '1', servers.length - i, '', t.id]))
    for (const ip of t.sources ?? []) out.dispatcher.push([setid + SOURCES_SET, `sip:${ip}`, socket, 0, 0, '1', 0, '', t.id])
    if (register) {
      const registrar = `sip:${t.registrar ?? t.domain}`
      const proxy = t.proxies?.length ? `sip:${t.proxies[0]}` : null
      out.registrant.push([registrar, proxy, aor, username, secret, `sip:${username}@${bindingHost}`, t.registerExpires ?? 600, socket])
    }
  })
  for (const d of dids) {
    const invalid = invalidOf(d.trunkId)
    const trunk = trunks.find(t => t.id === d.trunkId)
    if (!trunk) throw invalid(`Direct number ${d.first}: no trunk ${d.trunkId}`)
    if (!E164.test(d.first) || !E164.test(d.last) || d.first.length !== d.last.length || d.first > d.last) throw invalid(`Direct numbers ${d.first} to ${d.last} are no range of E.164 numbers`)
    const target = d.target ?? ''
    const suffix = d.suffixDigits ?? 0
    if (suffix ? target || suffix < 2 || suffix > 6 : !SIP_USER.test(target)) throw invalid(`Direct number ${d.first}: a target or a number of digits`)
    const fallback = d.fallbackTarget ?? ''
    if (fallback) checkFallback(fallback, `Direct number ${d.first}`, d.trunkId)
    if (fallback && fallback === target) throw invalid(`Direct number ${d.first}: the fallback is where the number rings already`)
    out.dids.push([d.id.slice(0, 64), d.trunkId, d.first, d.last, target, suffix, fallback])
  }
  return out
}

/** Rows of `emergency_sites` and `emergency_site_users` for these sites (step 6c): each on a trunk that exists, a person in one site at most. */
export const projectSites = (sites: readonly EmergencySite[], trunks: readonly Pick<Trunk, 'id'>[]) => {
  const out = { sites: [] as unknown[][], users: [] as unknown[][] }
  const seen = new Set<string>()
  for (const s of sites) {
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(s.id)) throw invalid(`Site id ${s.id} is not valid`)
    if (!trunks.some(t => t.id === s.trunkId)) throw invalid(`Site ${s.id}: no trunk ${s.trunkId}`)
    if (!E164.test(s.number)) throw invalid(`Site ${s.id}: the number is not E.164`, s.trunkId)
    out.sites.push([s.id, s.trunkId, s.number])
    for (const u of s.members) {
      if (!u || seen.has(u)) throw invalid(`Site ${s.id}: ${u || 'an empty user'} is in two sites`)
      seen.add(u)
      out.users.push([u, s.id])
    }
  }
  // Code-unit order, as `COLLATE "C"` reads them back (currentSites).
  out.sites.sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1))
  out.users.sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1))
  return out
}

/** What uac_registrant's states (MI reg_list) say, in the words of the contract. */
const REGISTRATION_STATES: Record<string, TrunkRegistrationState> = {
  REGISTERED_STATE: 'registered',
  REGISTERING_STATE: 'registering',
  AUTHENTICATING_STATE: 'registering',
  NOT_REGISTERED_STATE: 'unregistered',
  UNREGISTERING_STATE: 'unregistered',
  AUTHENTICATING_UNREGISTER_STATE: 'unregistered',
  WRONG_CREDENTIALS_STATE: 'refused',
  REGISTER_TIMEOUT_STATE: 'timeout',
  REGISTRAR_ERROR_STATE: 'error',
  INTERNAL_ERROR_STATE: 'error'
}
/** What dispatcher's states (MI ds_list) say. */
const SERVER_STATES: Record<string, TrunkServerState> = { Active: 'up', Probing: 'probing', Inactive: 'disabled' }

/**
 * How the trunks `sets` names are doing (step 7), from what OpenSIPS answers to MI `ds_list` (its servers, by set) and
 * `reg_list` (`registrants`, by trunk id). A server or a registration OpenSIPS does not have (not loaded yet) is left
 * out; nothing else of the answers goes out (no address of record, no socket).
 */
export const trunkStatusFrom = (sets: readonly { id: string; setid: number }[], dsList: unknown, registrants: ReadonlyMap<string, Registrant | undefined>): TrunkStatus[] => {
  type Dest = { URI?: unknown; state?: unknown }
  const partitions = (dsList as { PARTITIONS?: { SETS?: { id?: unknown; Destinations?: Dest[] }[] }[] } | null)?.PARTITIONS ?? []
  const bySet = new Map<number, Dest[]>()
  for (const p of partitions) for (const set of p.SETS ?? []) if (typeof set.id === 'number') bySet.set(set.id, [...(bySet.get(set.id) ?? []), ...(set.Destinations ?? [])])
  return sets.map(t => {
    const servers = (bySet.get(t.setid) ?? []).flatMap(d => {
      const state = typeof d.state === 'string' ? SERVER_STATES[d.state] : undefined
      return typeof d.URI === 'string' && state ? [{ address: d.URI.replace(/^sips?:/, ''), state }] : []
    })
    const registrant = registrants.get(t.id)
    const state = registrant && (registrant.enabled === 'no' ? 'disabled' : typeof registrant.state === 'string' ? REGISTRATION_STATES[registrant.state] : undefined)
    return { id: t.id, ...(state ? { registration: { state } } : {}), servers }
  })
}

export interface TrunkTablesOptions {
  pool: Queryable
  /** Awaited before each query: the schema check of the provider. */
  ready?: () => Promise<void>
  tenantId?: string
  /** OpenSIPS's trunk socket (TRUNK_LISTEN_IP and TRUNK_PORT of entrypoint.sh): DEFAULT_TRUNK_SOCKET by default. */
  socket?: string
  /** The address OpenSIPS announces on it (TRUNK_ADVERTISE), `host[:port]`: the registrations bind to it. */
  advertise?: string
  /** The tenant's SIP domain: the accounts of `subscriber` that are the tenant's (all domains when absent). */
  domain?: string
}

/** The tenant's rows of `dispatcher`, those written before `attrs` said whose they are included. */
const OF_TENANT = `(attrs = 'tenant=' || $1::text OR (coalesce(attrs, '') = '' AND setid IN (SELECT setid + o.n FROM trunks CROSS JOIN (VALUES (0), (${SOURCES_SET_BEFORE})) AS o(n) WHERE tenant_id = $1)))`

/** The ranges $2 to $3 (of the trunks $4) with a number another tenant has: among its direct numbers, or presented by its trunks. */
const NUMBER_TAKEN = `SELECT DISTINCT w.first, w.last, w.trunk FROM unnest($2::text[], $3::text[], $4::text[]) AS w(first, last, trunk)
  JOIN (SELECT tenant_id, first_number, last_number FROM dids UNION ALL SELECT tenant_id, default_number, default_number FROM trunks) o
    ON o.tenant_id <> $1 AND length(o.first_number) = length(w.first) AND o.first_number <= w.last AND o.last_number >= w.first`

const sameRows = (a: unknown[][], b: unknown[][]) => JSON.stringify(a) === JSON.stringify(b)

/** Past these numbers, what OpenSIPS keeps of the owners of all the numbers is forgotten in one go. */
const MAX_FORGOTTEN = 20

/**
 * What OpenSIPS keeps of whose the numbers are (route[trunk_in], `did_org:` and `lastdid_org:`) and must forget: that
 * of the numbers that came to the tenant or left it, never that of the others, which a database down needs.
 */
const ownersToForget = (now: Pick<Projection, 'trunks' | 'dids'>, wanted: Pick<Projection, 'trunks' | 'dids'>): string[] => {
  if (!sameRows(now.trunks, wanted.trunks)) return ['*did_org:*']
  // Counted, not only marked: a number of its own can be inside a range.
  const edges = [now.dids, wanted.dids].flatMap((rows, side) =>
    rows.flatMap(([, , first, last]) => [
      { at: Number(first), side, step: 1 },
      { at: Number(last) + 1, side, step: -1 }
    ])
  )
  edges.sort((a, b) => a.at - b.at)
  const ranges = [0, 0]
  const globs: string[] = []
  for (const [i, { at, side, step }] of edges.entries()) {
    ranges[side]! += step
    if (!ranges[0] === !ranges[1]) continue
    for (let n = at; n < (edges[i + 1]?.at ?? at); n++) {
      if (globs.length === MAX_FORGOTTEN) return ['*did_org:*']
      globs.push(`*did_org:*+${n}`)
    }
  }
  return globs
}

/** Writes the tenant's projection; says which of OpenSIPS's tables changed (the provider reloads only those). */
export class TrunkTables {
  private readonly tenantId: string
  readonly socket: string
  readonly advertise: string | undefined

  constructor(private readonly opts: TrunkTablesOptions) {
    this.tenantId = opts.tenantId ?? 'default'
    this.socket = opts.socket ?? DEFAULT_TRUNK_SOCKET
    this.advertise = opts.advertise || undefined
    if (!SOCKET.test(this.socket)) throw new Error(`Trunk socket ${this.socket} is not udp:IPv4:PORT`)
    if (this.advertise !== undefined && !HOST_PORT.test(this.advertise)) throw new Error(`Trunk advertised address ${this.advertise} is not host[:port]`)
  }

  /** What the database holds for the tenant now, in the order of projectTrunks. */
  private async current(q: Queryable): Promise<Projection> {
    const rows = async (text: string) => (((await q.query(text, [this.tenantId])) as { rows?: Record<string, unknown>[] } | undefined)?.rows ?? []).map(r => Object.values(r))
    return {
      trunks: await rows('SELECT id, setid, position, domain, number_format, assert_identity, auth_username, auth_password, auth_realm, codec_flags, default_number, reg_aor, allowed, countries, fallback FROM trunks WHERE tenant_id = $1 ORDER BY position'),
      dids: await rows('SELECT id, trunk_id, first_number, last_number, target, suffix_digits, fallback FROM dids WHERE tenant_id = $1 ORDER BY first_number, id'),
      dispatcher: await rows(`SELECT setid, destination, socket, state, probe_mode, weight, priority, attrs, description FROM dispatcher WHERE ${OF_TENANT} ORDER BY setid, priority DESC, id`),
      registrant: await rows("SELECT registrar, proxy, aor, username, password, binding_uri, expiry, forced_socket, state FROM registrant WHERE aor IN (SELECT reg_aor FROM trunks WHERE tenant_id = $1 AND reg_aor <> '') ORDER BY id")
    }
  }

  /** The tenant has no SIP domain any more (SubscriberProvisioner.releaseDomain): its trunks do not register. */
  private async suspended(q: Queryable): Promise<boolean> {
    if (!this.opts.domain) return false
    const r = (await q.query('SELECT 1 FROM sip_domains WHERE tenant_id = $1 LIMIT 1', [this.tenantId])) as { rows?: unknown[] } | undefined
    return !r?.rows?.length
  }

  /** The sites the database holds for the tenant now, in the order of projectSites. */
  private async currentSites(q: Queryable) {
    const rows = async (text: string) => (((await q.query(text, [this.tenantId])) as { rows?: Record<string, unknown>[] } | undefined)?.rows ?? []).map(r => Object.values(r))
    return {
      sites: await rows('SELECT id, trunk_id, number FROM emergency_sites WHERE tenant_id = $1 ORDER BY id COLLATE "C"'),
      users: await rows('SELECT user_id, site_id FROM emergency_site_users WHERE tenant_id = $1 ORDER BY user_id COLLATE "C"')
    }
  }

  /** Whether the account of `extension` is written for `userId` (`subscriber.holder`): how the sites reach their people. */
  async holdsAccount(extension: string, userId: string): Promise<boolean> {
    await this.opts.ready?.()
    const r = (await this.opts.pool.query('SELECT 1 FROM subscriber WHERE username = $1 AND holder = $2 AND ($3::text IS NULL OR domain = $3::text) LIMIT 1', [extension, userId, this.opts.domain ?? null])) as { rows?: unknown[] } | undefined
    return !!r?.rows?.length
  }

  /** The tenant's trunks as OpenSIPS knows them: id, set of `dispatcher`, registration when it registers. */
  async sets(): Promise<{ id: string; setid: number; registration?: TrunkRegistration }[]> {
    await this.opts.ready?.()
    // Two trunks may share an address of record (one user name, two registrars): both are given the first registration.
    const r = (await this.opts.pool.query(
      "SELECT t.id, t.setid, r.aor, r.binding_uri AS contact, r.registrar FROM trunks t LEFT JOIN LATERAL (SELECT * FROM registrant WHERE t.reg_aor <> '' AND aor = t.reg_aor ORDER BY id LIMIT 1) r ON true WHERE t.tenant_id = $1 ORDER BY t.position",
      [this.tenantId]
    )) as { rows?: ({ id: string; setid: number } & { [K in keyof TrunkRegistration]: string | null })[] } | undefined
    return (r?.rows ?? []).map(({ id, setid, aor, contact, registrar }) => ({ id, setid: Number(setid), ...(aor && contact && registrar ? { registration: { aor, contact, registrar } } : {}) }))
  }

  /**
   * The set of each trunk: the one it has, else the next of the database's (`trunk_sets`), whatever the tenant. Never
   * that of a trunk that is gone: OpenSIPS keeps the default trunk of each tenant in memory, and an emergency call would
   * leave through the trunk of another. The sets given before the sequence existed are passed over.
   */
  private async allocate(q: Queryable, trunks: readonly Pick<Trunk, 'id'>[]): Promise<number[]> {
    const { rows = [] } = (await q.query('SELECT tenant_id, id, setid FROM trunks')) as { rows?: { tenant_id: string; id: string; setid: number }[] }
    const own = new Map(rows.filter(r => r.tenant_id === this.tenantId).map(r => [r.id, r.setid]))
    const taken = new Set(rows.map(r => r.setid))
    const next = async () => Number(((await q.query("SELECT nextval('trunk_sets') AS setid")) as { rows: { setid: string }[] }).rows[0]!.setid)
    const setids: number[] = []
    for (const t of trunks) {
      const kept = own.get(t.id)
      let setid = kept ?? (await next())
      while (kept === undefined && taken.has(setid)) setid = await next()
      setids.push(setid)
    }
    return setids
  }

  /** Refuses (409) a number or a registration that another tenant has: the operator gives it to one customer only. */
  private async checkOthers(q: Queryable, trunks: readonly Trunk[], dids: readonly DidRange[], registrations: readonly { trunkId: string; aor: string }[]) {
    const ranges = [...dids, ...trunks.map(t => ({ trunkId: t.id, first: t.defaultNumber, last: t.defaultNumber }))]
    const taken = ((await q.query(NUMBER_TAKEN, [this.tenantId, ranges.map(r => r.first), ranges.map(r => r.last), ranges.map(r => r.trunkId)])) as { rows?: { first: string; last: string; trunk: string }[] } | undefined)?.rows ?? []
    const number = taken[0]
    if (number) throw Object.assign(new Error(`${number.first}${number.last === number.first ? '' : ` to ${number.last}`}: another organisation has some of these numbers`), { statusCode: 409, code: 'NUMBER_OTHER_TENANT', trunkId: number.trunk, numbers: taken.map(r => r.first) })
    const registration = ((await q.query("SELECT w.trunk FROM unnest($2::text[], $3::text[]) AS w(trunk, aor) JOIN trunks o ON o.tenant_id <> $1 AND o.reg_aor <> '' AND lower(o.reg_aor) = lower(w.aor) LIMIT 1", [this.tenantId, registrations.map(r => r.trunkId), registrations.map(r => r.aor)])) as { rows?: { trunk: string }[] } | undefined)?.rows?.[0]
    if (registration) throw Object.assign(new Error('Another organisation registers with this user name at this operator'), { statusCode: 409, code: 'REGISTRATION_OTHER_TENANT', trunkId: registration.trunk })
  }

  /** Whether the tenant has servers in `dispatcher`: each of its trunks has one at least. */
  private async servers(q: Queryable): Promise<boolean> {
    const r = (await q.query(`SELECT 1 FROM dispatcher WHERE ${OF_TENANT} LIMIT 1`, [this.tenantId])) as { rows?: unknown[] } | undefined
    return !!r?.rows?.length
  }

  /** The tenant's rows OpenSIPS keeps in memory until it reloads them. Before deleteOwned: they are found by its trunks. */
  private async deleteLoaded(q: Queryable) {
    await q.query("DELETE FROM registrant WHERE aor IN (SELECT reg_aor FROM trunks WHERE tenant_id = $1 AND reg_aor <> '')", [this.tenantId])
    await q.query(`DELETE FROM dispatcher WHERE ${OF_TENANT}`, [this.tenantId])
  }

  /** The tenant's rows that keep its numbers and registrations from the others. */
  private async deleteOwned(q: Queryable) {
    for (const table of ['emergency_site_users', 'emergency_sites', 'dids', 'trunks']) await q.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [this.tenantId])
  }

  /**
   * Removes the trunks and numbers of a tenant whose domain is released, for another one to have them. `reload` has
   * OpenSIPS drop them first, by the MI methods it is given: when it fails, the tenant keeps its numbers and this
   * rejects, so call it again. `ended` waits before that for the registrations to have ended at the operator, outside
   * of any transaction: the tenant's rows still keep the others from having them.
   */
  async remove(reload?: (methods: string[]) => Promise<void>, ended?: (registrations: (TrunkRegistration & { trunkId: string })[]) => Promise<void>) {
    const { rows } = (await this.opts.pool.query("SELECT count(*)::int AS held, count(*) FILTER (WHERE reg_aor <> '')::int AS registered FROM trunks WHERE tenant_id = $1", [this.tenantId])) as { rows: { held: number; registered: number }[] }
    if (!rows[0]?.held) return
    if (ended && rows[0].registered) {
      const registrations = (await this.opts.pool.query(
        `SELECT t.id AS "trunkId", r.aor, r.binding_uri AS contact, r.registrar FROM registrant r JOIN trunks t ON t.reg_aor = r.aor WHERE t.tenant_id = $1 ORDER BY r.id`,
        [this.tenantId]
      )) as { rows: (TrunkRegistration & { trunkId: string })[] }
      if (registrations.rows.length) await ended(registrations.rows)
    }
    await this.locked(q => this.deleteLoaded(q))
    await reload?.(['ds_reload', ...(rows[0].registered ? ['reg_reload'] : [])])
    await this.locked(q => this.deleteOwned(q))
  }

  /** `run` in a transaction, one writer of the trunks at a time: two tenants writing at once never take the same set, number or registration. */
  private async locked<T>(run: (q: Queryable) => Promise<T>): Promise<T> {
    const client = this.opts.pool.connect ? await this.opts.pool.connect() : undefined
    const q = client ?? this.opts.pool
    try {
      await q.query('BEGIN')
      await q.query('LOCK TABLE trunks IN SHARE ROW EXCLUSIVE MODE')
      const result = await run(q)
      await q.query('COMMIT')
      return result
    } catch (err) {
      await q.query('ROLLBACK').catch(() => undefined)
      throw err
    } finally {
      client?.release()
    }
  }

  /**
   * Exactly these trunks and direct numbers for the tenant, in one transaction. Nothing is written when the database
   * holds them already: OpenSIPS is asked to reload nothing (a registration is not sent again for nothing). Refused
   * (409) when another tenant of the database has one of the numbers or registrations. `forget`: what of the script's
   * cache is to be removed (patterns of its keys).
   */
  async set(trunks: (Trunk & { password?: string })[], dids: DidRange[], sites: EmergencySite[] = []): Promise<{ dispatcher: boolean; registrant: boolean; forget: string[] }> {
    const wantedSites = projectSites(sites, trunks)
    await this.opts.ready?.()
    return this.locked(async q => {
      const suspended = await this.suspended(q)
      // Removed: what another Gateway read before never comes back.
      if (suspended && !(await this.servers(q))) return { dispatcher: false, registrant: false, forget: [] }
      // Checked before any set is taken: a value of the sequence is never given back, even by a ROLLBACK.
      const checked = projectTrunks(trunks, dids, this.socket, this.advertise)
      await this.checkOthers(q, trunks, dids, checked.trunks.map(r => ({ trunkId: String(r[0]), aor: String(r[11]) })))
      const wanted = projectTrunks(trunks, dids, this.socket, this.advertise, await this.allocate(q, trunks))
      // Whose trunk a server is, for OpenSIPS (ADR 0036, route[trunk_in]).
      wanted.dispatcher = wanted.dispatcher.map(r => [...r.slice(0, 7), `tenant=${this.tenantId}`, ...r.slice(8)])
      wanted.dids.sort((a, b) => String(a[2]).localeCompare(String(b[2])) || String(a[0]).localeCompare(String(b[0])))
      // As current() reads them: by set (the servers of each trunk, then the sources), the highest priority first.
      wanted.dispatcher.sort((a, b) => Number(a[0]) - Number(b[0]) || Number(b[6]) - Number(a[6]))
      const now = await this.current(q)
      // One that OpenSIPS has not ended yet keeps its 0: releaseDomain, called again, finds it by that.
      const toEnd = new Set(now.registrant.filter(r => Number(r[8]) === 0).map(r => r[2]))
      wanted.registrant = wanted.registrant.map(r => [...r, suspended && !toEnd.has(r[2]) ? 1 : 0])
      const changed = {
        dispatcher: !sameRows(now.dispatcher, wanted.dispatcher),
        registrant: !sameRows(now.registrant, wanted.registrant),
        forget: ownersToForget(now, wanted)
      }
      const nowSites = await this.currentSites(q)
      if (!changed.dispatcher && !changed.registrant && sameRows(now.trunks, wanted.trunks) && sameRows(now.dids, wanted.dids) && sameRows(nowSites.sites, wantedSites.sites) && sameRows(nowSites.users, wantedSites.users)) return changed
      await this.deleteLoaded(q)
      await this.deleteOwned(q)
      for (const r of wanted.trunks)
        await q.query(
          'INSERT INTO trunks (tenant_id, id, setid, position, domain, number_format, assert_identity, auth_username, auth_password, auth_realm, codec_flags, default_number, reg_aor, allowed, countries, fallback) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)',
          [this.tenantId, ...r]
        )
      // In one statement: as many as the members of the organisation, while every other one waits for the lock.
      const column = (i: number) => wanted.dids.map(r => r[i])
      await q.query(
        'INSERT INTO dids (tenant_id, id, trunk_id, first_number, last_number, target, suffix_digits, fallback) SELECT $1, * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::int[], $8::text[])',
        [this.tenantId, ...[0, 1, 2, 3, 4, 5, 6].map(column)]
      )
      for (const r of wantedSites.sites) await q.query('INSERT INTO emergency_sites (tenant_id, id, trunk_id, number) VALUES ($1, $2, $3, $4)', [this.tenantId, ...r])
      for (const r of wantedSites.users) await q.query('INSERT INTO emergency_site_users (tenant_id, user_id, site_id) VALUES ($1, $2, $3)', [this.tenantId, ...r])
      for (const r of wanted.dispatcher) await q.query('INSERT INTO dispatcher (setid, destination, socket, state, probe_mode, weight, priority, attrs, description) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)', r)
      for (const r of wanted.registrant) await q.query('INSERT INTO registrant (registrar, proxy, aor, username, password, binding_URI, expiry, forced_socket, state) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)', r)
      return changed
    })
  }
}
