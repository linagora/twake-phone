import { abandonRemovals } from './operator.js'
import { readPlatformQueue, type PlatformQueueClient, type PlatformQueueOptions } from './platform-queue.js'
import type { StoredOpensipsConfig } from './providers.js'
import { forgetBrowsers } from './push.js'
import type { ProviderRegistry } from './registry.js'
import type { ProviderRecord, Store } from './store/types.js'

/** `refused`: the organisation has seats and cannot be given a provider configuration. */
export type OrganisationOutcome = 'applied' | 'unchanged' | 'refused' | 'ignored'

export interface OrganisationPhonesOptions {
  store: Store
  registry: ProviderRegistry
  /** The provider configuration of an organisation that has none; undefined when it cannot be given one. */
  settingsFor: (tenantId: string) => Pick<ProviderRecord, 'type' | 'config'> | undefined
  log?: { warn: (o: object, msg: string) => void; error: (o: object, msg: string) => void }
}

export const ORGANISATION = 'organisation'
/** Whether the organisation was deleted and has had no seat since. */
export const isDeleted = async (store: Store, tenantId: string) => !!((await store.getOperatorState(tenantId, ORGANISATION)) as { deleted?: boolean } | undefined)?.deleted
/** How far the platform's clock may be ahead of this one before the date of an event is no longer believed. */
const CLOCK_TOLERANCE_MS = 60_000
/** The account table of OpenSIPS takes no longer domain. */
const DOMAIN_MAX = 64

const hostOf = (address: string | undefined) => address?.replace(/:\d+$/, '')

/**
 * The provider configuration of an organisation that gets the phone: the deployment's own, on the SIP domain
 * `<organisation>.<SIP domain of the platform>`. Its event listener takes a free port: the deployment's is in use.
 * Nothing for an organisation whose id is no DNS label, or whose domain the account table cannot hold.
 */
export const opensipsSettingsFor =
  (base: StoredOpensipsConfig, sipDomain: string) =>
  (tenantId: string): { type: 'opensips'; config: StoredOpensipsConfig } | undefined => {
    const label = tenantId.toLowerCase()
    const domain = `${label}.${sipDomain.toLowerCase()}`
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label) || domain.length > DOMAIN_MAX) return undefined
    const { events, ...deployment } = base
    const [listen, advertise] = [hostOf(events?.listen), hostOf(events?.advertise)]
    return {
      type: 'opensips',
      config: { ...deployment, domain, ...(events ? { events: { miUrl: events.miUrl, ...(listen ? { listen } : {}), ...(advertise ? { advertise } : {}), ...(events.from ? { from: events.from } : {}) } } : {}) }
    }
  }

/**
 * Which organisations have the phone, kept from the organisation events of the platform: seats give an organisation
 * its provider configuration and start its provider, no seat (or the organisation deleted) suspends it. The
 * configuration, the extensions and the trunks are kept: they serve again when the seats come back, but for the trunks
 * of a deleted organisation, whose numbers are freed (freeNumbers).
 */
export class OrganisationPhones {
  constructor(private readonly opts: OrganisationPhonesOptions) {}

  /** Applying an event again changes nothing. Rejects when the store or the SIP server fails: the event is to be given again. */
  async apply(event: string, message: unknown): Promise<OrganisationOutcome> {
    const { store, registry, log } = this.opts
    const body = (typeof message === 'object' && message !== null ? message : {}) as Record<string, unknown>
    const tenantId = typeof body.organizationId === 'string' ? body.organizationId : undefined
    // An update that says nothing of the seats is about something else.
    const seats = event === 'b2b.organization.deleted' ? 0 : event === 'b2b.organization.updated' && typeof body.phoneSeats === 'number' ? body.phoneSeats : undefined
    if (!tenantId || seats === undefined) return 'ignored'
    // Without a valid time it counts as the oldest, as a member event does. One dated after now would keep the later
    // ones out: said now.
    const said = (typeof body.timestamp === 'string' && Date.parse(body.timestamp)) || 0
    const now = Date.now()
    const ahead = said > now + CLOCK_TOLERANCE_MS
    const at = ahead ? now : said
    if (ahead) log?.warn({ tenantId, event }, 'organisation event: dated after now, counted as said now')
    const known = (await store.getOperatorState(tenantId, ORGANISATION)) as { at?: number; deleted?: boolean } | undefined
    if (at < (known?.at ?? 0)) return 'unchanged'
    const has = seats > 0
    const deleted = event === 'b2b.organization.deleted'
    // Before the rest: an event given again after a crash in between is not older than itself, and does it again.
    await store.putOperatorState(tenantId, ORGANISATION, { seats, at, deleted: deleted || (!has && !!known?.deleted) })

    const record = (await store.listProviders()).find(r => r.tenantId === tenantId)
    let changed = false
    if (!record && has) {
      const settings = this.opts.settingsFor(tenantId)
      if (!settings) {
        log?.warn({ tenantId }, 'organisation event: seats given to an organisation that cannot have a SIP domain of its own, nothing written')
        return 'refused'
      }
      await store.upsertProvider({ tenantId, ...settings })
      changed = true
    } else if (record && !record.suspended !== has) {
      const { suspended: _, ...kept } = record
      await store.upsertProvider(has ? kept : { ...kept, suspended: true })
      changed = true
    }
    await this.follow()
    if (deleted) await forgetBrowsers(store, tenantId, await store.listPushUsers(tenantId))
    // Each time, not only when it changed: a crash after the record was suspended left the domain served.
    if (!has) {
      try {
        await registry.release(tenantId)
        if (deleted) await this.freeNumbers(tenantId)
      } catch (err) {
        log?.error({ err, tenantId }, 'organisation event: the organisation is suspended but not released at the SIP server, the event is given again and the events after it wait')
        throw err
      }
    }
    return changed ? 'applied' : 'unchanged'
  }

  /**
   * Lets another organisation have the numbers and the registrations of a deleted one, whose trunks are kept. Marked
   * first: a Gateway that hands them over meanwhile leaves them out. The confirmations go last: nobody is confirmed
   * for a number the SIP server still gives to this organisation.
   */
  private async freeNumbers(tenantId: string) {
    const { store, registry } = this.opts
    const trunks = await store.listTrunks(tenantId)
    await store.upsertTrunks(trunks.map(t => ({ ...t, config: { ...t.config, freed: true } })))
    // With the mark: a round after its return would send them for lines another organisation may have.
    const lines = await abandonRemovals(store, tenantId)
    if (lines.length) this.opts.log?.warn({ tenantId, lines }, 'organisation deleted: the removals it owed at the operator let go, the forwards of these lines left as they are')
    await registry.forget(tenantId)
    await store.forgetUndeclaredNumbers(tenantId)
  }

  /** Starts and closes the providers after the stored records: what another Gateway of the deployment applied too. */
  async follow() {
    for (const { tenantId, err } of await this.opts.registry.follow(await this.opts.store.listProviders())) this.opts.log?.error({ err, tenantId }, 'organisation: its provider could not be started')
  }
}

export const consumeOrganisationEvents = (client: PlatformQueueClient, phones: OrganisationPhones, options?: PlatformQueueOptions) =>
  readPlatformQueue(client, { exchange: 'b2b', routingKey: 'b2b.organization.*', queue: 'twake-phone.organizations' }, (event, message) => phones.apply(event, message), options)
