import type { DidRange } from '@twake/telephony-types'
import { e164Of } from './e164.js'
import { MEMBER, type MemberRecord } from './member-events.js'
import type { Store, TrunkRecord } from './store/types.js'
import { E164, inDids, publicDid } from './trunks.js'

export interface WorkNumber {
  number: string
  extension: string
  trunkId: string
}

/**
 * The work numbers that ring a member, on the trunk whose blocks have the number, else the one of a range that covers
 * it. Not one that neither covers (a mobile, a number at another operator), that several members have, or that an
 * administrator gave a target.
 */
export const readWorkNumbers = async (store: Store, tenantId: string, set?: { trunks: readonly TrunkRecord[]; dids: readonly DidRange[] }): Promise<WorkNumber[]> => {
  const trunks = set?.trunks ?? (await store.listTrunks(tenantId))
  const dids = set?.dids ?? (await store.listDids(tenantId)).map(publicDid)
  const [mappings, records] = await Promise.all([store.listMappings(tenantId), store.listOperatorState(tenantId, MEMBER)])
  const extensions = new Map(mappings.map(m => [m.userId, m.extension]))
  const holders = new Map<string, string[]>()
  for (const { key, value } of records) {
    const member = value as MemberRecord
    const number = member.workPhone && !member.disabled ? e164Of(member.workPhone) : ''
    // Checked as the provider does: it refuses the whole trunk of a number it cannot take.
    if (E164.test(number)) holders.set(number, [...(holders.get(number) ?? []), key.slice(MEMBER.length)])
  }
  const targets = dids.filter(d => d.target !== undefined)
  return [...holders].flatMap(([number, [holder, another]]) => {
    const extension = holder && !another ? extensions.get(holder) : undefined
    if (!extension || inDids(targets, number)) return []
    // The operator would send back a call that could not reach the platform.
    if (trunks.some(t => t.config.operator?.fallback?.number === number)) return []
    const trunkId = trunks.find(t => inDids(t.config.numbers ?? [], number))?.id ?? dids.find(d => inDids([d], number))?.trunkId
    return trunkId ? [{ number, extension, trunkId }] : []
  })
}

/**
 * The direct numbers with the work numbers among them. A range that covers one is cut around it: a number in two ranges
 * would have two extensions, and could be presented by the wrong one.
 */
export const withWorkNumbers = (dids: readonly DidRange[], work: readonly WorkNumber[]): DidRange[] => {
  const sorted = [...work].sort((a, b) => a.number.localeCompare(b.number))
  const cut = dids.flatMap(d => {
    const inside = sorted.filter(w => inDids([d], w.number))
    if (!inside.length) return [d]
    const parts: DidRange[] = []
    let first = Number(d.first)
    for (const end of [...inside.map(w => Number(w.number)), Number(d.last) + 1]) {
      if (first < end) parts.push({ ...d, id: `${d.id}:${first}`, first: `+${first}`, last: `+${end - 1}` })
      first = end + 1
    }
    return parts
  })
  const own = work.map(({ number, extension, trunkId }): DidRange => {
    const fallbackTarget = dids.find(d => inDids([d], number))?.fallbackTarget
    return { id: `work:${number}`, trunkId, first: number, last: number, target: extension, ...(fallbackTarget && fallbackTarget !== extension ? { fallbackTarget } : {}) }
  })
  return [...cut, ...own]
}
