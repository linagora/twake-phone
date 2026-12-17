import { OvhOperator, isOvhEndpoint, ovhOperatorFromEnv } from '@twake/provider-ovh'
import type { OperatorProvider, VoicemailProvider } from '@twake/telephony-provider-sdk'
import { decrypt, encrypt } from './crypto.js'
import type { IntegrationKind, Store, TenantIntegration } from './store/types.js'
import { wazoFromEnv } from './voicemail.js'

// The operator (OVHcloud, ADR 0021) and the voicemail server (Wazo, ADR 0022) of each organisation (ADR 0036). What is
// public is in `config`, the keys are encrypted in `secretsEnc` with SECRETS_KEY (bound to the tenant and the kind, so
// a value copied to another row does not open), and never come back through the API.

const OVH_SECRETS = ['applicationKey', 'applicationSecret', 'consumerKey'] as const

/** What the Gateway builds an operator from: the keys opened, the public part as stored. */
export type OvhConfig = Record<(typeof OVH_SECRETS)[number], string> & { billingAccount: string; endpoint?: string }
/** What the Gateway builds a voicemail server from. `wazoTenant`: the Wazo tenant of the organisation (uuid or slug). */
export type WazoConfig = { username: string; password: string; wazoTenant?: string; url?: string; authUrl?: string; confdUrl?: string; calldUrl?: string; websocketdUrl?: string }
const WAZO_APIS = ['authUrl', 'confdUrl', 'calldUrl', 'websocketdUrl'] as const

export interface Integrations {
  ovhFor?: (cfg: OvhConfig) => OperatorProvider
  wazoFor?: (cfg: WazoConfig) => VoicemailProvider
}

const aad = (tenantId: string, kind: IntegrationKind) => `tenant-integration:${tenantId}:${kind}`

const seal = (tenantId: string, kind: IntegrationKind, type: string, config: object, secrets: object, key: Buffer): TenantIntegration => ({
  tenantId,
  kind,
  type,
  config,
  secretsEnc: encrypt(JSON.stringify(secrets), key, aad(tenantId, kind))
})

/** The configuration as the providers take it: public part and opened keys together. */
export const openIntegration = <C>(row: TenantIntegration, key: Buffer): C => ({ ...(row.config as object), ...JSON.parse(decrypt(row.secretsEnc, key, aad(row.tenantId, row.kind))) }) as C

/** What an administrator may read back: never a key. */
export const publicIntegration = (row: TenantIntegration | undefined) => (row ? { configured: true, type: row.type, ...(row.config as object) } : { configured: false })

// eslint-disable-next-line no-control-regex -- control characters are what it refuses
const CONTROL = /[\u0000-\u001f\u007f]/
const text = (v: unknown, max = 512) => (typeof v === 'string' && v.length > 0 && v.length <= max && !CONTROL.test(v) ? v : undefined)

/** A body to store (never throws): the row, or what is wrong with it. */
export const sealOperator = (tenantId: string, body: unknown, key: Buffer): TenantIntegration | string => {
  const b = (body ?? {}) as Record<string, unknown>
  for (const name of OVH_SECRETS) if (!text(b[name])) return `${name} is required`
  const billingAccount = text(b.billingAccount, 64)
  if (!billingAccount || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(billingAccount)) return 'billingAccount is required (letters, digits, dots, dashes)'
  if (b.type !== undefined && b.type !== 'ovh') return 'type must be ovh'
  if (b.endpoint !== undefined && !(typeof b.endpoint === 'string' && isOvhEndpoint(b.endpoint))) return 'endpoint must be ovh-eu, ovh-ca or ovh-us'
  return seal(tenantId, 'operator', 'ovh', { billingAccount, ...(b.endpoint !== undefined ? { endpoint: b.endpoint } : {}) }, Object.fromEntries(OVH_SECRETS.map(n => [n, b[n]])), key)
}

export const sealVoicemail = (tenantId: string, body: unknown, key: Buffer): TenantIntegration | string => {
  const b = (body ?? {}) as Record<string, unknown>
  // One base URL (Wazo's nginx), or the URL of each of the four APIs, all together (as WAZO_URL and WAZO_AUTH_URL... do).
  const urls: Record<string, string> = {}
  const apisGiven = WAZO_APIS.filter(n => b[n] !== undefined)
  if (apisGiven.length && b.url !== undefined) return 'give url, or the URL of each API, not both'
  if (apisGiven.length && apisGiven.length < WAZO_APIS.length) return `${WAZO_APIS.join(', ')} go together`
  for (const name of apisGiven.length ? WAZO_APIS : (['url'] as const)) {
    const raw = text(b[name], 2048)
    let u: URL | undefined
    try {
      u = raw ? new URL(raw) : undefined
    } catch {
      u = undefined
    }
    const protocols = name === 'websocketdUrl' ? ['ws:', 'wss:'] : ['http:', 'https:']
    if (!u || !protocols.includes(u.protocol)) return `${name} must be ${name === 'websocketdUrl' ? 'a ws(s)' : 'an http(s)'} address`
    if (u.username || u.password) return `${name} must not carry credentials (username, password)`
    urls[name] = raw!
  }
  const username = text(b.username, 255)
  if (!username) return 'username is required'
  const password = text(b.password, 1024)
  if (!password) return 'password is required'
  if (b.type !== undefined && b.type !== 'wazo') return 'type must be wazo'
  if (b.wazoTenant !== undefined && !(text(b.wazoTenant, 255) && !/\s/.test(b.wazoTenant as string))) return 'wazoTenant must be the uuid or the slug of a Wazo tenant'
  return seal(tenantId, 'voicemail', 'wazo', { ...urls, username, ...(b.wazoTenant !== undefined ? { wazoTenant: b.wazoTenant } : {}) }, { password }, key)
}

/** The providers the Gateway builds by default: OVHcloud, and Wazo with the environment's tuning (VOICEMAIL_*, WAZO_LINES...). */
export const defaultIntegrations = (env: NodeJS.ProcessEnv, key: Buffer | undefined): Integrations => ({
  ovhFor: ({ endpoint, ...cfg }) => new OvhOperator({ ...cfg, ...(endpoint && isOvhEndpoint(endpoint) ? { endpoint } : {}) }),
  wazoFor: cfg => {
    const own = { ...env, WAZO_URL: cfg.url ?? '', WAZO_USER: cfg.username, WAZO_PASSWORD: cfg.password, WAZO_TENANT: cfg.wazoTenant ?? '', WAZO_AUTH_URL: cfg.authUrl ?? '', WAZO_CONFD_URL: cfg.confdUrl ?? '', WAZO_CALLD_URL: cfg.calldUrl ?? '', WAZO_WEBSOCKETD_URL: cfg.websocketdUrl ?? '' }
    return wazoFromEnv(own, key)!
  }
})

/**
 * The environment seeds DEFAULT_TENANT only, and only the kinds it has nothing stored for: the administrators' changes
 * and the other tenants are never touched. Throws, naming the variable, as the environment always did.
 */
export const seedIntegrationsFromEnv = async ({ store, tenantId, env, key }: { store: Store; tenantId: string; env: NodeJS.ProcessEnv; key: Buffer | undefined }): Promise<void> => {
  const ovh = (await store.getTenantIntegration(tenantId, 'operator')) ? undefined : ovhOperatorFromEnv(env)
  const wazoNamed = ['WAZO_URL', 'WAZO_AUTH_URL', 'WAZO_CONFD_URL', 'WAZO_CALLD_URL', 'WAZO_WEBSOCKETD_URL', 'WAZO_USER'].some(n => env[n])
  const wazo = wazoNamed && !(await store.getTenantIntegration(tenantId, 'voicemail'))
  if ((ovh || wazo) && !key) throw new Error('SECRETS_KEY is required to keep the OVHcloud keys and the Wazo password (OVH_*, WAZO_*) encrypted in the database')
  if (ovh) {
    const row = sealOperator(tenantId, { applicationKey: env.OVH_APPLICATION_KEY, applicationSecret: env.OVH_APPLICATION_SECRET, consumerKey: env.OVH_CONSUMER_KEY, billingAccount: env.OVH_BILLING_ACCOUNT, ...(env.OVH_ENDPOINT ? { endpoint: env.OVH_ENDPOINT } : {}) }, key!)
    if (typeof row === 'string') throw new Error(`OVH_*: ${row}`)
    await store.upsertTenantIntegration(row)
  }
  if (wazo) {
    // Validated as it always was (URLs, account, tuning), then stored: the base URL, or the four APIs when any is given.
    const vm = wazoFromEnv(env, key)
    if (!vm) return
    await vm.close()
    const base = env.WAZO_URL?.replace(/\/+$/, '')
    const perApi = [env.WAZO_AUTH_URL, env.WAZO_CONFD_URL, env.WAZO_CALLD_URL, env.WAZO_WEBSOCKETD_URL].some(Boolean)
    const urls = perApi
      ? { authUrl: env.WAZO_AUTH_URL || `${base}/api/auth/0.1`, confdUrl: env.WAZO_CONFD_URL || `${base}/api/confd/1.1`, calldUrl: env.WAZO_CALLD_URL || `${base}/api/calld/1.0`, websocketdUrl: env.WAZO_WEBSOCKETD_URL || `${base?.replace(/^http/, 'ws')}/api/websocketd/` }
      : { url: env.WAZO_URL }
    const row = sealVoicemail(tenantId, { ...urls, username: env.WAZO_USER, password: env.WAZO_PASSWORD, ...(env.WAZO_TENANT ? { wazoTenant: env.WAZO_TENANT } : {}) }, key!)
    if (typeof row === 'string') throw new Error(`WAZO_*: ${row}`)
    await store.upsertTenantIntegration(row)
  }
}

/**
 * The providers of one kind, kept in step with the store: read at each request (every Gateway serves what the store
 * says now), rebuilt only when the row changed, closed when replaced or removed. `fixed`: providers given by the
 * caller, never replaced.
 */
const closeOf = (p: object) => (p as { close?(): unknown }).close?.()

export class LiveIntegrations<P extends object, C> {
  readonly live: Map<string, P>
  private readonly rows = new Map<string, TenantIntegration>()

  constructor(
    private readonly o: {
      store: Store
      kind: IntegrationKind
      key: Buffer | undefined
      build: ((cfg: C) => P) | undefined
      fixed?: ReadonlyMap<string, P>
      onBuilt?: (tenantId: string, provider: P) => void
      onError?: (tenantId: string, err: unknown) => void
    }
  ) {
    this.live = new Map(o.fixed)
  }

  /** One tenant (a request), or all of them (a schedule: what other Gateways removed goes). */
  async refresh(tenantId?: string): Promise<void> {
    if (!this.o.build || !this.o.key) return
    if (tenantId !== undefined) return this.apply(tenantId, await this.o.store.getTenantIntegration(tenantId, this.o.kind))
    const all = await this.o.store.listTenantIntegrations(this.o.kind)
    for (const row of all) this.apply(row.tenantId, row)
    const kept = new Set(all.map(r => r.tenantId))
    for (const t of this.rows.keys()) if (!kept.has(t)) this.apply(t, undefined)
  }

  private apply(tenantId: string, row: TenantIntegration | undefined): void {
    if (this.o.fixed?.has(tenantId)) return
    const before = this.rows.get(tenantId)
    if (before && row && before.secretsEnc === row.secretsEnc && JSON.stringify(before.config) === JSON.stringify(row.config) && before.type === row.type) return
    if (!before && !row) return
    const old = this.live.get(tenantId)
    this.live.delete(tenantId)
    if (row) this.rows.set(tenantId, row)
    else this.rows.delete(tenantId)
    if (old) void Promise.resolve(closeOf(old)).catch(() => {})
    if (!row) return
    try {
      const provider = this.o.build!(openIntegration<C>(row, this.o.key!))
      this.live.set(tenantId, provider)
      this.o.onBuilt?.(tenantId, provider)
    } catch (err) {
      this.o.onError?.(tenantId, err)
    }
  }

  async close(): Promise<void> {
    await Promise.all([...this.live.values()].map(p => Promise.resolve(closeOf(p)).catch(() => {})))
  }
}
