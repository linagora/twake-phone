import { Resolver } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { Trunk } from '@twake/telephony-types'
import { addressAllowed, type AddressSet } from './webhook-delivery.js'

// On a platform of several organisations, a trunk is written by one of them: its addresses may only be public ones, or
// its administrators would have the SIP server call inside the platform's network.

export type TrunkAddresses = Pick<Trunk, 'auth' | 'domain' | 'proxies' | 'registrar' | 'sources'>
export type TrunkDns = Pick<Resolver, 'resolve4' | 'resolveNaptr' | 'resolveSrv'>

const systemDns: TrunkDns = new Resolver({ timeout: 2_000, tries: 1 })

const refused = (statusCode: number, code: string, message: string) => Object.assign(new Error(message), { statusCode, code })

/** None for a name the DNS says has none. A DNS that does not answer proves nothing: the trunk is not judged on it. */
const records = async <T>(name: string, lookup: Promise<T[]>): Promise<T[]> => {
  try {
    return await lookup
  } catch (err) {
    if (['ENOTFOUND', 'ENODATA'].includes((err as NodeJS.ErrnoException).code ?? '')) return []
    throw refused(503, 'TRUNK_DNS', `The DNS does not answer for ${name}, try again`)
  }
}

/**
 * What the SIP server may send to for `host`, looked up as it does (RFC 3263: NAPTR, SRV, A; its trunk socket is UDP
 * over IPv4). An SRV target without an address is returned as its name, hence refused: the SIP server's own lookup
 * finds more than the DNS (its hosts file, 2130706433 for 127.0.0.1).
 */
const addressesOf = async (dns: TrunkDns, host: string, withPort: boolean): Promise<string[]> => {
  if (isIP(host)) return [host]
  const own = await records(host, dns.resolve4(host))
  if (withPort) return own
  const naptr = (await records(host, dns.resolveNaptr(host))).map(r => r.replacement).filter(Boolean)
  const services = await Promise.all([`_sip._udp.${host}`, ...naptr].map(name => records(name, dns.resolveSrv(name))))
  const reached = await Promise.all(
    services.flat().map(async ({ name }) => {
      const found = isIP(name) ? [name] : await records(name, dns.resolve4(name))
      return found.length ? found : [name]
    })
  )
  return [...own, ...reached.flat()]
}

/**
 * Refuses a trunk with an address that is not public or that the platform closed (`deny`), written as it is or given
 * by the DNS for a name. A server without any address is refused too: nothing says where its calls would go. The DNS
 * may answer otherwise later: what the SIP server reaches at each call is the network's to bound.
 */
export const checkPublicAddresses = async (trunk: TrunkAddresses, deny: AddressSet, dns: TrunkDns = systemDns): Promise<void> => {
  const registrar = trunk.auth === 'register' ? trunk.registrar : undefined
  const servers = trunk.proxies?.length ? trunk.proxies : [trunk.domain, registrar]
  const named: [field: string, value: string][] = [
    ['domain', trunk.domain],
    ...(trunk.proxies ?? []).map((p): [string, string] => ['proxies', p]),
    ...(registrar ? [['registrar', registrar] as [string, string]] : []),
    ...(trunk.sources ?? []).map((s): [string, string] => ['sources', s])
  ]
  await Promise.all(
    named.map(async ([field, value]) => {
      const [host, port] = value.split(':') as [string, string | undefined]
      const addresses = await addressesOf(dns, host, port !== undefined)
      if (!addresses.length && servers.includes(value)) throw refused(400, 'TRUNK_ADDRESS', `${field}: ${host} has no address in the DNS`)
      if (addresses.some(a => !addressAllowed(a, undefined, deny))) throw refused(400, 'TRUNK_ADDRESS', `${field}: ${host} is not a public address, the only ones a trunk may have on this platform`)
    })
  )
}
