import { afterEach, describe, expect, it } from 'vitest'
import type { ProviderFactory, TelephonyProvider } from '@twake/telephony-provider-sdk'
import type { Presence, User } from '@twake/telephony-types'
import { buildApp } from './app.js'
import { DevAuthenticator } from './auth.js'
import { MemberAccounts } from './member-events.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'
import { UserLanguages, type SettingsUpdate } from './user-language.js'

let close: (() => Promise<unknown>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
})

const NOW = Date.parse('2026-12-25T10:00:00Z')
const LATER = '2026-12-25T18:00:00.000Z'
const ALICE = 'alice@acme.example'

const setup = async ({ follows = true, sends = false, broker = async () => undefined }: { follows?: boolean; sends?: boolean; broker?: () => Promise<void> } = {}) => {
  /** What Phone sent to the common settings, in order. */
  const sent: SettingsUpdate[] = []
  const publish = async (update: SettingsUpdate) => {
    sent.push(update)
    await broker()
  }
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
  const languages = new UserLanguages(store, () => ['acme', 'beta'], follows ? (sends ? { publish } : { now: () => NOW }) : undefined)
  const app = await buildApp(registry, { store, auth: new DevAuthenticator(), memberAccounts: accounts, languages })
  registry.startAll()
  close = () => app.close()
  const said = (version: number, doNotDisturb?: unknown, email = ALICE) =>
    languages.apply({ source: 'test', nickname: 'alice', version, payload: { email, language: 'fr', ...(doNotDisturb !== undefined ? { do_not_disturb: doNotDisturb } : {}) } })
  const as = (user: string, tenant = 'acme') => ({ 'x-dev-user': `uuid-${user}`, 'x-dev-tenant': tenant })
  const choice = async (user = 'alice', tenant = 'acme') => (await app.inject({ url: '/api/v1/me/presence', headers: as(user, tenant) })).json<{ choice?: { status: string; until?: string; message?: string } }>().choice
  const choose = (body: object, user = 'alice') => app.inject({ method: 'PUT', url: '/api/v1/me/presence', headers: as(user), payload: body })
  /** A choice made in Phone, and what it sends once the answer left. */
  const chooseAndSend = async (body: object, user = 'alice') => {
    expect((await choose(body, user)).statusCode).toBe(200)
    await new Promise(resolve => setTimeout(resolve, 20))
    return sent.map(u => [u.version, u.payload.do_not_disturb])
  }
  return { store, told, member, said, choice, choose, sent, chooseAndSend }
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

describe('a "do not disturb" chosen in Phone', () => {
  const IN_AN_HOUR = new Date(Date.now() + 3_600_000).toISOString()

  it('is sent to the common settings at the version after the last settings read, and its answer changes nothing', async () => {
    const { said, chooseAndSend, sent, told, choice } = await setup({ sends: true })
    await said(3, null)
    expect(await chooseAndSend({ status: 'dnd', until: IN_AN_HOUR, message: 'In a meeting' })).toEqual([[4, { until: IN_AN_HOUR }]])
    expect(sent[0]).toMatchObject({ source: 'twake-phone', nickname: 'alice', version: 4, payload: { do_not_disturb: { until: IN_AN_HOUR } } })
    expect(sent[0]!.request_id).toBeTruthy()
    expect(sent[0]!.timestamp).toBeGreaterThan(0)
    expect(Object.keys(sent[0]!.payload)).toEqual(['do_not_disturb'])
    const before = told.length
    await said(4, { until: IN_AN_HOUR })
    expect(told).toHaveLength(before)
    expect(sent).toHaveLength(1)
    expect(await choice()).toMatchObject({ status: 'dnd', message: 'In a meeting' })
    expect(await chooseAndSend({ status: 'available' })).toEqual([[4, { until: IN_AN_HOUR }], [5, null]])
  })

  it('sends nothing for someone no settings were ever read for, nor an end when none was on, nor an absence', async () => {
    const { said, chooseAndSend } = await setup({ sends: true })
    expect(await chooseAndSend({ status: 'dnd' })).toEqual([])
    await said(3, null)
    expect(await chooseAndSend({ status: 'away', until: IN_AN_HOUR })).toEqual([])
    expect(await chooseAndSend({ status: 'available' })).toEqual([])
  })

  it('does not send back what the settings said, and sends an absence over it as its end', async () => {
    const { said, chooseAndSend, sent } = await setup({ sends: true })
    await said(3, { until: null })
    expect(sent).toEqual([])
    expect(await chooseAndSend({ status: 'dnd' })).toEqual([])
    expect(await chooseAndSend({ status: 'away' })).toEqual([[4, null]])
  })

  it('is sent again, three times in all, when settings of its version still hold the value from before it; Phone keeps the choice', async () => {
    const { said, chooseAndSend, sent, choice } = await setup({ sends: true })
    await said(3, null)
    await chooseAndSend({ status: 'dnd' })
    await said(4, null)
    await said(5)
    expect(sent.map(u => u.version)).toEqual([4, 5, 6])
    await said(6, null)
    await said(7, null)
    expect(sent).toHaveLength(3)
    expect(await choice()).toMatchObject({ status: 'dnd' })
  })

  it('gives way to a choice made elsewhere since', async () => {
    const { said, chooseAndSend, sent, choice } = await setup({ sends: true })
    await said(3, null)
    await chooseAndSend({ status: 'dnd' })
    await said(4, { until: IN_AN_HOUR })
    expect(sent).toHaveLength(1)
    expect(await choice()).toMatchObject({ status: 'dnd', until: IN_AN_HOUR })
  })

  it('keeps the last of two choices made one after the other, whatever the answer to the first says', async () => {
    const { said, chooseAndSend, told, choice } = await setup({ sends: true })
    await said(3, null)
    await chooseAndSend({ status: 'dnd' })
    expect(await chooseAndSend({ status: 'available' })).toEqual([[4, { until: null }], [5, null]])
    const before = told.length
    await said(4, { until: null })
    await said(5, null)
    expect(told).toHaveLength(before)
    expect(await choice()).toBeUndefined()
  })

  it('goes on reading the settings while a change sent again waits for a broker that does not answer', async () => {
    let answers = true
    const { said, chooseAndSend, sent, choice } = await setup({ sends: true, broker: () => (answers ? Promise.resolve() : new Promise<void>(() => undefined)) })
    await said(3, null)
    await chooseAndSend({ status: 'dnd' })
    answers = false
    await said(4, null)
    expect(sent).toHaveLength(2)
    await said(5, { until: IN_AN_HOUR })
    expect(await choice()).toMatchObject({ status: 'dnd', until: IN_AN_HOUR })
  })

  it('loses neither the choice nor the settings when both come at the same moment', async () => {
    const { said, choose, sent, store } = await setup({ sends: true })
    await said(3, null)
    await Promise.all([choose({ status: 'dnd' }), said(4, null, ALICE), choose({ status: 'dnd' }), said(5)])
    await new Promise(resolve => setTimeout(resolve, 50))
    const kept = (await store.getOperatorState('acme', 'language:uuid-alice')) as { version: number; sent?: { value: unknown; version: number } }
    expect(kept.version).toBe(5)
    expect(kept.sent).toMatchObject({ value: { until: null } })
    expect(kept.sent!.version).toBe(sent.at(-1)!.version)
    expect(kept.sent!.version).toBeGreaterThan(5)
  })

  it('sends the date in UTC, as the common settings take it', async () => {
    const { said, chooseAndSend } = await setup({ sends: true })
    await said(3, null)
    const local = new Date(Date.now() + 3_600_000)
    const offset = `${local.toISOString().slice(0, 19).replace(/T(\d\d)/, (_, h: string) => `T${String((Number(h) + 2) % 24).padStart(2, '0')}`)}+02:00`
    const [[, value]] = (await chooseAndSend({ status: 'dnd', until: offset })) as [[number, { until: string }]]
    expect(value.until).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
  })

  it('never holds or fails the choice when the broker does not answer or refuses', async () => {
    for (const broker of [() => new Promise<void>(() => undefined), () => Promise.reject(new Error('no broker'))]) {
      const { said, chooseAndSend, choice } = await setup({ sends: true, broker })
      await said(3, null)
      expect(await chooseAndSend({ status: 'dnd' })).toEqual([[4, { until: null }]])
      expect(await choice()).toMatchObject({ status: 'dnd' })
      await close?.()
    }
  })
})
