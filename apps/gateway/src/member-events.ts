import { DeadLetterError, type RabbitMQClient } from '@linagora/rabbitmq-client'
import { EXTENSION_FORMAT, isReservedNumber } from '@twake/telephony-types'
import type { Store, UserMapping } from './store/types.js'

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
}

export const MEMBER = 'member:'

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
    const at = Date.parse(text(body.timestamp) ?? '') || 0
    const next = follow(event, before, body, at)
    if (!next) return 'ignored'
    if (!at) log?.warn({ tenantId, userId, event }, 'member event: no valid timestamp, counted as the oldest')

    const asked = next.disabled ? undefined : next.extension
    const refusal = asked && asked !== current?.extension ? await this.refusal(tenantId, userId, asked) : undefined
    const extension = refusal ? undefined : asked
    if (refusal) log?.warn({ tenantId, userId, extension: asked, reason: refusal }, 'member event: extension refused')

    const moved = current?.extension !== extension
    const name = nameOf(next)
    const renamed = current?.source === 'event' && !!name && name !== current.displayName
    if (moved && extension && this.opts.serves?.(tenantId) === false) log?.warn({ tenantId, userId, extension }, 'member event: extension given in an organisation that no telephony provider serves')
    // Before the mapping: an event given again after a crash in between still finds the mapping to move, and says so.
    await store.putOperatorState(tenantId, key, next)
    if (moved || renamed || next.deleted) {
      const waiting = moved && current ? await this.waitingFor(tenantId, current.extension, userId) : undefined
      const { failed } = await store.applyMappings(tenantId, {
        remove: moved || next.deleted ? [{ userId, left: !!next.deleted }] : [],
        write: [...(extension ? [this.mapping(tenantId, userId, extension, name)] : []), ...(waiting ? [waiting] : [])]
      })
      // Even with a write refused: the removals are done, and the event given again would not see them.
      if (moved || renamed) this.tell(tenantId, moved ? [current?.extension, extension].filter((e): e is string => !!e).sort() : [])
      if (failed[0]) throw failed[0].err
    }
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

  private tell(tenantId: string, extensions: string[]) {
    for (const listener of this.listeners) {
      try {
        listener(tenantId, extensions)
      } catch (err) {
        this.opts.log?.error({ err }, 'member event: a listener failed')
      }
    }
  }
}

export type MemberEventsClient = Pick<RabbitMQClient, 'init' | 'subscribe' | 'close'>

/** PostgreSQL refuses the values themselves (class 22, data exception): it will each time. */
const isBadData = (err: unknown) => /^22/.test(String((err as { code?: unknown } | null)?.code))

/**
 * One queue, read by one Gateway of the deployment, one message at a time: a member's events apply in the order they
 * happened. A message that cannot be applied (the database down) is tried again until it is, for the same reason.
 */
export const consumeMemberEvents = (client: MemberEventsClient, accounts: MemberAccounts, { retryMs = 10_000, log }: { retryMs?: number; log?: MemberAccountsOptions['log'] } = {}) => {
  let closed = false
  let timer: NodeJS.Timeout | undefined
  const handle = async (message: unknown, { routingKey }: { routingKey: string }) => {
    try {
      await accounts.apply(routingKey, message)
    } catch (err) {
      throw isBadData(err) ? new DeadLetterError((err as Error).message) : err
    }
  }
  const connect = async (): Promise<void> => {
    try {
      await client.init()
      await client.subscribe('b2b', 'b2b.member.*', 'twake-phone.members', handle, {
        deadLetterExchange: 'twake-phone.dlx',
        passiveExchanges: true,
        concurrency: 1,
        maxRetries: Infinity,
        maxRetryDelay: 60_000,
        // RabbitMQ 4 drops a message given back 20 times unless told otherwise; 3.13 refuses the -1 that means never.
        queueArguments: { 'x-single-active-consumer': true, 'x-delivery-limit': 1_000_000 }
      })
    } catch (err) {
      if (closed) return
      log?.warn({ err }, 'member events: not listening, trying again')
      timer = setTimeout(() => void connect(), retryMs)
      timer.unref()
    }
  }
  void connect()
  return {
    close: async () => {
      closed = true
      clearTimeout(timer)
      await client.close()
    }
  }
}
