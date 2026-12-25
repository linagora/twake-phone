import { afterEach, describe, expect, it } from 'vitest'
import { OpensipsProvider, disableRegistration, reloadTrunks, type TrunkTables } from './index.js'
import { fakeOpensips } from '../test/fake-opensips.js'

const quiet = { info: () => undefined, warn: () => undefined }
const NOT_FOUND = { code: -32601, message: 'Method not found' }
const trunk = { id: 'operator', auth: 'register' as const, domain: 'operator.example', proxies: ['192.0.2.20'], username: '0033199000100', password: 'not-a-real-one', codecs: ['PCMA' as const], numberFormat: 'e164' as const, defaultNumber: '+33199000100' }
const sets = [{ id: 'operator', setid: 1, aor: 'sip:0033199000100@operator.example' }]

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

const standby = async (regError?: { code: number; message: string }) => {
  const sips = await fakeOpensips()
  cleanups.push(sips.close)
  sips.state.regError = regError
  sips.state.dispatcher.PARTITIONS[0]!.SETS.push({ id: 1, Destinations: [{ URI: 'sip:192.0.2.20:5060', state: 'Active' }] })
  const trunks = { set: async () => ({ dispatcher: true, registrant: true, forget: [] }), sets: async () => sets } as unknown as TrunkTables
  const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', events: { miUrl: sips.url, timeoutMs: 300 }, trunks, logger: quiet })
  cleanups.push(() => p.close())
  await new Promise<void>((resolve, reject) => {
    const start = Date.now()
    const tick = () => (p.getStatus() === 'CONNECTED' ? resolve() : Date.now() - start > 3_000 ? reject(new Error('no subscription')) : setTimeout(tick, 10))
    tick()
  })
  return { sips, p }
}

describe('an OpenSIPS standby without uac_registrant (ADR 0037)', () => {
  it('changing the trunks succeeds when reg_reload is "Method not found"', async () => {
    const { sips, p } = await standby(NOT_FOUND)
    await expect(p.setTrunks([trunk], [])).resolves.toBeUndefined()
    expect(sips.requests.map(r => r.method).filter(m => m.endsWith('_reload'))).toEqual(['ds_reload', 'reg_reload', 'dp_reload'])
  })

  it('shows the trunk servers without a registration state when reg_list is "Method not found"', async () => {
    const { p } = await standby(NOT_FOUND)
    expect(await p.getTrunkStatus()).toEqual([{ id: 'operator', servers: [{ address: '192.0.2.20:5060', state: 'up' }] }])
  })

  it('still fails the trunk change on any other reg_reload error', async () => {
    const { p } = await standby({ code: 500, message: 'Internal error' })
    await expect(p.setTrunks([trunk], [])).rejects.toMatchObject({ statusCode: 502, code: 'TRUNK_RELOAD_FAILED', message: expect.stringContaining('reg_reload') })
  })

  it('still fails the trunk status on any other reg_list error', async () => {
    const { p } = await standby({ code: 500, message: 'Internal error' })
    await expect(p.getTrunkStatus()).rejects.toThrow()
  })
})

describe('ending a registration (reg_disable)', () => {
  const registration = { aor: 'sip:line@operator.example', contact: 'sip:line@192.0.2.1:5070', registrar: 'sip:operator.example' }
  const answering = async (regError?: { code: number; message: string }) => {
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    sips.state.regError = regError
    return sips
  }

  it('asks OpenSIPS by the address of record, the contact and the registrar', async () => {
    const sips = await answering()
    await expect(disableRegistration(sips.url, registration)).resolves.toBeUndefined()
    expect(sips.requests).toMatchObject([{ method: 'reg_disable', params: registration }])
  })

  it('takes a standby, and a registration OpenSIPS does not have, as ended', async () => {
    for (const error of [NOT_FOUND, { code: 404, message: 'No such registrant' }]) await expect(disableRegistration((await answering(error)).url, registration)).resolves.toBeUndefined()
  })

  it('fails on any other error, and without an answer', async () => {
    await expect(disableRegistration((await answering({ code: 500, message: 'Internal error' })).url, registration)).rejects.toThrow('Internal error')
    const silent = await answering()
    silent.state.down = true
    await expect(disableRegistration(silent.url, registration, 100)).rejects.toThrow(/reg_disable: no reply/)
  })

  it('has OpenSIPS load its trunks again without a provider: a standby has no registration to load, any other error fails', async () => {
    for (const error of [undefined, NOT_FOUND]) {
      const sips = await answering(error)
      await expect(reloadTrunks(sips.url, ['ds_reload', 'reg_reload'])).resolves.toBeUndefined()
      expect(sips.requests.map(r => r.method)).toEqual(['ds_reload', 'reg_reload'])
    }
    await expect(reloadTrunks((await answering({ code: 500, message: 'Internal error' })).url, ['reg_reload'])).rejects.toThrow('Internal error')
    const silent = await answering()
    silent.state.down = true
    await expect(reloadTrunks(silent.url, ['ds_reload'], 100)).rejects.toThrow(/ds_reload: no reply/)
  })
})
