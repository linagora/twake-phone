import { describe, expect, it } from 'vitest'
import { buildApp } from './app.js'
import { MEMBER, type MemberRecord } from './member-events.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'

const TOKEN = 'the-token-of-the-platform-service-of-the-tests'
const URL = '/api/v1/admin/members'

const setup = async () => {
  process.env.AUTH_MODE = 'dev'
  const store = new MemoryStore()
  const member = (tenantId: string, userId: string, record: MemberRecord, extension?: string) =>
    Promise.all([
      store.putOperatorState(tenantId, `${MEMBER}${userId}`, record),
      extension ? store.upsertMapping({ tenantId, userId, extension, source: 'event', syncedAt: new Date(0).toISOString() }) : undefined
    ])
  const app = await buildApp(new ProviderRegistry([]), { store, admin: { adminRole: 'twakephone-admin', adminUsers: new Set(['A:root']), orgAdminRoles: new Set(['owner']), platformToken: TOKEN } })
  const platform = (organization: string, token = TOKEN) => ({ authorization: `Bearer ${token}`, 'x-organization-id': organization })
  const as = (user: string, tenant = 'A') => ({ 'x-dev-user': user, 'x-dev-tenant': tenant })
  const members = async (headers: Record<string, string>) => (await app.inject({ url: URL, headers })).json<{ items: Record<string, unknown>[] }>().items
  return { app, store, member, platform, as, members }
}

describe('what Phone knows of the members of an organisation', () => {
  it('says the extension each member holds, and the extension and work number the platform said last', async () => {
    const { member, platform, members } = await setup()
    await member('A', 'u-alice', { extension: '101', workPhone: '+33199000101', displayName: 'Alice' }, '101')
    // Asked for an extension that was refused: none held.
    await member('A', 'u-bob', { extension: '102' })
    await member('A', 'u-carol', { extension: '103', disabled: true })
    await member('A', 'u-dan', { deleted: true })
    await member('A', 'u-erin', { username: 'erin' })
    await member('B', 'u-zoe', { extension: '101' }, '101')

    expect(await members(platform('A'))).toEqual([
      { userId: 'u-alice', extension: '101', said: { extension: '101', workPhone: '+33199000101' } },
      { userId: 'u-bob', said: { extension: '102' } },
      { userId: 'u-carol', said: { extension: '103' }, disabled: true },
      { userId: 'u-erin', said: {} }
    ])
    expect(await members(platform('B'))).toEqual([{ userId: 'u-zoe', extension: '101', said: { extension: '101' } }])
  })

  it('lists an extension held without a record of the platform', async () => {
    const { store, platform, members } = await setup()
    await store.upsertMapping({ tenantId: 'A', userId: 'u-old', extension: '150', source: 'event', syncedAt: new Date(0).toISOString() })

    expect(await members(platform('A'))).toEqual([{ userId: 'u-old', extension: '150' }])
  })

  it('answers the platform and the administrators, and no one else', async () => {
    const { app, member, platform, as, members } = await setup()
    await member('A', 'u-alice', { extension: '101' }, '101')

    expect(await members(as('root'))).toHaveLength(1)
    expect((await app.inject({ url: URL, headers: as('bob') })).statusCode).toBe(403)
    expect((await app.inject({ url: URL, headers: { ...as('olivia'), 'x-dev-org-role': 'owner' } })).statusCode).toBe(403)
    expect((await app.inject({ url: URL, headers: platform('A', `${TOKEN}x`) })).statusCode).toBe(401)
    expect((await app.inject({ url: URL, headers: { authorization: `Bearer ${TOKEN}` } })).statusCode).toBe(400)
    expect((await app.inject({ url: URL })).statusCode).toBe(401)
  })
})
