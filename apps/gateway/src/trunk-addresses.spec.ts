import { describe, expect, it } from 'vitest'
import { checkPublicAddresses, TrunkAddressWatch, type TrunkAddresses, type TrunkDns } from './trunk-addresses.js'
import { parseNetworks } from './webhook-delivery.js'

// A public address of a well-known resolver: the documentation ranges (RFC 5737) are refused, as every special one.
const PUBLIC = '9.9.9.9'
const none = parseNetworks('')

const missing = (code = 'ENOTFOUND') => Object.assign(new Error(code), { code })
const dns = (zone: { a?: Record<string, string[]>; srv?: Record<string, string[]>; naptr?: Record<string, string[]>; down?: string[] } = {}): TrunkDns => {
  const answer = async <T>(name: string, found: T[] | undefined): Promise<T[]> => {
    if (zone.down?.includes(name)) throw missing('ETIMEOUT')
    if (!found) throw missing()
    return found
  }
  return {
    resolve4: ((name: string) => answer(name, zone.a?.[name])) as TrunkDns['resolve4'],
    resolveSrv: name => answer(name, zone.srv?.[name]?.map(target => ({ name: target, port: 5060, priority: 1, weight: 1 }))),
    resolveNaptr: name => answer(name, zone.naptr?.[name]?.map(replacement => ({ replacement, flags: 's', service: 'SIP+D2U', regexp: '', order: 1, preference: 1 })))
  }
}
const check = (trunk: Partial<TrunkAddresses>, zone?: Parameters<typeof dns>[0], deny = none) => checkPublicAddresses({ auth: 'register', domain: PUBLIC, ...trunk }, deny, dns(zone))
const refusedOn = (field: string) => ({ statusCode: 400, code: 'TRUNK_ADDRESS', message: expect.stringMatching(new RegExp(`^${field}:`)) as string })

describe('checkPublicAddresses', () => {
  it('takes a trunk whose addresses are all public', async () => {
    await expect(
      check(
        { domain: 'operator.example', proxies: ['sip.operator.example:5070', PUBLIC], registrar: 'reg.operator.example', sources: [PUBLIC] },
        { a: { 'operator.example': [PUBLIC], 'sip.operator.example': [PUBLIC], 'a.operator.example': [PUBLIC], 'reg.operator.example': [PUBLIC] }, srv: { '_sip._udp.operator.example': ['a.operator.example'] } }
      )
    ).resolves.toBeUndefined()
  })

  it.each<[string, Partial<TrunkAddresses>]>([
    ['domain', { domain: '10.0.0.5' }],
    ['proxies', { proxies: [PUBLIC, '192.168.1.10:5060'] }],
    ['registrar', { registrar: '127.0.0.1:5060' }],
    ['sources', { sources: ['169.254.169.254'] }]
  ])('refuses a private or internal address in %s, naming the field', async (field, trunk) => {
    await expect(check(trunk)).rejects.toMatchObject(refusedOn(field))
  })

  it('refuses a name when any address the SIP server may find for it is not public', async () => {
    const a = { 'operator.example': [PUBLIC], 'in.operator.example': ['10.0.0.5'] }
    await expect(check({ domain: 'operator.example' }, { a: { 'operator.example': [PUBLIC, '10.0.0.5'] } })).rejects.toMatchObject(refusedOn('domain'))
    await expect(check({ domain: 'operator.example' }, { a, srv: { '_sip._udp.operator.example': ['in.operator.example'] } })).rejects.toMatchObject(refusedOn('domain'))
    await expect(check({ domain: 'operator.example' }, { a, naptr: { 'operator.example': ['other.example'] }, srv: { 'other.example': ['in.operator.example'] } })).rejects.toMatchObject(refusedOn('domain'))
  })

  it('refuses an SRV target the DNS knows no address of: the SIP server may find one elsewhere', async () => {
    await expect(check({ domain: 'operator.example' }, { a: { 'operator.example': [PUBLIC] }, srv: { '_sip._udp.operator.example': ['2130706433'] } })).rejects.toMatchObject(refusedOn('domain'))
  })

  it('leaves the SRV records of a name written with a port alone, as the SIP server does', async () => {
    await expect(check({ proxies: ['operator.example:5070'] }, { a: { 'operator.example': [PUBLIC] }, srv: { '_sip._udp.operator.example': ['localhost'] } })).resolves.toBeUndefined()
  })

  it('refuses a server without an address, not a domain or a registrar its servers stand for', async () => {
    await expect(check({ domain: 'operator.example' })).rejects.toMatchObject(refusedOn('domain'))
    await expect(check({ registrar: 'localhost' })).rejects.toMatchObject(refusedOn('registrar'))
    await expect(check({ domain: 'operator.example', registrar: 'localhost', proxies: [PUBLIC] })).resolves.toBeUndefined()
  })

  it('answers the same for a name without an address as for one whose address is not public', async () => {
    const answer = (zone?: Parameters<typeof dns>[0]) =>
      check({ domain: 'operator.example' }, zone).then(
        () => undefined,
        (err: Error & { statusCode?: number; code?: string }) => ({ statusCode: err.statusCode, code: err.code, message: err.message })
      )
    const unknown = await answer()
    expect(unknown).toEqual({ statusCode: 400, code: 'TRUNK_ADDRESS', message: 'domain: no public address found for operator.example' })
    expect(await answer({ a: { 'operator.example': ['10.0.0.5'] } })).toEqual(unknown)
  })

  it('does not look at the registrar of a trunk that does not register', async () => {
    await expect(check({ auth: 'ip', registrar: '10.0.0.5' })).resolves.toBeUndefined()
  })

  it('says the DNS did not answer (503), not that the address is wrong', async () => {
    await expect(check({ domain: 'operator.example' }, { down: ['operator.example'] })).rejects.toMatchObject({ statusCode: 503, code: 'TRUNK_DNS' })
    await expect(check({ domain: 'operator.example' }, { a: { 'operator.example': [PUBLIC] }, down: ['_sip._udp.operator.example'] })).rejects.toMatchObject({ statusCode: 503, code: 'TRUNK_DNS' })
  })

  it('refuses a private address it found, whichever other record the DNS does not answer for', async () => {
    const a = { 'operator.example': ['10.0.0.5'] }
    await expect(check({ domain: 'operator.example' }, { a, down: ['_sip._udp.operator.example'] })).rejects.toMatchObject(refusedOn('domain'))
    await expect(check({ proxies: ['silent.example', 'operator.example'] }, { a, down: ['silent.example'] })).rejects.toMatchObject(refusedOn('proxies'))
    const srv = { '_sip._udp.other.example': ['silent.example'] }
    await expect(check({ domain: 'other.example' }, { a: { 'other.example': [PUBLIC] }, srv, down: ['silent.example'] })).rejects.toMatchObject({ code: 'TRUNK_DNS' })
  })

  it('refuses the public addresses the platform closed', async () => {
    await expect(check({}, {}, parseNetworks(PUBLIC))).rejects.toMatchObject(refusedOn('domain'))
  })
})

describe('TrunkAddressWatch', () => {
  const trunk = (id: string, domain = `${id}.example`) => ({ id, auth: 'register' as const, domain })
  const setup = () => {
    const a: Record<string, string[]> = { 'main.example': [PUBLIC], 'backup.example': [PUBLIC] }
    const down: string[] = []
    const logged: [level: string, fields: object][] = []
    const log = { warn: (fields: object) => void logged.push(['warn', fields]), info: (fields: object) => void logged.push(['info', fields]) }
    const watch = new TrunkAddressWatch(t => checkPublicAddresses(t, none, dns({ a, down })), log)
    const out = (trunks = [trunk('main'), trunk('backup')]) => [...watch.refusals('A', trunks).keys()]
    return { a, down, logged, watch, out, check: (trunks = [trunk('main'), trunk('backup')]) => watch.recheck('A', trunks) }
  }

  it('leaves a trunk out at the second refusal in a row, says why, and logs it once', async () => {
    const { a, logged, watch, out, check } = setup()
    expect(await check()).toBe(false)
    a['main.example'] = ['10.0.0.5']
    expect(await check()).toBe(false)
    expect(out()).toEqual([])
    expect(await check()).toBe(true)
    expect(watch.refusals('A', [trunk('main')]).get('main')).toEqual({ id: 'main', code: 'TRUNK_ADDRESS', message: 'domain: no public address found for main.example' })
    expect(out()).toEqual(['main'])
    expect(watch.refusals('B', [trunk('main')]).size).toBe(0)
    expect(await check()).toBe(false)
    expect(logged).toEqual([['warn', expect.objectContaining({ tenantId: 'A', trunkId: 'main' })]])
  })

  it('starts counting again after an answer that is public', async () => {
    const { a, logged, out, check } = setup()
    for (const address of ['10.0.0.5', PUBLIC, '10.0.0.5', PUBLIC]) {
      a['main.example'] = [address]
      expect(await check()).toBe(false)
    }
    expect(out()).toEqual([])
    expect(logged).toEqual([])
  })

  it('takes the trunk back at the first public answer', async () => {
    const { a, logged, out, check } = setup()
    a['main.example'] = ['10.0.0.5']
    await check()
    await check()
    a['main.example'] = [PUBLIC]
    expect(await check()).toBe(true)
    expect(out()).toEqual([])
    expect(await check()).toBe(false)
    expect(logged.map(([level]) => level)).toEqual(['warn', 'info'])
  })

  it('changes nothing while the DNS does not answer, neither the count nor a trunk left out', async () => {
    const { a, down, out, check } = setup()
    a['main.example'] = ['10.0.0.5']
    await check()
    down.push('main.example')
    expect(await check()).toBe(false)
    expect(out()).toEqual([])
    down.length = 0
    expect(await check()).toBe(true)
    down.push('main.example')
    expect(await check()).toBe(false)
    expect(out()).toEqual(['main'])
  })

  it('keeps a trunk one of whose servers has no address any more, unless another one is private', async () => {
    const { a, out, check } = setup()
    const two = [{ ...trunk('main'), proxies: ['gone.example', 'backup.example'] }]
    await check(two)
    expect(await check(two)).toBe(false)
    a['backup.example'] = ['10.0.0.5']
    await check(two)
    expect(await check(two)).toBe(true)
    expect(out(two)).toEqual(['main'])
  })

  it('takes back a trunk saved with other addresses on another Gateway', async () => {
    const { a, logged, check } = setup()
    a['main.example'] = ['10.0.0.5']
    await check()
    await check()
    a['other.example'] = [PUBLIC]
    expect(await check([trunk('main', 'other.example')])).toBe(true)
    expect(await check([trunk('main', 'other.example')])).toBe(false)
    expect(logged.map(([level]) => level)).toEqual(['warn', 'info'])
  })

  it('judges a trunk on the addresses it has now, and takes back the one just saved with a public answer', async () => {
    const { a, watch, out, check } = setup()
    a['main.example'] = ['10.0.0.5']
    await check()
    await check()
    expect(out([trunk('main', 'other.example')])).toEqual([])
    expect(watch.accept('A', trunk('main', 'other.example'))).toBe(false)
    expect(out()).toEqual(['main'])
    expect(watch.accept('A', trunk('main'))).toBe(true)
    expect(out()).toEqual([])
  })
})
