import { DEFAULT_TRUNK_SOCKET, OpensipsProvider, SubscriberProvisioner, disableRegistration, isMiUrl, reloadTrunks, stillUnregistering, type EventsLogger, type SubscriberProvisionerOptions, type TurnRelay } from '@twake/provider-opensips'
import type { ProviderContext, ProviderFactory } from '@twake/telephony-provider-sdk'
import { SipSecrets } from './sip-secrets.js'
import type { ProviderRecord, Store } from './store/types.js'

/** "env:NAME" -> value of the environment variable. A vault scheme would plug in here. */
export const resolveRef = (ref: string, env: NodeJS.ProcessEnv = process.env): string => {
  const m = /^env:([A-Z0-9_]+)$/.exec(ref)
  if (!m) throw new Error(`Unsupported secret reference: ${ref.split(':')[0]}:…`)
  const value = env[m[1]!]
  if (value === undefined) throw new Error(`Secret reference ${ref} is not set`)
  return value
}

/** What is stored in provider_configs for an OpenSIPS provider. The database holding `subscriber` is a reference. */
export interface StoredOpensipsConfig {
  /** Public SIP-over-WebSocket URL browsers register to. */
  websocketUrl: string
  /** SIP domain of the accounts and digest realm. */
  domain: string
  iceServers?: { urls: string[]; username?: string; credential?: string }[]
  /** `env:NAME` holding the URL of the database OpenSIPS's auth_db reads; may be the Gateway's own. */
  subscriberDbUrlRef: string
  /**
   * Where to hear OpenSIPS (ADR 0011): its MI socket (`udp:host:port` of `mi_datagram`), the address this Gateway
   * listens on for the events (`host[:port]`) and, when OpenSIPS must be given another one (a wildcard `listen`, a
   * container), the address it sends them to (`advertise`), and the addresses they may come from besides the MI
   * host (`from`: OpenSIPS sends them from the address its kernel picks). Without it: no presence, no history.
   */
  events?: { miUrl: string; listen?: string; advertise?: string; from?: string[] }
  /**
   * The UDP socket of OpenSIPS for the trunks (`udp:IP:PORT`, its TRUNK_LISTEN_IP and TRUNK_PORT): where it registers
   * and calls the operator from (step 6, ADR 0016). OPENSIPS_TRUNK_SOCKET, else udp:127.0.0.1:5070.
   */
  trunkSocket?: string
  /**
   * The address OpenSIPS announces on that socket (`host[:port]`, its TRUNK_ADVERTISE): the registrations bind to it.
   * OPENSIPS_TRUNK_ADVERTISE, else none (the socket's own address).
   */
  trunkAdvertise?: string
}

export interface OpensipsFactoryDeps {
  store: Store
  /** Encryption key of the SIP secrets kept by the Gateway; without it the provider cannot hand out credentials. */
  key?: Buffer
  env?: NodeJS.ProcessEnv
  /** Test seam: builds the provisioner from its options. */
  provisionerFor?: (opts: SubscriberProvisionerOptions) => SubscriberProvisioner
  /** Where the provider logs what OpenSIPS tells it; the console by default. */
  logger?: EventsLogger
  /** The platform's TURN relay, given to every tenant's browsers with a credential per person. */
  turn?: TurnRelay
}

const TURN_SECRET_MIN = 32
const TURN_TTL_DEFAULT = 3600

/**
 * TURN_URLS (comma-separated `turn:` or `turns:` URLs) and TURN_SECRET (the relay's shared secret, coturn's
 * `static-auth-secret`), one with the other; TURN_TTL_SEC, how long a credential opens new calls (an hour by default).
 */
export const turnFromEnv = (env: NodeJS.ProcessEnv): TurnRelay | undefined => {
  const urls = (env.TURN_URLS ?? '').split(',').map(u => u.trim()).filter(Boolean)
  const secret = env.TURN_SECRET ?? ''
  if (!urls.length && !secret) return undefined
  if (!urls.length || !secret) throw new Error('TURN_URLS and TURN_SECRET go together: the relay and the secret it shares with the Gateway')
  if (!urls.every(u => /^turns?:[^\s,]+$/.test(u))) throw new Error('TURN_URLS: turn: or turns: URLs, comma-separated')
  if (secret.length < TURN_SECRET_MIN) throw new Error(`TURN_SECRET: ${TURN_SECRET_MIN} characters at least`)
  const ttlSec = env.TURN_TTL_SEC ? Number(env.TURN_TTL_SEC) : TURN_TTL_DEFAULT
  if (!Number.isInteger(ttlSec) || ttlSec < 300 || ttlSec > 86_400) throw new Error('TURN_TTL_SEC: seconds, from 300 to 86400')
  return { urls, secret, ttlSec }
}

/** For a Gateway with two roles: the one of DATABASE_URL has no right on the SIP server's tables. */
export const refuseOwnDatabase = (records: ProviderRecord[]) => {
  const tenants = records.filter(r => r.type === 'opensips' && (r.config as StoredOpensipsConfig).subscriberDbUrlRef === 'env:DATABASE_URL').map(r => r.tenantId)
  if (tenants.length) throw new Error(`With SYSTEM_DATABASE_URL, a provider cannot reach the SIP server's tables with DATABASE_URL: change subscriberDbUrlRef to env:OPENSIPS_DB_URL for ${tenants.join(', ')} (docs/CONFIGURATION.md)`)
}

/** Which database a URL names (host, port, database), whoever connects to it. */
const databaseOf = (url: string) => {
  try {
    const u = new URL(url)
    return `${u.hostname.toLowerCase()}:${u.port || '5432'}${u.pathname}`
  } catch {
    return url
  }
}

/**
 * Builds OpenSIPS providers from their stored configuration. The SIP secrets are generated by the Gateway, kept
 * encrypted in its store and written as digest hashes into OpenSIPS's `subscriber` table, whose schema is checked
 * (and created when missing: dev and CI stacks share one fresh database) as soon as the provider is built, so a
 * wrong database shows in the Gateway's log at start-up and not at the first call. Several tenants share one OpenSIPS
 * and its database (ADR 0036), each on its SIP domain: the provider writes its tenant's domain in `sip_domains`, what
 * OpenSIPS reads the tenant of a request from, and a tenant never takes the domain another has on that database.
 */
export const storedOpensipsFactory = ({ store, key, env = process.env, provisionerFor = opts => new SubscriberProvisioner(opts), logger, turn }: OpensipsFactoryDeps): ProviderFactory<StoredOpensipsConfig> => {
  // The tenant of each SIP domain of each database ("<database> <domain>"): two tenants on one domain would share
  // their accounts and calls.
  const tenantOf = new Map<string, string>()
  // One schema check at a time on a database: two tenants creating the same tables at once would fail one of them.
  const schemaQueue = new Map<string, Promise<unknown>>()
  return {
    type: 'opensips',
    async release(config, { tenantId }) {
      const provisioner = provisionerFor({ databaseUrl: resolveRef(config.subscriberDbUrlRef, env), realm: config.domain })
      try {
        const miUrl = config.events?.miUrl
        await provisioner.releaseDomain(tenantId, miUrl && isMiUrl(miUrl) ? registration => disableRegistration(miUrl, registration) : undefined)
      } finally {
        await provisioner.close()
      }
    },
    async forget(config, { tenantId }) {
      const provisioner = provisionerFor({ databaseUrl: resolveRef(config.subscriberDbUrlRef, env), realm: config.domain })
      try {
        const miUrl = config.events?.miUrl
        const tables = provisioner.trunkTables({ tenantId })
        if (!miUrl || !isMiUrl(miUrl)) return await tables.remove()
        await tables.remove(
          methods => reloadTrunks(miUrl, methods),
          async registrations => {
            const still = await stillUnregistering(miUrl, registrations)
            if (still.length) (logger ?? console).warn(`OpenSIPS: tenant ${tenantId}, trunk ${still.map(r => r.trunkId).join(', ')}: the operator has not answered the un-REGISTER, the registration stays there until it expires`)
          }
        )
      } finally {
        await provisioner.close()
      }
    },
    create(config, context?: ProviderContext) {
      const tenantId = context?.tenantId ?? 'default'
      if (!key) throw new Error('SECRETS_KEY is required for the OpenSIPS provider (it encrypts the SIP secrets)')
      const databaseUrl = resolveRef(config.subscriberDbUrlRef, env)
      const database = databaseOf(databaseUrl)
      const domainKey = `${database} ${config.domain.toLowerCase()}`
      const holder = tenantOf.get(domainKey)
      if (holder !== undefined && holder !== tenantId) throw new Error(`SIP domain ${config.domain} of tenant ${tenantId} is already tenant ${holder}'s on its OpenSIPS database`)
      tenantOf.set(domainKey, tenantId)
      const provisioner = provisionerFor({ databaseUrl, realm: config.domain })
      const checkSchema = async () => {
        await provisioner.ensureSchema()
        await provisioner.claimDomain(tenantId)
      }
      const queued = () => {
        const run = (schemaQueue.get(database) ?? Promise.resolve()).then(checkSchema)
        schemaQueue.set(database, run.catch(() => undefined))
        return run
      }
      let schema: Promise<void> | undefined
      const ensureSchema = () =>
        (schema ??= queued().catch(err => {
          // Tried again at the next session: the database may simply not be up yet.
          schema = undefined
          throw err
        }))
      ensureSchema().catch((err: unknown) => (logger?.error ? logger : console).error?.(`OpenSIPS subscriber database of tenant ${tenantId} not ready: ${err instanceof Error ? err.message : String(err)}`))
      const secrets = new SipSecrets({
        store,
        key,
        provisioner: {
          async setSipSecret(extension, secret, holder) {
            await ensureSchema()
            await provisioner.setSipSecret(extension, secret, holder)
          }
        }
      })
      return new OpensipsProvider({
        websocketUrl: config.websocketUrl,
        domain: config.domain,
        tenantId,
        ...(config.iceServers ? { iceServers: config.iceServers } : {}),
        ...(turn ? { turn } : {}),
        sipSecretFor: async extension => {
          const mapping = await store.getMappingByExtension(tenantId, extension)
          if (!mapping) throw Object.assign(new Error('Extension is not mapped to a user'), { statusCode: 404 })
          return secrets.getOrCreate(tenantId, mapping.userId, extension)
        },
        onClose: () => {
          if (tenantOf.get(domainKey) === tenantId) tenantOf.delete(domainKey)
          return provisioner.close()
        },
        // The forwards and "do not disturb" OpenSIPS reads, in the same database as `subscriber` (ADR 0013).
        callRules: provisioner.callRules({ ready: ensureSchema, tenantId, holderOf: async extension => (await store.getMappingByExtension(tenantId, extension))?.userId }),
        // The ring groups and the directory names OpenSIPS reads, in the same database too (ADR 0014).
        callGroups: provisioner.callGroups({ ready: ensureSchema, tenantId }),
        // Who can be woken for a call (their browser subscribed to notifications), in the same database (ADR 0015).
        pushTargets: provisioner.pushTargets({ ready: ensureSchema, tenantId }),
        // The calls the rooms of Meet may place, each granted before LiveKit is asked for it (ADR 0018).
        dialOutGrants: provisioner.dialOutGrants({ ready: ensureSchema, tenantId }),
        outbound: provisioner.outboundTables({ ready: ensureSchema, tenantId }),
        // The mailboxes of the voicemail server (Wazo, step 11a), where OpenSIPS sends the calls nothing else takes.
        voicemailBoxes: provisioner.voicemailBoxes({ ready: ensureSchema, tenantId }),
        // The extensions that have a line at Wazo (step 11c-1), which OpenSIPS registers there too.
        wazoLines: provisioner.wazoLines({ ready: ensureSchema, tenantId }),
        // The sequential groups, queues and voice menus Wazo runs (step 11c-2), which OpenSIPS sends calls to.
        callFlows: provisioner.callFlows({ ready: ensureSchema, tenantId }),
        // The trunks to an operator and their direct numbers, as OpenSIPS reads them, in the same database (ADR 0016).
        trunks: provisioner.trunkTables({ ready: ensureSchema, tenantId, socket: config.trunkSocket ?? (env.OPENSIPS_TRUNK_SOCKET || DEFAULT_TRUNK_SOCKET), ...((config.trunkAdvertise ?? env.OPENSIPS_TRUNK_ADVERTISE) ? { advertise: (config.trunkAdvertise ?? env.OPENSIPS_TRUNK_ADVERTISE)! } : {}) }),
        // The SIP accounts follow the mappings: one written for a user who no longer holds the extension goes (ADR 0014).
        accounts: {
          async reconcile(holders, known) {
            await ensureSchema()
            return provisioner.reconcileAccounts(holders, known)
          },
          async extensions() {
            await ensureSchema()
            return provisioner.extensions()
          }
        },
        // Its tables lacking what the CDRs and the caps need: DEGRADED, and said why.
        schemaProblem: () => provisioner.schemaProblem,
        ...(config.events ? { events: config.events } : {}),
        ...(logger ? { logger } : {})
      })
    }
  }
}
