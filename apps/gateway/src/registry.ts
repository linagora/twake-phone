import type { ProviderFactory, TelephonyProvider } from '@twake/telephony-provider-sdk'
import type { ProviderRecord } from './store/types.js'

/** Resolves the provider of a tenant (one per tenant and site; sites are not routed yet). */
export class ProviderRegistry {
  private readonly cache = new Map<string, TelephonyProvider>()
  private readonly factories = new Map<string, ProviderFactory>()
  /** Called once per provider instance, e.g. to start pumping its events. */
  onCreate?: (tenantId: string, provider: TelephonyProvider) => void
  /** Called when a tenant's provider is closed because its record went or was suspended. */
  onStop?: (tenantId: string) => void
  /** Called when the telephony server may have lost the numbers of a tenant: removed here, or by another Gateway (follow). */
  onForget?: () => void

  constructor(
    private records: ProviderRecord[],
    factories: ProviderFactory[] = []
  ) {
    for (const f of factories) this.factories.set(f.type, f)
  }

  /** The tenant's record, unless it is suspended: its organisation no longer has the phone. */
  private recordOf(tenantId: string) {
    return this.records.find(r => r.tenantId === tenantId && !r.suspended)
  }

  /** Whether the tenant has a provider this Gateway can build. */
  serves(tenantId: string): boolean {
    const record = this.recordOf(tenantId)
    return !!record && this.factories.has(record.type)
  }

  /** Whether these records, followed or not, give the tenant a provider this Gateway can build. */
  canBuild(tenantId: string, records: ProviderRecord[]): boolean {
    return records.some(r => r.tenantId === tenantId && !r.suspended && this.factories.has(r.type))
  }

  /** The tenants that have a provider this Gateway can build (started or not). */
  tenants(): string[] {
    return [...new Set(this.records.filter(r => !r.suspended && this.factories.has(r.type)).map(r => r.tenantId))]
  }

  forTenant(tenantId: string): TelephonyProvider {
    const cached = this.cache.get(tenantId)
    if (cached) return cached
    const record = this.recordOf(tenantId)
    const factory = record && this.factories.get(record.type)
    if (!record || !factory) {
      throw Object.assign(new Error('No provider for tenant'), { statusCode: 404 })
    }
    const provider = factory.create(record.config, { tenantId, site: record.site ?? 'default' })
    this.cache.set(tenantId, provider)
    this.onCreate?.(tenantId, provider)
    return provider
  }

  /**
   * Instantiates every configured provider (so event streams run before the first request). A record of a type
   * no factory builds (an `asterisk` one, from before step 4c) is reported and skipped: its tenant has no provider.
   */
  startAll(warn: (message: string) => void = console.warn) {
    for (const r of this.records) {
      if (r.suspended) continue
      if (!this.factories.has(r.type)) {
        warn(`Tenant ${r.tenantId}: no provider of type "${r.type}" in this Gateway; remove or replace its provider_configs row`)
        continue
      }
      this.forTenant(r.tenantId)
    }
  }

  /**
   * Takes the records as they are stored now: a tenant that got a provider has it started, one whose record went or
   * was suspended has its provider closed (the calls under way go on at the telephony server). A record already
   * followed is not read again. Returns the tenants whose provider could not be started.
   */
  async follow(records: ProviderRecord[]): Promise<{ tenantId: string; err: unknown }[]> {
    this.records = records
    for (const [tenantId, provider] of [...this.cache]) {
      if (this.serves(tenantId)) continue
      this.cache.delete(tenantId)
      this.onStop?.(tenantId)
      await provider.close()
    }
    const failed: { tenantId: string; err: unknown }[] = []
    for (const tenantId of this.tenants()) {
      try {
        this.forTenant(tenantId)
      } catch (err) {
        failed.push({ tenantId, err })
      }
    }
    this.onForget?.()
    return failed
  }

  /** Takes back what the provider of a suspended tenant holds at the telephony server. */
  async release(tenantId: string) {
    const record = this.records.find(r => r.tenantId === tenantId && r.suspended)
    if (record) await this.factories.get(record.type)?.release?.(record.config, { tenantId, site: record.site ?? 'default' })
  }

  /** Removes the trunks and numbers of a suspended tenant from the telephony server, once released. */
  async forget(tenantId: string) {
    const record = this.records.find(r => r.tenantId === tenantId && r.suspended)
    if (record) await this.factories.get(record.type)?.forget?.(record.config, { tenantId, site: record.site ?? 'default' })
    this.onForget?.()
  }

  async closeAll() {
    await Promise.all(this.all().map(p => p.close()))
  }

  all(): TelephonyProvider[] {
    return [...this.cache.values()]
  }
}

export type { ProviderRecord }
