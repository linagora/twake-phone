import type { DidRange } from '@twake/telephony-types'
import { e164Of } from './e164.js'
import { MEMBER, type MemberRecord } from './member-events.js'
import type { Store, TrunkRecord, UserMapping } from './store/types.js'
import { E164, inDids, publicDid } from './trunks.js'

export interface WorkNumber {
  number: string
  extension: string
  trunkId: string
}

/** Why the work number of a member who has an extension does not ring it. */
export type LeftOutReason = 'several members have it' | 'an administrator gave it a target' | 'fallback at the operator' | 'no trunk covers it' | 'its trunk is left out' | 'waiting for the platform' | 'refused by the platform'

interface SortedWorkNumbers {
  work: WorkNumber[]
  leftOut: Map<string, LeftOutReason>
}

type DeclaredNumbers = { trunks: readonly TrunkRecord[]; dids: readonly DidRange[] }

/**
 * The work numbers that ring a member, on the trunk whose blocks have the number, else the one of a range that covers
 * it. Not one that neither covers (a mobile, a number at another operator), that several members have, or that an
 * administrator gave a target.
 */
export const readWorkNumbers = async (store: Store, tenantId: string, set?: DeclaredNumbers): Promise<WorkNumber[]> => (await sortWorkNumbers(store, tenantId, set)).work

/** The work numbers that ring a member, and those that do not, with the reason. */
export const sortWorkNumbers = async (store: Store, tenantId: string, set?: DeclaredNumbers): Promise<SortedWorkNumbers> => {
  const trunks = set?.trunks ?? (await store.listTrunks(tenantId))
  const dids = set?.dids ?? (await store.listDids(tenantId)).map(publicDid)
  const [mappings, members] = await Promise.all([store.listMappings(tenantId), store.listOperatorState(tenantId, MEMBER)])
  return workNumbersOf({ trunks, dids, mappings, members })
}

interface WorkNumberSources {
  trunks: readonly Pick<TrunkRecord, 'id' | 'config'>[]
  dids: readonly Pick<DidRange, 'trunkId' | 'first' | 'last' | 'target'>[]
  mappings: readonly Pick<UserMapping, 'userId' | 'extension'>[]
  members: readonly { key: string; value: unknown }[]
}

const workNumbersOf = ({ trunks, dids, mappings, members }: WorkNumberSources): SortedWorkNumbers => {
  const extensions = new Map(mappings.map(m => [m.userId, m.extension]))
  const holders = new Map<string, string[]>()
  for (const { key, value } of members) {
    const member = value as MemberRecord
    const number = member.workPhone && !member.disabled ? e164Of(member.workPhone) : ''
    // Checked as the provider does: it refuses the whole trunk of a number it cannot take.
    if (E164.test(number)) holders.set(number, [...(holders.get(number) ?? []), key.slice(MEMBER.length)])
  }
  const targets = dids.filter(d => d.target !== undefined)
  const work: WorkNumber[] = []
  const leftOut = new Map<string, LeftOutReason>()
  for (const [number, held] of holders) {
    const extension = held.map(userId => extensions.get(userId)).find(e => e !== undefined)
    if (!extension) continue
    const target = targets.find(d => inDids([d], number))
    const trunkId = trunks.find(t => inDids(t.config.numbers ?? [], number))?.id ?? dids.find(d => inDids([d], number))?.trunkId
    if (held.length > 1) leftOut.set(number, 'several members have it')
    else if (target) {
      if (target.target !== extension) leftOut.set(number, 'an administrator gave it a target')
    }
    // The operator would send back a call that could not reach the platform.
    else if (trunks.some(t => t.config.operator?.fallback?.number === number)) leftOut.set(number, 'fallback at the operator')
    else if (!trunkId) leftOut.set(number, 'no trunk covers it')
    else work.push({ number, extension, trunkId })
  }
  return { work, leftOut }
}

type OfTenants<T> = { [K in keyof T]: T[K] extends readonly (infer Row)[] ? readonly (Row & { tenantId: string })[] : never }

/** The work numbers of every tenant given, each as a direct number of its trunk: what `claimsInUse` counts as in use. */
export const workNumbersInUse = ({ trunks, dids, mappings, members }: OfTenants<WorkNumberSources>) =>
  [...new Set(trunks.map(t => t.tenantId))].flatMap(tenantId => {
    const own = <T extends { tenantId: string }>(rows: readonly T[]) => rows.filter(r => r.tenantId === tenantId)
    return workNumbersOf({ trunks: own(trunks), dids: own(dids), mappings: own(mappings), members: own(members) }).work.map(({ number, trunkId }) => ({ tenantId, trunkId, first: number, last: number }))
  })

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
