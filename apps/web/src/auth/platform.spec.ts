import type { SignInResult } from '@linagora/twake-oidc'
import { createSdk, type Sdk } from '@linagora/twake-sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { platformOf, retryPlatform } from './platform.js'

const { framed } = vi.hoisted(() => ({ framed: vi.fn(() => false) }))
vi.mock('../embedded.js', () => ({ isFramed: framed }))
vi.mock('@linagora/twake-sdk', () => ({ createSdk: vi.fn(() => ({ status: 'waiting' })) }))

const login = (userinfo: object, id_token: string | undefined = 'id-token') => ({ tokenSet: { access_token: 'a', id_token }, userinfo: { sub: 'alice', ...userinfo } }) as unknown as SignInResult

describe('platformOf', () => {
  beforeEach(() => {
    vi.mocked(createSdk).mockClear()
    framed.mockReturnValue(false)
  })

  const origins = ['https://*.example.org', 'https://workplace.example.com:8443']

  it('opens the workplace the identity provider names, with the id token', () => {
    expect(platformOf(login({ workplaceFqdn: 'alice.example.org' }), origins)).not.toBeNull()
    expect(createSdk).toHaveBeenCalledExactlyOnceWith({ platformURL: 'https://alice.example.org', idToken: 'id-token', waitingTimeout: 5000 })
  })

  it('has none for a person without a workplace, or a workplace that is not a host', () => {
    for (const workplaceFqdn of [undefined, '', 42, 'alice.example.org/x', 'me@evil.example', 'a b']) expect(platformOf(login({ workplaceFqdn }), origins), String(workplaceFqdn)).toBeNull()
    expect(createSdk).not.toHaveBeenCalled()
  })

  it('gives the id token to no workplace that is not listed', () => {
    for (const workplaceFqdn of ['example.org', 'aliceexample.org', 'alice.example.org.example.net', 'alice.example.org:8443', 'workplace.example.com', 'a.workplace.example.com:8443'])
      expect(platformOf(login({ workplaceFqdn }), origins), workplaceFqdn).toBeNull()
    expect(platformOf(login({ workplaceFqdn: 'alice.example.org' }))).toBeNull()
    expect(createSdk).not.toHaveBeenCalled()
    for (const workplaceFqdn of ['a.b.example.org', 'Alice.Example.org', 'workplace.example.com:8443']) expect(platformOf(login({ workplaceFqdn }), origins), workplaceFqdn).not.toBeNull()
  })

  it('asks for none when the page around the app has the bar', () => {
    framed.mockReturnValue(true)
    expect(platformOf(login({ workplaceFqdn: 'alice.example.org' }), origins)).toBeNull()
    expect(createSdk).not.toHaveBeenCalled()
  })
})

describe('retryPlatform', () => {
  it('asks again a platform that gave nothing, and leaves alone one that answered or is about to', () => {
    const ask = vi.fn(() => Promise.reject(new Error('502')))
    for (const status of ['waiting', 'ready', 'public']) retryPlatform({ status, login: ask } as unknown as Sdk,login({}, 'renewed'))
    retryPlatform(null, login({}))
    expect(ask).toHaveBeenCalledExactlyOnceWith('renewed')
  })
})
