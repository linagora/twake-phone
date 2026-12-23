import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { TooManyNewTokensError } from '@linagora/twake-node-oidc'
import { SignJWT, exportJWK, generateKeyPair } from 'jose'
import { afterEach, expect, it } from 'vitest'
import { buildApp } from './app.js'
import { OidcAuthenticator, authenticatorFromEnv, oidcFromEnv } from './auth.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'

const UUID = '0b7f6a1e-3c2d-4e5f-8a9b-1c2d3e4f5a6b'
let sso: Server | undefined
afterEach(() => new Promise<void>(done => (sso ? sso.close(() => done()) : done())))

/** An SSO that knows one session of Alice, and signs its logout tokens. */
const startSso = async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwk = { ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'k1' }
  let issuer = ''
  const answers: Record<string, () => object> = {
    '/.well-known/openid-configuration': () => ({ issuer, jwks_uri: `${issuer}/jwks`, introspection_endpoint: `${issuer}/introspect`, userinfo_endpoint: `${issuer}/userinfo` }),
    '/jwks': () => ({ keys: [jwk] }),
    '/introspect': () => ({ active: true, sub: 'alice', aud: ['twake-phone'], exp: Math.floor(Date.now() / 1000) + 300 }),
    '/userinfo': () => ({ sub: 'alice', sid: 'session-1', uuid: UUID, email: 'alice@example.com', name: 'Alice Martin', org_id: 'acme', org_role: 'member' })
  }
  sso = createServer((req, res) => {
    const answer = answers[req.url ?? '']
    res.writeHead(answer ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(answer?.() ?? {}))
  })
  await new Promise<void>(done => sso!.listen(0, '127.0.0.1', done))
  issuer = `http://127.0.0.1:${(sso.address() as AddressInfo).port}`
  const logoutToken = () =>
    new SignJWT({ sid: 'session-1', events: { 'http://schemas.openid.net/event/backchannel-logout': {} } })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(issuer)
      .setAudience('twake-phone')
      .setIssuedAt()
      .setExpirationTime('2m')
      .sign(privateKey)
  return { issuer, logoutToken }
}

it('takes the tokens of the SSO until it says that their session ended', async () => {
  const { issuer, logoutToken } = await startSso()
  const store = new MemoryStore()
  const env = { AUTH_MODE: 'oidc', OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'phone-backend', OIDC_CLIENT_SECRET: 'local-test', OIDC_AUDIENCE: 'twake-phone' }
  const oidc = (await oidcFromEnv(env, store))!
  const app = await buildApp(new ProviderRegistry([], []), { store, auth: authenticatorFromEnv(env, oidc), oidc })
  const me = () => app.inject({ url: '/api/v1/me', headers: { authorization: 'Bearer alice' } })
  const logOut = (token: string) =>
    app.inject({ method: 'POST', url: '/api/v1/auth/backchannel-logout', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `logout_token=${token}` })

  const before = await me()
  expect([before.statusCode, before.json()]).toEqual([200, expect.objectContaining({ id: UUID, tenantId: 'acme', displayName: 'Alice Martin' })])

  expect((await logOut('forged')).statusCode).toBe(400)
  expect((await me()).statusCode).toBe(200)

  expect((await logOut(await logoutToken())).statusCode).toBe(200)
  expect((await me()).statusCode).toBe(401)
  await app.close()
})

it('refuses a token the SSO gave for another app', async () => {
  const { issuer } = await startSso()
  const store = new MemoryStore()
  const env = { AUTH_MODE: 'oidc', OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'phone-backend', OIDC_CLIENT_SECRET: 'local-test', OIDC_AUDIENCE: 'another-app' }
  const oidc = (await oidcFromEnv(env, store))!
  const app = await buildApp(new ProviderRegistry([], []), { store, auth: authenticatorFromEnv(env, oidc), oidc })
  expect((await app.inject({ url: '/api/v1/me', headers: { authorization: 'Bearer alice' } })).statusCode).toBe(401)
  await app.close()
})

it('asks to come back when too many unknown tokens wait for the SSO', async () => {
  const oidc = { authenticate: () => Promise.reject(new TooManyNewTokensError()) }
  const app = await buildApp(new ProviderRegistry([], []), { store: new MemoryStore(), auth: new OidcAuthenticator(oidc) })
  const res = await app.inject({ url: '/api/v1/me', headers: { authorization: 'Bearer made-up' } })
  expect([res.statusCode, res.headers['retry-after']]).toEqual([429, '1'])
  await app.close()
})
