import { randomUUID } from 'node:crypto'
import { LANGUAGE, MEMBER } from './member-events.js'
import { readPlatformQueue, type PlatformQueueClient, type PlatformQueueOptions } from './platform-queue.js'
import type { Store } from './store/types.js'

const THEMES = ['light', 'dark', 'auto'] as const
type Theme = (typeof THEMES)[number]

interface LanguageRecord {
  language: string
  /** None when the person chose none. */
  theme?: Theme
  /** Of the settings it was read in: the common settings raise it at each change. None in what was kept before. */
  version?: number
  /** The name the common settings know the person by. */
  nickname?: string
  /** The "do not disturb" of the settings as last read, null when off. Kept only when the deployment follows it. */
  doNotDisturb?: SaidDoNotDisturb
  /**
   * A change made in Phone and sent to the common settings at `version`, until settings of that version or above tell
   * what became of it. `before`: the value last read when it was sent. `tries`: how many times it was sent.
   */
  sent?: { value: SaidDoNotDisturb; version: number; before: SaidDoNotDisturb; tries: number }
}

/** As the common settings write it: null when off, `until` null when it has no end. */
type SaidDoNotDisturb = { until: string | null } | null
/** A change of settings as the common settings take it (`user.settings.update`). */
export interface SettingsUpdate {
  source: string
  nickname: string
  request_id: string
  timestamp: number
  version: number
  payload: { do_not_disturb: SaidDoNotDisturb }
}
const SENT_TRIES = 3
const same = (a: SaidDoNotDisturb | undefined, b: SaidDoNotDisturb | undefined) => (a?.until ?? null) === (b?.until ?? null) && !a === !b
/** What a member is put in; undefined ends it. `until` absent: no end. */
export type DoNotDisturb = { until?: string }

const LANGUAGE_TAG = /^[a-z]{2,3}([-_][a-z0-9]{2,8})*$/i

/** Undefined: the field is absent, or not one we read. It changes nothing. */
const saidDoNotDisturb = (value: unknown): SaidDoNotDisturb | undefined => {
  if (value === null) return null
  if (typeof value !== 'object') return undefined
  const { until } = value as { until?: unknown }
  if (until === null) return { until: null }
  const at = typeof until === 'string' ? Date.parse(until) : NaN
  return Number.isNaN(at) ? undefined : { until: new Date(at).toISOString() }
}

/** The language and the theme each member chose on the platform, kept from its common settings. */
export class UserLanguages {
  private setDoNotDisturb?: (tenantId: string, userId: string, wanted: DoNotDisturb | undefined) => Promise<void>

  constructor(
    private readonly store: Store,
    /** Whose members are looked at: a message names a person, not their organisation. */
    private readonly tenants: () => readonly string[],
    /** Given: the "do not disturb" of the settings is the member's in Phone too. */
    private readonly doNotDisturb?: {
      now?: () => number
      /** Given: a "do not disturb" turned on or off in Phone is sent to the common settings. */
      publish?: (update: SettingsUpdate) => Promise<void>
      log?: { warn: (o: object, msg: string) => void }
    }
  ) {}

  private on(said: SaidDoNotDisturb | undefined) {
    return !!said && (said.until === null || Date.parse(said.until) > (this.doNotDisturb?.now ?? Date.now)())
  }

  /** How a member is put in "do not disturb", or taken out of it. */
  onDoNotDisturb(set: (tenantId: string, userId: string, wanted: DoNotDisturb | undefined) => Promise<void>) {
    this.setDoNotDisturb = set
  }

  /** A message holds all the settings of someone on the platform, with or without a phone: only a member's is kept. */
  async apply(message: unknown): Promise<void> {
    const { version: said, nickname, payload } = (message ?? {}) as { version?: unknown; nickname?: unknown; payload?: { email?: unknown; language?: unknown; theme?: unknown; do_not_disturb?: unknown } | null }
    const { email, language, theme: chosen } = payload ?? {}
    if (typeof email !== 'string' || !email || typeof language !== 'string' || !LANGUAGE_TAG.test(language)) return
    const theme = THEMES.find(t => t === chosen)
    // Not the timestamp: settings sent again carry the time they are sent, not the one they were changed at.
    const version = typeof said === 'number' ? said : 0
    for (const tenantId of this.tenants())
      for (const key of await this.store.operatorStateWithEmail(tenantId, email)) {
        if (!key.startsWith(MEMBER)) continue
        const userId = key.slice(MEMBER.length)
        const own = `${LANGUAGE}${userId}`
        const resend = await this.oneAtATime(tenantId, userId, async () => {
          const known = (await this.store.getOperatorState(tenantId, own)) as LanguageRecord | undefined
          // Every message carries all the settings: a "do not disturb" is acted on when it is another than the last one
          // read, in settings newer than the last ones read. Settings sent again, or changed in something else, are not.
          const newer = !known || version > (known.version ?? 0)
          const read = this.doNotDisturb && newer ? saidDoNotDisturb(payload?.do_not_disturb) : undefined
          const last = known?.doNotDisturb
          // What became of a change sent from Phone, told by the first settings at its version or above. Its own
          // value: taken, and Phone has it already. The value from before it: not taken (another change had that
          // version), sent again. Any other: chosen elsewhere since, which wins.
          let sent = known?.sent
          let again: SaidDoNotDisturb | undefined
          // Settings older than a change sent tell nothing of it, and are not acted on: its own answer follows.
          let ours = !!sent && version < sent.version
          if (sent && newer && version >= sent.version) {
            const now = read ?? null
            ours = same(now, sent.value) || same(now, sent.before)
            if (same(now, sent.before) && !same(now, sent.value) && sent.tries < SENT_TRIES) again = sent.value
            else if (ours && !same(now, sent.value)) this.doNotDisturb?.log?.warn({ tenantId, userId }, 'a "do not disturb" chosen in Phone was not taken by the common settings')
            sent = again !== undefined ? { ...sent, version: version + 1, tries: sent.tries + 1 } : undefined
          }
          if (read !== undefined && !ours && !same(read, last)) await this.follow(tenantId, key, userId, read, last)
          const doNotDisturb = read !== undefined ? read : last
          const name = typeof nickname === 'string' && nickname ? nickname : known?.nickname
          if (version >= (known?.version ?? 0))
            await this.store.putOperatorState(tenantId, own, { language, ...(theme ? { theme } : {}), version, ...(name ? { nickname: name } : {}), ...(doNotDisturb !== undefined ? { doNotDisturb } : {}), ...(sent ? { sent } : {}) } satisfies LanguageRecord)
          return again !== undefined && sent && name ? { name, version: sent.version, value: again } : undefined
        })
        // Not waited for: a broker that does not answer must not stop the settings that follow from being read.
        if (resend) void this.publish(tenantId, userId, resend.name, resend.version, resend.value)
      }
  }

  private readonly queues = new Map<string, Promise<unknown>>()

  /**
   * One read and write of a member's record at a time in this Gateway: settings read and a choice made in Phone both
   * write it whole. Nothing is sent from inside.
   */
  private oneAtATime<T>(tenantId: string, userId: string, run: () => Promise<T>): Promise<T> {
    const key = `${tenantId}\n${userId}`
    const next = (this.queues.get(key) ?? Promise.resolve()).then(run)
    const settled = next.catch(() => undefined)
    this.queues.set(key, settled)
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key)
    })
    return next
  }

  /** On: the member is in it until that date. Off: only one that was on ends. A date already past is off. */
  private async follow(tenantId: string, key: string, userId: string, read: SaidDoNotDisturb, last: SaidDoNotDisturb | undefined) {
    if (!this.on(read) && !this.on(last)) return
    const member = (await this.store.getOperatorState(tenantId, key)) as { deleted?: true; disabled?: true } | undefined
    if (!member || member.deleted || member.disabled) return
    await this.setDoNotDisturb?.(tenantId, userId, this.on(read) ? (read?.until ? { until: read.until } : {}) : undefined)
  }

  /**
   * A member turned "do not disturb" on or off in Phone: said to the common settings, at the version after the last
   * settings read for them. Nothing was ever read for them: nothing is said. Off is said only when the last value
   * known was on. Never throws: Phone's own status holds whatever becomes of this.
   */
  async chosen(tenantId: string, userId: string, wanted: DoNotDisturb | undefined): Promise<void> {
    if (!this.doNotDisturb?.publish) return
    try {
      const own = `${LANGUAGE}${userId}`
      // The date as the common settings take it, and as they give it back: UTC, ending in Z.
      const value: SaidDoNotDisturb = wanted ? { until: wanted.until ? new Date(wanted.until).toISOString() : null } : null
      const send = await this.oneAtATime(tenantId, userId, async () => {
        const known = (await this.store.getOperatorState(tenantId, own)) as LanguageRecord | undefined
        if (!known?.nickname || known.version === undefined) return undefined
        const current = known.sent ? known.sent.value : (known.doNotDisturb ?? null)
        if (same(value, current) || (!value && !this.on(current))) return undefined
        const version = (known.sent?.version ?? known.version) + 1
        await this.store.putOperatorState(tenantId, own, { ...known, sent: { value, version, before: known.sent?.before ?? known.doNotDisturb ?? null, tries: 1 } } satisfies LanguageRecord)
        return { nickname: known.nickname, version }
      })
      if (send) await this.publish(tenantId, userId, send.nickname, send.version, value)
    } catch (err) {
      this.doNotDisturb.log?.warn({ err, tenantId, userId }, 'a "do not disturb" chosen in Phone not said to the common settings')
    }
  }

  private async publish(tenantId: string, userId: string, nickname: string, version: number, value: SaidDoNotDisturb) {
    const update: SettingsUpdate = { source: 'twake-phone', nickname, request_id: randomUUID(), timestamp: (this.doNotDisturb?.now ?? Date.now)(), version, payload: { do_not_disturb: value } }
    await this.doNotDisturb?.publish?.(update).catch((err: unknown) => this.doNotDisturb?.log?.warn({ err, tenantId, userId }, 'a "do not disturb" chosen in Phone not sent to the common settings'))
  }

  async of(tenantId: string, userId: string): Promise<{ language?: string; theme?: Theme }> {
    const known = (await this.store.getOperatorState(tenantId, `${LANGUAGE}${userId}`)) as LanguageRecord | undefined
    return known ? { language: known.language, ...(known.theme ? { theme: known.theme } : {}) } : {}
  }
}

export const consumeUserSettings = (client: PlatformQueueClient, exchange: string, languages: UserLanguages, options?: PlatformQueueOptions) =>
  readPlatformQueue(client, { exchange, routingKey: 'user.settings.updated', queue: 'twake-phone.user-settings' }, (_, message) => languages.apply(message), options)
