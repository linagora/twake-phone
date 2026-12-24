import { e164Of } from './e164.js'
import { MEMBER, nameOf, type MemberRecord } from './member-events.js'
import type { Store } from './store/types.js'

/** One read of an organisation serves every number asked meanwhile: a call to a group wakes all its members at once. */
const KEPT_MS = 10_000

export interface Colleague {
  name: string
  email?: string
  /** Answers 404 while they have no picture. */
  avatarUrl?: string
  extension?: string
}

interface Known {
  byNumber: Map<string, Colleague | undefined>
  byEmail: Map<string, Partial<Colleague> | undefined>
}

const WORKPLACE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i

/** Everything but the name. Their Twake Workplace serves their picture. */
const detailsOf = ({ email, workspaceUrl }: MemberRecord, extension: string | undefined): Omit<Colleague, 'name'> => ({
  ...(email ? { email: email.toLowerCase() } : {}),
  ...(workspaceUrl && WORKPLACE.test(workspaceUrl) ? { avatarUrl: `https://${workspaceUrl}/public/avatar?fallback=404` } : {}),
  ...(extension ? { extension } : {})
})

export class MemberNames {
  private readonly reads = new Map<string, { until: number; known: Promise<Known> }>()

  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now
  ) {}

  /** Keyed by the number as given. A number several members have names nobody. */
  async of(tenantId: string, numbers: Iterable<string | undefined>): Promise<Map<string, Colleague>> {
    const asked = [...new Set(numbers)].filter((n): n is string => !!n)
    if (!asked.length) return new Map()
    const { byNumber } = await this.known(tenantId)
    return new Map(
      asked.flatMap(n => {
        const colleague = byNumber.get(e164Of(n))
        return colleague ? [[n, colleague] as const] : []
      })
    )
  }

  /**
   * Keyed by the lowercased email. An email several members have is nobody's. Without a name when the platform gave none:
   * their username is no better than what the asker knows.
   */
  async byEmail(tenantId: string): Promise<Known['byEmail']> {
    return (await this.known(tenantId)).byEmail
  }

  private known(tenantId: string) {
    const kept = this.reads.get(tenantId)
    if (kept && kept.until > this.now()) return kept.known
    const read = { until: this.now() + KEPT_MS, known: this.read(tenantId) }
    this.reads.set(tenantId, read)
    read.known.catch(() => {
      if (this.reads.get(tenantId) === read) this.reads.delete(tenantId)
    })
    return read.known
  }

  private async read(tenantId: string): Promise<Known> {
    const [mappings, records] = await Promise.all([this.store.listMappings(tenantId), this.store.listOperatorState(tenantId, MEMBER)])
    const members = new Map(records.map(({ key, value }) => [key.slice(MEMBER.length), value as MemberRecord]))
    const extensions = new Map(mappings.map(m => [m.userId, m.extension]))
    const byNumber: Known['byNumber'] = new Map()
    const byEmail: Known['byEmail'] = new Map()
    const hold = (number: string, name: string | undefined, details: Omit<Colleague, 'name'>) => byNumber.set(number, name && !byNumber.has(number) ? { name, ...details } : undefined)
    for (const m of mappings) hold(m.extension, m.displayName, detailsOf(members.get(m.userId) ?? {}, m.extension))
    for (const [userId, member] of members) {
      if (member.disabled || member.deleted) continue
      const number = member.workPhone ? e164Of(member.workPhone) : ''
      const details = detailsOf(member, extensions.get(userId))
      if (number.startsWith('+')) hold(number, nameOf(member), details)
      const { displayName: name } = member
      if (details.email) byEmail.set(details.email, byEmail.has(details.email) ? undefined : { ...(name ? { name } : {}), ...details })
    }
    return { byNumber, byEmail }
  }
}
