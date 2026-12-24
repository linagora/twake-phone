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
}

const LANGUAGE_TAG = /^[a-z]{2,3}([-_][a-z0-9]{2,8})*$/i

/** The language and the theme each member chose on the platform, kept from its common settings. */
export class UserLanguages {
  constructor(
    private readonly store: Store,
    /** Whose members are looked at: a message names a person, not their organisation. */
    private readonly tenants: () => readonly string[]
  ) {}

  /** A message holds all the settings of someone on the platform, with or without a phone: only a member's is kept. */
  async apply(message: unknown): Promise<void> {
    const { version: said, payload } = (message ?? {}) as { version?: unknown; payload?: { email?: unknown; language?: unknown; theme?: unknown } | null }
    const { email, language, theme: chosen } = payload ?? {}
    if (typeof email !== 'string' || !email || typeof language !== 'string' || !LANGUAGE_TAG.test(language)) return
    const theme = THEMES.find(t => t === chosen)
    // Not the timestamp: settings sent again carry the time they are sent, not the one they were changed at.
    const version = typeof said === 'number' ? said : 0
    for (const tenantId of this.tenants())
      for (const key of await this.store.operatorStateWithEmail(tenantId, email)) {
        if (!key.startsWith(MEMBER)) continue
        const own = `${LANGUAGE}${key.slice(MEMBER.length)}`
        const known = (await this.store.getOperatorState(tenantId, own)) as LanguageRecord | undefined
        if (version >= (known?.version ?? 0)) await this.store.putOperatorState(tenantId, own, { language, ...(theme ? { theme } : {}), version } satisfies LanguageRecord)
      }
  }

  async of(tenantId: string, userId: string): Promise<{ language?: string; theme?: Theme }> {
    const known = (await this.store.getOperatorState(tenantId, `${LANGUAGE}${userId}`)) as LanguageRecord | undefined
    return known ? { language: known.language, ...(known.theme ? { theme: known.theme } : {}) } : {}
  }
}

export const consumeUserSettings = (client: PlatformQueueClient, exchange: string, languages: UserLanguages, options?: PlatformQueueOptions) =>
  readPlatformQueue(client, { exchange, routingKey: 'user.settings.updated', queue: 'twake-phone.user-settings' }, (_, message) => languages.apply(message), options)
