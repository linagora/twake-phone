import type { DidRange } from '@twake/telephony-types'
import { describe, expect, it } from 'vitest'
import { directNumbersOf, extensionOfDid } from './reconcile.js'
import { MemberAccounts } from './member-events.js'
import { MemoryStore } from './store/memory.js'
import type { TrunkRecord } from './store/types.js'
import { readWorkNumbers, sortWorkNumbers, withWorkNumbers } from './work-numbers.js'

const WORK = '+33199000113'
const BLOCK = { numbers: [{ first: '+33199000110', last: '+33199000119' }] }

const trunk = (id: string, change: Partial<TrunkRecord['config']> = {}): TrunkRecord => ({
  tenantId: 'acme',
  id,
  config: { auth: 'ip', domain: 'operator.example', codecs: ['PCMA'], numberFormat: 'e164', defaultNumber: '+33199000100', ...change }
})
const single = (id: string, number: string, target: string, trunkId = 'main'): DidRange => ({ id, trunkId, first: number, last: number, target })
const range: DidRange = { id: 'team', trunkId: 'main', first: '+33199000110', last: '+33199000119', suffixDigits: 3 }

const setup = () => {
  const store = new MemoryStore()
  const accounts = new MemberAccounts({ store, reserved: async () => [] })
  const member = (event: string, username: string, fields: object = {}) => accounts.apply(`b2b.member.${event}`, { organizationId: 'acme', username, uuid: `uuid-${username}`, ...fields })
  const read = async (trunks: TrunkRecord[] = [trunk('main', BLOCK)], dids: DidRange[] = []) => (await readWorkNumbers(store, 'acme', { trunks, dids })).map(w => [w.number, w.extension, w.trunkId])
  return { store, member, read }
}

describe('readWorkNumbers', () => {
  it('makes the work number of a member ring their extension, however it was written', async () => {
    const { member, read } = setup()
    await member('created', 'alice', { extension: '205', workPhone: '01 99 00 01 13' })
    expect(await read()).toEqual([[WORK, '205', 'main']])
    expect(await read([])).toEqual([])
  })

  it('gives nothing to a member without an extension, disabled or deleted, nor for what is no number', async () => {
    const { member, read } = setup()
    await member('created', 'alice', { workPhone: WORK })
    await member('created', 'bob', { extension: '206', workPhone: '+330199000114' })
    await member('created', 'carol', { extension: '207', workPhone: '207' })
    await member('created', 'dave', { extension: '208', workPhone: '+33199000115' })
    await member('disabled', 'dave')
    await member('created', 'erin', { extension: '209', workPhone: '+33199000116' })
    await member('deleted', 'erin')
    expect(await read()).toEqual([])
    await member('enabled', 'dave')
    expect(await read()).toEqual([['+33199000115', '208', 'main']])
  })

  it('gives a number several members have to none of them, with or without an extension, until one is left', async () => {
    const { member, read } = setup()
    await member('created', 'alice', { extension: '205', workPhone: WORK })
    await member('created', 'bob', { workPhone: '0199000113' })
    expect(await read()).toEqual([])
    await member('disabled', 'bob')
    expect(await read()).toEqual([[WORK, '205', 'main']])
  })

  it('takes the trunk whose blocks have the number, else the one of a range that covers it', async () => {
    const { member, read } = setup()
    await member('created', 'alice', { extension: '205', workPhone: WORK })
    const main = trunk('main')
    const second = trunk('second', { default: true })
    expect(await read([main, second, trunk('blocks', BLOCK)], [range])).toEqual([[WORK, '205', 'blocks']])
    expect(await read([main, second], [range])).toEqual([[WORK, '205', 'main']])
  })

  it('leaves a number neither covers, a mobile for instance: it stays the one of its operator', async () => {
    const { member, read } = setup()
    await member('created', 'alice', { extension: '205', workPhone: '+33639980001' })
    await member('created', 'bob', { extension: '206', workPhone: '+33199000100' })
    expect(await read([trunk('main', { ...BLOCK, default: true })], [range])).toEqual([])
  })

  it('leaves a number an administrator gave a target, and the one a trunk falls back to at the operator', async () => {
    const { store, member, read } = setup()
    await member('created', 'alice', { extension: '205', workPhone: WORK })
    expect(await read(undefined, [single('desk', WORK, '101')])).toEqual([])
    expect(await read(undefined, [{ ...range, suffixDigits: undefined, target: '200' }])).toEqual([])
    const fallback = trunk('main', { ...BLOCK, operator: { lines: [], fallback: { number: WORK } } as unknown as TrunkRecord['config']['operator'] })
    expect(await sortWorkNumbers(store, 'acme', { trunks: [fallback], dids: [] })).toEqual({ work: [], leftOut: new Map([[WORK, 'fallback at the operator']]) })
  })
})

describe('withWorkNumbers', () => {
  const work = (number: string, extension: string) => ({ number, extension, trunkId: 'main' })

  it('cuts a work number out of the range that covers it: it rings its member and is presented by them alone', () => {
    const dids = withWorkNumbers([range, single('desk', '+33199000101', '101')], [work(WORK, '205')])
    const sorted = [...dids].sort((a, b) => a.first.localeCompare(b.first))
    for (const [i, d] of sorted.entries()) if (i) expect(sorted[i - 1]!.last < d.first).toBe(true)
    expect(new Set(dids.map(d => d.id)).size).toBe(dids.length)
    expect(['+33199000112', WORK, '+33199000114', '+33199000101'].map(n => extensionOfDid(dids, n))).toEqual(['112', '205', '114', '101'])
    expect([directNumbersOf(dids, '205'), directNumbersOf(dids, '113')]).toEqual([[WORK], []])
  })

  it('cuts at both ends of a range, several times, and leaves nothing of a range of one number', () => {
    const cut = withWorkNumbers([range], [work('+33199000119', '207'), work('+33199000110', '205'), work('+33199000111', '206')])
    expect(cut.filter(d => d.suffixDigits).map(d => [d.first, d.last])).toEqual([['+33199000112', '+33199000118']])
    expect(withWorkNumbers([{ ...range, first: WORK, last: WORK }], [work(WORK, '205')])).toHaveLength(1)
    expect(withWorkNumbers([range], [])).toEqual([range])
  })

  it('keeps the fallback of the range, unless the number rings there already', () => {
    const fallback = (extension: string) => withWorkNumbers([{ ...range, fallbackTarget: '198' }], [work(WORK, extension)]).find(d => d.first === WORK)
    expect(fallback('205')).toMatchObject({ target: '205', fallbackTarget: '198' })
    expect(fallback('198')).not.toHaveProperty('fallbackTarget')
  })
})
