import { EXTENSION_FORMAT, isReservedNumber } from '@twake/telephony-types'
import { e164Of } from './e164.js'
import { readPlatformQueue, type PlatformQueueClient, type PlatformQueueOptions } from './platform-queue.js'
import { forgetBrowsers } from './push.js'
import type { Store, UserMapping } from './store/types.js'
import { E164 } from './trunks.js'

/** `refused`: the member keeps no extension, the one asked for cannot be theirs. */
export type MemberOutcome = 'applied' | 'unchanged' | 'refused' | 'ignored'

export interface MemberAccountsOptions {
  store: Store
  /** The numbers of an organisation that are not extensions (its groups, its call flows). */
  reserved: (tenantId: string) => Promise<Iterable<string>>
  serves?: (tenantId: string) => boolean
  log?: { warn: (o: object, msg: string) => void; error: (o: object, msg: string) => void }
  now?: () => Date
}

/** What the platform said of a member. Kept because `enabled` does not say the numbers again. */
export interface MemberRecord {
  username?: string
  email?: string
  /** The host of their Twake Workplace, which every event says once it exists. */
  workspaceUrl?: string
  displayName?: string
  extension?: string
  workPhone?: string
  disabled?: true
  /** Kept once they are deleted, without anything that names them: an older event cannot bring them back. */
  deleted?: true
  /** When what is known of each was said (ms), `account` for created, disabled, enabled and deleted. */
  at?: Partial<Record<'account' | 'username' | 'email' | 'workspaceUrl' | 'displayName' | 'extension' | 'workPhone', number>>
  /** What they left was erased (member-erasure.ts) for the deletion said at this time (ms): not done again. */
  erased?: number
}

export const MEMBER = 'member:'
/** Their language on the platform (`user-language.ts`), beside the record and not in it: the two are written by different queues. */
export const LANGUAGE = 'language:'

/** How far the platform's clock may be ahead of this one before the date of an event is no longer believed. */
const CLOCK_TOLERANCE_MS = 60_000

const text = (v: unknown) => (typeof v === 'string' ? v : undefined)

export const nameOf = (member: MemberRecord) => member.displayName ?? member.username

/**
 * The record after an event said at `at`, undefined for an event that says nothing of the phone. What is older than
 * what is known changes nothing; at the same time it does, for an event given again.
 */
const follow = (event: string, before: MemberRecord, message: Record<string, unknown>, at: number): MemberRecord | undefined => {
  if (!['created', 'updated', 'disabled', 'enabled', 'deleted'].some(e => event === `b2b.member.${e}`)) return undefined
  if (before.deleted && (event !== 'b2b.member.created' || at <= (before.at?.account ?? 0))) return before
  const { deleted, ...known } = before
  const next: MemberRecord = { ...known, at: { ...known.at, ...(deleted ? { account: at } : {}) } }
  const isNews = (what: keyof NonNullable<MemberRecord['at']>) => {
    if (at < (next.at?.[what] ?? 0)) return false
    next.at = { ...next.at, [what]: at }
    return true
  }
  if (event !== 'b2b.member.updated' && isNews('account')) {
    if (event === 'b2b.member.deleted') return { deleted: true, at: { account: at, username: at, email: at, workspaceUrl: at, displayName: at, extension: at, workPhone: at } }
    if (event === 'b2b.member.disabled') next.disabled = true
    if (event === 'b2b.member.enabled') delete next.disabled
  }
  for (const field of ['username', 'email', 'workspaceUrl'] as const) {
    const value = text(message[field])
    if (value && isNews(field)) next[field] = value
  }
  if (event === 'b2b.member.created' || event === 'b2b.member.updated')
    for (const field of ['displayName', 'extension', 'workPhone'] as const) {
      const value = text(message[field])
      if (value === undefined || !isNews(field)) continue
      if (value) next[field] = value
      else delete next[field]
    }
  return next
}

/** The user ↔ extension mappings, kept from the member events of the platform (ADR 081 of twake-adr). */
export class MemberAccounts {
  private readonly listeners: ((tenantId: string, extensions: string[]) => void)[] = []
  private readonly numbersListeners: ((tenantId: string) => void)[] = []

  private inTurn = <T>(_tenantId: string, run: () => Promise<T>): Promise<T> => run()

  constructor(private readonly opts: MemberAccountsOptions) {}

  /** The turns group writes take in each organisation: a number is never given to a group and to a member at once. */
  useTurns(inTurn: <T>(tenantId: string, run: () => Promise<T>) => Promise<T>) {
    this.inTurn = inTurn
  }

  /** Whether the platform still has this person, with or without an extension. */
  async lists(tenantId: string, userId: string): Promise<boolean> {
    const record = (await this.opts.store.getOperatorState(tenantId, `${MEMBER}${userId}`)) as MemberRecord | undefined
    return !!record && !record.deleted
  }

  /** Called with the extensions that passed to someone else or to nobody; with none when a holder's name changed. */
  onChange(listener: (tenantId: string, extensions: string[]) => void) {
    this.listeners.push(listener)
  }

  /** Called when the extension a work number rings may have changed (readWorkNumbers). */
  onNumbersChange(listener: (tenantId: string) => void) {
    this.numbersListeners.push(listener)
  }

  /** Applying an event again changes nothing. Rejects when the store fails: the event is to be given again. */
  async apply(event: string, message: unknown): Promise<MemberOutcome> {
    const body = (typeof message === 'object' && message !== null ? message : {}) as Record<string, unknown>
    const tenantId = text(body.organizationId)
    // The LDAP entryUUID, which the SSO gives as the user's id: never given to someone else, unlike a username.
    const userId = text(body.uuid)
    if (!tenantId || !userId) return 'ignored'
    return this.inTurn(tenantId, () => this.applyTo(tenantId, userId, event, body))
  }

  private async applyTo(tenantId: string, userId: string, event: string, body: Record<string, unknown>): Promise<MemberOutcome> {
    const { store, log } = this.opts
    const key = `${MEMBER}${userId}`
    const current = await store.getMappingByUser(tenantId, userId)
    // Without a record yet, the extension they already have is theirs until an event says otherwise.
    const before = ((await store.getOperatorState(tenantId, key)) as MemberRecord | undefined) ?? (current ? { extension: current.extension } : {})
    // Without a valid time it counts as the oldest: the time it arrived would make it win over everything said before.
    // But for one that takes the phone away, which counts as said when the last one about the account was: it is
    // applied, and what is said later is followed. One dated after now would keep the later ones out: said now.
    const said = Date.parse(text(body.timestamp) ?? '') || 0
    const now = this.now().getTime()
    const ahead = said > now + CLOCK_TOLERANCE_MS
    const takesAway = event === 'b2b.member.disabled' || event === 'b2b.member.deleted'
    const at = ahead ? now : said || (takesAway ? (before.at?.account ?? 0) : 0)
    const next = follow(event, before, body, at)
    if (!next) return 'ignored'
    if (!said) log?.warn({ tenantId, event }, takesAway ? 'member event: no valid timestamp, applied all the same' : 'member event: no valid timestamp, counted as the oldest')
    if (ahead) log?.warn({ tenantId, event }, 'member event: dated after now, counted as said now')

    const asked = next.disabled ? undefined : next.extension
    const refusal = asked && asked !== current?.extension ? await this.refusal(tenantId, userId, asked) : undefined
    const extension = refusal ? undefined : asked
    if (refusal) log?.warn({ tenantId, userId, extension: asked, reason: refusal }, 'member event: extension refused')

    const moved = current?.extension !== extension
    const name = nameOf(next)
    const renamed = current?.source === 'event' && !!name && name !== current.displayName
    if (moved && extension && this.opts.serves?.(tenantId) === false) log?.warn({ tenantId, userId, extension }, 'member event: extension given in an organisation that no telephony provider serves')
    const numbersMoved = before.workPhone !== next.workPhone || before.disabled !== next.disabled
    // Before the record: an event given again after a crash in between still finds the numbers to say.
    if (numbersMoved || !current !== !extension)
      for (const number of new Set([before.workPhone, next.workPhone].map(n => e164Of(n ?? '')))) if (E164.test(number)) await store.numberChanged(tenantId, number)
    // Before the mapping: an event given again after a crash in between still finds the mapping to move, and says so.
    await store.putOperatorState(tenantId, key, next)
    if (next.deleted) await store.deleteOperatorState(tenantId, `${LANGUAGE}${userId}`)
    if (moved || renamed || next.deleted) {
      const waiting = moved && current ? await this.waitingFor(tenantId, current.extension, userId) : undefined
      const { failed } = await store.applyMappings(tenantId, {
        remove: moved || next.deleted ? [{ userId, left: !!next.deleted }] : [],
        write: [...(extension ? [this.mapping(tenantId, userId, extension, name)] : []), ...(waiting ? [waiting] : [])]
      })
      // Here and not at a reconciliation: a suspended organisation has none.
      if (next.deleted) await forgetBrowsers(store, tenantId, [userId])
      // Even with a write refused: the removals are done, and the event given again would not see them.
      if (moved || renamed) this.tell(this.listeners, tenantId, moved ? [current?.extension, extension].filter((e): e is string => !!e).sort() : [])
      if (moved) this.tell(this.numbersListeners, tenantId)
      if (failed[0]) throw failed[0].err
    }
    if (!moved && numbersMoved) this.tell(this.numbersListeners, tenantId)
    return refusal ? 'refused' : moved || renamed ? 'applied' : 'unchanged'
  }

  private mapping(tenantId: string, userId: string, extension: string, displayName: string | undefined): UserMapping {
    return { tenantId, userId, extension, ...(displayName ? { displayName } : {}), source: 'event', syncedAt: this.now().toISOString() }
  }

  private now(): Date {
    return this.opts.now?.() ?? new Date()
  }

  /** Who was refused this extension while `holder` had it: two members who swap theirs are told of one after the other. */
  private async waitingFor(tenantId: string, extension: string, holder: string): Promise<UserMapping | undefined> {
    for (const { key, value } of await this.opts.store.listOperatorState(tenantId, MEMBER)) {
      const member = value as MemberRecord
      const userId = key.slice(MEMBER.length)
      if (userId !== holder && !member.disabled && member.extension === extension) return this.mapping(tenantId, userId, extension, nameOf(member))
    }
    return undefined
  }

  private async refusal(tenantId: string, userId: string, extension: string): Promise<string | undefined> {
    if (!EXTENSION_FORMAT.test(extension)) return 'invalid'
    if (isReservedNumber(extension)) return 'public number'
    if (new Set(await this.opts.reserved(tenantId)).has(extension)) return 'group'
    const holder = await this.opts.store.getMappingByExtension(tenantId, extension)
    return holder && holder.userId !== userId ? 'taken' : undefined
  }

  private tell<A extends unknown[]>(listeners: ((...args: A) => void)[], ...args: A) {
    for (const listener of listeners) {
      try {
        listener(...args)
      } catch (err) {
        this.opts.log?.error({ err }, 'member event: a listener failed')
      }
    }
  }
}

export const consumeMemberEvents = (client: PlatformQueueClient, accounts: MemberAccounts, options?: PlatformQueueOptions) =>
  readPlatformQueue(client, { exchange: 'b2b', routingKey: 'b2b.member.*', queue: 'twake-phone.members' }, (event, message) => accounts.apply(event, message), options)
