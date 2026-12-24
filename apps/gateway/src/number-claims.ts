import type { DidRange, EmergencySite, NumberBlock, Trunk } from '@twake/telephony-types'

export type { NumberBlock }

// The numbers an organisation says are its own, and what the platform decided about them. Ranges all along, never
// number by number: a block may hold hundreds of thousands.

export const REFUSAL_REASONS = ['not_yours', 'proof_needed', 'other'] as const
export type RefusalReason = (typeof REFUSAL_REASONS)[number]

/** What the platform decided for the numbers `first` to `last` of one organisation. Those of one organisation never share a number. */
export type NumberDecision = NumberBlock & ({ state: 'confirmed' } | { state: 'refused'; reason: RefusalReason })

/** A decision as the store keeps it: of which organisation, when and by whom. */
export type NumberDecisionRecord = NumberDecision & { tenantId: string; decidedAt: string; decidedBy: string }

export type NumberState = 'waiting' | 'confirmed' | 'refused'

/** `confirmed`: the part the platform confirmed, of numbers that are not all confirmed. */
export interface NumbersStatus {
  state: NumberState
  confirmed?: NumberBlock[]
  reason?: RefusalReason
}

const E164 = /^\+[1-9]\d{6,14}$/
/** Two numbers in E.164, of the same length, in order: what every function below takes for a range. */
export const isNumberBlock = (range: NumberBlock) => E164.test(range.first) && E164.test(range.last) && range.first.length === range.last.length && range.first <= range.last

const valueOf = (number: string) => Number(number.slice(1))
const numberAt = (value: number) => `+${value}`
// E.164 numbers of the same length sort as their digits do; those of another length are never in a range.
export const meets = (a: NumberBlock, b: NumberBlock) => a.first.length === b.first.length && a.first <= b.last && b.first <= a.last
export const inOrder = (a: NumberBlock, b: NumberBlock) => a.first.length - b.first.length || (a.first < b.first ? -1 : a.first > b.first ? 1 : 0)

/** The same numbers in the fewest ranges, in order. */
export const merged = (ranges: readonly NumberBlock[]): NumberBlock[] => {
  const out: NumberBlock[] = []
  for (const { first, last } of [...ranges].sort(inOrder)) {
    const previous = out.at(-1)
    if (previous && previous.first.length === first.length && valueOf(first) <= valueOf(previous.last) + 1) {
      if (last > previous.last) previous.last = last
    } else out.push({ first, last })
  }
  return out
}

/** `ranges` without the numbers of `hole`: a range cut in two keeps its other fields on both sides. */
export const without = <T extends NumberBlock>(ranges: readonly T[], hole: NumberBlock): T[] =>
  ranges.flatMap(r =>
    meets(r, hole)
      ? [...(r.first < hole.first ? [{ ...r, last: numberAt(valueOf(hole.first) - 1) }] : []), ...(r.last > hole.last ? [{ ...r, first: numberAt(valueOf(hole.last) + 1) }] : [])]
      : [r]
  )

/** The parts of `ranges` that are numbers of `kept`. */
export const within = <T extends NumberBlock>(ranges: readonly T[], kept: readonly NumberBlock[]): T[] => {
  const keep = merged(kept)
  return ranges.flatMap(r => keep.filter(k => meets(r, k)).map(k => ({ ...r, first: r.first > k.first ? r.first : k.first, last: r.last < k.last ? r.last : k.last })))
}

/** The decisions once `decision` is taken: it replaces what was decided for its numbers. A decision on what is no range is refused. */
export const decided = <T extends NumberBlock>(decisions: readonly T[], decision: T): T[] => {
  if (!isNumberBlock(decision)) throw new RangeError('a decision takes a range of numbers in E.164, in order')
  return [...without(decisions, decision), decision].sort(inOrder)
}

/**
 * The decisions of an organisation once it declares only `declared`: the confirmations of its other numbers go, so that
 * another one can be confirmed for them. A refusal stays: removing a number and adding it again never erases it.
 */
export const stillDecided = (decisions: readonly NumberDecisionRecord[], declared: readonly NumberBlock[]): NumberDecisionRecord[] =>
  decisions.flatMap((d): NumberDecisionRecord[] => (d.state === 'refused' ? [d] : within([d], declared)))

/**
 * The numbers an organisation asks for, trunk by trunk: its blocks, and the direct numbers and the number its trunks
 * present, which reach the SIP server whether a block has them or not.
 */
export const claimsOf = (trunks: readonly Pick<Trunk, 'id' | 'defaultNumber' | 'numbers'>[], dids: readonly Pick<DidRange, 'trunkId' | 'first' | 'last'>[]): (NumberBlock & { trunkId: string })[] =>
  trunks.flatMap(t =>
    merged([...(t.numbers ?? []), { first: t.defaultNumber, last: t.defaultNumber }, ...dids.filter(d => d.trunkId === t.id)]).map(range => ({ trunkId: t.id, ...range }))
  )

/**
 * Where the numbers `range` of an organisation stand: confirmed when all of them are, refused as soon as one is. Only
 * the decisions taken for that organisation count, whatever list is given: a number confirmed for another one is not
 * confirmed here. What is no range waits.
 */
export const statusOf = (tenantId: string, range: NumberBlock, decisions: readonly NumberDecisionRecord[]): NumbersStatus => {
  if (!isNumberBlock(range)) return { state: 'waiting' }
  const own = decisions.filter(d => d.tenantId === tenantId && isNumberBlock(d))
  const refusal = own.filter(d => d.state === 'refused').find(d => meets(d, range))
  const confirmed = merged(within(own.filter(d => d.state === 'confirmed'), [range]))
  if (refusal) return { state: 'refused', reason: refusal.reason, ...(confirmed.length ? { confirmed } : {}) }
  if (confirmed.length === 1 && confirmed[0]!.first === range.first && confirmed[0]!.last === range.last) return { state: 'confirmed' }
  return { state: 'waiting', ...(confirmed.length ? { confirmed } : {}) }
}

export interface TrunkLeftOut {
  trunkId: string
  code: 'NUMBERS_WAITING' | 'NUMBERS_REFUSED'
}

/**
 * What of a set the SIP server may have: a trunk only when the number it presents is confirmed, a range of direct
 * numbers only when all of it is, a site only when its number is still one of them. `left`: the trunks kept back, with
 * their direct numbers and sites. The order of the trunks is kept.
 *
 * The blocks of a trunk (`numbers`) never reach the SIP server: they are what free numbers are taken from. So a trunk
 * whose presented number is confirmed works whatever its other blocks are, calls go out under that number, and a
 * number of a block that is not confirmed leads nowhere until it is: its range of direct numbers is not handed.
 */
export const confirmedOnly = <T extends Pick<Trunk, 'id' | 'defaultNumber'>>(
  tenantId: string,
  set: { trunks: readonly T[]; dids: readonly DidRange[]; sites: readonly EmergencySite[] },
  decisions: readonly NumberDecisionRecord[]
): { trunks: T[]; dids: DidRange[]; sites: EmergencySite[]; left: TrunkLeftOut[] } => {
  const left: TrunkLeftOut[] = []
  const trunks = set.trunks.filter(t => {
    const { state } = statusOf(tenantId, { first: t.defaultNumber, last: t.defaultNumber }, decisions)
    if (state !== 'confirmed') left.push({ trunkId: t.id, code: state === 'refused' ? 'NUMBERS_REFUSED' : 'NUMBERS_WAITING' })
    return state === 'confirmed'
  })
  const dids = set.dids.filter(d => trunks.some(t => t.id === d.trunkId) && statusOf(tenantId, d, decisions).state === 'confirmed')
  const sites = set.sites.filter(s => {
    const trunk = trunks.find(t => t.id === s.trunkId)
    return !!trunk && (s.number === trunk.defaultNumber || dids.some(d => d.trunkId === trunk.id && meets(d, { first: s.number, last: s.number })))
  })
  return { trunks, dids, sites, left }
}

/** Numbers in use that stay unconfirmed for `tenantId`: `takenBy` is confirmed for them. */
export interface NumbersConflict extends NumberBlock {
  tenantId: string
  takenBy: string
}

/**
 * What `confirmedInUse` takes, of trunks given the oldest first: the numbers that carry calls (presented by a trunk, or
 * direct) come before those only listed in a block, so that a block never takes a number another organisation uses.
 */
export const claimsInUse = (
  trunks: readonly (Pick<Trunk, 'id' | 'defaultNumber' | 'numbers'> & { tenantId: string })[],
  dids: readonly (Pick<DidRange, 'trunkId' | 'first' | 'last'> & { tenantId: string })[]
): (NumberBlock & { tenantId: string })[] => {
  const claimed = (tenantId: string, ranges: readonly NumberBlock[]) => ranges.map(({ first, last }) => ({ tenantId, first, last }))
  const used = trunks.flatMap(({ tenantId, id, defaultNumber }) => claimed(tenantId, claimsOf([{ id, defaultNumber }], dids.filter(d => d.tenantId === tenantId))))
  const listed = trunks.flatMap(({ tenantId, numbers }) =>
    claimed(tenantId, used.filter(u => u.tenantId === tenantId).reduce<NumberBlock[]>((left, hole) => without(left, hole), merged(numbers ?? [])))
  )
  return [...used, ...listed]
}

/**
 * The decisions once the numbers in use are confirmed, for the day calls start being held back. Each claim is
 * confirmed for its organisation, in the order given: when two organisations claim a number, the first one keeps it.
 * What is decided already stays: for the organisation itself, whatever was decided; for another one, a confirmation.
 * `changed`: the organisations whose decisions differ.
 */
export const confirmedInUse = (claims: readonly (NumberBlock & { tenantId: string })[], decisions: readonly NumberDecisionRecord[], by: Pick<NumberDecisionRecord, 'decidedAt' | 'decidedBy'>) => {
  let all = [...decisions]
  const changed = new Set<string>()
  const conflicts: NumbersConflict[] = []
  for (const { tenantId, first, last } of claims) {
    if (!isNumberBlock({ first, last })) continue
    const taken = within(all.filter(d => d.tenantId !== tenantId && d.state === 'confirmed'), [{ first, last }])
    conflicts.push(...taken.map(t => ({ tenantId, takenBy: t.tenantId, first: t.first, last: t.last })))
    const free = [...taken, ...all.filter(d => d.tenantId === tenantId)].reduce<NumberBlock[]>((left, hole) => without(left, hole), [{ first, last }])
    if (!free.length) continue
    changed.add(tenantId)
    const now = (d: NumberDecisionRecord) => d.tenantId === tenantId && d.state === 'confirmed' && d.decidedAt === by.decidedAt && d.decidedBy === by.decidedBy
    all = [...all.filter(d => !now(d)), ...merged([...all.filter(now), ...free]).map(({ first, last }) => ({ first, last, tenantId, state: 'confirmed' as const, ...by }))]
  }
  return { decisions: all, changed: [...changed], conflicts }
}
