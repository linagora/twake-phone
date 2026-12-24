import { describe, expect, it } from 'vitest'
import type { DidRange, EmergencySite } from '@twake/telephony-types'
import { claimsInUse, claimsOf, confirmedInUse, confirmedOnly, decided, isNumberBlock, merged, statusOf, within, without, type NumberDecisionRecord } from './number-claims.js'

// Fictional numbers only (ARCEP: 01 99 00 xx xx).
const n = (last: number) => `+3319900${String(last).padStart(4, '0')}`
const range = (first: number, last = first) => ({ first: n(first), last: n(last) })
const ACME = 'acme'
const by = { decidedAt: '2026-12-24T10:00:00.000Z', decidedBy: 'platform' }
const confirmed = (first: number, last = first, tenantId = ACME): NumberDecisionRecord => ({ ...range(first, last), state: 'confirmed', tenantId, ...by })
const refused = (first: number, last = first, tenantId = ACME): NumberDecisionRecord => ({ ...range(first, last), state: 'refused', reason: 'not_yours', tenantId, ...by })

describe('isNumberBlock', () => {
  it('is two numbers in E.164, of the same length, in order', () => {
    expect(isNumberBlock(range(0, 99))).toBe(true)
    expect(isNumberBlock(range(5))).toBe(true)
    for (const bad of [range(99, 0), { first: '+abc', last: '+abc' }, { first: '0199000000', last: '0199000009' }, { first: n(0), last: `${n(0)}9` }, { first: '', last: '' }, { first: '+0199000000', last: '+0199000009' }])
      expect(isNumberBlock(bad), JSON.stringify(bad)).toBe(false)
  })
})

describe('merged', () => {
  it('joins the ranges that share a number or follow each other, and no other', () => {
    expect(merged([range(20, 29), range(0, 9), range(10, 15), range(12, 13), range(31)])).toEqual([range(0, 15), range(20, 29), range(31)])
  })

  it('never joins numbers of two lengths', () => {
    const short = { first: '+3319999', last: '+3319999' }
    expect(merged([range(0), short])).toEqual([short, range(0)])
  })

  it('leaves the ranges it was given as they were', () => {
    const given = [range(0, 4), range(5, 9)]
    merged(given)
    expect(given).toEqual([range(0, 4), range(5, 9)])
  })
})

describe('without', () => {
  it('cuts a range in two around the numbers taken out, each side with its other fields', () => {
    expect(without([confirmed(0, 99)], range(10, 19))).toEqual([confirmed(0, 9), confirmed(20, 99)])
  })

  it('shortens, removes or leaves a range as the numbers taken out meet it', () => {
    expect(without([confirmed(0, 9), confirmed(10, 19), confirmed(20, 29), confirmed(40, 49)], range(5, 24))).toEqual([confirmed(0, 4), confirmed(25, 29), confirmed(40, 49)])
  })

  it('leaves numbers of another length alone', () => {
    expect(without([confirmed(0, 99)], { first: '+3319900', last: '+3319999' })).toEqual([confirmed(0, 99)])
  })
})

describe('within', () => {
  it('keeps the part of each range that is among the numbers kept', () => {
    expect(within([confirmed(0, 99), refused(200, 209)], [range(50, 149), range(205)])).toEqual([confirmed(50, 99), refused(205)])
  })

  it('gives a number once when the numbers kept name it twice', () => {
    expect(within([confirmed(0, 9)], [range(0, 5), range(3, 9)])).toEqual([confirmed(0, 9)])
  })
})

describe('decided', () => {
  it('replaces what was decided for the same numbers, and keeps the rest', () => {
    expect(decided([confirmed(0, 99)], refused(10, 19))).toEqual([confirmed(0, 9), refused(10, 19), confirmed(20, 99)])
  })

  it('refuses a decision on what is no range', () => {
    expect(() => decided([confirmed(0, 9)], { ...confirmed(0), first: n(9), last: n(0) })).toThrow(RangeError)
    expect(() => decided([], { ...confirmed(0), first: '+abc', last: '+abc' })).toThrow(RangeError)
  })

  it('never leaves a number with two decisions', () => {
    const all = decided(decided([confirmed(0, 49), refused(50, 99)], confirmed(40, 59)), refused(0, 99))
    expect(all).toEqual([refused(0, 99)])
  })
})

describe('claimsOf', () => {
  it('asks for the blocks of each trunk, for the number it presents and for its direct numbers, a block or not', () => {
    const trunks = [
      { id: 'a', defaultNumber: n(0), numbers: [range(0, 99)] },
      { id: 'b', defaultNumber: n(500) }
    ]
    const dids = [
      { trunkId: 'a', ...range(10, 19) },
      { trunkId: 'a', ...range(100, 109) },
      { trunkId: 'b', ...range(600, 609) }
    ]
    expect(claimsOf(trunks, dids)).toEqual([
      { trunkId: 'a', ...range(0, 109) },
      { trunkId: 'b', ...range(500) },
      { trunkId: 'b', ...range(600, 609) }
    ])
  })
})

describe('statusOf', () => {
  it('waits when nothing was decided', () => {
    expect(statusOf(ACME,range(0, 99), [])).toEqual({ state: 'waiting' })
  })

  it('is confirmed when every number is, in one decision or several', () => {
    expect(statusOf(ACME,range(10, 19), [confirmed(0, 99)])).toEqual({ state: 'confirmed' })
    expect(statusOf(ACME,range(0, 99), [confirmed(0, 49), confirmed(50, 99)])).toEqual({ state: 'confirmed' })
  })

  it('waits when numbers were added to confirmed ones, and says which are confirmed', () => {
    expect(statusOf(ACME,range(0, 199), [confirmed(0, 99)])).toEqual({ state: 'waiting', confirmed: [range(0, 99)] })
  })

  it('is refused as soon as one number is, with the reason', () => {
    expect(statusOf(ACME,range(0, 99), [confirmed(0, 49), refused(50)])).toEqual({ state: 'refused', reason: 'not_yours', confirmed: [range(0, 49)] })
  })

  it('counts the decisions of its organisation only, whatever list it is given', () => {
    const others = decided([confirmed(0, 99, 'other')], refused(50, 59, 'other'))
    expect(statusOf(ACME, range(0, 99), others)).toEqual({ state: 'waiting' })
    expect(statusOf(ACME, range(0, 99), [...others, confirmed(0, 99)])).toEqual({ state: 'confirmed' })
    expect(statusOf('other', range(0, 99), [...others, confirmed(0, 99)])).toEqual({ state: 'refused', reason: 'not_yours', confirmed: [range(0, 49), range(60, 99)] })
  })

  it('waits for what is no range, and ignores a decision that is none', () => {
    expect(statusOf(ACME, range(99, 0), [confirmed(0, 99)])).toEqual({ state: 'waiting' })
    expect(statusOf(ACME, { first: '+abc', last: '+abc' }, [{ ...confirmed(0), first: '+abc', last: '+abc' }])).toEqual({ state: 'waiting' })
    expect(statusOf(ACME, range(10), [{ ...confirmed(0), first: n(99), last: n(0) }])).toEqual({ state: 'waiting' })
  })

  it('takes no decision about numbers of another length', () => {
    expect(statusOf(ACME,{ first: '+3319900', last: '+3319900' }, [confirmed(0, 9999)])).toEqual({ state: 'waiting' })
  })
})

describe('confirmedOnly', () => {
  const did = (id: string, trunkId: string, first: number, last = first): DidRange => ({ id, trunkId, ...range(first, last), target: '101' })
  const site = (id: string, trunkId: string, number: number): EmergencySite => ({ id, name: id, address: '1 rue de la Paix', trunkId, number: n(number), members: [] })
  const set = {
    trunks: [
      { id: 'a', defaultNumber: n(0) },
      { id: 'b', defaultNumber: n(500) },
      { id: 'c', defaultNumber: n(900) }
    ],
    dids: [did('a1', 'a', 10, 19), did('a2', 'a', 20, 29), did('b1', 'b', 510, 519)],
    sites: [site('paris', 'a', 0), site('lyon', 'a', 12), site('nice', 'a', 25), site('lille', 'b', 510)]
  }

  // What lets an administrator of an organisation write trunks on a platform of several: what they write carries no call
  // until the platform has said the numbers are theirs.
  it('hands nothing of an organisation none of whose numbers is confirmed', () => {
    expect(confirmedOnly(ACME, set,[])).toEqual({
      trunks: [],
      dids: [],
      sites: [],
      left: [
        { trunkId: 'a', code: 'NUMBERS_WAITING' },
        { trunkId: 'b', code: 'NUMBERS_WAITING' },
        { trunkId: 'c', code: 'NUMBERS_WAITING' }
      ]
    })
  })

  it('hands a trunk whose number is confirmed, with the direct numbers that are confirmed whole and the sites that keep theirs', () => {
    expect(confirmedOnly(ACME, set,[confirmed(0, 24), confirmed(510, 519), refused(900)])).toEqual({
      trunks: [{ id: 'a', defaultNumber: n(0) }],
      dids: [did('a1', 'a', 10, 19)],
      sites: [site('paris', 'a', 0), site('lyon', 'a', 12)],
      left: [
        { trunkId: 'b', code: 'NUMBERS_WAITING' },
        { trunkId: 'c', code: 'NUMBERS_REFUSED' }
      ]
    })
  })

  it('keeps the order of the trunks: the first one handed is the one of those without a direct number', () => {
    const all = [confirmed(0), confirmed(500), confirmed(900)]
    expect(confirmedOnly(ACME, set,all).trunks.map(t => t.id)).toEqual(['a', 'b', 'c'])
    expect(confirmedOnly(ACME, set,all.slice(1)).trunks.map(t => t.id)).toEqual(['b', 'c'])
  })

  it('hands nothing for numbers confirmed for another organisation', () => {
    expect(confirmedOnly(ACME, set, [confirmed(0, 999, 'other')]).trunks).toEqual([])
  })

  it('hands everything back once all is confirmed', () => {
    expect(confirmedOnly(ACME, set,[confirmed(0, 999)])).toEqual({ ...set, left: [] })
  })
})

describe('confirmedInUse', () => {
  const start = { decidedAt: '2026-12-25T08:00:00.000Z', decidedBy: 'migration' }
  const claim = (first: number, last = first, tenantId = ACME) => ({ ...range(first, last), tenantId })
  const inUse = (first: number, last = first, tenantId = ACME): NumberDecisionRecord => ({ ...confirmed(first, last, tenantId), ...start })

  it('confirms what each organisation declares, once, whatever ranges say it twice', () => {
    const done = confirmedInUse([claim(0, 99), claim(50, 59), claim(200), claim(300, 309, 'other')], [], start)
    expect(done).toEqual({ decisions: [inUse(0, 99), inUse(200), inUse(300, 309, 'other')], changed: [ACME, 'other'], conflicts: [] })
    expect(confirmedInUse([claim(0, 99), claim(200)], done.decisions, start)).toEqual({ decisions: done.decisions, changed: [], conflicts: [] })
  })

  it('gives a number two organisations declare to the first, and says so', () => {
    const { decisions, changed, conflicts } = confirmedInUse([claim(0, 99, 'first'), claim(90, 109, 'second')], [], start)
    expect(decisions).toEqual([inUse(0, 99, 'first'), inUse(100, 109, 'second')])
    expect(changed).toEqual(['first', 'second'])
    expect(conflicts).toEqual([{ ...range(90, 99), tenantId: 'second', takenBy: 'first' }])
    expect(statusOf('second', range(90, 109), decisions)).toEqual({ state: 'waiting', confirmed: [range(100, 109)] })
  })

  it('confirms a number that carries calls before one only listed in a block, however old the trunk of the block', () => {
    const trunk = (tenantId: string, defaultNumber: number, ...numbers: { first: string; last: string }[]) => ({ tenantId, id: 'main', defaultNumber: range(defaultNumber).first, numbers })
    const claims = claimsInUse([trunk('older', 0, range(0, 99)), trunk('newer', 50)], [{ tenantId: 'newer', trunkId: 'main', ...range(60, 69) }])
    const { decisions, conflicts } = confirmedInUse(claims, [], start)
    expect(decisions.filter(d => d.tenantId === 'newer')).toEqual([inUse(50, 50, 'newer'), inUse(60, 69, 'newer')])
    expect(decisions.filter(d => d.tenantId === 'older')).toEqual([inUse(0, 49, 'older'), inUse(51, 59, 'older'), inUse(70, 99, 'older')])
    expect(conflicts).toEqual([
      { ...range(50), tenantId: 'older', takenBy: 'newer' },
      { ...range(60, 69), tenantId: 'older', takenBy: 'newer' }
    ])
  })

  it('keeps what was decided before: a refusal stays one, and a confirmation of another organisation holds', () => {
    const before = [refused(10, 19), confirmed(40, 49, 'other')]
    const { decisions, changed, conflicts } = confirmedInUse([claim(0, 49), { first: '+abc', last: '+abd', tenantId: ACME }], before, start)
    expect(decisions).toEqual([...before, inUse(0, 9), inUse(20, 39)])
    expect(changed).toEqual([ACME])
    expect(conflicts).toEqual([{ ...range(40, 49), tenantId: ACME, takenBy: 'other' }])
    expect(statusOf(ACME, range(10, 19), decisions).state).toBe('refused')
  })
})
