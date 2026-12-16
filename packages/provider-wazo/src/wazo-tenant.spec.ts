import { describe, expect, it } from 'vitest'
import { WazoVoicemail, holderKey, mailboxNumber, type Fetch } from './index.js'
import { fakeWazo } from '../test/fake-wazo.js'

// ADR 0036: several Wazo tenants on one Wazo platform, reached with one service account. wazo-confd and wazo-calld
// scope every request to the tenant named by the `Wazo-Tenant` header (its uuid, or its slug); without it they use the
// tenant of the token's user. A provider given `wazoTenant` names it on every request to them; without it (the pilot:
// the account's own tenant) it sends no such header. The token request (wazo-auth POST /token) is the account's own.

const TENANT = '3f7c0b1e-5d9a-4c1b-8a2e-0d4f6b7a9c11'
const jean = { extension: '102', userId: 'jean' }
const SECRET = Buffer.alloc(32, 7)
const numberOf = (userId: string) => mailboxNumber(holderKey(SECRET, userId))

const setup = (wazoTenant?: string) => {
  const wazo = fakeWazo(numberOf)
  const seen: { method: string; path: string; headers: Record<string, string> }[] = []
  const fetch: Fetch = async (url, init) => {
    seen.push({ method: init.method, path: new URL(url).pathname, headers: Object.fromEntries(Object.entries(init.headers).map(([k, v]) => [k.toLowerCase(), v])) })
    return wazo.fetch(url, init)
  }
  const vm = new WazoVoicemail({
    authUrl: 'http://wazo.test:9497/0.1',
    confdUrl: 'http://wazo.test:9486/1.1',
    calldUrl: 'http://wazo.test:9500/1.0',
    websocketdUrl: 'ws://wazo.test:9502/',
    username: 'twakephone',
    password: 'not-a-real-password',
    holderSecret: SECRET,
    fetch,
    ...(wazoTenant ? { wazoTenant } : {})
  } as ConstructorParameters<typeof WazoVoicemail>[0])
  /** Everything the Gateway does with a mailbox: make it, list, play, mark read, delete. */
  const useMailbox = async () => {
    await vm.syncMailboxes([jean])
    const box = wazo.boxOf('jean')!
    wazo.state.messages.get(box.id)!.push(wazo.msg('1792289524-00000004', { caller_id_name: 'Alice', timestamp: 1792289524, duration: 7 }))
    await vm.listMessages(jean)
    const rec = await vm.getRecording(jean, '1792289524-00000004')
    for await (const _ of rec!.body) void _
    await vm.markRead(jean, '1792289524-00000004')
    await vm.deleteMessage(jean, '1792289524-00000004')
  }
  const apis = () => seen.filter(r => r.path !== '/0.1/token')
  return { vm, seen, apis, useMailbox }
}

describe('WazoVoicemail with a Wazo tenant (one platform, several organisations)', () => {
  it('names the tenant in the Wazo-Tenant header of every request to confd and calld', async () => {
    const { apis, useMailbox } = setup(TENANT)
    await useMailbox()
    const calls = apis()
    expect(calls.some(r => r.path.startsWith('/1.1/'))).toBe(true)
    expect(calls.some(r => r.path.startsWith('/1.0/'))).toBe(true)
    expect(calls.filter(r => r.headers['wazo-tenant'] !== TENANT).map(r => `${r.method} ${r.path}`)).toEqual([])
  })

  it('sends no Wazo-Tenant header without one: the pilot is unchanged', async () => {
    const { seen, useMailbox } = setup()
    await useMailbox()
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.filter(r => 'wazo-tenant' in r.headers)).toEqual([])
  })

  it('does not put the tenant header on the account\'s own token request', async () => {
    const { seen, useMailbox } = setup(TENANT)
    await useMailbox()
    const tokens = seen.filter(r => r.path === '/0.1/token')
    expect(tokens.length).toBeGreaterThan(0)
    expect(tokens.filter(r => 'wazo-tenant' in r.headers)).toEqual([])
  })
})
