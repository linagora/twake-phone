import { LANGUAGE, MEMBER, type MemberRecord } from './member-events.js'
import { readPlatformQueue, type PlatformQueueClient, type PlatformQueueOptions } from './platform-queue.js'
import type { Store } from './store/types.js'

interface LanguageRecord {
  language: string
  /** When the platform said it (ms). */
  at: number
}

const LANGUAGE_TAG = /^[a-z]{2,3}([-_][a-z0-9]{2,8})*$/i

/** The language each member chose on the platform, kept from its common settings. */
export class UserLanguages {
  constructor(
    private readonly store: Store,
    /** Whose members are looked at: a message names a person, not their organisation. */
    private readonly tenants: () => readonly string[]
  ) {}

  /** A message holds all the settings of someone on the platform, with or without a phone: only a member's is kept. */
  async apply(message: unknown): Promise<void> {
    const { timestamp, payload } = (message ?? {}) as { timestamp?: unknown; payload?: { email?: unknown; language?: unknown } | null }
    const { email, language } = payload ?? {}
    if (typeof email !== 'string' || !email || typeof language !== 'string' || !LANGUAGE_TAG.test(language)) return
    const at = typeof timestamp === 'number' ? timestamp : 0
    for (const tenantId of this.tenants())
      for (const { key, value } of await this.store.listOperatorState(tenantId, MEMBER)) {
        if ((value as MemberRecord).email?.toLowerCase() !== email.toLowerCase()) continue
        const own = `${LANGUAGE}${key.slice(MEMBER.length)}`
        const known = (await this.store.getOperatorState(tenantId, own)) as LanguageRecord | undefined
        if (at >= (known?.at ?? 0)) await this.store.putOperatorState(tenantId, own, { language, at } satisfies LanguageRecord)
      }
  }

  async of(tenantId: string, userId: string): Promise<string | undefined> {
    return ((await this.store.getOperatorState(tenantId, `${LANGUAGE}${userId}`)) as LanguageRecord | undefined)?.language
  }
}

export const consumeUserSettings = (client: PlatformQueueClient, exchange: string, languages: UserLanguages, options?: PlatformQueueOptions) =>
  readPlatformQueue(client, { exchange, routingKey: 'user.settings.updated', queue: 'twake-phone.user-settings' }, (_, message) => languages.apply(message), options)
