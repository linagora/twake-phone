import { afterEach, describe, expect, it } from 'vitest'
import { OpensipsProvider, disableRegistration, reloadTrunks, stillUnregistering, type TrunkTables } from './index.js'
import { fakeOpensips } from '../test/fake-opensips.js'

const quiet = { info: () => undefined, warn: () => undefined }
const NOT_FOUND = { code: -32601, message: 'Method not found' }
const trunk = { id: 'operator', auth: 'register' as const, domain: 'operator.example', proxies: ['192.0.2.20'], username: '0033199000100', password: 'not-a-real-one', codecs: ['PCMA' as const], numberFormat: 'e164' as const, defaultNumber: '+33199000100' }
const sets = [{ id: 'operator', setid: 1, registration: { aor: 'sip:0033199000100@operator.example', contact: 'sip:0033199000100@192.0.2.10:5070', registrar: 'sip:operator.example' } }]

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

  it('waits until the operator has answered the un-REGISTER, asking for that registration alone', async () => {
    const sips = await answering()
    sips.state.registrants.set(registration.aor, ['UNREGISTERING_STATE', 'AUTHENTICATING_UNREGISTER_STATE', 'NOT_REGISTERED_STATE'])
    expect(await stillUnregistering(sips.url, [registration])).toEqual([])
    expect(sips.requests).toMatchObject(Array(3).fill({ method: 'reg_list', params: registration }))
  })

  it('has nothing to wait for when the un-REGISTER ended before, without an answer, or is not known to OpenSIPS', async () => {
    for (const state of ['NOT_REGISTERED_STATE', 'REGISTER_TIMEOUT_STATE', undefined]) {
      const sips = await answering()
      if (state) sips.state.registrants.set(registration.aor, [state])
      expect(await stillUnregistering(sips.url, [registration])).toEqual([])
      expect(sips.requests).toHaveLength(1)
    }
    expect(await stillUnregistering((await answering(NOT_FOUND)).url, [registration])).toEqual([])
  })

  it('gives all the registrations one time to end, and says which did not', async () => {
    const sips = await answering()
    const others = ['sip:slow@operator.example', 'sip:slower@operator.example'].map(aor => ({ ...registration, aor }))
    sips.state.registrants.set(registration.aor, ['UNREGISTERING_STATE', 'NOT_REGISTERED_STATE'])
    for (const { aor } of others) sips.state.registrants.set(aor, ['UNREGISTERING_STATE'])
    const start = Date.now()
    expect(await stillUnregistering(sips.url, [registration, ...others], { withinMs: 300 })).toEqual(others)
    expect(Date.now() - start).toBeLessThan(550)
  })

  it('does not take an error, no answer or one without the state as the end', async () => {
    await expect(stillUnregistering((await answering({ code: 500, message: 'Internal error' })).url, [registration])).rejects.toThrow('Internal error')
    const silent = await answering()
    silent.state.down = true
    await expect(stillUnregistering(silent.url, [registration], { timeoutMs: 100 })).rejects.toThrow(/reg_list: no reply/)
    const partial = await answering()
    partial.state.registrants.set(registration.aor, [undefined])
    await expect(stillUnregistering(partial.url, [registration])).rejects.toThrow(/reg_list: no state/)
  })

  it('fails at once on an answer that cannot be read, with its size and not its content', async () => {
    const sips = await answering()
    sips.state.unreadable.add('reg_list')
    const failure = await stillUnregistering(sips.url, [registration], { timeoutMs: 60_000 }).catch((err: unknown) => String(err))
    expect(failure).toBe('Error: OpenSIPS MI reg_list: unreadable answer (18 bytes, not JSON)')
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
