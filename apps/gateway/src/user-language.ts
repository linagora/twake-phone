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
}

/** As the common settings write it: null when off, `until` null when it has no end. */
type SaidDoNotDisturb = { until: string | null } | null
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
    private readonly doNotDisturb?: { now?: () => number }
  ) {}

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
        const known = (await this.store.getOperatorState(tenantId, own)) as LanguageRecord | undefined
        // Every message carries all the settings: a "do not disturb" is acted on when it is another than the last one
        // read, in settings newer than the last ones read. Settings sent again, or changed in something else, are not.
        const newer = !known || version > (known.version ?? 0)
        const read = this.doNotDisturb && newer ? saidDoNotDisturb(payload?.do_not_disturb) : undefined
        const last = known?.doNotDisturb
        if (read !== undefined && JSON.stringify(read) !== JSON.stringify(last)) await this.follow(tenantId, key, userId, read, last)
        const doNotDisturb = read !== undefined ? read : last
        if (version >= (known?.version ?? 0))
          await this.store.putOperatorState(tenantId, own, { language, ...(theme ? { theme } : {}), version, ...(typeof nickname === 'string' && nickname ? { nickname } : {}), ...(doNotDisturb !== undefined ? { doNotDisturb } : {}) } satisfies LanguageRecord)
      }
  }

  /** On: the member is in it until that date. Off: only one that was on ends. A date already past is off. */
  private async follow(tenantId: string, key: string, userId: string, read: SaidDoNotDisturb, last: SaidDoNotDisturb | undefined) {
    const now = (this.doNotDisturb?.now ?? Date.now)()
    const on = (said: SaidDoNotDisturb | undefined) => !!said && (said.until === null || Date.parse(said.until) > now)
    if (!on(read) && !on(last)) return
    const member = (await this.store.getOperatorState(tenantId, key)) as { deleted?: true; disabled?: true } | undefined
    if (!member || member.deleted || member.disabled) return
    await this.setDoNotDisturb?.(tenantId, userId, on(read) ? (read?.until ? { until: read.until } : {}) : undefined)
  }

  async of(tenantId: string, userId: string): Promise<{ language?: string; theme?: Theme }> {
    const known = (await this.store.getOperatorState(tenantId, `${LANGUAGE}${userId}`)) as LanguageRecord | undefined
    return known ? { language: known.language, ...(known.theme ? { theme: known.theme } : {}) } : {}
  }
}

export const consumeUserSettings = (client: PlatformQueueClient, exchange: string, languages: UserLanguages, options?: PlatformQueueOptions) =>
  readPlatformQueue(client, { exchange, routingKey: 'user.settings.updated', queue: 'twake-phone.user-settings' }, (_, message) => languages.apply(message), options)
