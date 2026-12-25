import { afterEach, describe, expect, it } from 'vitest'
import type { ProviderFactory, TelephonyProvider } from '@twake/telephony-provider-sdk'
import type { Presence, User } from '@twake/telephony-types'
import { buildApp } from './app.js'
import { DevAuthenticator } from './auth.js'
import { MemberAccounts } from './member-events.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'
import { UserLanguages } from './user-language.js'

let close: (() => Promise<unknown>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
})

const NOW = Date.parse('2026-12-25T10:00:00Z')
const LATER = '2026-12-25T18:00:00.000Z'
const ALICE = 'alice@acme.example'

const setup = async ({ follows = true }: { follows?: boolean } = {}) => {
  const store = new MemoryStore()
  /** What each provider was told, in order. */
  const told: { tenantId: string; userId: string; presence: Presence }[] = []
  const factory: ProviderFactory<unknown> = {
    type: 'sip',
    create: (_config, context) =>
      ({
        getStatus: () => 'CONNECTED',
        getCapabilities: async () => ({}),
        getPresence: async () => ({ status: 'available', source: 'telephony' }),
        setPresence: async (user: User, presence: Presence) => void told.push({ tenantId: context!.tenantId, userId: user.id, presence }),
        subscribe: async function* () {},
        close: async () => undefined
      }) as unknown as TelephonyProvider
  }
  const registry = new ProviderRegistry(['acme', 'beta'].map(tenantId => ({ tenantId, type: 'sip', config: {} })), [factory])
  const accounts = new MemberAccounts({ store, reserved: async () => [] })
  const member = (event: string, organizationId: string, username: string, email = `${username}@${organizationId}.example`) =>
    accounts.apply(`b2b.member.${event}`, { organizationId, username, uuid: `uuid-${username}`, email, timestamp: new Date().toISOString() })
  await member('created', 'acme', 'alice')
  await member('created', 'acme', 'bob')
  const languages = new UserLanguages(store, () => ['acme', 'beta'], follows ? { now: () => NOW } : undefined)
  const app = await buildApp(registry, { store, auth: new DevAuthenticator(), memberAccounts: accounts, languages })
  registry.startAll()
  close = () => app.close()
  const said = (version: number, doNotDisturb?: unknown, email = ALICE) =>
    languages.apply({ source: 'test', nickname: 'alice', version, payload: { email, language: 'fr', ...(doNotDisturb !== undefined ? { do_not_disturb: doNotDisturb } : {}) } })
  const as = (user: string, tenant = 'acme') => ({ 'x-dev-user': `uuid-${user}`, 'x-dev-tenant': tenant })
  const choice = async (user = 'alice', tenant = 'acme') => (await app.inject({ url: '/api/v1/me/presence', headers: as(user, tenant) })).json<{ choice?: { status: string; until?: string; message?: string } }>().choice
  const choose = (body: object, user = 'alice') => app.inject({ method: 'PUT', url: '/api/v1/me/presence', headers: as(user), payload: body })
  return { store, told, member, said, choice, choose }
}

describe('the "do not disturb" of the common settings', () => {
  it('puts the member in "do not disturb" until the date said, the provider first, and nobody else', async () => {
    const { said, choice, told } = await setup()
    await said(3, { until: '2026-12-25T18:00:00Z' })
    expect(await choice()).toMatchObject({ status: 'dnd', until: LATER })
    expect(told).toMatchObject([{ tenantId: 'acme', userId: 'uuid-alice', presence: { status: 'dnd', source: 'user', until: LATER } }])
    expect(await choice('bob')).toBeUndefined()
  })

  it('has no end when the settings give none, and ends when they turn it off', async () => {
    const { said, choice, told } = await setup()
    await said(3, { until: null })
    expect(await choice()).toMatchObject({ status: 'dnd' })
    expect(await choice()).not.toHaveProperty('until')
    await said(4, null)
    expect(await choice()).toBeUndefined()
    expect(told.at(-1)?.presence).toMatchObject({ status: 'available' })
  })

  it('keeps the member\'s own message, and gives it to a "do not disturb" that comes over an absence', async () => {
    const { said, choice, choose } = await setup()
    expect((await choose({ status: 'away', message: 'Back on Monday' })).statusCode).toBe(200)
    await said(3, { until: null })
    expect(await choice()).toMatchObject({ status: 'dnd', message: 'Back on Monday' })
  })

  it('changes nothing when the field is absent, is off from the start, or is not one it reads', async () => {
    const { said, choice, choose, told } = await setup()
    await choose({ status: 'dnd', message: 'In a meeting' })
    const before = told.length
    await said(3)
    await said(4, null)
    await said(5, { until: 'tomorrow' })
    await said(6, 'yes')
    expect(told).toHaveLength(before)
    expect(await choice()).toMatchObject({ status: 'dnd', message: 'In a meeting' })
  })

  it('takes a date already past for off: it turns nothing on, and ends the one the settings had turned on', async () => {
    const { said, choice, told } = await setup()
    await said(3, { until: '2026-12-25T09:00:00Z' })
    expect(told).toHaveLength(0)
    await said(4, { until: null })
    await said(5, { until: '2026-12-25T09:30:00Z' })
    expect(await choice()).toBeUndefined()
  })

  it('does not turn it on again when the same settings come again: sent again with their version, or with another setting changed', async () => {
    const { said, choice, choose, told } = await setup()
    await said(3, { until: null })
    await choose({ status: 'available' })
    const before = told.length
    await said(3, { until: null })
    await said(2, { until: LATER })
    await said(4, { until: null })
    expect(told).toHaveLength(before)
    expect(await choice()).toBeUndefined()
  })

  it('does not end a "do not disturb" the settings never turned on', async () => {
    const { said, choice, choose } = await setup()
    await said(3, null)
    await choose({ status: 'dnd' })
    await said(4, null)
    await said(5, { until: '2026-12-25T09:00:00Z' })
    expect(await choice()).toMatchObject({ status: 'dnd' })
  })

  it('reaches the person in each organisation their email is a member of, and skips a member who is deleted', async () => {
    const { said, choice, member } = await setup()
    await member('created', 'beta', 'alice', ALICE)
    await said(3, { until: null })
    expect(await choice('alice', 'acme')).toMatchObject({ status: 'dnd' })
    expect(await choice('alice', 'beta')).toMatchObject({ status: 'dnd' })
    await member('deleted', 'beta', 'alice', ALICE)
    await said(4, null)
    expect(await choice('alice', 'acme')).toBeUndefined()
  })

  it('is not followed unless the deployment says so: the status stays Phone\'s own', async () => {
    const { said, choice, store, told } = await setup({ follows: false })
    await said(3, { until: null })
    expect(told).toHaveLength(0)
    expect(await choice()).toBeUndefined()
    expect(await store.getOperatorState('acme', 'language:uuid-alice')).toEqual({ language: 'fr', version: 3, nickname: 'alice' })
  })
})
