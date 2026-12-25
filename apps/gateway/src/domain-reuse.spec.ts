import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { anIdentity } from '@linagora/twake-node-oidc/testing'
import type { ProviderContext, ProviderFactory, TelephonyProvider } from '@twake/telephony-provider-sdk'
import { buildApp } from './app.js'
import { OidcAuthenticator } from './auth.js'
import { MemberAccounts } from './member-events.js'
import { OrganisationPhones, opensipsSettingsFor } from './organisation-phones.js'
import type { StoredOpensipsConfig } from './providers.js'
import { WebPush } from './push.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'
import { UserLanguages } from './user-language.js'
import { startPushService } from '../test/push-service.mjs'

// One mail domain, acme.example: the organisation `old` had it and is deleted, `new` has it now, with the same people's
// addresses. Their ids are the same too, so that only the organisation tells them apart.

const ALICE = 'alice@acme.example'
const deployment: StoredOpensipsConfig = { websocketUrl: 'wss://sip.example.test/ws', domain: 'main.sip.example.test', subscriberDbUrlRef: 'env:OPENSIPS_DB_URL' }

let service: Awaited<ReturnType<typeof startPushService>>
beforeAll(async () => {
  service = await startPushService()
})
afterAll(async () => service.stop())

let close: (() => Promise<unknown>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
})

const setup = async () => {
  const store = new MemoryStore()
  /** The SIP domains the server serves, and whose they are. */
  const domains = new Map<string, string>()
  const domainOf = (config: unknown) => (config as StoredOpensipsConfig).domain
  const factory: ProviderFactory<unknown> = {
    type: 'opensips',
    create: (config, context?: ProviderContext) => {
      domains.set(domainOf(config), context!.tenantId)
      return {
        getStatus: () => 'CONNECTED',
        getCapabilities: async () => ({ push: true }),
        getPresence: async () => ({ status: 'available', source: 'telephony' }),
        setWakeable: async () => undefined,
        subscribe: async function* () {},
        close: async () => undefined
      } as unknown as TelephonyProvider
    },
    release: async config => void domains.delete(domainOf(config))
  }
  const registry = new ProviderRegistry([], [factory])
  const phones = new OrganisationPhones({ store, registry, settingsFor: opensipsSettingsFor(deployment, 'sip.example.test') })
  const accounts = new MemberAccounts({ store, reserved: async () => [], serves: t => registry.serves(t) })
  const languages = new UserLanguages(store, () => registry.tenants())
  const auth = new OidcAuthenticator({
    authenticate: async token => anIdentity({ userId: 'alice', email: ALICE, organizationId: token })
  })
  const push = new WebPush({ store, key: Buffer.alloc(32, 7), subject: 'mailto:admin@example.test', allowEndpoint: url => url.origin === service.origin, agent: service.agent })
  const app = await buildApp(registry, { store, auth, memberAccounts: accounts, languages, push })
  close = () => app.close()

  const seats = (organizationId: string, phoneSeats: number, timestamp: string) =>
    phones.apply('b2b.organization.updated', { organizationId, organizationDomain: 'acme.example', phoneSeats, timestamp })
  const member = (event: string, organizationId: string, timestamp: string, fields: object = {}) =>
    accounts.apply(`b2b.member.${event}`, { organizationId, uuid: 'alice', username: 'alice', email: ALICE, timestamp, ...fields })
  const as = async (organizationId: string, method: 'GET' | 'POST', path: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${path}`, headers: { authorization: `Bearer ${organizationId}` }, ...(payload ? { payload } : {}) })
  const language = (version: number, value: string) => languages.apply({ version, payload: { email: ALICE, language: value } })

  await seats('old', 5, '2026-12-01T10:00:00.000Z')
  await member('created', 'old', '2026-12-01T10:01:00.000Z', { extension: '101', displayName: 'Alice Before' })
  /** `old` deleted as the platform does it, its members first, then `new` created on the same domain. */
  const handOver = async () => {
    await member('deleted', 'old', '2026-12-10T10:00:00.000Z')
    await phones.apply('b2b.organization.deleted', { organizationId: 'old', organizationDomain: 'acme.example', timestamp: '2026-12-10T10:01:00.000Z' })
    await seats('new', 5, '2026-12-11T10:00:00.000Z')
    await member('created', 'new', '2026-12-11T10:01:00.000Z', { extension: '101', displayName: 'Alice After' })
  }
  return { store, registry, domains, seats, member, as, language, handOver }
}

describe('a mail domain that passes from a deleted organisation to a new one', () => {
  it('gives the new organisation a SIP domain of its own, and leaves none to the deleted one', async () => {
    const { registry, domains, handOver } = await setup()
    expect([...domains]).toEqual([['old.sip.example.test', 'old']])
    await handOver()
    expect([...domains]).toEqual([['new.sip.example.test', 'new']])
    expect(registry.tenants()).toEqual(['new'])
  })

  it('signs a person in to the organisation the SSO names, whatever their address: the deleted one has no phone', async () => {
    const { as, handOver } = await setup()
    await handOver()
    expect((await as('new', 'GET', '/me')).json()).toMatchObject({ tenantId: 'new', extension: '101' })
    // Deleted with its organisation: refused there, whatever the token says.
    for (const url of ['/me', '/me/push-subscriptions']) {
      const res = await as('old', 'GET', url)
      expect([res.statusCode, res.json().code]).toEqual([403, 'MEMBER_INACTIVE'])
    }
  })

  it('shows the calls and the colleagues of the new organisation only', async () => {
    const { store, as, handOver } = await setup()
    const call = { callId: 'before', direction: 'inbound', remoteNumber: '+33199000101', startedAt: '2026-12-05T10:00:00.000Z', durationSec: 5, state: 'ended', answered: true } as const
    await store.addHistory({ ...call, tenantId: 'old', userId: 'alice' })
    await handOver()
    expect((await as('new', 'GET', '/calls/history')).json().items).toEqual([])
    expect((await as('new', 'POST', '/people/lookup', { number: '101' })).json()).toMatchObject({ person: { name: 'Alice After' } })
  })

  it('gives the new organisation a browser of the deleted one, which keeps none, and never while the old one is only suspended', async () => {
    const { store, seats, member, as, handOver } = await setup()
    const browser = service.subscribe()
    expect((await as('old', 'POST', '/me/push-subscriptions', browser)).statusCode).toBe(201)
    await seats('old', 0, '2026-12-02T10:00:00.000Z')
    await seats('new', 5, '2026-12-02T10:01:00.000Z')
    await member('created', 'new', '2026-12-02T10:02:00.000Z', { extension: '101' })
    const refused = await as('new', 'POST', '/me/push-subscriptions', browser)
    expect([refused.statusCode, refused.json().code]).toEqual([409, 'PUSH_SUBSCRIPTION_TAKEN'])
    await handOver()
    expect((await as('new', 'POST', '/me/push-subscriptions', browser)).statusCode).toBe(201)
    expect([await store.listPushUsers('old'), await store.listPushUsers('new')]).toEqual([[], ['alice']])
  })

  it('starts the language of a person again: the one of the same address before is not theirs', async () => {
    const { store, as, language, handOver } = await setup()
    await language(7, 'fr')
    expect((await as('old', 'GET', '/me')).json()).toMatchObject({ language: 'fr' })
    await handOver()
    expect((await as('new', 'GET', '/me')).json()).not.toHaveProperty('language')
    // The settings of someone else start at their first version, below the last one of before.
    await language(1, 'en')
    expect((await as('new', 'GET', '/me')).json()).toMatchObject({ language: 'en' })
    expect(await store.listOperatorState('old', 'language:')).toEqual([])
  })

  it('keeps the events of the deleted organisation that come late to that one', async () => {
    const { store, registry, domains, seats, member, handOver } = await setup()
    await handOver()
    expect(await seats('old', 5, '2026-12-05T10:00:00.000Z')).toBe('unchanged')
    await member('updated', 'old', '2026-12-05T10:00:00.000Z', { extension: '102' })
    await member('deleted', 'old', '2026-12-12T10:00:00.000Z')
    expect(registry.tenants()).toEqual(['new'])
    expect(await store.listMappings('old')).toEqual([])
    expect(await store.getMappingByUser('new', 'alice')).toMatchObject({ extension: '101' })
    // Seats said after the deletion: its own SIP domain again, beside the one of the new organisation.
    expect(await seats('old', 5, '2026-12-13T10:00:00.000Z')).toBe('applied')
    expect(Object.fromEntries(domains)).toEqual({ 'new.sip.example.test': 'new', 'old.sip.example.test': 'old' })
  })
})
