import { e164Of } from './e164.js'
import { MEMBER, nameOf, type MemberRecord } from './member-events.js'
import type { Store } from './store/types.js'

/** One read of an organisation serves every number asked meanwhile: a call to a group wakes all its members at once. */
const KEPT_MS = 10_000

export class MemberNames {
  private readonly reads = new Map<string, { until: number; names: Promise<Map<string, string | undefined>> }>()

  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now
  ) {}

  /** Keyed by the number as given. A number several members have names nobody. */
  async of(tenantId: string, numbers: Iterable<string | undefined>): Promise<Map<string, string>> {
    const asked = [...new Set(numbers)].filter((n): n is string => !!n)
    if (!asked.length) return new Map()
    const known = await this.known(tenantId)
    return new Map(
      asked.flatMap(n => {
        const name = known.get(e164Of(n))
        return name ? [[n, name] as const] : []
      })
    )
  }

  private known(tenantId: string) {
    const kept = this.reads.get(tenantId)
    if (kept && kept.until > this.now()) return kept.names
    const read = { until: this.now() + KEPT_MS, names: this.read(tenantId) }
    this.reads.set(tenantId, read)
    read.names.catch(() => {
      if (this.reads.get(tenantId) === read) this.reads.delete(tenantId)
    })
    return read.names
  }

  private async read(tenantId: string) {
    const [mappings, records] = await Promise.all([this.store.listMappings(tenantId), this.store.listOperatorState(tenantId, MEMBER)])
    const names = new Map<string, string | undefined>()
    const hold = (number: string, name: string | undefined) => names.set(number, names.has(number) ? undefined : name)
    for (const m of mappings) hold(m.extension, m.displayName)
    for (const { value } of records) {
      const member = value as MemberRecord
      const number = member.workPhone && !member.disabled ? e164Of(member.workPhone) : ''
      if (number.startsWith('+')) hold(number, nameOf(member))
    }
    return names
  }
}
