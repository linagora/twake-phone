// Vendor-neutral domain model. No PBX/provider concept may appear here.

export type TenantId = string
export type UserId = string

export interface User {
  id: UserId
  tenantId: TenantId
  displayName: string
  extension?: string
}

export type EndpointType = 'browser' | 'desk-phone' | 'mobile' | 'external'

export interface Endpoint {
  id: string
  type: EndpointType
  label: string
}

export type PresenceStatus = 'available' | 'busy' | 'away' | 'dnd' | 'offline'
export type PresenceSource = 'user' | 'telephony' | 'calendar' | 'system'

export interface Presence {
  status: PresenceStatus
  source: PresenceSource
  since?: string
  /** A status the person chose ends by itself at this instant (ISO 8601): a "do not disturb" until a meeting ends. */
  until?: string
  /** What the person wants callers to read while it lasts (a "do not disturb" refuses calls with it). */
  message?: string
}

/**
 * Where a person's calls go instead of ringing them, per extension. Targets are extensions of the organisation (a
 * number outside comes with the trunk). `noAnswer` also applies when nothing of theirs can be reached. Each one
 * absent: not forwarded in that case.
 */
export interface ForwardingRules {
  /** Every call, at once, without ringing. */
  always?: string
  /** When the person is already in a call or declines it. */
  busy?: string
  /** When nobody answers within `delaySec` seconds of ringing (at once when the person cannot be reached). */
  noAnswer?: { target: string; delaySec: number }
}

/**
 * A simultaneous ring group of the organisation: a number of its own (never an extension) that rings every member
 * extension at once; the first to answer takes the call. Set by an administrator.
 */
export interface RingGroup {
  /** What callers dial. */
  number: string
  /** What the members and the directory call it. */
  name: string
  /** The extensions that ring, in the order the administrator gave. */
  members: string[]
  /**
   * When listed: the members nobody holds right now (a person left). They stay members, as positions; nothing rings
   * there until someone holds the extension again.
   */
  vacant?: string[]
}

/**
 * What a call to the number of a call flow does (step 11c-2, ADR 0028): `sequential`, the members ring one after the
 * other, each for `ringSec` seconds, the first to answer takes the call; `queue`, the caller waits (up to `waitSec`
 * seconds) until a member is free, each one ringing for `ringSec` seconds in turn; `menu`, an interactive voice
 * response (SVI): the caller hears the greeting and types a digit, which leads to the number it is set to. The
 * voicemail and telephony server (step 11) runs all three.
 */
export type CallFlowKind = 'sequential' | 'queue' | 'menu'

/** A call flow of the organisation: a number of its own (never an extension nor a ring group's), set by an administrator. */
export interface CallFlow {
  /** What callers dial. */
  number: string
  /** What the administrators call it. */
  name: string
  kind: CallFlowKind
  /** `sequential` and `queue`: the extensions that ring, in the order the administrator gave. */
  members?: string[]
  /** `sequential` and `queue`: seconds each member rings before the next one does. */
  ringSec?: number
  /** `queue`: seconds a caller waits at most. */
  waitSec?: number
  /** `menu`: the number each digit (0 to 9) leads to: an extension, or the number of a sequential group or a queue. */
  choices?: Record<string, string>
  /** `menu`: the sound played to the caller (a name of a sound of the telephony server); a default one when absent. */
  greeting?: string
  /** When listed: the members nobody holds right now (a person left). They stay members, as positions. */
  vacant?: string[]
  /** When listed: whether the telephony server runs it now (a flow just set is not, until it has made it). */
  ready?: boolean
}

/**
 * How the platform authenticates to its operator: it registers with a login and a password (`register`), or the
 * operator recognises the address it sends from (`ip`; a password may still answer its challenges).
 */
export type TrunkAuth = 'register' | 'ip'
/** How numbers are written to the operator: +33612345678, 33612345678, 0033612345678 or 0612345678 (French numbers). */
export type TrunkNumberFormat = 'e164' | 'e164-no-plus' | 'international-00' | 'national'
/** The audio codecs a trunk may carry (the browser's side is always Opus or G.711 over DTLS-SRTP). */
export const TRUNK_CODECS = ['PCMA', 'PCMU', 'G722', 'opus'] as const
export type TrunkCodec = (typeof TRUNK_CODECS)[number]
/**
 * The kinds of numbers a trunk may be allowed to call. The emergency numbers are always called, premium numbers never
 * (step 6b adds rights per profile and caps); `international` only to the countries the trunk lists (`countries`).
 */
export const TRUNK_OUTBOUND_CLASSES = ['fixed', 'mobile', 'freephone', 'standard-rate', 'overseas', 'international'] as const
export type TrunkOutboundClass = (typeof TRUNK_OUTBOUND_CLASSES)[number]
/** What a trunk calls when its administrator does not say: metropolitan fixed, mobile, free and standard-rate numbers. */
export const TRUNK_OUTBOUND_DEFAULT: readonly TrunkOutboundClass[] = ['fixed', 'mobile', 'freephone', 'standard-rate']

/**
 * The short numbers of the French plan the SIP server routes to the operator or refuses itself, before any
 * extension or group (ADR 0016): the emergency numbers (15, 17, 18, 112, 114, 115, 119, 191, 196, 197, 116000,
 * 116117), the European harmonised numbers (116xxx) and the directory enquiries (118xxx). No extension, ring group or
 * target of a direct number may be one: dialled, it never rings anyone inside.
 */
export const RESERVED_NUMBER = /^(1[578]|11[2459]|19[167]|116[0-9]{3}|118[0-9]{3})$/
/** Whether `number` is a short number of the French plan that no extension or group may have (RESERVED_NUMBER). */
export const isReservedNumber = (number: string) => RESERVED_NUMBER.test(number)

/**
 * The emergency numbers of France: 15, 17, 18, 112, 114 (deaf and hard of hearing), 115, 119, 191, 196, 197, 116000,
 * and 116117 (the doctors on duty). Routed to the operator as they are (ADR 0016).
 */
export const EMERGENCY_NUMBER = /^(1[578]|11[2459]|19[167]|116000|116117)$/
export const isEmergencyNumber = (number: string) => EMERGENCY_NUMBER.test(number)

/**
 * The internal plan: an extension, or the number of a ring group, is 2 to 6 digits, the first not 0. Dialled, anything
 * else would be taken for a public number by the SIP server's numbering plan (a 0 or a + first, 33 and nine digits: to
 * the operator, or refused as incomplete) or be no number at all. With RESERVED_NUMBER left out, the plan reads none of
 * these as a public number (proven against its rules in provider-opensips).
 */
export const EXTENSION_FORMAT = /^[1-9][0-9]{1,5}$/
/** Whether `number` may be an extension or a group's number: the internal plan (EXTENSION_FORMAT), not reserved. */
export const isValidExtension = (number: string) => EXTENSION_FORMAT.test(number) && !isReservedNumber(number)

/**
 * E.164 country codes no trunk may list in `countries`: France and its overseas departments and territories (their
 * own classes, `overseas`), and the codes of no country, charged as premium (satellites, international networks and
 * premium rate: never called).
 */
export const TRUNK_COUNTRY_EXCLUDED = /^(33|262|508|59[046]|68[179]|80[08]|87[08]|88[1238]|979|991)$/
/**
 * What a trunk lists in `countries`: an E.164 country code, without the + ("32", "44"), or an area of the North
 * American plan ("1876"). A country code opens the country's geographic, mobile and free numbers, never the premium,
 * shared-cost and personal ranges the SIP server knows for it (step 6a: the countries most listed). `1` opens the
 * United States and Canada only; another country of that plan (Jamaica, the Dominican Republic, Bermuda...) is listed
 * by its area.
 */
export const TRUNK_COUNTRY = /^(1|[2-9][0-9]{0,2}|1[2-9][0-9]{2})$/

/**
 * Caps on the calls to the public network (step 6b, ADR 0017), of a person (their rights profile, or the caps of those
 * without one) or of the whole organisation: calls at the same time, and answered calls or minutes per calendar day
 * and month (Europe/Paris). Each one absent: its default (OUTBOUND_CAP_DEFAULTS, none for those it does not list);
 * `null`: no cap at all, as an administrator says it. Emergency calls are outside every cap and never count.
 */
export interface OutboundCaps {
  /** Calls to the public network at the same time. */
  concurrent?: number | null
  dailyCalls?: number | null
  dailyMinutes?: number | null
  monthlyCalls?: number | null
  monthlyMinutes?: number | null
}
export const OUTBOUND_CAPS = ['concurrent', 'dailyCalls', 'dailyMinutes', 'monthlyCalls', 'monthlyMinutes'] as const

/**
 * The caps that hold before any setting (ADR 0017), so that a stolen account costs a bounded amount from the first
 * day: per person, two calls at the same time and 300 minutes a day; for the organisation, 20 calls at the same time
 * and 3000 minutes a day. A minute cap is shared between the calls in progress (each one is allotted, when it starts,
 * what is left divided by those calls plus itself, all of it when alone, and ends when that is used). Raised, or lifted (`null`), by an
 * administrator: `caps` of a profile, `userCaps` and `caps` of the policy.
 */
export const OUTBOUND_CAP_DEFAULTS: { user: OutboundCaps; tenant: OutboundCaps } = {
  user: { concurrent: 2, dailyMinutes: 300 },
  tenant: { concurrent: 20, dailyMinutes: 3000 }
}

/**
 * A rights profile (FR-H3): what its holders may call on the public network, among what the trunk calls
 * (`allowed` of the trunk; international to its countries only); none of them (`allowed` empty): internal calls only.
 * Emergency numbers are always called, whatever the profile. Set by an administrator.
 */
export interface OutboundProfile {
  /** Lower case letters, digits and dashes. */
  id: string
  name?: string
  allowed: TrunkOutboundClass[]
  caps?: OutboundCaps
}

/** The rights profile an administrator gave a person (FR-H3); one without: the organisation's default profile. */
export interface OutboundAssignment {
  userId: UserId
  profileId: string
}

/** A warning (an alert to the administrators) and a critical (the call is refused) threshold; 0 or absent: none. */
export interface FraudThreshold {
  warning?: number
  critical?: number
}
/**
 * Volume thresholds per person, as the SIP server watches them (OpenSIPS `fraud_detection`, ADR 0017): calls in the
 * last minute, attempts of the day (every call placed, refused and unanswered ones included), calls at the same time,
 * calls in a row to the same number, and the duration of a call in seconds (past its critical threshold, the call is
 * ended).
 */
export interface FraudRule {
  callsPerMinute?: FraudThreshold
  dailyAttempts?: FraudThreshold
  concurrentCalls?: FraudThreshold
  sequentialCalls?: FraudThreshold
  callSeconds?: FraudThreshold
}
export const FRAUD_PARAMS = ['callsPerMinute', 'dailyAttempts', 'concurrentCalls', 'sequentialCalls', 'callSeconds'] as const

/**
 * The thresholds when an administrator says nothing: a person dialling numbers in France faster than a person does,
 * or abroad more than a few times, raises an alert; far beyond, the calls are refused. A call lasts 4 hours at most in
 * France, 1 hour abroad and overseas. The international ones apply to the French overseas numbers too, however
 * dialled (+262..., or 0262... in the French plan).
 */
export const FRAUD_DEFAULTS: { national: FraudRule; international: FraudRule } = {
  national: { callsPerMinute: { warning: 6, critical: 20 }, dailyAttempts: { warning: 150, critical: 500 }, concurrentCalls: { warning: 3 }, sequentialCalls: { warning: 10, critical: 40 }, callSeconds: { warning: 7200, critical: 14400 } },
  international: { callsPerMinute: { warning: 3, critical: 6 }, dailyAttempts: { warning: 20, critical: 60 }, concurrentCalls: { warning: 2, critical: 4 }, sequentialCalls: { warning: 5, critical: 15 }, callSeconds: { warning: 1800, critical: 3600 } }
}

/**
 * What applies to the calls of the organisation to the public network (step 6b): the profile of those an
 * administrator gave none (none: what the trunk calls, with `userCaps`), the caps of those without a profile, the caps
 * of the organisation as a whole, and the volume thresholds of numbers in France (+33) and elsewhere (FRAUD_DEFAULTS
 * for those not given).
 */
export interface OutboundPolicy {
  defaultProfile?: string
  userCaps?: OutboundCaps
  caps?: OutboundCaps
  fraud?: { national?: FraudRule; international?: FraudRule }
}

/**
 * Something the administrators should look at, raised by the SIP server: a volume threshold crossed (`fraud-warning`,
 * the call goes on; `fraud-critical`, it is refused), a cap reached (`limit`, the call refused), a number outside the
 * caller's rights (`rights`, refused: dialling abroad from an "internal" profile is how a stolen account shows), or
 * emergency calls in a row from one extension (`emergency`, never refused). `param`: which (callsPerMinute... for a
 * threshold; concurrent, dailyCalls... for a cap, with `scope` user or tenant; the class of the number for rights).
 */
export interface TelephonyAlert {
  /**
   * `meet`: the access number of the rooms (step 8): the tries of a room's PIN by phone of all callers together
   * (`param` 'pin-tries'), or the calls to it at the same time (`param` 'meet-calls'); raised by the Gateway (review 8b,
   * n°3), a room's call whose grant another call took (`call-diverted`: ended), or LiveKit's outbound trunk found
   * pointed elsewhere than the SIP server (`trunk-changed`: written back, the call not placed). `webhook`: raised by
   * the Gateway's webhook hub (step 10a), a subscription disabled after failing for a day in a row (`param` 'disabled').
   * `operator`: raised by the Gateway (step 10b, review n°12): the operator refuses its keys (`unauthorized`) or their
   * rights (`forbidden`) round after round, or the records of calls reconciled fall under FR-D4's 99 %
   * (`reconciliation`, `value` the percentage, `threshold` 99); a removal of the forwards of a line there (third
   * review 10b, n°2 and n°4, `number` the line): left as it was because someone changed it in the manager since
   * (`removal-changed`), let go because the operator no longer has the line (`removal-gone`), owed for over a day
   * (`removal-late`). `voicemail` (step 11a): raised by the Gateway, the synchronisation of the mailboxes fails since
   * `value` minutes (`sync-failing`; `flows-failing` for the call flows of step 11c-2), the SIP server's database refused its write under the lease it holds
   * (`sync-fenced`), or it keeps leaving out `value` mailboxes the voicemail server refuses (`boxes-refused`), or it holds back `value`
   * mailboxes of `threshold` reached, too many set aside at once (`held-back`), or `value` mailboxes past their grace
   * period, too many removed at once (`held-back-remove`); raised by
   * the SIP server, a call to the mailbox of `extension` refused for a cap, `value` of `threshold`: of the callers with
   * no number there, at the same time (`hidden-calls`) or in the hour (`hidden-hour`), of those with no number to all
   * the mailboxes (`hidden-all`), or of all callers (`calls-all`).
   */
  kind: 'fraud-warning' | 'fraud-critical' | 'limit' | 'rights' | 'emergency' | 'meet' | 'webhook' | 'operator' | 'voicemail'
  param: string
  scope?: 'user' | 'tenant'
  value?: number
  threshold?: number
  /** The extension that called, and the number it called (E.164). */
  extension?: string
  number?: string
  /** Who holds the extension, as the Gateway knows them. */
  userId?: UserId
  /**
   * `held-back` only: the new holders left without a mailbox until the release (`waiting`), and whether no extension
   * of the tenant reaches a mailbox meanwhile (`noneReached`: the voicemail off for everyone).
   */
  waiting?: number
  noneReached?: boolean
}

/**
 * A SIP trunk: where calls to and from the public network go (step 6, ADR 0016). The password is write-only: it is
 * never returned, `hasPassword` tells whether one is kept.
 */
export interface Trunk {
  /** Lower case letters, digits and dashes. */
  id: string
  /** What administrators call it. */
  name?: string
  auth: TrunkAuth
  /** The operator's SIP domain: host of the Request-URI, the From of outbound calls, the address of record. */
  domain: string
  /** The operator's servers, `host[:port]`, tried in this order (the outbound proxy); the domain by default. */
  proxies?: string[]
  /** Other IP addresses the operator's calls may come from (its servers' own are accepted already). */
  sources?: string[]
  /** Login (authentication user name) at the operator; the user part of the address of record when it registers. */
  username?: string
  /** Digest realm of the operator, when known: the password is then kept by OpenSIPS as a hash for it. */
  realm?: string
  /** Where to register, `host[:port]` (the domain by default). */
  registrar?: string
  /** Seconds a registration lasts (60 to 3600, 600 by default). */
  registerExpires?: number
  /**
   * The codecs the operator's side may use: what the browser offers is kept to these (no transcoding: a codec the
   * browser does not offer, or one the operator does not take, leaves the call without one).
   */
  codecs: TrunkCodec[]
  numberFormat: TrunkNumberFormat
  /** Also asserts the number presented in a P-Asserted-Identity (some operators want it). */
  assertIdentity?: boolean
  /** E.164 number presented for those who have no direct number of their own. */
  defaultNumber: string
  /** The kinds of numbers it calls (TRUNK_OUTBOUND_DEFAULT when absent). */
  allowed?: TrunkOutboundClass[]
  /**
   * The countries its international numbers may be in, as E.164 country codes without the + ("32", "44", "1"), or
   * areas of the North American plan ("1876", TRUNK_COUNTRY): required with `international` in `allowed`, which calls
   * these only, never a whole world, nor their premium ranges.
   */
  countries?: string[]
  /**
   * The trunk of those who have no direct number (and of the emergency numbers they call): one per tenant. Absent on
   * every trunk: the first one written.
   */
  default?: boolean
  /**
   * The fallback (FR-C8): an extension or a ring group of the organisation that a call to one of its direct numbers
   * rings when nobody answers there, everyone is busy or nothing can be reached, unless the direct number has its own
   * (never after a decline or a "do not disturb"). A number outside is set at the operator (its forward on no answer or
   * unreachable, ADR 0017), never here.
   */
  fallbackTarget?: string
  /**
   * The blocks of numbers the operator gave with it, whether they lead somewhere yet or not: what the free numbers are
   * taken from. A change that does not say `numbers` keeps them, null removes them.
   */
  numbers?: NumberBlock[]
  /** What the Gateway knows of the trunk at its operator (step 10b, ADR 0021): its lines there, the fallback it keeps there. */
  operator?: TrunkOperator
  /**
   * Read only. Its organisation was deleted: another one may have its numbers and its registration, and it carries no
   * call until it is saved again.
   */
  freed?: true
  /** Read only. */
  hasPassword?: boolean
}

/** Consecutive E.164 numbers, from `first` to `last` (the same for a single number). */
export interface NumberBlock {
  first: string
  last: string
}

/** A number of a trunk that leads nowhere yet. */
export interface FreeNumber {
  number: string
  trunkId: string
}

/**
 * A trunk at its operator (step 10b, ADR 0021): the operator's lines that carry its calls, by the name of their
 * service there (OVHcloud: as its manager shows it, `0033972000000`; one line for a trunk offer, or one per number),
 * whose records of calls (CDR) are read and reconciled with the history, and the fallback the Gateway keeps there.
 */
export interface TrunkOperator {
  lines: string[]
  /**
   * The forward the operator applies to the calls of these lines (its own, ADR 0017: the one that works when the
   * platform cannot be reached), which the Gateway sets there and puts back when someone changed it in the
   * operator's manager. Absent: the Gateway leaves what is set there untouched.
   */
  fallback?: OperatorFallback
}

/**
 * The fallback forward of an operator's line: `number` (E.164, required when one of the two is on) is called when
 * the platform cannot be reached (`onUnavailable`) and when nobody answered within `noAnswerAfterSec` (more than
 * OPERATOR_NO_ANSWER_MIN_SEC: the fallback inside rings first, ADR 0017). Both off: no forward.
 */
export interface OperatorFallback {
  number?: string
  onUnavailable: boolean
  noAnswerAfterSec?: number
}

/** The delay of a forward on no answer at the operator is more than this (s): the target and the fallback inside ring 60 s each first (ADR 0017). */
export const OPERATOR_NO_ANSWER_MIN_SEC = 120
/** And at most this (s). */
export const OPERATOR_NO_ANSWER_MAX_SEC = 600

/** Where a forward set at the operator sends the calls: a number, the line's voicemail, a fax, or something else. */
export type OperatorForwardNature = 'number' | 'voicemail' | 'fax' | 'other'

/** One forward set at the operator, as read there: where it sends the calls, and the number for `number`. */
export interface OperatorForward {
  nature: OperatorForwardNature
  number?: string
}

/**
 * What a line forwards at the operator, as read there (review 10b, n°4: each forward as it is, never folded into one
 * fallback): on unavailability (`onUnavailable`) and on no answer after `afterSec` (`onNoAnswer`). Absent: off.
 */
export interface OperatorLineForwards {
  onUnavailable?: OperatorForward
  onNoAnswer?: OperatorForward & { afterSec: number }
}

/**
 * A record of a call by the operator (CDR, step 10b): on one of its lines (`line`), in E.164 where the number is one
 * (`anonymous`, a short number... as the operator wrote them otherwise), started at `startedAt`, `durationSec` in
 * communication (0: not answered).
 */
export interface OperatorCdr {
  id: string
  line: string
  direction: CallDirection
  calling: string
  called: string
  startedAt: string
  durationSec: number
  /** A forward the operator placed itself (to the fallback number, ADR 0017): the platform never saw it. */
  forwarded?: true
  /**
   * The operator's record could not be read as a call (a date without its offset, an unknown way): kept so as not to
   * read it again, never reconciled (`startedAt` is then when it was read). Why, in a few words.
   */
  invalid?: string
}

/** What an administrator writes: the trunk without its id, with a password to keep (or to change, or `null` to remove). */
export type TrunkInput = Omit<Trunk, 'id' | 'hasPassword'> & { password?: string | null }

/**
 * Where a trunk's registration stands, as the SIP server says it (step 7): `registered`; `registering` (sent, or
 * answering a challenge); `unregistered`; `refused` (the operator refused the login or the password); `timeout` (the
 * registrar did not answer); `error` (it answered an error, or the SIP server could not send); `disabled`.
 */
export type TrunkRegistrationState = 'registered' | 'registering' | 'unregistered' | 'refused' | 'timeout' | 'error' | 'disabled'
/** One of a trunk's servers as the SIP server probes it: answering (`up`), not answering its probes (`probing`: no call goes there), or `disabled`. */
export type TrunkServerState = 'up' | 'probing' | 'disabled'

/** How a trunk is doing now (step 7): its registration when it registers, and each of its servers, in order. Nothing secret. */
export interface TrunkStatus {
  id: string
  registration?: { state: TrunkRegistrationState }
  servers: { address: string; state: TrunkServerState }[]
}

/** A trunk that is saved but that the SIP server's provider refuses: it carries no call until it is corrected. `code` is stable, `message` is in English. */
export interface TrunkRefusal {
  id: string
  code?: string
  message: string
}

/**
 * Direct numbers that are saved and ring nothing: the platform has not confirmed all of the range, or refused some of
 * it, or their trunk is freed.
 */
export interface HeldDid {
  id: string
  code: 'NUMBERS_WAITING' | 'NUMBERS_REFUSED' | 'TRUNK_FREED'
}

/**
 * Direct numbers (SDA/DID): one E.164 number or a range of them (same length, at most 10 000) and where their calls
 * go: an extension or a group (`target`), or the extension that ends with the last `suffixDigits` digits of the number
 * called. The extension a direct number reaches presents it when it calls out.
 */
export interface DidRange {
  id: string
  trunkId: string
  first: string
  /** Same as `first` for a single number. */
  last: string
  target?: string
  suffixDigits?: number
  /** Its own fallback, an extension or a ring group, in place of its trunk's (`Trunk.fallbackTarget`). */
  fallbackTarget?: string
}

/**
 * A site of the organisation (step 6c, ADR 0024): where its people are, for the emergency services. An emergency call
 * of one of its `members` goes through its trunk and presents its `number`, which the operator ties to the address of
 * the site (declared by the organisation, at the operator): a direct number of that trunk, or its default number.
 * A person is in one site at most.
 */
export interface EmergencySite {
  id: string
  name: string
  /** The postal address, as the organisation declared it to the operator: shown to administrators and to the members. */
  address: string
  trunkId: string
  /** E.164. */
  number: string
  /** The ids of the people (users of the directory). */
  members: string[]
}

export type CallState =
  | 'new'
  | 'ringing'
  | 'connected'
  | 'held'
  | 'ended'
  | 'failed'
  | 'rejected'
  | 'missed'

export type CallDirection = 'inbound' | 'outbound'

export interface Call {
  id: string
  direction: CallDirection
  state: CallState
  remoteNumber: string
  startedAt?: string
  /** When the call was answered; absent for missed, rejected or failed calls. */
  connectedAt?: string
  endedAt?: string
  /**
   * A call that took the place of another one of this person's in a conference (step 8b, ADR 0019): the room called
   * them in it. `remoteNumber` is then whoever made the conference (themselves, for that person).
   */
  conference?: boolean
  /**
   * The call went to the mailbox of the extension dialled (step 11a, ADR 0022): nobody answered it, refused it or could
   * be reached, and the voicemail server took it. For the caller it was answered (by the mailbox); for the callee it is
   * a missed call, whose message, if one was left, is in their mailbox (`Voicemail`).
   */
  voicemail?: boolean
  /** The ring group that made this person's phone ring; never on the caller's side. The provider gives its number, the Gateway adds its name. */
  group?: CallGroup
}

export interface CallGroup {
  number: string
  name?: string
}

/**
 * A message left in a person's mailbox (step 11a, ADR 0022), as their Messagerie shows it: who left it (`from`, an
 * extension or an E.164 number, absent when the caller hid it; `fromName`, as the directory or the operator named
 * them), when, how long, and whether it was listened to. Its audio is read apart (GET /v1/voicemails/{id}/audio).
 */
export interface Voicemail {
  /** Opaque, stable for the life of the message. */
  id: string
  from?: string
  fromName?: string
  /** Of the colleague who has the number `from`, like their picture: its address answers 404 while they have none. */
  fromEmail?: string
  fromAvatarUrl?: string
  receivedAt: string
  durationSec: number
  /** Not yet marked as read (listened to). */
  unread: boolean
  /**
   * Its transcription (step 11b, ADR 0023), when the platform transcribes the messages: absent for a message left before
   * it did, or that no Gateway heard arrive.
   */
  transcript?: VoicemailTranscript
}

/**
 * A call in progress on a line at the voicemail server (Wazo's Asterisk), as the supervision screen lists it (step 11d,
 * ADR 0029). Only calls that have a channel there: a call between two people never does (ADR 0027).
 */
export interface SupervisedCall {
  /** Opaque, stable for the life of the call. */
  id: string
  /** The extension whose line this call is on. */
  extension: string
  /** The other number (an extension, an E.164 number, or what Wazo gives), absent when none is given. */
  peer?: string
  peerName?: string
  state: 'ringing' | 'up'
  /** When the call began (ISO 8601). */
  startedAt: string
}

/** How a supervisor joins a call: nobody hears them (`listen`), only the line's person (`whisper`), both (`barge`). */
export type SupervisionMode = 'listen' | 'whisper' | 'barge'

/**
 * The recording of a call (step 11d, ADR 0029). `recording`: under way; `ready`: its audio can be listened to;
 * `failed`: nothing was kept; `erasing`: its audio is to go (the person asked for their history to be erased) and the
 * server did not do it yet; `purged`: its audio is gone (retention, erasure or an administrator), only this record stays.
 */
export interface Recording {
  id: string
  extension: string
  /** Who held the extension then, by the name the directory gives, absent when it gives none. */
  displayName?: string
  startedAt: string
  endedAt?: string
  durationSec?: number
  state: 'recording' | 'ready' | 'failed' | 'erasing' | 'purged'
  /** Who started it (a supervisor's user id). */
  startedBy: string
  sizeBytes?: number
}

/** One line of the journal of the supervision (step 11d): who did what to which call or recording, and when. */
export interface SupervisionLogEntry {
  at: string
  actor: string
  action: 'record-start' | 'record-stop' | 'listen-recording' | 'delete-recording' | 'spy-listen' | 'spy-whisper' | 'spy-barge' | 'purge' | 'erase'
  /** The extension concerned. */
  extension?: string
  /** The recording concerned. */
  recordingId?: string
}

/**
 * What a message says (step 11b, ADR 0023): on its way (`pending`), its text (`done`; an empty text when nothing was
 * heard in it, `lang` the language it is in), or no transcription (`none`), `reason` saying why: longer than the
 * platform transcribes (`too-long`), too many messages waiting for theirs (`busy`), the transcription service did not
 * answer or failed (`failed`), or the platform never took the message in hand (`untracked`: left before the
 * transcription was on, or longer ago than it catches up with; or its message no longer looked for, its holder
 * without an extension any more).
 */
export interface VoicemailTranscript {
  status: 'pending' | 'done' | 'none'
  text?: string
  lang?: string
  reason?: 'too-long' | 'busy' | 'failed' | 'untracked'
}

/**
 * The answer of DELETE /v1/me/history: how many entries of the person's history were erased and, with a voicemail
 * server, what became of their messages: `asked` of the Gateway that writes the mailboxes, erased at its next round
 * (the voicemail server down or not); `limited`, not asked this time, past the few erasures an hour each person may ask
 * (their history erased all the same: asking again later asks it). Absent without a voicemail server.
 */
export interface HistoryErasure {
  deleted: number
  /** Step 11d: how many recordings of calls on their line are to be erased (their audio goes at once, or at the next sweep). Absent when none. */
  recordings?: number
  voicemailErasure?: 'asked' | 'limited'
  /**
   * Step 11b: `not-withdrawn` when the bot's notices of their messages in Chat cannot be withdrawn any more (the
   * platform has no bot now): their transcriptions are erased all the same, the notices stay in Chat.
   */
  chatNotices?: 'not-withdrawn'
}

export interface OriginateRequest {
  user: User
  target: string
  endpointId?: string
  idempotencyKey?: string
}

export interface Capabilities {
  calling: {
    outbound: boolean
    inbound: boolean
    answer: boolean
    hangup: boolean
    hold: boolean
    transfer: boolean
    dtmf: boolean
  }
  media: { browserAudio: boolean }
  presence: {
    read: boolean
    write: boolean
    realtime: boolean
    statuses: PresenceStatus[]
  }
  history: boolean
  /** The person can set where their calls go (`ForwardingRules`) and a "do not disturb" that refuses or forwards them. */
  forwarding?: boolean
  /** Administrators can set simultaneous ring groups (`RingGroup`). */
  groups?: boolean
  /** Administrators can set sequential groups, queues and voice menus (`CallFlow`, step 11c-2, ADR 0028). */
  callFlows?: boolean
  /**
   * A call to someone with no device online waits a while for one of theirs to come online, while the Gateway wakes
   * their browsers (Web Push): the provider tells it whom to wake (`call.wake`), and the Gateway tells it who can be
   * woken (`setWakeable`).
   */
  push?: boolean
  /** Calls to and from the public network through SIP trunks that administrators set (`Trunk`, `DidRange`). */
  trunks?: boolean
  /**
   * Administrators set rights profiles, caps and volume thresholds for the calls to the public network
   * (`OutboundProfile`, `OutboundPolicy`), and the provider raises alerts (`alert.raised`).
   */
  outboundPolicy?: boolean
  /** `visio`: a conference of a call can go to a room of Meet, in the browser (step 8d, ADR 0026). */
  conference: { dialIn: boolean; dialOut: boolean; visio?: boolean }
  /**
   * Each person has a mailbox (step 11a, ADR 0022): a call nobody answers, refused by their "do not disturb", busy or
   * that reaches nobody goes there, and they read their messages (`Voicemail`, the `voicemail.*` events).
   */
  voicemail?: boolean
  /** Each new message is transcribed (step 11b, ADR 0023): `Voicemail.transcript`, the `voicemail.transcribed` events. */
  voicemailTranscription?: boolean
  /** Supervisors list the calls in progress at the voicemail server, record them and join them (step 11d, ADR 0029). */
  supervision?: boolean
  /**
   * Click-to-call (ADR 0033): `POST /calls` rings the person's own phone (a desk phone, Linphone, their windows) and,
   * once they answer, has it call the number. `calling.outbound` says the same when the browser cannot call itself.
   */
  clickToCall?: boolean
}

/** Media plane description handed to the client; opaque to the Gateway. */
export type MediaSession =
  | {
      type: 'sip-webrtc'
      websocketUrl: string
      /** SIP domain of the identity (`sip:<username>@<domain>`); the WebSocket host when absent. */
      domain?: string
      username: string
      /** Short-lived credential, never a permanent SIP password. */
      credential: string
      iceServers: { urls: string[]; username?: string; credential?: string }[]
      /** Seconds the credentials of `iceServers` open a new call for; absent when they do not end. */
      iceServersTtlSec?: number
    }
  | { type: 'external' }

export interface Meeting {
  id: string
  tenantId: TenantId
}

export interface DialInConfiguration {
  numbers: { country: string; e164: string }[]
  meetingCode: string
  pin?: string
}

export interface ConferenceParticipant {
  id: string
  meetingId: string
  kind: 'web' | 'phone'
  displayName?: string
  /** Honours the tenant privacy setting: show | mask | hide. */
  number?: string
  muted: boolean
  /**
   * When it came into the room, in milliseconds since the epoch: to compare with another participant's of the same
   * list only, never with the browser's clock. One clock for a whole list: the Gateway's, which writes when it dials
   * each call of a call's room, else the conference server's milliseconds; none on any participant when neither is
   * there for all (whole seconds would make two calls placed within a second look simultaneous). A call the room places
   * is in it from its dialling, ringing included.
   */
  joinedAt?: number
  /**
   * The reader's own call (step 8b): GET /conferences/:id with its SIP Call-ID in the X-Twake-Call header. Whoever
   * came in after it is news to them.
   */
  you?: boolean
}

export type TelephonyEvent =
  | { type: 'call.created' | 'call.ringing' | 'call.connected' | 'call.held' | 'call.resumed' | 'call.ended' | 'call.failed'; timestamp: string; payload: { call: Call } }
  /**
   * A call for this person, who has no device online: it waits `waitSec` seconds for one of theirs to come online
   * (the Gateway wakes their browsers).
   */
  | { type: 'call.wake'; timestamp: string; payload: { call: Call; waitSec: number } }
  /**
   * A call this person was woken for (`call.wake`), or whose ring group rang their phone (`rang`), was answered by
   * someone else, `by` (the extension of the colleague of the ring group who answered): it no longer waits for them,
   * and it is no missed call of theirs.
   */
  | { type: 'call.taken'; timestamp: string; payload: { call: Call; by: string; rang?: boolean } }
  /** `extension`: the telephony identity the presence is about, so that a directory can show it next to a contact. */
  | { type: 'presence.changed'; timestamp: string; payload: { userId: UserId; extension?: string; presence: Presence } }
  | { type: 'endpoint.connected' | 'endpoint.disconnected'; timestamp: string; payload: { userId: UserId; endpoint: Endpoint } }
  | { type: 'conference.participant.joined' | 'conference.participant.left'; timestamp: string; payload: { participant: ConferenceParticipant } }
  /** For the administrators, never the person: a volume threshold crossed or a cap reached (step 6b). */
  | { type: 'alert.raised'; timestamp: string; payload: { alert: TelephonyAlert } }
  /**
   * The person's mailbox (step 11a): a message left (`voicemail.created`), marked as read (`voicemail.updated`), or
   * deleted (`voicemail.deleted`, its id only), from any of their screens.
   */
  | { type: 'voicemail.created' | 'voicemail.updated'; timestamp: string; payload: { voicemail: Voicemail } }
  | { type: 'voicemail.deleted'; timestamp: string; payload: { id: string } }
  /** A message of the person's mailbox was transcribed, or will not be (step 11b): its transcription, as `Voicemail.transcript`. */
  | { type: 'voicemail.transcribed'; timestamp: string; payload: { id: string; transcript: VoicemailTranscript } }
  /** The organisation's phone was suspended, or is back: `/me` says which. */
  | { type: 'phone.changed'; timestamp: string; payload: Record<string, never> }

export type ProviderStatus = 'CONNECTED' | 'DEGRADED' | 'DISCONNECTED' | 'ERROR'

/**
 * What TwakePhone publishes to the tools an administrator subscribes (step 10a, ADR 0020): one model whatever the
 * source (OpenSIPS now, OVHcloud with step 10b, Wazo later), delivered signed to webhooks. Not TelephonyEvent above,
 * what a provider tells the Gateway (per extension, internal): these are per person and public, written in
 * snake_case as the plan describes them, and carry a phone number only where the event needs one.
 */
export const WEBHOOK_EVENT_TYPES = ['call.ringing', 'call.answered', 'call.ended', 'call.missed', 'presence.changed', 'trunk.degraded', 'trunk.recovered', 'voicemail.created', 'voicemail.transcribed'] as const
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number]
/**
 * Kept for later, never emitted yet and never asked for by a subscription: the quality of the calls with the QoS lot.
 * The model is open to it.
 */
export const WEBHOOK_EVENT_TYPES_LATER = ['quality.alert'] as const

/**
 * How a call ended, for one of its parties. `unanswered`: placed, nobody answered (given up, no reply).
 * `answered_elsewhere`: a call of a ring group that rang this member, answered by a colleague.
 */
export type WebhookCallOutcome = 'answered' | 'missed' | 'declined' | 'failed' | 'unanswered' | 'answered_elsewhere'

/**
 * A call as one person of the organisation lived it (`user`, at `extension`): who called whom (`from`, `to`: an
 * extension or an E.164 number), and what is known of it so far.
 */
export interface WebhookCall {
  /** The call's identifier on the SIP server: the same for both parties of a call between two people. */
  id: string
  direction: CallDirection
  from: string
  to: string
  user: UserId
  extension: string
  started_at?: string
  answered_at?: string
  ended_at?: string
  /** Seconds in communication, on `call.ended` and `call.missed` (0 when never answered). */
  duration_sec?: number
  /** On `call.ended` and `call.missed`. */
  outcome?: WebhookCallOutcome
  /** A conference's call (step 8b): the room called this person. */
  conference?: true
  /**
   * The call went to a mailbox (step 11a): nobody took it, the voicemail server did. For the caller,
   * `answered_at` and `outcome: answered` are the mailbox's answer, not the person's; for the callee it is missed.
   */
  voicemail?: true
  /**
   * Where TwakePhone knows the call from: `opensips`, the SIP server, as it happens. The operator's records come
   * later (step 10b: read every 10 minutes) and are reconciled in the history (`GET /calls/history`, its `sources`),
   * not told again.
   */
  source: string[]
}

/**
 * Where the operator sends a trunk's calls for one of its forwards, as last read on every line of the trunk: to a
 * number, the voicemail, a fax, somewhere else (`other`), nowhere (`none`: off), or not the same on every line (`mixed`).
 */
export type WebhookForwardTarget = OperatorForwardNature | 'none' | 'mixed'

/**
 * The fallback forwards set at the operator for a trunk's lines (step 10b), as last read there: where the callers go
 * while the platform cannot be reached (`on_unavailable`), and when nobody answers (`on_no_answer`, after
 * `no_answer_after_sec`, the longest of the lines). Never a number. Absent when the trunk's operator is not known (no
 * lines, no operator configured) or a line was never read.
 */
export interface WebhookTrunkFallback {
  on_unavailable: WebhookForwardTarget
  on_no_answer: WebhookForwardTarget
  no_answer_after_sec?: number
}

/** A trunk's health as the Gateway reads it (step 10a): `down` when no call goes through it, `degraded` when one of its servers is out. */
export type TrunkHealth = 'up' | 'degraded' | 'down'

interface WebhookEventBase {
  /** Unique per event: the idempotency key a subscriber ignores a repeat by (the same at each attempt and replay). */
  id: string
  occurred_at: string
  tenant: TenantId
}

export type WebhookEvent =
  | (WebhookEventBase & { type: 'call.ringing' | 'call.answered' | 'call.ended' | 'call.missed'; call: WebhookCall })
  /** A person's telephony presence; nothing of what they wrote for their callers. */
  | (WebhookEventBase & { type: 'presence.changed'; presence: { user: UserId; extension?: string; status: PresenceStatus } })
  /** A trunk's health is no longer up and changed: worse (up to degraded or down, degraded to down) or partly better (down to degraded). */
  | (WebhookEventBase & {
      type: 'trunk.degraded'
      trunk: {
        id: string
        name?: string
        state: Exclude<TrunkHealth, 'up'>
        previous?: TrunkHealth
        registration?: TrunkRegistrationState
        servers: { address: string; state: TrunkServerState }[]
        fallback?: WebhookTrunkFallback
      }
    })
  /**
   * A trunk told degraded or down is up again (seen up as many reads in a row as its degradation was), or is no
   * longer watched (`removed`: an administrator disabled it whole or deleted it): nothing to wait for any more.
   */
  | (WebhookEventBase & {
      type: 'trunk.recovered'
      trunk: {
        id: string
        name?: string
        state: 'up'
        previous: Exclude<TrunkHealth, 'up'>
        removed?: true
        registration?: TrunkRegistrationState
        servers: { address: string; state: TrunkServerState }[]
        fallback?: WebhookTrunkFallback
      }
    })
  /**
   * A message left in a person's mailbox (step 11b): who left it (`from`, absent when the caller hid their number),
   * when, how long. Never its recording.
   */
  | (WebhookEventBase & { type: 'voicemail.created'; voicemail: WebhookVoicemail })
  /**
   * A message was transcribed, or will not be (`transcript.status`, as `VoicemailTranscript`): never its text, which
   * only its holder reads (their Messagerie vocale, the bot's notice in Chat).
   */
  | (WebhookEventBase & { type: 'voicemail.transcribed'; voicemail: Pick<WebhookVoicemail, 'id' | 'user' | 'extension'>; transcript: { status: 'done' | 'none'; reason?: 'too-long' | 'busy' | 'failed' | 'untracked' } })
  /** What an administrator sends from the administration to check a subscription. */
  | (WebhookEventBase & { type: 'webhook.test'; subscription: string })

/** A message of a person's mailbox as the subscribers hear of it (step 11b): the person (`user`, at `extension`). */
export interface WebhookVoicemail {
  id: string
  user: UserId
  extension: string
  from?: string
  received_at: string
  duration_sec: number
}
