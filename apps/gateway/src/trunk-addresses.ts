import { Resolver } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { Trunk, TrunkRefusal } from '@twake/telephony-types'
import { addressAllowed, type AddressSet } from './webhook-delivery.js'

// On a platform of several organisations, a trunk is written by one of them: its addresses may only be public ones, or
// its administrators would have the SIP server call inside the platform's network.

export type TrunkAddresses = Pick<Trunk, 'auth' | 'domain' | 'proxies' | 'registrar' | 'sources'>
export type TrunkDns = Pick<Resolver, 'resolve4' | 'resolveNaptr' | 'resolveSrv'>

const systemDns: TrunkDns = new Resolver({ timeout: 2_000, tries: 1 })

const refused = (statusCode: number, code: string, message: string) => Object.assign(new Error(message), { statusCode, code })

/** None for a name the DNS says has none. A name it does not answer for proves nothing: it goes to `silent`. */
const records = async <T>(name: string, lookup: Promise<T[]>, silent: string[]): Promise<T[]> => {
  try {
    return await lookup
  } catch (err) {
    if (!['ENOTFOUND', 'ENODATA'].includes((err as NodeJS.ErrnoException).code ?? '')) silent.push(name)
    return []
  }
}

/**
 * What the SIP server may send to for `host`, looked up as it does (RFC 3263: NAPTR, SRV, A; its trunk socket is UDP
 * over IPv4). An SRV target without an address is returned as its name, hence refused: the SIP server's own lookup
 * finds more than the DNS (its hosts file, 2130706433 for 127.0.0.1).
 */
const addressesOf = async (dns: TrunkDns, host: string, withPort: boolean, silent: string[]): Promise<string[]> => {
  if (isIP(host)) return [host]
  const own = await records(host, dns.resolve4(host), silent)
  if (withPort) return own
  const naptr = (await records(host, dns.resolveNaptr(host), silent)).map(r => r.replacement).filter(Boolean)
  const services = await Promise.all([`_sip._udp.${host}`, ...naptr].map(name => records(name, dns.resolveSrv(name), silent)))
  const reached = await Promise.all(
    services.flat().map(async ({ name }) => {
      const found = isIP(name) ? [name] : await records(name, dns.resolve4(name), silent)
      return found.length || silent.includes(name) ? found : [name]
    })
  )
  return [...own, ...reached.flat()]
}

/**
 * Refuses a trunk with an address that is not public or that the platform closed (`deny`), written as it is or given
 * by the DNS for a name. A server without any address is refused too: nothing says where its calls would go. The DNS
 * may answer otherwise later (TrunkAddressWatch), and the SIP server otherwise than the Gateway: what it reaches at each
 * call is the network's to bound. An address known not to be public counts before a name without an answer: one record
 * broken on purpose hides nothing.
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
  // Every name is looked up before any answer, which is the same for both refusals: neither its words nor its time say
  // which names exist inside the platform. `missing` is for TrunkAddressWatch only.
  const found = await Promise.all(
    named.map(async ([field, value]) => {
      const [host, port] = value.split(':') as [string, string | undefined]
      const unanswered: string[] = []
      const addresses = await addressesOf(dns, host, port !== undefined, unanswered)
      const closed = addresses.some(a => !addressAllowed(a, undefined, deny))
      const missing = !closed && !addresses.length && !unanswered.length && servers.includes(value)
      return { closed, missing, unanswered, refusal: refused(400, 'TRUNK_ADDRESS', `${field}: no public address found for ${host}`) }
    })
  )
  const closed = found.find(f => f.closed)
  if (closed) throw closed.refusal
  const missing = found.find(f => f.missing)
  if (missing) throw Object.assign(missing.refusal, { missing: true })
  const silent = found.flatMap(f => f.unanswered)
  if (silent[0]) throw refused(503, 'TRUNK_DNS', `The DNS does not answer for ${silent[0]}, try again`)
}

type SavedTrunk = TrunkAddresses & { id: string }

/** A refusal alone may be a wrong answer of the DNS: the next check says whether it lasts. */
const REFUSALS_BEFORE_LEFT_OUT = 2

/**
 * The saved trunks checked again (`check`), since the DNS may name an internal address later: one refused twice in a row
 * is to be handed over no more, until a check takes it again. A DNS that does not answer changes nothing, nor does a
 * server written in the trunk that has no address any more: it may still call through the others. What is found is only kept in
 * memory, for the addresses it was found for.
 */
export class TrunkAddressWatch {
  private readonly found = new Map<string, { addresses: string; times: number; refusal: TrunkRefusal }>()

  constructor(
    private readonly check: (trunk: TrunkAddresses) => Promise<void>,
    private readonly log: { warn(fields: object, message: string): void; info(fields: object, message: string): void }
  ) {}

  /** Checks the trunks of an organisation once; true when one of them is now left out, or taken back. */
  async recheck(tenantId: string, trunks: readonly SavedTrunk[]): Promise<boolean> {
    const changed = await Promise.all(
      trunks.map(async trunk => {
        try {
          await this.check(trunk)
        } catch (err) {
          const { code, message, missing } = err as Error & { code?: string; missing?: boolean }
          return code === 'TRUNK_ADDRESS' && !missing && this.refuse(tenantId, trunk, { id: trunk.id, code, message })
        }
        return this.forget(tenantId, trunk)
      })
    )
    return changed.includes(true)
  }

  /**
   * The addresses of `trunk`, about to be saved, are public; true when they had it left out until now. What is known of
   * other addresses stays until they are no longer the saved ones: the save may still fail.
   */
  accept(tenantId: string, trunk: SavedTrunk): boolean {
    return !!this.known(tenantId, trunk) && this.forget(tenantId, trunk)
  }

  /** Those of `trunks` to leave out, and why. */
  refusals(tenantId: string, trunks: readonly SavedTrunk[]): Map<string, TrunkRefusal> {
    return new Map(
      trunks.flatMap(trunk => {
        const known = this.known(tenantId, trunk)
        return known && known.times >= REFUSALS_BEFORE_LEFT_OUT ? [[trunk.id, known.refusal]] : []
      })
    )
  }

  private refuse(tenantId: string, trunk: SavedTrunk, refusal: TrunkRefusal): boolean {
    const known = this.known(tenantId, trunk)
    // Saved with other addresses, on another Gateway maybe: what was known of the old ones no longer holds.
    const back = !known && this.forget(tenantId, trunk)
    const times = (known?.times ?? 0) + 1
    this.found.set(keyOf(tenantId, trunk), { addresses: addressesIn(trunk), times, refusal })
    if (times !== REFUSALS_BEFORE_LEFT_OUT) return back
    this.log.warn({ tenantId, trunkId: trunk.id, reason: refusal.message }, 'trunk left out, with its numbers, until its addresses are public again')
    return true
  }

  private forget(tenantId: string, trunk: SavedTrunk): boolean {
    const found = this.found.get(keyOf(tenantId, trunk))
    this.found.delete(keyOf(tenantId, trunk))
    if (!found || found.times < REFUSALS_BEFORE_LEFT_OUT) return false
    this.log.info({ tenantId, trunkId: trunk.id }, 'trunk taken back, with its numbers')
    return true
  }

  private known(tenantId: string, trunk: SavedTrunk) {
    const found = this.found.get(keyOf(tenantId, trunk))
    return found?.addresses === addressesIn(trunk) ? found : undefined
  }
}

const keyOf = (tenantId: string, trunk: SavedTrunk) => `${tenantId}\u0000${trunk.id}`
const addressesIn = ({ auth, domain, proxies, registrar, sources }: TrunkAddresses) => JSON.stringify([auth, domain, proxies, registrar, sources])
