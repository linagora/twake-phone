import { createHmac, hkdfSync, randomBytes } from 'node:crypto'
import { STATUS_CODES } from 'node:http'
import { menusLeadingTo, parseCallFlow, publicFlow } from './call-flows.js'
import { Readable } from 'node:stream'
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify'
import type { Logger } from 'pino'
import cors from '@fastify/cors'
import websocket from '@fastify/websocket'
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
import type { Oidc } from '@linagora/twake-node-oidc'
import { registerOidc } from '@linagora/twake-node-oidc/fastify'
import { createServer } from '@linagora/twake-node-server'
import { createLogger, genReqId } from '@linagora/twake-node-telemetry'
import { LiveKitError, PIN_DIGITS, maskNumber, splitParticipantId, verifyWebhook, type LiveKitConferenceBridge, type MeetApi, type MeetRoom, type ParticipantCall } from '@twake/conference-livekit'
import { OUTBOUND_ALLOWED, REPLACES, classify, countryAllowed } from '@twake/provider-opensips'
import type { DialedParticipant, MediaProvider, OperatorProvider, RoomCallGrantToken, SupervisionProvider, TelephonyProvider, VoicemailBox, VoicemailProvider, VoicemailReleasePart, VoicemailReleaseResult, VoicemailSync } from '@twake/telephony-provider-sdk'
import { EXTENSION_FORMAT, FRAUD_DEFAULTS, OUTBOUND_CAP_DEFAULTS, isReservedNumber, type Call, type CallDirection, type DidRange, type EmergencySite, type Endpoint, type ForwardingRules, type HeldDid, type HistoryErasure, type Presence, type PresenceStatus, type RingGroup, type TelephonyEvent, type TrunkRefusal, type TrunkStatus, type User, type Voicemail } from '@twake/telephony-types'
import { adminPolicyFromEnv, isAdmin, isTrunkAdmin, platformOrganization, type AdminPolicy } from './admin.js'
import { authenticatorFromEnv, TicketStore, type Authenticator, type Identity } from './auth.js'
import { RateLimiter } from './rate-limiter.js'
import { CALL_ROOM, GATEWAY_ROOM } from './conference-sweep.js'
import { StoreDirectory, seedUserMap, type UserDirectory } from './directory.js'
import { EventBus, PgEventBus } from './events.js'
import { historyEntryFor } from './history.js'
import { ENDED_TTL_SEC, MISSED_TTL_SEC, forgetBrowsers, type PushMessage, type WebPush } from './push.js'
import { MEMBER, type MemberAccounts, type MemberRecord } from './member-events.js'
import { MemberNames, type Colleague } from './member-names.js'
import type { ContactSearch } from './contact-search.js'
import type { UserLanguages } from './user-language.js'
import { confirmedOnly, statusOf, type NumberBlock } from './number-claims.js'
import { numberRoutes } from './number-routes.js'
import { isDeleted } from './organisation-phones.js'
import { mergePeople } from './people-search.js'
import { PLATFORM_ALERTS, type Metrics } from './metrics.js'
import type { ProviderRegistry } from './registry.js'
import { securityHeadersFor, type SecurityOptions } from './security.js'
import { SERVICE } from './service.js'
import { Supervision, isSupervisor, supervisorPolicyFromEnv, type SupervisorPolicy } from './supervision.js'
import { LiveIntegrations, publicIntegration, sealOperator, sealVoicemail, type Integrations, type OvhConfig, type WazoConfig } from './tenant-integrations.js'
import { TrunkAddressWatch, type TrunkAddresses } from './trunk-addresses.js'
import { TrunkWatch } from './trunk-health.js'
import { MemberErasure } from './member-erasure.js'
import { OPERATOR_KEPT_MS, OperatorRoundError, OperatorSync, askKey, erasedNumbersOf, type OperatorRemoval, type OperatorRestoreRefusal } from './operator.js'
import { e164Of } from './e164.js'
import { encrypt } from './crypto.js'
import { newWebhookSecret, parseWebhookDomains } from './webhook-delivery.js'
import { eventId, presenceEvent, webhookEventsFor } from './webhook-events.js'
import { VOICEMAIL_ID } from './voicemail.js'
import { VoicemailLeases, voicemailRole, type VoicemailWeight } from './voicemail-lease.js'
import { TranscriptWatcher, VoicemailTranscripts, publicTranscript, type NoticeSettings, type TranscriptAlert, type TranscriptionSettings } from './voicemail-transcripts.js'
import { DELIVERY_CURSOR, DELIVERY_ID, MAX_WEBHOOKS, WEBHOOK_ID, WEBHOOK_SECRET_GRACE_MS, WEBHOOK_SENDS_PER_MINUTE, WEBHOOK_TENANT_SENDS_PER_MINUTE, WebhookHub, parseSubscription, publicDelivery, publicSubscription, secretContext, type WebhookHubOptions } from './webhooks.js'
import { MAX_DIDS, MAX_FREE_NUMBERS, MAX_SITES, MAX_TRUNKS, TRUNK_ID, defaultTrunk, freeNumbers, inDids, parseDid, parseOperatorLines, parseSite, parseTrunk, providerTrunks, publicDid, publicSite, publicTrunk, sharesNumbers, trunkRecord } from './trunks.js'
import { type LeftOutReason, readWorkNumbers, sortWorkNumbers, withWorkNumbers } from './work-numbers.js'
import { EMPTY_OUTBOUND, PROFILE_ID, outboundVersion, parseOutbound, staleOutbound, type Outbound } from './outbound.js'
import { MemoryStore } from './store/memory.js'
import { ALERT_RETENTION_DAYS, clampLimit, isMissed, type AlertRecord, type HistoryEntry, type HistoryQuery, type ReplicaStore, type Store, type StoredAlert, type TrunkRecord, type VisioPerson, type VisioRecord, type UserPresenceRecord, type WebhookDeliveryStatus, type WebhookSubscriptionRecord } from './store/types.js'

/** How long a trunk's save waits for its operator (step 10b), and a round asked from the administration. */
const OPERATOR_APPLY_MS = 8_000
const OPERATOR_ROUND_MS = 30_000
/** Rounds asked a minute per tenant, whatever Gateway is asked (review 10b, n°8); reads of lines asked a minute. */
const OPERATOR_SYNCS_PER_MINUTE = 2
const OPERATOR_READS_PER_MINUTE = 10

/** What the SIP server raises for the administrators (TelephonyAlert). */
const ALERT_KINDS = ['fraud-warning', 'fraud-critical', 'limit', 'rights', 'emergency', 'meet', 'webhook', 'operator', 'voicemail'] as const
/** An extension as the log names it: the same short hash for the same tenant and extension, never the extension. */
/**
 * The extension of an alert in the log (second review 6b, n°7): a keyed hash (HMAC-SHA-256, with a key the Gateway
 * derives from SECRETS_KEY), the same for one extension of one tenant, that the log alone does not give back (a plain
 * hash of 2 to 6 digits is reversed by trying them all). Without SECRETS_KEY, none: the extension is left out.
 */
const pseudonymizer = (secretsKey: Buffer | undefined) => {
  if (!secretsKey) return undefined
  const key = Buffer.from(hkdfSync('sha256', secretsKey, Buffer.alloc(0), 'twake-phone: extensions in the log', 32))
  return (tenantId: string, extension: string) => createHmac('sha256', key).update(`${tenantId}\u0000${extension}`).digest('hex').slice(0, 16)
}
/**
 * The print of the number on the other side of an erased call (third review 10b, n°5): HMAC-SHA-256 with a key the
 * Gateway derives from SECRETS_KEY, the same for one number of one tenant, that the base alone does not give back.
 * Without SECRETS_KEY, none: an erased call is kept by its way and time alone.
 */
const erasedRemoteKey = (secretsKey: Buffer | undefined) => {
  if (!secretsKey) return undefined
  const key = Buffer.from(hkdfSync('sha256', secretsKey, Buffer.alloc(0), 'twake-phone: erased calls', 32))
  return (tenantId: string, number: string) => createHmac('sha256', key).update(`${tenantId}\u0000${number}`).digest('hex')
}
/**
 * Why a forward of before to `number` may not be put back on a line of trunk `trunkId` (fourth review 10b, n°3): the
 * rules a fallback at the operator is held to (OPERATOR_FALLBACK_LOOP: a direct number, a line or the number of a
 * trunk), and what the trunk may call (step 6: premium numbers never, overseas and international ones as it allows; its
 * defaults when it is gone).
 */
export const restoreRefusalOf =
  (store: Store) =>
  async (tenantId: string, number: string, trunkId?: string): Promise<OperatorRestoreRefusal | undefined> => {
    const n = e164Of(number)
    const dids = (await store.listDids(tenantId)).map(publicDid)
    const trunks = await store.listTrunks(tenantId)
    if (inDids(withWorkNumbers(dids, await readWorkNumbers(store, tenantId, { trunks, dids })), n)) return 'loop'
    if (trunks.some(t => [...(t.config.operator?.lines ?? []), ...(t.config.defaultNumber ? [t.config.defaultNumber] : [])].some(l => e164Of(l) === n))) return 'loop'
    const trunk = trunks.find(t => t.id === trunkId)
    const kind = classify(n)
    const allowed: readonly string[] = trunk?.config.allowed ?? OUTBOUND_ALLOWED
    if (!kind || !allowed.includes(kind.class)) return 'outbound'
    if (kind.class === 'international' && !countryAllowed(kind.number, trunk?.config.countries ?? [])) return 'outbound'
    return undefined
  }
/** The cursor of a page of alerts (`next`, `before`): the last repeat (ms) and id of the last alert of the page. */
const ALERT_CURSOR = /^([0-9]{1,15})-([1-9][0-9]{0,17})$/
/**
 * An alert as the API shows it: its last repeat's fields, what the first one said (`first`: its value and number), and
 * its acknowledgement (step 7).
 */
const publicAlert = ({ id, at, lastAt, count, alert, first, acknowledgedAt, acknowledgedBy }: StoredAlert) => ({
  id,
  at,
  lastAt,
  count,
  ...alert,
  first: { ...(first.value !== undefined ? { value: first.value } : {}), ...(first.number ? { number: first.number } : {}) },
  ...(acknowledgedAt ? { acknowledgedAt } : {}),
  ...(acknowledgedBy ? { acknowledgedBy } : {})
})

const STATUSES: PresenceStatus[] = ['available', 'busy', 'away', 'dnd', 'offline']
const DIRECTIONS: CallDirection[] = ['inbound', 'outbound']
const HISTORY_STATUS = ['missed', 'declined', 'answered', 'failed']
/** How long recording a call in the history may take before the pump moves on (a database that hangs). */
const HISTORY_WRITE_MS = 5_000
/** How long a name may hold up what it goes with (a ringing, a message). */
const NAMES_MS = 1_000
/** How long a call may ring (its forwards and fallback included), and last: past it, what is kept of it goes. */
const LONGEST_RING_MS = 5 * 60_000
const LONGEST_CALL_MS = 5 * 3_600_000
const BROWSER_ENDPOINT: Endpoint = { id: 'browser', type: 'browser', label: 'Twake Phone' }
/** The statuses a person may give an end and a message to: the others last until they change them. */
const TIMED_STATUSES: PresenceStatus[] = ['away', 'dnd']
/** Longest message for callers: it travels in a SIP header. */
const PRESENCE_MESSAGE_MAX = 140
/** Furthest end of a chosen presence: a year (beyond, a forward is the tool). */
const PRESENCE_MAX_MS = 366 * 86_400_000
/** Seconds of ringing before a call goes to the no-answer target (about: the forward may come a second or two later). */
const NOANSWER_DELAY = { min: 5, max: 120, default: 20 }
/** Waits between two attempts at handing a provider the presences kept in the store (its database may be late). */
const RESTORE_RETRY_MS = [1_000, 5_000, 15_000, 30_000]
/** How long the reasons to hand a provider its trunks again are gathered before it is done once. */
const RESTORE_SOON_MS = 1_000
/**
 * What the synchronisation of the mailboxes held back, and an administrator's word that it is
 * meant, in the store (every Gateway reads them; the one that leads honours the word).
 */
const VOICEMAIL_RELEASE = 'voicemail:release'
/** What releasing the transcriptions held back does (step 11b), said with them and in the answer of the release. */
const TRANSCRIPTS_RELEASE_EFFECT =
  'each row erased, its notice withdrawn from Chat, once two reconciliations of the mailboxes at least 10 minutes apart still miss its message; held back again if any other message goes or comes back meanwhile'
/** The releases of the guard asked, newest first, VOICEMAIL_RELEASES_KEPT of them. */
const VOICEMAIL_RELEASES = 'voicemail:releases'
const VOICEMAIL_RELEASES_KEPT = 20
/** The last change of the holders of the mailboxes, marked by the Gateway that made it. */
const VOICEMAIL_CHANGED = 'voicemail:changed'
/** What the synchronisation of the mailboxes holds back, too many at once (written by the Gateway that writes them). */
const VOICEMAIL_HELD = 'voicemail:held'
/** How many times a withdrawal of mailboxes from the SIP server is tried before it is left to the next round. */
const VOICEMAIL_WITHDRAW_TRIES = 5
/** A release of the guard asked: the counts the administrator saw, who, when. */
type ReleaseAsked = { park?: number; remove?: number; of: number; by: string; at: string }
/**
 * A release in the history: applied or not, `interrupted` when a round given it before stopped half-way (it may have
 * applied part of it), `replaced` when another one was asked before any round read it. `result`: what came of each part
 * it named; a part absent there (a record older than `result`, a round that stopped half-way) is not known.
 */
type ReleaseRecord = ReleaseAsked & { applied: boolean; interrupted?: true; replaced?: true; result?: VoicemailReleaseResult; done: string }
/** The release a round began to apply, until it finishes: one that finds it again knows the one before stopped. */
const VOICEMAIL_RELEASE_TRIED = 'voicemail:release-tried'
/** The release that waits for the voicemail server, which failed the last round given it. */
const VOICEMAIL_RELEASE_WAITING = 'voicemail:release-waiting'
/** What the administrators are told of the synchronisation of the mailboxes (kind `voicemail`). */
const VOICEMAIL_FAILING = ['sync-failing', 'boxes-refused', 'flows-failing'] as const
/**
 * The erasures of the messages of a person asked (DELETE /me/history, POST /admin/voicemail/erase), by person:
 * `voicemail:erase:<userId>`, done by the Gateway that writes the mailboxes, at its next round.
 */
const VOICEMAIL_ERASE = 'voicemail:erase:'
type HeldBack = { park?: number; remove?: number; of?: number; waiting?: number; noneReached?: boolean; graceDays?: number; removeWithMessages?: boolean; since?: string }
/** How long someone found without an extension keeps their browsers' subscriptions (BuildOptions.pushPurgeGraceMs). */
const PUSH_PURGE_GRACE_MS = 3_600_000
/** Longest wait of a change for the one before it (a provider whose database hangs): the next one then goes. */
const TURN_MAX_MS = 10_000
/** Presences told again at a time when this Gateway takes the lease of the changes of state (onLead). */
const PRESENCE_BATCH = 20
/** One line of text: no control character (a message for callers ends up in a SIP header). */
// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused here
const CONTROL = /[\u0000-\u001f\u007f]/

/** `promise`, or a rejection once `ms` passed without it settling (it still runs, its result is ignored). */
const within = <T>(promise: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: no answer within ${ms} ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

const isMediaProvider =(p: TelephonyProvider): p is TelephonyProvider & MediaProvider => 'getSession' in p

export interface BuildOptions {
  /** What the Gateway measures (createMetrics); served by serveMetrics on a port of its own. Absent: nothing is measured. */
  metrics?: Metrics
  bus?: EventBus
  store?: ReplicaStore
  /** How long a history write may take before the event goes on without it. Default 5 s. */
  historyWriteTimeoutMs?: number
  /** How long a change to a provider's presences or forwards waits for the one before it, at most. Default 10 s. */
  turnMaxMs?: number
  directory?: UserDirectory
  /** Changes to its trunks and to its direct numbers an organisation may ask for in a minute. Default: 20 and 60. */
  trunkWriteLimits?: { trunks: number; dids: number }
  /** Push subscriptions given or removed per user (tests inject a tighter one). Default: 20 a minute. */
  pushSubscriptionLimiter?: RateLimiter
  /** Calls a user's rooms may place (step 8; tests inject a tighter one). Default: 10 a minute. */
  dialOutLimiter?: RateLimiter
  /**
   * New rooms a user may open (step 8, each one a dispatch rule at a LiveKit Meet may share; tests inject a tighter
   * one). Default: 20 an hour.
   */
  conferenceLimiter?: RateLimiter
  /**
   * The rooms open at once (step 8, kept in the database, whatever the Gateways): per person and per tenant; tests
   * set lower ones. Default: 50 and 1000 (third review n°6).
   */
  conferenceCaps?: { perPerson?: number; perTenant?: number }
  /** Reads of a room per person (GET /conferences/:id: LiveKit asked; tests inject a tighter one). Default: 60 a minute. */
  conferenceReadLimiter?: RateLimiter
  /** The erasures of one's history (DELETE /me/history) and of a mailbox by an administrator: 5 an hour by default. */
  erasureLimiter?: RateLimiter
  /**
   * How often the Gateway looks whether the owner of a call's room it made is still in it (second review 8b, n°3),
   * without waiting for LiveKit's webhook. Default: 15 s.
   */
  conferenceOwnerCheckMs?: number
  /** How long after a passage to Meet before its room may be ended for want of anyone of the organisation in it (ADR 0026). Default: 2 min. */
  visioGraceMs?: number
  /**
   * How long someone found without an extension keeps their browsers' subscriptions: removed at the first
   * reconciliation after that (a mapping missing a moment loses nothing). Default: an hour.
   */
  pushPurgeGraceMs?: number
  /** Keeps the user ↔ extension mappings from the platform's member events. */
  memberAccounts?: MemberAccounts
  /** The language and the theme each member chose on the platform. Absent: /me says none. */
  languages?: UserLanguages
  /** The person's contacts (Common Contacts). Absent: /people/search answers 501. */
  contactSearch?: ContactSearch
  /** Who administers the platform. Default: from ADMIN_ROLE and ADMIN_USERS. */
  admin?: AdminPolicy
  /** Refuses the addresses a trunk may not have (checkPublicAddresses, several organisations). Absent: all are taken. */
  trunkAddresses?: (trunk: TrunkAddresses) => Promise<void>
  /** How often the addresses of the saved trunks are checked again with `trunkAddresses` (default: every minute). */
  trunkAddressesMs?: number
  /** Hands a trunk to the provider only when the platform confirmed the number it presents (several organisations). */
  confirmNumbers?: boolean
  /** Several organisations share the platform: PLATFORM_ALERTS go to the log and the metrics only. */
  sharedPlatform?: boolean
  security?: SecurityOptions
  auth?: Authenticator
  /** AUTH_MODE=oidc: serves the route where the SSO announces the sessions it ends (back-channel logout). */
  oidc?: Oidc
  tickets?: TicketStore
  /** How often an open event stream checks that its SSO session lasts. Default: every 30 s. */
  sessionCheckMs?: number
  /**
   * Web Push (ADR 0015): a person's browsers are told of a call while no window of the app is open, when the
   * provider can hold a call for them (capability `push`). Absent: the endpoints say it is not available.
   */
  push?: WebPush
  /** How often the alerts past their retention are removed (step 6b). Default: every hour. */
  alertPurgeIntervalMs?: number
  /** After how many days what a deleted member left is erased (MEMBER_ERASURE_DAYS), in the same round. Absent: never. */
  memberErasureDays?: number
  /**
   * How long the state of a tenant's trunks is kept (step 7): every open Trunks screen reads it every few seconds, each
   * read costs the SIP server a query and a control message. Default 2.5 s.
   */
  trunkStatusCacheMs?: number
  /**
   * The key the passwords of the trunks are encrypted with (SECRETS_KEY, step 6). Absent: a trunk can be kept without
   * a password only.
   */
  secretsKey?: Buffer
  /**
   * The webhook hub (step 10a, ADR 0020), there when `secretsKey` is: which destinations it may reach (https only, the
   * platform's own networks closed, unless opened), and its timings (the tests shorten them). Without `secretsKey`,
   * none: the routes answer 501.
   */
  webhooks?: Partial<Omit<WebhookHubOptions, 'store' | 'key' | 'logger'>>
  /**
   * Tests and replays a subscription may be asked a minute, whatever Gateway or administrator asks (default 10), and
   * all the subscriptions of an organisation together (default 30).
   */
  webhookSendsPerMinute?: number
  webhookTenantSendsPerMinute?: number
  /**
   * How long a person's presence stays the same before it is told (default 2 s): a short call is not two
   * `presence.changed`, only the status it settles on. 0: at once (tests). One that keeps changing is told as it is
   * after webhookPresenceSettleMaxMs all the same (default 10 s).
   */
  webhookPresenceSettleMs?: number
  webhookPresenceSettleMaxMs?: number
  /**
   * How often the trunks are read for `trunk.degraded` and `trunk.recovered` (step 10a), when the hub is there: every
   * 30 s by default; 0: never. `trunkWatchConfirm`: reads in a row a new health is seen before it is told (default 2).
   */
  trunkWatchMs?: number
  trunkWatchConfirm?: number
  /**
   * The voicemail server of a tenant (step 11a, ADR 0022): a mailbox for each holder of an extension, where the SIP
   * server sends the calls nobody takes. Absent (or undefined for the tenant): no mailboxes, the endpoints answer 501.
   */
  voicemail?: (tenantId: string) => VoicemailProvider | undefined
  /**
   * The operator and the voicemail server of each tenant, built from what the store keeps for it (ADR 0036; secrets
   * decrypted with `secretsKey`), read at each request: administrators set them (/admin/operator/config,
   * /admin/voicemail/config). `operators` and `voicemail` above, when given, win for their tenants.
   */
  integrations?: Integrations
  /**
   * What a supervisor can do with the calls that have a channel at Wazo (step 11d, ADR 0029): list them, record them,
   * join them, and keep the recordings. Absent (or undefined for the tenant): no supervision, the endpoints answer 501.
   */
  supervision?: (tenantId: string) => SupervisionProvider | undefined
  /** Who supervises besides the administrators. Default: from SUPERVISOR_ROLE and SUPERVISOR_USERS. */
  supervisor?: SupervisorPolicy
  /** How long a recording is kept (RECORDING_RETENTION_DAYS, 30 by default; 0: for good). */
  recordingRetentionDays?: number
  /** How often the recordings past their days or asked to be erased are erased, and those whose call ended closed (default 10 minutes; 0: never). */
  recordingSweepMs?: number
  /** How long a supervisor's call is waited for before saying it still rings (tests). Default: 6 s. */
  supervisionSpyWaitMs?: number
  /** How long the closing of a recording waits for its file to be whole (tests). Default: 2 s. */
  supervisionSettleMs?: number
  /** How long the calls listed are kept for the screens that ask at once (tests). Default: 2 s. */
  supervisionCallsCacheMs?: number
  /** The waits between two tries of a synchronisation of the mailboxes that failed, the last repeated (tests). */
  voicemailRetryMs?: number[]
  /**
   * How long a message is kept (VOICEMAIL_RETENTION_DAYS, 30 by default; 0: for good), and how often those older are
   * deleted (every 6 hours by default, and once at the start).
   */
  voicemailRetentionDays?: number
  voicemailPurgeMs?: number
  /**
   * How often the Gateway that leads synchronises the mailboxes even when nothing told it to (a mailbox removed in Wazo, its database restored, a change of holder another Gateway made): every 5 minutes by
   * default; 0: never on a schedule.
   */
  voicemailSyncMs?: number
  /** How long the answer of the SIP server on the mailboxes (getVoicemailAccess) is kept: 2 minutes by default. */
  voicemailAccessCacheMs?: number
  /** How long the lease of the mailboxes of a tenant is taken for (VoicemailLeases): 45 s by default (tests). */
  voicemailLeaseMs?: number
  /** How long the lease of the events of a tenant's provider is taken for, with a bus shared by replicas: 45 s by default (tests). */
  providerLeaseMs?: number
  /** How often the Gateway that writes the mailboxes looks for a change of holders another Gateway marked: 2 s. */
  voicemailChangeMs?: number
  /** How long the synchronisation of the mailboxes fails before the administrators are told (an alert): 15 minutes. */
  voicemailAlertMs?: number
  /**
   * The transcription of the messages (step 11b, ADR 0023: LinTO STT), done by the Gateway that writes the mailboxes,
   * shown in the person's Messagerie vocale. Absent: none.
   */
  transcription?: TranscriptionSettings
  /**
   * The bot's notice of each message in Twake Chat (step 11b): to the Matrix account of the mailbox's holder,
   * MATRIX_USER_TEMPLATE's with their id. Absent: none.
   */
  notices?: NoticeSettings
  /** The waits of the transcriptions and notices, and how often what is due is looked at (tests: VoicemailTranscripts). */
  transcriptRetryMs?: number[]
  noticeRetryMs?: number[]
  transcriptEveryMs?: number
  /** The rest of VoicemailTranscripts' bounds (tests): how often the mailboxes are reconciled, how long apart two of them must miss a message before its row is erased, how long a notice waits for its text, the pauses of a failing transcription service, how long a declined room stays so. */
  transcriptReconcileMs?: number
  transcriptOrphanMs?: number
  noticeWaitMs?: number
  transcriptBreakerMs?: number[]
  declinedMs?: number
  /** How often each Gateway looks for transcriptions done, for its screens (TranscriptWatcher): 2 s by default. */
  transcriptWatchMs?: number
  /**
   * The operator of the trunks of each tenant that has one (step 10b, ADR 0021: OVHcloud for the organisation of the
   * pilot), read every `operatorSyncMs` (10 minutes by default; 0: never on a schedule) by the Gateway that leads:
   * the fallback forwards of the trunks' lines, the records of calls reconciled with the history once read
   * `operatorSettleMs` ago (5 minutes by default).
   */
  operators?: ReadonlyMap<string, OperatorProvider>
  /** The process's logger; one of its own by default. */
  logger?: Logger
  /** Where the default logger writes (standard output by default): a test reads it (review 10b, n°22: no key in it). */
  logStream?: { write(line: string): void }
  operatorSyncMs?: number
  operatorSettleMs?: number
  /** Phone access to Meet rooms. Absent when no LiveKit is configured: the endpoints answer 501. */
  conference?: {
    bridge: (tenantId: string) => LiveKitConferenceBridge | undefined
    /** When present, Meet owns rooms, PINs and dial-in; the Gateway acts as a Meet application for the user. */
    meet?: MeetApi
    /**
     * The access number of the rooms (step 8, ADR 0018: OpenSIPS's MEET_NUMBER, sent to LiveKit SIP, which asks for a
     * room's PIN): a direct number may aim at it; it is no extension nor ring group.
     */
    accessNumber?: string
    webhookKey: string
    webhookSecret: string
  }
}

const MEETING_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/

const bad = (message: string) => Object.assign(new Error(message), { statusCode: 400 })
/** A 400 whose `code` the app turns into the person's words (the message stays for the logs and other clients). */
const refused = (code: string, message: string) => Object.assign(new Error(message), { statusCode: 400, code })

/** Validates the query string of the history endpoint: nothing unchecked reaches the store. */
export const parseHistoryQuery = (q: Record<string, string | undefined>): HistoryQuery => {
  const out: HistoryQuery = {}
  if (q.direction) {
    if (!DIRECTIONS.includes(q.direction as CallDirection)) throw bad('invalid direction')
    out.direction = q.direction as CallDirection
  }
  if (q.status) {
    if (!HISTORY_STATUS.includes(q.status)) throw bad('invalid status')
    out.status = q.status as NonNullable<HistoryQuery['status']>
  }
  if (q.number) {
    if (q.number.length > 32) throw bad('invalid number')
    out.number = q.number
  }
  for (const k of ['from', 'to', 'before'] as const) {
    const v = q[k]
    if (v) {
      if (Number.isNaN(Date.parse(v))) throw bad(`invalid ${k}`)
      out[k] = new Date(v).toISOString()
    }
  }
  if (q.limit) {
    const n = Number(q.limit)
    if (!Number.isInteger(n) || n < 1) throw bad('invalid limit')
    out.limit = n
  }
  return out
}

/** A chosen presence as the person's own screens show it (no tenant, no user id). */
const publicChoice = (r: UserPresenceRecord) => ({ status: r.status, since: r.since, ...(r.until ? { until: r.until } : {}), ...(r.message ? { message: r.message } : {}) })
const presenceOfRecord = (r: UserPresenceRecord): Presence => ({ ...publicChoice(r), source: 'user' })

/** Validates a presence the person sets: a status, and for absent or "do not disturb" an end in the future and a message. */
export const parsePresence = (body: unknown, now = Date.now()): { status: PresenceStatus; until?: string; message?: string } => {
  const b = (body ?? {}) as { status?: unknown; until?: unknown; message?: unknown }
  if (!STATUSES.includes(b.status as PresenceStatus)) throw bad('invalid status')
  const status = b.status as PresenceStatus
  const out: { status: PresenceStatus; until?: string; message?: string } = { status }
  const timed = TIMED_STATUSES.includes(status)
  if (b.until !== undefined && b.until !== null && b.until !== '') {
    if (!timed) throw bad('only an absence or a "do not disturb" can have an end')
    const at = typeof b.until === 'string' ? Date.parse(b.until) : NaN
    if (Number.isNaN(at)) throw refused('PRESENCE_UNTIL', 'invalid until')
    if (at <= now) throw refused('PRESENCE_UNTIL', 'until must be in the future')
    if (at > now + PRESENCE_MAX_MS) throw refused('PRESENCE_UNTIL', 'until must be within a year')
    out.until = new Date(at).toISOString()
  }
  if (b.message !== undefined && b.message !== null && b.message !== '') {
    if (!timed) throw bad('only an absence or a "do not disturb" can have a message')
    if (typeof b.message !== 'string') throw bad('invalid message')
    const message = b.message.trim()
    if (message.length > PRESENCE_MESSAGE_MAX || CONTROL.test(message)) throw refused('PRESENCE_MESSAGE', `the message must be one line of at most ${PRESENCE_MESSAGE_MAX} characters`)
    if (message) out.message = message
  }
  return out
}

/**
 * Validates forwarding rules: each target an extension of the organisation (the store maps it to someone), never the
 * person's own; external numbers are refused until the trunk exists. An empty or null field: no forward in that case.
 */
export const parseForwarding = async (body: unknown, user: User, isExtension: (target: string) => Promise<boolean>): Promise<ForwardingRules> => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('invalid forwarding rules')
  const b = body as { always?: unknown; busy?: unknown; noAnswer?: unknown }
  const target = async (value: unknown, what: string): Promise<string | undefined> => {
    if (value === undefined || value === null || value === '') return undefined
    if (typeof value !== 'string') throw bad(`invalid ${what} target`)
    const t = value.replace(/\s/g, '')
    if (!t) return undefined
    if (t === user.extension) throw refused('FORWARD_SELF', `${what}: a forward to your own extension would ring you again`)
    if (!/^[A-Za-z0-9._+-]{1,64}$/.test(t) || !(await isExtension(t))) {
      throw refused('FORWARD_NOT_EXTENSION', `${what}: only an extension of your organisation can receive your calls for now (forwarding to an outside number comes with the phone line)`)
    }
    return t
  }
  const out: ForwardingRules = {}
  const always = await target(b.always, 'always')
  if (always) out.always = always
  const busy = await target(b.busy, 'busy')
  if (busy) out.busy = busy
  if (b.noAnswer !== undefined && b.noAnswer !== null) {
    if (typeof b.noAnswer !== 'object' || Array.isArray(b.noAnswer)) throw bad('invalid noAnswer')
    const n = b.noAnswer as { target?: unknown; delaySec?: unknown }
    const t = await target(n.target, 'noAnswer')
    const delaySec = n.delaySec === undefined || n.delaySec === null || n.delaySec === '' ? NOANSWER_DELAY.default : Number(n.delaySec)
    if (!Number.isInteger(delaySec) || delaySec < NOANSWER_DELAY.min || delaySec > NOANSWER_DELAY.max) throw refused('FORWARD_DELAY', `noAnswer: the delay must be ${NOANSWER_DELAY.min} to ${NOANSWER_DELAY.max} seconds`)
    if (t) out.noAnswer = { target: t, delaySec }
  }
  return out
}

/**
 * Most members of a group: a call of the SIP server carries 12 destinations at most (MAX_BRANCHES of the packaged
 * OpenSIPS), and the first window of each member must always ring (ADR 0014).
 */
export const GROUP_MEMBERS_MAX = 12
const GROUP_NAME_MAX = 64
/** What a caller dials and a SIP server routes: the characters of an extension. */
const NUMBER = /^[A-Za-z0-9._+-]{1,64}$/

/**
 * Validates a simultaneous ring group an administrator sets: a number that is no extension of the organisation (a
 * group and a person would share it), a name, and 1 to GROUP_MEMBERS_MAX members, each an extension of the
 * organisation or one the group already has (`keep`: a vacant extension stays a member until an administrator takes
 * it out, ADR 0014), in the order given, once each. The size is checked before any member is looked up. A 400 or
 * 409 with a `code` the app turns into words.
 */
export const parseGroup = async (number: string, body: unknown, isExtension: (extension: string) => Promise<boolean>, keep: readonly string[] = []): Promise<RingGroup> => {
  // The internal plan (2 to 6 digits, not 0 first): anything else, dialled, the SIP server takes for a public number.
  if (!EXTENSION_FORMAT.test(number)) throw refused('GROUP_NUMBER', 'invalid group number: 2 to 6 digits, the first not 0')
  // Dialled, an emergency number (or another short number of the French plan) goes to the operator, never to a group.
  if (isReservedNumber(number)) throw refused('GROUP_NUMBER_RESERVED', `${number} is an emergency number or another short number of the French plan: calls to it go to the operator`)
  if (await isExtension(number)) throw Object.assign(new Error(`${number} is an extension: a group needs a number of its own`), { statusCode: 409, code: 'GROUP_NUMBER_TAKEN' })
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('invalid group')
  const b = body as { name?: unknown; members?: unknown }
  const name = typeof b.name === 'string' ? b.name.trim() : ''
  if (!name || name.length > GROUP_NAME_MAX || CONTROL.test(name)) throw refused('GROUP_NAME', `the name must be one line of 1 to ${GROUP_NAME_MAX} characters`)
  if (!Array.isArray(b.members)) throw refused('GROUP_MEMBERS', 'members must be a list of extensions')
  const members: string[] = []
  for (const value of b.members) {
    if (typeof value !== 'string') throw refused('GROUP_MEMBER_NOT_EXTENSION', 'only an extension of your organisation can be a member')
    const m = value.replace(/\s/g, '')
    if (m && !members.includes(m)) members.push(m)
    // One too many is enough to refuse: a huge list costs no lookup.
    if (members.length > GROUP_MEMBERS_MAX) break
  }
  if (members.length === 0 || members.length > GROUP_MEMBERS_MAX) throw refused('GROUP_MEMBERS', `a group has 1 to ${GROUP_MEMBERS_MAX} members`)
  for (const m of members) {
    if (!NUMBER.test(m) || !(keep.includes(m) || (await isExtension(m)))) throw refused('GROUP_MEMBER_NOT_EXTENSION', `${m.slice(0, 64)}: only an extension of your organisation can be a member`)
  }
  return { number, name, members }
}

const publicEntry = (e: HistoryEntry, remote: Colleague | undefined) => ({
  id: e.callId,
  direction: e.direction,
  remoteNumber: e.remoteNumber,
  ...(remote ? { remoteName: remote.name, ...(remote.email ? { remoteEmail: remote.email } : {}), ...(remote.avatarUrl ? { remoteAvatarUrl: remote.avatarUrl } : {}) } : {}),
  startedAt: e.startedAt,
  ...(e.endedAt ? { endedAt: e.endedAt } : {}),
  durationSec: e.durationSec,
  state: e.state,
  answered: e.answered,
  // Missed: the phone rang and nobody took the call. One the user declined (state `rejected`) is not.
  missed: isMissed(e),
  ...(e.conference ? { conference: true } : {}),
  // Where it is known from (step 10b): the SIP server, its operator's record reconciled with it, or that record alone.
  sources: e.operatorOnly && e.operator ? [e.operator] : e.operator ? ['opensips', e.operator] : ['opensips'],
  // Forwarded at the operator to the fallback, the platform out of reach (second review 10b, n°4): missed here.
  ...(e.operatorForwarded ? { forwardedToFallback: true } : {}),
  // Taken by a mailbox (step 11a): the caller left a message, or the person called has one.
  ...(e.voicemail ? { voicemail: true } : {}),
  ...(e.group ? { group: e.group } : {})
})

export const buildApp = async (registry: ProviderRegistry, options: BuildOptions = {}) => {
  const logger = options.logger ?? createLogger({ service: SERVICE }, options.logStream)
  const bus = options.bus ?? new EventBus()
  const rawStore = options.store ?? new MemoryStore()
  const store = options.metrics ? options.metrics.store(rawStore) : rawStore
  const auth = options.auth ?? authenticatorFromEnv(process.env)
  const admin = options.admin ?? adminPolicyFromEnv(process.env)
  const pseudonym = pseudonymizer(options.secretsKey)
  const tickets = options.tickets ?? new TicketStore(30_000, Date.now, store)
  const historyWriteMs = options.historyWriteTimeoutMs ?? HISTORY_WRITE_MS
  const turnMaxMs = options.turnMaxMs ?? TURN_MAX_MS
  const trunkStatusMs = options.trunkStatusCacheMs ?? 2_500
  /** The last read of the state of each tenant's trunks, and the tenants whose SIP server did not answer it. */
  const trunkStatus = new Map<string, { at: number; answer: Promise<{ available: boolean; items: TrunkStatus[] }> }>()
  const trunkStatusFailing = new Set<string>()
  let directory = options.directory
  if (!directory) {
    // Dev convenience: a bare in-memory gateway maps users from DEV_USER_MAP.
    const tenant = process.env.DEFAULT_TENANT ?? 'dev'
    await seedUserMap(store, tenant, process.env.DEV_USER_MAP, message => logger.warn(`DEV_USER_MAP: ${message}`))
    directory = new StoreDirectory(store)
  }
  const dir = directory
  // Who may act on which call: the users whose events carried it. Without this any signed-in user could hang up or
  // hold any call id they can guess.
  const callOwners = new Map<string, Set<string>>()
  const ownerKey = (tenantId: string, userId: string) => `${tenantId}\u0000${userId}`
  const trackOwner = (tenantId: string, userId: string, event: TelephonyEvent) => {
    if (!('call' in event.payload)) return
    const { call } = event.payload
    const owners = callOwners.get(call.id) ?? new Set<string>()
    owners.add(ownerKey(tenantId, userId))
    callOwners.set(call.id, owners)
    // Forget finished calls after a grace period (late actions such as a double click still resolve).
    if (event.type === 'call.ended' || event.type === 'call.failed') setTimeout(() => callOwners.delete(call.id), 5 * 60_000).unref()
  }

  // DEGRADED (events lost, calls still going through) does not take the Gateway out of service.
  const isReady = () => registry.all().every(p => ['CONNECTED', 'DEGRADED'].includes(p.getStatus()))
  const app = createServer({ fastify: { maxParamLength: 256, genReqId }, logger, isReady: async () => isReady() })
  // The operator and the voicemail server of each tenant (ADR 0036): kept in step with the store at each request of a
  // tenant and at each round of the schedules, so what an administrator changes on one Gateway is served by all.
  const integrationError = (what: string) => (tenantId: string, err: unknown) => app.log.error({ err, tenantId }, `${what} of the tenant not built from its stored configuration`)
  const liveOperators = new LiveIntegrations<OperatorProvider, OvhConfig>({ store, kind: 'operator', key: options.secretsKey, build: options.integrations?.ovhFor, ...(options.operators ? { fixed: options.operators } : {}), onError: integrationError('operator') })
  const liveVoicemail = new LiveIntegrations<VoicemailProvider, WazoConfig>({
    store,
    kind: 'voicemail',
    key: options.secretsKey,
    build: options.integrations?.wazoFor,
    onBuilt: tenantId => {
      if (started.has(tenantId)) hearVoicemail(tenantId)
    },
    onError: integrationError('voicemail server')
  })
  const refreshIntegrations = async (tenantId?: string) => {
    await Promise.all([liveOperators.refresh(tenantId), liveVoicemail.refresh(tenantId)]).catch((err: unknown) => app.log.error({ err, tenantId }, 'integrations not read from the store'))
  }
  const voicemailOf = (tenantId: string): VoicemailProvider | undefined => options.voicemail?.(tenantId) ?? liveVoicemail.live.get(tenantId)
  const voicemailEnabled = !!(options.voicemail || options.integrations?.wazoFor)
  const operatorsOn = !!(options.operators?.size || options.integrations?.ovhFor)
  // The webhook hub (step 10a, ADR 0020): only with SECRETS_KEY, which keeps the subscriptions' secrets. It tells the
  // changes of state; a Gateway that hears the events of more tenants (their provider started here, its event stream
  // up) takes the lease from one that hears fewer. A tenant whose provider has not started here is not heard.
  const hub = options.secretsKey
    ? new WebhookHub({
        store,
        key: options.secretsKey,
        streams: () => registry.tenants().map(tenantId => [tenantId, started.get(tenantId)?.eventsConnected?.() ?? started.has(tenantId)] as const),
        ...options.webhooks,
        logger: app.log
      })
    : undefined
  /** Queues an event for the subscribers; never holds the stream of the provider's events (a database that hangs). */
  const publish = (tenantId: string, event: Parameters<WebhookHub['publish']>[1]) => {
    if (!hub) return Promise.resolve(0)
    return hub.publish(tenantId, event).catch((err: unknown) => {
      app.log.error({ err, tenantId, type: event.type }, 'webhook event not queued')
      return 0
    })
  }
  /**
   * A person's presence, told once if it changed (WebhookHub.publishChange). `known`: only if something is kept of
   * what was told of them (told again from what this Gateway remembers: one never told, or erased since on whatever
   * Gateway, is neither written nor told).
   */
  const tellPresence = (tenantId: string, userId: string, extension: string | undefined, status: PresenceStatus, known = false) =>
    hub
      ? hub
          .publishChange(tenantId, `presence:${userId}`, status, ['presence.changed'], (_previous, at) => presenceEvent(tenantId, userId, extension, status, at), { known })
          .catch((err: unknown) => {
            app.log.error({ err, tenantId }, 'webhook presence not queued')
            return null
          })
      : Promise.resolve(null)
  // The presence a person settles on, told once it stayed webhookPresenceSettleMs (not awaited): a call that rings
  // and ends within it is no change. One that keeps changing is told as it stands webhookPresenceSettleMaxMs after it
  // started to.
  const presenceSettleMs = options.webhookPresenceSettleMs ?? 2_000
  const presenceSettleMaxMs = options.webhookPresenceSettleMaxMs ?? 10_000
  const settling = new Map<string, { timer: ReturnType<typeof setTimeout>; since: number }>()
  const publishPresence = (tenantId: string, userId: string, extension: string | undefined, status: PresenceStatus) => {
    if (!hub?.leading) return
    if (!presenceSettleMs) return void tellPresence(tenantId, userId, extension, status)
    const k = `${tenantId}\u0000${userId}`
    const before = settling.get(k)
    clearTimeout(before?.timer)
    const since = before?.since ?? Date.now()
    const timer = setTimeout(
      () => {
        settling.delete(k)
        void tellPresence(tenantId, userId, extension, status)
      },
      Math.max(0, Math.min(presenceSettleMs, since + presenceSettleMaxMs - Date.now()))
    )
    timer.unref()
    settling.set(k, { timer, since })
  }
  // Action endpoints (hold, hangup...) legitimately carry no body.
  // The raw text is kept: LiveKit webhooks sign the exact bytes of the body.
  app.addContentTypeParser(['application/json', 'application/webhook+json'], { parseAs: 'string' }, (req, body, done) => {
    try {
      ;(req as { rawBody?: string }).rawBody = body as string
      done(null, body ? JSON.parse(body as string) : {})
    } catch (err) {
      done(Object.assign(err as Error, { statusCode: 400 }), undefined)
    }
  })
  const metrics = options.metrics
  if (metrics) {
    app.addHook('onResponse', async (req, reply) => metrics.request(req.routeOptions.url, reply.statusCode, reply.elapsedTime / 1000))
  }
  // An API answers nothing a browser should render, frame or cache.
  app.addHook('onSend', async (req, reply) => {
    for (const [name, value] of Object.entries(securityHeadersFor(req.url.split('?')[0] ?? '/', options.security))) {
      if (!reply.hasHeader(name)) reply.header(name, value)
    }
  })
  // Origins of the Twake apps allowed to call the Gateway from a browser.
  await app.register(cors, {
    origin: process.env.CORS_ORIGINS?.split(',') ?? false,
    // The plugin's default is GET, HEAD and POST: the browser's preflight would refuse every PUT and DELETE.
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE'],
    // x-twake-call: the Call-ID of the reader's own call in a conference's room (GET /conferences/:id).
    // if-none-match: a trunk only created (PUT /admin/trunks/:id).
    allowedHeaders: ['authorization', 'content-type', 'idempotency-key', 'if-none-match', 'x-cozy-instance', 'x-twake-call']
  })
  await app.register(swagger, { openapi: { info: { title: 'Twake Telephony Gateway', version: '0.1.0' } } })
  // The interactive docs are for development: in production they exist only when API_DOCS=1.
  if (process.env.NODE_ENV !== 'production' || process.env.API_DOCS === '1') await app.register(swaggerUi, { routePrefix: '/docs' })
  await app.register(websocket)

  // The presence of every extension the providers told about, per tenant.
  const presences = new Map<string, Map<string, { userId: string; presence: Presence }>>()
  const presencesOf = (tenantId: string) => {
    const map = presences.get(tenantId) ?? new Map<string, { userId: string; presence: Presence }>()
    presences.set(tenantId, map)
    return map
  }
  /**
   * What is kept of the presences of a tenant, each extension still that of the person it was heard for (the
   * mappings' word now): an extension given to another person since, or to nobody, is forgotten (its next event
   * says who has it).
   */
  const checkedPresences = async (tenantId: string) => {
    const map = presencesOf(tenantId)
    const out: { extension: string; userId: string; status: PresenceStatus }[] = []
    for (const [extension, { userId, presence }] of [...map]) {
      const holder = await dir.userIdForExtension(tenantId, extension).catch(() => userId)
      if (holder !== userId) {
        if (map.get(extension)?.userId === userId) map.delete(extension)
        continue
      }
      out.push({ extension, userId, status: presence.status })
    }
    return out
  }
  /** A person erased (or gone): what is kept of their presence goes too, and is never told again. */
  const forgetPresence = (tenantId: string, userId: string) => {
    const map = presencesOf(tenantId)
    for (const [extension, kept] of [...map]) if (kept.userId === userId) map.delete(extension)
    const k = `${tenantId}\u0000${userId}`
    clearTimeout(settling.get(k)?.timer)
    settling.delete(k)
  }
  const memberNames = new MemberNames(store)
  /** Never rejects: what the names go with is shown without them. */
  const orNobody = <K, V>(tenantId: string, read: Promise<Map<K, V>>): Promise<Map<K, V>> =>
    within(read, Math.min(NAMES_MS, historyWriteMs), 'names').catch((err: unknown) => {
      app.log.warn({ err, tenantId }, 'names of the members not read')
      return new Map<K, V>()
    })
  const namesOf = (tenantId: string, numbers: Iterable<string | undefined>) => orNobody(tenantId, memberNames.of(tenantId, numbers))
  /** The name the call gave is the caller's to choose: the platform's replaces it for a colleague. */
  const named = (names: Map<string, Colleague>, v: Voicemail): Voicemail => {
    const from = v.from && names.get(v.from)
    return from ? { ...v, fromName: from.name, ...(from.email ? { fromEmail: from.email } : {}), ...(from.avatarUrl ? { fromAvatarUrl: from.avatarUrl } : {}) } : v
  }
  // Read once for each group a call goes through: its members' events do not each wait for it, and its end keeps the
  // name the phones rang with.
  const groupNames = new Map<string, Promise<string | undefined>>()
  const groupNameOf = (tenantId: string, callId: string, number: string) => {
    const k = `${tenantId}\u0000${callId}\u0000${number}`
    const known = groupNames.get(k)
    if (known) return known
    const groups = async () => started.get(tenantId)?.listGroups?.()
    const name = within(groups(), Math.min(NAMES_MS, historyWriteMs), 'group name').then(
      list => list?.find(g => g.number === number)?.name,
      (err: unknown) => void app.log.warn({ err, tenantId }, 'name of a group not read')
    )
    groupNames.set(k, name)
    setTimeout(() => groupNames.delete(k), LONGEST_CALL_MS).unref()
    return name
  }
  /** The call with the name of the group it came through. Never rejects: shown by its number without it. */
  const withGroupName = async (tenantId: string, call: Call): Promise<Call> => {
    const { group } = call
    if (!group) return call
    const name = await groupNameOf(tenantId, call.id, group.number)
    return name ? { ...call, group: { ...group, name } } : call
  }
  /**
   * The calls of a group ringing each person now, told again to a page that opens meanwhile (from the notification):
   * the SIP server's call does not say the group. By person, then by call.
   */
  const groupRinging = new Map<string, Map<string, TelephonyEvent>>()
  const trackGroupRinging = (tenantId: string, userId: string, event: TelephonyEvent) => {
    if (!('call' in event.payload)) return
    const { call } = event.payload
    const k = ownerKey(tenantId, userId)
    const ringing = groupRinging.get(k) ?? new Map<string, TelephonyEvent>()
    const forget = () => {
      ringing.delete(call.id)
      if (!ringing.size && groupRinging.get(k) === ringing) groupRinging.delete(k)
    }
    if (event.type !== 'call.ringing' || !call.group) return forget()
    ringing.set(call.id, event)
    groupRinging.set(k, ringing)
    // Forgotten if its end never comes.
    setTimeout(forget, LONGEST_RING_MS).unref()
  }
  // Pump provider events to the Twake users they concern, and keep the history of finished calls. A presence is
  // everyone's business in the tenant; a call is its two parties' only. One event that
  // fails (the database down a moment) is logged and skipped: the stream goes on.
  const deliver = async (tenantId: string, extension: string, heard: TelephonyEvent, mailbox?: string) => {
    // A wake reads the name itself: the end of its call must not wait behind that read.
    const event = heard.type !== 'call.wake' && 'call' in heard.payload ? ({ ...heard, payload: { ...heard.payload, call: await withGroupName(tenantId, heard.payload.call) } } as TelephonyEvent) : heard
    // For the administrators, never the person (step 6b): kept and logged, whoever holds the extension.
    if (event.type === 'alert.raised') {
      const raised = event.payload.alert
      // These count every organisation together, but the event carries only the one that called last.
      if (options.sharedPlatform && PLATFORM_ALERTS.includes(raised.param)) {
        const { kind, param, value, threshold } = raised
        app.log.warn({ alert: { kind, param, value, threshold } }, `platform alert: ${kind} ${param}`)
        if (await leads(tenantId)) metrics?.platformAlert(param)
        return
      }
      const userId = await within(dir.userIdForExtension(tenantId, extension), historyWriteMs, 'alert user').catch(() => undefined)
      const alert = { ...event.payload.alert, ...(userId ? { userId } : {}) }
      // The log says what and how much, never whom nor the number called: the extension as a hash only (the same one
      // across lines, to follow it), the rest in the store, for the administrators.
      const { kind, param, scope, value, threshold } = alert
      app.log.warn({ tenantId, alert: { kind, param, scope, value, threshold, ...(alert.extension && pseudonym ? { ext: pseudonym(tenantId, alert.extension) } : {}) } }, `telephony alert: ${kind} ${param}`)
      if (!(await leads(tenantId))) return
      await within(store.addAlert({ tenantId, at: event.timestamp, alert }), historyWriteMs, 'alert write').catch(err => app.log.error({ err, tenantId }, 'could not record the alert'))
      return
    }
    const userId = await dir.userIdForExtension(tenantId, extension)
    if (!userId) return
    // A mailbox's news (step 11a): for its holder only, never for someone the extension was just given to (the
    // mailbox goes at the next synchronisation, with its messages). The very mailbox of the event, as the voicemail
    // server has it now: another Gateway may have moved it.
    if (event.type === 'voicemail.created' || event.type === 'voicemail.updated' || event.type === 'voicemail.deleted') {
      const vm = voicemailOf(tenantId)
      if (!vm || !(await vm.owns({ extension, userId, ...(mailbox !== undefined ? { mailbox } : {}) }))) return
      // A message of this holder gone (step 11b): its transcription goes and the bot's notice is withdrawn, by the
      // Gateway that writes the mailboxes (the others: nothing; a mailbox moved meanwhile: the reconciliation).
      if (event.type === 'voicemail.deleted') void transcripts.deleted(tenantId, userId, event.payload.id).catch((err: unknown) => app.log.error({ err, tenantId }, 'voicemail transcription not erased'))
      // Every Gateway hears the voicemail server: each tells the screens it holds, never through the shared bus.
      if (event.type !== 'voicemail.created') {
        const told = event.type === 'voicemail.deleted' ? event : { ...event, payload: { voicemail: named(await namesOf(tenantId, [event.payload.voicemail.from]), event.payload.voicemail) } }
        bus.publishHere(tenantId, userId, told)
        return
      }
      // A new message (step 11b): its screens told its transcription is on its way, the subscribers told of it (once,
      // whichever Gateway hears it: eventId), and it is transcribed and told in Chat by the Gateway that writes the
      // mailboxes.
      const v = event.payload.voicemail
      const transcript = transcripts.initial(v)
      const shown = named(await namesOf(tenantId, [v.from]), v)
      bus.publishHere(tenantId, userId, { ...event, payload: { voicemail: transcript ? { ...shown, transcript } : shown } })
      void publish(tenantId, {
        id: eventId(tenantId, 'voicemail.created', v.id, userId),
        type: 'voicemail.created',
        occurred_at: event.timestamp,
        tenant: tenantId,
        voicemail: { id: v.id, user: userId, extension, ...(v.from ? { from: v.from } : {}), received_at: v.receivedAt, duration_sec: v.durationSec }
      })
      void transcripts.heard(tenantId, extension, userId, v).catch((err: unknown) => app.log.error({ err, tenantId }, 'voicemail transcription not asked'))
      return
    }
    // A call held for someone without a window: their browsers are woken (not awaited: the stream goes on).
    if (event.type === 'call.wake') {
      wake(tenantId, userId, event.payload)
      return
    }
    trackGroupRinging(tenantId, userId, event)
    // A colleague of the group answered the call this person was woken for: their notifications say so.
    if (event.type === 'call.taken') {
      wokenOver(tenantId, userId, event.payload.call.id, { reason: 'taken', by: event.payload.by })
      // Their phone rang for it: the subscribers' call.ringing ends, answered elsewhere.
      if (await leads(tenantId)) for (const e of webhookEventsFor(tenantId, userId, extension, event)) void publish(tenantId, e)
      return
    }
    // The call no longer waits for this person: answered (on one of their browsers), or over. Nobody answered: the
    // notification of the call becomes that of a missed call.
    if (woken.size && (event.type === 'call.connected' || event.type === 'call.ended' || event.type === 'call.failed')) {
      const { call } = event.payload
      wokenOver(tenantId, userId, call.id, event.type === 'call.connected' ? { reason: 'answered' } : call.state === 'missed' ? { reason: 'missed' } : { reason: 'over' })
    }
    if (event.type === 'presence.changed') {
      const mapped: TelephonyEvent = { ...event, payload: { ...event.payload, userId, extension } }
      presencesOf(tenantId).set(extension, { userId, presence: event.payload.presence })
      bus.broadcastHere(tenantId, mapped)
      // Each Gateway hears it: told once, when the status changed (never for a new message alone), by the one that
      // holds the lease of the changes of state.
      publishPresence(tenantId, userId, extension, event.payload.presence.status)
      return
    }
    trackOwner(tenantId, userId, event)
    const once = await leads(tenantId)
    // Recorded before it is told: the app reloads its history when it hears that a call ended. A database that
    // hangs holds the tenant's events for a few seconds at most, not for good.
    const entry = once ? historyEntryFor(tenantId, userId, event) : undefined
    if (entry) await within(store.addHistory(entry), historyWriteMs, 'history write').catch(err => app.log.error({ err, callId: entry.callId }, 'could not record call history'))
    bus.publishHere(tenantId, userId, event)
    // The subscribers (step 10a): what rang, was answered, ended or was missed for this person.
    if (once) for (const e of webhookEventsFor(tenantId, userId, extension, event)) void publish(tenantId, e)
  }
  // One change at a time per tenant to what its provider keeps for each person (presences, forwards): a restore
  // hands the store's state whole, and a choice written while it runs would be undone by it. The others wait, for
  // turnMaxMs at most: a provider whose database hangs (its queries have their own bound) holds nobody for good.
  const turns = new Map<string, Promise<unknown>>()
  const inTurn = <T>(tenantId: string, run: () => Promise<T>): Promise<T> => {
    const previous = turns.get(tenantId)
    let waited: Promise<unknown> = Promise.resolve()
    if (previous) {
      let timer: ReturnType<typeof setTimeout> | undefined
      waited = Promise.race([previous, new Promise(resolve => (timer = setTimeout(resolve, turnMaxMs)))]).finally(() => clearTimeout(timer))
    }
    const next = waited.then(run)
    const settled = next.catch(() => undefined)
    turns.set(tenantId, settled)
    void settled.then(() => {
      if (turns.get(tenantId) === settled) turns.delete(tenantId)
    })
    return next
  }
  // What each person chose (absent, "do not disturb" until a date) is the store's: handed to the provider when it
  // starts, and again once the mappings changed, so that a restart forgets nothing and nobody inherits someone
  // else's choice, or rules, with their extension (who holds which extension goes first: syncExtensions).
  // One restore at a time per tenant, retried until it holds: a change heard while one runs (or waits to retry) asks
  // it for one more round, with the mappings as they are then.
  let closing = false
  /** Resolved once the Gateway closes: a round of the mailboxes waiting to retry stops waiting then. */
  let closed!: () => void
  const whenClosing = new Promise<void>(resolve => (closed = resolve))
  const restoring = new Map<string, { again: boolean }>()
  const restoreOnce = (tenantId: string, provider: TelephonyProvider) =>
    inTurn(tenantId, async () => {
      if (provider.syncExtensions) {
        // Read before the mappings: someone the platform speaks of meanwhile is not yet known, and keeps their account this round.
        const known = (await store.listOperatorState(tenantId, MEMBER)).map(({ key }) => key.slice(MEMBER.length))
        await provider.syncExtensions((await store.listMappings(tenantId)).map(m => ({ extension: m.extension, userId: m.userId, ...(m.displayName ? { displayName: m.displayName } : {}) })), known)
      }
      await purgeLeavers(tenantId)
      await wakeable(tenantId, provider)
      const entries = await Promise.all(
        (await store.listUserPresences(tenantId)).map(async r => ({ user: await dir.forUser(tenantId, r.userId), presence: presenceOfRecord(r) }))
      )
      if (provider.restorePresences) await provider.restorePresences(entries)
      else for (const e of entries) await provider.setPresence(e.user, e.presence)
    })
  const restorePresences = async (tenantId: string, provider: TelephonyProvider): Promise<void> => {
    const running = restoring.get(tenantId)
    if (running) {
      running.again = true
      return
    }
    const state = { again: true }
    restoring.set(tenantId, state)
    let attempt = 0
    try {
      while (state.again && !closing) {
        state.again = false
        try {
          await restoreOnce(tenantId, provider)
          attempt = 0
        } catch (err) {
          if (closing) return
          state.again = true
          const delay = RESTORE_RETRY_MS[Math.min(attempt++, RESTORE_RETRY_MS.length - 1)]!
          app.log.warn({ err, tenantId }, `chosen presences not handed to the provider, retrying in ${delay / 1000} s`)
          await new Promise(resolve => setTimeout(resolve, delay).unref())
        }
      }
    } finally {
      restoring.delete(tenantId)
    }
  }
  // The mailboxes (step 11a, ADR 0022): one for each person who holds an extension, theirs whatever extension they
  // hold (its number is theirs, never an extension's), then handed to the SIP server, which
  // sends there the calls nobody takes at their extensions. Written by the Gateway that holds the lease of the
  // mailboxes of the tenant (VoicemailLeases): only one with a voicemail server for
  // it (one without never writes `voicemail_boxes`), one that reaches it before one that does not (asked at each
  // renewal), and within the lease's write window only, asked again before each write to the
  // voicemail server and to the SIP server: a Gateway that lost the lease mid-round stops there, and consumes nothing of
  // an administrator's release. It synchronises when it takes the lease, when a member event (heard here, or by another
  // Gateway: the mark VOICEMAIL_CHANGED) changed who holds which extension or a name, when an
  // administrator lets go what was held back, and every voicemailSyncMs. One synchronisation at a
  // time per tenant, retried until it holds (Wazo may start after the Gateway); a change heard meanwhile asks one more
  // round; failing, or with mailboxes the voicemail server keeps refusing, for voicemailAlertMs, an alert for the
  // administrators. Out of the tenant's turn.
  //
  // An extension given to someone else never sends a call to the previous holder's mailbox: the
  // Gateway that made the change, whichever it is, marks the change for the one that writes the mailboxes, then
  // withdraws that extension from the SIP server at once (tried again if it fails). The SIP server's database itself
  // keeps an older round from undoing it: a round reads the number of the last withdrawal before it
  // reads the holders, and its writes leave out every extension withdrawn after it, in the transaction of the write,
  // which also refuses a write under an older lease than the last one written (the lease's fencing token, a counter):
  // refused while this Gateway holds the lease, the administrators are told and the lease given back. A
  // synchronisation hands the SIP server, before it changes anything in the voicemail server, the mailboxes already
  // their holder's only, and it withdraws after it those whose holder changed meanwhile (a withdrawal that failed). One
  // that fails empties nothing. The same round erases the messages of the people who asked it
  // (DELETE /me/history): no other Gateway ever writes the voicemail server.
  const withdrawVoicemail = async (tenantId: string, provider: TelephonyProvider, changed: string[]) => {
    // Marked first, at each change of the mappings, for the Gateway that writes the mailboxes, whichever it is: it
    // synchronises at its next look (voicemailChangeMs), whatever the withdrawal's retries.
    await store.putOperatorState(tenantId, VOICEMAIL_CHANGED, { at: new Date().toISOString(), extensions: changed }).catch((err: unknown) => app.log.error({ err, tenantId }, 'the change of the holders of the mailboxes not marked for the Gateway that writes them'))
    if (!changed.length || !provider.withdrawVoicemailBoxes) return
    // Only those someone else holds now: an extension left to nobody keeps its mailbox until the round, which sets it
    // aside, or holds it back with the others when too many people went at once:
    // its row is what that guard counts them by. A row already at the new holder's own mailbox (someone back at the
    // extension they had) stays: nothing to withdraw. The holders unread: all of them, never a call to someone else's.
    const vm = voicemailOf(tenantId)
    const extensions = await (async () => {
      const holders = await Promise.all(changed.map(async e => [e, await store.getMappingByExtension(tenantId, e)] as const))
      const rows = vm?.mailboxIsOf ? await provider.listVoicemailBoxes?.().catch(() => undefined) : undefined
      const at = new Map((rows ?? []).map(r => [r.extension, r.mailbox]))
      return holders.flatMap(([e, m]) => (m && !(at.has(e) && vm?.mailboxIsOf?.(at.get(e)!, m.userId)) ? [e] : []))
    })().catch(() => changed)
    if (!extensions.length) return
    for (let attempt = 0; ; attempt++) {
      try {
        await provider.withdrawVoicemailBoxes(extensions)
        return
      } catch (err) {
        if (closing || attempt >= VOICEMAIL_WITHDRAW_TRIES - 1) {
          app.log.error({ err, tenantId }, 'mailboxes of extensions given to someone else not withdrawn from the SIP server: the Gateway that writes the mailboxes leaves them out at its round')
          return
        }
        const delay = voicemailRetryMs[Math.min(attempt, voicemailRetryMs.length - 1)]!
        app.log.warn({ err, tenantId }, `mailboxes of extensions given to someone else not withdrawn from the SIP server, retrying in ${delay / 1000} s`)
        await new Promise(resolve => setTimeout(resolve, delay).unref())
      }
    }
  }
  const voicemailHolder = `gw_${randomBytes(8).toString('hex')}`
  const voicemailLeases = new VoicemailLeases({
    store,
    holder: voicemailHolder,
    ...(options.voicemailLeaseMs !== undefined ? { ms: options.voicemailLeaseMs } : {}),
    // A tenant whose provider started here, for which this Gateway has a voicemail server: 2 it answers and its events
    // are heard, 1 otherwise, asked anew at each renewal.
    tenants: () => [...started.keys()].map(tenantId => [tenantId, voicemailWeight(tenantId)] as const),
    onLead: tenantId => {
      const provider = started.get(tenantId)
      // What a lease of before saw failing is not this one's: a lease taken again, hours after
      // the last, counts from now. The one place it is forgotten: only a lease taken writes, and so tells.
      forgetFailing(tenantId)
      // The last change marked, read first: the round that follows covers it, the next look any made after.
      if (provider)
        void store
          .getOperatorState(tenantId, VOICEMAIL_CHANGED)
          .then(
            mark => void changeSeen.set(tenantId, markOf(mark)),
            () => undefined
          )
          .then(() => syncVoicemail(tenantId, provider))
      if (purgeTimer) void purgeVoicemail(tenantId)
      // The transcriptions and notices left by the one that wrote before (step 11b): this one goes on with them, and
      // catches up with the messages none heard while it did not write (their events missed).
      transcripts.kick(tenantId)
      void transcripts.reconcile(tenantId)
    },
    logger: app.log
  })
  /** How long the voicemail server is given to answer the request of a renewal of the lease: a sixth of the lease. */
  const voicemailProbeMs = Math.max(20, Math.floor((options.voicemailLeaseMs ?? 45_000) / 6))
  const voicemailWeight = async (tenantId: string): Promise<VoicemailWeight> => {
    await refreshIntegrations(tenantId)
    const vm = voicemailOf(tenantId)
    if (!vm) return undefined
    // A request to it now: a Gateway that does not write makes none of its own otherwise.
    const answers = vm.probe ? await within(vm.probe(), voicemailProbeMs, 'voicemail probe').then(() => true, () => false) : true
    return answers && vm.getStatus() === 'CONNECTED' ? 2 : 1
  }
  const mayWriteVoicemail = (tenantId: string) => voicemailLeases.mayWrite(tenantId)
  /**
   * What the administrators are told of the transcriptions and notices (kind `voicemail`, step 11b): once an hour at
   * most for each, a queue full or a service down stays one alert, not one per message.
   */
  const transcriptAlerted = new Map<string, number>()
  const transcriptAlert = async (tenantId: string, param: TranscriptAlert, value: number) => {
    const k = `${tenantId}\u0000${param}`
    const last = transcriptAlerted.get(k)
    if (last !== undefined && Date.now() - last < 3_600_000) return
    transcriptAlerted.set(k, Date.now())
    app.log.warn({ tenantId, alert: { kind: 'voicemail', param, value } }, `telephony alert: voicemail ${param}`)
    await store.addAlert({ tenantId, at: new Date().toISOString(), alert: { kind: 'voicemail', param, scope: 'tenant', value } }).catch((err: unknown) => app.log.error({ err, tenantId }, 'could not record the alert'))
  }
  // The transcription of the messages and the bot's notices (step 11b, ADR 0023), by the Gateway that writes the
  // mailboxes, under its lease: each write of the store made under its generation, refused there once another holds it.
  const transcripts = new VoicemailTranscripts(
    {
      store,
      voicemail: tenantId => voicemailOf(tenantId),
      ...(options.transcription ? { transcription: options.transcription } : {}),
      ...(options.notices ? { notices: options.notices } : {}),
      lease: tenantId => {
        const generation = mayWriteVoicemail(tenantId) ? voicemailLeases.fence(tenantId) : undefined
        return generation === undefined ? undefined : { role: voicemailRole(tenantId), holder: voicemailHolder, generation }
      },
      // The mailboxes as the synchronisation hands them: where each is reached, its holder.
      mailboxes: async tenantId => (await store.listMappings(tenantId)).map(m => ({ extension: m.extension, holder: m.userId })),
      retentionMs: (options.voicemailRetentionDays ?? 30) * 86_400_000,
      // Settled (done, or none and why): the subscribers told, once, never with the text.
      onSettled: (tenantId, r) => {
        const transcript = publicTranscript(r)
        if (!transcript || transcript.status === 'pending') return
        void publish(tenantId, {
          id: eventId(tenantId, 'voicemail.transcribed', r.messageId, r.holder),
          type: 'voicemail.transcribed',
          occurred_at: new Date().toISOString(),
          tenant: tenantId,
          voicemail: { id: r.messageId, user: r.holder, extension: r.extension },
          transcript: { status: transcript.status, ...(transcript.status === 'none' && r.reason ? { reason: r.reason } : {}) }
        })
      },
      alert: transcriptAlert,
      ...(pseudonym ? { pseudonym } : {}),
      log: app.log,
      ...(options.transcriptRetryMs ? { retryMs: options.transcriptRetryMs } : {}),
      ...(options.noticeRetryMs ? { noticeRetryMs: options.noticeRetryMs } : {}),
      ...(options.transcriptEveryMs !== undefined ? { everyMs: options.transcriptEveryMs } : {}),
      ...(options.transcriptReconcileMs !== undefined ? { reconcileEveryMs: options.transcriptReconcileMs } : {}),
      ...(options.transcriptOrphanMs !== undefined ? { orphanConfirmMs: options.transcriptOrphanMs } : {}),
      ...(options.noticeWaitMs !== undefined ? { noticeWaitMs: options.noticeWaitMs } : {}),
      ...(options.transcriptBreakerMs ? { breakerMs: options.transcriptBreakerMs } : {}),
      ...(options.declinedMs !== undefined ? { declinedMs: options.declinedMs } : {})
    },
    () => started.keys()
  )
  // Every Gateway tells its own screens of the transcriptions done, whichever Gateway did them: each watches the store,
  // so each tells the screens it holds only (publishHere), never through the bus shared by the replicas.
  const transcriptWatcher =
    voicemailEnabled && options.transcription
      ? new TranscriptWatcher({
          store,
          tenants: () => started.keys(),
          listening: (tenantId, userId) => bus.listeningHere(tenantId, userId),
          publish: (tenantId, userId, event) => bus.publishHere(tenantId, userId, event),
          log: app.log,
          ...(options.transcription.lang ? { lang: options.transcription.lang } : {}),
          ...(options.transcriptWatchMs !== undefined ? { everyMs: options.transcriptWatchMs } : {})
        })
      : undefined
  /** The SIP server refused the write: a Gateway that holds a later lease wrote the mailboxes. */
  const fenced = (err: unknown) => (err as { code?: unknown } | null)?.code === 'VOICEMAIL_FENCED'
  /**
   * The generation of the lease under which a write of each tenant was last refused, until one is written; the
   * tenants whose administrators were told so. A single refusal is no alarm: a Gateway whose lease another took for
   * its weight keeps its window a moment, and is refused there. Refused again under the next lease it took, it is one.
   * A refusal older than voicemailAlertMs is forgotten: the lease lost then and taken again days later is no next one.
   */
  const fencedUnder = new Map<string, { generation: number; at: number }>()
  const fencedTold = new Set<string>()
  /** The round of the mailboxes under way for each tenant, and when it ends (awaited on close: no write after it). */
  const syncingVoicemail = new Map<string, { again: boolean; ended: Promise<void> }>()
  const voicemailRetryMs = options.voicemailRetryMs ?? RESTORE_RETRY_MS
  /**
   * Since when each tenant's synchronisation fails (`sync-failing`), or its call flows (`flows-failing`), or leaves out mailboxes the voicemail server
   * refuses (`boxes-refused`), and whether the administrators were told: by tenant and what.
   */
  const voicemailFailing = new Map<string, { since: number; told: boolean }>()
  const forgetFailing = (tenantId: string, param?: string) => {
    for (const p of param ? [param] : VOICEMAIL_FAILING) voicemailFailing.delete(`${tenantId}\u0000${p}`)
  }
  const voicemailAlertMs = options.voicemailAlertMs ?? 15 * 60_000
  const syncVoicemail = async (tenantId: string, provider: TelephonyProvider): Promise<void> => {
    await refreshIntegrations(tenantId)
    const vm = voicemailOf(tenantId)
    // Without a voicemail server for the tenant, this Gateway leaves `voicemail_boxes` alone:
    // one that has one writes it. Without the lease, no round (the loop below asks it before each).
    if (!vm || !provider.setVoicemailBoxes) return
    const running = syncingVoicemail.get(tenantId)
    if (running) {
      running.again = true
      return
    }
    let ended!: () => void
    const state = { again: true, pause: false, ended: new Promise<void>(resolve => (ended = resolve)) }
    syncingVoicemail.set(tenantId, state)
    let attempt = 0
    try {
      while (state.again && !closing && mayWriteVoicemail(tenantId)) {
        state.again = false
        if (state.pause) {
          state.pause = false
          await Promise.race([new Promise(resolve => setTimeout(resolve, voicemailRetryMs[0]).unref()), whenClosing])
          if (closing || !mayWriteVoicemail(tenantId)) return
        }
        let asked: ReleaseAsked | undefined
        // The voicemail server has the round in hand: a failure then is its own, not the store's or the SIP server's.
        let atServer = false
        try {
          // The last withdrawal first, then the holders: a withdrawal after this mark is one the round did not see, left
          // out of its writes by the SIP server's database.
          const since = await provider.voicemailMark?.()
          const mappings = await store.listMappings(tenantId)
          const holderAt = new Map(mappings.map(m => [m.extension, m.userId]))
          /** What the SIP server is handed, as said above: never an extension withdrawn since. */
          const handOver = async (boxes: VoicemailBox[]) => {
            if (!mayWriteVoicemail(tenantId)) throw new Error('the mailboxes are no longer written by this Gateway')
            const fence = voicemailLeases.fence(tenantId)
            // A SIP server that numbers no withdrawal: the store read again, what changed since left out.
            const now = since === undefined ? new Map((await store.listMappings(tenantId)).map(m => [m.extension, m.userId])) : undefined
            const kept = now ? boxes.filter(b => now.get(b.extension) === holderAt.get(b.extension)) : boxes
            const written = await provider.setVoicemailBoxes?.(kept, { ...(fence !== undefined ? { fence } : {}), ...(since !== undefined ? { since } : {}) })
            fencedUnder.delete(tenantId)
            fencedTold.delete(tenantId)
            if (kept.length < boxes.length) state.again = true
            // Left out as withdrawn since the mark: another round, after a pause (never a loop on the databases).
            if (written?.withdrawn?.length) {
              state.again = true
              state.pause = true
            }
          }
          // Where each mailbox is reached now, as the SIP server has it: the voicemail server keeps none of it.
          const reached = await provider.listVoicemailBoxes?.()
          asked = (await store.getOperatorState(tenantId, VOICEMAIL_RELEASE)) as ReleaseAsked | undefined
          // A round given this release before did not finish: it may have applied part of it.
          const tried = asked ? ((await store.getOperatorState(tenantId, VOICEMAIL_RELEASE_TRIED)) as { at?: string } | undefined) : undefined
          const interrupted = !!asked && tried?.at === asked.at
          const at = asked?.at
          atServer = true
          const done = await vm.syncMailboxes(
            mappings.map(m => ({ extension: m.extension, userId: m.userId, ...(m.displayName ? { displayName: m.displayName } : {}) })),
            {
              beforeChanges: async boxes => {
                atServer = false
                if (at) {
                  await store.putOperatorState(tenantId, VOICEMAIL_RELEASE_TRIED, { at })
                  await store.deleteOperatorState(tenantId, VOICEMAIL_RELEASE_WAITING)
                }
                await handOver(boxes)
                atServer = true
              },
              mayWrite: () => mayWriteVoicemail(tenantId),
              ...(reached ? { reached } : {}),
              // No retention period: the mailbox of someone gone goes with its messages once past its grace period.
              ...(retentionMs === 0 ? { removeAsideWithMessages: true } : {}),
              ...(asked ? { release: { ...(asked.park !== undefined ? { park: asked.park } : {}), ...(asked.remove !== undefined ? { remove: asked.remove } : {}), of: asked.of } } : {})
            }
          )
          atServer = false
          await handOver(done.boxes)
          // A holder changed meanwhile, on whatever Gateway: its extension loses the mailbox again, one more round.
          const now = new Map((await store.listMappings(tenantId)).map(m => [m.extension, m.userId]))
          const moved = done.boxes.filter(b => now.get(b.extension) !== holderAt.get(b.extension)).map(b => b.extension)
          if (moved.length) {
            await withdrawVoicemail(tenantId, provider, moved)
            state.again = true
          }
          await keepHeldBack(tenantId, done, asked, interrupted, vm.graceDays)
          await eraseAsked(tenantId, vm)
          // The lines at Wazo (step 11c-1, ADR 0027), one for each extension someone holds, then told to the SIP server:
          // it registers an extension at Wazo only once Wazo has its line, and stops before Wazo loses it.
          if (vm.linesOn && vm.syncLines && provider.setWazoLines) {
            const lines = await vm.syncLines(
              (await store.listMappings(tenantId)).map(m => m.extension),
              {
                mayWrite: () => mayWriteVoicemail(tenantId),
                beforeRemoval: async gone => {
                  const told = (await provider.listWazoLines?.()) ?? []
                  await provider.setWazoLines?.(told.filter(e => !gone.includes(e)))
                }
              }
            )
            await provider.setWazoLines(lines.ready)
            // Lines Wazo refused: another round after a pause (never a loop on Wazo).
            if (lines.failed > 0) {
              state.again = true
              state.pause = true
            }
          }
          // The sequential groups, queues and voice menus (step 11c-2, ADR 0028), once the lines their members ring through
          // are there: Wazo makes them, then the SIP server is told which numbers go there (and stops sending calls to
          // one before Wazo loses it).
          // A failure of the flows (the right to read Wazo's groups missing, a Wazo that answers 5xx there) never fails the round of the
          // mailboxes and lines above: it is said, and tried again after a pause when the tenant has flows to run.
          if (vm.linesOn && vm.syncFlows && provider.setCallFlowRoutes) {
            const stored = await store.listCallFlows(tenantId)
            try {
              const flows = await vm.syncFlows(
                stored.map(f => ({ number: f.number, name: f.name, kind: f.kind, ...(f.kind !== 'menu' ? { members: f.members, ringSec: f.ringSec ?? 15 } : {}), ...(f.waitSec ? { waitSec: f.waitSec } : {}), ...(f.kind === 'menu' ? { choices: f.choices, ...(f.greeting ? { greeting: f.greeting } : {}) } : {}) })),
                {
                  mayWrite: () => mayWriteVoicemail(tenantId),
                  beforeRemoval: async gone => {
                    const told = (await provider.listCallFlowRoutes?.()) ?? []
                    await provider.setCallFlowRoutes?.(told.filter(r => !gone.includes(r.number)))
                  }
                }
              )
              await provider.setCallFlowRoutes(flows.routes)
              if (flows.failed > 0) {
                state.again = true
                state.pause = true
                await failingVoicemail(tenantId, 'flows-failing')
              } else forgetFailing(tenantId, 'flows-failing')
            } catch (err) {
              if (!mayWriteVoicemail(tenantId) || fenced(err)) throw err
              app.log.warn({ err, tenantId }, 'call flows not synchronised with the voicemail server (the SIP server keeps what it had)')
              // Flows stored, or routes still told to the SIP server while none is stored (the last flow deleted during the failure).
              if (stored.length || ((await provider.listCallFlowRoutes?.().catch(() => [])) ?? []).length) {
                state.again = true
                state.pause = true
              }
              await failingVoicemail(tenantId, 'flows-failing')
            }
          }
          attempt = 0
          forgetFailing(tenantId, 'sync-failing')
          // Done, but with mailboxes the voicemail server refused (each said in the log, tried again at each round).
          if (done.failed > 0) await failingVoicemail(tenantId, 'boxes-refused', done.failed)
          else forgetFailing(tenantId, 'boxes-refused')
        } catch (err) {
          if (closing) return
          if (fenced(err) && mayWriteVoicemail(tenantId)) {
            // Refused under the lease this Gateway holds: a later token was written there (a lease another Gateway
            // took meanwhile, a store put back, another stack on the same SIP database). The lease given back: the next
            // one taken has a greater token. Refused again under it: the administrators are told.
            const generation = voicemailLeases.fence(tenantId) ?? 0
            const last = fencedUnder.get(tenantId)
            const before = last && Date.now() - last.at < voicemailAlertMs ? last.generation : undefined
            app.log.error({ tenantId, generation, before }, 'mailboxes: the SIP server refused a write under the lease this Gateway holds (a later token written there): the lease given back')
            if (before === undefined) fencedUnder.set(tenantId, { generation, at: Date.now() })
            else if (before < generation && !fencedTold.has(tenantId)) {
              fencedTold.add(tenantId)
              await store.addAlert({ tenantId, at: new Date().toISOString(), alert: { kind: 'voicemail', param: 'sync-fenced', scope: 'tenant', value: 1 } }).catch((e: unknown) => app.log.error({ err: e, tenantId }, 'could not record the alert'))
            }
            await voicemailLeases.drop(tenantId)
            return
          }
          if (!mayWriteVoicemail(tenantId) || fenced(err)) {
            app.log.warn({ tenantId }, 'mailboxes: this Gateway no longer writes them, its synchronisation stopped there')
            return
          }
          state.again = true
          const delay = voicemailRetryMs[Math.min(attempt++, voicemailRetryMs.length - 1)]!
          app.log.warn({ err, tenantId }, `mailboxes not synchronised with the voicemail server (the SIP server keeps what it had), retrying in ${delay / 1000} s`)
          if (asked && atServer) await store.putOperatorState(tenantId, VOICEMAIL_RELEASE_WAITING, { at: asked.at }).catch((e: unknown) => app.log.error({ err: e, tenantId }, 'could not record that the release waits for the voicemail server'))
          await failingVoicemail(tenantId, 'sync-failing')
          await withdrawLeftToNobody(tenantId, provider)
          await Promise.race([new Promise(resolve => setTimeout(resolve, delay).unref()), whenClosing])
        }
      }
    } finally {
      syncingVoicemail.delete(tenantId)
      ended()
    }
  }
  /**
   * A synchronisation that keeps failing (`sync-failing`, its value the minutes since), or that keeps leaving out
   * mailboxes the voicemail server refuses (`boxes-refused`, its value how many), voicemailAlertMs since it began: the
   * administrators are told, once, until it holds again.
   */
  const failingVoicemail = async (tenantId: string, param: (typeof VOICEMAIL_FAILING)[number], count?: number) => {
    const key = `${tenantId}\u0000${param}`
    const failing = voicemailFailing.get(key) ?? { since: Date.now(), told: false }
    voicemailFailing.set(key, failing)
    if (failing.told || Date.now() - failing.since < voicemailAlertMs) return
    failing.told = true
    const minutes = Math.floor((Date.now() - failing.since) / 60_000)
    const value = param === 'boxes-refused' ? (count ?? 0) : minutes
    app.log.warn({ tenantId, param, minutes, value }, 'mailboxes: their synchronisation fails, the administrators are told')
    await store.addAlert({ tenantId, at: new Date().toISOString(), alert: { kind: 'voicemail', param, scope: 'tenant', value } }).catch((err: unknown) => app.log.error({ err, tenantId }, 'could not record the alert'))
  }
  /**
   * The rows of the extensions left to nobody, withdrawn all the same once the synchronisation has failed
   * voicemailAlertMs (the voicemail server's API down while Asterisk still takes calls): no caller leaves a message for
   * months in the mailbox of someone gone. Never a mass, held back or that the guard would hold (more than two rows, and
   * more than half of them): those wait for the round and the administrators.
   */
  const withdrawLeftToNobody = async (tenantId: string, provider: TelephonyProvider) => {
    const failing = voicemailFailing.get(`${tenantId}\u0000sync-failing`)
    if (!failing || Date.now() - failing.since < voicemailAlertMs || !provider.listVoicemailBoxes || !provider.withdrawVoicemailBoxes || !mayWriteVoicemail(tenantId)) return
    try {
      if (await store.getOperatorState(tenantId, VOICEMAIL_HELD)) return
      const rows = await provider.listVoicemailBoxes()
      const held = new Set((await store.listMappings(tenantId)).map(m => m.extension))
      const nobody = rows.filter(r => !held.has(r.extension)).map(r => r.extension)
      if (!nobody.length || (nobody.length > 2 && nobody.length * 2 > rows.length)) return
      await provider.withdrawVoicemailBoxes(nobody)
      app.log.warn({ tenantId, extensions: nobody }, 'mailboxes: their synchronisation still fails, the extensions left to nobody withdrawn from the SIP server')
    } catch (err) {
      app.log.warn({ err, tenantId }, 'mailboxes: the extensions left to nobody not withdrawn while the synchronisation fails')
    }
  }
  /**
   * The erasures of messages asked (VOICEMAIL_ERASE), done by the Gateway that writes the mailboxes, each asked
   * `mayWrite` before each deletion; one asked again meanwhile stays for the next round. Nobody's messages are erased
   * because they lost their extension: their mailbox is set aside, given back if they come back, and its messages go at
   * the end of the retention period.
   */
  const eraseAsked = async (tenantId: string, vm: VoicemailProvider) => {
    for (const { key, value } of await store.listOperatorState(tenantId, VOICEMAIL_ERASE)) {
      const userId = key.slice(VOICEMAIL_ERASE.length)
      const erased = await vm.eraseMessages({ userId }, { mayWrite: () => mayWriteVoicemail(tenantId) })
      // Their transcriptions too (step 11b), the bot's notices withdrawn at once (whether the transcription and the bot
      // are still on or not): rejected under a lease lost, the erasure stays asked for the next round.
      const transcribed = await transcripts.erase(tenantId, userId)
      await store.deleteOperatorState(tenantId, key, value)
      app.log.info({ tenantId, erased, transcribed: transcribed.erased, notWithdrawn: transcribed.notWithdrawn }, 'mailboxes: the messages of a person erased, as asked')
    }
  }
  /** An erasure of the messages of `userId` asked, for the Gateway that writes the mailboxes (at its next look). */
  const askErasure = async (tenantId: string, userId: string) => {
    const at = new Date().toISOString()
    // Its own mark too: one asked again in the same millisecond is still another, kept for the next round.
    await store.putOperatorState(tenantId, `${VOICEMAIL_ERASE}${userId}`, { at, ask: randomBytes(8).toString('hex') })
    await store.putOperatorState(tenantId, VOICEMAIL_CHANGED, { at, erase: true })
    const provider = started.get(tenantId)
    if (provider) void syncVoicemail(tenantId, provider)
  }
  /** One more release in the history (newest first, VOICEMAIL_RELEASES_KEPT of them). */
  const recordRelease = async (tenantId: string, record: ReleaseRecord) => {
    const history = ((await store.getOperatorState(tenantId, VOICEMAIL_RELEASES)) as ReleaseRecord[] | undefined) ?? []
    await store.putOperatorState(tenantId, VOICEMAIL_RELEASES, [record, ...history].slice(0, VOICEMAIL_RELEASES_KEPT))
  }
  /**
   * What a synchronisation held back, too many at once, kept for the administrators (GET
   * /admin/voicemail) until one of them says that very mass is meant (POST /admin/voicemail/release, the counts they
   * saw). The release asked is used once by the next round that finishes, whether that round found
   * what it named (let go) or another mass (held back again, for them to see), and kept in the history of the releases
   * with who asked it; `interrupted` when a round given it before stopped half-way (it may have applied part of it).
   * By the Gateway that writes the mailboxes only.
   */
  const keepHeldBack = async (tenantId: string, done: VoicemailSync, asked: ReleaseAsked | undefined, interrupted: boolean, graceDays: number | undefined) => {
    if (!mayWriteVoicemail(tenantId)) return
    const heldBack: (HeldBack & { of: number }) | undefined = done.heldBack && {
      ...done.heldBack,
      ...(graceDays !== undefined ? { graceDays } : {}),
      ...(done.heldBack.remove !== undefined ? { removeWithMessages: retentionMs === 0 } : {})
    }
    const before = (await store.getOperatorState(tenantId, VOICEMAIL_HELD)) as HeldBack | undefined
    if (heldBack) {
      const mass = before?.park !== heldBack.park || before?.remove !== heldBack.remove || before?.of !== heldBack.of
      // The same mass, with more or fewer new holders waiting, or reached otherwise now: what GET says follows, no new alert.
      if (!mass && (['waiting', 'noneReached', 'graceDays', 'removeWithMessages'] as const).some(k => before?.[k] !== heldBack[k]))
        await store.putOperatorState(tenantId, VOICEMAIL_HELD, { ...heldBack, since: before?.since ?? new Date().toISOString() })
      if (mass) {
        await store.putOperatorState(tenantId, VOICEMAIL_HELD, { ...heldBack, since: before?.since ?? new Date().toISOString() })
        // Told at each new mass held back, each guard on its own: the mailboxes set aside, how many of how many reached;
        // those removed past their grace period, how many (their guard counts all the mailboxes, not those reached).
        const told = (alert: AlertRecord['alert']) => store.addAlert({ tenantId, at: new Date().toISOString(), alert }).catch((err: unknown) => app.log.error({ err, tenantId }, 'could not record the alert'))
        if (heldBack.park !== undefined) await told({ kind: 'voicemail', param: 'held-back', scope: 'tenant', value: heldBack.park, threshold: heldBack.of, ...(heldBack.waiting ? { waiting: heldBack.waiting } : {}), ...(heldBack.noneReached ? { noneReached: true } : {}) })
        if (heldBack.remove !== undefined) await told({ kind: 'voicemail', param: 'held-back-remove', scope: 'tenant', value: heldBack.remove })
      }
    } else if (before) await store.deleteOperatorState(tenantId, VOICEMAIL_HELD)
    if (!asked || !(await store.deleteOperatorState(tenantId, VOICEMAIL_RELEASE, asked))) return
    await store.deleteOperatorState(tenantId, VOICEMAIL_RELEASE_TRIED, { at: asked.at })
    const applied = !!done.released
    // Another number after a round that stopped half-way: that round's own changes may be why, how many is not known.
    const known = (part: VoicemailReleasePart | undefined) => (interrupted && part?.reason === 'changed' ? undefined : part)
    const park = known(done.result?.park)
    const remove = known(done.result?.remove)
    const result = { ...(park ? { park } : {}), ...(remove ? { remove } : {}) }
    await recordRelease(tenantId, { ...asked, applied, ...(interrupted && !applied ? { interrupted: true } : {}), result, done: new Date().toISOString() })
    if (applied) app.log.warn({ tenantId, by: asked.by, park: asked.park, remove: asked.remove, of: asked.of, result }, 'mailboxes held back let go, as an administrator asked')
    else app.log.warn({ tenantId, by: asked.by, park: asked.park, remove: asked.remove, of: asked.of, interrupted }, 'the release an administrator asked not applied: the synchronisation found another mass, held back again')
  }
  // The periodic jobs run on one Gateway at a time (runExclusive): the others pass that turn.
  const exclusive = (job: string, work: () => Promise<unknown>) => () =>
    void store
      .runExclusive(job, async () => {
        await work()
      })
      .catch((err: unknown) => app.log.error({ err, job }, 'periodic job failed, again at the next round'))
  const syncStartedVoicemail = exclusive('voicemail-sync', () => Promise.all([...started].map(([tenantId, provider]) => syncVoicemail(tenantId, provider))))
  // What other Gateways removed goes first, on each Gateway (its own clients); the synchronisation then runs on one.
  const syncAllVoicemail = () => void refreshIntegrations().then(syncStartedVoicemail)
  const voicemailSyncEvery = options.voicemailSyncMs ?? 5 * 60_000
  const voicemailSyncTimer = voicemailEnabled && voicemailSyncEvery > 0 ? setInterval(syncAllVoicemail, voicemailSyncEvery) : undefined
  voicemailSyncTimer?.unref()
  // The changes of holders marked by any Gateway (withdrawVoicemail), looked at by the one that writes the mailboxes.
  const changeSeen = new Map<string, string | undefined>()
  const markOf = (mark: unknown) => (mark as { at?: string } | undefined)?.at
  const voicemailChangeEvery = options.voicemailChangeMs ?? 2_000
  const voicemailChangeTimer =
    voicemailEnabled && voicemailChangeEvery > 0
      ? setInterval(
          exclusive('voicemail-changes', async () => {
          for (const [tenantId, provider] of started) {
            if (!mayWriteVoicemail(tenantId)) {
              changeSeen.delete(tenantId)
              continue
            }
            await store
              .getOperatorState(tenantId, VOICEMAIL_CHANGED)
              .then(mark => {
                const at = markOf(mark)
                if (changeSeen.has(tenantId) && changeSeen.get(tenantId) === at) return
                changeSeen.set(tenantId, at)
                void syncVoicemail(tenantId, provider)
              })
              .catch((err: unknown) => app.log.warn({ err, tenantId }, 'the changes of the holders of the mailboxes not read'))
          }
        }), voicemailChangeEvery)
      : undefined
  voicemailChangeTimer?.unref()
  // The retention period of the messages: those older are deleted, every voicemailPurgeMs and when
  // it takes the lease, by the Gateway that writes the mailboxes (asked before each deletion).
  const retentionMs = (options.voicemailRetentionDays ?? 30) * 86_400_000
  const purgeVoicemail = async (only?: string) => {
    const done = new Set<VoicemailProvider>()
    for (const tenantId of only ? [only] : [...started.keys()]) {
      await refreshIntegrations(tenantId)
      const vm = voicemailOf(tenantId)
      if (!vm || !mayWriteVoicemail(tenantId)) continue
      // The transcriptions of the messages past it (step 11b), each tenant's, the bot's notices withdrawn.
      await transcripts.expire(tenantId, new Date(Date.now() - retentionMs)).catch((err: unknown) => app.log.error({ err, tenantId }, 'transcriptions past the retention period not erased, again at the next round'))
      if (done.has(vm)) continue
      done.add(vm)
      try {
        await vm.purgeMessages(new Date(Date.now() - retentionMs), { mayWrite: () => mayWriteVoicemail(tenantId) })
      } catch (err) {
        app.log.error({ err, tenantId }, 'messages past the retention period not deleted, again at the next round')
      }
    }
  }
  const purgeEvery = options.voicemailPurgeMs ?? 6 * 3_600_000
  const purgeTimer = voicemailEnabled && retentionMs > 0 && purgeEvery > 0 ? setInterval(exclusive('voicemail-purge', () => purgeVoicemail()), purgeEvery) : undefined
  purgeTimer?.unref()
  /** The events of each voicemail server, heard once whatever the providers of its tenant (re)made. */
  const heardVoicemail = new Set<VoicemailProvider>()
  const hearVoicemail = (tenantId: string) => {
    const vm = voicemailOf(tenantId)
    if (!vm || heardVoicemail.has(vm)) return
    heardVoicemail.add(vm)
    void (async () => {
      // At an extension its holder holds now, as the store says at each event.
      for await (const { extension, event, mailbox } of vm.subscribe({
        // Heard (again) after a gap: what came meanwhile is caught up by the Gateway that writes the mailboxes.
        onHeard: () => void transcripts.reconcile(tenantId),
        holders: () => store.listMappings(tenantId)
      })) {
        try {
          await deliver(tenantId, extension, event, mailbox)
        } catch (err) {
          app.log.error({ err, tenantId, type: event.type }, 'voicemail event not delivered')
        }
      }
    })().catch(err => app.log.error({ err }, 'voicemail event stream failed'))
  }
  const started = new Map<string, TelephonyProvider>()
  // The leases of the mailboxes, taken and renewed from now on (with a voicemail server only: one without takes none).
  if (voicemailEnabled) voicemailLeases.start()
  // The trunks and direct numbers the store keeps (step 6, ADR 0016): handed to the provider when it starts, in the
  // tenant's turn, retried until it holds (its database may be late). What it already has is not written again.
  const trunksFor = async (tenantId: string) => {
    const trunks = await store.listTrunks(tenantId)
    const dids = (await store.listDids(tenantId)).map(publicDid)
    return { trunks: providerTrunks(trunks, options.secretsKey), dids, ...(await sortWorkNumbers(store, tenantId, { trunks, dids })), sites: (await store.listSites(tenantId)).map(publicSite) }
  }
  /**
   * With `confirmNumbers` (several organisations), the numbers in use are confirmed once in the life of the deployment.
   * No trunk is handed before that, at the start or by a change: a start where this fails takes nothing away from the
   * SIP server, and hands it no number that waits.
   */
  let numbersInUse: Promise<void> | undefined
  const confirmNumbersInUse = () =>
    (numbersInUse ??= (async () => {
      const conflicts = await store.confirmNumbersInUse({ decidedAt: new Date().toISOString(), decidedBy: 'migration' })
      for (const { tenantId, takenBy, first, last } of conflicts ?? []) {
        app.log.error({ tenantId, takenBy, first, last }, 'numbers in use declared by two organisations: confirmed for the one that uses them, or whose trunk is the oldest, the other waits for the platform')
      }
    })().catch((err: unknown) => {
      numbersInUse = undefined
      throw err
    }))
  /** The tenants whose provider has their trunks: the others' are saved and carry no call (GET /admin/trunks/status). */
  const trunksHanded = new Set<string>()
  /** The trunks each tenant's provider refused as they are kept, or trunkAddressWatch: the others are handed over without them. */
  const trunksRefused = new Map<string, ReadonlyMap<string, TrunkRefusal>>()
  const trunkAddressWatch = options.trunkAddresses && new TrunkAddressWatch(options.trunkAddresses, app.log)
  /** The work numbers of its members that each tenant's provider refused: another organisation has them. */
  const workRefused = new Map<string, ReadonlySet<string>>()
  /** The work numbers each tenant's provider was not handed, and why: each is logged when its reason changes. */
  const workLeftOut = new Map<string, ReadonlyMap<string, LeftOutReason>>()
  const logLeftOut = (tenantId: string, leftOut: ReadonlyMap<string, LeftOutReason>) => {
    const known = workLeftOut.get(tenantId)
    workLeftOut.set(tenantId, leftOut)
    const news = new Map<LeftOutReason, string[]>()
    for (const [number, reason] of leftOut) if (known?.get(number) !== reason) news.set(reason, [...(news.get(reason) ?? []), number])
    for (const [reason, numbers] of news) app.log.warn({ tenantId, reason, numbers }, 'work numbers of members left out')
  }
  /**
   * Hands the set to the provider without the trunks it refuses, when they `mayBeLeftOut`: one saved before the
   * provider was there (which alone checks some of it) never keeps the others from their calls. The provider names the
   * trunk at fault (`trunkId`) and has written nothing then; any other failure is thrown. The work number of a member
   * that another organisation has (`numbers`) is always left out: no trunk goes for it.
   */
  const handTrunks = async (tenantId: string, setTrunks: NonNullable<TelephonyProvider['setTrunks']>, stored: Awaited<ReturnType<typeof trunksFor>>, mayBeLeftOut: (trunkId: string) => boolean) => {
    const freed = new Set(stored.trunks.filter(t => t.freed).map(t => t.id))
    const has = (x: { trunkId: string }) => !freed.has(x.trunkId)
    const all = { trunks: stored.trunks.filter(t => !t.freed), dids: stored.dids.filter(has), sites: stored.sites.filter(has), work: stored.work.filter(has) }
    let set = all
    const leftOut = new Map(stored.leftOut)
    if (options.confirmNumbers) {
      // A trunk whose number the platform has not confirmed stays out, with its direct numbers, its sites and the work
      // numbers that go through it; so does a number of a trunk that goes, when it is not confirmed itself.
      const decisions = await store.listNumberDecisions(tenantId)
      const kept = confirmedOnly(tenantId, all, decisions)
      const work = all.work.filter(w => {
        const { state } = statusOf(tenantId, { first: w.number, last: w.number }, decisions)
        if (state === 'confirmed' && kept.trunks.some(t => t.id === w.trunkId)) return true
        leftOut.set(w.number, state === 'refused' ? 'refused by the platform' : 'waiting for the platform')
        return false
      })
      set = { ...kept, work }
    }
    const refused = trunkAddressWatch?.refusals(tenantId, set.trunks) ?? new Map<string, TrunkRefusal>()
    const without = new Set<string>()
    const kept = (x: { trunkId: string }) => !refused.has(x.trunkId)
    for (;;) {
      try {
        const dids = withWorkNumbers(set.dids, set.work.filter(w => !without.has(w.number)))
        await setTrunks(set.trunks.filter(t => !refused.has(t.id)), dids.filter(kept), set.sites.filter(kept))
        trunksRefused.set(tenantId, refused)
        workRefused.set(tenantId, without)
        for (const w of set.work) if (!kept(w)) leftOut.set(w.number, 'its trunk is left out')
        logLeftOut(tenantId, leftOut)
        return
      } catch (err) {
        const { trunkId, code, message, numbers } = err as Error & { trunkId?: string; code?: string; numbers?: string[] }
        const taken = set.work.filter(w => numbers?.includes(w.number) && !without.has(w.number)).map(w => w.number)
        if (taken.length) {
          for (const number of taken) without.add(number)
          const news = taken.filter(number => !workRefused.get(tenantId)?.has(number))
          if (news.length) app.log.warn({ tenantId, numbers: news }, 'work numbers of members left out: another organisation has them')
          continue
        }
        if (!trunkId || refused.has(trunkId) || !set.trunks.some(t => t.id === trunkId) || !mayBeLeftOut(trunkId)) throw err
        refused.set(trunkId, { id: trunkId, code, message })
        const before = trunksRefused.get(tenantId)?.get(trunkId)
        if (!before || before.code === 'TRUNK_ADDRESS') app.log.error({ err, tenantId, trunkId }, 'trunk refused by the provider: left out, with its numbers, until it is changed')
      }
    }
  }
  /** Never fails what it follows: the confirmations left go at the next change of the trunks, or the next hand-over. */
  const forgetUndeclaredNumbers = (tenantId: string) =>
    store.forgetUndeclaredNumbers(tenantId).catch((err: unknown) => app.log.error({ err, tenantId }, 'numbers no longer declared keep their confirmation for now'))
  /** The tenants whose trunks wait to be handed over, or to be tried again: a change heard meanwhile goes with them. */
  const trunksDue = new Set<string>()
  // Gathered, since each handover writes every direct number of the tenant again.
  const restoreTrunksSoon = (tenantId: string) => {
    const provider = started.get(tenantId)
    if (!provider || trunksDue.has(tenantId)) return
    trunksDue.add(tenantId)
    setTimeout(() => void restoreTrunks(tenantId, provider), RESTORE_SOON_MS).unref()
  }
  /**
   * A number confirmed for one organisation, or the registration of its trunk, may still be another's on the SIP
   * server, until that one is handed its own.
   */
  const retryTakenNumbers = () => {
    for (const tenantId of trunksHanded) {
      const taken = [...(trunksRefused.get(tenantId)?.values() ?? [])].some(r => r.code === 'NUMBER_OTHER_TENANT' || r.code === 'REGISTRATION_OTHER_TENANT')
      if (taken || workRefused.get(tenantId)?.size) restoreTrunksSoon(tenantId)
    }
  }
  const restoreTrunks = async (tenantId: string, provider: TelephonyProvider) => {
    if (!provider.setTrunks) return
    for (let attempt = 0; !closing; attempt++) {
      try {
        if (options.confirmNumbers) await confirmNumbersInUse()
        await inTurn(tenantId, async () => {
          trunksDue.delete(tenantId)
          await handTrunks(tenantId, provider.setTrunks!.bind(provider), await trunksFor(tenantId), () => true)
          await forgetUndeclaredNumbers(tenantId)
        })
        if (!trunksHanded.has(tenantId)) {
          trunksHanded.add(tenantId)
          retryTakenNumbers()
        }
        return
      } catch (err) {
        trunksDue.add(tenantId)
        if (closing) return
        const delay = RESTORE_RETRY_MS[Math.min(attempt, RESTORE_RETRY_MS.length - 1)]!
        // An error once, when the short waits are over: a late database is not one.
        const level = attempt === RESTORE_RETRY_MS.length - 1 ? 'error' : 'warn'
        app.log[level]({ err, tenantId }, `trunks not handed to the provider, retrying in ${delay / 1000} s`)
        await new Promise(resolve => setTimeout(resolve, delay).unref())
      }
    }
  }
  // On every Gateway: each hands the trunks over and says which are left out from what it knows itself.
  let recheckingTrunks = false
  const recheckTrunkAddresses = async (watch: TrunkAddressWatch) => {
    if (recheckingTrunks) return
    recheckingTrunks = true
    await Promise.all(
      [...trunksHanded].map(async tenantId => {
        try {
          const trunks = (await store.listTrunks(tenantId)).map(t => ({ id: t.id, ...t.config }))
          if ((await watch.recheck(tenantId, trunks)) && !closing) restoreTrunksSoon(tenantId)
        } catch (err) {
          app.log.warn({ err, tenantId }, 'addresses of the trunks not checked again, tried at the next round')
        }
      })
    )
    recheckingTrunks = false
  }
  const trunkAddressTimer = trunkAddressWatch && setInterval(() => void recheckTrunkAddresses(trunkAddressWatch), options.trunkAddressesMs ?? 60_000)
  trunkAddressTimer?.unref()
  // The outbound rules the store keeps (step 6b, ADR 0017): handed to the provider when it starts, as the trunks; none
  // kept, the empty ones (no profile, no cap, the default thresholds).
  const outboundFor = async (tenantId: string): Promise<Outbound> => {
    const r = await store.getOutbound(tenantId)
    return r ? { policy: r.policy, profiles: r.profiles, assignments: r.assignments } : EMPTY_OUTBOUND
  }
  const restoreOutbound = async (tenantId: string, provider: TelephonyProvider) => {
    if (!provider.setOutboundPolicy) return
    for (let attempt = 0; !closing; attempt++) {
      try {
        if (!(await provider.getCapabilities()).outboundPolicy) return
        // In the store's turn for these rules: a change another Gateway makes meanwhile is handed after this one.
        await inTurn(tenantId, () => store.holdOutbound(tenantId, o => provider.setOutboundPolicy!(o.policy, o.profiles, o.assignments)))
        return
      } catch (err) {
        if (closing) return
        const delay = RESTORE_RETRY_MS[Math.min(attempt, RESTORE_RETRY_MS.length - 1)]!
        app.log.warn({ err, tenantId }, `outbound rules not handed to the provider, retrying in ${delay / 1000} s`)
        await new Promise(resolve => setTimeout(resolve, delay).unref())
      }
    }
  }
  // Web Push (ADR 0015). Who can be woken: the holders of an extension with at least one browser subscribed, when
  // the Gateway can send pushes; written where the provider holds calls for them (always in the tenant's turn).
  const push = options.push
  push?.useLogger(app.log)
  /**
   * The people of the tenant who no longer hold an extension lose their browsers' subscriptions (they left), at the
   * first reconciliation once they have been without one for the grace period (since this Gateway first found them
   * so): an extension missing a moment (taken back then given again, moved in two synchronisations) loses nothing.
   */
  const purgeGraceMs = options.pushPurgeGraceMs ?? PUSH_PURGE_GRACE_MS
  /** Since when each person with a subscription was found holding no extension (by ownerKey). */
  const withoutExtension = new Map<string, number>()
  const purgeLeavers = async (tenantId: string) => {
    if (!push) return
    const holders = new Set((await store.listMappings(tenantId)).map(m => m.userId))
    const now = Date.now()
    const users = await store.listPushUsers(tenantId)
    for (const key of withoutExtension.keys()) if (key.startsWith(`${tenantId}\u0000`) && !users.some(u => ownerKey(tenantId, u) === key)) withoutExtension.delete(key)
    for (const userId of users) {
      const key = ownerKey(tenantId, userId)
      if (holders.has(userId)) {
        withoutExtension.delete(key)
        continue
      }
      const since = withoutExtension.get(key)
      if (since === undefined) {
        withoutExtension.set(key, now)
        app.log.info({ tenantId, userId }, 'someone with push subscriptions holds no extension: removed at a reconciliation after the grace period if still so')
        continue
      }
      if (now - since < purgeGraceMs) continue
      await forgetBrowsers(store, tenantId, [userId])
      withoutExtension.delete(key)
      app.log.info({ tenantId, userId }, 'push subscriptions of someone who holds no extension any more removed')
    }
  }
  const wakeable = async (tenantId: string, provider: TelephonyProvider) => {
    if (!provider.setWakeable) return
    const users = push && (await push.publicKey()) ? new Set(await store.listPushUsers(tenantId)) : new Set<string>()
    await provider.setWakeable(users.size ? (await store.listMappings(tenantId)).filter(m => users.has(m.userId)).map(m => ({ extension: m.extension, userId: m.userId })) : [])
  }
  /** One person's line of `wakeable`: whether they can be woken now, the others untouched. */
  const wakeableOne = async (tenantId: string, provider: TelephonyProvider, userId: string) => {
    if (!provider.setWakeableOne) return wakeable(tenantId, provider)
    const mapping = await store.getMappingByUser(tenantId, userId)
    if (!mapping) return
    const on = !!push && !!(await push.publicKey()) && (await store.listPushSubscriptions(tenantId, userId)).length > 0
    await provider.setWakeableOne({ extension: mapping.extension, userId }, on)
  }
  /** Browsers their push service says are gone: their people may no longer be wakeable. */
  const forgetGone = (gone: { tenantId: string; userId: string }[]) => {
    for (const { tenantId, userId } of gone) {
      const provider = started.get(tenantId)
      if (provider) void inTurn(tenantId, () => wakeableOne(tenantId, provider, userId)).catch(err => app.log.error({ err, tenantId }, 'who can be woken not handed to the provider'))
    }
  }
  const sendPush = async (tenantId: string, userId: string, message: PushMessage, ttlSec: number) => {
    if (!push || !(await leads(tenantId))) return
    const { gone } = await push.notify(tenantId, userId, message, ttlSec)
    forgetGone(gone)
  }
  /**
   * The calls each person is being woken for, by tenant, person and call: what their notification shows, whether it
   * was sent, and the pushes about it in order (the end of a call never overtakes its ringing). Set as soon as the
   * provider says so, before anything is read: an end that comes meanwhile is not missed.
   */
  type Shown = Omit<Extract<PushMessage, { type: 'call' }>, 'type' | 'until'>
  const woken = new Map<string, { shown: Shown; at: number; sent: boolean; over: boolean; chain: Promise<void> }>()
  const wokenKey = (tenantId: string, userId: string, callId: string) => `${tenantId}\u0000${userId}\u0000${callId}`
  const nameOf = async (tenantId: string, number: string) => (await namesOf(tenantId, [number])).get(number)?.name.slice(0, 64)
  const wake = (tenantId: string, userId: string, { call, waitSec }:Extract<TelephonyEvent, { type: 'call.wake' }>['payload']) => {
    if (!push) return
    const k = wokenKey(tenantId, userId, call.id)
    if (woken.has(k)) return
    const entry = { shown: { callId: call.id, number: call.remoteNumber } as Shown, at: call.startedAt ? Date.parse(call.startedAt) : Date.now(), sent: false, over: false, chain: Promise.resolve() }
    woken.set(k, entry)
    // Forgotten if its end never comes.
    setTimeout(() => woken.delete(k), (waitSec + 600) * 1000).unref()
    const until = Date.now() + waitSec * 1000
    entry.chain = (async () => {
      // The caller's name and the group's, as the mappings and the groups give them: what the notification shows, nothing more.
      const [name, { group }] = await Promise.all([nameOf(tenantId, call.remoteNumber), withGroupName(tenantId, call)])
      entry.shown = { ...entry.shown, ...(name ? { name } : {}), ...(group ? { group } : {}) }
      // Over already (the caller hung up while the names were read): no call to answer is shown.
      if (entry.over) return
      entry.sent = true
      await sendPush(tenantId, userId, { type: 'call', ...entry.shown, until }, waitSec)
    })().catch(err => app.log.error({ err, tenantId }, 'push for a call not sent'))
  }
  /**
   * The call `callId` no longer waits for this person: their browsers' notification is replaced, after its ringing.
   * Missed: a missed call (sent even if the ringing never was). Otherwise only where the ringing was shown: answered
   * (by them, on one of their browsers), taken (by `by`, a colleague of the group), over.
   */
  const wokenOver = (tenantId: string, userId: string, callId: string, end: { reason: 'answered' | 'missed' | 'over' } | { reason: 'taken'; by: string }) => {
    const k = wokenKey(tenantId, userId, callId)
    const entry = woken.get(k)
    if (!entry) return
    woken.delete(k)
    entry.over = true
    entry.chain = entry.chain
      .then(async () => {
        if (end.reason === 'missed') return sendPush(tenantId, userId, { type: 'missed', ...entry.shown, at: entry.at }, MISSED_TTL_SEC)
        if (!entry.sent) return
        const by = end.reason === 'taken' ? { number: end.by, ...(await nameOf(tenantId, end.by).then(name => (name ? { name } : {}))) } : undefined
        return sendPush(tenantId, userId, { type: 'ended', ...entry.shown, reason: end.reason, ...(by ? { by } : {}) }, ENDED_TTL_SEC)
      })
      .catch(err => app.log.error({ err, tenantId }, 'push for the end of a call not sent'))
  }
  // A member event that changed who holds which extension: the provider hears it at once.
  const extensionsMoved = (tenantId: string, extensions: string[]) => {
    const provider = started.get(tenantId)
    if (provider) void restorePresences(tenantId, provider)
    // The extensions given to someone else lose their mailbox at once, whatever Gateway made the change, and the one that writes the mailboxes hears of it.
    if (provider) void withdrawVoicemail(tenantId, provider, extensions).then(() => syncVoicemail(tenantId, provider))
    // Extensions given to someone else, or to nobody: what was heard of them before is forgotten.
    void checkedPresences(tenantId).catch((err: unknown) => app.log.error({ err, tenantId }, 'presences not checked against the mappings'))
  }
  options.memberAccounts?.onChange(extensionsMoved)
  options.memberAccounts?.onNumbersChange(restoreTrunksSoon)
  options.memberAccounts?.useTurns(inTurn)
  // A "do not disturb" chosen in the platform's settings: as PUT /me/presence does, the provider first. The message
  // stays the member's own. One that cannot be applied is said and left: the settings that follow are still read.
  options.languages?.onDoNotDisturb(async (tenantId, userId, wanted) => {
    if (!registry.serves(tenantId)) return
    const provider = registry.forTenant(tenantId)
    await inTurn(tenantId, async () => {
      const user = await dir.forUser(tenantId, userId)
      const choice = await store.getUserPresence(tenantId, userId)
      if (!wanted && choice?.status !== 'dnd') return
      const since = new Date().toISOString()
      if (!wanted) {
        await provider.setPresence(user, { status: 'available', source: 'user', since })
        return store.deleteUserPresence(tenantId, userId)
      }
      const chosen = { status: 'dnd' as const, since, ...(wanted.until ? { until: wanted.until } : {}), ...(choice?.message ? { message: choice.message } : {}) }
      await provider.setPresence(user, { ...chosen, source: 'user' })
      await store.setUserPresence({ tenantId, userId, ...chosen })
    }).catch((err: unknown) => app.log.warn({ err, tenantId }, 'the "do not disturb" of the settings not applied'))
  })
  /** The tenants whose provider this Gateway listens to now. */
  const listened = new Set<string>()
  const listenTo = (tenantId: string, provider: TelephonyProvider) => {
    if (listened.has(tenantId)) return
    listened.add(tenantId)
    void (async () => {
      for await (const { extension, event } of provider.subscribe()) {
        if (metrics && 'call' in event.payload) metrics.call(event.payload.call.id, event.type === 'call.ended' || event.type === 'call.failed')
        try {
          await deliver(tenantId, extension, event)
        } catch (err) {
          app.log.error({ err, tenantId, type: event.type }, 'provider event not delivered')
        }
      }
    })()
      .catch(err => {
        metrics?.providerError()
        app.log.error({ err }, 'provider event stream failed')
      })
      .finally(() => listened.delete(tenantId))
  }
  // Every Gateway listens to its tenants' providers and tells its own screens, keeping its own state (the calls, the
  // presences, the browsers woken; ADR 0011). With replicas (a shared bus), what must happen once for an event (the
  // Web Push, the writes, the webhooks, the alerts) is done by the holder of the lease of the provider only.
  const providerLeases =
    bus instanceof PgEventBus
      ? new VoicemailLeases({
          store,
          holder: voicemailHolder,
          ...(options.providerLeaseMs !== undefined ? { ms: options.providerLeaseMs } : {}),
          role: tenantId => `provider:${tenantId}`,
          label: 'provider events',
          tenants: () => [...started.keys()].map(tenantId => [tenantId, 1] as const),
          onLead: () => undefined,
          logger: app.log
        })
      : undefined
  /** Whether this Gateway does what must happen once for an event of the provider of `tenantId` (its first lease asked, awaited). */
  const leads = async (tenantId: string) => {
    if (!providerLeases) return true
    await providerLeases.settled()
    return providerLeases.mayWrite(tenantId)
  }
  providerLeases?.start()
  // To this Gateway's screens only: every Gateway follows the stored records, and tells its own.
  const phoneChanged = (tenantId: string) => bus.broadcastHere(tenantId, { type: 'phone.changed', timestamp: new Date().toISOString(), payload: {} })
  registry.onCreate = (tenantId, provider) => {
    started.set(tenantId, provider)
    void restorePresences(tenantId, provider)
    void syncVoicemail(tenantId, provider)
    hearVoicemail(tenantId)
    // Its lease of the mailboxes asked at once (it may have none to take: another Gateway writes them).
    if (voicemailOf(tenantId)) void voicemailLeases.renew()
    void restoreTrunks(tenantId, provider)
    void restoreOutbound(tenantId, provider)
    void providerLeases?.renew()
    listenTo(tenantId, provider)
    phoneChanged(tenantId)
  }
  registry.onStop = tenantId => {
    started.delete(tenantId)
    phoneChanged(tenantId)
  }
  registry.onForget = retryTakenNumbers
  // The alerts past their retention go every hour (and once at start), whoever they belong to (step 6b). With them,
  // what erasures and changes of hands keep past OPERATOR_KEPT_MS, with an operator or not (third review 10b, n°3).
  const memberErasure =
    options.memberErasureDays === undefined
      ? undefined
      : new MemberErasure({
          store,
          days: options.memberErasureDays,
          openRooms: async (tenantId, rooms) => (await options.conference?.bridge(tenantId)?.openRooms(rooms)) ?? new Set(),
          onErased: forgetPresence,
          log: app.log
        })
  const purgeAlerts = () =>
    Promise.all([
      store.purgeAlerts(new Date(Date.now() - ALERT_RETENTION_DAYS * 86_400_000).toISOString()).then(
        n => {
          if (n) app.log.info({ purged: n }, 'alerts past their retention removed')
        },
        err => app.log.error({ err }, 'alerts not purged')
      ),
      store.purgeErasures(new Date(Date.now() - OPERATOR_KEPT_MS).toISOString()).then(
        n => {
          if (n) app.log.info({ purged: n }, 'erasures and changes of hands past their days removed')
        },
        err => app.log.error({ err }, 'erasures not purged')
      ),
      memberErasure?.round().catch((err: unknown) => app.log.error({ err }, 'member erasure: the round failed, again at the next one'))
    ])
  const alertPurge = setInterval(exclusive('alert-purge', purgeAlerts), options.alertPurgeIntervalMs ?? 3_600_000)
  alertPurge.unref()
  /**
   * How a tenant's trunks are doing (step 7), as its SIP server says: one read for every reader within
   * trunkStatusCacheMs (the screens open, the watch of step 10a), the reads under way included; a failure is logged
   * when it starts and when it ends, not at every read. `available`: false when the provider cannot say or did not.
   */
  const trunkStatusOf = (tenantId: string, provider: TelephonyProvider): Promise<{ available: boolean; items: TrunkStatus[] }> => {
    const kept = trunkStatus.get(tenantId)
    if (kept && Date.now() - kept.at < trunkStatusMs) return kept.answer
    const answer = (async () => {
      try {
        const items = await provider.getTrunkStatus!()
        if (trunkStatusFailing.delete(tenantId)) app.log.info({ tenantId }, 'trunks: the SIP server says how they are doing again')
        return items ? { available: true, items } : { available: false, items: [] }
      } catch (err) {
        if (!trunkStatusFailing.has(tenantId)) {
          trunkStatusFailing.add(tenantId)
          app.log.warn({ err, tenantId }, 'trunks: the SIP server did not say how they are doing')
        }
        return { available: false, items: [] }
      }
    })()
    trunkStatus.set(tenantId, { at: Date.now(), answer })
    return answer
  }
  // The operator of the trunks (step 10b, ADR 0021): what is kept in step with it, by the Gateway that leads.
  const remoteKey = erasedRemoteKey(options.secretsKey)
  const operatorSync = operatorsOn
    ? new OperatorSync({
        store,
        operators: liveOperators.live,
        refresh: () => liveOperators.refresh(),
        ...(hub ? { leading: () => hub.leading } : {}),
        ...(options.operatorSyncMs ? { everyMs: options.operatorSyncMs } : {}),
        ...(options.operatorSettleMs !== undefined ? { settleMs: options.operatorSettleMs } : {}),
        ...(remoteKey ? { remoteKey } : {}),
        restorable: restoreRefusalOf(store),
        logger: app.log
      })
    : undefined
  // trunk.degraded (step 10a, ADR 0020): the trunks of the tenants served, read on a schedule, from what the SIP server
  // already says of them (registration, servers probed).
  const trunkWatch =
    hub && options.trunkWatchMs !== 0
      ? new TrunkWatch({
          leading: () => hub.leading,
          publishChange: (...args) => hub.publishChange(...args),
          tenants: () => [...started.keys()],
          read: async tenantId => {
            const provider = started.get(tenantId)
            if (!provider?.getTrunkStatus || !(await provider.getCapabilities()).trunks) return undefined
            const status = await trunkStatusOf(tenantId, provider)
            if (!status.available) return undefined
            // The SIP server no longer has those left out for their addresses: told as down, not as a partial read.
            const out = [...(trunksRefused.get(tenantId)?.values() ?? [])].filter(r => r.code === 'TRUNK_ADDRESS').map(r => r.id)
            return [...status.items.filter(t => !out.includes(t.id)), ...out.map(id => ({ id, registration: { state: 'unregistered' as const }, servers: [] }))]
          },
          names: async tenantId => new Map((await store.listTrunks(tenantId)).map(t => [t.id, t.config.name])),
          told: tenantId => store.listWebhookStates(tenantId, 'trunk:'),
          // Step 10b: whether its fallback is set at the operator (the callers reach it while the trunk is out).
          ...(operatorSync ? { fallback: (tenantId: string, trunkId: string) => operatorSync.fallbackOf(tenantId, trunkId) } : {}),
          ...(options.trunkWatchMs ? { everyMs: options.trunkWatchMs } : {}),
          ...(options.trunkWatchConfirm ? { confirm: options.trunkWatchConfirm } : {}),
          logger: app.log
        })
      : undefined
  // This Gateway tells the changes of state from now on (all tenants), or hears the events of some tenants again
  // (those only): what changed while another one told them (or nobody, the lease lapsing) is told now, each presence
  // it knows, still of the person it was heard for, compared to what was told. A person of whom nothing is kept is
  // neither written nor told (nothing changed for the subscribers: they never heard of them, or they were erased). By
  // batches: the API and the queue keep their share of the database meanwhile.
  hub?.onLead(async tenants => {
    for (const tenantId of tenants ?? [...started.keys()]) {
      const all = await checkedPresences(tenantId)
      for (let i = 0; i < all.length; i += PRESENCE_BATCH) {
        if (closing || !hub.leading) return
        await Promise.all(all.slice(i, i + PRESENCE_BATCH).map(p => tellPresence(tenantId, p.userId, p.extension, p.status, true)))
      }
    }
  })
  app.addHook('onReady', async () => {
    void purgeAlerts()
    hub?.start()
    trunkWatch?.start()
    if (options.operatorSyncMs !== 0) operatorSync?.start()
    transcripts.start()
    void transcriptWatcher?.start()
    if (options.supervision) supervision.start(options.recordingSweepMs ?? 600_000)
  })
  app.addHook('onClose', async () => {
    closing = true
    closed()
    for (const { timer } of settling.values()) clearTimeout(timer)
    settling.clear()
    clearInterval(alertPurge)
    clearInterval(purgeTimer)
    clearInterval(voicemailSyncTimer)
    clearInterval(voicemailChangeTimer)
    clearInterval(trunkAddressTimer)
    await supervision.stop()
    transcriptWatcher?.stop()
    // A transcription or a notice under way ends first: nothing written after (and nothing under a lease given back).
    await transcripts.stop()
    await voicemailLeases.stop()
    await providerLeases?.stop()
    // A round of the mailboxes under way ends first, its write in the SIP server's database included: none after.
    await Promise.all([...syncingVoicemail.values()].map(s => s.ended))
    await liveVoicemail.close()
    trunkWatch?.stop()
    // Its round under way ends first: the store is closed after (review 10b, n°25).
    await operatorSync?.stop()
    await hub?.stop()
    await registry.closeAll()
    await store.close()
  })

  // What /health/ready answers, with what is degraded and why.
  app.get('/ready', async (_req, reply) => {
    const providers = registry.all()
    const statuses = providers.map(p => p.getStatus())
    const ready = isReady()
    // The voicemail servers (step 11a): calls go through without them, a mailbox left out; degraded, never not ready.
    const mailboxes = [...heardVoicemail]
    const degraded = statuses.filter(s => s === 'DEGRADED').length + mailboxes.filter(v => v.getStatus() !== 'CONNECTED').length
    // Why, in the providers' few words (no addresses): the details are in the log.
    const reasons = [...new Set([...providers, ...mailboxes].flatMap(p => (p.getStatus() === 'CONNECTED' ? [] : [p.getStatusReason?.()])).filter((r): r is string => !!r))]
    return reply.code(ready ? 200 : 503).send({ ready, ...(degraded ? { degraded } : {}), ...(reasons.length ? { reasons } : {}) })
  })
  app.get('/openapi.json', async () => app.swagger())

  // Recording and supervision (step 11d, ADR 0029): who may, the record of each recording, the sweep (retention, erasure).
  const supervisorPolicy = options.supervisor ?? supervisorPolicyFromEnv(process.env)
  const supervision = new Supervision({
    store,
    provider: tenantId => options.supervision?.(tenantId),
    retentionDays: options.recordingRetentionDays ?? 30,
    ...(options.supervisionSpyWaitMs !== undefined ? { spyWaitMs: options.supervisionSpyWaitMs } : {}),
    ...(options.supervisionSettleMs !== undefined ? { settleMs: options.supervisionSettleMs } : {}),
    ...(options.supervisionCallsCacheMs !== undefined ? { callsCacheMs: options.supervisionCallsCacheMs } : {}),
    isSupervisor: identity => isSupervisor(identity, supervisorPolicy, isAdmin(identity, admin)),
    isAdmin: identity => isAdmin(identity, admin),
    authenticate: req => authenticate(req),
    resolve: identity => dir.forUser(identity.tenantId, identity.userId, identity.displayName),
    userIdForExtension: (tenantId, extension) => dir.userIdForExtension(tenantId, extension),
    log: app.log
  })

  // Whom the platform deleted or disabled is refused whatever their token says, an administrator too. Someone it
  // never spoke of is let in as before.
  const inactive = async ({ tenantId, userId }: Identity) => {
    const record = (await store.getOperatorState(tenantId, `${MEMBER}${userId}`)) as MemberRecord | undefined
    return !!record?.deleted || !!record?.disabled
  }
  const authenticate = async (request: FastifyRequest): Promise<Identity> => {
    const identity = await auth.authenticate(request)
    if (await inactive(identity)) throw Object.assign(new Error('The platform no longer has you as an active member of this organisation'), { statusCode: 403, code: 'MEMBER_INACTIVE' })
    return identity
  }

  const resolve = async (identity: Identity): Promise<User> => {
    await refreshIntegrations(identity.tenantId)
    return dir.forUser(identity.tenantId, identity.userId, identity.displayName)
  }

  app.register(
    async v1 => {
      // The app reads the code and the message of the 5xx the Gateway answers on purpose, which the library's handler
      // would drop: plain errors given a status. Those of Fastify and its plugins have a class of their own, and go on
      // to the library with every other error.
      v1.setErrorHandler((error: FastifyError, req, reply) => {
        const { statusCode, code, message } = error
        if (error.constructor !== Error || statusCode === undefined || statusCode < 500) return reply.send(error)
        reply.log.error({ req, err: error }, message)
        return reply.code(statusCode).send({ statusCode, ...(code ? { code } : {}), error: STATUS_CODES[statusCode], message })
      })
      const whoIs = async (req: FastifyRequest) => resolve(await authenticate(req))
      const who = async (req: FastifyRequest) => {
        const user = await whoIs(req)
        return { user, provider: await providerFor(user.tenantId) }
      }
      // 404 is final for whoever asks: not said while another Gateway stored the provider and this one has yet to
      // follow it.
      const providerFor = async (tenantId: string) => {
        if (!registry.serves(tenantId) && registry.canBuild(tenantId, await store.listProviders()))
          throw Object.assign(new Error('The phone of the organisation is starting, try again in a moment'), { statusCode: 503, code: 'PROVIDER_NOT_STARTED' })
        return registry.forTenant(tenantId)
      }
      // In a turn, before a change for `user`: the extension resolved with the request is still theirs. A
      // synchronisation that gave it to someone else in between ran its restore first: writing now would give the
      // new holder the old one's rules.
      const stillHolds = async (user: User) => {
        const now = await dir.forUser(user.tenantId, user.id)
        if (now.extension !== user.extension) throw Object.assign(new Error('The extension of this user changed, try again'), { statusCode: 409 })
      }

      // features tells the app what this platform offers, so it never has to probe an endpoint to find out.
      v1.get('/me', async req => {
        const identity = await authenticate(req)
        const [user, chosen] = await Promise.all([resolve(identity), options.languages?.of(identity.tenantId, identity.userId)])
        // Suspended, not deleted: the members of a deleted organisation are told of themselves. From the stored
        // record, written before any Gateway follows it: the one that answers may not have followed yet.
        const suspended = (await store.listProviders()).some(r => r.tenantId === user.tenantId && r.suspended) && !(await isDeleted(store, user.tenantId))
        return { ...user, ...chosen, ...(suspended ? { phone: 'suspended' as const } : {}), features: { admin: isAdmin(identity, admin), ...(options.supervision?.(user.tenantId) && isSupervisor(identity, supervisorPolicy, isAdmin(identity, admin)) ? { supervision: true } : {}), ...(options.contactSearch && identity.email ? { peopleSearch: true } : {}) } }
      })

      // POST, though it only reads: a number in the address would stay in the access logs.
      const peopleLookups = new RateLimiter(60, 60_000, Date.now, store, 'people-lookup')
      v1.post<{ Body: { number?: unknown } | null }>('/people/lookup', async req => {
        const { tenantId, userId } = await authenticate(req)
        const number = req.body?.number
        if (typeof number !== 'string' || number.length > 64) throw Object.assign(new Error('number: an extension or a phone number'), { statusCode: 400, code: 'PEOPLE_NUMBER' })
        if (!(await peopleLookups.allow(ownerKey(tenantId, userId)))) throw Object.assign(new Error('Too many numbers, slow down'), { statusCode: 429, code: 'PEOPLE_RATE' })
        const person = (await namesOf(tenantId, [number])).get(number)
        return person ? { person } : {}
      })

      v1.get('/me/endpoints', async req => (await whoIs(req), [BROWSER_ENDPOINT]))

      // POST, though it only reads: a name in the address would stay in the access logs.
      const peopleSearches = new RateLimiter(60, 60_000, Date.now, store, 'people-search')
      v1.post<{ Body: { q?: unknown } | null }>('/people/search', async (req, reply) => {
        const { tenantId, userId, email } = await authenticate(req)
        if (!options.contactSearch || !email) return reply.code(501).send({ statusCode: 501, error: 'Not Implemented', message: 'No search of contacts on this platform' })
        const q = typeof req.body?.q === 'string' ? req.body.q.trim() : ''
        if (q.length < 2 || q.length > 100) throw Object.assign(new Error('q: 2 to 100 characters'), { statusCode: 400, code: 'PEOPLE_QUERY' })
        if (!(await peopleSearches.allow(ownerKey(tenantId, userId)))) throw Object.assign(new Error('Too many searches, slow down'), { statusCode: 429, code: 'PEOPLE_RATE' })
        const orUnread = <T>(read: Promise<T>, what: string) =>
          read.catch((err: unknown) => {
            req.log.warn({ err }, `${what} not searched`)
            return undefined
          })
        const [contacts, members] = await Promise.all([
          orUnread(options.contactSearch(email, q), 'contacts'),
          orUnread(within(memberNames.byEmail(tenantId), Math.min(NAMES_MS, historyWriteMs), 'names'), 'members')
        ])
        const items = mergePeople(q, contacts, members)
        // Nobody found is only true when both were read.
        if (!items.length && !(contacts && members)) throw Object.assign(new Error('The search does not answer, try again later'), { statusCode: 503, code: 'PEOPLE_UNAVAILABLE' })
        return { items }
      })

      // Media plane: how a browser endpoint reaches the infrastructure. Control stays on the REST API.
      v1.get('/me/media-session', async req => {
        const { user, provider } = await who(req)
        if (!isMediaProvider(provider)) return { type: 'external' }
        return provider.getSession(user, BROWSER_ENDPOINT)
      })

      // What the SIP server says of the mailboxes, kept voicemailAccessCacheMs (not a round
      // trip at each reading of the capabilities). Not said (an error, a SIP server that could not be asked): no
      // capability, and asked again the next time. A SIP server that has no way to say sends calls to those it is given.
      const voicemailAccess = new Map<string, { at: number; on: boolean }>()
      const voicemailAccessMs = options.voicemailAccessCacheMs ?? 120_000
      const voicemailOn = async (tenantId: string, provider: TelephonyProvider) => {
        if (!provider.getVoicemailAccess) return true
        const kept = voicemailAccess.get(tenantId)
        if (kept && Date.now() - kept.at < voicemailAccessMs) return kept.on
        const said = await provider.getVoicemailAccess().catch((err: unknown) => {
          app.log.warn({ err, tenantId }, 'the SIP server did not say whether it sends calls to the mailboxes')
          return undefined
        })
        if (said === undefined) return false
        voicemailAccess.set(tenantId, { at: Date.now(), on: said })
        return said
      }
      // Click-to-call (ADR 0033): the SIP server cannot place a call itself; the voicemail and telephony server rings the
      // person's line (an extension with a line there), then calls the number at their name through the SIP server, on a
      // grant of the Gateway (their rights and caps apply). Undefined when that is not on for this person.
      // The lines ringing for a click-to-call now (tenant/extension): one at a time per line, whatever the tab or screen.
      // ponytail: per Gateway process; several Gateways would want it in PostgreSQL (a grant of that line not yet taken).
      const clickToCallRinging = new Set<string>()
      const clickToCallFor = async (user: User, provider: TelephonyProvider) => {
        const server = options.supervision?.(user.tenantId)
        if (!server?.clickToCall || !user.extension || !provider.listWazoLines || !provider.grantClickToCall) return undefined
        if (!(await provider.listWazoLines()).includes(user.extension)) return undefined
        return { server, extension: user.extension }
      }

      v1.get('/capabilities', async req => {
        const { user, provider } = await who(req)
        const own = await provider.getCapabilities()
        const clickToCall =
          !own.calling?.outbound &&
          !!(await clickToCallFor(user, provider).catch(err => {
            req.log.warn({ err }, 'click-to-call not available')
            return undefined
          }))
        const caps = clickToCall ? { ...own, calling: { ...own.calling, outbound: true }, clickToCall: true } : own
        const identity = await authenticate(req)
        const supervising = !!options.supervision?.(user.tenantId) && isSupervisor(identity, supervisorPolicy, isAdmin(identity, admin))
        const enabled = !!options.conference?.bridge(user.tenantId)
        // A mailbox (step 11a): with a voicemail server for the tenant, and a SIP server that sends calls to it.
        // Its shared variable says so when it can: a SIP server started without Wazo has none.
        const voicemail = !!voicemailOf(user.tenantId) && !!provider.setVoicemailBoxes && !!user.extension && (await voicemailOn(user.tenantId, provider))
        // The call flows (step 11c-2): where Wazo runs them for the tenant, and the SIP server sends calls there.
        const callFlows = !!voicemailOf(user.tenantId)?.flowsOn && !!provider.setCallFlowRoutes && (await voicemailOn(user.tenantId, provider))
        return { ...caps, conference: { dialIn: enabled, dialOut: enabled, ...(enabled && options.conference?.meet ? { visio: true } : {}) }, ...(voicemail ? { voicemail: true, ...(transcripts.transcribes ? { voicemailTranscription: true } : {}) } : {}), ...(supervising ? { supervision: true } : {}), ...(callFlows ? { callFlows: true } : {}) }
      })

      // What the others see, and what the person chose (`choice`: kept in the store, with its end and message).
      const presenceOf = async (user: User, provider: TelephonyProvider) => {
        const [presence, choice] = await Promise.all([provider.getPresence(user), store.getUserPresence(user.tenantId, user.id)])
        return { ...presence, ...(choice ? { choice: publicChoice(choice) } : {}) }
      }
      v1.get('/me/presence', async req => {
        const { user, provider } = await who(req)
        return presenceOf(user, provider)
      })

      // A status, with an end and a message for an absence or a "do not disturb" (`until`, `message`). The provider
      // applies it first (a "do not disturb" refuses or forwards calls while it lasts): stored only once it holds.
      v1.put('/me/presence', async req => {
        const { user, provider } = await who(req)
        const { status, until, message } = parsePresence(req.body)
        await inTurn(user.tenantId, async () => {
          await stillHolds(user)
          const since = new Date().toISOString()
          await provider.setPresence(user, { status, source: 'user', since, ...(until ? { until } : {}), ...(message ? { message } : {}) })
          if (status === 'available') await store.deleteUserPresence(user.tenantId, user.id)
          else await store.setUserPresence({ tenantId: user.tenantId, userId: user.id, status, since, ...(until ? { until } : {}), ...(message ? { message } : {}) })
        })
        // Said to the common settings when the deployment follows their "do not disturb": never waited for.
        void options.languages?.chosen(user.tenantId, user.id, status === 'dnd' ? (until ? { until } : {}) : undefined)
        // What the others see may differ (in a call, not registered): the provider's events say so.
        return presenceOf(user, provider)
      })

      // Notifications of calls while no window of the app is open (Web Push, ADR 0015): the key a browser subscribes
      // with, and its subscription, the person's own. Available when the Gateway has VAPID keys and the provider can
      // hold a call for someone without a window (capability `push`); a browser may always be forgotten.
      // Subscriptions given or removed per person: 20 a minute (the app gives one at each start, a click another).
      const pushChanges = options.pushSubscriptionLimiter ?? new RateLimiter(20, 60_000, Date.now, store, 'push-subscriptions')
      const pushState = async (user: User, provider: TelephonyProvider) => {
        const publicKey = push && user.extension && (await provider.getCapabilities()).push ? await push.publicKey() : null
        return publicKey ? { available: true, publicKey, subscriptions: (await store.listPushSubscriptions(user.tenantId, user.id)).length } : { available: false, subscriptions: 0 }
      }
      v1.get('/me/push-subscriptions', async req => {
        const { user, provider } = await who(req)
        return pushState(user, provider)
      })
      v1.post('/me/push-subscriptions', async (req, reply) => {
        const { user, provider } = await who(req)
        withExtension(user)
        if (!push || !(await pushState(user, provider)).available) throw Object.assign(new Error('Notifications are not available on this platform'), { statusCode: 501 })
        // The app gives it again at each start: cheap when known, bounded when someone loops on it.
        if (!(await pushChanges.allow(ownerKey(user.tenantId, user.id)))) return reply.code(429).send({ error: 'too many changes to notifications, slow down' })
        const sub = push.parseSubscription(req.body)
        await stillHolds(user)
        const saved = await push.subscribe(user.tenantId, user.id, sub)
        // Another tenant's browser stays theirs (knowing its address is no reason to take its calls).
        if (saved.outcome === 'refused') throw Object.assign(new Error('This browser subscription belongs to another organisation'), { statusCode: 409, code: 'PUSH_SUBSCRIPTION_TAKEN' })
        // Only this person's line of who can be woken, and that of whoever this browser was given by; written again
        // when the browser is known already (cheap: nothing changes when the line is right), so that a line lost
        // meanwhile (a database of the provider restored) comes back at the next start of the app. Taken from someone
        // the store cannot name (another request saved it at the same moment): the whole tenant.
        await inTurn(user.tenantId, async () => {
          if (saved.outcome === 'moved' && !saved.previousUserId) return wakeable(user.tenantId, provider)
          await wakeableOne(user.tenantId, provider, user.id)
          if (saved.previousUserId) await wakeableOne(user.tenantId, provider, saved.previousUserId)
        })
        return reply.code(201).send(await pushState(user, provider))
      })
      v1.delete('/me/push-subscriptions', async (req, reply) => {
        const { user, provider } = await who(req)
        if (!(await pushChanges.allow(ownerKey(user.tenantId, user.id)))) return reply.code(429).send({ error: 'too many changes to notifications, slow down' })
        const endpoint = (req.body as { endpoint?: unknown } | undefined)?.endpoint
        if (typeof endpoint !== 'string' || !endpoint || endpoint.length > 1024) throw bad('invalid endpoint')
        if (await store.deletePushSubscription(user.tenantId, user.id, endpoint)) await inTurn(user.tenantId, () => wakeableOne(user.tenantId, provider, user.id))
        return reply.code(204).send()
      })

      // Where the person's calls go instead of ringing them (capability `forwarding`). Replaced as a whole.
      const forwardingOf = (provider: TelephonyProvider) => {
        if (!provider.getForwarding || !provider.setForwarding) throw Object.assign(new Error('Forwarding is not available on this platform'), { statusCode: 501 })
        return { get: provider.getForwarding.bind(provider), set: provider.setForwarding.bind(provider) }
      }
      const withExtension = (user: User) => {
        if (!user.extension) throw Object.assign(new Error('No extension is assigned to this user'), { statusCode: 404 })
        return user
      }
      // Where the person's emergency calls leave from (step 6c, ADR 0024): the site they are in, if the platform has trunks.
      v1.get('/me/emergency-site', async req => {
        const { user, provider } = await who(req)
        if (!(await provider.getCapabilities()).trunks) return { enabled: false }
        // The site of a trunk left out is not on the SIP server: the call presents another number.
        const found = (await store.listSites(user.tenantId)).find(x => x.members.includes(user.id) && !trunksRefused.get(user.tenantId)?.has(x.trunkId))
        // Only what OpenSIPS will apply: it joins the people of a site to their accounts by the holder of the account, which an
        // account written before the holder existed has not until its holder opens a session. Not known: the store's word.
        const site = found && user.extension && provider.holdsAccount && !(await provider.holdsAccount(user.extension, user.id).catch(() => true)) ? undefined : found
        return { enabled: true, ...(site ? { site: { name: site.name, address: site.address, number: site.number } } : {}) }
      })
      v1.get('/me/forwarding', async req => {
        const { user, provider } = await who(req)
        return forwardingOf(provider).get(withExtension(user))
      })
      v1.put('/me/forwarding', async req => {
        const { user, provider } = await who(req)
        const forwarding = forwardingOf(provider)
        const rules = await parseForwarding(req.body, withExtension(user), async target => !!(await store.getMappingByExtension(user.tenantId, target)))
        await inTurn(user.tenantId, async () => {
          await stillHolds(user)
          await forwarding.set(user, rules)
        })
        return forwarding.get(user)
      })

      // The presence of everyone in the caller's tenant, by extension, as the provider's events built it. Only when
      // the provider tells presences as they change (`realtime`): otherwise a client shows none, rather than
      // everyone offline.
      v1.get('/presence', async req => {
        const { user, provider } = await who(req)
        const realtime = (await provider.getCapabilities()).presence.realtime
        return {
          realtime,
          items: realtime ? [...presencesOf(user.tenantId).entries()].map(([extension, { userId, presence }]) => ({ extension, userId, presence })) : []
        }
      })

      v1.post<{ Body: { target: string } }>('/calls', async (req, reply) => {
        const { user, provider } = await who(req)
        if (!(await provider.getCapabilities()).calling?.outbound) {
          const clickToCall = await clickToCallFor(user, provider).catch(err => {
            req.log.warn({ err }, 'click-to-call not available')
            throw Object.assign(new Error('The telephony server cannot be reached'), { statusCode: 503, code: 'CLICK_TO_CALL_UNREACHABLE' })
          })
          if (clickToCall) {
            // The number as the app dials it: an extension, or E.164. The SIP server applies the person's rights and caps
            // when their phone calls it, as for any call of theirs.
            const target = typeof req.body?.target === 'string' ? req.body.target : ''
            if (!/^\+?[0-9]{2,20}$/.test(target)) throw Object.assign(new Error('target must be an extension or a phone number (digits, + first)'), { statusCode: 400 })
            // The SIP server lets this call through at the person's name on this grant only (ADR 0033). The answer waits for
            // the line to answer (30 s at most): unanswered or offline, the grant is withdrawn and the person told.
            const line = `${user.tenantId}/${clickToCall.extension}`
            if (clickToCallRinging.has(line)) throw Object.assign(new Error('Your phone is already ringing for a call'), { statusCode: 409, code: 'CLICK_TO_CALL_RINGING' })
            clickToCallRinging.add(line)
            let grant: Awaited<ReturnType<NonNullable<TelephonyProvider['grantClickToCall']>>> | undefined
            try {
              grant = await provider.grantClickToCall!(clickToCall.extension, target)
              await clickToCall.server.clickToCall!({ extension: clickToCall.extension }, target, grant.token)
            } catch (err) {
              const code = (err as { code?: string }).code
              const status = (err as { statusCode?: number }).statusCode
              req.log.warn({ err }, 'click-to-call not placed')
              // No word in time: the phone may have answered, its call may still need the grant (it expires on its own).
              if (code === 'timeout') throw Object.assign(new Error('The telephony server did not say in time whether your phone answered'), { statusCode: 504, code: 'CLICK_TO_CALL_TIMEOUT' })
              await grant?.revoke().catch((e: unknown) => req.log.warn({ err: e }, 'the grant of a click-to-call not withdrawn'))
              if (status === 400 || status === 501) throw err
              throw code === 'refused'
                ? Object.assign(new Error('Your phone did not answer, or the telephony server refused to call it'), { statusCode: 409, code: 'CLICK_TO_CALL_NO_ANSWER' })
                : Object.assign(new Error('The telephony server cannot be reached'), { statusCode: 503, code: 'CLICK_TO_CALL_UNREACHABLE' })
            } finally {
              clickToCallRinging.delete(line)
            }
            // Not a call of this Gateway (it has no channel of it): its id names nothing to act on, the phone has the call.
            return reply.code(202).send({ id: `click-to-call-${randomBytes(8).toString('hex')}`, direction: 'outbound', state: 'new', remoteNumber: target, startedAt: new Date().toISOString() })
          }
        }
        // TODO: E.164 validation, dialing policies, audit log.
        const call = await provider
          .originate({ user, target: req.body.target, idempotencyKey: req.headers['idempotency-key'] as string | undefined })
          .catch((err: unknown) => {
            // A refusal of the request (4xx) is the caller's mistake, not the provider's.
            if (!((err as { statusCode?: number }).statusCode! < 500)) metrics?.providerError()
            throw err
          })
        const owners = callOwners.get(call.id) ?? new Set<string>()
        owners.add(ownerKey(user.tenantId, user.id))
        callOwners.set(call.id, owners)
        return reply.code(201).send(call)
      })

      // History of the caller only: tenant and user come from the authenticated identity, never from the request.
      v1.get<{ Querystring: Record<string, string | undefined> }>('/calls/history', async req => {
        const user = await whoIs(req)
        const page = await store.listHistory(user.tenantId, user.id, parseHistoryQuery(req.query))
        // A short number only the operator knows is not one of our extensions.
        const nameable = (e: HistoryEntry) => !e.operatorOnly || e164Of(e.remoteNumber).startsWith('+')
        const names = await namesOf(user.tenantId, page.items.filter(nameable).map(e => e.remoteNumber))
        return { items: page.items.map(e => publicEntry(e, nameable(e) ? names.get(e.remoteNumber) : undefined)), ...(page.next ? { next: page.next } : {}) }
      })

      const administrator = async (req: FastifyRequest) => {
        const identity = await authenticate(req)
        if (!isAdmin(identity, admin)) throw Object.assign(new Error('Administrators only'), { statusCode: 403 })
        return resolve(identity)
      }
      // The trunks and direct numbers of an organisation: also its own owner and administrators, and the platform's
      // service for the organisation it names. Neither is an administrator anywhere else (calls listened to, recordings).
      const trunkAdministrator = async (req: FastifyRequest): Promise<{ tenantId: string }> => {
        const organization = platformOrganization(req, admin)
        if (organization) {
          await refreshIntegrations(organization)
          return { tenantId: organization }
        }
        const identity = await authenticate(req)
        if (!isTrunkAdmin(identity, admin)) throw Object.assign(new Error('Administrators only'), { statusCode: 403 })
        return resolve(identity)
      }

      // Simultaneous ring groups (capability `groups`): administrators only, one change at a time per tenant (with
      // the presences and forwards: the same provider database). A group number is never an extension: the check
      // and the write take the same turns as the member events (which refuse to give a group's number away
      // either), so neither can slip between the other's check and write.
      const groupsOf = (provider: TelephonyProvider) => {
        if (!provider.listGroups || !provider.setGroup || !provider.deleteGroup) throw Object.assign(new Error('Call groups are not available on this platform'), { statusCode: 501 })
        return { list: provider.listGroups.bind(provider), set: provider.setGroup.bind(provider), remove: provider.deleteGroup.bind(provider) }
      }
      const isExtensionOf = (tenantId: string) => async (extension: string) => !!(await store.getMappingByExtension(tenantId, extension))
      v1.get('/admin/groups', async req => {
        const user = await administrator(req)
        const groups = await groupsOf(await providerFor(user.tenantId)).list()
        // Members nobody holds right now: they stay in the group (a position), with no window to ring.
        const held = new Set((await store.listMappings(user.tenantId)).map(m => m.extension))
        return { items: groups.map(g => ({ ...g, vacant: g.members.filter(m => !held.has(m)) })) }
      })
      v1.post<{ Body: { number?: unknown } | undefined }>('/admin/groups', async (req, reply) => {
        const user = await administrator(req)
        const groups = groupsOf(await providerFor(user.tenantId))
        const number = typeof req.body?.number === 'string' ? req.body.number.trim() : ''
        if (options.conference?.accessNumber && number === options.conference.accessNumber)
          throw refused('GROUP_NUMBER_RESERVED', `${number} is the access number of the meeting rooms`)
        const group = await inTurn(user.tenantId, async () => {
          const g = await parseGroup(number, req.body, isExtensionOf(user.tenantId))
          if ((await store.listCallFlows(user.tenantId)).some(f => f.number === number)) throw Object.assign(new Error('this number is taken'), { statusCode: 409, code: 'GROUP_NUMBER_TAKEN' })
          await groups.set(g, 'create')
          return g
        })
        return reply.code(201).send(group)
      })
      v1.put<{ Params: { number: string } }>('/admin/groups/:number', async req => {
        const user = await administrator(req)
        const groups = groupsOf(await providerFor(user.tenantId))
        return inTurn(user.tenantId, async () => {
          const current = (await groups.list()).find(g => g.number === req.params.number)
          if (!current) throw Object.assign(new Error('No such group'), { statusCode: 404 })
          const group = await parseGroup(req.params.number, req.body, isExtensionOf(user.tenantId), current.members)
          await groups.set(group, 'replace')
          return group
        })
      })
      v1.delete<{ Params: { number: string } }>('/admin/groups/:number', async (req, reply) => {
        const user = await administrator(req)
        const groups = groupsOf(await providerFor(user.tenantId))
        if (!(await inTurn(user.tenantId, () => groups.remove(req.params.number)))) throw Object.assign(new Error('No such group'), { statusCode: 404 })
        return reply.code(204).send()
      })

      // Sequential groups, queues and voice menus (capability `callFlows`, step 11c-2, ADR 0028): administrators only, one
      // change at a time per tenant. Kept in the store; the Gateway that writes the mailboxes has Wazo run them and tells
      // OpenSIPS (a round of the synchronisation, started by the mark VOICEMAIL_CHANGED), which is why each is listed with
      // whether it runs yet (`ready`). A flow's number is never an extension, a ring group's nor the access number of the
      // meeting rooms; a menu leads to an extension, a sequential group or a queue, which stays while a menu does.
      const flowsOn = (tenantId: string, provider: TelephonyProvider) => {
        const vm = voicemailOf(tenantId)
        if (!vm?.flowsOn || !vm.syncFlows || !provider.setCallFlowRoutes) throw Object.assign(new Error('Call flows are not available on this platform'), { statusCode: 501 })
      }
      const flowChanged = async (tenantId: string, provider: TelephonyProvider) => {
        await store.putOperatorState(tenantId, VOICEMAIL_CHANGED, { at: new Date().toISOString(), flows: true })
        void syncVoicemail(tenantId, provider)
      }
      const flowChecks = async (tenantId: string, provider: TelephonyProvider, records: Awaited<ReturnType<typeof store.listCallFlows>>) => ({
        isExtension: isExtensionOf(tenantId),
        taken: async (number: string) => (options.conference?.accessNumber ? number === options.conference.accessNumber : false) || !!(await provider.listGroups?.())?.some(g => g.number === number),
        flows: new Map(records.map(f => [f.number, f]))
      })
      v1.get('/admin/flows', async req => {
        const user = await administrator(req)
        const provider = await providerFor(user.tenantId)
        flowsOn(user.tenantId, provider)
        const held = new Set((await store.listMappings(user.tenantId)).map(m => m.extension))
        const running = await provider.listCallFlowRoutes?.().then(
          routes => new Set(routes.map(r => r.number)),
          () => undefined
        )
        return { items: (await store.listCallFlows(user.tenantId)).map(f => publicFlow(f, held, running)) }
      })
      v1.post<{ Body: { number?: unknown } | undefined }>('/admin/flows', async (req, reply) => {
        const user = await administrator(req)
        const provider = await providerFor(user.tenantId)
        flowsOn(user.tenantId, provider)
        const number = typeof req.body?.number === 'string' ? req.body.number.trim() : ''
        const flow = await inTurn(user.tenantId, async () => {
          const records = await store.listCallFlows(user.tenantId)
          const f = await parseCallFlow(user.tenantId, number, req.body, await flowChecks(user.tenantId, provider, records), 'create')
          await store.upsertCallFlow(f)
          return f
        })
        await flowChanged(user.tenantId, provider)
        return reply.code(201).send(publicFlow(flow, new Set((await store.listMappings(user.tenantId)).map(m => m.extension)), undefined))
      })
      v1.put<{ Params: { number: string } }>('/admin/flows/:number', async req => {
        const user = await administrator(req)
        const provider = await providerFor(user.tenantId)
        flowsOn(user.tenantId, provider)
        const flow = await inTurn(user.tenantId, async () => {
          const records = await store.listCallFlows(user.tenantId)
          const current = records.find(f => f.number === req.params.number)
          if (!current) throw Object.assign(new Error('No such flow'), { statusCode: 404 })
          const f = await parseCallFlow(user.tenantId, req.params.number, req.body, await flowChecks(user.tenantId, provider, records), 'replace', current.members, Object.values(current.choices))
          const leading = f.kind === 'menu' ? menusLeadingTo(records, f.number) : []
          if (leading.length) throw Object.assign(new Error(`the menu ${leading[0]} leads to it: a menu cannot lead to a menu`), { statusCode: 409, code: 'FLOW_IN_USE' })
          await store.upsertCallFlow(f)
          return f
        })
        await flowChanged(user.tenantId, provider)
        return publicFlow(flow, new Set((await store.listMappings(user.tenantId)).map(m => m.extension)), undefined)
      })
      v1.delete<{ Params: { number: string } }>('/admin/flows/:number', async (req, reply) => {
        const user = await administrator(req)
        const provider = await providerFor(user.tenantId)
        flowsOn(user.tenantId, provider)
        await inTurn(user.tenantId, async () => {
          const records = await store.listCallFlows(user.tenantId)
          const leading = menusLeadingTo(records, req.params.number)
          if (leading.length) throw Object.assign(new Error(`the menu ${leading[0]} leads to it: change or remove the menu first`), { statusCode: 409, code: 'FLOW_IN_USE' })
          if (!(await store.deleteCallFlow(user.tenantId, req.params.number))) throw Object.assign(new Error('No such flow'), { statusCode: 404 })
        })
        await flowChanged(user.tenantId, provider)
        return reply.code(204).send()
      })

      // Trunks to an operator and their direct numbers (capability `trunks`, ADR 0016): administrators only, one change
      // at a time per tenant. The provider is handed the whole new set first (it checks it, writes what its SIP server
      // reads and has it reload), then the store keeps it. When either fails, the provider is handed the set it had
      // before (what it may have written in part goes), and the request fails: the store and the SIP server never
      // part. A password is never shown again. An organisation without a provider yet has them in the store only: they
      // are handed to its provider when it starts (restoreTrunks).
      const providerOf = (tenantId: string) => (registry.serves(tenantId) ? registry.forTenant(tenantId) : undefined)
      const trunksOf = (tenantId: string): NonNullable<TelephonyProvider['setTrunks']> => {
        const provider = providerOf(tenantId)
        if (!provider) return async () => {}
        if (!provider.setTrunks) throw Object.assign(new Error('Trunks are not available on this platform'), { statusCode: 501 })
        return provider.setTrunks.bind(provider)
      }
      const notFound = (what: string) => Object.assign(new Error(`No such ${what}`), { statusCode: 404 })
      const writeLimits = options.trunkWriteLimits ?? { trunks: 20, dids: 60 }
      const trunkWrites = new RateLimiter(writeLimits.trunks, 60_000, Date.now, store, 'trunk-writes')
      const didWrites = new RateLimiter(writeLimits.dids, 60_000, Date.now, store, 'did-writes')
      // What a deleted organisation keeps is read, never changed: its numbers and its lines are another's to have.
      const notDeleted = async <T extends { tenantId: string }>(user: T, what: string): Promise<T> => {
        if (await isDeleted(store, user.tenantId)) throw Object.assign(new Error(`The organisation was deleted: its ${what} cannot be changed`), { statusCode: 409, code: 'ORGANISATION_DELETED' })
        return user
      }
      const trunkWriter = async (req: FastifyRequest, writes: RateLimiter) => {
        const user = await notDeleted(await trunkAdministrator(req), 'trunks and direct numbers')
        if (!(await writes.allow(user.tenantId))) throw Object.assign(new Error('Too many changes to the trunks or direct numbers: wait a minute'), { statusCode: 429, code: 'TRUNK_RATE' })
        return user
      }
      // `sites`: the sites after the change (those the store keeps now when not given); a trunk removed takes its sites.
      const changeTrunks = async (tenantId: string, apply: ReturnType<typeof trunksOf>, trunks: TrunkRecord[], dids: DidRange[], keep: () => Promise<unknown>, sites?: EmergencySite[]) => {
        if (options.confirmNumbers)
          await within(confirmNumbersInUse(), historyWriteMs, 'numbers in use').catch((err: unknown) => {
            app.log.error({ err, tenantId }, 'change of the trunks refused: the numbers in use could not be confirmed')
            throw Object.assign(new Error('The numbers in use are not confirmed yet: nothing was changed, try again in a moment'), { statusCode: 503, code: 'NUMBERS_NOT_READY' })
          })
        const before = await trunksFor(tenantId)
        const after = providerTrunks(trunks, options.secretsKey)
        // A trunk refused as it is kept stays left out while another one changes; the one this change is about never is.
        const refusedBefore = trunksRefused.get(tenantId)
        const same = (id: string) => JSON.stringify(after.find(t => t.id === id)) === JSON.stringify(before.trunks.find(t => t.id === id))
        const undo = (err: unknown) =>
          handTrunks(tenantId, apply, before, id => !!refusedBefore?.has(id)).then(
            () => {
              throw err
            },
            (undoErr: unknown) => {
              app.log.error({ err: undoErr, tenantId }, 'trunks: the previous set could not be handed back to the provider')
              throw err
            }
          )
        const kept = (sites ?? before.sites).filter(x => trunks.some(t => t.id === x.trunkId))
        // The number of a site stays one of its trunk (step 6c): a change that would leave one the operator would refuse
        // (the default number changed, a range of direct numbers removed or shortened) is refused until the site says another.
        const stale = kept.find(x => {
          const t = trunks.find(r => r.id === x.trunkId)!
          return x.number !== t.config.defaultNumber && !inDids(dids.filter(d => d.trunkId === x.trunkId), x.number)
        })
        if (stale) throw Object.assign(new Error(`The site ${stale.id} presents ${stale.number} for its emergency calls: it is a number of the trunk ${stale.trunkId}, so change the number of the site first`), { statusCode: 409, code: 'SITE_NUMBER_IN_USE' })
        const work = await sortWorkNumbers(store, tenantId, { trunks, dids })
        await handTrunks(tenantId, apply, { trunks: after, dids, ...work, sites: kept }, id => !!refusedBefore?.has(id) && same(id)).catch(undo)
        await keep().catch(undo)
        await forgetUndeclaredNumbers(tenantId)
      }
      // A number rings an extension someone holds, or a ring group of the tenant: nothing else; so does a fallback. A
      // direct number may also aim at the access number of Meet's rooms (step 8), never a fallback.
      const checkTarget = async (tenantId: string, provider: TelephonyProvider | undefined, field: string, target: string | undefined, code: string) => {
        if (!target || (await store.getMappingByExtension(tenantId, target))) return
        if (code === 'DID_TARGET' && options.conference?.accessNumber && target === options.conference.accessNumber && options.conference.bridge(tenantId)) return
        if (provider?.listGroups && (await provider.listGroups()).some(g => g.number === target)) return
        throw Object.assign(new Error(`${field}: ${target} is no extension nor ring group of this platform`), { statusCode: 400, code })
      }
      v1.get('/admin/trunks', async req => {
        const user = await trunkAdministrator(req)
        // Alone on its line, here and below: it refuses at once an organisation whose provider takes no trunks.
        trunksOf(user.tenantId)
        return { items: (await store.listTrunks(user.tenantId)).map(publicTrunk) }
      })
      // How each trunk is doing now (step 7): its registration and servers, as the SIP server says. `available`: false
      // when the provider cannot say (no control channel) or did not answer (logged): the screen says it does not know.
      // `active`: true once the provider has the trunks; false before: they are saved, and carry no call yet.
      // `refused`: those it was handed without, and why, for an administrator to correct them. `heldDids`: the direct
      // numbers the platform has not confirmed, each range kept back whole. Those of a freed trunk come back with it.
      const HELD = {
        TRUNK_FREED: 'The organisation was deleted since this trunk was saved: save it again',
        NUMBERS_REFUSED: 'The platform refused the number this trunk presents',
        NUMBERS_WAITING: 'The platform has not confirmed the number this trunk presents yet'
      }
      const heldNumbers = async (tenantId: string) => {
        const trunks = await store.listTrunks(tenantId)
        const freed = new Set(trunks.filter(t => t.config.freed).map(t => t.id))
        const decisions = options.confirmNumbers ? await store.listNumberDecisions(tenantId) : undefined
        const held = (id: string, trunkId: string, range: NumberBlock): HeldDid[] => {
          if (freed.has(trunkId)) return [{ id, code: 'TRUNK_FREED' }]
          const state = decisions ? statusOf(tenantId, range, decisions).state : 'confirmed'
          return state === 'confirmed' ? [] : [{ id, code: state === 'refused' ? 'NUMBERS_REFUSED' : 'NUMBERS_WAITING' }]
        }
        return {
          trunks: trunks.flatMap(t => held(t.id, t.id, { first: t.config.defaultNumber, last: t.config.defaultNumber })),
          dids: (await store.listDids(tenantId)).flatMap(d => held(d.id, d.trunkId, d))
        }
      }
      v1.get('/admin/trunks/status', async req => {
        const user = await trunkAdministrator(req)
        trunksOf(user.tenantId)
        const provider = providerOf(user.tenantId)
        if (!provider || !trunksHanded.has(user.tenantId)) return { available: false, active: false, items: [] }
        const status = provider.getTrunkStatus ? await trunkStatusOf(user.tenantId, provider) : { available: false, items: [] }
        const held = await heldNumbers(user.tenantId)
        const refused = [...(trunksRefused.get(user.tenantId)?.values() ?? []), ...held.trunks.map(({ id, code }) => ({ id, code, message: HELD[code] }))]
        return { active: true, ...status, ...(refused.length ? { refused } : {}), ...(held.dids.length ? { heldDids: held.dids } : {}) }
      })
      v1.put<{ Params: { id: string } }>('/admin/trunks/:id', async (req, reply) => {
        const user = await trunkWriter(req, trunkWrites)
        trunksOf(user.tenantId)
        const id = req.params.id
        if (!TRUNK_ID.test(id)) throw Object.assign(new Error('id: lower case letters, digits and dashes, 32 at most'), { statusCode: 400, code: 'TRUNK_INVALID' })
        // Before the turn: a slow DNS would hold the organisation's other changes, or outlast the turn.
        if (options.trunkAddresses) {
          const current = (await store.listTrunks(user.tenantId)).find(t => t.id === id)
          const { config } = parseTrunk(req.body, current)
          await options.trunkAddresses(config)
          // Handed over again whatever becomes of this change.
          if (trunkAddressWatch?.accept(user.tenantId, { id, ...config })) restoreTrunksSoon(user.tenantId)
        }
        const { record, created, before } = await inTurn(user.tenantId, async () => {
          const records = await store.listTrunks(user.tenantId)
          const current = records.find(t => t.id === id)
          if (current && req.headers['if-none-match'] === '*') throw Object.assign(new Error(`Trunk ${id} exists already`), { statusCode: 412, code: 'TRUNK_EXISTS' })
          if (!current && records.length >= MAX_TRUNKS) throw Object.assign(new Error(`At most ${MAX_TRUNKS} trunks`), { statusCode: 409, code: 'TRUNK_LIMIT' })
          const parsed = parseTrunk(req.body, current)
          // The default trunk stays so unless another one is made the default: a change that does not say `default`
          // keeps the mark; `default: false` on the default trunk is refused, it would hand the number of everyone
          // without a direct number (and their emergency calls) to another trunk without a word.
          const given = (req.body as Record<string, unknown>).default
          if (given === undefined && current?.config.default) parsed.config = { ...parsed.config, default: true }
          if (given === false && current && defaultTrunk(records)?.id === id)
            throw Object.assign(new Error('This is the default trunk: make another one the default instead'), { statusCode: 409, code: 'TRUNK_DEFAULT' })
          const dids = (await store.listDids(user.tenantId)).map(publicDid)
          await checkTarget(user.tenantId, providerOf(user.tenantId), 'fallbackTarget', parsed.config.fallbackTarget, 'FALLBACK_TARGET')
          // Its fallback at the operator (step 10b): only with an operator, and never one of the organisation's own
          // direct numbers (the operator would forward a call to the number that could not be reached).
          const atOperator = parsed.config.operator?.fallback
          if (atOperator && !operatorSync?.serves(user.tenantId))
            throw Object.assign(new Error('operator.fallback: no operator is configured for this organisation: its fallback cannot be set there'), { statusCode: 409, code: 'OPERATOR_NONE' })
          if (atOperator?.number && inDids(dids, atOperator.number))
            throw Object.assign(new Error(`operator.fallback.number: ${atOperator.number} is one of the direct numbers of this platform`), { statusCode: 409, code: 'OPERATOR_FALLBACK_LOOP' })
          // Nor a line of a trunk at the operator, nor the number a trunk presents (review 10b, n°26): the same loop.
          const others = records.filter(t => t.id !== id)
          const sharing = sharesNumbers(parsed.config.numbers ?? [], others)
          if (sharing) throw Object.assign(new Error(`numbers: trunk ${sharing.id} has some of these numbers already`), { statusCode: 409, code: 'NUMBERS_OVERLAP' })
          const own = [...others, { config: parsed.config }].flatMap(t => [...(t.config.operator?.lines ?? []).map(e164Of), ...(t.config.defaultNumber ? [e164Of(t.config.defaultNumber)] : [])])
          if (atOperator?.number && own.includes(e164Of(atOperator.number)))
            throw Object.assign(new Error(`operator.fallback.number: ${atOperator.number} is a line or the number of a trunk of this platform`), { statusCode: 409, code: 'OPERATOR_FALLBACK_LOOP' })
          // Nor the work number of a member. One kept already stays: a member given it later never stops the trunk from being saved.
          if (atOperator?.number && atOperator.number !== current?.config.operator?.fallback?.number) {
            const { operator: _operator, ...config } = parsed.config
            const work = await readWorkNumbers(store, user.tenantId, { trunks: [...others, { tenantId: user.tenantId, id, config }], dids })
            if (work.some(w => w.number === atOperator.number))
              throw Object.assign(new Error(`operator.fallback.number: ${atOperator.number} is the work number of a member`), { statusCode: 409, code: 'OPERATOR_FALLBACK_LOOP' })
          }
          // The other way round (second review 10b, n°7): its lines and its number are never the fallback another trunk keeps.
          const mine = [...(parsed.config.operator?.lines ?? []).map(e164Of), ...(parsed.config.defaultNumber ? [e164Of(parsed.config.defaultNumber)] : [])]
          const looping = others.find(t => t.config.operator?.fallback?.number && mine.includes(e164Of(t.config.operator.fallback.number)))
          if (looping)
            throw Object.assign(new Error(`${looping.config.operator!.fallback!.number} is the fallback trunk ${looping.id} keeps at the operator: it cannot be a line or the number of a trunk`), {
              statusCode: 409,
              code: 'OPERATOR_FALLBACK_LOOP'
            })
          // One fallback a line (review 10b, n°5): another trunk that keeps another one on a line of this one is refused.
          const shared = atOperator && others.find(t => t.config.operator?.fallback && askKey(t.config.operator.fallback) !== askKey(atOperator) && t.config.operator.lines.some(l => parsed.config.operator!.lines.includes(l)))
          if (shared)
            throw Object.assign(new Error(`operator.lines: trunk ${shared.id} keeps another fallback on ${shared.config.operator!.lines.filter(l => parsed.config.operator!.lines.includes(l)).join(', ')}: one fallback a line`), { statusCode: 409, code: 'OPERATOR_LINE_SHARED' })
          const record = trunkRecord(user.tenantId, id, parsed, current, options.secretsKey)
          // One default trunk: the one marked now, the others no longer.
          const unmark = (t: TrunkRecord): TrunkRecord => {
            const { default: _was, ...config } = t.config
            return { ...t, config }
          }
          const unmarked = record.config.default ? records.filter(t => t.id !== id && t.config.default).map(unmark) : []
          const updated = (t: TrunkRecord) => (t.id === id ? record : (unmarked.find(u => u.id === t.id) ?? t))
          const next = current ? records.map(updated) : [...records.map(updated), record]
          // The marks moved together, or not at all.
          await changeTrunks(user.tenantId, trunksOf(user.tenantId), next, dids, async () => {
            // Read just before writing: a trunk saved after the deletion would keep its numbers from the others again.
            await notDeleted(user, 'trunks')
            await store.upsertTrunks([...unmarked, record])
          })
          return { record, created: !current, before: current }
        })
        // The state read before the change is no longer theirs: the screen reads it again at once.
        trunkStatus.delete(user.tenantId)
        // Its lines at the operator (step 10b), read, and its fallback set there, now: the screen says how it went
        // (GET /admin/operator). A failure leaves the trunk saved; the next round tries again. The lines it no longer
        // names lose the fallback it kept there (second review 10b, n°8), as owed until done (n°1).
        // What is owed still of those (third review 10b, n°11): 202 with it, as the deletions say it.
        const dropped = before?.config.operator?.fallback ? before.config.operator.lines.filter(l => !record.config.operator?.lines.includes(l)) : []
        const pending =
          operatorSync && (record.config.operator || before?.config.operator)
            ? await within(operatorSync.applyTrunk(user.tenantId, id, dropped, !!before?.config.freed), OPERATOR_APPLY_MS, 'operator').catch(async (err: unknown) => {
                req.log.warn({ err }, 'operator: the trunk not handed to the operator')
                return (await operatorSync.removals(user.tenantId)).filter(r => dropped.includes(r.line))
              })
            : []
        if (pending.length) return reply.code(202).send({ ...publicTrunk(record), pending })
        return reply.code(created ? 201 : 200).send(publicTrunk(record))
      })
      /** Removes the forwards of the lines of a trunk at the operator, and says what is owed still (all of them, past OPERATOR_APPLY_MS). */
      const removing = async (tenantId: string, { id, config }: TrunkRecord, log: FastifyRequest['log']): Promise<OperatorRemoval[]> => {
        const lines = config.operator!.lines
        return within(operatorSync!.removeForwards(tenantId, lines, id, !!config.freed), OPERATOR_APPLY_MS, 'operator').catch(async (err: unknown) => {
          log.warn({ err }, 'operator: the forwards of the trunk not removed at the operator yet')
          return (await operatorSync!.removals(tenantId)).filter(r => lines.includes(r.line))
        })
      }
      v1.delete<{ Params: { id: string } }>('/admin/trunks/:id', async (req, reply) => {
        const user = await trunkWriter(req, trunkWrites)
        trunksOf(user.tenantId)
        const gone = await inTurn(user.tenantId, async () => {
          const records = await store.listTrunks(user.tenantId)
          const current = records.find(t => t.id === req.params.id)
          if (!current) throw notFound('trunk')
          // The default trunk gives its number to everyone without a direct number: never changed without a word.
          if (records.length > 1 && defaultTrunk(records)?.id === req.params.id)
            throw Object.assign(new Error('This is the default trunk: make another one the default first'), { statusCode: 409, code: 'TRUNK_DEFAULT' })
          // Its sites do not go with it in silence: their people would present a number declared elsewhere (step 6c).
          if ((await store.listSites(user.tenantId)).some(x => x.trunkId === req.params.id)) throw Object.assign(new Error(`The trunk ${req.params.id} carries sites: delete them, or move them to another trunk, first`), { statusCode: 409, code: 'TRUNK_HAS_SITES' })
          // Its direct numbers go with it.
          const dids = (await store.listDids(user.tenantId)).filter(d => d.trunkId !== req.params.id).map(publicDid)
          await changeTrunks(user.tenantId, trunksOf(user.tenantId), records.filter(t => t.id !== req.params.id), dids, () => store.deleteTrunk(user.tenantId, req.params.id))
          return current
        })
        trunkStatus.delete(user.tenantId)
        // The forwards it kept at the operator go with it (review 10b, n°13), where no other trunk keeps one: owed
        // until done, whatever became of it (second review n°1). Not done yet: 202, and what is owed.
        if (operatorSync && gone.config.operator) {
          const pending = gone.config.operator.fallback
            ? await removing(user.tenantId, gone, req.log)
            : await within(operatorSync.applyTrunk(user.tenantId, gone.id), OPERATOR_APPLY_MS, 'operator').then(
                () => [],
                (err: unknown) => (req.log.warn({ err }, 'operator: the lines of the trunk not read at the operator'), [])
              )
          if (pending.length) return reply.code(202).send({ pending })
        }
        return reply.code(204).send()
      })
      // The fallback a trunk keeps at the operator removed there, on an administrator's word (review 10b, n°13): the
      // trunk no longer asks one, and the forwards of its lines go (those no other trunk keeps one on), read back,
      // whether the trunk asked one still or not (second review n°8: one left there). 200 once the operator has it;
      // 202 with what is owed still, done at the next rounds (n°1).
      v1.delete<{ Params: { id: string } }>('/admin/trunks/:id/operator/fallback', async (req, reply) => {
        const user = await trunkWriter(req, trunkWrites)
        trunksOf(user.tenantId)
        if (!operatorSync?.serves(user.tenantId)) throw Object.assign(new Error('No operator is configured for this organisation'), { statusCode: 409, code: 'OPERATOR_NONE' })
        const record = await inTurn(user.tenantId, async () => {
          const records = await store.listTrunks(user.tenantId)
          const current = records.find(t => t.id === req.params.id)
          if (!current) throw notFound('trunk')
          if (!current.config.operator) throw Object.assign(new Error('This trunk has no line at the operator'), { statusCode: 409, code: 'OPERATOR_NO_LINES' })
          if (!current.config.operator.fallback) return current
          const { fallback: _gone, ...operator } = current.config.operator
          const record: TrunkRecord = { ...current, config: { ...current.config, operator } }
          const dids = (await store.listDids(user.tenantId)).map(publicDid)
          await changeTrunks(user.tenantId, trunksOf(user.tenantId), records.map(t => (t.id === record.id ? record : t)), dids, () => store.upsertTrunks([record]))
          return record
        })
        const pending = await removing(user.tenantId, record, req.log)
        return reply.code(pending.length ? 202 : 200).send({ trunk: publicTrunk(record), pending })
      })
      // The operator of the trunks (step 10b, ADR 0021), administrators only: whether there is one, each trunk's lines
      // there (their fallback as last read, whether it is as asked, when it was set or put back, how it failed), and
      // the records of calls of the last 7 days by what became of them (FR-D4: reconciled). `sync`: a round now (one
      // at a time, OPERATOR_SYNCS_PER_MINUTE a minute per tenant: each is requests to the operator).
      // The erasures of messages asked (DELETE /me/history with a voicemail server, POST /admin/voicemail/erase): a few
      // an hour, by person (by tenant for the administrators'), each one a round of the voicemail server for the
      // Gateway that writes the mailboxes. Counted by each Gateway, in its memory: 5 an hour of each.
      const erasures = options.erasureLimiter ?? new RateLimiter(5, 3_600_000, Date.now, store, 'erasures')
      const erasureRate = (reply: FastifyReply) => reply.code(429).send({ statusCode: 429, code: 'ERASURE_RATE', error: 'Too Many Requests', message: 'Erased a moment ago: wait before asking again' })
      const operatorRate = (reply: FastifyReply) => reply.code(429).send({ statusCode: 429, code: 'OPERATOR_RATE', error: 'Too Many Requests', message: 'The operator was read a moment ago: wait a minute' })
      // The operator and the voicemail server of the organisation (ADR 0036), set by its administrators: the keys are kept
      // encrypted with SECRETS_KEY (501 without), never given back. 204 on removal, 404 when there was none.
      // The voicemail server is an address the Gateway calls: on a platform shared by organisations, the platform's
      // service sets it for the organisation it names, and the administrators read it.
      for (const [kind, path, seal] of [['operator', '/admin/operator/config', sealOperator], ['voicemail', '/admin/voicemail/config', sealVoicemail]] as const) {
        const platformSets = kind === 'voicemail' && !!options.sharedPlatform
        const reader = async (req: FastifyRequest) => (platformSets ? platformOrganization(req, admin) : undefined) ?? (await administrator(req)).tenantId
        const writer = async (req: FastifyRequest) => {
          if (!platformSets) return (await notDeleted(await administrator(req), 'settings')).tenantId
          const organization = platformOrganization(req, admin)
          if (!organization) throw Object.assign(new Error('The voicemail server is set by the platform'), { statusCode: 403, code: 'PLATFORM_SETTING' })
          return organization
        }
        v1.get(path, async req => publicIntegration(await store.getTenantIntegration(await reader(req), kind)))
        v1.put(path, async req => {
          const tenantId = await writer(req)
          if (!options.secretsKey) throw Object.assign(new Error('SECRETS_KEY is not set: the keys cannot be kept encrypted'), { statusCode: 501 })
          const row = seal(tenantId, req.body, options.secretsKey)
          if (typeof row === 'string') throw Object.assign(new Error(row), { statusCode: 400 })
          await store.upsertTenantIntegration(row)
          await refreshIntegrations(tenantId)
          return publicIntegration(row)
        })
        v1.delete(path, async (req, reply) => {
          const tenantId = await writer(req)
          if (!(await store.deleteTenantIntegration(tenantId, kind))) throw notFound(`${kind} configuration`)
          await refreshIntegrations(tenantId)
          return reply.code(204).send()
        })
      }
      v1.get('/admin/operator', async req => {
        const user = await administrator(req)
        const status = operatorSync?.serves(user.tenantId) ? await operatorSync.status(user.tenantId) : undefined
        return status ? { configured: true, ...status } : { configured: false }
      })
      v1.post('/admin/operator/sync', async (req, reply) => {
        const user = await administrator(req)
        if (!operatorSync?.serves(user.tenantId)) throw Object.assign(new Error('No operator is configured for this organisation'), { statusCode: 409, code: 'OPERATOR_NONE' })
        // Counted in the store (every Gateway), and run by the Gateway that leads (review 10b, n°8).
        if (!(await store.takeOperatorQuota(user.tenantId, 'sync', 60_000, OPERATOR_SYNCS_PER_MINUTE))) return operatorRate(reply)
        // A round that failed, or did not end in time, is said (second review 10b, n°6): 502 or 504 OPERATOR_ROUND.
        const failed = await operatorSync.roundNow(user.tenantId, OPERATOR_ROUND_MS).then(
          () => undefined,
          (err: unknown) => {
            req.log.warn({ err }, 'operator: round not done')
            return err
          }
        )
        if (failed)
          return reply.code(failed instanceof OperatorRoundError && failed.timeout ? 504 : 502).send({
            statusCode: failed instanceof OperatorRoundError && failed.timeout ? 504 : 502,
            code: 'OPERATOR_ROUND',
            error: failed instanceof OperatorRoundError && failed.timeout ? 'Gateway Timeout' : 'Bad Gateway',
            message: failed instanceof OperatorRoundError && failed.timeout ? 'The operator was not read in time' : 'The operator could not be read'
          })
        return { configured: true, ...(await operatorSync.status(user.tenantId)) }
      })
      // A removal at the operator let go (third review 10b, n°4: a line the operator no longer has, keys without the
      // right to write it): nothing more is written there, what is there stays. 204, or 404 when none is owed.
      v1.delete<{ Params: { line: string } }>('/admin/operator/removals/:line', async (req, reply) => {
        const user = await administrator(req)
        if (!operatorSync?.serves(user.tenantId)) throw Object.assign(new Error('No operator is configured for this organisation'), { statusCode: 409, code: 'OPERATOR_NONE' })
        if (!(await operatorSync.abandonRemoval(user.tenantId, req.params.line))) throw notFound('removal')
        return reply.code(204).send()
      })
      // What is set at the operator on lines now, read only (review 10b, n°13): the screen shows it before a first
      // fallback replaces it. The lines as a trunk names them, MAX_OPERATOR_LINES at most.
      v1.post<{ Body: { lines?: unknown } }>('/admin/operator/lines', async (req, reply) => {
        const user = await administrator(req)
        if (!operatorSync?.serves(user.tenantId)) throw Object.assign(new Error('No operator is configured for this organisation'), { statusCode: 409, code: 'OPERATOR_NONE' })
        const lines = parseOperatorLines((req.body as { lines?: unknown } | undefined)?.lines)
        if (!(await store.takeOperatorQuota(user.tenantId, 'read', 60_000, OPERATOR_READS_PER_MINUTE))) return operatorRate(reply)
        return { items: await within(operatorSync.readLines(user.tenantId, lines), OPERATOR_APPLY_MS, 'operator') }
      })
      // The mailboxes: what their synchronisation held back, too many at once (mailboxes of
      // people who no longer hold an extension, left where they are; mailboxes aside past their grace period, kept),
      // and an administrator's word that the mass they saw is meant (its counts, `park`, `remove` and
      // `of`, as GET gave them; 409 VOICEMAIL_HELD_CHANGED when what is held is no longer that, VOICEMAIL_NOTHING_HELD
      // when nothing is). The next synchronisation, by whichever Gateway writes the mailboxes, lets it go if it finds
      // that mass, holds it back again otherwise (202: asked, applied at the next synchronisation). Read from the
      // store: the same answer on every Gateway. The releases asked are kept, with who asked them and what came of it.
      // What a release does, said with what is held back and in the answer of the release: a
      // mailbox set aside is given back, messages and all, to whoever of them has an extension again; a removal is
      // for good.
      const releaseEffect = (held: HeldBack) => ({
        ...(held.park !== undefined
          ? {
              park: held.graceDays === 0
                ? 'set aside with their messages, with no time kept for a return (VOICEMAIL_GRACE_DAYS is 0): each mailbox is due for removal once it has no message left, too many at once only after another confirmation'
                : 'set aside with their messages, reversible: each mailbox given back, messages and all, to its holder once they hold an extension again within VOICEMAIL_GRACE_DAYS of their absence (the time held back does not count)',
              ...(held.waiting ? { waiting: `${held.waiting} new holder(s) without a mailbox until then, given one by the release` } : {}),
              ...(held.noneReached ? { voicemail: 'off for the tenant until then: no extension reaches a mailbox' } : {})
            }
          : {}),
        ...(held.remove !== undefined ? { remove: (held.removeWithMessages ?? retentionMs === 0) ? 'removed for good with their messages (no retention period): cannot be undone' : 'removed for good, each without a message left: cannot be undone' } : {})
      })
      v1.get('/admin/voicemail', async req => {
        const user = await administrator(req)
        const held = (await store.getOperatorState(user.tenantId, VOICEMAIL_HELD)) as HeldBack | undefined
        const release = (await store.getOperatorState(user.tenantId, VOICEMAIL_RELEASE)) as ReleaseAsked | undefined
        const releases = ((await store.getOperatorState(user.tenantId, VOICEMAIL_RELEASES)) as ReleaseRecord[] | undefined) ?? []
        const waiting = release ? ((await store.getOperatorState(user.tenantId, VOICEMAIL_RELEASE_WAITING)) as { at?: string } | undefined) : undefined
        const rows = await transcripts.held(user.tenantId)
        return {
          ...(held ? { heldBack: held, effect: releaseEffect(held) } : {}),
          ...(release ? { release: { ...release, state: 'asked', ...(waiting?.at === release.at ? { waitingFor: 'voicemail-server' } : {}) } } : {}),
          ...(releases.length ? { releases } : {}),
          ...(rows.held ? { transcriptsHeld: { ...rows.held, effect: TRANSCRIPTS_RELEASE_EFFECT } } : {}),
          ...(rows.release ? { transcriptsRelease: { ...rows.release, state: 'confirming' } } : {})
        }
      })
      v1.post<{ Body: { park?: unknown; remove?: unknown; of?: unknown } }>('/admin/voicemail/release', async (req, reply) => {
        const user = await administrator(req)
        const held = (await store.getOperatorState(user.tenantId, VOICEMAIL_HELD)) as HeldBack | undefined
        if (!held) return reply.code(409).send({ statusCode: 409, code: 'VOICEMAIL_NOTHING_HELD', error: 'Conflict', message: 'Nothing is held back' })
        const body = req.body ?? {}
        const count = (v: unknown) => (v === undefined ? undefined : Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : NaN)
        const seen = { park: count(body.park), remove: count(body.remove), of: count(body.of) }
        if ([seen.park, seen.remove, seen.of].some(n => Number.isNaN(n)) || seen.of === undefined)
          return reply.code(400).send({ statusCode: 400, code: 'VOICEMAIL_RELEASE_COUNTS', error: 'Bad Request', message: 'Give the counts held back as GET /admin/voicemail says them: park, remove, of' })
        if (seen.park !== held.park || seen.remove !== held.remove || seen.of !== held.of) return reply.code(409).send({ statusCode: 409, code: 'VOICEMAIL_HELD_CHANGED', error: 'Conflict', message: 'What is held back changed since: read it again', heldBack: held })
        const asked: ReleaseAsked = { ...(held.park !== undefined ? { park: held.park } : {}), ...(held.remove !== undefined ? { remove: held.remove } : {}), of: held.of, by: user.id, at: new Date().toISOString() }
        // One asked before that no round read yet: in the history, replaced. One a round read
        // meanwhile is that round's to record.
        const earlier = (await store.getOperatorState(user.tenantId, VOICEMAIL_RELEASE)) as ReleaseAsked | undefined
        if (earlier && (await store.deleteOperatorState(user.tenantId, VOICEMAIL_RELEASE, earlier))) {
          // A round that began to apply it and stopped: what it did is not known.
          const begun = ((await store.getOperatorState(user.tenantId, VOICEMAIL_RELEASE_TRIED)) as { at?: string } | undefined)?.at === earlier.at
          const none = { count: 0, reason: 'replaced' as const }
          const result = begun ? {} : { ...(earlier.park !== undefined ? { park: none } : {}), ...(earlier.remove !== undefined ? { remove: none } : {}) }
          await recordRelease(user.tenantId, { ...earlier, applied: false, replaced: true, result, done: asked.at })
        }
        await store.putOperatorState(user.tenantId, VOICEMAIL_RELEASE, asked)
        req.log.warn({ tenantId: user.tenantId, by: user.id, park: asked.park, remove: asked.remove, of: asked.of }, 'mailboxes held back: an administrator says it is meant')
        // The Gateway that writes the mailboxes synchronises at its next look, whichever it is (this one at once).
        await store.putOperatorState(user.tenantId, VOICEMAIL_CHANGED, { at: asked.at, release: true })
        const provider = started.get(user.tenantId)
        if (provider) void syncVoicemail(user.tenantId, provider)
        return reply.code(202).send({ release: 'asked', applied: 'at the next synchronisation of the mailboxes', effect: releaseEffect({ ...held, waiting: undefined, noneReached: undefined }) })
      })
      // The transcriptions the reconciliation holds back (step 11b): rows whose messages it no longer sees, too many at
      // once or a mailbox read empty (a spool the voicemail server no longer sees, or real deletions while no event was
      // heard). An administrator who checked that the voicemail server sees its messages says these are gone for good,
      // with the counts GET /admin/voicemail gave (`gone`, `of`; 409 TRANSCRIPTS_NOTHING_HELD, TRANSCRIPTS_HELD_CHANGED):
      // those very rows only, each erased (its notice withdrawn) once two reconciliations apart still miss its message,
      // held back again if any other goes or comes back meanwhile.
      v1.post<{ Body: { gone?: unknown; of?: unknown } }>('/admin/voicemail/transcripts/release', async (req, reply) => {
        const user = await administrator(req)
        const body = req.body ?? {}
        const count = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : undefined)
        const seen = { gone: count(body.gone), of: count(body.of) }
        if (seen.gone === undefined || seen.of === undefined)
          return reply.code(400).send({ statusCode: 400, code: 'TRANSCRIPTS_RELEASE_COUNTS', error: 'Bad Request', message: 'Give the counts held back as GET /admin/voicemail says them: gone, of' })
        const done = await transcripts.release(user.tenantId, { gone: seen.gone, of: seen.of }, user.id)
        if (done === 'nothing') return reply.code(409).send({ statusCode: 409, code: 'TRANSCRIPTS_NOTHING_HELD', error: 'Conflict', message: 'No transcription is held back' })
        if (done === 'changed')
          return reply.code(409).send({ statusCode: 409, code: 'TRANSCRIPTS_HELD_CHANGED', error: 'Conflict', message: 'What is held back changed since: read it again', transcriptsHeld: (await transcripts.held(user.tenantId)).held })
        req.log.warn({ tenantId: user.tenantId, by: user.id, gone: done.gone, of: done.of }, 'voicemail transcriptions held back: an administrator says their messages are gone for good')
        return reply.code(202).send({ release: 'asked', applied: TRANSCRIPTS_RELEASE_EFFECT })
      })
      // The messages of someone who left (no account any more to erase them): erased by the Gateway that writes the
      // mailboxes, at its next round (202). Not of someone who holds an extension, nor of someone the platform still
      // has (409): theirs to erase.
      v1.post<{ Body: { userId?: unknown } }>('/admin/voicemail/erase', async (req, reply) => {
        const user = await administrator(req)
        if (!voicemailOf(user.tenantId)) throw Object.assign(new Error('Voicemail is not available on this platform'), { statusCode: 501 })
        const userId = req.body?.userId
        if (typeof userId !== 'string' || !userId || userId.length > 255 || CONTROL.test(userId) || /\s/.test(userId))
          return reply.code(400).send({ statusCode: 400, code: 'VOICEMAIL_ERASE_USER', error: 'Bad Request', message: 'Give the id of the person (userId)' })
        if ((await store.listMappings(user.tenantId)).some(m => m.userId === userId))
          return reply.code(409).send({ statusCode: 409, code: 'VOICEMAIL_ERASE_HOLDER', error: 'Conflict', message: 'This person holds an extension: their messages are theirs to erase' })
        if (await options.memberAccounts?.lists(user.tenantId, userId))
          return reply.code(409).send({ statusCode: 409, code: 'VOICEMAIL_ERASE_LISTED', error: 'Conflict', message: 'This person is still a member of the organisation: their messages are theirs to erase' })
        // Counted once asked only: a refusal above costs no place.
        if (!(await erasures.allow(`admin:${user.tenantId}`))) return erasureRate(reply)
        // Without a bot any more, the notices of their messages in Chat cannot be withdrawn (step 11b): said.
        const left = await transcripts.noticesLeft(user.tenantId, userId).catch(() => false)
        await askErasure(user.tenantId, userId)
        req.log.warn({ tenantId: user.tenantId, by: user.id }, 'mailboxes: the messages of someone who left to be erased, as an administrator asked')
        return reply.code(202).send({ erasure: 'asked', applied: 'at the next synchronisation of the mailboxes', ...(left ? { chatNotices: 'not-withdrawn' } : {}) })
      })
      v1.get('/admin/dids', async req => {
        const user = await trunkAdministrator(req)
        trunksOf(user.tenantId)
        return { items: (await store.listDids(user.tenantId)).map(publicDid) }
      })
      v1.get<{ Querystring: { limit?: string } }>('/admin/numbers/free', async req => {
        const user = await trunkAdministrator(req)
        trunksOf(user.tenantId)
        const limit = req.query.limit ? Number(req.query.limit) : 100
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_FREE_NUMBERS) throw bad(`limit: from 1 to ${MAX_FREE_NUMBERS}`)
        const trunks = (await store.listTrunks(user.tenantId)).filter(t => !t.config.freed)
        const dids = (await store.listDids(user.tenantId)).map(publicDid)
        return freeNumbers(trunks, withWorkNumbers(dids, await readWorkNumbers(store, user.tenantId, { trunks, dids })), limit)
      })
      numberRoutes(v1, {
        store,
        reader: trunkAdministrator,
        platform: req => platformOrganization(req, admin),
        inTurn,
        // What the decision lets through, or keeps back, is handed at once.
        decided: tenantId => {
          const provider = providerOf(tenantId)
          if (provider) void restoreTrunks(tenantId, provider)
        }
      })
      v1.put<{ Params: { id: string } }>('/admin/dids/:id', async (req, reply) => {
        const user = await trunkWriter(req, didWrites)
        const provider = providerOf(user.tenantId)
        trunksOf(user.tenantId)
        const { did, created } = await inTurn(user.tenantId, async () => {
          const records = await store.listTrunks(user.tenantId)
          const dids = (await store.listDids(user.tenantId)).map(publicDid)
          const current = dids.find(d => d.id === req.params.id)
          if (!current && dids.length >= MAX_DIDS) throw Object.assign(new Error(`At most ${MAX_DIDS} ranges of direct numbers`), { statusCode: 409, code: 'DID_LIMIT' })
          const did = parseDid(req.params.id, req.body, records, dids)
          // The fallback a trunk keeps at the operator (step 10b) is never a direct number of the platform.
          const looping = records.find(t => t.config.operator?.fallback?.number && inDids([did], t.config.operator.fallback.number))
          if (looping)
            throw Object.assign(new Error(`${looping.config.operator!.fallback!.number} is the fallback trunk ${looping.id} keeps at the operator: it cannot be a direct number of the platform`), { statusCode: 409, code: 'OPERATOR_FALLBACK_LOOP' })
          await checkTarget(user.tenantId, provider, 'target', did.target, 'DID_TARGET')
          await checkTarget(user.tenantId, provider, 'fallbackTarget', did.fallbackTarget, 'FALLBACK_TARGET')
          await changeTrunks(user.tenantId, trunksOf(user.tenantId), records, current ? dids.map(d => (d.id === did.id ? did : d)) : [...dids, did], () => store.upsertDid({ tenantId: user.tenantId, ...did }))
          return { did, created: !current }
        })
        return reply.code(created ? 201 : 200).send(did)
      })
      v1.delete<{ Params: { id: string } }>('/admin/dids/:id', async (req, reply) => {
        const user = await trunkWriter(req, didWrites)
        trunksOf(user.tenantId)
        await inTurn(user.tenantId, async () => {
          const dids = (await store.listDids(user.tenantId)).map(publicDid)
          if (!dids.some(d => d.id === req.params.id)) throw notFound('direct number')
          await changeTrunks(user.tenantId, trunksOf(user.tenantId), await store.listTrunks(user.tenantId), dids.filter(d => d.id !== req.params.id), () => store.deleteDid(user.tenantId, req.params.id))
        })
        return reply.code(204).send()
      })

      // The sites of the organisation for its emergency calls (step 6c, ADR 0024): administrators only, written as the
      // trunks and direct numbers are (the provider handed the whole set first, then the store, the previous set handed
      // back when either fails). A person named by a site leaves the one she was in.
      v1.get('/admin/sites', async req => {
        const user = await administrator(req)
        trunksOf(user.tenantId)
        return { items: (await store.listSites(user.tenantId)).map(publicSite) }
      })
      v1.put<{ Params: { id: string } }>('/admin/sites/:id', async (req, reply) => {
        const user = await notDeleted(await administrator(req), 'sites')
        trunksOf(user.tenantId)
        const { site, created } = await inTurn(user.tenantId, async () => {
          const records = await store.listTrunks(user.tenantId)
          const dids = (await store.listDids(user.tenantId)).map(publicDid)
          const sites = (await store.listSites(user.tenantId)).map(publicSite)
          const current = sites.find(x => x.id === req.params.id)
          if (!current && sites.length >= MAX_SITES) throw Object.assign(new Error(`At most ${MAX_SITES} sites`), { statusCode: 409, code: 'SITE_LIMIT' })
          const site = parseSite(req.params.id, req.body, records, dids)
          // The number must ring someone of the site: a direct number of the trunk that leads to an extension or a group.
          const covering = withWorkNumbers(dids, await readWorkNumbers(store, user.tenantId, { trunks: records, dids })).filter(d => d.trunkId === site.trunkId && inDids([d], site.number))
          const rings = async (d: DidRange) => {
            if (d.suffixDigits) return !!(await store.getMappingByExtension(user.tenantId, site.number.slice(-d.suffixDigits)))
            if (!d.target) return false
            if (await store.getMappingByExtension(user.tenantId, d.target)) return true
            return !!(await providerOf(user.tenantId)?.listGroups?.())?.some(g => g.number === d.target)
          }
          let ringing = false
          for (const d of covering) if (await rings(d)) ringing = true
          if (!ringing) throw Object.assign(new Error(`number: ${site.number} rings nobody: it must be a direct number of the trunk ${site.trunkId} that leads to an extension or a ring group`), { statusCode: 400, code: 'SITE_NUMBER_RINGS_NOBODY' })
          const known = new Set((await store.listMappings(user.tenantId)).map(m => m.userId))
          // Someone who has no extension any more and was in this site goes from it with this write; anyone else unknown is refused.
          const unknown = site.members.find(m => !known.has(m) && !current?.members.includes(m))
          if (unknown) throw Object.assign(new Error(`members: ${unknown} has no extension`), { statusCode: 400, code: 'SITE_MEMBER' })
          site.members = site.members.filter(m => known.has(m))
          const next = [...sites.filter(x => x.id !== site.id).map(x => ({ ...x, members: x.members.filter(m => !site.members.includes(m)) })), site]
          await changeTrunks(user.tenantId, trunksOf(user.tenantId), records, dids, () => store.upsertSite({ tenantId: user.tenantId, ...site }), next)
          return { site, created: !current }
        })
        return reply.code(created ? 201 : 200).send(site)
      })
      v1.delete<{ Params: { id: string } }>('/admin/sites/:id', async (req, reply) => {
        const user = await notDeleted(await administrator(req), 'sites')
        trunksOf(user.tenantId)
        await inTurn(user.tenantId, async () => {
          const sites = (await store.listSites(user.tenantId)).map(publicSite)
          if (!sites.some(x => x.id === req.params.id)) throw notFound('site')
          await changeTrunks(user.tenantId, trunksOf(user.tenantId), await store.listTrunks(user.tenantId), (await store.listDids(user.tenantId)).map(publicDid), () => store.deleteSite(user.tenantId, req.params.id), sites.filter(x => x.id !== req.params.id))
        })
        return reply.code(204).send()
      })

      // The rules of the calls to the public network (capability `outboundPolicy`, ADR 0017): administrators only, one
      // change at a time per tenant, in the store's turn for them (whatever Gateway writes): the version checked, then
      // the provider handed the change, then the store keeps it; the provider failing, or the store, the provider is
      // handed back what the store keeps. A change refused never reaches the provider (review 7 ter, n°9). Emergency
      // calls are outside all of it.
      const outboundOf = (provider: TelephonyProvider) => {
        if (!provider.setOutboundPolicy) throw Object.assign(new Error('Outbound rules are not available on this platform'), { statusCode: 501 })
        return provider.setOutboundPolicy.bind(provider)
      }
      // `expected`: the version the change was made from; kept only if the store still holds it (checked as it writes).
      const changeOutbound = (tenantId: string, apply: ReturnType<typeof outboundOf>, next: Outbound, expected?: string) =>
        store.setOutbound({ tenantId, ...next }, expected, (rules, undo) =>
          apply(rules.policy, rules.profiles, rules.assignments).catch((err: unknown) => {
            if (undo) app.log.error({ err, tenantId }, 'outbound rules: the previous ones could not be handed back to the provider')
            throw err
          })
        )
      // What holds when an administrator says nothing (ADR 0017): shown with what they said.
      // `version`: what to send back with a change, so that it is refused if the setting changed since (OUTBOUND_STALE).
      const outboundView = (o: Outbound) => ({ ...o, version: outboundVersion(o), defaults: { fraud: FRAUD_DEFAULTS, caps: OUTBOUND_CAP_DEFAULTS } })
      v1.get('/admin/outbound', async req => {
        const user = await administrator(req)
        outboundOf(await providerFor(user.tenantId))
        return outboundView(await outboundFor(user.tenantId))
      })
      v1.put('/admin/outbound', async req => {
        const user = await administrator(req)
        const apply = outboundOf(await providerFor(user.tenantId))
        const next = parseOutbound(req.body)
        // The version read (the screens always send it): the setting is replaced only if it is still the one read. A
        // script that means to replace it whole, whatever it is, sends none.
        const version = (req.body as { version?: unknown }).version
        if (version !== undefined && typeof version !== 'string') throw Object.assign(new Error('version: the version of GET /admin/outbound'), { statusCode: 400, code: 'OUTBOUND_INVALID' })
        await inTurn(user.tenantId, async () => {
          // Checked first (nothing handed to the provider for nothing), then again by the store as it writes: the turn
          // of this process ends after turnMaxMs, and another Gateway may write too (review 7 bis, n°2).
          if (version !== undefined && outboundVersion(await outboundFor(user.tenantId)) !== version) throw staleOutbound()
          await changeOutbound(user.tenantId, apply, next, version)
        })
        return outboundView(next)
      })
      // One person's profile (`profileId`, or null: the default one).
      v1.put<{ Params: { userId: string } }>('/admin/outbound/users/:userId', async req => {
        const user = await administrator(req)
        const apply = outboundOf(await providerFor(user.tenantId))
        const userId = req.params.userId
        const body = req.body as { profileId?: unknown; version?: unknown } | undefined
        const profileId = body?.profileId
        if (profileId !== null && (typeof profileId !== 'string' || !PROFILE_ID.test(profileId))) throw Object.assign(new Error('profileId: one of the profiles, or null'), { statusCode: 400, code: 'OUTBOUND_INVALID' })
        // The version the screen shows (the app always sends it): refused if the setting changed since, this person's
        // profile included (review 7 ter, n°3). A script sends none.
        const version = body?.version
        if (version !== undefined && typeof version !== 'string') throw Object.assign(new Error('version: the version of GET /admin/outbound'), { statusCode: 400, code: 'OUTBOUND_INVALID' })
        return inTurn(user.tenantId, async () => {
          const current = await outboundFor(user.tenantId)
          if (version !== undefined && outboundVersion(current) !== version) throw staleOutbound()
          const assignments = current.assignments.filter(a => a.userId !== userId)
          const next = parseOutbound({ ...current, assignments: profileId ? [...assignments, { userId, profileId }] : assignments })
          await changeOutbound(user.tenantId, apply, next, outboundVersion(current))
          // The whole setting as it is now, with its version (review 7 bis, n°1): a screen shows all of it, never a
          // version of the server grafted onto what it read before.
          return { userId, profileId: profileId ?? null, ...outboundView(next) }
        })
      })
      // The people who hold an extension (step 7), by user id: whom a rights profile is given to, where a direct
      // number or a fallback may ring. What the mappings say (the member events write them), nothing more.
      v1.get('/admin/users', async req => {
        const user = await administrator(req)
        const mappings = await store.listMappings(user.tenantId)
        return { items: mappings.map(m => ({ userId: m.userId, extension: m.extension, ...(m.displayName ? { displayName: m.displayName } : {}), ...(m.department ? { department: m.department } : {}) })) }
      })
      // What Phone knows of each member, for the platform's service to compare with its directory: the extension
      // they hold, and the extension and work number the platform said last (`said`). The two extensions differ when
      // the one asked for was refused (taken, a group's, a public number) or the member is disabled.
      v1.get('/admin/members', async req => {
        const tenantId = platformOrganization(req, admin) ?? (await administrator(req)).tenantId
        const [mappings, records] = await Promise.all([store.listMappings(tenantId), store.listOperatorState(tenantId, MEMBER)])
        const held = new Map(mappings.map(m => [m.userId, m.extension]))
        const said = new Map(records.map(({ key, value }) => [key.slice(MEMBER.length), value as MemberRecord]))
        const items = [...new Set([...said.keys(), ...held.keys()])]
          .filter(userId => !said.get(userId)?.deleted)
          .sort()
          .map(userId => {
            const record = said.get(userId)
            const extension = held.get(userId)
            return {
              userId,
              ...(extension ? { extension } : {}),
              ...(record ? { said: { ...(record.extension ? { extension: record.extension } : {}), ...(record.workPhone ? { workPhone: record.workPhone } : {}) } } : {}),
              ...(record?.disabled ? { disabled: true } : {})
            }
          })
        return { items }
      })
      // The alerts, the latest repeated first, a page at a time (`next`: the `before` of the next page), of one kind
      // or param if asked. Each one once while it repeats: `count` times, the last at `lastAt` (its fields those of the
      // last), the first at `at` (`first`: its value and number).
      v1.get<{ Querystring: { limit?: string; before?: string; kind?: string; param?: string; state?: string } }>('/admin/alerts', async req => {
        const user = await administrator(req)
        const q = req.query
        const bad = (message: string) => Object.assign(new Error(message), { statusCode: 400, code: 'ALERTS_QUERY' })
        const cursor = q.before === undefined ? undefined : ALERT_CURSOR.exec(q.before)
        if (q.before !== undefined && !cursor) throw bad('before: the `next` of a previous page')
        if (q.kind !== undefined && !(ALERT_KINDS as readonly string[]).includes(q.kind)) throw bad(`kind: one of ${ALERT_KINDS.join(', ')}`)
        if (q.param !== undefined && !/^[A-Za-z-]{1,32}$/.test(q.param)) throw bad('param: a threshold, a cap or a class of numbers')
        if (q.state !== undefined && q.state !== 'open' && q.state !== 'acknowledged') throw bad('state: open or acknowledged')
        const asked = q.limit === undefined ? 50 : Number(q.limit)
        if (!Number.isInteger(asked)) throw bad('limit: a whole number')
        const limit = clampLimit(asked)
        const before = cursor ? { lastAt: new Date(Number(cursor[1])).toISOString(), id: cursor[2]! } : undefined
        const items = await store.listAlerts(user.tenantId, { limit, ...(before ? { before } : {}), ...(q.kind ? { kind: q.kind as (typeof ALERT_KINDS)[number] } : {}), ...(q.param ? { param: q.param } : {}), ...(q.state ? { state: q.state } : {}) })
        const last = items.at(-1)
        return {
          items: items.map(publicAlert),
          ...(last && items.length === limit ? { next: `${Date.parse(last.lastAt)}-${last.id}` } : {})
        }
      })
      // An administrator has seen it (step 7): kept with who and when; a repeat from then on opens a new alert.
      // `lastAt`: its last repeat as they saw it. Repeated since, it stays open (409 ALERT_CHANGED): what came after
      // is never acknowledged unseen.
      v1.post<{ Params: { id: string } }>('/admin/alerts/:id/acknowledge', async req => {
        const user = await administrator(req)
        const body = req.body as { lastAt?: unknown; count?: unknown } | undefined
        const seen = body?.lastAt
        if (typeof seen !== 'string' || !/^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$/.test(seen) || Number.isNaN(Date.parse(seen)))
          throw Object.assign(new Error('lastAt: the lastAt of the alert as listed'), { statusCode: 400, code: 'ALERT_INVALID' })
        const count = body?.count
        if (!Number.isInteger(count) || (count as number) < 1) throw Object.assign(new Error('count: the count of the alert as listed'), { statusCode: 400, code: 'ALERT_INVALID' })
        const alert = await store.acknowledgeAlert(user.tenantId, req.params.id, user.id, new Date().toISOString(), new Date(seen).toISOString(), count as number)
        if (!alert) throw notFound('alert')
        if (!alert.acknowledgedAt) throw Object.assign(new Error('The alert repeated since it was listed: list it again'), { statusCode: 409, code: 'ALERT_CHANGED' })
        return publicAlert(alert)
      })

      // The webhook hub (step 10a, ADR 0020, FR-D5 and FR-D6): the tools the organisation's administrators subscribe
      // to its events, the domains they may point to, each delivery and its outcome. Administrators only. Without
      // SECRETS_KEY (the secrets are kept encrypted with it), none: 501.
      const hubOf = () => {
        if (!hub) throw Object.assign(new Error('Webhooks are not available on this platform (SECRETS_KEY is not set)'), { statusCode: 501 })
        return hub
      }
      const subscriptionOf = async (tenantId: string, id: string) => {
        const record = WEBHOOK_ID.test(id) ? await store.getWebhookSubscription(tenantId, id) : null
        if (!record) throw notFound('webhook subscription')
        return record
      }
      const webhookView = async (tenantId: string, records: WebhookSubscriptionRecord[]) => {
        const domains = await store.getWebhookDomains(tenantId)
        return records.map(r => publicSubscription(r, domains, hubOf().policy, hubOf().clock()))
      }
      // Tests and replays send a request to the subscriber: 10 a minute per subscription and 30 per organisation,
      // whatever Gateway or administrator asks (a subscription deleted and made again counts the same), each counted
      // once accepted, in the transaction that queues it (one refused costs none); none to a disabled one (it
      // receives nothing, as the screen says).
      const sendable = (record: WebhookSubscriptionRecord) => {
        if (!record.enabled) throw Object.assign(new Error('This subscription is disabled: enable it first'), { statusCode: 409, code: 'WEBHOOK_DISABLED' })
      }
      const quota = { perSubscription: options.webhookSendsPerMinute ?? WEBHOOK_SENDS_PER_MINUTE, perTenant: options.webhookTenantSendsPerMinute ?? WEBHOOK_TENANT_SENDS_PER_MINUTE, windowMs: 60_000 }
      const rate = () => Object.assign(new Error('Too many deliveries asked of this subscription or organisation, slow down'), { statusCode: 429, code: 'WEBHOOK_RATE' })
      const backlog = () => Object.assign(new Error('This subscription has too many deliveries waiting: let them go first'), { statusCode: 409, code: 'WEBHOOK_BACKLOG' })
      v1.get('/webhooks/domains', async req => {
        const user = await administrator(req)
        hubOf()
        return { domains: await store.getWebhookDomains(user.tenantId) }
      })
      v1.put('/webhooks/domains', async req => {
        const user = await administrator(req)
        hubOf()
        const domains = parseWebhookDomains(req.body)
        await store.setWebhookDomains(user.tenantId, domains)
        return { domains }
      })
      v1.get('/webhooks', async req => {
        const user = await administrator(req)
        hubOf()
        return { items: await webhookView(user.tenantId, await store.listWebhookSubscriptions(user.tenantId)) }
      })
      // The secret is shown here and only here (and when renewed): never read back.
      v1.post('/webhooks', async (req, reply) => {
        const user = await administrator(req)
        const h = hubOf()
        const parsed = parseSubscription(req.body, await store.getWebhookDomains(user.tenantId), h.policy)
        const secret = newWebhookSecret()
        const at = new Date().toISOString()
        const id = `wh_${randomBytes(8).toString('hex')}`
        const record: WebhookSubscriptionRecord = { tenantId: user.tenantId, id, ...parsed, enabled: parsed.enabled ?? true, secretEnc: encrypt(secret, options.secretsKey!, secretContext(user.tenantId, id)), failures: 0, createdAt: at, updatedAt: at, createdBy: user.id }
        if (!(await store.addWebhookSubscription(record, MAX_WEBHOOKS))) throw Object.assign(new Error(`At most ${MAX_WEBHOOKS} webhook subscriptions`), { statusCode: 409, code: 'WEBHOOK_LIMIT' })
        h.forget(user.tenantId)
        app.log.info({ tenantId: user.tenantId, subscription: record.id, by: user.id }, 'webhook subscription created')
        return reply.code(201).send({ ...(await webhookView(user.tenantId, [record]))[0], secret })
      })
      v1.get<{ Params: { id: string } }>('/webhooks/:id', async req => {
        const user = await administrator(req)
        hubOf()
        return (await webhookView(user.tenantId, [await subscriptionOf(user.tenantId, req.params.id)]))[0]
      })
      // Its address, events and description as given; `enabled` kept unless given. Disabled, what it was owed is not sent.
      v1.put<{ Params: { id: string } }>('/webhooks/:id', async req => {
        const user = await administrator(req)
        const h = hubOf()
        const current = await subscriptionOf(user.tenantId, req.params.id)
        const parsed = parseSubscription(req.body, await store.getWebhookDomains(user.tenantId), h.policy)
        const { description: _was, ...kept } = current
        const record: WebhookSubscriptionRecord = { ...kept, ...parsed, enabled: parsed.enabled ?? current.enabled, updatedAt: new Date().toISOString() }
        if (!(await store.updateWebhookSubscription(record))) throw notFound('webhook subscription')
        h.forget(user.tenantId)
        return (await webhookView(user.tenantId, [record]))[0]
      })
      v1.delete<{ Params: { id: string } }>('/webhooks/:id', async (req, reply) => {
        const user = await administrator(req)
        const h = hubOf()
        if (!WEBHOOK_ID.test(req.params.id) || !(await store.deleteWebhookSubscription(user.tenantId, req.params.id))) throw notFound('webhook subscription')
        h.forget(user.tenantId)
        app.log.info({ tenantId: user.tenantId, subscription: req.params.id, by: user.id }, 'webhook subscription deleted')
        return reply.code(204).send()
      })
      // A new secret, at once: the deliveries sent from now on are signed with it, and for a day with the one it
      // replaced as well (a second `v1`), the time for the subscriber to take the new one. Only that one: renewed
      // again within the day, the first one no longer signs. `?grace=0`: the one it replaced no longer signs at all (a
      // secret that leaked).
      v1.post<{ Params: { id: string }; Querystring: { grace?: string } }>('/webhooks/:id/secret', async req => {
        const user = await administrator(req)
        const h = hubOf()
        if (req.query.grace !== undefined && req.query.grace !== '0') throw Object.assign(new Error('grace: 0 (the secret replaced no longer signs), or nothing (a day)'), { statusCode: 400, code: 'WEBHOOK_QUERY' })
        const current = await subscriptionOf(user.tenantId, req.params.id)
        const secret = newWebhookSecret()
        const now = h.clock()
        const previousUntil = req.query.grace === '0' ? null : new Date(now + WEBHOOK_SECRET_GRACE_MS).toISOString()
        if (!(await store.renewWebhookSecret(user.tenantId, current.id, encrypt(secret, options.secretsKey!, secretContext(user.tenantId, current.id)), previousUntil, new Date(now).toISOString()))) throw notFound('webhook subscription')
        app.log.info({ tenantId: user.tenantId, subscription: current.id, by: user.id, grace: previousUntil !== null }, 'webhook secret renewed')
        return { secret, ...(previousUntil ? { previousSecretUntil: previousUntil } : {}) }
      })
      // Started afresh (its subscriber repaired): no pause, no failures, no backlog counted; what waits is sent.
      v1.post<{ Params: { id: string } }>('/webhooks/:id/resume', async req => {
        const user = await administrator(req)
        const h = hubOf()
        const current = await subscriptionOf(user.tenantId, req.params.id)
        if (!(await h.resume(user.tenantId, current.id))) throw notFound('webhook subscription')
        app.log.info({ tenantId: user.tenantId, subscription: current.id, by: user.id }, 'webhook subscription resumed')
        return (await webhookView(user.tenantId, [await subscriptionOf(user.tenantId, current.id)]))[0]
      })
      v1.post<{ Params: { id: string } }>('/webhooks/:id/test', async (req, reply) => {
        const user = await administrator(req)
        const h = hubOf()
        sendable(await subscriptionOf(user.tenantId, req.params.id))
        const delivery = await h.test(user.tenantId, req.params.id, quota)
        if (!delivery) throw notFound('webhook subscription')
        if (delivery === 'full') throw backlog()
        if (delivery === 'rate') throw rate()
        return reply.code(202).send(publicDelivery(delivery))
      })
      // The log of a subscription, the latest first, a page at a time (`next`: the `before` of the next page).
      v1.get<{ Params: { id: string }; Querystring: { limit?: string; before?: string; status?: string } }>('/webhooks/:id/deliveries', async req => {
        const user = await administrator(req)
        hubOf()
        await subscriptionOf(user.tenantId, req.params.id)
        const q = req.query
        const bad = (message: string) => Object.assign(new Error(message), { statusCode: 400, code: 'WEBHOOK_QUERY' })
        const cursor = q.before === undefined ? undefined : DELIVERY_CURSOR.exec(q.before)
        if (q.before !== undefined && !cursor) throw bad('before: the `next` of a previous page')
        if (q.status !== undefined && !['pending', 'delivered', 'failed'].includes(q.status)) throw bad('status: pending, delivered or failed')
        const asked = q.limit === undefined ? 50 : Number(q.limit)
        if (!Number.isInteger(asked)) throw bad('limit: a whole number')
        const limit = clampLimit(asked)
        const items = await store.listWebhookDeliveries(user.tenantId, req.params.id, {
          limit,
          ...(cursor ? { before: { createdAt: new Date(Number(cursor[1])).toISOString(), id: cursor[2]! } } : {}),
          ...(q.status ? { status: q.status as WebhookDeliveryStatus } : {})
        })
        const last = items.at(-1)
        return { items: items.map(publicDelivery), ...(last && items.length === limit ? { next: `${Date.parse(last.createdAt)}-${last.id}` } : {}) }
      })
      // Sent again, its attempts from zero: the same event (the same id, which the subscriber may have seen already).
      v1.post<{ Params: { id: string; deliveryId: string } }>('/webhooks/:id/deliveries/:deliveryId/replay', async (req, reply) => {
        const user = await administrator(req)
        const h = hubOf()
        sendable(await subscriptionOf(user.tenantId, req.params.id))
        const replayed = DELIVERY_ID.test(req.params.deliveryId) ? await h.replay(user.tenantId, req.params.id, req.params.deliveryId, quota) : null
        if (!replayed) throw notFound('delivery')
        if (replayed === 'pending') throw Object.assign(new Error('This delivery is still pending: it is sent again by itself'), { statusCode: 409, code: 'WEBHOOK_PENDING' })
        if (replayed === 'full') throw backlog()
        if (replayed === 'rate') throw rate()
        return reply.code(202).send(publicDelivery(replayed))
      })

      // Right to erasure of one's own call history: with it, the log of what the subscribers were sent about them
      // (what is still to be sent is sent all the same, the organisation's tools are owed it, then kept without its
      // body) and what was told of their presence. The webhooks' first: a failure between the two leaves the history,
      // which the person sees and erases again, never a log they cannot see.
      v1.delete('/me/history', async (req, reply) => {
        const user = await whoIs(req)
        // The history erased in any case; the request to the voicemail server (a round of it) alone bounded: past the
        // bound, `voicemailErasure: 'limited'` says it was not asked this time.
        const vm = voicemailOf(user.tenantId)
        forgetPresence(user.tenantId, user.id)
        await store.eraseWebhookSubject(user.tenantId, user.id)
        // The operator's records of their direct numbers lose their numbers, and those not reconciled yet never enter
        // anybody's history (review 10b, n°1; a record read later neither, whoever holds the number then: n°3). When
        // their calls were is kept only with an operator, for those a record read later may be of (third review n°3).
        const kept = operatorSync?.keptOfErasure(user.tenantId)
        const deleted = await store.deleteHistory(user.tenantId, user.id, await erasedNumbersOf(store, user.tenantId, user.id), kept)
        // Their recordings too (step 11d, ADR 0029): marked, their audio erased by the next sweep (at once, below), whether
        // the recordings server answers now or not.
        const recordings = await supervision.eraseRecordingsOf(user.tenantId, user.id)
        const recorded = recordings ? { recordings } : {}
        // Their messages too, in every mailbox held for them: asked of the Gateway that writes the mailboxes (the only
        // one that writes the voicemail server), done at its next round, Wazo down or not.
        if (!vm) return reply.send({ deleted, ...recorded } satisfies HistoryErasure)
        if (!(await erasures.allow(`user:${user.tenantId}\u0000${user.id}`))) return reply.send({ deleted, ...recorded, voicemailErasure: 'limited' } satisfies HistoryErasure)
        // Their transcriptions are erased whether the transcription and the bot are on or not (step 11b); without a bot
        // any more, the notices of their messages in Chat cannot be withdrawn: said.
        const left = await transcripts.noticesLeft(user.tenantId, user.id).catch(() => false)
        await askErasure(user.tenantId, user.id)
        return reply.send({ deleted, ...recorded, voicemailErasure: 'asked', ...(left ? { chatNotices: 'not-withdrawn' as const } : {}) } satisfies HistoryErasure)
      })

      // The person's mailbox (step 11a, ADR 0022): their messages, newest first, each one's audio, marked as read
      // (listened to) or deleted. Their own only: the mailbox of their extension, made for them (an extension just
      // given to someone else keeps the old holder's until the next synchronisation: nobody's for the new one). A
      // message that is not theirs looks exactly like one that does not exist. The news of the mailbox (another screen,
      // a phone) comes as `voicemail.*` events.
      const mailboxOf = async (req: FastifyRequest) => {
        const { user, provider } = await who(req)
        const vm = voicemailOf(user.tenantId)
        if (!vm || !provider.setVoicemailBoxes) throw Object.assign(new Error('Voicemail is not available on this platform'), { statusCode: 501 })
        return { vm, tenantId: user.tenantId, owner: user.extension ? { extension: user.extension, userId: user.id } : undefined }
      }
      const unreachable = (err: unknown): never => {
        app.log.warn({ err }, 'voicemail server failed')
        throw Object.assign(new Error('The voicemail server is not available, try again later'), { statusCode: 502, code: 'VOICEMAIL_UNAVAILABLE' })
      }
      const noMessage = () => Object.assign(new Error('Message not found'), { statusCode: 404 })
      v1.get('/voicemails', async req => {
        const { vm, tenantId, owner } = await mailboxOf(req)
        if (!owner) return { items: [] }
        const messages = await vm.listMessages(owner).catch(unreachable)
        const names = await namesOf(tenantId, messages.map(v => v.from))
        const items = messages.map(v => named(names, v))
        if (!items.length) return { items }
        // Each one's transcription (step 11b): this holder's only, as the store keeps it; one the table has no row of
        // is on its way (the reconciliation catches it up) or too old for it (`untracked`).
        let kept: Awaited<ReturnType<Store['listTranscripts']>> | undefined
        try {
          kept = await store.listTranscripts(tenantId, owner.userId, items.map(v => v.id))
        } catch (err) {
          req.log.warn({ err }, 'transcriptions not read')
        }
        if (!kept) return { items }
        const byId = new Map(kept.map(r => [r.messageId, r] as const))
        return {
          items: items.map(v => {
            const row = byId.get(v.id)
            const transcript = row ? publicTranscript(row, transcripts.lang) : transcripts.missing(tenantId, v)
            return transcript ? { ...v, transcript } : v
          })
        }
      })
      v1.get<{ Params: { id: string } }>('/voicemails/:id/audio', async (req, reply) => {
        const { vm, owner } = await mailboxOf(req)
        if (!owner || !VOICEMAIL_ID.test(req.params.id)) throw noMessage()
        const audio = await vm.getRecording(owner, req.params.id).catch(unreachable)
        if (!audio) throw noMessage()
        // Sent on as it comes: never whole in memory; cut past the provider's bound.
        const body = Readable.from(audio.body, { objectMode: false })
        body.on('error', err => req.log.warn({ err }, 'recording not sent whole'))
        reply.header('content-type', audio.contentType).header('cache-control', 'private, no-store')
        if (audio.size !== undefined) reply.header('content-length', String(audio.size))
        return reply.send(body)
      })
      v1.post<{ Params: { id: string } }>('/voicemails/:id/read', async (req, reply) => {
        const { vm, owner } = await mailboxOf(req)
        if (!owner || !VOICEMAIL_ID.test(req.params.id) || !(await vm.markRead(owner, req.params.id).catch(unreachable))) throw noMessage()
        return reply.code(204).send()
      })
      v1.delete<{ Params: { id: string } }>('/voicemails/:id', async (req, reply) => {
        const { vm, tenantId, owner } = await mailboxOf(req)
        if (!owner || !VOICEMAIL_ID.test(req.params.id) || !(await vm.deleteMessage(owner, req.params.id).catch(unreachable))) throw noMessage()
        // Its transcription and the bot's notice too, at once when this Gateway writes the mailboxes (else at the event).
        void transcripts.deleted(tenantId, owner.userId, req.params.id).catch((err: unknown) => req.log.error({ err }, 'voicemail transcription not erased'))
        return reply.code(204).send()
      })

      // The recording and the supervision of the calls that have a channel at Wazo (step 11d, ADR 0029).
      supervision.routes(v1)

      const action = (name: string, run: (p: TelephonyProvider, id: string, body: { digits?: string; destination?: string }) => Promise<void>) =>
        v1.post<{ Params: { id: string }; Body: { digits?: string; destination?: string } | undefined }>(`/calls/:id/${name}`, async (req, reply) => {
          const { user, provider } = await who(req)
          // A call that is not the caller's looks exactly like a call that does not exist.
          if (!callOwners.get(req.params.id)?.has(ownerKey(user.tenantId, user.id))) throw Object.assign(new Error('Call not found'), { statusCode: 404 })
          await run(provider, req.params.id, req.body ?? {})
          return reply.code(204).send()
        })
      action('answer', (p, id) => p.answer(id))
      action('reject', (p, id) => p.hangup(id))
      action('hangup', (p, id) => p.hangup(id))
      action('hold', (p, id) => p.hold(id))
      action('resume', (p, id) => p.resume(id))
      action('transfer', (p, id, b) => p.transfer(id, b.destination ?? ''))
      action('dtmf', (p, id, b) => p.sendDTMF(id, b.digits ?? ''))


      // Phone access to a Meet room (dial-in PIN, dial-out). The owner is the first user who claims the room.
      // What LiveKit says when it refuses or does not answer stays in the log: the person is told the service is
      // unavailable (502, CONFERENCE_UNAVAILABLE), never LiveKit's words nor its status.
      const viaLiveKit = async <T>(run: () => Promise<T>): Promise<T> => {
        try {
          return await run()
        } catch (err) {
          if (!(err instanceof LiveKitError)) throw err
          app.log.error({ err: { message: err.message, status: err.status, code: err.twirpCode } }, 'LiveKit request failed')
          throw Object.assign(new Error('The meeting rooms are unavailable'), { statusCode: 502, code: 'CONFERENCE_UNAVAILABLE' })
        }
      }
      const bridgeFor = async (req: FastifyRequest) => {
        const identity = await authenticate(req)
        const user = await resolve(identity)
        const bridge = options.conference?.bridge(user.tenantId)
        if (!bridge) throw Object.assign(new Error('Conference bridge is not configured'), { statusCode: 501 })
        return { user, bridge, email: identity.email }
      }
      const meetRoomFor = async (email: string | undefined, by: { slug: string } | { id: string }): Promise<MeetRoom | null> => {
        if (!email) throw bad('Your account has no email: Meet cannot identify you')
        try {
          return await options.conference!.meet!.findRoom(email, by)
        } catch (err) {
          app.log.error({ err }, 'Meet request failed')
          throw Object.assign(new Error('Meet is unavailable'), { statusCode: 502 })
        }
      }
      const meetDialIn = (room: MeetRoom) => ({
        numbers: room.telephony?.enabled && room.telephony.phoneNumber ? [{ country: room.telephony.defaultCountry ?? '', e164: room.telephony.phoneNumber }] : [],
        meetingCode: room.slug,
        ...(room.telephony?.pinCode ? { pin: room.telephony.pinCode } : {})
      })
      // `closing`: only to close it. Without Meet, a room the Gateway did not name (claimed by its name before the
      // Gateway named them, maybe one of Meet's) looks like a missing one, except to be closed (second review n°6).
      // `reading`: the room of a call (step 8b) is read by everyone its room called at their extension, not only by its
      // owner (review 8b, n°2): whoever is in a conference sees who else is. Also whoever its call reached otherwise (a
      // member of a group, a forward's target, a direct number: second review 8b, n°4), told of that call by the SIP
      // server's events (callOwners, by the Call-ID LiveKit SIP gives each participant): rung by it, or answering it.
      const owned = async (req: FastifyRequest, meetingId: string, { closing = false, reading = false } = {}) => {
        if (!MEETING_ID.test(meetingId)) throw bad('invalid meeting id')
        const ctx = await bridgeFor(req)
        // Another tenant's room looks exactly like a missing one.
        const record = await store.getConference(meetingId, ctx.user.tenantId)
        if (!record) throw Object.assign(new Error('Meeting not found'), { statusCode: 404 })
        // The room of a call become a conference (step 8b) is the Gateway's, with or without Meet: never Meet's.
        const callRoom = CALL_ROOM.test(record.meetingId)
        if (!options.conference?.meet && !closing && !GATEWAY_ROOM.test(record.meetingId) && !callRoom) throw Object.assign(new Error('Meeting not found: without Meet, the Gateway names the rooms (POST /conferences with create)'), { statusCode: 404 })
        // The claim is not enough: Meet must still grant this user access to the room (membership can be revoked).
        // Checked first, so someone without access cannot tell that the room exists.
        let room: MeetRoom | null = null
        if (options.conference?.meet && !callRoom) {
          room = await meetRoomFor(ctx.email, { id: record.meetingId })
          if (!room) throw Object.assign(new Error('Room not found, or not accessible to you'), { statusCode: 404 })
        }
        let calls: ParticipantCall[] | undefined
        if (record.ownerUserId !== ctx.user.id) {
          let member = false
          if (reading && callRoom) {
            const me = ownerKey(ctx.user.tenantId, ctx.user.id)
            calls = await viaLiveKit(() => ctx.bridge.participantCalls(record.meetingId))
            member = calls.some(p => (!!ctx.user.extension && p.number === ctx.user.extension) || (!!p.callId && !!callOwners.get(p.callId)?.has(me)))
          }
          if (!member) throw Object.assign(new Error('Only the owner of the meeting can do this'), { statusCode: 403 })
        }
        return { ...ctx, record, room, calls }
      }
      /**
       * Whether a participant of a call's room is someone of the tenant other than its owner (second review 8b, n°4):
       * the SIP server told one of them of its call (rung by it, a member of a group or a forward's target among them),
       * or it was called at an extension of the tenant (the owner's own call, or a call whose events the Gateway lost
       * when it started again). Else from outside: a number of the public network (its events are the owner's, who
       * placed it), or a web participant.
       */
      const insider = async (record: { tenantId: string; ownerUserId: string }, p: ParticipantCall) => {
        const theirs = ownerKey(record.tenantId, record.ownerUserId)
        if ([...(p.callId ? (callOwners.get(p.callId) ?? []) : [])].some(k => k !== theirs && k.startsWith(`${record.tenantId}\u0000`))) return true
        return !!p.number && !!(await store.getMappingByExtension(record.tenantId, p.number))
      }
      /**
       * The room's rule with the PIN shown, made again if LiveKit lost it. A PIN shorter than PIN_DIGITS (a room opened
       * before the Gateway drew them from crypto: 6 digits of Math.random) is drawn again, its rule with it, the old one
       * removed (second review n°6). A room without a PIN (just opened, or its 6-digit one swept at start) gets one too.
       * One draw at a time per room in this process (the reads of a room at once wait for it), and of two Gateways the
       * first to write its PIN wins: the other deletes the rule it made and shows the winner's (third review n°5).
       * ensureDialIn then leaves the room the one rule of the PIN shown.
       */
      const drawing = new Map<string, Promise<string | undefined>>()
      const keepDialIn = async (bridge: LiveKitConferenceBridge, record: { meetingId: string; tenantId: string; pin?: string }) => {
        if (record.pin && record.pin.length >= PIN_DIGITS) return viaLiveKit(() => bridge.ensureDialIn(record.meetingId, record.pin!))
        let draw = drawing.get(record.meetingId)
        if (!draw) {
          const from = record.pin ?? null
          draw = (async () => {
            const dialIn = await viaLiveKit(() => bridge.createDialIn({ id: record.meetingId, tenantId: record.tenantId }))
            if (await store.replaceConferencePin(record.meetingId, from, dialIn.pin ?? null)) {
              await viaLiveKit(() => bridge.ensureDialIn(record.meetingId, dialIn.pin!))
              return dialIn.pin
            }
            await viaLiveKit(() => bridge.dropDialIn(record.meetingId, dialIn.pin!))
            const now = (await store.getConference(record.meetingId, record.tenantId))?.pin
            if (now) await viaLiveKit(() => bridge.ensureDialIn(record.meetingId, now))
            return now
          })().finally(() => drawing.delete(record.meetingId))
          drawing.set(record.meetingId, draw)
        }
        const pin = await draw
        if (pin) record.pin = pin
        else delete record.pin
      }
      const publicDialIn = (bridge: LiveKitConferenceBridge, record: { meetingId: string; pin?: string }) => ({
        numbers: bridge.dialInNumbers,
        meetingCode: record.meetingId,
        ...(record.pin ? { pin: record.pin } : {})
      })

      // Opens the phone panel of a room. With Meet configured the room comes from Meet (existing room by slug, or a
      // new one with `create`), and Meet decides who may see it. Without Meet, `create` has the Gateway name a new room
      // (`twake-` and 16 random hexadecimal characters, never a name someone else chose: a LiveKit shared with Meet has
      // Meet's rooms, which nobody may take over from here); `meetingId` reopens one of the person's own rooms only;
      // anything else is 400. A new room is CONFERENCE_LIMIT (429) past the rooms a person may open (second review n°4).
      // That limit is per process (each Gateway has its own, forgotten when it restarts); the rooms open at once are
      // bounded in the database, per person and per tenant (third review n°6): 429 CONFERENCE_LIMIT as well.
      const newRooms = options.conferenceLimiter ?? new RateLimiter(20, 3_600_000, Date.now, store, 'new-rooms')
      const tooManyRooms = { statusCode: 429, code: 'CONFERENCE_LIMIT', error: 'Too Many Requests', message: 'Too many rooms opened: wait a while' }
      const roomsPerPerson = options.conferenceCaps?.perPerson ?? 50
      const roomsPerTenant = options.conferenceCaps?.perTenant ?? 1000
      const mayOpen = async (tenantId: string, userId: string) =>
        (await newRooms.allow(ownerKey(tenantId, userId))) && (await store.countConferences(tenantId, userId)) < roomsPerPerson && (await store.countConferences(tenantId)) < roomsPerTenant
      v1.post<{ Body: { meetingId?: string; slug?: string; create?: boolean } }>('/conferences', async (req, reply) => {
        const { user, bridge, email } = await bridgeFor(req)
        const meet = options.conference?.meet
        let meetingId = req.body?.meetingId ?? ''
        let room: MeetRoom | null = null
        if (meet) {
          if (!email) throw bad('Your account has no email: Meet cannot identify you')
          if (req.body?.create) {
            if (!(await mayOpen(user.tenantId, user.id))) return reply.code(429).send(tooManyRooms)
            try {
              room = await meet.createRoom(email)
            } catch (err) {
              app.log.error({ err }, 'Meet request failed')
              throw Object.assign(new Error('Meet is unavailable'), { statusCode: 502 })
            }
          } else {
            if (!MEETING_ID.test(req.body?.slug ?? '')) throw bad('invalid room')
            room = await meetRoomFor(email, { slug: req.body.slug! })
            if (!room) throw Object.assign(new Error('Room not found, or not accessible to you'), { statusCode: 404 })
          }
          meetingId = room.id
        } else if (req.body?.meetingId !== undefined) {
          if (!MEETING_ID.test(meetingId)) throw bad('invalid meeting id')
          const mine = await store.getConference(meetingId, user.tenantId)
          // Another tenant's room, or a name the Gateway never gave, looks exactly like a missing one.
          if (!mine || !GATEWAY_ROOM.test(meetingId)) throw Object.assign(new Error('Meeting not found: without Meet, the Gateway names the rooms (POST /conferences with create)'), { statusCode: 404 })
        } else if (req.body?.create === true) {
          if (!(await mayOpen(user.tenantId, user.id))) return reply.code(429).send(tooManyRooms)
          meetingId = `twake-${randomBytes(8).toString('hex')}`
        } else throw bad('Which room: meetingId to reopen one of yours, or create for a new one')

        const record = await store.claimConference({ tenantId: user.tenantId, meetingId, ownerUserId: user.id, createdAt: new Date().toISOString() })
        if (record.tenantId !== user.tenantId || record.ownerUserId !== user.id) throw Object.assign(new Error('Meeting already managed by someone else'), { statusCode: 409 })
        if (room) return reply.code(201).send({ meetingId, slug: room.slug, ...(room.url ? { url: room.url } : {}), dialIn: meetDialIn(room) })
        await keepDialIn(bridge, record)
        return reply.code(201).send({ meetingId, dialIn: publicDialIn(bridge, record) })
      })

      const roomReads = options.conferenceReadLimiter ?? new RateLimiter(60, 60_000, Date.now, store, 'room-reads')
      v1.get<{ Params: { id: string } }>('/conferences/:id', async (req, reply) => {
        const { bridge, record, room, user, calls } = await owned(req, req.params.id, { reading: true })
        if (!(await roomReads.allow(ownerKey(user.tenantId, user.id)))) return reply.code(429).send({ statusCode: 429, code: 'CONFERENCE_READ_LIMIT', error: 'Too Many Requests', message: 'Too many reads of your rooms: wait a minute' })
        if (room) {
          // The PIN and number are Meet's, read back each time so a rotation shows up here.
          return { meetingId: record.meetingId, slug: room.slug, ...(room.url ? { url: room.url } : {}), dialIn: meetDialIn(room), participants: await viaLiveKit(() => bridge.listParticipants(record.meetingId)) }
        }
        // A call's room (step 8b): nobody dials into it, no PIN. The number of someone from outside (the public network)
        // is its owner's to see whole, who called it; masked for the others in it (second review 8b, n°6).
        if (CALL_ROOM.test(record.meetingId)) {
          // X-Twake-Call: the Call-ID of the reader's own call in it (a header, not in the URL proxies log), whose
          // participant is marked (`you`): their panel tells who came after them. It decides nothing here, and says
          // nothing to whoever does not have that Call-ID already. One value, of 256 characters at most, else none.
          const header = req.headers['x-twake-call']
          const you = typeof header === 'string' && header.length <= 256 ? header : undefined
          const participants = await viaLiveKit(() => bridge.listParticipants(record.meetingId, you ? { you } : {}))
          if (!calls) return { meetingId: record.meetingId, participants }
          // Shown whole only when proved of the tenant by the read of the calls: one come in since is masked too (third
          // review 8b, n°2). Its id carries no number (an identity drawn at random, conference-livekit).
          const inside = new Set<string>()
          for (const p of calls) if (await insider(record, p)) inside.add(p.id)
          return {
            meetingId: record.meetingId,
            participants: participants.map(p => (!inside.has(p.id) && p.number ? { ...p, number: maskNumber(p.number), ...(p.displayName ? { displayName: maskNumber(p.number) } : {}) } : p))
          }
        }
        // The PIN shown lets in: the room's rule is made again if LiveKit lost it.
        await keepDialIn(bridge, record)
        return { meetingId: record.meetingId, dialIn: publicDialIn(bridge, record), participants: await viaLiveKit(() => bridge.listParticipants(record.meetingId)) }
      })

      v1.delete<{ Params: { id: string } }>('/conferences/:id', async (req, reply) => {
        const { bridge, record } = await owned(req, req.params.id, { closing: true })
        // A call's room (step 8b) ends for everyone in it: closing it is "Terminer pour tous". Meet owns its dial-in
        // rules: only a Gateway-managed rule is removed here.
        if (CALL_ROOM.test(record.meetingId)) await viaLiveKit(() => bridge.deleteRoom(record.meetingId))
        else if (!options.conference?.meet) await viaLiveKit(() => bridge.removeDialIn(record.meetingId))
        await store.deleteConference(record.meetingId)
        return reply.code(204).send()
      })

      // The room calls a number at the owner's name (step 8, ADR 0018): their extension, which the SIP server treats as
      // a call from their phone (rights, caps, the direct number presented), once the SIP server granted that very call
      // (grantRoomCall: LiveKit's word alone makes no call anyone's). Answered once the call is (201), or with the SIP
      // status of the failure (409, DIAL_FAILED: `sipStatus`, `sipReason`; 480 when nobody answered); LiveKit refusing
      // or not answering is 502 (CONFERENCE_UNAVAILABLE). DIAL_OUT_LIMIT (429) past the calls a person's rooms may place.
      // The call that took the grant must be the Gateway's own, and LiveKit's trunk must still go to the SIP server
      // (review 8b, n°3): otherwise 502, CALL_DIVERTED, the call ended and the administrators told (callDiverted).
      const dialOuts = options.dialOutLimiter ?? new RateLimiter(10, 60_000, Date.now, store, 'dial-out')
      const tooManyDialOuts = { statusCode: 429, code: 'DIAL_OUT_LIMIT', error: 'Too Many Requests', message: 'Too many calls placed by your rooms: wait a minute' }
      const divertedReply = { statusCode: 502, code: 'CALL_DIVERTED', error: 'Bad Gateway', message: "A room's call did not go where it was sent: the administrators are told" }
      /**
       * For the administrators (alert `meet`, `param` call-diverted or trunk-changed): kept and logged, as the SIP
       * server's. Its repeats for the same extension count in one alert (the store's alertKey, ALERT_DEDUP_MS).
       */
      const roomAlert = async (tenantId: string, param: 'call-diverted' | 'trunk-changed', extension: string, number?: string) => {
        app.log.error({ tenantId, alert: { kind: 'meet', param, ...(pseudonym ? { ext: pseudonym(tenantId, extension) } : {}) } }, `telephony alert: meet ${param}`)
        await store.addAlert({ tenantId, at: new Date().toISOString(), alert: { kind: 'meet', param, extension, ...(number ? { number } : {}) } }).catch(err => app.log.error({ err, tenantId }, 'could not record the alert'))
      }
      /**
       * Whether LiveKit's outbound trunk still sends the rooms' calls to the SIP server (review 8b, n°3): someone with a
       * key of LiveKit could point it at a server of theirs, which would receive the grant with the call. Written back
       * then, and this call is not placed (the administrators are told).
       */
      const trunkIntact = async (bridge: LiveKitConferenceBridge, tenantId: string, extension: string) => {
        if (await viaLiveKit(() => bridge.outboundIntact())) return true
        await roomAlert(tenantId, 'trunk-changed', extension)
        return false
      }
      /**
       * Settles the grant of a room's call once LiveKit answered, whatever it answered (review 8b, n°3; second review,
       * n°1): withdrawn first if no call took it (only then: nothing can take it after), then the call that took it read
       * from the SIP server, which keeps its From tag, the id LiveKit SIP gives its call (`placed.sipCallId`). Diverted
       * (true: that call ended at the SIP server, the administrators told) when another call took it (replayed from
       * someone else's room), or when LiveKit placed a call that took none. When LiveKit's call failed (`placed`
       * undefined), the call that took the grant is ended wherever it is, and is a diversion only if it was answered
       * (third review 8b, n°1): whoever replayed the grant, then refused the Gateway's call (486). One still ringing is
       * ended quietly: LiveKit's own, given up at its ringing delay (it cancels and says so at once, the 487s still on
       * their way), or a replayed one nobody answered yet; the failure is a failure. A provider that cannot say (no
       * `taken`) is taken at its word. Read twice (third review 8b, n°4): a grant that still cannot be read is told,
       * whatever LiveKit said; an SIP server that cannot end the call nor say what it was leaves a failure a failure
       * (logged), and after a success the diversion is told all the same.
       */
      const settle = async (provider: TelephonyProvider, tenantId: string, grant: RoomCallGrantToken, placed: DialedParticipant | undefined, extension: string, number: string) => {
        const withdraw = () => grant.revoke().catch((err: unknown) => app.log.warn({ err }, 'the grant of a room call not withdrawn'))
        if (!grant.taken) {
          // Nothing to read: withdrawn when the call failed, as it was before.
          if (!placed) await withdraw()
          return false
        }
        await withdraw()
        const read = grant.taken.bind(grant)
        let taken: { tag: string; callId: string } | undefined
        try {
          taken = await read().catch(() => read())
        } catch (err) {
          app.log.error({ err, tenantId }, 'the call that took the grant of a room call could not be read: told')
          await roomAlert(tenantId, 'call-diverted', extension, number)
          return true
        }
        if (!taken) {
          if (!placed) return false
          await roomAlert(tenantId, 'call-diverted', extension, number)
          return true
        }
        if (placed?.sipCallId && taken.tag === placed.sipCallId) return false
        const { callId } = taken
        const endRoomCall = provider.endRoomCall?.bind(provider)
        const ended = endRoomCall
          ? await endRoomCall(callId)
              .catch(() => endRoomCall(callId))
              .catch((err: unknown) => {
                app.log.error({ err, tenantId }, 'the call that took the grant of a room call not ended at the SIP server, nor said')
                return 'unknown' as const
              })
          : ('unknown' as const)
        if (!placed) return ended === 'answered' ? (await roomAlert(tenantId, 'call-diverted', extension, number), true) : false
        await roomAlert(tenantId, 'call-diverted', extension, number)
        return true
      }
      /** What is shown of a participant a room called: never the id of the call at LiveKit. */
      const shown = ({ sipCallId: _, ...participant }: DialedParticipant) => participant
      v1.post<{ Params: { id: string }; Body: { number?: string } }>('/conferences/:id/participants', async (req, reply) => {
        const { bridge, record, user } = await owned(req, req.params.id)
        // Nobody is added to a room that is going to Meet: they would be left behind (step 8d).
        if (CALL_ROOM.test(record.meetingId) && ((await store.getVisio(record.meetingId, user.tenantId))?.state ?? 'left') !== 'left') return reply.code(409).send({ statusCode: 409, code: 'VISIO_IN_PROGRESS', error: 'Conflict', message: 'The conference is going to video: nobody is added to the old room' })
        if (!user.extension) throw Object.assign(new Error('You hold no extension: a room calls at the name of whoever asks'), { statusCode: 403, code: 'NO_EXTENSION' })
        const number = (req.body?.number ?? '').trim()
        if (!/^\+?[0-9*#]{2,20}$/.test(number)) throw bad('Invalid phone number')
        const provider = registry.serves(user.tenantId) ? registry.forTenant(user.tenantId) : undefined
        if (!provider?.grantRoomCall) throw Object.assign(new Error('The SIP server cannot let a room call'), { statusCode: 501 })
        if (!(await dialOuts.allow(ownerKey(user.tenantId, user.id)))) return reply.code(429).send(tooManyDialOuts)
        if (!(await trunkIntact(bridge, user.tenantId, user.extension))) return reply.code(502).send(divertedReply)
        // A conference's room (step 8b) is named to the phone it calls: whoever answers sees who is in it (review 8b, n°2).
        const grant = await provider.grantRoomCall({ extension: user.extension, number, ...(CALL_ROOM.test(record.meetingId) ? { room: record.meetingId } : {}) })
        let participant: DialedParticipant
        try {
          participant = await viaLiveKit(() => bridge.dialParticipant(record.meetingId, number, { from: user.extension, grant: grant.token }))
        } catch (err) {
          // Failed, or LiveKit did not say: the grant is settled all the same (second review 8b, n°1).
          if (await settle(provider, user.tenantId, grant, undefined, user.extension, number)) return reply.code(502).send(divertedReply)
          const failed = err as Error & { code?: string; sipStatus?: number; sipReason?: string }
          if (failed.code !== 'DIAL_FAILED') throw err
          return reply.code(409).send({ statusCode: 409, code: 'DIAL_FAILED', error: 'Conflict', message: failed.message, sipStatus: failed.sipStatus, sipReason: failed.sipReason })
        }
        if (await settle(provider, user.tenantId, grant, participant, user.extension, number)) {
          await viaLiveKit(() => bridge.disconnectParticipant(participant.id)).catch((err: unknown) => app.log.warn({ err }, 'the participant of a diverted call not removed'))
          return reply.code(502).send(divertedReply)
        }
        return reply.code(201).send(shown(participant))
      })

      const participantAction = (method: 'delete' | 'post', path: string, run: (b: LiveKitConferenceBridge, pid: string) => Promise<void>) =>
        v1[method]<{ Params: { id: string; pid: string } }>(`/conferences/:id/participants/:pid${path}`, async (req, reply) => {
          const { bridge, record } = await owned(req, req.params.id)
          // The participant id embeds its room: refuse ids of another room so an owner cannot reach foreign rooms.
          if (splitParticipantId(req.params.pid).room !== record.meetingId) throw bad('participant does not belong to this meeting')
          await viaLiveKit(() => run(bridge, req.params.pid))
          return reply.code(204).send()
        })
      participantAction('delete', '', (b, pid) => b.disconnectParticipant(pid))
      participantAction('post', '/mute', (b, pid) => b.muteParticipant(pid))

      // « Ajouter un participant » (step 8b, ADR 0019): the person's call `id`, answered, between two extensions,
      // becomes a conference in a room of its own (CALL_ROOM: no PIN, nobody dials into it). The room calls the person
      // first (`join`, the token their window drew: only that window answers, at once), then the other party in the
      // place of the call (Replaces, the dialog as OpenSIPS holds it, never as a browser says it: their phone answers at
      // once and ends the call, and the person's window with it). Each call through the SIP server's grant, at the
      // person's name (route[meet_source]), to those two extensions' phones and nowhere else. The third participant is
      // then called as any other (POST /conferences/:id/participants). A call with the public network or a room is
      // CONFERENCE_EXTERNAL (409: nothing can take its place, the platform has no B2BUA); one not answered (or over),
      // CALL_NOT_ANSWERED (409). A room's call that fails is DIAL_FAILED (409), and nothing of the conference stays: the
      // room ends, the person's window takes the call back. The rooms of the person's calls LiveKit ended go first.
      const closeEndedCallRooms = async (bridge: LiveKitConferenceBridge, tenantId: string, userId: string) => {
        // A room just made may not be in LiveKit yet (its first call rings): a minute's grace.
        const mine = (await store.listConferences(tenantId, userId)).filter(r => CALL_ROOM.test(r.meetingId) && Date.now() - Date.parse(r.createdAt) > 60_000)
        // The rooms of Meet of the passages (step 8d) count among the person's rooms too: those LiveKit has no more go, with their record.
        const passages = (await store.listVisios(tenantId, userId)).filter(v => v.state !== 'running' && Date.now() - Date.parse(v.createdAt) > 60_000)
        if (!mine.length && !passages.length) return
        const open = await viaLiveKit(() => bridge.openRooms([...mine.map(r => r.meetingId), ...passages.map(v => v.meetRoom)]))
        for (const r of mine) if (!open.has(r.meetingId)) await store.deleteConference(r.meetingId)
        for (const v of passages) {
          if (open.has(v.meetRoom)) continue
          await store.deleteConference(v.meetRoom)
          if (!(await store.getConference(v.oldRoom, tenantId))) await store.deleteVisio(v.oldRoom)
          else await store.setVisioState(v.oldRoom, 'left')
        }
      }
      // One conference at a time per call (review 8b, n°6): both parties asking at once would have two rooms take the
      // same dialog. In this process (a Gateway behind another one asked at the same instant is not seen).
      const making = new Set<string>()
      v1.post<{ Params: { id: string }; Body: { join?: unknown } | undefined }>('/calls/:id/conference', async (req, reply) => {
        const { user, bridge } = await bridgeFor(req)
        // A call that is not the person's looks exactly like a call that does not exist.
        if (!callOwners.get(req.params.id)?.has(ownerKey(user.tenantId, user.id))) throw Object.assign(new Error('Call not found'), { statusCode: 404 })
        const join = req.body?.join
        if (typeof join !== 'string' || !/^[0-9a-f]{32}$/.test(join)) throw bad('join: the 32 hexadecimal characters the window drew')
        const me = user.extension
        if (!me) throw Object.assign(new Error('You hold no extension: a room calls at the name of whoever asks'), { statusCode: 403, code: 'NO_EXTENSION' })
        const provider = registry.serves(user.tenantId) ? registry.forTenant(user.tenantId) : undefined
        if (!provider?.grantRoomCall || !provider.callBetweenExtensions) throw Object.assign(new Error('The SIP server cannot make a conference of a call'), { statusCode: 501 })
        const lock = `${user.tenantId}\n${req.params.id}`
        if (making.has(lock)) return reply.code(409).send({ statusCode: 409, code: 'CONFERENCE_IN_PROGRESS', error: 'Conflict', message: 'A conference is already being made of this call' })
        making.add(lock)
        try {
          return await makeConference(req.params.id, join, user, me, provider, bridge, reply)
        } finally {
          making.delete(lock)
        }
      })
      const makeConference = async (callId: string, join: string, user: User, me: string, provider: TelephonyProvider, bridge: LiveKitConferenceBridge, reply: FastifyReply) => {
        const parties = await provider.callBetweenExtensions!(callId)
        if (parties === 'external') return reply.code(409).send({ statusCode: 409, code: 'CONFERENCE_EXTERNAL', error: 'Conflict', message: 'A call with a room, an emergency number or a number that is hidden cannot become a conference' })
        // With the public network (step 8c, ADR 0025): nothing can take the operator's place in its dialog, so the room
        // calls the same number again, through the same grant and the same checks as any call of the person's
        // (POST /conferences/:id/participants), and the window ends the call it replaces once that one answers.
        const notAnswered = () => reply.code(409).send({ statusCode: 409, code: 'CALL_NOT_ANSWERED', error: 'Conflict', message: 'The call is not in progress' })
        if (!parties) return notAnswered()
        const operator = 'number' in parties
        let other: string
        let leg: { replaces: string } | Record<string, never> = {}
        if (operator) {
          if (parties.extension !== me) return notAnswered()
          other = parties.number
        } else {
          if (parties.caller !== me && parties.callee !== me) return notAnswered()
          const placed = parties.caller === me
          other = placed ? parties.callee : parties.caller
          // The dialog as the other party's phone has it (RFC 3891): its own tag (To), then the person's (From). A dialog
          // a Replaces header cannot name as it is (a phone's Call-ID of other characters) is said before anything begins
          // (review 8b, n°15).
          const replaces = `${parties.callId};to-tag=${placed ? parties.calleeTag : parties.callerTag};from-tag=${placed ? parties.callerTag : parties.calleeTag}`
          if (!REPLACES.test(replaces)) return reply.code(409).send({ statusCode: 409, code: 'CONFERENCE_UNSUPPORTED', error: 'Conflict', message: 'This call cannot be taken over by a room' })
          leg = { replaces }
        }
        await closeEndedCallRooms(bridge, user.tenantId, user.id)
        // Two calls of a room (review 8b, n°16), counted before a room is: refused, nothing of either is used.
        if (!(await dialOuts.allow(ownerKey(user.tenantId, user.id), 2))) return reply.code(429).send(tooManyDialOuts)
        if (!(await mayOpen(user.tenantId, user.id))) return reply.code(429).send(tooManyRooms)
        const meetingId = `twake-call-${randomBytes(8).toString('hex')}`
        await store.claimConference({ tenantId: user.tenantId, meetingId, ownerUserId: user.id, ...(operator ? { originCall: callId } : {}), createdAt: new Date().toISOString() })
        const divertedCall = () => Object.assign(new Error('A call of the room was diverted'), { code: 'CALL_DIVERTED' })
        // LiveKit's trunk read again before each grant (second review 8b, n°1): changed between the two calls, the
        // second is not placed.
        const place = async (number: string, conference: { join: string } | { replaces: string } | Record<string, never>) => {
          if (!(await trunkIntact(bridge, user.tenantId, me))) throw divertedCall()
          const grant = await provider.grantRoomCall!({ extension: me, number, room: meetingId, ...conference })
          let participant: DialedParticipant
          try {
            participant = await viaLiveKit(() => bridge.dialParticipant(meetingId, number, { from: me, grant: grant.token }))
          } catch (err) {
            if (await settle(provider, user.tenantId, grant, undefined, me, number)) throw divertedCall()
            throw err
          }
          if (await settle(provider, user.tenantId, grant, participant, me, number)) throw divertedCall()
          return participant
        }
        // The call a conference is made of is read once more just before the room calls its far end (step 8c): its far end
        // hung up meanwhile, and the room would call them again at the person's name. Once the callback is rung, the original
        // call ending is no failure (the correspondent answers the callback: the best case), so it is not read again.
        const sameCall = async () => {
          const now = await provider.callBetweenExtensions!(callId).catch(() => 'unknown' as const)
          return now === 'unknown' || (!!now && now !== 'external' && 'number' in now && now.extension === me && now.number === other)
        }
        const endedMeanwhile = () => Object.assign(new Error('The call is over'), { code: 'ORIGIN_ENDED' })
        try {
          const own = await place(me, { join })
          // The person left the room before the other party comes in (hung up while it began, review 8b, n°8): nobody
          // else's call is taken over.
          if (!(await viaLiveKit(() => bridge.listParticipants(meetingId))).some(p => p.id === own.id))
            throw Object.assign(new Error('You left the room before the conference began'), { code: 'CONFERENCE_ABANDONED' })
          if (operator && !(await sameCall())) throw endedMeanwhile()
          const theirs = await place(other, leg)
          watchOwner(bridge, { tenantId: user.tenantId, meetingId, ownerUserId: user.id })
          if (!operator) return reply.code(201).send({ meetingId, participants: [shown(own), shown(theirs)] })
          // The original call stays, quiet in the window, until the person confirms they hear their correspondent in the
          // room (ADR 0025): a mailbox of the operator may have answered the callback, and it is never hung up for it.
          return reply.code(201).send({ meetingId, participants: [shown(own), shown(theirs)], awaiting: other })
        } catch (err) {
          // Ending the room also ends a call of it still ringing: LiveKit SIP stops dialing once its participant is gone
          // from the room (CANCEL; review 8b, n°13, read in LiveKit SIP v1.17.0).
          await viaLiveKit(() => bridge.deleteRoom(meetingId)).catch((e: unknown) => app.log.warn({ err: e }, 'the room of a conference that did not begin was not ended'))
          await store.deleteConference(meetingId)
          const failed = err as Error & { code?: string; sipStatus?: number; sipReason?: string }
          if (failed.code === 'ORIGIN_ENDED') return notAnswered()
          if (failed.code === 'CALL_DIVERTED') return reply.code(502).send(divertedReply)
          if (failed.code === 'CONFERENCE_ABANDONED') return reply.code(409).send({ statusCode: 409, code: 'CONFERENCE_ABANDONED', error: 'Conflict', message: failed.message })
          if (failed.code !== 'DIAL_FAILED') throw err
          return reply.code(409).send({ statusCode: 409, code: 'DIAL_FAILED', error: 'Conflict', message: failed.message, sipStatus: failed.sipStatus, sipReason: failed.sipReason })
        }
      }

      // « Passer en conférence » et « Annuler » (step 8c, ADR 0025). The room's record keeps the call it is made of
      // (`originCall`, written when the room is made) and what the person chose (`decision`, set once, by every Gateway):
      // the first choice stands, the other is refused, the same one replayed succeeds. Confirming is « end the original
      // call if it is still there »: it is over already when its correspondent hung up to take the callback (the best
      // case), which is success. Every check comes before the choice is written: a confirmation that cannot be carried
      // out leaves the person free to give up. Cancelling ends the room; refused once confirmed.
      const awaitingRoom = (record: { meetingId: string; originCall?: string }) => {
        if (!CALL_ROOM.test(record.meetingId) || !record.originCall) throw Object.assign(new Error('Nothing waits for your choice: this conference is not made of a call with the operator'), { statusCode: 409, code: 'CONFERENCE_NOT_AWAITING' })
        return record.originCall
      }
      v1.post<{ Params: { id: string } }>('/conferences/:id/confirm', async (req, reply) => {
        const { user, record } = await owned(req, req.params.id)
        const call = awaitingRoom(record)
        if (record.decision === 'cancelled') return reply.code(409).send({ statusCode: 409, code: 'CONFERENCE_CANCELLED', error: 'Conflict', message: 'The conference was given up' })
        const provider = registry.serves(user.tenantId) ? registry.forTenant(user.tenantId) : undefined
        if (!provider?.endRoomCall || !provider.callBetweenExtensions) throw Object.assign(new Error('The SIP server cannot end a call'), { statusCode: 501 })
        // Only the person's own call with the operator is ended; one that is over already is nothing to end.
        const parties = await provider.callBetweenExtensions(call)
        if (parties && (parties === 'external' || !('number' in parties) || parties.extension !== user.extension)) throw bad('The call this conference is made of is not your call with the operator')
        if ((await store.decideConference(record.meetingId, 'confirmed')) !== 'confirmed') return reply.code(409).send({ statusCode: 409, code: 'CONFERENCE_CANCELLED', error: 'Conflict', message: 'The conference was given up' })
        if (parties) await provider.endRoomCall(call)
        return reply.code(204).send()
      })
      v1.post<{ Params: { id: string } }>('/conferences/:id/cancel', async (req, reply) => {
        const { bridge, record } = await owned(req, req.params.id, { closing: true })
        awaitingRoom(record)
        if ((await store.decideConference(record.meetingId, 'cancelled')) !== 'cancelled') return reply.code(409).send({ statusCode: 409, code: 'CONFERENCE_CONFIRMED', error: 'Conflict', message: 'The conference is confirmed: the original call is gone' })
        await viaLiveKit(() => bridge.deleteRoom(record.meetingId))
        await store.deleteConference(record.meetingId)
        return reply.code(204).send()
      })

      // « Passer en visio » (step 8d, ADR 0026): the conference of a call goes to a room of Meet, opened for the person (its
      // access the most closed Meet gives: restricted). No call moves between rooms (LiveKit's own does not): each person
      // on the phone is called again from Meet's room, at the person's name, through the grant and the checks of any call
      // of a room: the phone of an extension in the place of its call (Replaces, as in step 8b: no ringing, nothing is
      // hung up until its new call is through), a number of the public network by a new call (as in step 8c). The passage
      // is a record (`visios`) every Gateway reads, not a request that lasts: POST answers at once (202) with the link of
      // Meet's room and the calls go on behind it, one person at a time, each read again just before its call; GET gives
      // the state, wherever the window reads it from. A second POST for the same room gives the same passage, never a
      // second room of Meet. Whoever cannot be called again, or is added meanwhile, stays in the old room, and the person's
      // own call with it: the old room is ended only when no one is left in it (visio/leave).
      const goingVisio = new Set<string>()
      const visioRuns = new Set<string>()
      const VISIO_NUMBER = /^\+[0-9]{6,15}$/
      const visioView = (v: VisioRecord) => ({ meetingId: v.meetRoom, slug: v.slug, ...(v.url ? { url: v.url } : {}), state: v.state, people: v.people.map(p => ({ number: p.number, kind: p.kind, status: p.status, ...(p.reason ? { reason: p.reason } : {}) })) })
      const meetGraceMs = options.visioGraceMs ?? 120_000
      /**
       * Ends Meet's room of a passage when nobody of the organisation and no browser is in it any more and someone from
       * outside is (ADR 0026, as the owner's guard of ADR 0019 for a call's room): those calls go at the owner's name and on
       * their caps. Not before meetGraceMs after the passage (the person's browser is joining). Whether it ended.
       */
      const endMeetIfAbandoned = async (bridge: LiveKitConferenceBridge, v: VisioRecord) => {
        if (Date.now() - Date.parse(v.createdAt) < meetGraceMs) return false
        const now = await viaLiveKit(() => bridge.participantCalls(v.meetRoom))
        let member = false
        let outsider = false
        for (const p of now) {
          if (p.number === '' || (await insider({ tenantId: v.tenantId, ownerUserId: v.ownerUserId }, p))) member = true
          else outsider = true
        }
        if (!outsider || member) return false
        app.log.info({ tenantId: v.tenantId }, 'nobody of the organisation is left in the room of Meet of a passage with someone from outside: the room ends')
        await viaLiveKit(() => bridge.deleteRoom(v.meetRoom))
        await store.deleteConference(v.meetRoom)
        await store.setVisioState(v.oldRoom, 'left')
        return true
      }
      const watchMeet = (bridge: LiveKitConferenceBridge, oldRoom: string, tenantId: string) => {
        let busy = false
        const timer = setInterval(() => {
          if (busy) return
          busy = true
          void (async () => {
            const v = await store.getVisio(oldRoom, tenantId)
            if (closing || !v || v.state === 'left' || !(await viaLiveKit(() => bridge.openRooms([v.meetRoom]))).has(v.meetRoom)) return clearInterval(timer)
            if (await endMeetIfAbandoned(bridge, v)) clearInterval(timer)
          })()
            .catch((err: unknown) => app.log.warn({ err }, "the room of Meet of a passage not looked at"))
            .finally(() => (busy = false))
        }, ownerCheckMs)
        timer.unref()
      }
      const runVisio = (bridge: LiveKitConferenceBridge, provider: TelephonyProvider, ctx: { tenantId: string; userId: string; me: string }, oldRoom: string) => {
        visioRuns.add(oldRoom)
        const { tenantId, me } = ctx
        const run = async () => {
          const first = await store.getVisio(oldRoom, tenantId)
          if (!first) return
          // A call a process that ended left half made: not made again (it may have gone through).
          for (const p of first.people) if (p.status === 'calling') await store.moveVisioPerson(oldRoom, p.key, 'calling', 'failed', { reason: 'interrupted' })
          const halt = async () => {
            await store.setVisioState(oldRoom, 'halted')
            const v = await store.getVisio(oldRoom, tenantId)
            for (const p of v?.people ?? []) {
              if (p.status === 'pending') await store.moveVisioPerson(oldRoom, p.key, 'pending', 'failed', { reason: 'halted' })
              // The ones called again by a new call go back to the old room: their Meet call ends, their old one never did.
              if (p.status === 'called' && p.newId) {
                await viaLiveKit(() => bridge.disconnectParticipant(p.newId!)).catch(() => undefined)
                await store.moveVisioPerson(oldRoom, p.key, 'called', 'failed', { reason: 'returned' })
              }
            }
          }
          for (const person of first.people) {
            const v = await store.getVisio(oldRoom, tenantId)
            if (!v || v.state !== 'running') return
            if (!(await store.moveVisioPerson(oldRoom, person.key, 'pending', 'calling'))) continue
            const fail = (reason: string) => store.moveVisioPerson(oldRoom, person.key, 'calling', 'failed', { reason })
            if (person.kind === 'other') {
              await fail('unsupported')
              continue
            }
            // The old room, read again just before: gone (left, removed) is not called again.
            let now: ParticipantCall | undefined
            try {
              now = (await viaLiveKit(() => bridge.participantCalls(v.oldRoom))).find(p => p.id === person.key)
            } catch {
              await fail('unreachable')
              continue
            }
            if (!now) {
              await store.moveVisioPerson(oldRoom, person.key, 'calling', 'gone')
              continue
            }
            try {
              let replaces: string | undefined
              if (person.kind === 'extension') {
                // Their call from the old room, as the SIP server holds it: placed at the name of this person, answered by this phone.
                const parties = now.callId ? await provider.roomCallParties!(now.callId) : undefined
                if (!parties || parties.caller !== me || parties.callee !== person.number) throw Object.assign(new Error('call not found'), { code: 'NOT_FOUND' })
                replaces = `${parties.callId};to-tag=${parties.calleeTag};from-tag=${parties.callerTag}`
                if (!REPLACES.test(replaces)) throw Object.assign(new Error('call cannot be replaced'), { code: 'NOT_FOUND' })
              }
              if (!(await trunkIntact(bridge, tenantId, me))) throw Object.assign(new Error('diverted'), { code: 'CALL_DIVERTED' })
              const grant = await provider.grantRoomCall!({ extension: me, number: person.number, ...(replaces ? { replaces } : {}) })
              let participant: DialedParticipant
              try {
                participant = await viaLiveKit(() => bridge.dialParticipant(v.meetRoom, person.number, { from: me, grant: grant.token }))
              } catch (err) {
                if (await settle(provider, tenantId, grant, undefined, me, person.number)) throw Object.assign(new Error('diverted'), { code: 'CALL_DIVERTED' })
                throw err
              }
              if (await settle(provider, tenantId, grant, participant, me, person.number)) {
                await viaLiveKit(() => bridge.disconnectParticipant(participant.id)).catch(() => undefined)
                throw Object.assign(new Error('diverted'), { code: 'CALL_DIVERTED' })
              }
              await store.moveVisioPerson(oldRoom, person.key, 'calling', replaces ? 'swapped' : 'called', { newId: participant.id })
            } catch (err) {
              const failed = err as Error & { code?: string; sipStatus?: number }
              if (failed.code === 'CALL_DIVERTED') {
                await fail('diverted')
                await halt()
                return
              }
              app.log.warn({ err }, 'a participant was not called again from the room of Meet')
              await fail(failed.sipStatus ? `sip ${failed.sipStatus}` : (failed.code ?? 'failed'))
            }
          }
          // Everyone still there was called in the place of their call: nothing waits, the person's own call goes too (their
          // voice passes by the video). Otherwise it waits for their word (visio/leave).
          const done = await store.getVisio(oldRoom, tenantId)
          if (!done || done.state !== 'running') return
          await store.setVisioState(oldRoom, 'done')
          const fresh = (await store.getVisio(oldRoom, tenantId))!
          if (fresh.people.every(p => p.status === 'swapped' || p.status === 'gone'))
            for (const p of await viaLiveKit(() => bridge.participantCalls(oldRoom)).catch(() => [])) if (p.number === me) await viaLiveKit(() => bridge.disconnectParticipant(p.id)).catch(() => undefined)
          watchMeet(bridge, oldRoom, tenantId)
        }
        void run()
          .catch(async (err: unknown) => {
            app.log.error({ err }, 'a passage to the room of Meet failed')
            await store.setVisioState(oldRoom, 'halted').catch(() => undefined)
          })
          .finally(() => visioRuns.delete(oldRoom))
      }
      v1.post<{ Params: { id: string } }>('/conferences/:id/visio', async (req, reply) => {
        const { user, bridge, record, email } = await owned(req, req.params.id)
        const meet = options.conference?.meet
        if (!meet) return reply.code(501).send({ statusCode: 501, code: 'VISIO_UNAVAILABLE', error: 'Not Implemented', message: 'Meet is not configured: there is no room to open' })
        if (!CALL_ROOM.test(record.meetingId)) throw bad('Only the room of a call becomes a video conference')
        if (record.originCall && !record.decision) return reply.code(409).send({ statusCode: 409, code: 'CONFERENCE_AWAITING', error: 'Conflict', message: 'Confirm or give up the call with the operator first' })
        if (!email) throw bad('Your account has no email: Meet cannot identify you')
        const me = user.extension
        if (!me) throw Object.assign(new Error('You hold no extension: a room calls at the name of whoever asks'), { statusCode: 403, code: 'NO_EXTENSION' })
        const provider = registry.serves(user.tenantId) ? registry.forTenant(user.tenantId) : undefined
        if (!provider?.grantRoomCall || !provider.roomCallParties) throw Object.assign(new Error('The SIP server cannot let a room call'), { statusCode: 501 })
        if (goingVisio.has(record.meetingId)) return reply.code(409).send({ statusCode: 409, code: 'VISIO_IN_PROGRESS', error: 'Conflict', message: 'The conference is already going to video' })
        goingVisio.add(record.meetingId)
        try {
          let visio = await store.getVisio(record.meetingId, user.tenantId)
          if (!visio) {
            const inside = await viaLiveKit(() => bridge.participantCalls(record.meetingId))
            const people: Omit<VisioPerson, 'status'>[] = []
            for (const p of inside.filter(p => p.number !== me)) {
              const kind = p.number && (await store.getMappingByExtension(user.tenantId, p.number)) ? 'extension' : VISIO_NUMBER.test(p.number) ? 'number' : 'other'
              people.push({ key: p.id, number: p.number, kind })
            }
            if (!(await dialOuts.allow(ownerKey(user.tenantId, user.id), Math.max(people.filter(p => p.kind !== 'other').length, 1)))) return reply.code(429).send(tooManyDialOuts)
            if (!(await mayOpen(user.tenantId, user.id))) return reply.code(429).send(tooManyRooms)
            let room: MeetRoom
            try {
              room = await meet.createRoom(email, { accessLevel: 'restricted' })
            } catch (err) {
              app.log.error({ err }, 'Meet request failed')
              throw Object.assign(new Error('Meet is unavailable'), { statusCode: 502 })
            }
            // The room of Meet is the person's, or the passage is not made (a room claimed by someone else is never used).
            const claimed = await store.claimConference({ tenantId: user.tenantId, meetingId: room.id, ownerUserId: user.id, createdAt: new Date().toISOString() })
            if (claimed.tenantId !== user.tenantId || claimed.ownerUserId !== user.id) throw Object.assign(new Error('The room of Meet is not yours'), { statusCode: 502 })
            visio = await store.claimVisio({ oldRoom: record.meetingId, meetRoom: room.id, tenantId: user.tenantId, ownerUserId: user.id, slug: room.slug, ...(room.url ? { url: room.url } : {}), state: 'running', createdAt: new Date().toISOString() }, people)
            // Another Gateway made the passage first: its room stands, the one just made is let go.
            if (visio.meetRoom !== room.id) await store.deleteConference(room.id)
          }
          if (visio.state === 'running' && !visioRuns.has(record.meetingId)) runVisio(bridge, provider, { tenantId: user.tenantId, userId: user.id, me }, record.meetingId)
          return reply.code(202).send(visioView(visio))
        } finally {
          goingVisio.delete(record.meetingId)
        }
      })
      v1.get<{ Params: { id: string } }>('/conferences/:id/visio', async (req, reply) => {
        const { record } = await owned(req, req.params.id)
        const visio = await store.getVisio(record.meetingId, record.tenantId)
        if (!visio) return reply.code(404).send({ statusCode: 404, code: 'VISIO_NONE', error: 'Not Found', message: 'This conference is not going to video' })
        return visioView(visio)
      })
      // « Terminer l'ancienne salle » (step 8d): the person hears, in Meet's room, the numbers of the public network the room
      // called again. Only the people the Gateway itself called again (the ids it recorded, found in Meet's room) end in the
      // old room; the person's own call and the old room end only when no one else is left in it (a person who could not be
      // called again, or who was added meanwhile, is never left alone): otherwise it says who stays. Replayable.
      v1.post<{ Params: { id: string } }>('/conferences/:id/visio/leave', async (req, reply) => {
        const asker = await whoIs(req)
        if (!(await store.getConference(req.params.id, asker.tenantId))) return reply.code(204).send()
        const { user, bridge, record } = await owned(req, req.params.id)
        const visio = await store.getVisio(record.meetingId, record.tenantId)
        if (!visio) return reply.code(404).send({ statusCode: 404, code: 'VISIO_NONE', error: 'Not Found', message: 'This conference is not going to video' })
        if (visio.state === 'running') return reply.code(409).send({ statusCode: 409, code: 'VISIO_IN_PROGRESS', error: 'Conflict', message: 'The calls are still being made' })
        const there = new Set((await viaLiveKit(() => bridge.participantCalls(visio.meetRoom))).map(p => p.id))
        const moved = new Map(visio.people.filter(p => (p.status === 'swapped' || p.status === 'called') && p.newId && there.has(p.newId)).map(p => [p.key, p]))
        const here = await viaLiveKit(() => bridge.participantCalls(record.meetingId))
        const remaining: string[] = []
        for (const p of here) {
          if (p.number === user.extension) continue
          if (moved.has(p.id)) await viaLiveKit(() => bridge.disconnectParticipant(p.id))
          else remaining.push(p.number || 'web')
        }
        if (remaining.length) return { left: false, remaining }
        for (const p of here) if (p.number === user.extension) await viaLiveKit(() => bridge.disconnectParticipant(p.id))
        await viaLiveKit(() => bridge.deleteRoom(record.meetingId))
        await store.deleteConference(record.meetingId)
        await store.setVisioState(record.meetingId, 'left')
        return { left: true, remaining: [] }
      })

      /**
       * Ends the room its owner is no longer in while someone from outside is (review 8b, n°7; insider, second review
       * 8b, n°4): that call goes at the owner's name and on their caps, with nobody left to end it. Read from LiveKit
       * each time, LiveKit's webhook included (third review 8b, n°6): a webhook played again, or another call of the room
       * to the owner's extension that ends, ends nothing while the owner is still in it. Whether the room ended.
       */
      const endIfOwnerGone = async (bridge: LiveKitConferenceBridge, record: { tenantId: string; meetingId: string; ownerUserId: string }) => {
        const owner = await store.getMappingByUser(record.tenantId, record.ownerUserId)
        if (!owner?.extension) return false
        const now = await viaLiveKit(() => bridge.participantCalls(record.meetingId))
        if (now.some(p => p.number === owner.extension)) return false
        let outsider = false
        for (const p of now) {
          if (p.number === owner.extension) continue
          if (!(await insider(record, p))) {
            outsider = true
            break
          }
        }
        if (!outsider) return false
        app.log.info({ tenantId: record.tenantId }, 'the owner of a conference left it with someone from outside in it: the room ends')
        await viaLiveKit(() => bridge.deleteRoom(record.meetingId))
        await store.deleteConference(record.meetingId)
        return true
      }
      /**
       * Looks every conferenceOwnerCheckMs whether the owner of the room is still in it (second review 8b, n°3): the
       * room ends as above without LiveKit's webhook (a LiveKit that sends none, or none here). Stops once the room or
       * its record is gone. In this process only: a Gateway started again relies on the webhook for the rooms before.
       */
      const ownerCheckMs = options.conferenceOwnerCheckMs ?? 15_000
      const watchOwner = (bridge: LiveKitConferenceBridge, record: { tenantId: string; meetingId: string; ownerUserId: string }) => {
        let busy = false
        const timer = setInterval(() => {
          if (busy) return
          busy = true
          void (async () => {
            if (closing || !(await store.getConference(record.meetingId, record.tenantId))) return clearInterval(timer)
            if (!(await viaLiveKit(() => bridge.openRooms([record.meetingId]))).has(record.meetingId)) return clearInterval(timer)
            if (await endIfOwnerGone(bridge, record)) clearInterval(timer)
          })()
            .catch((err: unknown) => app.log.warn({ err }, "the owner of a conference's room not looked for"))
            .finally(() => (busy = false))
        }, ownerCheckMs)
        timer.unref()
      }

      // LiveKit webhooks: authenticated by the signature, not by a Twake identity.
      v1.post('/webhooks/livekit', async (req, reply) => {
        const cfg = options.conference
        if (!cfg) return reply.code(501).send()
        const raw = (req as FastifyRequest & { rawBody?: string }).rawBody ?? ''
        if (!verifyWebhook(cfg.webhookKey, cfg.webhookSecret, req.headers.authorization, raw)) return reply.code(401).send()
        const body = req.body as { event?: string; room?: { name?: string } }
        const record = body.room?.name ? await store.findConference(body.room.name) : null
        // The room of a call (step 8b) lives as long as LiveKit has it: everyone gone, its record goes too.
        if (record && body.event === 'room_finished' && CALL_ROOM.test(record.meetingId)) await store.deleteConference(record.meetingId)
        const bridge = record && cfg.bridge(record.tenantId)
        // Its owner gone while someone with no extension of the tenant is still in it (review 8b, n°7): that call goes at
        // the owner's name and on their caps, with nobody left to end it. The room ends.
        if (record && bridge && body.event === 'participant_left' && CALL_ROOM.test(record.meetingId)) {
          const owner = await store.getMappingByUser(record.tenantId, record.ownerUserId)
          if (owner?.extension && (body as { participant?: { attributes?: Record<string, string> } }).participant?.attributes?.['twake.number'] === owner.extension) await endIfOwnerGone(bridge, record)
        }
        // The room of Meet of a passage (step 8d): its record goes with it, and it ends when nobody of the organisation is in it.
        if (record && !CALL_ROOM.test(record.meetingId)) {
          const visio = await store.getVisioByMeetRoom(record.meetingId, record.tenantId)
          if (visio && body.event === 'room_finished') {
            await store.deleteConference(record.meetingId)
            await store.setVisioState(visio.oldRoom, 'left')
          } else if (visio && bridge && body.event === 'participant_left') await endMeetIfAbandoned(bridge, visio)
        }
        const event = record && bridge ? bridge.fromWebhook(body) : undefined
        if (record && event) bus.publish(record.tenantId, record.ownerUserId, event)
        return reply.code(204).send()
      })

      // Its route only (POST /auth/backchannel-logout): `auth` checks the tokens, as in every mode.
      if (options.oidc) registerOidc(v1, options.oidc)

      // Browsers cannot send headers on a WebSocket: they trade their credentials for a single-use ticket.
      v1.post('/ws-ticket', async req => ({ ticket: await tickets.issue(await authenticate(req)), expiresInSec: 30 }))

      v1.get<{ Querystring: { ticket?: string } }>('/ws', { websocket: true }, async (socket, req) => {
        const ticketed = req.query.ticket ? await tickets.consume(req.query.ticket) : null
        const identity = ticketed ?? (await authenticate(req).catch(() => null))
        const { session } = identity ?? {}
        const ended = async (who: Identity) => (!!session && (session.expiresAt.getTime() <= Date.now() || (await store.isSessionRevoked(session.id)))) || (await inactive(who))
        if (!identity || (await ended(identity))) return socket.close(1008, 'Unauthenticated')
        const user = await resolve(identity)
        if (socket.readyState !== socket.OPEN) return
        const send = (event: TelephonyEvent) => socket.send(JSON.stringify(event))
        const unsubscribe = bus.subscribe(user.tenantId, user.id, send)
        const unsubscribeTenant = bus.subscribeTenant(user.tenantId, send)
        // A database that does not answer proves nothing: the stream stays, the next check decides.
        const check = () => void ended(identity).then(over => over && socket.close(1008, 'Session ended'), () => undefined)
        const sessionTimer = setInterval(check, options.sessionCheckMs ?? 30_000)
        metrics?.socketOpened()
        socket.on('close', () => {
          clearInterval(sessionTimer)
          metrics?.socketClosed()
          unsubscribe()
          unsubscribeTenant()
        })
        // The session is accepted: the client may read the state now (and reset its backoff), every change from
        // here on reaches it. Not an event; a socket closed before it is a failed attempt.
        socket.send(JSON.stringify({ type: 'stream.ready' }))
        for (const event of groupRinging.get(ownerKey(user.tenantId, user.id))?.values() ?? []) send(event)
      })

      if (process.env.AUTH_MODE === 'dev') {
        // Dev only: simulate an incoming call to exercise the whole chain.
        v1.post<{ Body: { from: string } }>('/dev/incoming-call', async req => {
          const user = await whoIs(req)
          const call = { id: crypto.randomUUID(), direction: 'inbound' as const, state: 'ringing' as const, remoteNumber: req.body.from }
          bus.publish(user.tenantId, user.id, { type: 'call.ringing', timestamp: new Date().toISOString(), payload: { call } })
          return call
        })
      }
    },
    { prefix: '/api/v1' }
  )

  return app
}
