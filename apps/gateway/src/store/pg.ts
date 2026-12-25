import { randomBytes } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { MEMBER } from '../member-events.js'
import { workNumbersInUse } from '../work-numbers.js'
import { EMPTY_OUTBOUND, outboundVersion, staleOutbound } from '../outbound.js'
import { ALERT_DEDUP_MS, EVERY_TENANT, RecordingUnderWay, type TenantOrEvery, alertKey, clampLimit, type RecordingRecord, type AlertQuery, type AlertRecord, type StoredAlert, type ConferenceDecision, type VisioPerson, type VisioRecord, type VisioStatus, type ConferenceRecord, type DidRecord, type SiteRecord, type OutboundHand, type OutboundRecord, type OutboundRules, type HistoryEntry, type HistoryNearQuery, type HistoryPage, type HistoryQuery, type OperatorCdrOutcome, type OperatorCdrRecord, type OperatorCdrStats, type MappingSource, type ErasedCallsKept, type ProviderRecord, type IntegrationKind, type TenantIntegration, type PushSaveResult, type PushSubscriptionRecord, type ReplicaStore, type TicketIdentity, type TrunkRecord, type MappingChange, type UserMapping, type UserPresenceRecord, type VapidKeysRecord, type ClaimedDelivery, type WebhookAttemptResult, type WebhookClaimCaps, type WebhookClaimTime, allocateClaims, claimOrder, type WebhookDeliveryQuery, type WebhookLease, type WebhookSendQuota, type WebhookDeliveryRecord, type WebhookHealth, type WebhookQueueOptions, type WebhookStateChange, type WebhookStateEvent, type WebhookSubscriptionRecord, WEBHOOK_STATE_ROLE , type FencedLease, type NewTranscript, type TranscriptChange, type TranscriptLane, holderIn, holderOut, type TranscriptMatch, type TranscriptNotice, type TranscriptRecord, type CallFlowRecord } from './types.js'
import type { OperatorCdr, Recording, SupervisionLogEntry, WebhookEventType } from '@twake/telephony-types'
import { checkRange, claimsInUse, claimsOf, confirmedInUse, decided, stillDecided, type NumberDecisionRecord, type RefusalReason } from '../number-claims.js'
import { registrationOf, registrationTaken } from './registration.js'
import type { LeftErasure } from './types.js'

const MIGRATIONS = fileURLToPath(new URL('../../migrations/', import.meta.url))

interface NumberDecisionRow {
  tenant_id: string
  first_number: string
  last_number: string
  state: 'confirmed' | 'refused'
  reason: RefusalReason | null
  decided_at: Date
  decided_by: string
}
const numberDecisionOf = (r: NumberDecisionRow): NumberDecisionRecord => ({
  tenantId: r.tenant_id,
  first: r.first_number,
  last: r.last_number,
  ...(r.state === 'refused' ? { state: r.state, reason: r.reason ?? 'other' } : { state: r.state }),
  decidedAt: new Date(r.decided_at).toISOString(),
  decidedBy: r.decided_by
})
const NUMBER_ORDER = 'length(first_number), first_number'
// One change of the decisions at a time, of any tenant: what one reads of the others holds until it has written.
const NUMBER_DECISIONS_TURN = "SELECT pg_advisory_xact_lock(hashtextextended('number_decisions', 0))"
const TRUNK_REGISTRATIONS_TURN = "SELECT pg_advisory_xact_lock(hashtextextended('trunk_registrations', 0))"

// The rows as the tables hold them (migrations/), as pg hands them: timestamptz as Date, NULL as null. `query<Row>`
// is a claim the compiler cannot check: the storage contract (contract.ts), run against PostgreSQL, is what checks it.
type Timestamp = Date | string
type ProviderRow = { tenant_id: string; site: string; type: string; config: unknown; suspended: boolean }
type IntegrationRow = { tenant_id: string; kind: IntegrationKind; type: string; config: unknown; secrets_enc: string }
const integration = (r: IntegrationRow): TenantIntegration => ({ tenantId: r.tenant_id, kind: r.kind, type: r.type, config: r.config, secretsEnc: r.secrets_enc })
type MappingRow = { tenant_id: string; user_id: string; extension: string; display_name: string | null; department: string | null; source: MappingSource; synced_at: Timestamp | null }
type HistoryRow = { tenant_id: string; user_id: string; call_id: string; direction: HistoryEntry['direction']; remote_number: string; started_at: Timestamp; ended_at: Timestamp | null; duration_sec: number; state: HistoryEntry['state']; answered: boolean; conference: boolean; operator: string | null; operator_cdr: string | null; operator_only: boolean; operator_forwarded: boolean; voicemail: boolean; group_number: string | null; group_name: string | null }
type OperatorCdrRow = { tenant_id: string; operator: string; id: string; line: string; direction: HistoryEntry['direction']; forwarded: boolean; calling: string | null; called: string | null; started_at: Timestamp; duration_sec: number; outcome: OperatorCdrRecord['outcome'] | null; call_id: string | null; user_id: string | null; invalid: string | null }
type PresenceRow = { tenant_id: string; user_id: string; status: UserPresenceRecord['status']; since: Timestamp; until: Timestamp | null; message: string | null }
type VisioRow = { old_room: string; meet_room: string; tenant_id: string; owner_user_id: string; slug: string; url: string | null; state: VisioRecord['state']; created_at: Timestamp }
type VisioPersonRow = { old_room: string; key: string; position: number; number: string; kind: VisioPerson['kind']; status: VisioStatus; new_id: string | null; reason: string | null }
type ConferenceRow = { tenant_id: string; meeting_id: string; owner_user_id: string; pin: string | null; origin_call: string | null; decision: ConferenceDecision | null; created_at: Timestamp }
type PushRow = { tenant_id: string; user_id: string; endpoint: string; p256dh: string; auth: string; created_at: Timestamp }
type TrunkRow = { tenant_id: string; id: string; config: TrunkRecord['config']; password_enc: string | null }
type DidRow = { tenant_id: string; id: string; trunk_id: string; first_number: string; last_number: string; target: string | null; suffix_digits: number; fallback_target: string | null }
type OutboundRow = { tenant_id: string; policy: OutboundRecord['policy']; profiles: OutboundRecord['profiles']; assignments: OutboundRecord['assignments'] }
type AlertRow = { id: string; tenant_id: string; at: Timestamp; last_at: Timestamp; count: number; alert: AlertRecord['alert']; first_alert: AlertRecord['alert'] | null; acknowledged_at: Timestamp | null; acknowledged_by: string | null }
const ALERT_COLUMNS = 'id::text AS id, tenant_id, at, last_at, count, alert, first_alert, acknowledged_at, acknowledged_by'
const alertOf = (r: AlertRow): StoredAlert => ({
  id: r.id,
  tenantId: r.tenant_id,
  at: new Date(r.at).toISOString(),
  lastAt: new Date(r.last_at).toISOString(),
  count: r.count,
  alert: r.alert,
  first: r.first_alert ?? r.alert,
  ...(r.acknowledged_at ? { acknowledgedAt: new Date(r.acknowledged_at).toISOString() } : {}),
  ...(r.acknowledged_by ? { acknowledgedBy: r.acknowledged_by } : {})
})

type WebhookRow = {
  id: string
  tenant_id: string
  url: string
  events: WebhookEventType[]
  description: string | null
  enabled: boolean
  disabled_reason: string | null
  secret_enc: string
  secret_prev_enc: string | null
  secret_prev_until: Timestamp | null
  failures: number
  failing_since: Timestamp | null
  paused_until: Timestamp | null
  backlog: number
  backlog_at: Timestamp | null
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string | null
}
const webhookOf = (r: WebhookRow): WebhookSubscriptionRecord => ({
  tenantId: r.tenant_id,
  id: r.id,
  url: r.url,
  events: r.events,
  ...(r.description !== null ? { description: r.description } : {}),
  enabled: r.enabled,
  ...(r.disabled_reason === 'failing' ? { disabledReason: 'failing' as const } : {}),
  secretEnc: r.secret_enc,
  ...(r.secret_prev_enc !== null ? { secretPrevEnc: r.secret_prev_enc } : {}),
  ...(r.secret_prev_until !== null ? { secretPrevUntil: new Date(r.secret_prev_until).toISOString() } : {}),
  failures: r.failures,
  ...(r.failing_since !== null ? { failingSince: new Date(r.failing_since).toISOString() } : {}),
  ...(r.paused_until !== null ? { pausedUntil: new Date(r.paused_until).toISOString() } : {}),
  ...(r.backlog ? { backlog: r.backlog } : {}),
  ...(r.backlog_at !== null ? { backlogAt: new Date(r.backlog_at).toISOString() } : {}),
  createdAt: new Date(r.created_at).toISOString(),
  updatedAt: new Date(r.updated_at).toISOString(),
  ...(r.created_by !== null ? { createdBy: r.created_by } : {})
})
type DeliveryRow = {
  id: string
  tenant_id: string
  subscription_id: string
  event_id: string
  event_type: string
  body: string
  status: WebhookDeliveryRecord['status']
  attempts: number
  created_at: Timestamp
  next_attempt_at: Timestamp | null
  last_attempt_at: Timestamp | null
  last_status: number | null
  last_error: string | null
  delivered_at: Timestamp | null
}
const DELIVERY_COLUMNS = 'id, tenant_id, subscription_id, event_id, event_type, body, status, attempts, created_at, next_attempt_at, last_attempt_at, last_status, last_error, delivered_at'
const iso = (t: Timestamp) => new Date(t).toISOString()

interface TranscriptRow {
  tenant_id: string
  holder: string
  message_id: string
  extension: string
  received_at: Timestamp
  status: TranscriptRecord['status']
  reason: TranscriptRecord['reason'] | null
  text: string | null
  attempts: number
  next_at: Timestamp
  notice: TranscriptRecord['notice']
  notice_attempts: number
  notice_next_at: Timestamp
  notice_room: string | null
  notice_event: string | null
  notice_edit: string | null
  created_at: Timestamp
  updated_at: Timestamp
}
const transcriptOf = (r: TranscriptRow): TranscriptRecord => ({
  tenantId: r.tenant_id,
  holder: holderOut(r.holder),
  messageId: r.message_id,
  extension: r.extension,
  receivedAt: iso(r.received_at),
  status: r.status,
  ...(r.reason ? { reason: r.reason } : {}),
  ...(r.text !== null ? { text: r.text } : {}),
  attempts: r.attempts,
  nextAt: iso(r.next_at),
  notice: r.notice,
  noticeAttempts: r.notice_attempts,
  noticeNextAt: iso(r.notice_next_at),
  ...(r.notice_room ? { noticeRoom: r.notice_room } : {}),
  ...(r.notice_event ? { noticeEvent: r.notice_event } : {}),
  ...(r.notice_edit ? { noticeEdit: r.notice_edit } : {}),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at)
})
interface RecordingRow {
  id: string
  tenant_id: string
  extension: string
  user_id: string | null
  display_name: string | null
  call_id: string
  started_by: string
  started_at: Timestamp
  ended_at: Timestamp | null
  state: Recording['state']
  size_bytes: string | null
}
const RECORDING_COLUMNS = 'id, tenant_id, extension, user_id, display_name, call_id, started_by, started_at, ended_at, state, size_bytes'
const recordingOf = (r: RecordingRow): RecordingRecord => ({
  id: r.id,
  tenantId: r.tenant_id,
  extension: r.extension,
  ...(r.user_id ? { userId: r.user_id } : {}),
  ...(r.display_name ? { displayName: r.display_name } : {}),
  callId: r.call_id,
  startedBy: r.started_by,
  startedAt: iso(r.started_at),
  ...(r.ended_at ? { endedAt: iso(r.ended_at) } : {}),
  state: r.state,
  ...(r.size_bytes !== null ? { sizeBytes: Number(r.size_bytes) } : {})
})
/** The columns a change of a transcription may set (updateTranscript). */
const TRANSCRIPT_COLUMNS: Record<keyof TranscriptChange, string> = { status: 'status', reason: 'reason', text: 'text', attempts: 'attempts', nextAt: 'next_at', notice: 'notice', noticeAttempts: 'notice_attempts', noticeNextAt: 'notice_next_at', noticeRoom: 'notice_room', noticeEvent: 'notice_event', noticeEdit: 'notice_edit' }
/** Whether the lease ($1 role, $2 holder, $3 generation) is held now within its write window: in the statement that writes. */
const LEASE_HELD = 'EXISTS (SELECT 1 FROM webhook_leases WHERE role = $1 AND holder = $2 AND generation = $3 AND write_from <= clock_timestamp() AND write_until > clock_timestamp())'
const deliveryOf = (r: DeliveryRow): WebhookDeliveryRecord => ({
  tenantId: r.tenant_id,
  id: r.id,
  subscriptionId: r.subscription_id,
  eventId: r.event_id,
  eventType: r.event_type,
  body: r.body,
  status: r.status,
  attempts: r.attempts,
  createdAt: iso(r.created_at),
  ...(r.next_attempt_at ? { nextAttemptAt: iso(r.next_attempt_at) } : {}),
  ...(r.last_attempt_at ? { lastAttemptAt: iso(r.last_attempt_at) } : {}),
  ...(r.last_status !== null ? { lastStatus: r.last_status } : {}),
  ...(r.last_error !== null ? { lastError: r.last_error } : {}),
  ...(r.delivered_at ? { deliveredAt: iso(r.delivered_at) } : {})
})
/** A new delivery's id, drawn by PostgreSQL (gen_random_uuid, PostgreSQL 13 and later). */
const NEW_DELIVERY_ID = "'dlv_' || replace(gen_random_uuid()::text, '-', '')"
/** Deliveries removed per statement by the purge. */
const PURGE_BATCH = 5_000
/**
 * A time written to the microsecond in UTC, whatever the DateStyle and TimeZone of the session (fourth review 10b,
 * n°8): `::text` follows DateStyle, and an abbreviated zone (IST) is read back as another one.
 */
const UTC_TEXT = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'

const toEntry = (r: HistoryRow): HistoryEntry => ({
  tenantId: r.tenant_id,
  userId: r.user_id,
  callId: r.call_id,
  direction: r.direction,
  remoteNumber: r.remote_number,
  startedAt: new Date(r.started_at).toISOString(),
  ...(r.ended_at ? { endedAt: new Date(r.ended_at).toISOString() } : {}),
  durationSec: r.duration_sec,
  state: r.state,
  answered: r.answered,
  ...(r.conference ? { conference: true } : {}),
  ...(r.operator ? { operator: r.operator } : {}),
  ...(r.operator_cdr ? { operatorCdr: r.operator_cdr } : {}),
  ...(r.operator_only ? { operatorOnly: true } : {}),
  ...(r.operator_forwarded ? { operatorForwarded: true } : {}),
  ...(r.voicemail ? { voicemail: true } : {}),
  ...(r.group_number ? { group: { number: r.group_number, ...(r.group_name ? { name: r.group_name } : {}) } } : {})
})

const toOperatorCdr = (r: OperatorCdrRow): OperatorCdrRecord => ({
  tenantId: r.tenant_id,
  operator: r.operator,
  id: r.id,
  line: r.line,
  direction: r.direction,
  ...(r.calling !== null ? { calling: r.calling } : {}),
  ...(r.called !== null ? { called: r.called } : {}),
  startedAt: new Date(r.started_at).toISOString(),
  durationSec: r.duration_sec,
  ...(r.forwarded ? { forwarded: true as const } : {}),
  ...(r.invalid !== null ? { invalid: r.invalid } : {}),
  ...(r.outcome ? { outcome: r.outcome } : {}),
  ...(r.call_id ? { callId: r.call_id } : {}),
  ...(r.user_id ? { userId: r.user_id } : {})
})

/** The advisory lock of a person's history: their erasure, and an entry known from the operator alone (review 10b, n°1). */
const historyLock = (tenantId: string, userId: string) => `call_history|${tenantId}|${userId}`

/** The window of matchCdrs (RECONCILE_EARLY_MS, RECONCILE_LATE_MS), in SQL: an erased entry would take a record in it. */
const NEAR_WINDOW = "c.started_at >= h.started_at - interval '60 seconds' AND c.started_at <= coalesce(h.ended_at, h.started_at) + interval '60 seconds'"

/** A deadlock's victim (40P01) or a serialization failure (40001): rolled back whole, safe to run again. */
const retryable = (err: unknown) => {
  const code = (err as { code?: unknown } | null)?.code
  return code === '40P01' || code === '40001'
}

/**
 * The methods that run with the role of the system, which sees the rows of every tenant. One that is not here cannot
 * have it (PgStore.system): add to it only what no tenant can do for itself.
 */
export const SYSTEM_METHODS = {
  /** Start and periodic jobs. */
  jobs: ['tenantsWithState', 'listProviders','listTenantIntegrations', 'purgeAlerts', 'purgeErasures', 'purgeOperatorCdrs', 'purgeSupervisionLog', 'purgeWebhookDeliveries', 'deletePurgedRecordings', 'listRecordingsUnderWay', 'listRecordingsToErase'],
  /** The queue every Gateway shares. */
  queue: ['claimWebhookDeliveries', 'sweepWebhookDeliveries', 'completeWebhookDelivery'],
  /** Rows found by a key of their own, unique in the deployment. */
  byKey: [
    'claimConference', 'findConference', 'setConferencePin', 'replaceConferencePin', 'decideConference', 'deleteConference',
    'claimVisio', 'moveVisioPerson', 'setVisioState', 'deleteVisio',
    'savePushSubscription', 'deletePushEndpoint', 'putTicket', 'takeTicket'
  ],
  /** What the platform reads and decides of every organisation. */
  platform: ['listAllNumberDecisions', 'decideNumbers', 'confirmNumbersInUse'],
  /** What is one tenant's in the whole deployment: a tenant's write reads whether another one has it. */
  unique: ['upsertTrunk', 'upsertTrunks'],
  /** What belongs to no tenant. */
  deployment: ['getVapidKeys', 'initVapidKeys', 'revokeSession', 'isSessionRevoked', 'allowRate', 'runExclusive']
} as const satisfies Record<string, readonly (keyof PgStore)[]>
type SystemMethod = (typeof SYSTEM_METHODS)[keyof typeof SYSTEM_METHODS][number]
type Scope = string | { system: SystemMethod }

/**
 * The tables the role of the tenants reads and writes. Named one by one: the SIP server's tables, which have a
 * `tenant_id` too, can be in the same schema.
 */
export const TENANT_TABLES = [
  'call_flow_configs', 'call_history', 'conferences', 'direct_numbers', 'history_erased_calls', 'history_erasures', 'number_changes', 'number_decisions', 'operator_cdrs', 'operator_state', 'outbound_policies',
  'provider_configs', 'push_subscriptions', 'recordings', 'sip_credentials', 'site_members', 'sites', 'supervision_log', 'telephony_alerts', 'tenant_integrations', 'trunk_configs', 'user_mappings', 'user_presence',
  'visio_people', 'visios', 'voicemail_transcripts', 'webhook_deliveries', 'webhook_domains', 'webhook_sends', 'webhook_state', 'webhook_subscriptions'
] as const
const TENANT_SEQUENCES = ['provider_configs_id_seq', 'supervision_log_id_seq', 'telephony_alerts_id_seq']

/** PostgreSQL store. Every statement is parameterised and carries the tenant. */
export class PgStore implements ReplicaStore {
  /** With the role of the tenants. */
  private readonly pool: pg.Pool
  /** With the role that owns the tables. The same pool as `pool` when there is one role. */
  private readonly systemPool: pg.Pool
  private readonly pools: pg.Pool[]
  /** The lease of the webhook states and the clock, on a connection of their own (never behind a rush of writes). */
  private readonly leasePool: pg.Pool
  /** Transactions run again after a deadlock or a serialization failure (inTransaction): read by the tests. */
  private retried = 0

  constructor(
    connectionString: string,
    private readonly log: { warn(what: unknown, message?: string): void } = console,
    systemConnectionString?: string
  ) {
    this.pool = new pg.Pool({ connectionString, max: 10 })
    // The same address given twice is two pools: checkTenantRole then refuses it.
    this.systemPool = systemConnectionString === undefined ? this.pool : new pg.Pool({ connectionString: systemConnectionString, max: 10 })
    this.leasePool = new pg.Pool({ connectionString: systemConnectionString ?? connectionString, max: 1 })
    this.pools = [...new Set([this.pool, this.systemPool, this.leasePool])]
    // Times read and written in ISO whatever the server's or the role's DateStyle (fourth review 10b, n°8): pg reads
    // ISO dates only, and a time sent back as text must read as the same one. Queued before any query of the client.
    for (const pool of this.pools) pool.on('connect', client => void client.query("SET DateStyle = 'ISO, MDY'").catch(() => undefined))
    // Postgres closing an idle connection (restart, failover, kill) is emitted on the pool: without a listener it ends the process. The pool drops that client and connects again on the next query.
    for (const pool of this.pools) pool.on('error', err => this.log.warn({ err }, 'postgres closed an idle connection, the pool reconnects on the next query'))
    // The same for a connection in use, which the pool does not listen to. Nothing to log: its queries reject.
    for (const pool of this.pools) pool.on('connect', client => void client.on('error', () => undefined))
  }

  /**
   * Applies the SQL files of migrations/ not yet applied, in order, each in a transaction: one Gateway at a time (two
   * started at once, the second waits, then finds them applied). The wait is said every `waitLogMs` (a Gateway stuck
   * in a migration holds the others): `log` (the store's logger by default).
   */
  async migrate(options: { waitLogMs?: number; pollMs?: number; log?: (message: string) => void } = {}) {
    const client = await this.systemPool.connect()
    let failure: unknown
    let locked = false
    try {
      const started = Date.now()
      let said = started
      for (;;) {
        const { rows } = await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(hashtextextended('schema_migrations', 0)) AS ok")
        if (rows[0]?.ok) break
        if (Date.now() - said >= (options.waitLogMs ?? 10_000)) {
          said = Date.now()
          ;(options.log ?? (message => this.log.warn(message)))(`database migrations: waiting for another Gateway that applies them (${Math.round((said - started) / 1000)} s)`)
        }
        await new Promise(resolve => setTimeout(resolve, options.pollMs ?? 250))
      }
      locked = true
      await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
      const done = new Set((await client.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map(r => r.name))
      for (const file of (await readdir(MIGRATIONS)).filter(f => f.endsWith('.sql')).sort()) {
        if (done.has(file)) continue
        try {
          await client.query('BEGIN')
          await client.query(await readFile(MIGRATIONS + file, 'utf8'))
          await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file])
          await client.query('COMMIT')
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined)
          throw Object.assign(error as Error, { migration: file })
        }
      }
      if (this.pool !== this.systemPool) {
        await this.checkTenantRole()
        await this.grantTenantRole(client)
      }
    } catch (err) {
      failure = err
      throw err
    } finally {
      // The lock goes with the session too: a client released broken (destroyed) gives it back. An unlock that fails
      // never hides why the migration did.
      if (locked && !failure) await client.query("SELECT pg_advisory_unlock(hashtextextended('schema_migrations', 0))").catch((err: unknown) => (failure = err))
      client.release(failure !== undefined)
    }
  }

  /** Refuses a role that row level security would not hold. Asked on its own connection: the tables it names are those its requests use. */
  private async checkTenantRole() {
    // MEMBER, not USAGE: a role that does not inherit can still take the other with SET ROLE.
    const { rows } = await this.pool.query<{ role: string; name: string; why: string }>(
      `SELECT current_user AS role, r.rolname AS name, CASE WHEN r.rolsuper THEN 'is a superuser' WHEN r.rolbypassrls THEN 'has BYPASSRLS' ELSE 'owns ' || o.tables END AS why
       FROM pg_roles r CROSS JOIN LATERAL (SELECT string_agg(c.relname, ', ' ORDER BY c.relname) AS tables FROM pg_class c WHERE c.oid = ANY($1::regclass[]) AND c.relowner = r.oid) o
       WHERE (r.rolsuper OR r.rolbypassrls OR o.tables IS NOT NULL) AND pg_has_role(r.oid, 'MEMBER')
       ORDER BY r.rolname <> current_user, r.rolname LIMIT 1`,
      [TENANT_TABLES]
    )
    const found = rows[0]
    if (found) throw new Error(`With SYSTEM_DATABASE_URL, DATABASE_URL takes a role that is not a superuser, has no BYPASSRLS and owns no table: ${found.role} ${found.name === found.role ? '' : `is a member of ${found.name}, which `}${found.why} (docs/CONFIGURATION.md)`)
  }

  private async grantTenantRole(owner: pg.PoolClient) {
    const { rows } = await this.pool.query<{ role: string }>('SELECT current_user AS role')
    const role = pg.escapeIdentifier(rows[0]!.role)
    // The lease is read in the statements it guards (LEASE_HELD).
    await owner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${TENANT_TABLES.join(', ')} TO ${role};
      GRANT SELECT ON webhook_leases TO ${role};
      GRANT USAGE ON SEQUENCE ${TENANT_SEQUENCES.join(', ')} TO ${role}`)
    // A schema this role cannot use, or does not search, stops the start rather than each request.
    await this.pool.query(`SELECT FROM ${TENANT_TABLES[0]} LIMIT 0`)
  }

  private system(_method: SystemMethod) {
    return this.systemPool
  }

  async listProviders(): Promise<ProviderRecord[]> {
    const { rows } = await this.system('listProviders').query<ProviderRow>('SELECT tenant_id, site, type, config, suspended FROM provider_configs ORDER BY id')
    return rows.map(r => ({ tenantId: r.tenant_id, site: r.site, type: r.type, config: r.config, ...(r.suspended ? { suspended: true as const } : {}) }))
  }

  async upsertProvider(r: ProviderRecord) {
    await this.queryAs(
      r.tenantId,
      `INSERT INTO provider_configs (tenant_id, site, type, config, suspended) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id, site) DO UPDATE SET type = EXCLUDED.type, config = EXCLUDED.config, suspended = EXCLUDED.suspended`,
      [r.tenantId, r.site ?? 'default', r.type, JSON.stringify(r.config), !!r.suspended]
    )
  }

  async getTenantIntegration(tenantId: string, kind: IntegrationKind) {
    const { rows } = await this.queryAs<IntegrationRow>(tenantId, 'SELECT tenant_id, kind, type, config, secrets_enc FROM tenant_integrations WHERE tenant_id = $1 AND kind = $2', [tenantId, kind])
    return rows[0] && integration(rows[0])
  }

  async listTenantIntegrations(kind: IntegrationKind) {
    const { rows } = await this.system('listTenantIntegrations').query<IntegrationRow>('SELECT tenant_id, kind, type, config, secrets_enc FROM tenant_integrations WHERE kind = $1 ORDER BY tenant_id', [kind])
    return rows.map(integration)
  }

  async upsertTenantIntegration(r: TenantIntegration) {
    await this.queryAs(
      r.tenantId,
      `INSERT INTO tenant_integrations (tenant_id, kind, type, config, secrets_enc) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id, kind) DO UPDATE SET type = EXCLUDED.type, config = EXCLUDED.config, secrets_enc = EXCLUDED.secrets_enc`,
      [r.tenantId, r.kind, r.type, JSON.stringify(r.config), r.secretsEnc]
    )
  }

  async deleteTenantIntegration(tenantId: string, kind: IntegrationKind) {
    const res = await this.queryAs(tenantId, 'DELETE FROM tenant_integrations WHERE tenant_id = $1 AND kind = $2', [tenantId, kind])
    return (res.rowCount ?? 0) > 0
  }

  private mapping(r: MappingRow | undefined): UserMapping | null {
    if (!r) return null
    return {
      tenantId: r.tenant_id,
      userId: r.user_id,
      extension: r.extension,
      ...(r.display_name ? { displayName: r.display_name } : {}),
      ...(r.department ? { department: r.department } : {}),
      source: r.source,
      ...(r.synced_at ? { syncedAt: new Date(r.synced_at).toISOString() } : {})
    }
  }

  async getMappingByUser(tenantId: string, userId: string) {
    const { rows } = await this.queryAs<MappingRow>(tenantId, 'SELECT * FROM user_mappings WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])
    return this.mapping(rows[0])
  }

  async getMappingByExtension(tenantId: string, extension: string) {
    const { rows } = await this.queryAs<MappingRow>(tenantId, 'SELECT * FROM user_mappings WHERE tenant_id = $1 AND extension = $2', [tenantId, extension])
    return this.mapping(rows[0])
  }

  async upsertMapping(m: UserMapping) {
    await this.inTransaction(m.tenantId, async client => {
      await this.upsertMappingIn(client, m)
      await this.stampNumberChanges(client, m.tenantId)
    })
  }

  /**
   * The rows of `number_changes` a change of mappings writes are dated 'infinity' until this, just before its COMMIT:
   * now() would be the time of its BEGIN, and a call of the operator that started while it ran (waiting on locks
   * perhaps) would pass for one after the change, in the history of whom the extension rings now. Rows of other
   * transactions not committed yet are not seen; committed, they carry their own time.
   */
  private async stampNumberChanges(client: pg.PoolClient, tenantId: string) {
    await client.query("UPDATE number_changes SET changed_at = clock_timestamp() WHERE tenant_id = $1 AND kind = 'extension' AND changed_at = 'infinity'", [tenantId])
  }

  private async upsertMappingIn(client: pg.PoolClient, m: UserMapping) {
    const { rows } = await client.query<{ extension: string }>('SELECT extension FROM user_mappings WHERE tenant_id = $1 AND user_id = $2 FOR UPDATE', [m.tenantId, m.userId])
    await client.query(
      `INSERT INTO user_mappings (tenant_id, user_id, extension, display_name, department, source, synced_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (tenant_id, user_id) DO UPDATE SET extension = EXCLUDED.extension, display_name = EXCLUDED.display_name,
         department = EXCLUDED.department, source = EXCLUDED.source, synced_at = EXCLUDED.synced_at`,
      [m.tenantId, m.userId, m.extension, m.displayName ?? null, m.department ?? null, m.source ?? 'manual', m.syncedAt ?? null]
    )
    const before = rows[0]?.extension
    if (before === m.extension) return
    // The extension it had changes hands (second review 10b, n°3); the one it takes too, when someone held it lately.
    // Dated at the COMMIT (stampNumberChanges).
    if (before !== undefined) await client.query("INSERT INTO number_changes (tenant_id, kind, first_number, last_number, changed_at) VALUES ($1, 'extension', $2, $2, 'infinity')", [m.tenantId, before])
    await client.query(
      `INSERT INTO number_changes (tenant_id, kind, first_number, last_number, changed_at)
       SELECT $1, 'extension', $2, $2, 'infinity' WHERE EXISTS (SELECT 1 FROM number_changes WHERE tenant_id = $1 AND kind = 'extension' AND first_number = $2)`,
      [m.tenantId, m.extension]
    )
  }

  async applyMappings(tenantId: string, change: MappingChange) {
    if (change.write.some(m => m.tenantId !== tenantId)) throw new Error('applyMappings: a mapping of another tenant')
    return this.inTransaction(tenantId, async client => {
      const failed: { userId: string; err: unknown }[] = []
      for (const r of change.remove) await this.deleteMappingIn(client, tenantId, r.userId, r.left ? { left: true } : {})
      for (const m of change.write) {
        // Each write on its own: one refused leaves the others, and the removals, as they are.
        await client.query('SAVEPOINT mapping_write')
        try {
          await this.upsertMappingIn(client, m)
          await client.query('RELEASE SAVEPOINT mapping_write')
        } catch (err) {
          if (retryable(err)) throw err
          await client.query('ROLLBACK TO SAVEPOINT mapping_write')
          failed.push({ userId: m.userId, err })
        }
      }
      await this.stampNumberChanges(client, tenantId)
      return { failed }
    })
  }

  async listMappings(tenantId: string) {
    const { rows } = await this.queryAs<MappingRow>(tenantId, 'SELECT * FROM user_mappings WHERE tenant_id = $1 ORDER BY user_id', [tenantId])
    return rows.map(r => this.mapping(r)!)
  }

  async deleteMapping(tenantId: string, userId: string, opts: { left?: boolean } = {}) {
    await this.inTransaction(tenantId, async client => {
      await this.deleteMappingIn(client, tenantId, userId, opts)
      await this.stampNumberChanges(client, tenantId)
    })
  }

  private async deleteMappingIn(client: pg.PoolClient, tenantId: string, userId: string, opts: { left?: boolean }) {
    // What was told of their presence goes with them (it is kept otherwise, whatever its age).
    // Its extension changes hands (second review 10b, n°3).
    // Dated at the COMMIT (stampNumberChanges).
    await client.query(
      "INSERT INTO number_changes (tenant_id, kind, first_number, last_number, changed_at) SELECT tenant_id, 'extension', extension, extension, 'infinity' FROM user_mappings WHERE tenant_id = $1 AND user_id = $2",
      [tenantId, userId]
    )
    await client.query('DELETE FROM user_mappings WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])
    // Their erasure goes with them once they left (third review 10b, n°3): neither who nor their numbers are kept.
    // Given another extension, it stays (fourth review n°2).
    if (opts.left) await client.query('DELETE FROM history_erasures WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])
    await client.query('DELETE FROM webhook_state WHERE tenant_id = $1 AND subject = $2', [tenantId, `presence:${userId}`])
  }

  async addHistory(e: HistoryEntry) {
    await this.inTransaction(e.tenantId, client => this.addHistoryIn(client, e))
  }

  private async addHistoryIn(client: pg.PoolClient, e: HistoryEntry) {
    await client.query(
      `INSERT INTO call_history (tenant_id, user_id, call_id, direction, remote_number, started_at, ended_at, duration_sec, state, answered, conference, operator, operator_cdr, operator_only, operator_forwarded, voicemail, group_number, group_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) ON CONFLICT DO NOTHING`,
      [e.tenantId, e.userId, e.callId, e.direction, e.remoteNumber, e.startedAt, e.endedAt ?? null, e.durationSec, e.state, e.answered, e.conference === true, e.operator ?? null, e.operatorCdr ?? null, e.operatorOnly === true, e.operatorForwarded === true, e.voicemail === true, e.group?.number ?? null, e.group?.name ?? null]
    )
  }

  async listHistory(tenantId: string, userId: string, q: HistoryQuery = {}): Promise<HistoryPage> {
    const limit = clampLimit(q.limit)
    const where = ['tenant_id = $1', 'user_id = $2']
    const args: unknown[] = [tenantId, userId]
    const add = (sql: string, value: unknown) => {
      args.push(value)
      where.push(sql.replace('?', `$${args.length}`))
    }
    if (q.direction) add('direction = ?', q.direction)
    if (q.status === 'missed') where.push("direction = 'inbound' AND answered = false AND state = 'missed'")
    if (q.status === 'declined') where.push("direction = 'inbound' AND answered = false AND state = 'rejected'")
    if (q.status === 'answered') where.push('answered = true')
    if (q.status === 'failed') where.push("state = 'failed'")
    if (q.number) add("remote_number LIKE '%' || ? || '%'", q.number.replace(/[\\%_]/g, c => `\\${c}`))
    if (q.from) add('started_at >= ?', q.from)
    if (q.to) add('started_at <= ?', q.to)
    if (q.before) add('started_at < ?', q.before)
    args.push(limit + 1)
    const { rows } = await this.queryAs<HistoryRow>(tenantId, `SELECT * FROM call_history WHERE ${where.join(' AND ')} ORDER BY started_at DESC LIMIT $${args.length}`, args)
    const items = rows.slice(0, limit).map(toEntry)
    return { items, ...(rows.length > limit ? { next: items.at(-1)!.startedAt } : {}) }
  }

  async deleteHistory(tenantId: string, userId: string, numbers: readonly string[] = [], calls?: ErasedCallsKept) {
    return this.inTransaction(tenantId, client => this.deleteHistoryIn(client, tenantId, userId, numbers, calls))
  }

  async eraseLeft(tenantId: string, userId: string, opts: { while: { key: string; value: unknown }[]; keep: readonly string[]; mark: { key: string; value: unknown } }): Promise<LeftErasure | null> {
    return this.inTransaction(tenantId, async client => {
      // Locked, in one order: whoever changes one of them meanwhile waits for the end, or came first and is seen.
      for (const w of [...opts.while].sort((a, b) => (a.key < b.key ? -1 : 1))) {
        const { rowCount } = await client.query('SELECT 1 FROM operator_state WHERE tenant_id = $1 AND key = $2 AND value = $3::jsonb FOR UPDATE', [tenantId, w.key, JSON.stringify(w.value)])
        if (!rowCount) return null
      }
      const history = await this.deleteHistoryIn(client, tenantId, userId, [], undefined)
      const webhooks = await client.query("DELETE FROM webhook_deliveries WHERE tenant_id = $1 AND subject_user = $2 AND status <> 'pending'", [tenantId, userId])
      await client.query("UPDATE webhook_deliveries SET erase_body = true WHERE tenant_id = $1 AND subject_user = $2 AND status = 'pending'", [tenantId, userId])
      await client.query('DELETE FROM webhook_state WHERE tenant_id = $1 AND subject = $2', [tenantId, `presence:${userId}`])
      const gone = async (sql: string, more: unknown[] = []) => (await client.query(sql, [tenantId, userId, ...more])).rowCount ?? 0
      const status = await gone('DELETE FROM user_presence WHERE tenant_id = $1 AND user_id = $2')
      const sites = await gone('DELETE FROM site_members WHERE tenant_id = $1 AND user_id = $2')
      const secrets = await gone('DELETE FROM sip_credentials WHERE tenant_id = $1 AND user_id = $2')
      const rooms =
        (await gone('DELETE FROM conferences WHERE tenant_id = $1 AND owner_user_id = $2 AND meeting_id <> ALL($3::text[])', [[...opts.keep]])) +
        (await gone("DELETE FROM visios WHERE tenant_id = $1 AND owner_user_id = $2 AND state <> 'running' AND meet_room <> ALL($3::text[])", [[...opts.keep]]))
      const { rows } = await client.query<{ n: string }>(
        'SELECT (SELECT count(*) FROM conferences WHERE tenant_id = $1 AND owner_user_id = $2) + (SELECT count(*) FROM visios WHERE tenant_id = $1 AND owner_user_id = $2) AS n',
        [tenantId, userId]
      )
      const roomsKept = Number(rows[0]?.n ?? 0)
      if (!roomsKept)
        await client.query(
          'INSERT INTO operator_state (tenant_id, key, value, updated_at) VALUES ($1, $2, $3::jsonb, now()) ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
          [tenantId, opts.mark.key, JSON.stringify(opts.mark.value)]
        )
      return { history, status, webhooks: webhooks.rowCount ?? 0, sites, secrets, rooms, roomsKept }
    })
  }

  async tenantsWithState(prefix: string) {
    const { rows } = await this.system('tenantsWithState').query<{ tenant_id: string }>('SELECT DISTINCT tenant_id FROM operator_state WHERE left(key, length($1)) = $1 ORDER BY tenant_id', [prefix])
    return rows.map(r => r.tenant_id)
  }

  private async deleteHistoryIn(client: pg.PoolClient, tenantId: string, userId: string, numbers: readonly string[], calls: ErasedCallsKept | undefined) {
    {
      // When, kept with the erasure: an orphan settled meanwhile waits for it, and sees it (settleOperatorCdrs).
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [historyLock(tenantId, userId)])
      // The operator's records it changes, locked first, all in one order (third review 10b, n°13: as settleOperatorCdrs
      // locks them): never two transactions holding one each of two records.
      await client.query(
        `SELECT 1 FROM operator_cdrs c WHERE c.tenant_id = $1 AND (
            c.user_id = $2 OR c.call_id IN (SELECT call_id FROM call_history WHERE tenant_id = $1 AND user_id = $2)
            OR (c.started_at < now() AND (c.calling = ANY($3::text[]) OR c.called = ANY($3::text[])))
            OR (c.outcome IS NULL AND EXISTS (
              SELECT 1 FROM call_history h WHERE h.tenant_id = $1 AND h.user_id = $2 AND h.direction = c.direction
                AND h.remote_e164 = e164_of(CASE WHEN c.direction = 'inbound' THEN c.calling ELSE c.called END) AND ${NEAR_WINDOW})))
          ORDER BY c.operator, c.id FOR UPDATE OF c`,
        [tenantId, userId, [...numbers]]
      )
      await client.query(
        `INSERT INTO history_erasures (tenant_id, user_id, erased_at, numbers) VALUES ($1, $2, now(), $3::text[])
         ON CONFLICT (tenant_id, user_id) DO UPDATE SET erased_at = EXCLUDED.erased_at, numbers = EXCLUDED.numbers`,
        [tenantId, userId, [...numbers]]
      )
      // The operator's records of their calls keep no number of them (kept as read, never read again): reconciled with
      // their entries; to or from their direct numbers before now; not reconciled yet, one of their entries would take
      // (second review 10b, n°2: an outbound call presented with a trunk's number). Those not reconciled: `erased`.
      await client.query(
        `UPDATE operator_cdrs SET calling = NULL, called = NULL WHERE tenant_id = $1 AND (user_id = $2 OR call_id IN (SELECT call_id FROM call_history WHERE tenant_id = $1 AND user_id = $2))`,
        [tenantId, userId]
      )
      if (numbers.length)
        await client.query(
          `UPDATE operator_cdrs SET calling = NULL, called = NULL, outcome = coalesce(outcome, 'erased')
            WHERE tenant_id = $1 AND started_at < now() AND (calling = ANY($2::text[]) OR called = ANY($2::text[]))`,
          [tenantId, [...numbers]]
        )
      await client.query(
        `UPDATE operator_cdrs c SET calling = NULL, called = NULL, outcome = 'erased'
          WHERE c.tenant_id = $1 AND c.outcome IS NULL AND EXISTS (
            SELECT 1 FROM call_history h WHERE h.tenant_id = $1 AND h.user_id = $2 AND h.direction = c.direction
              AND h.remote_e164 = e164_of(CASE WHEN c.direction = 'inbound' THEN c.calling ELSE c.called END) AND ${NEAR_WINDOW})`,
        [tenantId, userId]
      )
      // When they were, without a number but a keyed print of it (third review n°5): a record read later that no other
      // entry takes is erased too. Only as asked (n°3): an organisation with an operator, the entries a record read
      // later may be of.
      if (calls) {
        const { rows: remotes } = await client.query<{ e164: string }>('SELECT DISTINCT remote_e164 AS e164 FROM call_history WHERE tenant_id = $1 AND user_id = $2 AND started_at >= $3 AND remote_e164 IS NOT NULL', [
          tenantId,
          userId,
          calls.since
        ])
        const keys = calls.keyOf ? remotes.map(r => ({ e164: r.e164, key: calls.keyOf!(r.e164) })) : []
        await client.query(
          `INSERT INTO history_erased_calls (tenant_id, direction, started_at, ended_at, remote_key)
           SELECT h.tenant_id, h.direction, h.started_at, coalesce(h.ended_at, h.started_at), k.key
             FROM call_history h LEFT JOIN jsonb_to_recordset($4::jsonb) AS k(e164 text, key text) ON k.e164 = h.remote_e164
            WHERE h.tenant_id = $1 AND h.user_id = $2 AND h.started_at >= $3`,
          [tenantId, userId, calls.since, JSON.stringify(keys)]
        )
      }
      const r = await client.query('DELETE FROM call_history WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])
      return r.rowCount ?? 0
    }
  }

  async historyErasedAt(tenantId: string, userId: string) {
    const { rows } = await this.queryAs<{ erased_at: Timestamp }>(tenantId, 'SELECT erased_at FROM history_erasures WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])
    return rows[0] ? new Date(rows[0].erased_at).toISOString() : undefined
  }

  async numbersErasedAt(tenantId: string, numbers: readonly string[]) {
    if (!numbers.length) return new Map<string, string>()
    const { rows } = await this.queryAs<{ number: string; at: Timestamp }>(
      tenantId,
      'SELECT n AS number, max(e.erased_at) AS at FROM history_erasures e, unnest(e.numbers) AS n WHERE e.tenant_id = $1 AND n = ANY($2::text[]) GROUP BY n',
      [tenantId, [...numbers]]
    )
    return new Map(rows.map(r => [r.number, new Date(r.at).toISOString()]))
  }

  async erasedCalls(tenantId: string, from: string, to: string) {
    const { rows } = await this.queryAs<{ direction: HistoryEntry['direction']; started_at: Timestamp; ended_at: Timestamp; remote_key: string | null }>(
      tenantId,
      'SELECT direction, started_at, ended_at, remote_key FROM history_erased_calls WHERE tenant_id = $1 AND started_at >= $2 AND started_at <= $3',
      [tenantId, from, to]
    )
    return rows.map(r => ({ direction: r.direction, startedAt: new Date(r.started_at).toISOString(), endedAt: new Date(r.ended_at).toISOString(), ...(r.remote_key ? { remoteKey: r.remote_key } : {}) }))
  }

  async numberChangedAt(tenantId: string, extension: string, number: string) {
    const { rows } = await this.queryAs<{ at: Timestamp | null }>(
      tenantId,
      `SELECT max(changed_at) AS at FROM number_changes WHERE tenant_id = $1
          AND ((kind = 'extension' AND first_number = $2) OR (kind = 'did' AND length(first_number) = length($3) AND first_number <= $3 AND last_number >= $3))`,
      [tenantId, extension, number]
    )
    return rows[0]?.at ? new Date(rows[0].at).toISOString() : undefined
  }

  async numberChanged(tenantId: string, number: string) {
    await this.queryAs(tenantId, "INSERT INTO number_changes (tenant_id, kind, first_number, last_number) VALUES ($1, 'did', $2, $2)", [tenantId, number])
  }

  async knownOperatorCdrs(tenantId: string, operator: string, ids: readonly string[]) {
    if (!ids.length) return []
    const { rows } = await this.queryAs<{ id: string }>(tenantId, 'SELECT id FROM operator_cdrs WHERE tenant_id = $1 AND operator = $2 AND id = ANY($3::text[])', [tenantId, operator, ids])
    return rows.map(r => r.id)
  }

  async addOperatorCdrs(tenantId: string, operator: string, cdrs: readonly OperatorCdr[]) {
    if (!cdrs.length) return
    await this.queryAs(
      tenantId,
      `INSERT INTO operator_cdrs (tenant_id, operator, id, line, direction, forwarded, calling, called, started_at, duration_sec, invalid)
       SELECT $1, $2, c.id, c.line, c.direction, c.forwarded, c.calling, c.called, c.started_at, c.duration_sec, c.invalid
         FROM jsonb_to_recordset($3::jsonb) AS c(id text, line text, direction text, forwarded boolean, calling text, called text, started_at timestamptz, duration_sec integer, invalid text)
       ON CONFLICT DO NOTHING`,
      [tenantId, operator, JSON.stringify(cdrs.map(c => ({ id: c.id, line: c.line, direction: c.direction, forwarded: c.forwarded === true, calling: c.calling, called: c.called, started_at: c.startedAt, duration_sec: c.durationSec, invalid: c.invalid ?? null })))]
    )
  }

  async pendingOperatorCdrs(tenantId: string, operator: string, readBefore: string, limit: number) {
    const { rows } = await this.queryAs<OperatorCdrRow>(
      tenantId,
      'SELECT * FROM operator_cdrs WHERE tenant_id = $1 AND operator = $2 AND outcome IS NULL AND read_at < $3 ORDER BY started_at, id LIMIT $4',
      [tenantId, operator, readBefore, limit]
    )
    return rows.map(toOperatorCdr)
  }

  async historyNear(tenantId: string, q: HistoryNearQuery) {
    // By way, number (call_history_near, remote_e164 as e164Of writes it) or person (call_history_by_user), and time.
    // Ordered at the millisecond, as the cursor is written (second review 10b, n°13: a start in microseconds, written
    // by SQL, never brings the same page back).
    const { rows } = await this.queryAs<HistoryRow>(
      tenantId,
      `SELECT * FROM call_history
        WHERE tenant_id = $1 AND direction = $2 AND started_at >= $3 AND started_at <= $4 AND NOT operator_only
          AND ($5::text[] IS NULL OR remote_e164 = ANY($5::text[])) AND ($6::text IS NULL OR user_id = $6)
          AND ($7 OR operator_cdr IS NULL)
          AND ($9::timestamptz IS NULL OR (date_trunc('milliseconds', started_at), call_id COLLATE "C", user_id COLLATE "C") > ($9::timestamptz, $10::text COLLATE "C", $11::text COLLATE "C"))
        ORDER BY date_trunc('milliseconds', started_at), call_id COLLATE "C", user_id COLLATE "C" LIMIT $8`,
      [tenantId, q.direction, q.from, q.to, q.remotes ? [...q.remotes] : null, q.userId ?? null, q.reconciled === true, q.limit, q.after?.startedAt ?? null, q.after?.callId ?? null, q.after?.userId ?? null]
    )
    return rows.map(toEntry)
  }

  async operatorForwardsNear(tenantId: string, operator: string, line: string, from: string, to: string) {
    const { rows } = await this.queryAs<OperatorCdrRow>(
      tenantId,
      'SELECT * FROM operator_cdrs WHERE tenant_id = $1 AND operator = $2 AND line = $3 AND forwarded AND started_at >= $4 AND started_at <= $5 ORDER BY started_at, id',
      [tenantId, operator, line, from, to]
    )
    return rows.map(toOperatorCdr)
  }

  async settleOperatorCdrs(tenantId: string, operator: string, outcomes: readonly OperatorCdrOutcome[]) {
    if (!outcomes.length) return
    await this.inTransaction(tenantId, async client => {
      // Never in the history of a person who erased it since the call (review 10b, n°1): each person's erasure is
      // waited for (deleteHistory holds the same lock), then read; the locks taken in one order, before any row's.
      const users = [...new Set(outcomes.flatMap(o => (o.outcome === 'orphan' && o.entry ? [o.entry.userId] : [])))].sort()
      const erased = new Map<string, string>()
      for (const u of users) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [historyLock(tenantId, u)])
        const { rows } = await client.query<{ erased_at: Timestamp }>('SELECT erased_at FROM history_erasures WHERE tenant_id = $1 AND user_id = $2', [tenantId, u])
        if (rows[0]) erased.set(u, new Date(rows[0].erased_at).toISOString())
      }
      // The records, locked in one statement, by id (third review 10b, n°13: the order deleteHistory locks them in too).
      // The first word kept: a record another Gateway settled meanwhile is left as it is.
      const { rows: open } = await client.query<{ id: string }>('SELECT id FROM operator_cdrs WHERE tenant_id = $1 AND operator = $2 AND id = ANY($3::text[]) AND outcome IS NULL ORDER BY id FOR UPDATE', [
        tenantId,
        operator,
        [...new Set(outcomes.map(o => o.id))]
      ])
      const locked = new Set(open.map(r => r.id))
      for (const o of outcomes) {
        // Each settled once (its first outcome kept).
        if (!locked.delete(o.id)) continue
        const after = o.outcome === 'orphan' && o.entry ? erased.get(o.entry.userId) : undefined
        const erase = o.erase === true || o.outcome === 'erased' || (after !== undefined && after >= o.entry!.startedAt)
        if (erase) await client.query('UPDATE operator_cdrs SET calling = NULL, called = NULL WHERE tenant_id = $1 AND operator = $2 AND id = $3', [tenantId, operator, o.id])
        let outcome: OperatorCdrRecord['outcome'] = o.outcome === 'forwarded' || o.outcome === 'invalid' ? o.outcome : erase ? 'erased' : 'unmatched'
        let callId: string | null = null
        let userId: string | null = null
        if (erase && o.outcome !== 'matched') {
          // Kept as read, without a number, and in nobody's history.
        } else if (o.outcome === 'matched' && o.callId) {
          const linked = await client.query(
            'UPDATE call_history SET operator = $3, operator_cdr = $4 WHERE tenant_id = $1 AND call_id = $2 AND operator_cdr IS NULL AND NOT operator_only',
            [tenantId, o.callId, operator, o.id]
          )
          if (linked.rowCount) [outcome, callId] = ['matched', o.callId]
        } else if (o.outcome === 'orphan' && o.entry) {
          await this.addHistoryIn(client, { ...o.entry, tenantId, operator, operatorCdr: o.id, operatorOnly: true })
          ;[outcome, callId, userId] = ['orphan', o.entry.callId, o.entry.userId]
        }
        await client.query('UPDATE operator_cdrs SET outcome = $4, call_id = $5, user_id = $6 WHERE tenant_id = $1 AND operator = $2 AND id = $3', [tenantId, operator, o.id, outcome, callId, userId])
      }
    })
  }

  async operatorCdrStats(tenantId: string, operator: string, since: string): Promise<OperatorCdrStats> {
    const { rows } = await this.queryAs<{ outcome: string | null; direction: string; n: string }>(
      tenantId,
      'SELECT outcome, direction, count(*) AS n FROM operator_cdrs WHERE tenant_id = $1 AND operator = $2 AND started_at >= $3 GROUP BY outcome, direction',
      [tenantId, operator, since]
    )
    const stats: OperatorCdrStats = { total: 0, matched: 0, orphan: 0, unmatchedInbound: 0, unmatchedOutbound: 0, forwarded: 0, pending: 0, invalid: 0, erased: 0 }
    for (const r of rows) {
      const n = Number(r.n)
      stats.total += n
      if (!r.outcome) stats.pending += n
      else if (r.outcome === 'unmatched') stats[r.direction === 'inbound' ? 'unmatchedInbound' : 'unmatchedOutbound'] += n
      else if (r.outcome === 'matched' || r.outcome === 'orphan' || r.outcome === 'forwarded' || r.outcome === 'invalid' || r.outcome === 'erased') stats[r.outcome] += n
    }
    return stats
  }

  async purgeErasures(before: string) {
    let purged = 0
    for (const sql of ['DELETE FROM history_erased_calls WHERE started_at < $1', 'DELETE FROM number_changes WHERE changed_at < $1', 'DELETE FROM history_erasures WHERE erased_at < $1'])
      purged += (await this.system('purgeErasures').query(sql, [before])).rowCount ?? 0
    return purged
  }

  async purgeOperatorCdrs(before: string) {
    let purged = 0
    for (;;) {
      const r = await this.system('purgeOperatorCdrs').query('DELETE FROM operator_cdrs WHERE ctid IN (SELECT ctid FROM operator_cdrs WHERE started_at < $1 LIMIT $2)', [before, PURGE_BATCH])
      purged += r.rowCount ?? 0
      if ((r.rowCount ?? 0) < PURGE_BATCH) return purged
    }
  }

  async getOperatorState(tenantId: string, key: string): Promise<unknown> {
    const { rows } = await this.queryAs<{ value: unknown }>(tenantId, 'SELECT value FROM operator_state WHERE tenant_id = $1 AND key = $2', [tenantId, key])
    return rows[0]?.value
  }

  async listOperatorState(tenantId: string, prefix: string) {
    const { rows } = await this.queryAs<{ key: string; value: unknown }>(
      tenantId,
      "SELECT key, value FROM operator_state WHERE tenant_id = $1 AND left(key, length($2)) = $2 ORDER BY key COLLATE \"C\"",
      [tenantId, prefix]
    )
    return rows
  }

  async operatorStateWithEmail(tenantId: string, email: string) {
    const { rows } = await this.queryAs<{ key: string }>(
      tenantId,
      "SELECT key FROM operator_state WHERE tenant_id = $1 AND lower(value->>'email') = lower($2) ORDER BY key COLLATE \"C\"",
      [tenantId, email]
    )
    return rows.map(r => r.key)
  }

  async putOperatorState(tenantId: string, key: string, value: unknown) {
    await this.queryAs(
      tenantId,
      'INSERT INTO operator_state (tenant_id, key, value, updated_at) VALUES ($1, $2, $3::jsonb, now()) ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
      [tenantId, key, JSON.stringify(value)]
    )
  }

  async deleteOperatorState(tenantId: string, key: string, ifValue?: unknown) {
    const r = await this.queryAs(tenantId, 'DELETE FROM operator_state WHERE tenant_id = $1 AND key = $2 AND ($3::jsonb IS NULL OR value = $3::jsonb)', [tenantId, key, ifValue === undefined ? null : JSON.stringify(ifValue)])
    return (r.rowCount ?? 0) > 0
  }

  async takeOperatorQuota(tenantId: string, key: string, windowMs: number, max: number) {
    return this.inTransaction(tenantId, async client => {
      // The uses of the last window, in operator_state under `quota:<key>`: one Gateway counts at a time.
      const k = `quota:${key}`
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`operator_quota|${tenantId}|${k}`])
      const { rows } = await client.query<{ value: unknown; now: Timestamp }>('SELECT (SELECT value FROM operator_state WHERE tenant_id = $1 AND key = $2) AS value, now() AS now', [tenantId, k])
      const now = new Date(rows[0]!.now).getTime()
      const used = (Array.isArray(rows[0]?.value) ? (rows[0].value as unknown[]) : []).filter((at): at is number => typeof at === 'number' && at > now - windowMs)
      if (used.length >= max) return false
      used.push(now)
      await client.query(
        'INSERT INTO operator_state (tenant_id, key, value, updated_at) VALUES ($1, $2, $3::jsonb, now()) ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()',
        [tenantId, k, JSON.stringify(used)]
      )
      return true
    })
  }

  async addTranscript(record: NewTranscript, lease: FencedLease, maxPending: number, whenFull: 'busy' | 'wait' = 'busy') {
    return this.inTransaction(record.tenantId, async client => {
      // One writer of the tenant's queue at a time: the pending ones counted and the new one added together. The lease
      // checked in the statement that writes, once the lock is had (a long wait for it never writes under a lease gone).
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`voicemail_transcripts|${record.tenantId}`])
      const holder = holderIn(record.holder)
      const there = await client.query('SELECT 1 FROM voicemail_transcripts WHERE tenant_id = $1 AND holder = $2 AND message_id = $3', [record.tenantId, holder, record.messageId])
      if (there.rowCount) return 'exists' as const
      const { rows } = await client.query<{ n: string }>("SELECT count(*) AS n FROM voicemail_transcripts WHERE tenant_id = $1 AND status = 'pending'", [record.tenantId])
      const busy = record.status === 'pending' && Number(rows[0]!.n) >= maxPending
      if (busy && whenFull === 'wait') return 'full' as const
      const added = await client.query(
        `INSERT INTO voicemail_transcripts (tenant_id, holder, message_id, extension, received_at, status, reason, notice) SELECT $4, $5, $6, $7, $8::timestamptz, $9, $10, $11 WHERE ${LEASE_HELD}`,
        [lease.role, lease.holder, lease.generation, record.tenantId, holder, record.messageId, record.extension, record.receivedAt, busy ? 'none' : record.status, busy ? 'busy' : (record.reason ?? null), record.notice]
      )
      if (!added.rowCount) return 'fenced' as const
      return busy ? ('busy' as const) : ('added' as const)
    })
  }

  async updateTranscript(tenantId: string, holder: string, messageId: string, change: TranscriptChange, lease: FencedLease, ifNotice?: TranscriptNotice) {
    const sets: string[] = []
    const args: unknown[] = [lease.role, lease.holder, lease.generation, tenantId, holderIn(holder), messageId]
    for (const [k, column] of Object.entries(TRANSCRIPT_COLUMNS) as [keyof TranscriptChange, string][]) {
      const v = change[k]
      if (v === undefined) continue
      args.push(v)
      sets.push(`${column} = $${args.length}`)
    }
    if (ifNotice !== undefined) args.push(ifNotice)
    const { rowCount } = await this.queryAs(
      tenantId,
      `UPDATE voicemail_transcripts SET ${[...sets, 'updated_at = clock_timestamp()'].join(', ')} WHERE tenant_id = $4 AND holder = $5 AND message_id = $6${ifNotice !== undefined ? ` AND notice = $${args.length}` : ''} AND ${LEASE_HELD}`,
      args
    )
    return !!rowCount
  }

  async deleteTranscript(tenantId: string, holder: string, messageId: string, lease: FencedLease) {
    const { rowCount } = await this.queryAs(tenantId, `DELETE FROM voicemail_transcripts WHERE tenant_id = $4 AND holder = $5 AND message_id = $6 AND ${LEASE_HELD}`, [lease.role, lease.holder, lease.generation, tenantId, holderIn(holder), messageId])
    return !!rowCount
  }

  async eraseTranscripts(tenantId: string, match: TranscriptMatch, lease: FencedLease, withdraw: boolean) {
    const where = ['tenant_id = $4', "status <> 'erased'"]
    const args: unknown[] = [lease.role, lease.holder, lease.generation, tenantId]
    if ('before' in match) where.push(`received_at < $${args.push(match.before)}::timestamptz`)
    else {
      where.push(`holder = $${args.push(holderIn(match.holder))}`)
      if (match.messageId !== undefined) where.push(`message_id = $${args.push(match.messageId)}`)
    }
    const w = where.join(' AND ')
    // One statement: the lease read once, each text gone at once, a row kept while the bot's notice is to withdraw.
    const { rows } = await this.queryAs<{ held: boolean; kept: string; gone: string; notices: string }>(
      tenantId,
      `WITH held AS (SELECT ${LEASE_HELD} AS ok),
        kept AS (UPDATE voicemail_transcripts SET status = 'erased', text = NULL, reason = NULL, notice = 'redact', notice_attempts = 0, notice_next_at = clock_timestamp(), updated_at = clock_timestamp()
                 WHERE ${w} AND notice_event IS NOT NULL AND ${withdraw ? 'true' : 'false'} AND (SELECT ok FROM held) RETURNING 1),
        gone AS (DELETE FROM voicemail_transcripts WHERE ${w} AND (notice_event IS NULL OR ${withdraw ? 'false' : 'true'}) AND (SELECT ok FROM held) RETURNING notice_event)
      SELECT (SELECT ok FROM held) AS held, (SELECT count(*) FROM kept) AS kept, (SELECT count(*) FROM gone) AS gone, (SELECT count(notice_event) FROM gone) AS notices`,
      args
    )
    const r = rows[0]!
    if (!r.held) return null
    return { erased: Number(r.kept) + Number(r.gone), notices: Number(r.kept) + Number(r.notices) }
  }

  async listTranscripts(tenantId: string, holder: string, messageIds?: string[], withErased = false) {
    const { rows } = await this.queryAs<TranscriptRow>(
      tenantId,
      `SELECT * FROM voicemail_transcripts WHERE tenant_id = $1 AND holder = $2${withErased ? '' : " AND status <> 'erased'"}${messageIds ? ' AND message_id = ANY($3::text[])' : ''} ORDER BY created_at, message_id`,
      messageIds ? [tenantId, holderIn(holder), messageIds] : [tenantId, holderIn(holder)]
    )
    return rows.map(transcriptOf)
  }

  async dueTranscripts(tenantId: string, lane: TranscriptLane, limit: number, noticeWaitMs?: number, skip: string[] = []) {
    const { rows } = await this.queryAs<TranscriptRow>(
      tenantId,
      lane === 'transcribe'
        ? `SELECT * FROM voicemail_transcripts WHERE tenant_id = $1 AND status = 'pending' AND next_at <= clock_timestamp() AND NOT (holder = ANY($3::text[])) ORDER BY created_at, message_id LIMIT $2`
        : `SELECT * FROM voicemail_transcripts WHERE tenant_id = $1 AND notice_next_at <= clock_timestamp() AND NOT (holder = ANY($4::text[]))
             AND (notice IN ('redact', 'edit') OR (notice = 'pending' AND (status <> 'pending' OR ($3::float8 IS NOT NULL AND created_at <= clock_timestamp() - make_interval(secs => $3::float8 / 1000)))))
           ORDER BY (notice = 'redact') DESC, created_at, message_id LIMIT $2`,
      lane === 'transcribe' ? [tenantId, Math.max(0, limit), skip.map(holderIn)] : [tenantId, Math.max(0, limit), noticeWaitMs ?? null, skip.map(holderIn)]
    )
    return rows.map(transcriptOf)
  }

  async staleTranscripts(tenantId: string, before: string) {
    const { rows } = await this.queryAs<{ n: string }>(
      tenantId,
      "SELECT count(*) AS n FROM voicemail_transcripts WHERE tenant_id = $1 AND created_at < $2::timestamptz AND (status = 'pending' OR notice IN ('pending', 'edit', 'redact'))",
      [tenantId, before]
    )
    return Number(rows[0]!.n)
  }

  async transcriptsChangedSince(tenantId: string, since: string, limit: number) {
    const { rows } = await this.queryAs<TranscriptRow>(
      tenantId,
      `SELECT * FROM voicemail_transcripts WHERE tenant_id = $1 AND status IN ('done', 'none') AND date_trunc('milliseconds', updated_at) > $2::timestamptz ORDER BY updated_at, message_id LIMIT $3`,
      [tenantId, since, Math.max(0, limit)]
    )
    return rows.map(transcriptOf)
  }

  private presence(r: PresenceRow): UserPresenceRecord {
    return {
      tenantId: r.tenant_id,
      userId: r.user_id,
      status: r.status,
      since: new Date(r.since).toISOString(),
      ...(r.until ? { until: new Date(r.until).toISOString() } : {}),
      ...(r.message ? { message: r.message } : {})
    }
  }

  async getUserPresence(tenantId: string, userId: string) {
    const { rows } = await this.queryAs<PresenceRow>(tenantId, 'SELECT * FROM user_presence WHERE tenant_id = $1 AND user_id = $2 AND (until IS NULL OR until > now())', [tenantId, userId])
    return rows[0] ? this.presence(rows[0]) : null
  }

  async setUserPresence(p: UserPresenceRecord) {
    await this.queryAs(
      p.tenantId,
      `INSERT INTO user_presence (tenant_id, user_id, status, since, until, message) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tenant_id, user_id) DO UPDATE SET status = EXCLUDED.status, since = EXCLUDED.since, until = EXCLUDED.until, message = EXCLUDED.message`,
      [p.tenantId, p.userId, p.status, p.since, p.until ?? null, p.message ?? null]
    )
  }

  async deleteUserPresence(tenantId: string, userId: string) {
    await this.queryAs(tenantId, 'DELETE FROM user_presence WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])
  }

  async listUserPresences(tenantId: string) {
    return this.inTransaction(tenantId, async client => {
      await client.query('DELETE FROM user_presence WHERE tenant_id = $1 AND until <= now()', [tenantId])
      const { rows } = await client.query<PresenceRow>('SELECT * FROM user_presence WHERE tenant_id = $1 AND (until IS NULL OR until > now()) ORDER BY user_id', [tenantId])
      return rows.map(r => this.presence(r))
    })
  }

  async getSipSecret(tenantId: string, userId: string) {
    const { rows } = await this.queryAs<{ secret_enc: string; rotated_at: Timestamp }>(tenantId, 'SELECT secret_enc, rotated_at FROM sip_credentials WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])
    return rows[0] ? { secretEnc: rows[0].secret_enc, rotatedAt: new Date(rows[0].rotated_at).toISOString() } : null
  }

  async setSipSecret(tenantId: string, userId: string, secretEnc: string) {
    await this.queryAs(
      tenantId,
      `INSERT INTO sip_credentials (tenant_id, user_id, secret_enc) VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, user_id) DO UPDATE SET secret_enc = EXCLUDED.secret_enc, rotated_at = now()`,
      [tenantId, userId, secretEnc]
    )
  }

  private conference(r: ConferenceRow | undefined): ConferenceRecord | null {
    return r
      ? { tenantId: r.tenant_id, meetingId: r.meeting_id, ownerUserId: r.owner_user_id, ...(r.pin ? { pin: r.pin } : {}), ...(r.origin_call ? { originCall: r.origin_call } : {}), ...(r.decision ? { decision: r.decision } : {}), createdAt: new Date(r.created_at).toISOString() }
      : null
  }

  async claimConference(c: ConferenceRecord) {
    await this.system('claimConference').query(
      'INSERT INTO conferences (meeting_id, tenant_id, owner_user_id, pin, origin_call, created_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (meeting_id) DO NOTHING',
      [c.meetingId, c.tenantId, c.ownerUserId, c.pin ?? null, c.originCall ?? null, c.createdAt]
    )
    // Whoever holds it, another tenant too.
    return (await this.findConference(c.meetingId))!
  }

  async getConference(meetingId: string, tenantId: string) {
    const { rows } = await this.queryAs<ConferenceRow>(tenantId, 'SELECT * FROM conferences WHERE meeting_id = $1 AND tenant_id = $2', [meetingId, tenantId])
    return this.conference(rows[0])
  }

  async findConference(meetingId: string) {
    const { rows } = await this.system('findConference').query<ConferenceRow>('SELECT * FROM conferences WHERE meeting_id = $1', [meetingId])
    return this.conference(rows[0])
  }

  async setConferencePin(meetingId: string, pin: string | null) {
    await this.system('setConferencePin').query('UPDATE conferences SET pin = $2 WHERE meeting_id = $1', [meetingId, pin])
  }

  async replaceConferencePin(meetingId: string, from: string | null, to: string | null) {
    const { rowCount } = await this.system('replaceConferencePin').query('UPDATE conferences SET pin = $3 WHERE meeting_id = $1 AND pin IS NOT DISTINCT FROM $2', [meetingId, from, to])
    return (rowCount ?? 0) > 0
  }

  async decideConference(meetingId: string, decision: ConferenceDecision) {
    const { rows } = await this.system('decideConference').query<{ decision: ConferenceDecision }>('UPDATE conferences SET decision = coalesce(decision, $2) WHERE meeting_id = $1 RETURNING decision', [meetingId, decision])
    return rows[0]?.decision ?? null
  }

  private visio(v: VisioRow, people: VisioPersonRow[]): VisioRecord {
    return {
      oldRoom: v.old_room, meetRoom: v.meet_room, tenantId: v.tenant_id, ownerUserId: v.owner_user_id, slug: v.slug, ...(v.url ? { url: v.url } : {}), state: v.state, createdAt: new Date(v.created_at).toISOString(),
      people: people.map(p => ({ key: p.key, number: p.number, kind: p.kind, status: p.status, ...(p.new_id ? { newId: p.new_id } : {}), ...(p.reason ? { reason: p.reason } : {}) }))
    }
  }

  private visiosWhere(scope: Scope, where: string, params: unknown[]): Promise<VisioRecord[]> {
    return this.inTransaction(scope, async client => {
      const { rows } = await client.query<VisioRow>(`SELECT * FROM visios WHERE ${where} ORDER BY created_at`, params)
      if (!rows.length) return []
      const { rows: people } = await client.query<VisioPersonRow>('SELECT * FROM visio_people WHERE old_room = ANY($1) ORDER BY position', [rows.map(r => r.old_room)])
      return rows.map(v => this.visio(v, people.filter(p => p.old_room === v.old_room)))
    })
  }

  async claimVisio(record: Omit<VisioRecord, 'people'>, people: Omit<VisioPerson, 'status'>[]) {
    await this.inTransaction({ system: 'claimVisio' }, async client => {
      const { rowCount } = await client.query('INSERT INTO visios (old_room, meet_room, tenant_id, owner_user_id, slug, url, state, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING', [record.oldRoom, record.meetRoom, record.tenantId, record.ownerUserId, record.slug, record.url ?? null, record.state, record.createdAt])
      if (!rowCount) return
      let position = 0
      for (const p of people) await client.query('INSERT INTO visio_people (old_room, key, position, number, kind) VALUES ($1, $2, $3, $4, $5)', [record.oldRoom, p.key, position++, p.number, p.kind])
    })
    // Whoever holds it, another tenant too.
    const [v] = await this.visiosWhere({ system: 'claimVisio' }, 'old_room = $1 OR meet_room = $2', [record.oldRoom, record.meetRoom])
    return v!
  }

  async getVisio(oldRoom: string, tenantId: string) {
    return (await this.visiosWhere(tenantId, 'old_room = $1 AND tenant_id = $2', [oldRoom, tenantId]))[0] ?? null
  }

  async getVisioByMeetRoom(meetRoom: string, tenantId: string) {
    return (await this.visiosWhere(tenantId, 'meet_room = $1 AND tenant_id = $2', [meetRoom, tenantId]))[0] ?? null
  }

  async listVisios(tenantId: string, ownerUserId: string) {
    return this.visiosWhere(tenantId, 'tenant_id = $1 AND owner_user_id = $2', [tenantId, ownerUserId])
  }

  async moveVisioPerson(oldRoom: string, key: string, from: VisioStatus, to: VisioStatus, patch: { newId?: string; reason?: string } = {}) {
    const { rowCount } = await this.system('moveVisioPerson').query('UPDATE visio_people SET status = $4, new_id = coalesce($5, new_id), reason = coalesce($6, reason) WHERE old_room = $1 AND key = $2 AND status = $3', [oldRoom, key, from, to, patch.newId ?? null, patch.reason ?? null])
    return (rowCount ?? 0) > 0
  }

  async setVisioState(oldRoom: string, state: VisioRecord['state']) {
    await this.system('setVisioState').query('UPDATE visios SET state = $2 WHERE old_room = $1', [oldRoom, state])
  }

  async deleteVisio(oldRoom: string) {
    await this.system('deleteVisio').query('DELETE FROM visios WHERE old_room = $1', [oldRoom])
  }

  async countConferences(tenantId: string, ownerUserId?: string) {
    const { rows } = await this.queryAs<{ n: string }>(
      tenantId,
      'SELECT count(*) AS n FROM conferences WHERE tenant_id = $1 AND ($2::text IS NULL OR owner_user_id = $2)',
      [tenantId, ownerUserId ?? null]
    )
    return Number(rows[0]?.n ?? 0)
  }

  async listConferences(tenantId: string, ownerUserId: string) {
    const { rows } = await this.queryAs<ConferenceRow>(tenantId, 'SELECT * FROM conferences WHERE tenant_id = $1 AND owner_user_id = $2 ORDER BY created_at, meeting_id', [tenantId, ownerUserId])
    return rows.map(r => this.conference(r)!)
  }

  async deleteConference(meetingId: string) {
    await this.system('deleteConference').query('DELETE FROM conferences WHERE meeting_id = $1', [meetingId])
  }

  private pushSubscription(r: PushRow): PushSubscriptionRecord {
    return { tenantId: r.tenant_id, userId: r.user_id, endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth, createdAt: new Date(r.created_at).toISOString() }
  }

  async listPushSubscriptions(tenantId: string, userId: string) {
    const { rows } = await this.queryAs<PushRow>(tenantId, 'SELECT * FROM push_subscriptions WHERE tenant_id = $1 AND user_id = $2 ORDER BY created_at, endpoint', [tenantId, userId])
    return rows.map(r => this.pushSubscription(r))
  }

  async listPushUsers(tenantId: string) {
    const { rows } = await this.queryAs<{ user_id: string }>(tenantId, 'SELECT DISTINCT user_id FROM push_subscriptions WHERE tenant_id = $1 ORDER BY user_id', [tenantId])
    return rows.map(r => r.user_id)
  }

  async savePushSubscription(s: PushSubscriptionRecord): Promise<PushSaveResult> {
    // One statement: the row as it was (the snapshot every part of it sees), and whether it was written. Another
    // tenant's row, or this person's with the same keys, is left as it is.
    const { rows } = await this.system('savePushSubscription').query<{ old_tenant: string | null; old_user: string | null; written: number; inserted: boolean | null }>(
      `WITH old AS (SELECT tenant_id, user_id FROM push_subscriptions WHERE endpoint = $1),
       up AS (
         INSERT INTO push_subscriptions (endpoint, tenant_id, user_id, p256dh, auth, created_at) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, created_at = EXCLUDED.created_at
         WHERE push_subscriptions.tenant_id = EXCLUDED.tenant_id
           AND (push_subscriptions.user_id, push_subscriptions.p256dh, push_subscriptions.auth) IS DISTINCT FROM (EXCLUDED.user_id, EXCLUDED.p256dh, EXCLUDED.auth)
         RETURNING (xmax = 0) AS inserted
       )
       SELECT (SELECT tenant_id FROM old) AS old_tenant, (SELECT user_id FROM old) AS old_user, (SELECT count(*) FROM up)::int AS written,
         (SELECT bool_and(inserted) FROM up) AS inserted`,
      [s.endpoint, s.tenantId, s.userId, s.p256dh, s.auth, s.createdAt]
    )
    // One row, always: a SELECT of scalar subqueries.
    const { old_tenant: oldTenant, old_user: oldUser, written, inserted } = rows[0]!
    if (oldTenant !== null && oldTenant !== s.tenantId) return { outcome: 'refused' }
    // Added meanwhile by a request of the same browser (its insert won): nothing more to do.
    if (!written) return { outcome: 'unchanged' }
    // Not in the snapshot yet updated: another request inserted it meanwhile (its insert won, this one waited on
    // it), for someone else or with other keys; whom is not known here (the snapshot predates it).
    if (oldUser === null) return inserted ? { outcome: 'added' } : { outcome: 'moved' }
    return oldUser === s.userId ? { outcome: 'updated' } : { outcome: 'moved', previousUserId: oldUser }
  }

  async deletePushSubscription(tenantId: string, userId: string, endpoint: string) {
    const r = await this.queryAs(tenantId, 'DELETE FROM push_subscriptions WHERE tenant_id = $1 AND user_id = $2 AND endpoint = $3', [tenantId, userId, endpoint])
    return (r.rowCount ?? 0) > 0
  }

  async deletePushEndpoint(endpoint: string) {
    const { rows } = await this.system('deletePushEndpoint').query<{ tenant_id: string; user_id: string }>('DELETE FROM push_subscriptions WHERE endpoint = $1 RETURNING tenant_id, user_id', [endpoint])
    return rows[0] ? { tenantId: rows[0].tenant_id, userId: rows[0].user_id } : null
  }

  async getVapidKeys(): Promise<VapidKeysRecord | null> {
    const { rows } = await this.system('getVapidKeys').query<{ public_key: string; private_key_enc: string }>('SELECT public_key, private_key_enc FROM vapid_keys WHERE id = 1')
    return rows[0] ? { publicKey: rows[0].public_key, privateKeyEnc: rows[0].private_key_enc } : null
  }

  async initVapidKeys(keys: VapidKeysRecord) {
    await this.system('initVapidKeys').query('INSERT INTO vapid_keys (id, public_key, private_key_enc) VALUES (1, $1, $2) ON CONFLICT (id) DO NOTHING', [keys.publicKey, keys.privateKeyEnc])
    return (await this.getVapidKeys())!
  }

  async listTrunks(tenantId: string): Promise<TrunkRecord[]> {
    const { rows } = await this.queryAs<TrunkRow>(tenantId, 'SELECT tenant_id, id, config, password_enc FROM trunk_configs WHERE tenant_id = $1 ORDER BY created_at, id', [tenantId])
    return rows.map(r => ({ tenantId: r.tenant_id, id: r.id, config: r.config, ...(r.password_enc !== null ? { passwordEnc: r.password_enc } : {}) }))
  }

  async upsertTrunk(t: TrunkRecord) {
    await this.upsertTrunks([t])
  }

  async upsertTrunks(records: TrunkRecord[]) {
    if (!records[0]) return
    const { tenantId } = records[0]
    const registrations = records.flatMap(t => registrationOf(t.config) ?? [])
    // Across tenants: whether another one registers as these is read in the transaction that writes, in a turn that
    // lasts until it is kept. On one connection: a second one, asked for while the turn is held, may never come.
    await this.inTransaction(registrations.length ? { system: 'upsertTrunks' } : tenantId, async client => {
      if (registrations.length) {
        await client.query(TRUNK_REGISTRATIONS_TURN)
        const taken = await client.query(
          `SELECT 1 FROM trunk_configs WHERE tenant_id <> $1 AND config->>'auth' = 'register' AND config->>'freed' IS NULL AND lower((config->>'username') || '@' || (config->>'domain')) = ANY($2::text[]) LIMIT 1`,
          [tenantId, registrations]
        )
        if (taken.rowCount) throw registrationTaken()
      }
      for (const t of records)
        await client.query(
          `INSERT INTO trunk_configs (tenant_id, id, config, password_enc) VALUES ($1, $2, $3, $4)
           ON CONFLICT (tenant_id, id) DO UPDATE SET config = EXCLUDED.config, password_enc = EXCLUDED.password_enc`,
          [t.tenantId, t.id, JSON.stringify(t.config), t.passwordEnc ?? null]
        )
    })
  }

  async deleteTrunk(tenantId: string, id: string) {
    return this.inTransaction(tenantId, async client => {
      // Its direct numbers go with it: they change hands (second review 10b, n°3).
      await client.query(
        "INSERT INTO number_changes (tenant_id, kind, first_number, last_number) SELECT tenant_id, 'did', first_number, last_number FROM direct_numbers WHERE tenant_id = $1 AND trunk_id = $2",
        [tenantId, id]
      )
      const r = await client.query('DELETE FROM trunk_configs WHERE tenant_id = $1 AND id = $2', [tenantId, id])
      return (r.rowCount ?? 0) > 0
    })
  }

  async listDids(tenantId: string): Promise<DidRecord[]> {
    const { rows } = await this.queryAs<DidRow>(tenantId, 'SELECT * FROM direct_numbers WHERE tenant_id = $1 ORDER BY first_number, id', [tenantId])
    return rows.map(r => ({
      tenantId: r.tenant_id,
      id: r.id,
      trunkId: r.trunk_id,
      first: r.first_number,
      last: r.last_number,
      ...(r.target !== null ? { target: r.target } : {}),
      ...(r.suffix_digits ? { suffixDigits: r.suffix_digits } : {}),
      ...(r.fallback_target !== null ? { fallbackTarget: r.fallback_target } : {})
    }))
  }

  async upsertDid(d: DidRecord) {
    await this.inTransaction(d.tenantId, async client => {
      const { rows } = await client.query<DidRow>('SELECT * FROM direct_numbers WHERE tenant_id = $1 AND id = $2 FOR UPDATE', [d.tenantId, d.id])
      await client.query(
        `INSERT INTO direct_numbers (tenant_id, id, trunk_id, first_number, last_number, target, suffix_digits, fallback_target) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (tenant_id, id) DO UPDATE SET trunk_id = EXCLUDED.trunk_id, first_number = EXCLUDED.first_number, last_number = EXCLUDED.last_number,
           target = EXCLUDED.target, suffix_digits = EXCLUDED.suffix_digits, fallback_target = EXCLUDED.fallback_target`,
        [d.tenantId, d.id, d.trunkId, d.first, d.last, d.target ?? null, d.suffixDigits ?? 0, d.fallbackTarget ?? null]
      )
      const before = rows[0]
      if (before && before.first_number === d.first && before.last_number === d.last && before.target === (d.target ?? null) && before.suffix_digits === (d.suffixDigits ?? 0)) return
      // What it rang changes hands (second review 10b, n°3); the numbers it takes too, when they changed hands lately.
      if (before) await client.query("INSERT INTO number_changes (tenant_id, kind, first_number, last_number) VALUES ($1, 'did', $2, $3)", [d.tenantId, before.first_number, before.last_number])
      await client.query(
        `INSERT INTO number_changes (tenant_id, kind, first_number, last_number)
         SELECT $1, 'did', $2, $3 WHERE EXISTS (SELECT 1 FROM number_changes WHERE tenant_id = $1 AND kind = 'did' AND length(first_number) = length($2) AND first_number <= $3 AND last_number >= $2)`,
        [d.tenantId, d.first, d.last]
      )
    })
  }

  async deleteDid(tenantId: string, id: string) {
    return this.inTransaction(tenantId, async client => {
      await client.query("INSERT INTO number_changes (tenant_id, kind, first_number, last_number) SELECT tenant_id, 'did', first_number, last_number FROM direct_numbers WHERE tenant_id = $1 AND id = $2", [tenantId, id])
      const r = await client.query('DELETE FROM direct_numbers WHERE tenant_id = $1 AND id = $2', [tenantId, id])
      return (r.rowCount ?? 0) > 0
    })
  }

  async listNumberDecisions(tenantId: string) {
    const { rows } = await this.queryAs<NumberDecisionRow>(tenantId, `SELECT * FROM number_decisions WHERE tenant_id = $1 ORDER BY ${NUMBER_ORDER}`, [tenantId])
    return rows.map(numberDecisionOf)
  }

  async listAllNumberDecisions() {
    const { rows } = await this.system('listAllNumberDecisions').query<NumberDecisionRow>(`SELECT * FROM number_decisions ORDER BY tenant_id COLLATE "C", ${NUMBER_ORDER}`)
    return rows.map(numberDecisionOf)
  }

  // Across tenants: whether another one is confirmed for these numbers is read in the transaction that writes.
  async decideNumbers(d: NumberDecisionRecord) {
    checkRange(d)
    return this.inTransaction({ system: 'decideNumbers' }, async client => {
      await client.query(NUMBER_DECISIONS_TURN)
      if (d.state === 'confirmed') {
        const { rows } = await client.query<{ tenant_id: string }>(
          `SELECT tenant_id FROM number_decisions
           WHERE tenant_id <> $1 AND state = 'confirmed' AND length(first_number) = length($2) AND first_number <= $3 AND last_number >= $2 ORDER BY tenant_id COLLATE "C" LIMIT 1`,
          [d.tenantId, d.first, d.last]
        )
        if (rows[0]) return { takenBy: rows[0].tenant_id }
      }
      await this.changeNumberDecisions(client, d.tenantId, mine => decided(mine, d))
      return {}
    })
  }

  // The trunks are read once the turn is had: a number is confirmed after its trunk is written, so a trunk another
  // Gateway wrote meanwhile keeps its confirmation.
  async forgetUndeclaredNumbers(tenantId: string) {
    await this.inTransaction(tenantId, async client => {
      await client.query(NUMBER_DECISIONS_TURN)
      const trunks = await client.query<{ id: string; config: TrunkRecord['config'] }>('SELECT id, config FROM trunk_configs WHERE tenant_id = $1', [tenantId])
      const dids = await client.query<{ trunkId: string; first: string; last: string }>('SELECT trunk_id AS "trunkId", first_number AS first, last_number AS last FROM direct_numbers WHERE tenant_id = $1', [tenantId])
      const declared = claimsOf(trunks.rows.map(t => ({ id: t.id, ...t.config })), dids.rows)
      await this.changeNumberDecisions(client, tenantId, mine => stillDecided(mine, declared))
    })
  }

  // Across tenants, and all or nothing: the mark and the confirmations are one transaction.
  async confirmNumbersInUse(by: Pick<NumberDecisionRecord, 'decidedAt' | 'decidedBy'>) {
    return this.inTransaction({ system: 'confirmNumbersInUse' }, async client => {
      await client.query(NUMBER_DECISIONS_TURN)
      const mark = await client.query('INSERT INTO numbers_in_use (confirmed_at) VALUES ($1) ON CONFLICT DO NOTHING', [by.decidedAt])
      if (!mark.rowCount) return undefined
      const trunks = await client.query<{ tenant_id: string; id: string; config: TrunkRecord['config'] }>('SELECT tenant_id, id, config FROM trunk_configs ORDER BY created_at, tenant_id COLLATE "C", id')
      const { rows } = await client.query<{ tenantId: string; trunkId: string; first: string; last: string; target: string | null }>(
        'SELECT tenant_id AS "tenantId", trunk_id AS "trunkId", first_number AS first, last_number AS last, target FROM direct_numbers ORDER BY first_number, id'
      )
      const dids = rows.map(d => ({ ...d, target: d.target ?? undefined }))
      const mappings = await client.query<{ tenantId: string; userId: string; extension: string }>('SELECT tenant_id AS "tenantId", user_id AS "userId", extension FROM user_mappings')
      const members = await client.query<{ tenantId: string; key: string; value: unknown }>(
        `SELECT tenant_id AS "tenantId", key, value FROM operator_state WHERE left(key, length($1)) = $1 AND value->>'workPhone' IS NOT NULL`,
        [MEMBER]
      )
      const work = workNumbersInUse({ trunks: trunks.rows.map(t => ({ tenantId: t.tenant_id, id: t.id, config: t.config })), dids, mappings: mappings.rows, members: members.rows })
      const claims = claimsInUse(
        trunks.rows.map(t => ({ tenantId: t.tenant_id, id: t.id, ...t.config })),
        [...dids, ...work]
      )
      const before = await client.query<NumberDecisionRow>('SELECT * FROM number_decisions')
      const { decisions, changed, conflicts } = confirmedInUse(claims, before.rows.map(numberDecisionOf), by)
      for (const tenantId of changed) await this.changeNumberDecisions(client, tenantId, () => decisions.filter(d => d.tenantId === tenantId))
      return conflicts
    })
  }

  private async changeNumberDecisions(client: pg.PoolClient, tenantId: string, change: (mine: NumberDecisionRecord[]) => NumberDecisionRecord[]) {
    const { rows } = await client.query<NumberDecisionRow>('DELETE FROM number_decisions WHERE tenant_id = $1 RETURNING *', [tenantId])
    for (const d of change(rows.map(numberDecisionOf)))
      await client.query('INSERT INTO number_decisions (tenant_id, first_number, last_number, state, reason, decided_at, decided_by) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
        tenantId,
        d.first,
        d.last,
        d.state,
        d.state === 'refused' ? d.reason : null,
        d.decidedAt,
        d.decidedBy
      ])
  }

  async listSites(tenantId: string): Promise<SiteRecord[]> {
    const { rows } = await this.queryAs<{ id: string; name: string; address: string; trunk_id: string; number: string; members: string[] }>(
      tenantId,
      `SELECT s.id, s.name, s.address, s.trunk_id, s.number, coalesce(array_agg(m.user_id ORDER BY m.user_id COLLATE "C") FILTER (WHERE m.user_id IS NOT NULL), '{}') AS members
       FROM sites s LEFT JOIN site_members m ON m.tenant_id = s.tenant_id AND m.site_id = s.id WHERE s.tenant_id = $1 GROUP BY s.tenant_id, s.id ORDER BY s.id COLLATE "C"`,
      [tenantId]
    )
    return rows.map(r => ({ tenantId, id: r.id, name: r.name, address: r.address, trunkId: r.trunk_id, number: r.number, members: r.members }))
  }

  async upsertSite(s: SiteRecord) {
    await this.inTransaction(s.tenantId, async client => {
      await client.query(
        `INSERT INTO sites (tenant_id, id, name, address, trunk_id, number) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (tenant_id, id) DO UPDATE SET name = EXCLUDED.name, address = EXCLUDED.address, trunk_id = EXCLUDED.trunk_id, number = EXCLUDED.number`,
        [s.tenantId, s.id, s.name, s.address, s.trunkId, s.number]
      )
      // Its members: those it names (taken from the site they were in), no others.
      await client.query('DELETE FROM site_members WHERE tenant_id = $1 AND (site_id = $2 OR user_id = ANY($3::text[]))', [s.tenantId, s.id, s.members])
      if (s.members.length)
        await client.query('INSERT INTO site_members (tenant_id, user_id, site_id) SELECT $1, u, $2 FROM unnest($3::text[]) AS w(u)', [s.tenantId, s.id, [...new Set(s.members)]])
    })
  }

  async deleteSite(tenantId: string, id: string) {
    const r = await this.queryAs(tenantId, 'DELETE FROM sites WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    return (r.rowCount ?? 0) > 0
  }

  async listCallFlows(tenantId: string): Promise<CallFlowRecord[]> {
    const { rows } = await this.queryAs<{ number: string; name: string; kind: CallFlowRecord['kind']; members: string[]; ring_sec: number | null; wait_sec: number | null; choices: Record<string, string>; greeting: string | null }>(
      tenantId,
      'SELECT number, name, kind, members, ring_sec, wait_sec, choices, greeting FROM call_flow_configs WHERE tenant_id = $1 ORDER BY number COLLATE "C"',
      [tenantId]
    )
    return rows.map(r => ({
      tenantId,
      number: r.number,
      name: r.name,
      kind: r.kind,
      members: r.members,
      ...(r.ring_sec !== null ? { ringSec: r.ring_sec } : {}),
      ...(r.wait_sec !== null ? { waitSec: r.wait_sec } : {}),
      choices: r.choices,
      ...(r.greeting !== null ? { greeting: r.greeting } : {})
    }))
  }

  async upsertCallFlow(f: CallFlowRecord) {
    await this.queryAs(
      f.tenantId,
      `INSERT INTO call_flow_configs (tenant_id, number, kind, name, members, ring_sec, wait_sec, choices, greeting) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (tenant_id, number) DO UPDATE SET kind = EXCLUDED.kind, name = EXCLUDED.name, members = EXCLUDED.members, ring_sec = EXCLUDED.ring_sec, wait_sec = EXCLUDED.wait_sec, choices = EXCLUDED.choices, greeting = EXCLUDED.greeting`,
      [f.tenantId, f.number, f.kind, f.name, f.members, f.ringSec ?? null, f.waitSec ?? null, JSON.stringify(f.choices), f.greeting ?? null]
    )
  }

  async deleteCallFlow(tenantId: string, number: string) {
    const r = await this.queryAs(tenantId, 'DELETE FROM call_flow_configs WHERE tenant_id = $1 AND number = $2', [tenantId, number])
    return (r.rowCount ?? 0) > 0
  }

  async getOutbound(tenantId: string): Promise<OutboundRecord | null> {
    const { rows } = await this.queryAs<OutboundRow>(tenantId, 'SELECT tenant_id, policy, profiles, assignments FROM outbound_policies WHERE tenant_id = $1', [tenantId])
    const r = rows[0]
    return r ? { tenantId: r.tenant_id, policy: r.policy, profiles: r.profiles, assignments: r.assignments } : null
  }

  /**
   * Runs `run` in a transaction that holds the tenant's outbound lock, with the rules kept: one writer of the tenant's
   * rules at a time in the whole database (a lock that holds whatever process writes, with a version or not, and
   * when there is no row yet). The SIP server is handed rules within it: no long wait of its own (its queries and
   * its reload have their own bounds), and none of its tables is locked here.
   */
  private async inOutboundTurn(tenantId: string, run: (client: pg.PoolClient, kept: OutboundRules) => Promise<void>) {
    // Never run again on a deadlock (inTransaction): `run` hands rules to the SIP server.
    await this.transactionOnce(tenantId, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`outbound_policies|${tenantId}`])
      const { rows } = await client.query<OutboundRow>('SELECT tenant_id, policy, profiles, assignments FROM outbound_policies WHERE tenant_id = $1', [tenantId])
      const r = rows[0]
      await run(client, r ? { policy: r.policy, profiles: r.profiles, assignments: r.assignments } : EMPTY_OUTBOUND)
    })
  }

  async setOutbound(o: OutboundRecord, expected?: string, hand?: OutboundHand) {
    const { tenantId: _t, ...rules } = o
    // Written, then not committed: the SIP server gets back what was kept (the lock is gone by then; rare).
    let written: OutboundRules | undefined
    try {
      await this.inOutboundTurn(o.tenantId, async (client, kept) => {
        if (expected !== undefined && outboundVersion(kept) !== expected) throw staleOutbound()
        try {
          await hand?.(rules, false)
          await client.query(
            `INSERT INTO outbound_policies (tenant_id, policy, profiles, assignments) VALUES ($1, $2, $3, $4)
             ON CONFLICT (tenant_id) DO UPDATE SET policy = EXCLUDED.policy, profiles = EXCLUDED.profiles, assignments = EXCLUDED.assignments, updated_at = now()`,
            [o.tenantId, JSON.stringify(o.policy), JSON.stringify(o.profiles), JSON.stringify(o.assignments)]
          )
        } catch (err) {
          // Handed, then not kept (the SIP server refused, or the write failed): it gets back what is kept, in the turn.
          if (hand) await hand(kept, true).catch(() => undefined)
          throw err
        }
        written = kept
      })
    } catch (err) {
      if (hand && written) await hand(written, true).catch(() => undefined)
      throw err
    }
  }

  async holdOutbound(tenantId: string, run: (kept: OutboundRules) => Promise<void>) {
    await this.inOutboundTurn(tenantId, (_client, kept) => run(kept))
  }

  async addAlert(a: AlertRecord) {
    const key = alertKey(a.alert)
    await this.inTransaction(a.tenantId, async client => {
      // One writer per alert at a time: two repeats at once count in one alert, never open two.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`telephony_alerts|${a.tenantId}|${key}`])
      const repeated = await client.query(
        // Never into an acknowledged one, even acknowledged while this waited for its row.
        `UPDATE telephony_alerts SET last_at = greatest(last_at, $3::timestamptz), count = count + 1, alert = $4
         WHERE acknowledged_at IS NULL AND id = (SELECT id FROM telephony_alerts WHERE tenant_id = $1 AND dedup_key = $2 AND last_at >= $3::timestamptz - make_interval(secs => $5) AND acknowledged_at IS NULL ORDER BY id DESC LIMIT 1)`,
        [a.tenantId, key, a.at, JSON.stringify(a.alert), ALERT_DEDUP_MS / 1000]
      )
      if (!repeated.rowCount)
        await client.query('INSERT INTO telephony_alerts (tenant_id, at, last_at, count, dedup_key, alert, first_alert) VALUES ($1, $2, $2, 1, $3, $4, $4)', [a.tenantId, a.at, key, JSON.stringify(a.alert)])
    })
  }

  async listAlerts(tenantId: string, query: AlertQuery = {}): Promise<StoredAlert[]> {
    const { rows } = await this.queryAs<AlertRow>(
      tenantId,
      `SELECT ${ALERT_COLUMNS} FROM telephony_alerts
       WHERE tenant_id = $1 AND ($2::timestamptz IS NULL OR (last_at, id) < ($2::timestamptz, $3::bigint)) AND ($4::text IS NULL OR alert->>'kind' = $4) AND ($5::text IS NULL OR alert->>'param' = $5)
         AND ($7::text IS NULL OR ($7 = 'open') = (acknowledged_at IS NULL))
       ORDER BY last_at DESC, id DESC LIMIT $6`,
      [tenantId, query.before?.lastAt ?? null, query.before?.id ?? null, query.kind ?? null, query.param ?? null, clampLimit(query.limit), query.state ?? null]
    )
    return rows.map(alertOf)
  }

  async acknowledgeAlert(tenantId: string, id: string, by: string, at: string, seen: string, count: number) {
    if (!/^[1-9][0-9]{0,17}$/.test(id)) return null
    // The first acknowledgement stays: who did it, and when. Only as it was seen: a repeat counted since (its row
    // locked by this update, or updated before it) leaves it open. Times to the millisecond, as they are shown; the
    // count too, which a repeat always raises (its time may stay: the same millisecond, or one dated before).
    const { rows } = await this.queryAs<AlertRow>(
      tenantId,
      `UPDATE telephony_alerts SET
         acknowledged_at = coalesce(acknowledged_at, CASE WHEN date_trunc('milliseconds', last_at) = $5::timestamptz AND count = $6 THEN $3::timestamptz END),
         acknowledged_by = coalesce(acknowledged_by, CASE WHEN date_trunc('milliseconds', last_at) = $5::timestamptz AND count = $6 THEN $4 END)
       WHERE tenant_id = $1 AND id = $2::bigint RETURNING ${ALERT_COLUMNS}`,
      [tenantId, id, at, by, seen, count]
    )
    return rows[0] ? alertOf(rows[0]) : null
  }

  async purgeAlerts(before: string) {
    const r = await this.system('purgeAlerts').query('DELETE FROM telephony_alerts WHERE last_at < $1', [before])
    return r.rowCount ?? 0
  }

  async listWebhookSubscriptions(tenantId: string) {
    const { rows } = await this.queryAs<WebhookRow>(tenantId, 'SELECT * FROM webhook_subscriptions WHERE tenant_id = $1 ORDER BY created_at, id', [tenantId])
    return rows.map(webhookOf)
  }

  async getWebhookSubscription(tenantId: string, id: string) {
    const { rows } = await this.queryAs<WebhookRow>(tenantId, 'SELECT * FROM webhook_subscriptions WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    return rows[0] ? webhookOf(rows[0]) : null
  }

  private poolOf(scope: Scope) {
    return typeof scope === 'string' ? this.pool : this.system(scope.system)
  }

  /** `run` can be called twice: once more after a deadlock or a serialization failure (retryable). */
  private async twiceAtMost<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (err) {
      if (!retryable(err)) throw err
      this.retried++
      return run()
    }
  }

  /** One statement: PostgreSQL makes it a transaction of its own. */
  private queryAs<R extends pg.QueryResultRow = pg.QueryResultRow>(scope: Scope, text: string, values: unknown[]) {
    return this.twiceAtMost(() => this.poolOf(scope).query<R>(text, values))
  }

  private inTransaction<T>(scope: Scope, run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    return this.twiceAtMost(() => this.transactionOnce(scope, run))
  }

  private async transactionOnce<T>(scope: Scope, run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.poolOf(scope).connect()
    try {
      await client.query('BEGIN')
      const out = await run(client)
      await client.query('COMMIT')
      return out
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw err
    } finally {
      client.release()
    }
  }

  async addWebhookSubscription(w: WebhookSubscriptionRecord, max: number) {
    return this.inTransaction(w.tenantId, async client => {
      // One writer of a tenant's subscriptions at a time: the count and the write go together.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`webhook_subscriptions|${w.tenantId}`])
      const { rows } = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM webhook_subscriptions WHERE tenant_id = $1', [w.tenantId])
      if ((rows[0]?.n ?? 0) >= max) return false
      await client.query(
        'INSERT INTO webhook_subscriptions (id, tenant_id, url, events, description, enabled, secret_enc, created_at, updated_at, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
        [w.id, w.tenantId, w.url, w.events, w.description ?? null, w.enabled, w.secretEnc, w.createdAt, w.updatedAt, w.createdBy ?? null]
      )
      return true
    })
  }

  async updateWebhookSubscription(w: WebhookSubscriptionRecord) {
    return this.inTransaction(w.tenantId, async client => {
      if (!w.enabled) await this.lockPending(client, w.tenantId, w.id)
      // Every expression reads the row as it was: enabled again ($6 over a disabled one), it starts afresh.
      const r = await client.query(
        `UPDATE webhook_subscriptions SET url = $3, events = $4, description = $5, updated_at = $7,
           failures = CASE WHEN $6 AND NOT enabled THEN 0 ELSE failures END,
           failing_since = CASE WHEN $6 AND NOT enabled THEN NULL ELSE failing_since END,
           paused_until = CASE WHEN $6 AND NOT enabled THEN NULL ELSE paused_until END,
           backlog = CASE WHEN $6 AND NOT enabled THEN 0 ELSE backlog END,
           backlog_at = CASE WHEN $6 AND NOT enabled THEN NULL ELSE backlog_at END,
           disabled_reason = CASE WHEN $6 THEN NULL ELSE disabled_reason END,
           enabled = $6
         WHERE tenant_id = $1 AND id = $2`,
        [w.tenantId, w.id, w.url, w.events, w.description ?? null, w.enabled, w.updatedAt]
      )
      if (r.rowCount && !w.enabled) await this.failPending(client, w.id)
      return !!r.rowCount
    })
  }

  /**
   * Locks the pending deliveries of a subscription before the subscription is (one being disabled): in the order an
   * outcome (completeWebhookDelivery) and a claim lock them, the delivery then its subscription, never the other way
   * round (a deadlock).
   */
  private lockPending(client: pg.PoolClient, tenantId: string, subscriptionId: string) {
    return client.query("SELECT id FROM webhook_deliveries WHERE tenant_id = $1 AND subscription_id = $2 AND status = 'pending' ORDER BY id FOR UPDATE", [tenantId, subscriptionId])
  }

  private failPending(client: pg.PoolClient, subscriptionId: string) {
    return client.query(
      "UPDATE webhook_deliveries SET status = 'failed', last_error = 'disabled', next_attempt_at = NULL, claim = NULL, body = CASE WHEN erase_body THEN '' ELSE body END WHERE subscription_id = $1 AND status = 'pending'",
      [subscriptionId]
    )
  }

  async renewWebhookSecret(tenantId: string, id: string, secretEnc: string, keepPreviousUntil: string | null, at: string) {
    const r = await this.queryAs(
      tenantId,
      'UPDATE webhook_subscriptions SET secret_prev_enc = CASE WHEN $4::timestamptz IS NULL THEN NULL ELSE secret_enc END, secret_prev_until = $4, secret_enc = $3, updated_at = $5 WHERE tenant_id = $1 AND id = $2',
      [tenantId, id, secretEnc, keepPreviousUntil, at]
    )
    return !!r.rowCount
  }

  async pauseWebhookSubscription(tenantId: string, id: string, until: string | null) {
    await this.queryAs(tenantId, 'UPDATE webhook_subscriptions SET paused_until = $3 WHERE tenant_id = $1 AND id = $2', [tenantId, id, until])
  }

  async resumeWebhookSubscription(tenantId: string, id: string) {
    const r = await this.queryAs(tenantId, 'UPDATE webhook_subscriptions SET paused_until = NULL, failures = 0, failing_since = NULL, backlog = 0, backlog_at = NULL WHERE tenant_id = $1 AND id = $2', [tenantId, id])
    return !!r.rowCount
  }

  async disableFailingWebhookSubscription(tenantId: string, id: string, at: string) {
    return this.inTransaction(tenantId, async client => {
      await this.lockPending(client, tenantId, id)
      const r = await client.query("UPDATE webhook_subscriptions SET enabled = false, disabled_reason = 'failing', updated_at = $3 WHERE tenant_id = $1 AND id = $2 AND enabled", [tenantId, id, at])
      if (r.rowCount) await this.failPending(client, id)
      return !!r.rowCount
    })
  }

  async deleteWebhookSubscription(tenantId: string, id: string) {
    return this.inTransaction(tenantId, async client => {
      // Its deliveries locked before it, in the order a claim and an outcome lock them (the cascade would lock the
      // subscription first, then them: a deadlock with either).
      await client.query('SELECT id FROM webhook_deliveries WHERE tenant_id = $1 AND subscription_id = $2 ORDER BY id FOR UPDATE', [tenantId, id])
      const r = await client.query('DELETE FROM webhook_subscriptions WHERE tenant_id = $1 AND id = $2', [tenantId, id])
      return !!r.rowCount
    })
  }

  /**
   * Whether a test or a replay may be sent now under `quota` (the caller holds the tenant's lock of the count): what
   * is older than the window goes first.
   */
  private async sendAllowed(client: pg.PoolClient, tenantId: string, subscriptionId: string, at: string | undefined, quota: WebhookSendQuota) {
    await client.query("DELETE FROM webhook_sends WHERE tenant_id = $1 AND at <= coalesce($2::timestamptz, now()) - $3 * interval '1 millisecond'", [tenantId, at ?? null, quota.windowMs])
    const { rows } = await client.query<{ mine: number; all: number }>('SELECT count(*) FILTER (WHERE subscription_id = $2)::int AS mine, count(*)::int AS all FROM webhook_sends WHERE tenant_id = $1', [tenantId, subscriptionId])
    return (rows[0]?.mine ?? 0) < quota.perSubscription && (quota.perTenant === undefined || (rows[0]?.all ?? 0) < quota.perTenant)
  }

  /** One count of a tenant's tests and replays at a time: two Gateways asked at once never both pass the last place. */
  private lockSends(client: pg.PoolClient, tenantId: string) {
    return client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`webhook_sends|${tenantId}`])
  }

  /**
   * One test or replay of a subscription written at a time (after lockSends, never before): its pending ones counted
   * and the new one written together, two asked at once never both pass the cap.
   */
  private lockSubscriptionSends(client: pg.PoolClient, subscriptionId: string) {
    return client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`webhook_pending|${subscriptionId}`])
  }

  private countSend(client: pg.PoolClient, tenantId: string, subscriptionId: string, at: string | undefined) {
    return client.query('INSERT INTO webhook_sends (tenant_id, subscription_id, at) VALUES ($1, $2, coalesce($3::timestamptz, now()))', [tenantId, subscriptionId, at ?? null])
  }

  async getWebhookDomains(tenantId: string) {
    const { rows } = await this.queryAs<{ domain: string }>(tenantId, 'SELECT domain FROM webhook_domains WHERE tenant_id = $1 ORDER BY position', [tenantId])
    return rows.map(r => r.domain)
  }

  async setWebhookDomains(tenantId: string, domains: string[]) {
    await this.inTransaction(tenantId, async client => {
      await client.query('DELETE FROM webhook_domains WHERE tenant_id = $1', [tenantId])
      if (domains.length) await client.query('INSERT INTO webhook_domains (tenant_id, position, domain) SELECT $1, n, d FROM unnest($2::text[]) WITH ORDINALITY AS u(d, n)', [tenantId, domains])
    })
  }

  /**
   * One event for each enabled subscription of the tenant that takes it; recorded failed (`backlog`) for one that
   * has `maxPending` pending already (counted up to that many, no further), and counted in its `backlog`. How many
   * were queued pending, and the subscriptions it was recorded failed for.
   */
  private async queueEvent(db: pg.PoolClient, tenantId: string, eventId: string, eventType: WebhookEventType, body: string, at: Timestamp | undefined, options: WebhookQueueOptions = {}) {
    const { rows } = await db.query<{ status: string; subscription_id: string }>(
      `INSERT INTO webhook_deliveries (id, tenant_id, subscription_id, event_id, event_type, body, subject_user, status, last_error, created_at, next_attempt_at)
       SELECT ${NEW_DELIVERY_ID}, s.tenant_id, s.id, $2, $3, $4, $6,
              CASE WHEN f.full THEN 'failed' ELSE 'pending' END, CASE WHEN f.full THEN 'backlog' END, coalesce($5::timestamptz, now()), CASE WHEN f.full THEN NULL ELSE coalesce($5::timestamptz, now()) END
       FROM webhook_subscriptions s,
            LATERAL (SELECT $7::int IS NOT NULL AND (SELECT count(*) FROM (SELECT 1 FROM webhook_deliveries p WHERE p.subscription_id = s.id AND p.status = 'pending' LIMIT $7) x) >= $7 AS full) f
       WHERE s.tenant_id = $1 AND s.enabled AND $3 = ANY (s.events)
       ON CONFLICT (subscription_id, event_id) DO NOTHING
       RETURNING status, subscription_id`,
      [tenantId, eventId, eventType, body, at ?? null, options.subjectUser ?? null, options.maxPending ?? null]
    )
    const backlogged = rows.filter(r => r.status === 'failed').map(r => r.subscription_id)
    if (backlogged.length) await db.query('UPDATE webhook_subscriptions SET backlog = backlog + 1, backlog_at = coalesce($2::timestamptz, now()) WHERE id = ANY ($1)', [backlogged, at ?? null])
    return { queued: rows.length - backlogged.length, backlogged }
  }

  async enqueueWebhookEvent(tenantId: string, eventId: string, eventType: WebhookEventType, body: string, at: string | undefined, options?: WebhookQueueOptions) {
    const { queued, backlogged } = await this.inTransaction(tenantId, client => this.queueEvent(client, tenantId, eventId, eventType, body, at, options))
    if (backlogged.length) options?.onBacklog?.(backlogged)
    return queued
  }

  async enqueueWebhookDelivery(tenantId: string, subscriptionId: string, eventId: string, eventType: string, body: string, at: string | undefined, maxPending?: number, quota?: WebhookSendQuota) {
    return this.inTransaction(tenantId, async client => {
      if (quota) await this.lockSends(client, tenantId)
      await this.lockSubscriptionSends(client, subscriptionId)
      const { rows: found } = await client.query<{ n: number }>(
        "SELECT (SELECT count(*) FROM (SELECT 1 FROM webhook_deliveries p WHERE p.subscription_id = s.id AND p.status = 'pending' LIMIT $3) x)::int AS n FROM webhook_subscriptions s WHERE s.tenant_id = $1 AND s.id = $2",
        [tenantId, subscriptionId, maxPending ?? 1]
      )
      if (!found[0]) return null
      if (maxPending !== undefined && found[0].n >= maxPending) return 'full' as const
      if (quota && !(await this.sendAllowed(client, tenantId, subscriptionId, at, quota))) return 'rate' as const
      const { rows } = await client.query<DeliveryRow>(
        `INSERT INTO webhook_deliveries (id, tenant_id, subscription_id, event_id, event_type, body, created_at, next_attempt_at)
         SELECT ${NEW_DELIVERY_ID}, s.tenant_id, s.id, $3, $4, $5, coalesce($6::timestamptz, now()), coalesce($6::timestamptz, now()) FROM webhook_subscriptions s
         WHERE s.tenant_id = $1 AND s.id = $2
         ON CONFLICT (subscription_id, event_id) DO NOTHING RETURNING ${DELIVERY_COLUMNS}`,
        [tenantId, subscriptionId, eventId, eventType, body, at ?? null]
      )
      if (!rows[0]) return null
      if (quota) await this.countSend(client, tenantId, subscriptionId, at)
      return deliveryOf(rows[0])
    })
  }

  async claimWebhookDeliveries(limit: number, caps: WebhookClaimCaps, at?: WebhookClaimTime) {
    if (limit <= 0) return []
    const claim = randomBytes(12).toString('hex')
    return this.inTransaction({ system: 'claimWebhookDeliveries' }, async client => {
      // Kept as the database writes them, to the microsecond: read into a Date (milliseconds), the time of the claim
      // would fall before a delivery queued in its last millisecond, left out of a claim it is due for (second review
      // 10b: one of two deliveries just queued claimed, 20 times in 300 on a fast database). Written in UTC (UTC_TEXT), not
      // as `::text`, which follows the session's DateStyle.
      const { rows: times } = await client.query<{ now: string; lease: string }>(
        `SELECT to_char(coalesce($1::timestamptz, now()) AT TIME ZONE 'UTC', '${UTC_TEXT}') AS now, to_char(coalesce($2::timestamptz, coalesce($1::timestamptz, now()) + $3 * interval '1 millisecond') AT TIME ZONE 'UTC', '${UTC_TEXT}') AS lease`,
        [at?.now ?? null, at?.leaseUntil ?? null, caps.leaseMs ?? 60_000]
      )
      const { now, lease } = times[0]!
      // The enabled subscriptions not paused that have a delivery due, and how many up to perSubscription: a few rows
      // of the index each, whatever waits behind them (a subscription with a thousand pending costs as much as one with
      // two).
      const { rows: ready } = await client.query<{ id: string; tenant_id: string; claimed_at: Timestamp | null; due: Timestamp; n: number }>(
        `SELECT s.id, s.tenant_id, s.claimed_at, f.due, f.n FROM webhook_subscriptions s
         CROSS JOIN LATERAL (
           SELECT min(x.next_attempt_at) AS due, count(*)::int AS n FROM (
             SELECT d.next_attempt_at FROM webhook_deliveries d
             WHERE d.subscription_id = s.id AND d.status = 'pending' AND d.next_attempt_at <= $1 AND d.attempts < $2
             ORDER BY d.next_attempt_at LIMIT $3
           ) x
         ) f
         WHERE f.n > 0 AND s.enabled AND (s.paused_until IS NULL OR s.paused_until <= $1)`,
        [now, caps.maxAttempts, caps.perSubscription]
      )
      if (!ready.length) return []
      const subs = ready.map(r => ({ id: r.id, tenantId: r.tenant_id, dueAt: iso(r.due), dueCount: r.n, ...(r.claimed_at ? { claimedAt: iso(r.claimed_at) } : {}) }))
      const heldOf = async (tenants: string[]) =>
        (
          await client.query<{ tenant_id: string; subscription_id: string; n: number }>(
            "SELECT tenant_id, subscription_id, count(*)::int AS n FROM webhook_deliveries WHERE tenant_id = ANY ($1) AND status = 'pending' AND claim IS NOT NULL AND next_attempt_at > $2 GROUP BY tenant_id, subscription_id",
            [tenants, now]
          )
        ).rows.map(h => ({ tenantId: h.tenant_id, subscriptionId: h.subscription_id, n: h.n }))
      // The tenants with room left, in the order they are served (those at their cap left out before any cut: they
      // never take the place of one that has room). Each claimed by one Gateway at a time: another passes it over
      // meanwhile and locks the next one, until there are as many as places.
      const order = claimOrder(caps, subs, await heldOf([...new Set(subs.map(r => r.tenantId))]))
      const tenants: string[] = []
      for (let i = 0; i < order.length && tenants.length < limit; ) {
        const batch = order.slice(i, i + limit - tenants.length)
        i += batch.length
        const { rows: locked } = await client.query<{ t: string }>(
          "SELECT t FROM unnest($1::text[]) WITH ORDINALITY AS u(t, n) WHERE pg_try_advisory_xact_lock(hashtextextended('webhook_claim|' || t, 0)) ORDER BY n",
          [batch]
        )
        tenants.push(...locked.map(r => r.t))
      }
      if (!tenants.length) return []
      // What they hold counted again under their lock: as it stands.
      const want = allocateClaims(
        limit,
        caps,
        subs.filter(r => tenants.includes(r.tenantId)),
        await heldOf(tenants)
      )
      if (!want.length) return []
      // SKIP LOCKED: one being completed or replayed meanwhile is left for the next claim. Each held until the
      // lease: if its outcome never comes (that Gateway stopped), it is due again then.
      const { rows } = await client.query<DeliveryRow & { url: string; secret_enc: string; secret_prev_enc: string | null }>(
        `WITH want AS (SELECT * FROM unnest($1::text[], $2::int[]) AS w(sub, n)),
         due AS (
           SELECT x.id FROM want CROSS JOIN LATERAL (
             SELECT d.id FROM webhook_deliveries d
             WHERE d.subscription_id = want.sub AND d.status = 'pending' AND d.next_attempt_at <= $3 AND d.attempts < $4
             ORDER BY d.next_attempt_at, d.id LIMIT want.n FOR UPDATE OF d SKIP LOCKED
           ) x
         )
         UPDATE webhook_deliveries d SET attempts = d.attempts + 1, last_attempt_at = $3, next_attempt_at = $5, claim = $6
         FROM due, webhook_subscriptions s WHERE d.id = due.id AND s.id = d.subscription_id
         RETURNING ${DELIVERY_COLUMNS.split(', ').map(c => `d.${c}`).join(', ')}, s.url, s.secret_enc, CASE WHEN s.secret_prev_until > $3 THEN s.secret_prev_enc END AS secret_prev_enc`,
        [want.map(w => w.subscriptionId), want.map(w => w.n), now, caps.maxAttempts, lease, claim]
      )
      // When each was last served (after its deliveries: the order an outcome locks them in).
      const served = [...new Set(rows.map(r => r.subscription_id))]
      if (served.length) await client.query('UPDATE webhook_subscriptions SET claimed_at = $2 WHERE id = ANY ($1)', [served, now])
      return rows
        .map((r): ClaimedDelivery => ({ ...deliveryOf(r), url: r.url, secretEnc: r.secret_enc, ...(r.secret_prev_enc ? { secretPrevEnc: r.secret_prev_enc } : {}), claim }))
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.id < b.id ? -1 : 1))
    })
  }

  async sweepWebhookDeliveries(maxAttempts: number, now?: string) {
    const r = await this.system('sweepWebhookDeliveries').query(
      "UPDATE webhook_deliveries SET status = 'failed', last_error = 'abandoned', next_attempt_at = NULL, claim = NULL, body = CASE WHEN erase_body THEN '' ELSE body END WHERE status = 'pending' AND attempts >= $1 AND next_attempt_at <= coalesce($2::timestamptz, now())",
      [maxAttempts, now ?? null]
    )
    return r.rowCount ?? 0
  }

  async completeWebhookDelivery(id: string, claim: string, result: WebhookAttemptResult): Promise<WebhookHealth | null> {
    // The outcome and the subscription's health in one statement: a delivery starts it afresh, a failure adds one.
    // Dated on the database's clock unless the result names a time; a body erased meanwhile goes once it is done.
    const subscription = `UPDATE webhook_subscriptions s SET
         failures = CASE WHEN $3 THEN 0 ELSE s.failures + 1 END,
         failing_since = CASE WHEN $3 THEN NULL ELSE coalesce(s.failing_since, coalesce($4::timestamptz, now())) END,
         paused_until = CASE WHEN $3 THEN NULL ELSE s.paused_until END
       FROM d WHERE s.id = d.subscription_id RETURNING s.failures, s.failing_since, coalesce($4::timestamptz, now()) AS at`
    type Health = { failures: number; failing_since: Timestamp | null; at: Timestamp }
    // Run again once as a deadlock's victim (rolled back whole).
    const query = async (text: string, values: unknown[]) => {
      try {
        return await this.system('completeWebhookDelivery').query<Health>(text, values)
      } catch (err) {
        if (!retryable(err)) throw err
        this.retried++
        return this.system('completeWebhookDelivery').query<Health>(text, values)
      }
    }
    const { rows } = result.delivered
      ? await query(
          `WITH d AS (
             UPDATE webhook_deliveries SET status = 'delivered', delivered_at = coalesce($4::timestamptz, now()), last_status = $5, last_error = NULL, next_attempt_at = NULL, claim = NULL,
               body = CASE WHEN erase_body THEN '' ELSE body END
             WHERE id = $1 AND claim = $2 AND status = 'pending' RETURNING subscription_id
           ) ${subscription}`,
          [id, claim, true, result.at ?? null, result.status]
        )
      : await query(
          `WITH r AS (SELECT coalesce($5::timestamptz, now() + $8 * interval '1 millisecond') AS next),
           d AS (
             UPDATE webhook_deliveries SET status = CASE WHEN r.next IS NULL THEN 'failed' ELSE 'pending' END, next_attempt_at = r.next, last_status = $6, last_error = $7, claim = NULL,
               body = CASE WHEN erase_body AND r.next IS NULL THEN '' ELSE body END
             FROM r WHERE id = $1 AND claim = $2 AND status = 'pending' RETURNING subscription_id
           ) ${subscription}`,
          [id, claim, false, result.at ?? null, result.retryAt ?? null, result.status ?? null, result.error, result.retryInMs ?? null]
        )
    const r = rows[0]
    return r ? { failures: r.failures, ...(r.failing_since ? { failingSince: iso(r.failing_since) } : {}), at: iso(r.at) } : null
  }

  async listWebhookDeliveries(tenantId: string, subscriptionId: string, query: WebhookDeliveryQuery = {}) {
    const { rows } = await this.queryAs<DeliveryRow>(
      tenantId,
      `SELECT ${DELIVERY_COLUMNS} FROM webhook_deliveries
       WHERE tenant_id = $1 AND subscription_id = $2 AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::text)) AND ($5::text IS NULL OR status = $5)
       ORDER BY created_at DESC, id DESC LIMIT $6`,
      [tenantId, subscriptionId, query.before?.createdAt ?? null, query.before?.id ?? null, query.status ?? null, clampLimit(query.limit)]
    )
    return rows.map(deliveryOf)
  }

  async replayWebhookDelivery(tenantId: string, subscriptionId: string, id: string, at?: string, maxPending?: number, quota?: WebhookSendQuota) {
    return this.inTransaction(tenantId, async client => {
      if (quota) await this.lockSends(client, tenantId)
      await this.lockSubscriptionSends(client, subscriptionId)
      const found = async () =>
        (
          await client.query<{ status: string; erase_body: boolean; n: number }>(
            `SELECT d.status, d.erase_body, (SELECT count(*) FROM (SELECT 1 FROM webhook_deliveries p WHERE p.subscription_id = d.subscription_id AND p.status = 'pending' LIMIT $4) x)::int AS n
             FROM webhook_deliveries d WHERE d.tenant_id = $1 AND d.subscription_id = $2 AND d.id = $3`,
            [tenantId, subscriptionId, id, maxPending ?? 1]
          )
        ).rows[0]
      const refused = (f: Awaited<ReturnType<typeof found>>) => {
        // One its person asked to erase is not sent again (its body is gone).
        if (!f || f.erase_body) return null
        if (f.status === 'pending') return 'pending' as const
        if (maxPending !== undefined && f.n >= maxPending) return 'full' as const
        return undefined
      }
      const before = refused(await found())
      if (before !== undefined) return before
      if (quota && !(await this.sendAllowed(client, tenantId, subscriptionId, at, quota))) return 'rate' as const
      const { rows } = await client.query<DeliveryRow>(
        `UPDATE webhook_deliveries d SET status = 'pending', attempts = 0, next_attempt_at = coalesce($4::timestamptz, now()), claim = NULL, last_status = NULL, last_error = NULL, delivered_at = NULL
         WHERE d.tenant_id = $1 AND d.subscription_id = $2 AND d.id = $3 AND d.status <> 'pending'
           AND ($5::int IS NULL OR (SELECT count(*) FROM (SELECT 1 FROM webhook_deliveries p WHERE p.subscription_id = d.subscription_id AND p.status = 'pending' LIMIT $5) x) < $5)
         RETURNING ${DELIVERY_COLUMNS}`,
        [tenantId, subscriptionId, id, at ?? null, maxPending ?? null]
      )
      if (!rows[0]) return refused(await found()) ?? ('pending' as const)
      if (quota) await this.countSend(client, tenantId, subscriptionId, at)
      return deliveryOf(rows[0])
    })
  }

  /**
   * Runs `work` on a connection that holds the advisory lock `name`, or nothing (undefined) while any session holds
   * it: one Gateway works, the others pass their turn. The lock ends with `work`, or with the session if it cannot be
   * given back (the connection is then dropped, never returned to the pool still holding it).
   */
  private async tryLocked<T>(method: SystemMethod, name: string, work: (client: pg.PoolClient) => Promise<T>): Promise<T | undefined> {
    const client = await this.system(method).connect()
    let broken = false
    try {
      const { rows } = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok', [name])
      if (!rows[0]?.ok) return undefined
      try {
        return await work(client)
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [name]).catch(() => (broken = true))
      }
    } finally {
      client.release(broken)
    }
  }

  async purgeWebhookDeliveries(before: string) {
    // By batches, so that no statement holds the table long.
    const purged = await this.tryLocked('purgeWebhookDeliveries', 'webhook_purge', async client => {
      let purged = 0
      for (;;) {
        const r = await client.query("DELETE FROM webhook_deliveries WHERE ctid IN (SELECT ctid FROM webhook_deliveries WHERE created_at < $1 AND status <> 'pending' LIMIT $2)", [before, PURGE_BATCH])
        purged += r.rowCount ?? 0
        if ((r.rowCount ?? 0) < PURGE_BATCH) break
      }
      await client.query("DELETE FROM webhook_state WHERE state = 'removed' AND since < $1", [before])
      return purged
    })
    return purged ?? 0
  }

  async runExclusive(job: string, work: () => Promise<void>) {
    const ran = await this.tryLocked('runExclusive', `job|${job}`, async () => {
      await work()
      return true
    })
    return ran ?? false
  }

  async putTicket(ticket: string, identity: TicketIdentity, ttlMs: number) {
    await this.system('putTicket').query('DELETE FROM ws_tickets WHERE expires_at < clock_timestamp()')
    await this.system('putTicket').query(
      "INSERT INTO ws_tickets (ticket, tenant_id, user_id, session_id, session_expires_at, expires_at) VALUES ($1, $2, $3, $4, $5, clock_timestamp() + $6::int * interval '1 millisecond') ON CONFLICT (ticket) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, user_id = EXCLUDED.user_id, session_id = EXCLUDED.session_id, session_expires_at = EXCLUDED.session_expires_at, expires_at = EXCLUDED.expires_at",
      [ticket, identity.tenantId, identity.userId, identity.session?.id ?? null, identity.session?.expiresAt ?? null, ttlMs]
    )
  }

  async takeTicket(ticket: string): Promise<TicketIdentity | null> {
    const { rows } = await this.system('takeTicket').query<{ tenant_id: string; user_id: string; session_id: string | null; session_expires_at: Date | null; valid: boolean }>(
      'DELETE FROM ws_tickets WHERE ticket = $1 RETURNING tenant_id, user_id, session_id, session_expires_at, expires_at >= clock_timestamp() AS valid',
      [ticket]
    )
    const hit = rows[0]
    if (!hit?.valid) return null
    const session = hit.session_id !== null && hit.session_expires_at ? { id: hit.session_id, expiresAt: hit.session_expires_at } : undefined
    return { tenantId: hit.tenant_id, userId: hit.user_id, ...(session ? { session } : {}) }
  }

  async revokeSession(sessionId: string, expiresAt: Date) {
    await this.system('revokeSession').query('DELETE FROM revoked_sessions WHERE expires_at <= clock_timestamp()')
    await this.system('revokeSession').query('INSERT INTO revoked_sessions (session_id, expires_at) VALUES ($1, $2) ON CONFLICT (session_id) DO UPDATE SET expires_at = EXCLUDED.expires_at', [sessionId, expiresAt])
  }

  async isSessionRevoked(sessionId: string) {
    const { rowCount } = await this.system('isSessionRevoked').query('SELECT 1 FROM revoked_sessions WHERE session_id = $1 AND expires_at > clock_timestamp()', [sessionId])
    return rowCount === 1
  }

  async allowRate(rawKey: string, count: number, limit: number, windowMs: number) {
    // PostgreSQL text holds no NUL, which the Gateway's keys carry (ownerKey): encoded, one key still one row key.
    const key = encodeURIComponent(rawKey)
    // The key's lock makes the count and the insert one step: two Gateways never both see room for the last event.
    return this.inTransaction({ system: 'allowRate' }, async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`rate|${key}`])
      await client.query("DELETE FROM rate_events WHERE key = $1 AND at <= clock_timestamp() - $2::int * interval '1 millisecond'", [key, windowMs])
      const { rows } = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM rate_events WHERE key = $1', [key])
      if ((rows[0]?.n ?? 0) + count > limit) return false
      await client.query('INSERT INTO rate_events (key, at) SELECT $1, clock_timestamp() FROM generate_series(1, $2::int)', [key, count])
      return true
    })
  }

  async eraseWebhookSubject(tenantId: string, userId: string) {
    return this.inTransaction(tenantId, async client => {
      const r = await client.query("DELETE FROM webhook_deliveries WHERE tenant_id = $1 AND subject_user = $2 AND status <> 'pending'", [tenantId, userId])
      await client.query("UPDATE webhook_deliveries SET erase_body = true WHERE tenant_id = $1 AND subject_user = $2 AND status = 'pending'", [tenantId, userId])
      await client.query('DELETE FROM webhook_state WHERE tenant_id = $1 AND subject = $2', [tenantId, `presence:${userId}`])
      return r.rowCount ?? 0
    })
  }

  async setWebhookState(change: WebhookStateChange, event: WebhookStateEvent, options?: WebhookQueueOptions) {
    const { tenantId, subject, state, holder } = change
    const out = await this.inTransaction(tenantId, async client => {
      // Told by the Gateway that holds the lease only, within the part of it its holder writes in: the row is read, not
      // locked (a renewal never waits for the writes under way), and another Gateway that takes the lease over writes
      // once the margin left after it is past (takeWebhookLease).
      const lease = await client.query('SELECT 1 FROM webhook_leases WHERE role = $1 AND holder = $2 AND write_from <= clock_timestamp() AND write_until > clock_timestamp()', [WEBHOOK_STATE_ROLE, holder])
      if (!lease.rowCount) return null
      // One writer of a subject at a time (a lock that holds whether its row exists yet or not), its change dated on
      // the database's clock once it holds it: two changes are dated in the order they are written.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`webhook_state|${tenantId}|${subject}`])
      // Compared in the database, to the microsecond: two changes within a millisecond are two changes.
      const { rows: times } = await client.query<{ at: Date; exact: string }>('SELECT x AS at, x::text AS exact FROM (SELECT coalesce($1::timestamptz, clock_timestamp()) AS x) q', [change.at ?? null])
      const { at, exact } = times[0]!
      const { rows } = await client.query<{ state: string; newer: boolean }>('SELECT state, since >= $3::timestamptz AS newer FROM webhook_state WHERE tenant_id = $1 AND subject = $2', [tenantId, subject, exact])
      const before = rows[0]
      if (before && (before.state === state || before.newer)) return null
      if (change.known && !before) return null
      await client.query('INSERT INTO webhook_state (tenant_id, subject, state, since) VALUES ($1, $2, $3, $4::timestamptz) ON CONFLICT (tenant_id, subject) DO UPDATE SET state = EXCLUDED.state, since = EXCLUDED.since', [tenantId, subject, state, exact])
      const e = event(before?.state, iso(at))
      const { queued, backlogged } = e ? await this.queueEvent(client, tenantId, e.id, e.type, e.body, at, { ...options, ...(e.subjectUser ? { subjectUser: e.subjectUser } : {}) }) : { queued: 0, backlogged: [] }
      return { previous: before?.state, queued, backlogged }
    })
    if (!out) return null
    if (out.backlogged.length) options?.onBacklog?.(out.backlogged)
    return { previous: out.previous, queued: out.queued }
  }

  async takeWebhookLease(role: string, holder: string, ms: number, heard = 0): Promise<WebhookLease | null> {
    // On a connection of its own: a pool busy with a rush of writes never holds a renewal until the lease lapses.
    if (ms <= 0) {
      // Given back: another takes it at once, and writes once what this one was writing is done.
      await this.leasePool.query('UPDATE webhook_leases SET until = least(until, now()), write_until = least(write_until, now()) WHERE role = $1 AND holder = $2', [role, holder])
      return null
    }
    // Taken from another holder when it lapsed, or at once when this one hears more tenants than it does: it writes
    // from a third of the lease after what the other could still write (none once it lapsed).
    const margin = Math.floor(ms / 3)
    // `write_from` is cut to the millisecond, as the date its holder gets: to the microsecond, the holder would write
    // up to a millisecond too soon and be refused.
    // Its generation: one more for each lease taken (from another holder, or once it lapsed or was given back).
    const { rows } = await this.leasePool.query<{ write_from: Timestamp; write_until: Timestamp; generation: string }>(
      `INSERT INTO webhook_leases (role, holder, until, heard, write_from, write_until, generation)
       VALUES ($1, $2, now() + $3 * interval '1 millisecond', $4, now(), now() + ($3 - $5) * interval '1 millisecond', 1)
       ON CONFLICT (role) DO UPDATE SET holder = EXCLUDED.holder, until = EXCLUDED.until, heard = EXCLUDED.heard, write_until = EXCLUDED.write_until,
         write_from = CASE WHEN webhook_leases.holder = EXCLUDED.holder THEN webhook_leases.write_from
                           ELSE date_trunc('milliseconds', greatest(now(), least(webhook_leases.write_until, now()) + $5 * interval '1 millisecond')) END,
         generation = CASE WHEN webhook_leases.holder = EXCLUDED.holder AND webhook_leases.until > now() THEN webhook_leases.generation
                           ELSE webhook_leases.generation + 1 END
       WHERE webhook_leases.holder = EXCLUDED.holder OR webhook_leases.until <= now() OR EXCLUDED.heard > webhook_leases.heard
       RETURNING write_from, write_until, generation`,
      [role, holder, ms, heard, margin]
    )
    return rows[0] ? { writeFrom: iso(rows[0].write_from), writeUntil: iso(rows[0].write_until), generation: Number(rows[0].generation) } : null
  }

  async listWebhookStates(tenantId: string, prefix: string) {
    const { rows } = await this.queryAs<{ subject: string; state: string }>(
      tenantId,
      "SELECT subject, state FROM webhook_state WHERE tenant_id = $1 AND starts_with(subject, $2) ORDER BY subject",
      [tenantId, prefix]
    )
    return rows
  }

  async addRecording(r: RecordingRecord) {
    try {
      await this.queryAs(
        r.tenantId,
        'INSERT INTO recordings (id, tenant_id, extension, user_id, display_name, call_id, started_by, started_at, ended_at, state, size_bytes) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
        [r.id, r.tenantId, r.extension, r.userId ?? null, r.displayName ?? null, r.callId, r.startedBy, r.startedAt, r.endedAt ?? null, r.state, r.sizeBytes ?? null]
      )
    } catch (err) {
      // The unique index of the recording under way of a call, and nothing else: another failure is not "already recorded".
      if ((err as { code?: string }).code === '23505' && (err as { constraint?: string }).constraint === 'recordings_one_per_call') throw new RecordingUnderWay()
      throw err
    }
  }

  async getRecording(tenantId: string, id: string) {
    const { rows } = await this.queryAs<RecordingRow>(tenantId, `SELECT ${RECORDING_COLUMNS} FROM recordings WHERE tenant_id = $1 AND id = $2`, [tenantId, id])
    return rows[0] ? recordingOf(rows[0]) : null
  }

  async getRecordingUnderWay(tenantId: string, callId: string) {
    const { rows } = await this.queryAs<RecordingRow>(tenantId, `SELECT ${RECORDING_COLUMNS} FROM recordings WHERE tenant_id = $1 AND call_id = $2 AND state = 'recording'`, [tenantId, callId])
    return rows[0] ? recordingOf(rows[0]) : null
  }

  async listRecordingsUnderWay(tenantId: TenantOrEvery) {
    const every = tenantId === EVERY_TENANT
    const { rows } = await this.queryAs<RecordingRow>(every ? { system: 'listRecordingsUnderWay' } : tenantId, `SELECT ${RECORDING_COLUMNS} FROM recordings WHERE ($1::text IS NULL OR tenant_id = $1) AND state = 'recording' ORDER BY started_at, id`, [every ? null : tenantId])
    return rows.map(recordingOf)
  }

  async listRecordings(tenantId: string, limit?: number) {
    const { rows } = await this.queryAs<RecordingRow>(tenantId, `SELECT ${RECORDING_COLUMNS} FROM recordings WHERE tenant_id = $1 ORDER BY started_at DESC, id DESC LIMIT $2`, [tenantId, clampLimit(limit)])
    return rows.map(recordingOf)
  }

  async updateRecording(tenantId: string, id: string, from: Recording['state'][], change: Partial<Pick<RecordingRecord, 'state' | 'endedAt' | 'sizeBytes'>> & { forget?: boolean }) {
    try {
      const { rows } = await this.queryAs<RecordingRow>(
        tenantId,
        `UPDATE recordings SET state = coalesce($4, state), ended_at = coalesce($5, ended_at), size_bytes = coalesce($6, size_bytes),
           user_id = CASE WHEN $7 THEN NULL ELSE user_id END, display_name = CASE WHEN $7 THEN NULL ELSE display_name END
         WHERE tenant_id = $1 AND id = $2 AND state = ANY($3::text[]) RETURNING ${RECORDING_COLUMNS}`,
        [tenantId, id, from, change.state ?? null, change.endedAt ?? null, change.sizeBytes ?? null, change.forget === true]
      )
      return rows[0] ? recordingOf(rows[0]) : null
    } catch (err) {
      if ((err as { code?: string }).code === '23505' && (err as { constraint?: string }).constraint === 'recordings_one_per_call') throw new RecordingUnderWay()
      throw err
    }
  }

  async listRecordingsToErase(before: string | null, limit: number, tenantId: TenantOrEvery) {
    const every = tenantId === EVERY_TENANT
    const { rows } = await this.queryAs<RecordingRow>(
      every ? { system: 'listRecordingsToErase' } : tenantId,
      `SELECT ${RECORDING_COLUMNS} FROM recordings
       WHERE ($3::text IS NULL OR tenant_id = $3) AND (state = 'erasing' OR ($1::timestamptz IS NOT NULL AND state IN ('ready', 'failed') AND started_at < $1))
       ORDER BY started_at, id LIMIT $2`,
      [before, Math.max(limit, 0), every ? null : tenantId]
    )
    return rows.map(recordingOf)
  }

  async eraseRecordingsOf(tenantId: string, userId: string) {
    const r = await this.queryAs(tenantId, "UPDATE recordings SET state = 'erasing' WHERE tenant_id = $1 AND user_id = $2 AND state IN ('ready', 'failed')", [tenantId, userId])
    return r.rowCount ?? 0
  }

  async deletePurgedRecordings(before: string) {
    const r = await this.system('deletePurgedRecordings').query("DELETE FROM recordings WHERE state = 'purged' AND started_at < $1", [before])
    return r.rowCount ?? 0
  }

  async addSupervisionLog(tenantId: string, e: SupervisionLogEntry) {
    await this.queryAs(tenantId, 'INSERT INTO supervision_log (tenant_id, at, actor, action, extension, recording_id) VALUES ($1, $2, $3, $4, $5, $6)', [tenantId, e.at, e.actor, e.action, e.extension ?? null, e.recordingId ?? null])
  }

  async listSupervisionLog(tenantId: string, limit?: number) {
    const { rows } = await this.queryAs<{ at: Timestamp; actor: string; action: SupervisionLogEntry['action']; extension: string | null; recording_id: string | null }>(
      tenantId,
      'SELECT at, actor, action, extension, recording_id FROM supervision_log WHERE tenant_id = $1 ORDER BY at DESC, id DESC LIMIT $2',
      [tenantId, clampLimit(limit)]
    )
    return rows.map(r => ({ at: iso(r.at), actor: r.actor, action: r.action, ...(r.extension ? { extension: r.extension } : {}), ...(r.recording_id ? { recordingId: r.recording_id } : {}) }))
  }

  async purgeSupervisionLog(before: string) {
    const r = await this.system('purgeSupervisionLog').query('DELETE FROM supervision_log WHERE at < $1', [before])
    return r.rowCount ?? 0
  }

  async clock() {
    const { rows } = await this.leasePool.query<{ now: Timestamp }>('SELECT clock_timestamp() AS now')
    return iso(rows[0]!.now)
  }

  private closing: Promise<unknown> | undefined

  /** Once, however many ask: the Gateway closes the store it was given, and so may whoever made it. */
  async close() {
    this.closing ??= Promise.all(this.pools.map(pool => pool.end()))
    await this.closing
  }
}
