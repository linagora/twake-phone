import { RabbitMQClient } from '@linagora/rabbitmq-client'
import { handleSignals } from '@linagora/twake-node-server'
import { createLogger } from '@linagora/twake-node-telemetry'
import { LiveKitConferenceBridge, MeetApi } from '@twake/conference-livekit'
import { checkOrgAdminRoles } from './admin.js'
import { buildApp } from './app.js'
import { memberErasureDaysOf } from './member-erasure.js'
import { MemberAccounts, consumeMemberEvents } from './member-events.js'
import { createMetrics, metricsPortFromEnv, serveMetrics } from './metrics.js'
import { authenticatorFromEnv, oidcFromEnv } from './auth.js'
import { sweepDialIns, webhookKeyFromEnv } from './conference-sweep.js'
import { contactSearchFromEnv } from './contact-search.js'
import { parseKey } from './crypto.js'
import { OrganisationPhones, consumeOrganisationEvents, opensipsSettingsFor } from './organisation-phones.js'
import { StoreDirectory, accessNumberInUse, meetAccessMismatch, reservedInUse } from './directory.js'
import { PgEventBus } from './events.js'
import { refuseOwnDatabase, storedOpensipsFactory, turnFromEnv, type StoredOpensipsConfig } from './providers.js'
import { WebPush, parsePushServices, parseVapidSubject } from './push.js'
import { ProviderRegistry } from './registry.js'
import { SERVICE } from './service.js'
import { PgStore } from './store/pg.js'
import { checkPublicAddresses, type TrunkAddresses } from './trunk-addresses.js'
import { UserLanguages, consumeUserSettings } from './user-language.js'
import { checkNumbersOnce, trunkFromEnv, trunkRecord } from './trunks.js'
import { defaultIntegrations, seedIntegrationsFromEnv } from './tenant-integrations.js'
import { retentionDaysOf, voicemailMismatch } from './voicemail.js'
import { matrixFromEnv, transcriptionFromEnv } from './voicemail-transcripts.js'
import { recordingRetentionDaysOf, supervisionFromEnv } from './supervision.js'
import { networkInterfaces } from 'node:os'
import { drain } from './shutdown.js'
import { denyNetworks, parsePorts, parseTenantNetworks } from './webhook-delivery.js'

const env = process.env
const need = (name: string): string => {
  const v = env[name]
  if (!v) throw new Error(`${name} is required`)
  return v
}

// A dev authenticator trusts the caller's word: never let it run in a production-flagged process by accident.
if (env.AUTH_MODE === 'dev' && env.NODE_ENV === 'production' && env.ALLOW_DEV_AUTH !== '1') {
  throw new Error('AUTH_MODE=dev is refused when NODE_ENV=production (set ALLOW_DEV_AUTH=1 on a throwaway dev stack)')
}

if (env.OPENSIPS_WS_URL && !env.OPENSIPS_DB_URL) throw new Error('OPENSIPS_DB_URL is required with OPENSIPS_WS_URL: the database OpenSIPS reads its accounts from')

const log = createLogger({ service: SERVICE })
// Under the 30 s Kubernetes leaves before it kills the process.
const lifecycle = handleSignals({ log, deadlineMs: 25_000 })
// SYSTEM_DATABASE_URL: the same database, with the role that owns the tables; DATABASE_URL then takes one that owns none.
const store = new PgStore(need('DATABASE_URL'), log, env.SYSTEM_DATABASE_URL || undefined)
await store.migrate()
if (env.SYSTEM_DATABASE_URL) refuseOwnDatabase(await store.listProviders())
// The events reach the screens on every replica (LISTEN/NOTIFY). LISTEN holds one direct connection for its whole
// life: behind a pooler in transaction mode, EVENTS_DATABASE_URL gives the database's own address.
const bus = new PgEventBus(env.EVENTS_DATABASE_URL ?? need('DATABASE_URL'), (message, err) => log.error({ err }, `event bus: ${message}`))
await bus.start()

// Bootstrap of a single-tenant dev stack from the environment. It never overwrites configuration already in the database.
const tenant = env.DEFAULT_TENANT ?? 'default'
// OpenSIPS (step 3): the SIP server the browsers register to. OPENSIPS_WS_URL is public; the accounts live in the
// `subscriber` table of OPENSIPS_DB_URL; SIP_DOMAIN defaults to the WS host.
// Step 4: OPENSIPS_MI_URL (`udp:host:port` of mi_datagram) is where the Gateway subscribes to the events, delivered
// to OPENSIPS_EVENTS_LISTEN (`host[:port]`; the loopback and a free port by default), or to OPENSIPS_EVENTS_ADVERTISE
// (`host[:port]`) when OpenSIPS must be given another address than the listening one (0.0.0.0, a container), and
// accepted from the MI host and OPENSIPS_EVENTS_FROM (comma-separated IPv4 addresses or names): event_datagram
// sends from the address its kernel picks for the route, not always the MI one. These variables only seed the
// tenant's provider when the database has none; a stored one is not read again (see the README).
const eventsFrom = (env.OPENSIPS_EVENTS_FROM ?? '').split(',').map(s => s.trim()).filter(Boolean)
if (env.OPENSIPS_WS_URL && !(await store.listProviders()).some(p => p.tenantId === tenant)) {
  const config: StoredOpensipsConfig = {
    websocketUrl: env.OPENSIPS_WS_URL,
    domain: env.SIP_DOMAIN ?? new URL(env.OPENSIPS_WS_URL).hostname,
    ...(env.ICE_SERVERS ? { iceServers: [{ urls: env.ICE_SERVERS.split(',').map(u => u.trim()).filter(Boolean) }] } : {}),
    subscriberDbUrlRef: 'env:OPENSIPS_DB_URL',
    ...(env.OPENSIPS_MI_URL
      ? {
          events: {
            miUrl: env.OPENSIPS_MI_URL,
            ...(env.OPENSIPS_EVENTS_LISTEN ? { listen: env.OPENSIPS_EVENTS_LISTEN } : {}),
            ...(env.OPENSIPS_EVENTS_ADVERTISE ? { advertise: env.OPENSIPS_EVENTS_ADVERTISE } : {}),
            ...(eventsFrom.length ? { from: eventsFrom } : {})
          }
        }
      : {})
  }
  await store.upsertProvider({ tenantId: tenant, type: 'opensips', config })
}
// Meet phone access: one LiveKit for the deployment, enabled when its API credentials are given (step 8, ADR 0018).
// MEET_NUMBER: the access number OpenSIPS sends to LiveKit SIP, read only then: it is nobody's extension.
const conferenceOn = !!(env.LIVEKIT_API_KEY && env.LIVEKIT_API_SECRET && env.LIVEKIT_URL)
const accessNumber = conferenceOn ? env.MEET_NUMBER || '8000' : undefined
if (accessNumber !== undefined && !/^[1-9][0-9]{1,5}$/.test(accessNumber)) throw new Error('MEET_NUMBER must be two to six digits, not starting with 0')

const key = env.SECRETS_KEY ? parseKey(env.SECRETS_KEY) : undefined

// Step 6 (ADR 0016): a first trunk to the operator and its direct numbers from TRUNK_* (docker/pilot/README.md), when
// the tenant has none; administrators change them from then on (/v1/admin/trunks, /v1/admin/dids), the variables are
// not read again. The password is kept encrypted with SECRETS_KEY.
const seed = trunkFromEnv(env)
if (seed && !(await store.listTrunks(tenant)).length) {
  await store.upsertTrunk(trunkRecord(tenant, seed.id, seed.parsed, undefined, key))
  for (const did of seed.dids) await store.upsertDid({ tenantId: tenant, ...did })
}
// The password is in the database from then on, encrypted; left in the environment it is one more copy to protect.
if (seed && env.TRUNK_PASSWORD) log.warn('TRUNK_PASSWORD: the trunk is in the database now (its password encrypted); remove TRUNK_PASSWORD from the environment (.env)')

const turn = turnFromEnv(env)
const registry = new ProviderRegistry(await store.listProviders(), [storedOpensipsFactory({ store, logger: log, ...(key ? { key } : {}), ...(turn ? { turn } : {}) })])
checkOrgAdminRoles(env, registry)
await checkNumbersOnce(env, store, registry.tenants())

// LiveKit SIP sees OpenSIPS only: it takes calls from MEET_INBOUND_ADDRESSES (OpenSIPS's address, comma-separated:
// required, LiveKit refuses an inbound trunk without), places its dial-out calls to MEET_OUTBOUND_ADDRESS (OpenSIPS's
// socket for it) and answers OpenSIPS's challenge with MEET_SIP_USER and MEET_SIP_PASSWORD, the same as OpenSIPS's.
// MEET_MAX_CALL_SEC: the longest a room's call lasts (LiveKit SIP hangs up then), 7200 s by default, as OpenSIPS's.
const conference = conferenceOn && accessNumber
  ? (() => {
      const inboundAddresses = (env.MEET_INBOUND_ADDRESSES ?? '').split(',').map(a => a.trim()).filter(Boolean)
      if (!inboundAddresses.length) throw new Error("MEET_INBOUND_ADDRESSES is required with LIVEKIT_URL: OpenSIPS's address, the only one LiveKit SIP takes calls from")
      const maxCallSec = Number(env.MEET_MAX_CALL_SEC || 7200)
      if (!(Number.isInteger(maxCallSec) && maxCallSec >= 60 && maxCallSec <= 86_400)) throw new Error('MEET_MAX_CALL_SEC must be 60 to 86400 seconds')
      const bridge = new LiveKitConferenceBridge({
        url: env.LIVEKIT_URL!,
        apiKey: env.LIVEKIT_API_KEY!,
        apiSecret: env.LIVEKIT_API_SECRET!,
        dialInNumbers: (env.MEET_DIALIN_NUMBERS || accessNumber).split(',').map(e164 => ({ country: env.MEET_DIALIN_COUNTRY || 'FR', e164: e164.trim() })),
        inboundAddresses,
        maxCallSec,
        outboundAddress: need('MEET_OUTBOUND_ADDRESS'),
        ...(env.MEET_SIP_PASSWORD ? { outboundAuth: { username: env.MEET_SIP_USER ?? 'livekit', password: env.MEET_SIP_PASSWORD } } : {}),
        ...(env.MEET_NUMBER_PRIVACY ? { numberPrivacy: env.MEET_NUMBER_PRIVACY as 'show' | 'mask' | 'hide' } : {})
      })
      if (!env.MEET_SIP_PASSWORD) log.warn('MEET_SIP_PASSWORD is not set: OpenSIPS refuses the calls of the rooms (dial-out)')
      // Meet owns rooms, PINs and dial-in rules when its external API is configured for the Gateway.
      const meet = env.MEET_URL && env.MEET_CLIENT_ID && env.MEET_CLIENT_SECRET ? new MeetApi({ url: env.MEET_URL, clientId: env.MEET_CLIENT_ID, clientSecret: env.MEET_CLIENT_SECRET }) : undefined
      // The trunks LiveKit needs (accept calls to the dial-in number, place dial-out calls). LiveKit may start later.
      // Then, without Meet, the dispatch rules that let in no room the Gateway serves are deleted (third review n°4).
      const prepare = (attempt = 0): void => {
        bridge.ensureTrunks().then(
          () => {
            if (meet) return
            sweepDialIns(bridge, store)
              .then(dropped => dropped.length && log.warn(`LiveKit SIP: ${dropped.length} dial-in rule(s) of no room served deleted: ${dropped.join(', ')}`))
              .catch((err: unknown) => log.error({ err }, 'LiveKit SIP dial-in rules not swept'))
          },
          (err: unknown) => {
            log.warn({ err }, 'LiveKit SIP trunks not ready, retrying')
            if (attempt < 30) setTimeout(() => prepare(attempt + 1), 10_000).unref()
          }
        )
      }
      prepare()
      return { bridge: () => bridge, ...(meet ? { meet } : {}), accessNumber, ...webhookKeyFromEnv(env) }
    })()
  : undefined

// Web Push (step 5, ADR 0015): VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY (both or neither; `npx web-push
// generate-vapid-keys`), else a pair made at the first start and kept in the database, encrypted with SECRETS_KEY.
// VAPID_SUBJECT tells the push services whom to reach (mailto: or https:); the first https origin of CORS_ORIGINS (the
// app) by default. PUSH_SERVICES: the push services allowed (the browsers' own by default); PUSH_PROXY: a proxy to them.
const vapidGiven = env.VAPID_PUBLIC_KEY || env.VAPID_PRIVATE_KEY
if (vapidGiven && !(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY)) throw new Error('VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY go together')
if (env.VAPID_PUBLIC_KEY && Buffer.from(env.VAPID_PUBLIC_KEY, 'base64url').length !== 65) throw new Error('VAPID_PUBLIC_KEY must be a P-256 public key in base64url (65 bytes)')
if (env.VAPID_PRIVATE_KEY && Buffer.from(env.VAPID_PRIVATE_KEY, 'base64url').length !== 32) throw new Error('VAPID_PRIVATE_KEY must be a P-256 private key in base64url (32 bytes)')
const vapidSubject = env.VAPID_SUBJECT ?? env.CORS_ORIGINS?.split(',').map(o => o.trim()).find(o => o.startsWith('https://'))
const push =
  vapidSubject && (vapidGiven || key)
    ? new WebPush({
        store,
        ...(key ? { key } : {}),
        ...(vapidGiven ? { vapid: { publicKey: env.VAPID_PUBLIC_KEY!, privateKey: env.VAPID_PRIVATE_KEY! } } : {}),
        subject: parseVapidSubject(vapidSubject),
        services: parsePushServices(env.PUSH_SERVICES),
        ...(env.PUSH_PROXY ? { proxy: env.PUSH_PROXY } : {})
      })
    : undefined
if (!push) log.warn('no notifications of calls without a window (Web Push): set VAPID_SUBJECT (or an https origin in CORS_ORIGINS), and SECRETS_KEY or the VAPID keys')

// A group's number is never given to someone: a member event reads the tenant's groups first (ADR 0014).
const groupNumbers = async (tenantId: string) => {
  if (!registry.serves(tenantId)) return []
  const provider = registry.forTenant(tenantId)
  // The numbers of the call flows (step 11c-2) are no one's extension either.
  return [...(provider.listGroups ? (await provider.listGroups()).map(g => g.number) : []), ...(await store.listCallFlows(tenantId)).map(f => f.number)]
}
const reserved = async (t: string) => [...(await groupNumbers(t)), ...(conference && accessNumber ? [accessNumber] : [])]
// The member events of the platform (RABBITMQ_URL) give the extensions.
const memberAccounts = env.RABBITMQ_URL ? new MemberAccounts({ store, reserved, serves: t => registry.serves(t), log }) : undefined
if (!memberAccounts) log.warn('no RABBITMQ_URL: nobody is given an extension')
// A "do not disturb" chosen in Phone goes to the common settings on a connection of its own, opened at the first one.
const settingsUpdates = env.RABBITMQ_URL && env.USER_SETTINGS_EXCHANGE && env.PLATFORM_DO_NOT_DISTURB === '1' ? { client: new RabbitMQClient({ url: env.RABBITMQ_URL, logger: log }), exchange: env.USER_SETTINGS_EXCHANGE } : undefined
// Opened once: after that the client comes back by itself, and a second opening would cross its own.
let settingsUpdatesOpen: Promise<void> | undefined
const languages =
  env.RABBITMQ_URL && env.USER_SETTINGS_EXCHANGE
    ? new UserLanguages(
        store,
        () => registry.tenants(),
        settingsUpdates && {
          log,
          publish: async update => {
            await (settingsUpdatesOpen ??= settingsUpdates.client.init().catch((err: unknown) => {
              settingsUpdatesOpen = undefined
              throw err
            }))
            await settingsUpdates.client.publish(settingsUpdates.exchange, 'user.settings.update', { ...update }, { maxAttempts: 3 })
          }
        }
      )
    : undefined
// Webhooks (step 10a, ADR 0020), with SECRETS_KEY: deliveries in https only, on port 443 (80 in http; WEBHOOK_PORTS:
// others), never to this host or the private networks, unless the operator opens some to one organisation
// (WEBHOOK_PRIVATE_NETWORKS, `acme=10.20.0.0/16;beta=192.0.2.10`, a bare list for DEFAULT_TENANT: the CRM of that
// organisation in its network, never the others') or allows http (WEBHOOK_ALLOW_HTTP=1, development only). Never,
// whatever it opened, to the addresses of this host's interfaces (its public one included) nor to
// WEBHOOK_DENY_NETWORKS (the platform's other public addresses: its entry point, services that trust the Gateway's
// address).
const webhookOpen = parseTenantNetworks(env.WEBHOOK_PRIVATE_NETWORKS, tenant)
// Said at each start: what the operator opened, to whom; an organisation no provider configuration serves (a typing
// error, another case) opens nothing now, and would to one made later under that name.
for (const [t, networks] of webhookOpen) {
  log.info(`webhooks: networks opened to the deliveries of ${JSON.stringify(t)}: ${networks.entries.join(', ')}`)
  if (!registry.serves(t)) log.warn(`WEBHOOK_PRIVATE_NETWORKS names ${JSON.stringify(t)}, which no provider configuration serves: check how its organisation is written`)
}
const webhookPorts = parsePorts(env.WEBHOOK_PORTS)
const webhookDeny = denyNetworks(env.WEBHOOK_DENY_NETWORKS, networkInterfaces())
const webhookHttp = env.WEBHOOK_ALLOW_HTTP === '1'
if (webhookHttp) log.warn('WEBHOOK_ALLOW_HTTP=1: webhooks may be delivered in clear (http), for development only')
if (!key) log.warn('no webhooks without SECRETS_KEY (their secrets are kept encrypted with it)')
// The operator of the trunks (step 10b, ADR 0021: OVHcloud) and the mailboxes (step 11a, ADR 0022: Wazo Platform) are
// configured per tenant (ADR 0036), by its administrators (/v1/admin/operator/config, /v1/admin/voicemail/config), the
// keys kept encrypted with SECRETS_KEY. The environment only seeds DEFAULT_TENANT, when nothing is stored for it:
// OVH_APPLICATION_KEY, OVH_APPLICATION_SECRET, OVH_CONSUMER_KEY and OVH_BILLING_ACCOUNT (all four, or none),
// OVH_ENDPOINT (ovh-eu by default, ovh-ca or ovh-us, never a URL); WAZO_URL, WAZO_USER, WAZO_PASSWORD, WAZO_TENANT
// (voicemail.ts). The tuning of the messages (VOICEMAIL_*) stays the platform's. Without a configuration, a call nobody
// takes ends as before. The messages are kept VOICEMAIL_RETENTION_DAYS (30 by default).
await seedIntegrationsFromEnv({ store, tenantId: tenant, env, key })
const voicemailRetentionDays = retentionDaysOf(env)
// What the checks at the start know of the default tenant's mailboxes (its stored configuration is built at each request).
const voicemail = (await store.getTenantIntegration(tenant, 'voicemail')) ? { ...(env.VOICEMAIL_MAX_SEC ? { maxMessageSec: Number(env.VOICEMAIL_MAX_SEC) } : {}) } : undefined
if (!voicemail) log.warn('no mailboxes for the default tenant (WAZO_URL, WAZO_USER, WAZO_PASSWORD, or /v1/admin/voicemail/config): a call nobody takes is not taken by a mailbox')
// The transcription of the messages (step 11b, ADR 0023): LinTO STT at LINTO_URL; the bot's notices in Twake Chat:
// MATRIX_HOMESERVER_URL and MATRIX_BOT_TOKEN (the bot's access token: the environment only), each person's Matrix id
// from MATRIX_USER_TEMPLATE (voicemail-transcripts.ts). Only with the mailboxes.
const transcription = transcriptionFromEnv(env, !!key)
const notices = matrixFromEnv(env, !!key)
if (transcription) log.info(`voicemail transcription: on, messages of ${transcription.maxSec} s at most, ${transcription.queueMax} waiting at most`)
if (key && !transcription) log.warn('the messages are not transcribed (LINTO_URL)')
if (notices && !notices.userTemplate) log.warn("the bot knows nobody's Matrix account: set MATRIX_USER_TEMPLATE")
if (notices && !notices.appUrl) log.warn("the bot's notices carry no link to TwakePhone: set APP_URL (or an https origin in CORS_ORIGINS)")
// The recording and the supervision of the calls that have a channel at Wazo (step 11d, ADR 0029): the AMI of its
// Asterisk (WAZO_AMI, and its two accounts WAZO_GATEWAY_AMI_*, WAZO_GATEWAY_ORIGINATE_*) and its recordings server (WAZO_RECORDINGS_URL,
// WAZO_RECORDINGS_TOKEN). Recordings are kept RECORDING_RETENTION_DAYS (30 by default).
const supervision = supervisionFromEnv(env)
const recordingRetentionDays = recordingRetentionDaysOf(env)
const memberErasureDays = memberErasureDaysOf(env)
if (supervision) log.info(`supervision: on, the recordings of ${JSON.stringify(tenant)} kept ${recordingRetentionDays ? `${recordingRetentionDays} days` : 'for ever'}`)
const hstsMaxAge = env.HSTS_MAX_AGE ? Number(env.HSTS_MAX_AGE) : undefined
if (hstsMaxAge !== undefined && !(Number.isInteger(hstsMaxAge) && hstsMaxAge >= 0)) throw new Error('HSTS_MAX_AGE must be a number of seconds')
const metricsPort = metricsPortFromEnv(env)
const metrics = metricsPort ? createMetrics() : undefined
const oidc = await oidcFromEnv(env, store)
const contactSearch = contactSearchFromEnv(env)
const app = await buildApp(registry, {
  logger: log,
  store,
  ...(metrics ? { metrics } : {}),
  bus,
  directory: new StoreDirectory(store),
  ...(memberAccounts ? { memberAccounts } : {}),
  ...(languages ? { languages } : {}),
  ...(contactSearch ? { contactSearch } : {}),
  ...(hstsMaxAge !== undefined ? { security: { hstsMaxAge, hstsIncludeSubDomains: env.HSTS_INCLUDE_SUBDOMAINS === '1' } } : {}),
  auth: authenticatorFromEnv(env, oidc),
  ...(oidc ? { oidc } : {}),
  ...(env.MULTI_TENANT === '1' ? { trunkAddresses: (trunk: TrunkAddresses) => checkPublicAddresses(trunk, webhookDeny), confirmNumbers: true, sharedPlatform: true } : {}),
  ...(push ? { push } : {}),
  ...(key ? { secretsKey: key } : {}),
  webhooks: { policy: { allowHttp: webhookHttp, ...(webhookPorts ? { ports: webhookPorts } : {}) }, open: webhookOpen, deny: webhookDeny },
  integrations: defaultIntegrations(env, key),
  ...(conference ? { conference } : {}),
  voicemailRetentionDays,
  memberErasureDays,
  ...(supervision ? { supervision: (t: string) => (t === tenant ? supervision : undefined), recordingRetentionDays } : {}),
  ...(transcription ? { transcription } : {}),
  ...(notices ? { notices } : {})
})
app.addHook('onClose', async () => bus.close())
app.addHook('onClose', async () => supervision?.close())
registry.startAll(message => log.warn(message))
if (memberAccounts) {
  const memberEvents = consumeMemberEvents(new RabbitMQClient({ url: need('RABBITMQ_URL'), logger: log }), memberAccounts, { log })
  app.addHook('onClose', memberEvents.close)
}
if (languages) {
  const userSettings = consumeUserSettings(new RabbitMQClient({ url: need('RABBITMQ_URL'), logger: log }), need('USER_SETTINGS_EXCHANGE'), languages, { log })
  app.addHook('onClose', userSettings.close)
  if (settingsUpdates) app.addHook('onClose', () => settingsUpdates.client.close())
}
// With one SIP server for every organisation (MULTI_TENANT), the organisation events of the platform say who has the
// phone: seats give an organisation the deployment's settings on a SIP domain of its own, their loss suspends it.
const deployment = (await store.listProviders()).find(p => p.tenantId === tenant && p.type === 'opensips')?.config as StoredOpensipsConfig | undefined
if (env.RABBITMQ_URL && env.MULTI_TENANT === '1' && deployment) {
  // PLATFORM_SIP_DOMAIN: the domain the organisations' own are under. SIP_DOMAIN is not it: it is DEFAULT_TENANT's.
  const platformDomain = env.PLATFORM_SIP_DOMAIN
  if (platformDomain !== undefined && !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(platformDomain)) throw new Error('PLATFORM_SIP_DOMAIN: a domain name in lowercase')
  if (!platformDomain) log.warn('no PLATFORM_SIP_DOMAIN: an organisation that gets seats is given no SIP domain, and nobody in it can call')
  const phones = new OrganisationPhones({ store, registry, settingsFor: platformDomain ? opensipsSettingsFor(deployment, platformDomain) : () => undefined, log })
  const organisationEvents = consumeOrganisationEvents(new RabbitMQClient({ url: env.RABBITMQ_URL, logger: log }), phones, { log })
  app.addHook('onClose', organisationEvents.close)
  // One Gateway reads the queue: the others follow what it stored.
  const following = setInterval(() => void phones.follow().catch((err: unknown) => log.warn({ err }, 'organisations: the stored providers not followed')), 60_000)
  following.unref()
  app.addHook('onClose', async () => clearInterval(following))
}
// Extensions and groups kept from before step 6a that are emergency numbers (or other short numbers of the French
// plan): a call to them goes to the operator, never to whoever has them. Said at each start until changed.
for (const what of await reservedInUse(store, tenant, await groupNumbers(tenant).catch(() => [])))
  log.warn(`${what} is an emergency number or another short number of the French plan: dialled, it goes to the operator, never there; give it another number`)
// The access number of Meet's rooms (step 8): nobody's extension nor group; the same here and in OpenSIPS, asked once
// it can answer (its MI, a little after the start).
for (const what of await accessNumberInUse(store, tenant, accessNumber, await groupNumbers(tenant).catch(() => [])))
  log.warn(`${what} is the access number of the meeting rooms (MEET_NUMBER): dialled, it goes to LiveKit SIP, never there; give it another number`)
setTimeout(() => {
  if (!registry.serves(tenant)) return
  void Promise.resolve(registry.forTenant(tenant).getMeetAccess?.())
    .then(sip => {
      for (const what of meetAccessMismatch(accessNumber, sip)) log.warn(what)
    })
    .catch((err: unknown) => log.warn(`the access number of the meeting rooms not compared with OpenSIPS's: ${err instanceof Error ? err.message : String(err)}`))
  // The mailboxes likewise: OpenSIPS's own bound of a call to one, not this Gateway's.
  void Promise.resolve(registry.forTenant(tenant).getVoicemailSettings?.())
    .then(sip => {
      for (const what of voicemailMismatch(voicemail, sip)) log.warn(what)
    })
    .catch((err: unknown) => log.warn(`the mailboxes not compared with OpenSIPS's: ${err instanceof Error ? err.message : String(err)}`))
}, 10_000).unref()
// The transcription service and the bot, asked once at the start: what is wrong is said now, not at the first message.
void transcription?.provider.probe?.().catch((err: unknown) => log.warn(`LinTO STT does not answer yet (LINTO_URL): ${err instanceof Error ? err.message : String(err)}`))
void notices?.bot.probe().then(
  () => notices.bot.whoami().then(me => log.info(`Matrix: the bot is ${me.userId}`)),
  (err: unknown) => log.warn(`the Matrix bot cannot reach its homeserver or its token is refused: ${err instanceof Error ? err.message : String(err)}`)
)
if (metrics) {
  const served = await serveMetrics(metrics, { port: metricsPort! })
  app.addHook('onClose', served.close)
  log.info(`metrics: on :${served.port}/metrics`)
}
await app.listen({ host: env.HOST ?? '0.0.0.0', port: Number(env.PORT ?? 8080) })
lifecycle.started(() => drain(app))
