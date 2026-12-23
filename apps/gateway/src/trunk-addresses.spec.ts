import { describe, expect, it } from 'vitest'
import { checkPublicAddresses, type TrunkAddresses, type TrunkDns } from './trunk-addresses.js'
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

  it('does not look at the registrar of a trunk that does not register', async () => {
    await expect(check({ auth: 'ip', registrar: '10.0.0.5' })).resolves.toBeUndefined()
  })

  it('says the DNS did not answer (503), not that the address is wrong', async () => {
    await expect(check({ domain: 'operator.example' }, { down: ['operator.example'] })).rejects.toMatchObject({ statusCode: 503, code: 'TRUNK_DNS' })
    await expect(check({ domain: 'operator.example' }, { a: { 'operator.example': [PUBLIC] }, down: ['_sip._udp.operator.example'] })).rejects.toMatchObject({ statusCode: 503, code: 'TRUNK_DNS' })
  })

  it('refuses the public addresses the platform closed', async () => {
    await expect(check({}, {}, parseNetworks(PUBLIC))).rejects.toMatchObject(refusedOn('domain'))
  })
})
