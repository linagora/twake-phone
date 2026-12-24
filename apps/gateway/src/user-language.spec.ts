import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.js'
import { DevAuthenticator } from './auth.js'
import { MemberAccounts } from './member-events.js'
import type { PlatformQueueClient } from './platform-queue.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'
import { UserLanguages, consumeUserSettings } from './user-language.js'

let close: (() => Promise<unknown>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
})

const setup = async () => {
  const store = new MemoryStore()
  const accounts = new MemberAccounts({ store, reserved: async () => [] })
  const member = (event: string, organizationId: string, username: string, timestamp: string) =>
    accounts.apply(`b2b.member.${event}`, { organizationId, username, uuid: `uuid-${username}`, email: `${username}@${organizationId}.example`, timestamp })
  await member('created', 'acme', 'alice', '2026-12-24T10:00:00Z')
  await member('created', 'beta', 'bob', '2026-12-24T10:00:00Z')
  const languages = new UserLanguages(store, () => ['acme', 'beta'])
  const said = (email: string, language: unknown, version = 1, more: object = { timestamp: 1000 }) => languages.apply({ source: 'test', nickname: 'x', version, ...more, payload: { email, language, timezone: 'Europe/Paris' } })
  const app = await buildApp(new ProviderRegistry([]), { store, auth: new DevAuthenticator(), memberAccounts: accounts, languages })
  close = () => app.close()
  const me = async (user: string, tenant: string) => (await app.inject({ url: '/api/v1/me', headers: { 'x-dev-user': `uuid-${user}`, 'x-dev-tenant': tenant } })).json<{ language?: string; theme?: string }>()
  return { store, member, languages, said, me }
}

describe('the language of the common settings', () => {
  it('is the one of the member who has the email, in their organisation only', async () => {
    const { said, me } = await setup()
    await said('Alice@acme.example', 'fr')
    expect((await me('alice', 'acme')).language).toBe('fr')
    expect(await me('alice', 'beta')).not.toHaveProperty('language')
    expect(await me('bob', 'beta')).not.toHaveProperty('language')
  })

  it('follows the version of the settings: one read before a change and sent after it does not undo it', async () => {
    const { said, me } = await setup()
    await said('alice@acme.example', 'fr', 5, { timestamp: 1000 })
    await said('alice@acme.example', 'en', 6, { timestamp: 2000 })
    await said('alice@acme.example', 'fr', 5, { timestamp: 3000 })
    expect((await me('alice', 'acme')).language).toBe('en')
  })

  it('needs no timestamp, and takes a message without a version for the oldest', async () => {
    const { said, me } = await setup()
    await said('alice@acme.example', 'fr', 2, {})
    expect((await me('alice', 'acme')).language).toBe('fr')
    await said('alice@acme.example', 'en', undefined, { version: undefined })
    expect((await me('alice', 'acme')).language).toBe('fr')
  })

  it('takes the last of two messages that carry no version', async () => {
    const { said, me } = await setup()
    await said('alice@acme.example', 'fr', undefined, { version: undefined })
    await said('alice@acme.example', 'en', undefined, { version: undefined })
    expect((await me('alice', 'acme')).language).toBe('en')
  })

  it('takes the messages again of a language kept before versions were', async () => {
    const { store, said, me } = await setup()
    await store.putOperatorState('acme', 'language:uuid-alice', { language: 'fr', at: 9000 })
    await said('alice@acme.example', 'en')
    expect((await me('alice', 'acme')).language).toBe('en')
  })

  it('comes with the theme, which goes when the person has none any more or one Phone does not know', async () => {
    const { languages, me } = await setup()
    const said = (version: number, theme?: unknown) => languages.apply({ version, payload: { email: 'alice@acme.example', language: 'fr', theme } })
    for (const [i, theme] of ['dark', 'auto', 'light'].entries()) {
      await said(i + 1, theme)
      expect(await me('alice', 'acme')).toMatchObject({ language: 'fr', theme })
    }
    await said(4)
    expect(await me('alice', 'acme')).not.toHaveProperty('theme')
    await said(5, 'dark')
    await said(6, 'sepia')
    expect(await me('alice', 'acme')).not.toHaveProperty('theme')
  })

  it('keeps nothing of someone who is no member, nor of a message without a language', async () => {
    const { store, languages, said } = await setup()
    await said('nobody@example.org', 'fr')
    await said('alice@acme.example', '<fr>')
    await said('alice@acme.example', undefined)
    await languages.apply(null)
    await languages.apply({ version: 1, payload: null })
    expect([...(await store.listOperatorState('acme', 'language:')), ...(await store.listOperatorState('beta', 'language:'))]).toEqual([])
  })

  it('goes with the member who is deleted', async () => {
    const { store, member, said } = await setup()
    await said('alice@acme.example', 'fr')
    await member('deleted', 'acme', 'alice', '2026-12-24T11:00:00Z')
    expect(await store.listOperatorState('acme', 'language:')).toEqual([])
    await said('alice@acme.example', 'fr', 5)
    expect(await store.listOperatorState('acme', 'language:')).toEqual([])
  })

  it('is read from the exchange of the common settings', async () => {
    const { languages, me } = await setup()
    const subscriptions: Parameters<PlatformQueueClient['subscribe']>[] = []
    const reader = consumeUserSettings({ init: async () => undefined, subscribe: async (...args) => void subscriptions.push(args), close: async () => undefined }, 'settings', languages)
    await new Promise(resolve => setTimeout(resolve, 5))
    const [exchange, routingKey, queue, handler] = subscriptions[0]!
    expect([exchange, routingKey, queue]).toEqual(['settings', 'user.settings.updated', 'twake-phone.user-settings'])
    await handler({ version: 1, payload: { email: 'bob@beta.example', language: 'en' } }, { exchange, routingKey, headers: {} })
    expect((await me('bob', 'beta')).language).toBe('en')
    await reader.close()
  })
})
