import { EXTENSION_FORMAT, OPERATOR_NO_ANSWER_MAX_SEC, OPERATOR_NO_ANSWER_MIN_SEC, RESERVED_NUMBER, TRUNK_CODECS, TRUNK_COUNTRY, TRUNK_COUNTRY_EXCLUDED, TRUNK_OUTBOUND_CLASSES, type DidRange, type EmergencySite, type FreeNumber, type NumberBlock, type Trunk, type TrunkAuth, type TrunkCodec, type TrunkNumberFormat, type TrunkOperator, type TrunkOutboundClass } from '@twake/telephony-types'
import { decrypt, encrypt } from './crypto.js'
import type { DidRecord, SiteRecord, Store, TrunkRecord } from './store/types.js'

// The trunks to an operator and their direct numbers (step 6, ADR 0016), as administrators write them: checked here,
// kept by the store (the password encrypted with SECRETS_KEY), handed whole to the provider (setTrunks), which writes
// what its SIP server reads.

export const TRUNK_ID = /^[a-z0-9][a-z0-9-]{0,31}$/
// A French number written with its trunk prefix after +33 ("+33 (0)1 99...", review 7, n°4) is no number at all.
export const E164 = /^\+(?!330)[1-9][0-9]{6,14}$/
/** A host name (labels of letters, digits and dashes). */
const HOST = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/
// IPv4 only, as OpenSIPS's trunk socket (TRUNK_LISTEN_IP of entrypoint.sh): an IPv6 address could never reach it.
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
/** What may go into the user part of a SIP URI (and a quoted SQL literal of the SIP server), nothing else. */
const SIP_USER = /^[A-Za-z0-9._+-]{1,64}$/
// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused here
const CONTROL = /[\u0000-\u001f\u007f]/
const AUTHS: TrunkAuth[] = ['register', 'ip']
const FORMATS: TrunkNumberFormat[] = ['e164', 'e164-no-plus', 'international-00', 'national']

export const MAX_TRUNKS = 8
export const MAX_DIDS = 500
export const MAX_SITES = 100
/** People in a site at most (each is in one site). */
const MAX_SITE_MEMBERS = 5000
/** Numbers in one range at most. */
export const MAX_RANGE = 10_000
const MAX_BLOCKS = 20
export const MAX_FREE_NUMBERS = 1000
const MAX_PROXIES = 4
const MAX_SOURCES = 16
const MAX_COUNTRIES = 64

/** A 400 whose `code` the app turns into the administrator's words; the message names the field. */
const invalid = (message: string) => Object.assign(new Error(message), { statusCode: 400, code: 'TRUNK_INVALID' })

const hostPort = (value: string) => {
  const m = /^([^:]+)(:(\d{1,5}))?$/.exec(value)
  if (!m) return false
  if (m[3] !== undefined && !(Number(m[3]) >= 1 && Number(m[3]) <= 65535)) return false
  return HOST.test(m[1]!) || IPV4.test(m[1]!)
}

const text = (body: Record<string, unknown>, field: string, check: (v: string) => boolean, what: string): string | undefined => {
  const v = body[field]
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v !== 'string' || !check(v.trim())) throw invalid(`${field}: ${what}`)
  return v.trim()
}

const list = (body: Record<string, unknown>, field: string, max: number, check: (v: string) => boolean, what: string): string[] | undefined => {
  const v = body[field]
  if (v === undefined || v === null) return undefined
  if (!Array.isArray(v) || v.length > max || !v.every(x => typeof x === 'string' && check(x.trim()))) throw invalid(`${field}: at most ${max} ${what}`)
  const items = v.map(x => (x as string).trim())
  if (new Set(items).size !== items.length) throw invalid(`${field}: each once`)
  return items.length ? items : undefined
}

/**
 * A trunk as an administrator writes it (the body of PUT /admin/trunks/:id), checked whole. `password`: a new one
 * (kept encrypted), null to remove it, absent to keep the current one (`current`), refused when the trunk now goes
 * elsewhere: OpenSIPS would answer the challenges of a server the password was not given for.
 */
export const parseTrunk = (body: unknown, current?: Pick<TrunkRecord, 'passwordEnc' | 'config'>): { config: TrunkRecord['config']; password: string | null | undefined } => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('a trunk is a JSON object')
  const b = body as Record<string, unknown>
  if (!AUTHS.includes(b.auth as TrunkAuth)) throw invalid(`auth: ${AUTHS.join(' or ')}`)
  const auth = b.auth as TrunkAuth
  const domain = text(b, 'domain', v => HOST.test(v) || IPV4.test(v), 'the operator\'s SIP domain, a host name without port')
  if (!domain) throw invalid('domain: the operator\'s SIP domain is required')
  const name = text(b, 'name', v => v.length <= 64 && !CONTROL.test(v), '64 characters at most, on one line')
  const proxies = list(b, 'proxies', MAX_PROXIES, hostPort, 'servers, host[:port]')
  const sources = list(b, 'sources', MAX_SOURCES, v => IPV4.test(v), 'IPv4 addresses')
  const username = text(b, 'username', v => SIP_USER.test(v), 'letters, digits and . _ + - only, 64 at most')
  const realm = text(b, 'realm', v => v.length <= 128 && !CONTROL.test(v) && !/["\\]/.test(v), '128 characters at most, no quote')
  const registrar = text(b, 'registrar', hostPort, 'host[:port]')
  let registerExpires: number | undefined
  if (b.registerExpires !== undefined && b.registerExpires !== null) {
    if (!Number.isInteger(b.registerExpires) || (b.registerExpires as number) < 60 || (b.registerExpires as number) > 3600) throw invalid('registerExpires: seconds, from 60 to 3600')
    registerExpires = b.registerExpires as number
  }
  const codecs = b.codecs
  if (!Array.isArray(codecs) || !codecs.length || !codecs.every(c => TRUNK_CODECS.includes(c as TrunkCodec)) || new Set(codecs).size !== codecs.length) throw invalid(`codecs: some of ${TRUNK_CODECS.join(', ')}, each once (the operator is offered these only)`)
  const numberFormat = (b.numberFormat ?? 'e164') as TrunkNumberFormat
  if (!FORMATS.includes(numberFormat)) throw invalid(`numberFormat: ${FORMATS.join(', ')}`)
  if (b.assertIdentity !== undefined && typeof b.assertIdentity !== 'boolean') throw invalid('assertIdentity: true or false')
  // What it may call (step 6a): the emergency numbers always, premium ones never, the rest as chosen here; absent, the
  // metropolitan fixed, mobile, free and standard-rate numbers.
  let allowed: TrunkOutboundClass[] | undefined
  if (b.allowed !== undefined && b.allowed !== null) {
    const a = b.allowed
    if (!Array.isArray(a) || !a.length || !a.every(c => TRUNK_OUTBOUND_CLASSES.includes(c as TrunkOutboundClass)) || new Set(a).size !== a.length) throw invalid(`allowed: some of ${TRUNK_OUTBOUND_CLASSES.join(', ')}, each once`)
    allowed = a as TrunkOutboundClass[]
  }
  // International numbers to the countries listed only, never to a whole world: `countries` goes with `international`.
  const countries = list(b, 'countries', MAX_COUNTRIES, v => TRUNK_COUNTRY.test(v) && !TRUNK_COUNTRY_EXCLUDED.test(v), 'country codes (32, 44, 1...) or areas of the North American plan (1876...), not France nor its overseas ones (their own classes), nor a code of no country (satellites, international premium rate: never called)')
  // `1` (the United States and Canada) and an area of another country of its plan ("1876") are two countries.
  if (countries?.some(c => c !== '1' && countries.some(o => o !== c && o.startsWith(c)))) throw invalid('countries: country codes, none the start of another')
  if (allowed?.includes('international') && !countries) throw invalid('countries: the country codes international numbers may have are required with international')
  if (countries && !allowed?.includes('international')) throw invalid('countries: only with international in allowed')
  if (b.default !== undefined && typeof b.default !== 'boolean') throw invalid('default: true or false')
  const defaultNumber = text(b, 'defaultNumber', v => E164.test(v), 'an E.164 number (+ then 7 to 15 digits, no 0 after +33)')
  if (!defaultNumber) throw invalid('defaultNumber: the number presented by those without a direct number is required')
  // Step 6b (FR-C8): who rings inside when a call to one of its direct numbers does not go through.
  const fallbackTarget = fallback(b)
  // Step 10b (ADR 0021): its lines at the operator, and the fallback the Gateway keeps there.
  const operator = operatorOf(b.operator)
  // Absent keeps them: a client that does not know this field must not erase them.
  const numbers = b.numbers === undefined ? current?.config.numbers : numbersOf(b.numbers)
  let password: string | null | undefined
  if (b.password === null) password = null
  else if (b.password !== undefined) {
    if (typeof b.password !== 'string' || !b.password || b.password.length > 64 || CONTROL.test(b.password)) throw invalid('password: 1 to 64 characters, on one line')
    password = b.password
  }
  const hasPassword = password === undefined ? !!current?.passwordEnc : password !== null
  if (auth === 'register' && !(username && hasPassword)) throw invalid('a trunk that registers needs a username and a password')
  if (password === undefined && current?.passwordEnc) {
    const { config: kept } = current
    const destination = (t: Pick<TrunkRecord['config'], 'domain' | 'proxies' | 'registrar' | 'username' | 'realm'>) => JSON.stringify([t.domain, t.proxies, t.registrar, t.username, t.realm])
    if (destination(kept) !== destination({ domain, proxies, registrar, username, realm })) throw invalid('password: required again when the domain, the servers, the registrar, the username or the realm change')
  }
  return {
    config: {
      ...(name ? { name } : {}),
      auth,
      domain,
      ...(proxies ? { proxies } : {}),
      ...(sources ? { sources } : {}),
      ...(username ? { username } : {}),
      ...(realm ? { realm } : {}),
      ...(registrar ? { registrar } : {}),
      ...(registerExpires !== undefined ? { registerExpires } : {}),
      codecs: codecs as TrunkCodec[],
      numberFormat,
      ...(b.assertIdentity ? { assertIdentity: true } : {}),
      ...(allowed ? { allowed } : {}),
      ...(countries ? { countries } : {}),
      ...(b.default ? { default: true } : {}),
      defaultNumber,
      ...(fallbackTarget ? { fallbackTarget } : {}),
      ...(numbers ? { numbers } : {}),
      ...(operator ? { operator } : {})
    },
    password
  }
}

/** The service name of a line at the operator (OVHcloud: `0033972000000`, as its manager shows it). */
const OPERATOR_LINE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const MAX_OPERATOR_LINES = 16

/** Lines at the operator as a trunk names them: 1 to MAX_OPERATOR_LINES service names, each once. */
export const parseOperatorLines = (v: unknown): string[] => {
  const lines = list({ 'operator.lines': v }, 'operator.lines', MAX_OPERATOR_LINES, l => OPERATOR_LINE.test(l), "lines at the operator (their service names: letters, digits and . _ -, 64 at most)")
  if (!lines) throw invalid('operator.lines: at least one line at the operator')
  return lines
}

/**
 * What a trunk says of its operator (step 10b, ADR 0021): `lines`, 1 to MAX_OPERATOR_LINES service names, each once;
 * `fallback` (absent: left as set at the operator), the number (E.164) the operator forwards to, on unavailability
 * and on no answer after more than OPERATOR_NO_ANSWER_MIN_SEC seconds (the fallback inside rings first, ADR 0017).
 */
const operatorOf = (v: unknown): TrunkOperator | undefined => {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'object' || Array.isArray(v)) throw invalid('operator: an object, its lines and its fallback')
  const o = v as Record<string, unknown>
  const lines = parseOperatorLines(o.lines)
  if (o.fallback === undefined || o.fallback === null) return { lines }
  if (typeof o.fallback !== 'object' || Array.isArray(o.fallback)) throw invalid('operator.fallback: an object')
  const f = o.fallback as Record<string, unknown>
  if (typeof f.onUnavailable !== 'boolean') throw invalid('operator.fallback.onUnavailable: true or false')
  let noAnswerAfterSec: number | undefined
  if (f.noAnswerAfterSec !== undefined && f.noAnswerAfterSec !== null) {
    const d = f.noAnswerAfterSec
    if (!Number.isInteger(d) || (d as number) > OPERATOR_NO_ANSWER_MAX_SEC || (d as number) < 1) throw invalid(`operator.fallback.noAnswerAfterSec: seconds, ${OPERATOR_NO_ANSWER_MAX_SEC} at most`)
    // The target of the number and the fallback inside ring 60 s each: a forward at the operator before would take
    // the call from them (ADR 0017).
    if ((d as number) <= OPERATOR_NO_ANSWER_MIN_SEC) throw Object.assign(new Error(`operator.fallback.noAnswerAfterSec: more than ${OPERATOR_NO_ANSWER_MIN_SEC} s, the time the number and its fallback inside ring first`), { statusCode: 400, code: 'OPERATOR_FALLBACK_DELAY' })
    noAnswerAfterSec = d as number
  }
  const number = text({ 'operator.fallback.number': f.number }, 'operator.fallback.number', v => E164.test(v), 'an E.164 number (+ then 7 to 15 digits, no 0 after +33)')
  if ((f.onUnavailable || noAnswerAfterSec !== undefined) && !number) throw invalid('operator.fallback.number: the number the operator forwards to is required')
  return { lines, fallback: { ...(number ? { number } : {}), onUnavailable: f.onUnavailable, ...(noAnswerAfterSec !== undefined ? { noAnswerAfterSec } : {}) } }
}

/** Whether `number` is one of the direct numbers (a fallback there would ring itself). */
export const inDids = (dids: readonly Pick<DidRange, 'first' | 'last'>[], number: string) => dids.some(d => d.first.length === number.length && d.first <= number && number <= d.last)

const numbersOf = (v: unknown): NumberBlock[] | undefined => {
  if (v === undefined || v === null) return undefined
  if (!Array.isArray(v) || v.length > MAX_BLOCKS) throw invalid(`numbers: at most ${MAX_BLOCKS} blocks`)
  const blocks = v.map((item: Record<string, unknown> | null) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalid('numbers: blocks, each a first and a last number')
    return blockOf(item)
  })
  if (blocks.some((a, i) => blocks.slice(i + 1).some(b => overlap(a, b)))) throw invalid('numbers: each number in one block')
  return blocks.length ? blocks : undefined
}

export const sharesNumbers = (numbers: readonly NumberBlock[], others: readonly TrunkRecord[]): TrunkRecord | undefined =>
  others.find(t => t.config.numbers?.some(a => numbers.some(b => overlap(a, b))))

/**
 * `tenants`: those with a provider only. The numbers of the others carry no call, and one of them entering a number
 * that is not its own must not keep the Gateway from starting. With MULTI_TENANT=1 nothing is checked here: a number
 * is confirmed for one organisation at a time, and the other one waits (number-claims.ts).
 */
export const checkNumbersOnce = async (env: NodeJS.ProcessEnv, store: Pick<Store,'listTrunks' | 'listDids'>, tenants: readonly string[]): Promise<void> => {
  if (env.MULTI_TENANT === '1') return
  const seen: (NumberBlock & { tenantId: string })[] = []
  for (const tenantId of tenants) {
    const [trunks, dids] = await Promise.all([store.listTrunks(tenantId), store.listDids(tenantId)])
    const own = [...dids, ...trunks.flatMap(t => t.config.numbers ?? [])].map(({ first, last }) => ({ first, last, tenantId }))
    for (const a of own) {
      const b = seen.find(o => overlap(a, o))
      if (b) throw new Error(`${a.first > b.first ? a.first : b.first} was entered by two organisations, ${b.tenantId} and ${tenantId}: remove it from the one that does not have it at its operator`)
    }
    seen.push(...own)
  }
}

/**
 * The numbers of the trunks that lead nowhere, the first `limit` of them and how many there are: not a direct number,
 * nor the number a trunk presents, nor the fallback one keeps at the operator (never a direct number, ADR 0021).
 */
export const freeNumbers = (trunks: readonly TrunkRecord[], dids: readonly DidRange[], limit: number): { items: FreeNumber[]; total: number } => {
  const single = trunks.flatMap(t => [t.config.defaultNumber, t.config.operator?.fallback?.number]).filter(n => n !== undefined)
  const taken: NumberBlock[] = [...dids, ...single.map(n => ({ first: n, last: n }))]
  const items: FreeNumber[] = []
  let total = 0
  for (const t of trunks)
    for (const block of t.config.numbers ?? []) {
      const end = Number(block.last) + 1
      const used = taken
        .filter(r => overlap(r, block))
        .map(r => ({ from: Number(r.first), to: Number(r.last) }))
        .sort((a, b) => a.from - b.from)
      // Gap by gap, never number by number: a tenant may have hundreds of thousands of them.
      let next = Number(block.first)
      for (const { from, to } of [...used, { from: end, to: end }]) {
        for (let n = next; n < from && items.length < limit; n++) items.push({ number: `+${n}`, trunkId: t.id })
        total += Math.max(0, from - next)
        next = Math.max(next, to + 1)
      }
    }
  return { items, total }
}

/** The reserved numbers (RESERVED_NUMBER) that the last `digits` digits of the numbers first to last make. */
const reservedSuffixes = (first: string, last: string, digits: number): string[] => {
  const found = new Set<string>()
  const from = BigInt(first.slice(1))
  const to = BigInt(last.slice(1))
  for (let n = from; n <= to; n++) {
    const suffix = n.toString().slice(-digits)
    if (RESERVED_NUMBER.test(suffix)) found.add(suffix)
  }
  return [...found]
}

/** Whether two ranges share a number. */
const overlap = (a: NumberBlock, b: NumberBlock) => a.first.length === b.first.length && a.first <= b.last && b.first <= a.last

const blockOf = (b: Record<string, unknown>): NumberBlock => {
  const first = text(b, 'first', v => E164.test(v), 'an E.164 number (+ then 7 to 15 digits, no 0 after +33)')
  if (!first) throw invalid('first: the (first) number is required')
  const last = text(b, 'last', v => E164.test(v), 'an E.164 number (+ then 7 to 15 digits, no 0 after +33)') ?? first
  if (last.length !== first.length || last < first) throw invalid('last: a number of the same length, from first on')
  if (Number(last.slice(1)) - Number(first.slice(1)) + 1 > MAX_RANGE) throw invalid(`last: ${MAX_RANGE} numbers in a range at most`)
  return { first, last }
}

/**
 * The fallback of a trunk or a range of direct numbers (step 6b, FR-C8, `fallbackTarget`): an extension or a ring group
 * of the internal plan, rung inside when a call to a direct number is not answered, finds every phone busy, or cannot
 * reach one; never a number outside (the operator's own forward, set at the operator, is for that: ADR 0017).
 */
const fallback = (b: Record<string, unknown>) =>
  text(b, 'fallbackTarget', v => EXTENSION_FORMAT.test(v) && !RESERVED_NUMBER.test(v), 'an extension or a ring group (2 to 6 digits, the first not 0, not a short number of the French plan)')

/**
 * A range of direct numbers as an administrator writes it (PUT /admin/dids/:id), checked against the trunks and the
 * other ranges of the tenant: no number belongs to two of them.
 */
export const parseDid = (id: string, body: unknown, trunks: readonly Pick<TrunkRecord, 'id'>[], others: readonly DidRange[]): DidRange => {
  if (!TRUNK_ID.test(id)) throw invalid('id: lower case letters, digits and dashes, 32 at most')
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('a direct number is a JSON object')
  const b = body as Record<string, unknown>
  if (typeof b.trunkId !== 'string' || !trunks.some(t => t.id === b.trunkId)) throw invalid('trunkId: one of the trunks')
  const { first, last } = blockOf(b)
  // An extension or a group: the internal plan (2 to 6 digits, not 0 first), never a number that goes out.
  const target = text(b, 'target', v => EXTENSION_FORMAT.test(v), 'an extension or a group number (2 to 6 digits, the first not 0)')
  let suffixDigits: number | undefined
  if (b.suffixDigits !== undefined && b.suffixDigits !== null) {
    if (!Number.isInteger(b.suffixDigits) || (b.suffixDigits as number) < 2 || (b.suffixDigits as number) > 6) throw invalid('suffixDigits: from 2 to 6')
    suffixDigits = b.suffixDigits as number
  }
  if (!target === !suffixDigits) throw invalid('target (an extension or a group) or suffixDigits (the extension is the last digits of the number called), one of them')
  // A short number of the French plan (an emergency number...) rings nobody inside: never the target of a number.
  if (target && RESERVED_NUMBER.test(target)) throw Object.assign(new Error(`target: ${target} is a number the platform sends to the operator (an emergency number, or another short number of the French plan): no extension nor group has it`), { statusCode: 400, code: 'DID_RESERVED' })
  if (suffixDigits) {
    const reserved = reservedSuffixes(first, last, suffixDigits)
    if (reserved.length)
      throw Object.assign(new Error(`suffixDigits: the last ${suffixDigits} digits of these numbers make ${reserved.join(', ')}, which the platform sends to the operator (emergency numbers, or other short numbers of the French plan): take a range without them, or give these numbers a target`), { statusCode: 400, code: 'DID_RESERVED' })
  }
  const clash = others.find(o => o.id !== id && overlap(o, { first, last }))
  if (clash) throw Object.assign(new Error(`${clash.first}${clash.last !== clash.first ? ` to ${clash.last}` : ''} (${clash.id}) has some of these numbers already`), { statusCode: 409, code: 'DID_OVERLAP' })
  // Its own fallback (step 6b), in place of its trunk's: never where the number rings already.
  const fallbackTarget = fallback(b)
  if (fallbackTarget && fallbackTarget === target) throw Object.assign(new Error(`fallbackTarget: ${fallbackTarget} is where the number rings already`), { statusCode: 409, code: 'FALLBACK_LOOP' })
  return { id, trunkId: b.trunkId, first, last, ...(target ? { target } : {}), ...(suffixDigits ? { suffixDigits } : {}), ...(fallbackTarget ? { fallbackTarget } : {}) }
}

/**
 * A site as an administrator writes it (PUT /admin/sites/:id), checked against the trunks and direct numbers of the
 * tenant (step 6c, ADR 0024): its number is E.164 and one of its trunk's (a direct number of it, or its default
 * number), the only numbers the operator takes as the caller of that trunk. Whether its people exist is the route's.
 */
export const parseSite = (id: string, body: unknown, trunks: readonly Pick<TrunkRecord, 'id' | 'config'>[], dids: readonly DidRange[]): EmergencySite => {
  const bad = (message: string) => Object.assign(new Error(message), { statusCode: 400, code: 'SITE_INVALID' })
  if (!TRUNK_ID.test(id)) throw bad('id: lower case letters, digits and dashes, 32 at most')
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('a site is a JSON object')
  const b = body as Record<string, unknown>
  const oneLine = (field: string, max: number) => {
    const v = b[field]
    if (typeof v !== 'string' || !v.trim() || v.trim().length > max || CONTROL.test(v)) throw bad(`${field}: 1 to ${max} characters, on one line`)
    return v.trim()
  }
  const name = oneLine('name', 64)
  const address = oneLine('address', 200)
  const trunk = typeof b.trunkId === 'string' ? trunks.find(t => t.id === b.trunkId) : undefined
  if (!trunk) throw bad('trunkId: one of the trunks')
  const number = typeof b.number === 'string' ? b.number.trim() : ''
  if (!E164.test(number)) throw bad('number: an E.164 number (+ then 7 to 15 digits, no 0 after +33)')
  if (number !== trunk.config.defaultNumber && !inDids(dids.filter(d => d.trunkId === trunk.id), number))
    throw Object.assign(new Error(`number: ${number} is neither a direct number of the trunk ${trunk.id} nor its default number: the operator takes no other number as the caller`), { statusCode: 400, code: 'SITE_NUMBER' })
  const members = b.members ?? []
  if (!Array.isArray(members) || members.length > MAX_SITE_MEMBERS || !members.every(m => typeof m === 'string' && m.length >= 1 && m.length <= 255 && !CONTROL.test(m) && !/\s/.test(m))) throw bad(`members: at most ${MAX_SITE_MEMBERS} user ids`)
  if (new Set(members).size !== members.length) throw bad('members: each person once')
  return { id, name, address, trunkId: trunk.id, number, members: [...(members as string[])].sort() }
}

/** A site as the API shows it. */
export const publicSite = ({ tenantId: _tenant, ...s }: SiteRecord): EmergencySite => s

/** A trunk as the API shows it: never its password, whether it has one. */
export const publicTrunk = (r: TrunkRecord): Trunk => ({ id: r.id, ...r.config, hasPassword: !!r.passwordEnc })

/** A range as the API shows it. */
export const publicDid = ({ tenantId: _tenant, ...d }: DidRecord): DidRange => d

/** The record to keep for a trunk checked by parseTrunk: a new password encrypted, the current one kept, or none. */
export const trunkRecord = (tenantId: string, id: string, parsed: ReturnType<typeof parseTrunk>, current: TrunkRecord | undefined, key: Buffer | undefined): TrunkRecord => {
  if (typeof parsed.password === 'string' && !key) throw Object.assign(new Error('SECRETS_KEY is required to keep the password of a trunk'), { statusCode: 501 })
  const passwordEnc = typeof parsed.password === 'string' ? encrypt(parsed.password, key!) : parsed.password === null ? undefined : current?.passwordEnc
  return { tenantId, id, config: parsed.config, ...(passwordEnc ? { passwordEnc } : {}) }
}

/**
 * The trunk whose number those without a direct number present, and through which they call: the one marked
 * `default`, else the first one.
 */
export const defaultTrunk = (records: readonly TrunkRecord[]): TrunkRecord | undefined => records.find(r => r.config.default) ?? records[0]

/**
 * What the provider is handed, the default trunk first: each trunk with its password in clear (OpenSIPS answers the
 * challenges with it).
 */
export const providerTrunks = (records: readonly TrunkRecord[], key: Buffer | undefined): (Trunk & { password?: string })[] => {
  const first = defaultTrunk(records)
  return [...(first ? [first] : []), ...records.filter(r => r !== first)].map(r => {
    if (r.passwordEnc && !key) throw new Error(`SECRETS_KEY is required to read the password of trunk ${r.id}`)
    return { id: r.id, ...r.config, ...(r.passwordEnc ? { password: decrypt(r.passwordEnc, key!) } : {}) }
  })
}

/**
 * A first trunk from the environment (the pilot kit), when the tenant has none: TRUNK_DOMAIN and TRUNK_DEFAULT_NUMBER
 * at least; TRUNK_AUTH (register by default), TRUNK_ID (operator), TRUNK_NAME, TRUNK_PROXIES and TRUNK_SOURCES
 * (comma-separated), TRUNK_USERNAME, TRUNK_PASSWORD, TRUNK_REALM, TRUNK_REGISTRAR, TRUNK_EXPIRES, TRUNK_CODECS
 * (PCMA,PCMU by default), TRUNK_NUMBER_FORMAT, TRUNK_ASSERT_IDENTITY=1, TRUNK_ALLOWED (comma-separated classes:
 * fixed, mobile, freephone, standard-rate by default; overseas, international on demand), TRUNK_COUNTRIES (with
 * international: the country codes it calls, comma-separated), TRUNK_FALLBACK_TARGET (step 6b: an extension or a ring
 * group); TRUNK_DIDS, comma-separated
 * `FIRST[..LAST]=TARGET` where TARGET is an extension or a group, or `last:N` for the extension made of the last N
 * digits of the number called. Undefined without TRUNK_DOMAIN; throws on anything invalid (named).
 */
export const trunkFromEnv = (env: NodeJS.ProcessEnv): { id: string; parsed: ReturnType<typeof parseTrunk>; dids: DidRange[] } | undefined => {
  if (!env.TRUNK_DOMAIN) return undefined
  const csv = (v: string | undefined) => (v ?? '').split(',').map(s => s.trim()).filter(Boolean)
  const id = env.TRUNK_ID || 'operator'
  if (!TRUNK_ID.test(id)) throw new Error('TRUNK_ID: lower case letters, digits and dashes, 32 at most')
  const at = (what: string) => (err: unknown) => {
    throw new Error(`${what}: ${err instanceof Error ? err.message : String(err)}`)
  }
  let parsed: ReturnType<typeof parseTrunk>
  try {
    parsed = parseTrunk({
      auth: env.TRUNK_AUTH || 'register',
      domain: env.TRUNK_DOMAIN,
      ...(env.TRUNK_NAME ? { name: env.TRUNK_NAME } : {}),
      ...(env.TRUNK_PROXIES ? { proxies: csv(env.TRUNK_PROXIES) } : {}),
      ...(env.TRUNK_SOURCES ? { sources: csv(env.TRUNK_SOURCES) } : {}),
      ...(env.TRUNK_USERNAME ? { username: env.TRUNK_USERNAME } : {}),
      ...(env.TRUNK_PASSWORD ? { password: env.TRUNK_PASSWORD } : {}),
      ...(env.TRUNK_REALM ? { realm: env.TRUNK_REALM } : {}),
      ...(env.TRUNK_REGISTRAR ? { registrar: env.TRUNK_REGISTRAR } : {}),
      ...(env.TRUNK_EXPIRES ? { registerExpires: Number(env.TRUNK_EXPIRES) } : {}),
      codecs: env.TRUNK_CODECS ? csv(env.TRUNK_CODECS) : ['PCMA', 'PCMU'],
      ...(env.TRUNK_NUMBER_FORMAT ? { numberFormat: env.TRUNK_NUMBER_FORMAT } : {}),
      ...(env.TRUNK_ASSERT_IDENTITY === '1' ? { assertIdentity: true } : {}),
      ...(env.TRUNK_ALLOWED ? { allowed: csv(env.TRUNK_ALLOWED) } : {}),
      ...(env.TRUNK_COUNTRIES ? { countries: csv(env.TRUNK_COUNTRIES) } : {}),
      defaultNumber: env.TRUNK_DEFAULT_NUMBER,
      ...(env.TRUNK_FALLBACK_TARGET ? { fallbackTarget: env.TRUNK_FALLBACK_TARGET } : {})
    })
  } catch (err) {
    return at('TRUNK_*')(err)
  }
  const dids: DidRange[] = []
  csv(env.TRUNK_DIDS).forEach((entry, i) => {
    const m = /^(\+[0-9]+)(?:\.\.(\+[0-9]+))?=(?:last:(\d+)|([A-Za-z0-9._+-]+))$/.exec(entry)
    if (!m) throw new Error(`TRUNK_DIDS: "${entry}" is not FIRST[..LAST]=TARGET or FIRST..LAST=last:N`)
    try {
      dids.push(parseDid(`${id}-${i + 1}`, { trunkId: id, first: m[1], ...(m[2] ? { last: m[2] } : {}), ...(m[3] ? { suffixDigits: Number(m[3]) } : { target: m[4] }) }, [{ id }], dids))
    } catch (err) {
      at(`TRUNK_DIDS ${entry}`)(err)
    }
  })
  return { id, parsed, dids }
}
