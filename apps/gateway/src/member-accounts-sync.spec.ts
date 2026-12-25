import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProviderFactory, TelephonyProvider } from '@twake/telephony-provider-sdk'
import { buildApp } from './app.js'
import { TicketStore } from './auth.js'
import { StoreDirectory } from './directory.js'
import { EventBus } from './events.js'
import { MemberAccounts } from './member-events.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'

const closing: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const close of closing.splice(0)) await close()
})

/** A Gateway on `store`, whose provider keeps what it is told of the holders and of the people the platform spoke of. */
const start = async (store = new MemoryStore()) => {
  process.env.AUTH_MODE = 'dev'
  const told: { holders: string[]; known: string[] }[] = []
  const provider = {
    getStatus: () => 'CONNECTED',
    getCapabilities: async () => ({}),
    setPresence: async () => {},
    syncExtensions: async (holders: { extension: string; userId: string }[], known: readonly string[] = []) => void told.push({ holders: holders.map(h => `${h.extension}=${h.userId}`), known: [...known].sort() }),
    subscribe: async function* () {},
    close: async () => {}
  }
  const factory: ProviderFactory<unknown> = { type: 'recording', create: () => provider as unknown as TelephonyProvider }
  const registry = new ProviderRegistry([{ tenantId: 'A', type: 'recording', config: {} }], [factory])
  const accounts = new MemberAccounts({ store, reserved: async () => [] })
  const app = await buildApp(registry, { store, bus: new EventBus(), directory: new StoreDirectory(store), tickets: new TicketStore(), memberAccounts: accounts })
  closing.push(() => app.close())
  registry.startAll()
  let minute = 0
  const said = (event: string, uuid: string, over: object = {}) => accounts.apply(`b2b.member.${event}`, { organizationId: 'A', uuid, timestamp: `2026-12-25T10:${String(minute++).padStart(2, '0')}:00.000Z`, ...over })
  const last = (expected: { holders: string[]; known: string[] }) => vi.waitFor(() => expect(told.at(-1)).toEqual(expected))
  return { store, said, last, close: () => app.close() }
}

describe('the provider is told whom the platform spoke of, with who holds each extension', () => {
  it.each(['deleted', 'disabled'])('the only holder %s: nobody holds an extension, and the platform said so', async event => {
    const { said, last } = await start()
    await said('created', 'alice', { extension: '101' })
    await last({ holders: ['101=alice'], known: ['alice'] })
    await said(event, 'alice')
    await last({ holders: [], known: ['alice'] })
  })

  it('a Gateway that starts after the change says the same', async () => {
    const first = await start()
    await first.said('created', 'alice', { extension: '101' })
    await first.said('created', 'bob', { extension: '102' })
    await first.last({ holders: ['101=alice', '102=bob'], known: ['alice', 'bob'] })
    await first.close()
    // The mapping gone and the record written, as an event leaves them, with nobody to tell the provider.
    await new MemberAccounts({ store: first.store, reserved: async () => [] }).apply('b2b.member.deleted', { organizationId: 'A', uuid: 'alice', timestamp: '2026-12-25T11:00:00.000Z' })
    const { last } = await start(first.store)
    await last({ holders: ['102=bob'], known: ['alice', 'bob'] })
  })

  it('a store that knows nobody says of nobody that the platform spoke of them', async () => {
    await (await start()).last({ holders: [], known: [] })
    // A mapping written by hand is of someone the platform said nothing of.
    const store = new MemoryStore()
    await store.upsertMapping({ tenantId: 'A', userId: 'carol', extension: '103' })
    await (await start(store)).last({ holders: ['103=carol'], known: [] })
  })
})
