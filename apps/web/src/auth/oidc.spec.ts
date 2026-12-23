import { describe, expect, it } from 'vitest'
import { authConfigOf, displayNameFor, displayNameOf, type Profile } from './oidc.js'

const profile = (over: Partial<Profile> = {}): Profile => ({ sub: 'alice', ...over })

describe('authConfigOf', () => {
  const config = { gatewayUrl: 'https://gw.example.test', oidc: { authority: 'https://sso.example.test', clientId: 'phone' } }
  it('comes back to this origin, with the scopes the Gateway reads the person from', () => {
    expect(authConfigOf(config, 'https://phone.example.test')).toMatchObject({
      ssoUrl: 'https://sso.example.test',
      clientId: 'phone',
      scope: 'openid profile email',
      redirectUri: 'https://phone.example.test/callback',
      postLogoutRedirectUri: 'https://phone.example.test/'
    })
  })
  it('asks the scopes of config.json when it names some', () => {
    expect(authConfigOf({ ...config, oidc: { ...config.oidc, scope: 'openid' } }, 'https://phone.example.test').scope).toBe('openid')
  })
})

describe('displayNameOf', () => {
  it('prefers name, then preferred_username, then email, then sub', () => {
    expect(displayNameOf(profile({ name: 'Alice Martin', preferred_username: 'amartin' }))).toBe('Alice Martin')
    expect(displayNameOf(profile({ preferred_username: 'amartin', email: 'alice@example.test' }))).toBe('amartin')
    expect(displayNameOf(profile({ email: 'alice@example.test' }))).toBe('alice@example.test')
    expect(displayNameOf(profile())).toBe('alice')
  })
})

describe('displayNameFor', () => {
  const alice = profile({ name: 'Alice Martin' })
  it('prefers a real name from the Gateway directory', () => {
    expect(displayNameFor({ id: 'alice', displayName: 'Alice M. (LDAP)' }, alice)).toBe('Alice M. (LDAP)')
  })
  it('falls back to the identity provider when the Gateway only knows the id', () => {
    expect(displayNameFor({ id: 'alice', displayName: 'alice' }, alice)).toBe('Alice Martin')
    expect(displayNameFor(null, alice)).toBe('Alice Martin')
  })
  it('shows what it has when nobody is signed in', () => {
    expect(displayNameFor({ id: 'alice', displayName: 'alice' }, null)).toBe('alice')
    expect(displayNameFor(null, null)).toBe('')
  })
})
