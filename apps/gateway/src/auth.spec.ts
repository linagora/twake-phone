import { generateKeyPair, SignJWT, exportJWK, createLocalJWKSet } from 'jose'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { anIdentity } from '@linagora/twake-node-oidc/testing'
import { CozyAuthenticator, DevAuthenticator, JwtAuthenticator, OidcAuthenticator, TicketStore, authenticatorFromEnv, hostAwareFetch, oidcFromEnv } from './auth.js'
import { MemoryStore } from './store/memory.js'

const req = (headers: Record<string, string> = {}, query: Record<string, string> = {}) => ({ headers, query }) as never
const cozyOk = (attrs: Record<string, string>) => vi.fn(async () => new Response(JSON.stringify({ data: { attributes: attrs } }), { status: 200 }))

describe('CozyAuthenticator', () => {
  const base = { instancePattern: /^https:\/\/[a-z0-9-]+\.twake\.local$/, defaultTenant: 'dev' }

  it('asks the instance who the token belongs to', async () => {
    const fetchImpl = cozyOk({ oidc_id: 'user1', public_name: 'User One', org_id: '' })
    const id = await new CozyAuthenticator({ ...base, fetchImpl }).authenticate(req({ authorization: 'Bearer tok', 'x-cozy-instance': 'https://user1.twake.local' }))
    expect(id).toEqual({ userId: 'user1', tenantId: 'dev', displayName: 'User One' })
    expect(fetchImpl).toHaveBeenCalledWith('https://user1.twake.local/settings/instance', expect.objectContaining({ headers: expect.objectContaining({ authorization: 'Bearer tok' }) }))
  })

  it('takes the tenant from the organisation of the instance', async () => {
    const id = await new CozyAuthenticator({ ...base, fetchImpl: cozyOk({ oidc_id: 'a', org_id: 'acme' }) }).authenticate(req({ authorization: 'Bearer t', 'x-cozy-instance': 'https://a.twake.local' }))
    expect(id.tenantId).toBe('acme')
  })

  it('refuses a token the stack does not recognise', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 401 }))
    await expect(new CozyAuthenticator({ ...base, fetchImpl }).authenticate(req({ authorization: 'Bearer bad', 'x-cozy-instance': 'https://user1.twake.local' }))).rejects.toMatchObject({ statusCode: 401 })
  })

  it('treats the 400 that cozy-stack answers to an unknown token as unauthenticated, not as an outage', async () => {
    const fetchImpl = vi.fn(async () => new Response('Invalid JWT token', { status: 400 }))
    await expect(new CozyAuthenticator({ ...base, fetchImpl }).authenticate(req({ authorization: 'Bearer bad', 'x-cozy-instance': 'https://user1.twake.local' }))).rejects.toMatchObject({ statusCode: 401 })
  })

  it('answers 503 when the stack itself fails', async () => {
    const fetchImpl = vi.fn(async () => new Response('boom', { status: 500 }))
    await expect(new CozyAuthenticator({ ...base, fetchImpl }).authenticate(req({ authorization: 'Bearer t', 'x-cozy-instance': 'https://user1.twake.local' }))).rejects.toMatchObject({ statusCode: 503 })
  })

  it('never contacts a host outside the allowed pattern', async () => {
    const fetchImpl = cozyOk({ oidc_id: 'x' })
    await expect(new CozyAuthenticator({ ...base, fetchImpl }).authenticate(req({ authorization: 'Bearer t', 'x-cozy-instance': 'https://evil.example.com' }))).rejects.toMatchObject({ statusCode: 401 })
    await expect(new CozyAuthenticator({ ...base, fetchImpl }).authenticate(req({ authorization: 'Bearer t', 'x-cozy-instance': 'https://user1.twake.local.evil.com' }))).rejects.toMatchObject({ statusCode: 401 })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('requires both a token and an instance', async () => {
    const a = new CozyAuthenticator({ ...base, fetchImpl: cozyOk({}) })
    await expect(a.authenticate(req({ authorization: 'Bearer t' }))).rejects.toMatchObject({ statusCode: 401 })
    await expect(a.authenticate(req({ 'x-cozy-instance': 'https://user1.twake.local' }))).rejects.toMatchObject({ statusCode: 401 })
  })

  it('caches a verified token briefly, then asks again', async () => {
    let t = 0
    const fetchImpl = cozyOk({ oidc_id: 'user1' })
    const a = new CozyAuthenticator({ ...base, fetchImpl, cacheMs: 1000, now: () => t })
    const r = () => req({ authorization: 'Bearer t', 'x-cozy-instance': 'https://user1.twake.local' })
    await a.authenticate(r()); await a.authenticate(r())
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    t = 2000
    await a.authenticate(r())
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('reaches the stack through an internal URL while naming the instance in the Host header', async () => {
    const fetchImpl = cozyOk({ oidc_id: 'user1' })
    await new CozyAuthenticator({ ...base, internalUrl: 'http://cozyt:8080', fetchImpl }).authenticate(req({ authorization: 'Bearer t', 'x-cozy-instance': 'https://user1.twake.local' }))
    expect(fetchImpl).toHaveBeenCalledWith('http://cozyt:8080/settings/instance', expect.objectContaining({ headers: expect.objectContaining({ host: 'user1.twake.local' }) }))
  })

  it('answers 503, not 401, when the stack cannot be reached', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('down') })
    await expect(new CozyAuthenticator({ ...base, fetchImpl }).authenticate(req({ authorization: 'Bearer t', 'x-cozy-instance': 'https://user1.twake.local' }))).rejects.toMatchObject({ statusCode: 503 })
  })
})

describe('hostAwareFetch', () => {
  it('sends the Host header it is given, unlike fetch', async () => {
    let seen = ''
    const server = createServer((req, res) => { seen = String(req.headers.host); res.end('{"ok":true}') })
    await new Promise<void>(r => server.listen(0, r))
    const port = (server.address() as { port: number }).port
    const res = await hostAwareFetch(`http://127.0.0.1:${port}/x`, { headers: { host: 'user3.twake.local' } })
    server.close()
    expect(seen).toBe('user3.twake.local')
    expect(await res.json()).toEqual({ ok: true })
  })
})

describe('JwtAuthenticator', () => {
  const make = async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256')
    const jwk = { ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'k1' }
    const sign = (claims: object, opts: { iss?: string; aud?: string; exp?: string } = {}) =>
      new SignJWT(claims as never).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(opts.iss ?? 'https://auth.twake.local').setAudience(opts.aud ?? 'phone').setExpirationTime(opts.exp ?? '5m').sign(privateKey)
    const auth = new JwtAuthenticator({ keys: createLocalJWKSet({ keys: [jwk] }), issuer: 'https://auth.twake.local', audience: 'phone', tenantClaim: 'org', rolesClaim: 'groups', defaultTenant: 'dev' })
    return { sign, auth }
  }

  it('accepts a valid token and reads user and tenant from the claims', async () => {
    const { sign, auth } = await make()
    const id = await auth.authenticate(req({ authorization: `Bearer ${await sign({ preferred_username: 'alice', org: 'acme', name: 'Alice' })}` }))
    expect(id).toEqual({ userId: 'alice', tenantId: 'acme', displayName: 'Alice' })
  })

  it('reads the roles claim as an array or as one string, and leaves it out when absent', async () => {
    const { sign, auth } = await make()
    expect((await auth.authenticate(req({ authorization: `Bearer ${await sign({ sub: 'a', groups: ['staff', 'twakephone-admin'] })}` }))).roles).toEqual(['staff', 'twakephone-admin'])
    expect((await auth.authenticate(req({ authorization: `Bearer ${await sign({ sub: 'a', groups: 'staff twakephone-admin' })}` }))).roles).toEqual(['staff', 'twakephone-admin'])
    expect((await auth.authenticate(req({ authorization: `Bearer ${await sign({ sub: 'a', groups: 42 })}` }))).roles).toBeUndefined()
    expect((await auth.authenticate(req({ authorization: `Bearer ${await sign({ sub: 'a' })}` }))).roles).toBeUndefined()
  })

  it('rejects wrong issuer, wrong audience, expired and unsigned tokens', async () => {
    const { sign, auth } = await make()
    for (const token of [await sign({ sub: 'a' }, { iss: 'https://evil' }), await sign({ sub: 'a' }, { aud: 'other' }), await sign({ sub: 'a' }, { exp: '-1m' }), 'not.a.jwt']) {
      await expect(auth.authenticate(req({ authorization: `Bearer ${token}` }))).rejects.toMatchObject({ statusCode: 401, message: 'Unauthenticated' })
    }
  })

  it('says what to change when the identity provider issues opaque access tokens', async () => {
    const { auth } = await make()
    await expect(auth.authenticate(req({ authorization: 'Bearer 3f9a1c' }))).rejects.toMatchObject({ statusCode: 401, message: expect.stringContaining('opaque access token') })
  })
})

describe('OidcAuthenticator', () => {
  const uuid = '0b7f6a1e-3c2d-4e5f-8a9b-1c2d3e4f5a6b'
  const call = () => req({ authorization: 'Bearer t' })

  it('names the person by their uuid and the tenant by their organisation', async () => {
    const authenticate = vi.fn(async () => anIdentity({ userId: uuid, name: 'Alice Martin', organizationId: 'acme' }))
    expect(await new OidcAuthenticator({ authenticate }).authenticate(call())).toEqual({ userId: uuid, tenantId: 'acme', displayName: 'Alice Martin', email: 'alice@example.com', orgRole: 'member', session: { id: expect.any(String), expiresAt: expect.any(Date) } })
    expect(authenticate).toHaveBeenCalledWith('t')
  })

  it('reads the role in the organisation of the token', async () => {
    const roleOf = async (person: Parameters<typeof anIdentity>[0]) => (await new OidcAuthenticator({ authenticate: async () => anIdentity(person) }).authenticate(call())).orgRole
    expect(await roleOf({ organizationId: 'acme', organizationRole: 'owner' })).toBe('owner')
    expect(await roleOf({ organizationId: 'acme', organizationRole: null })).toBeUndefined()
  })

  it('refuses a person of no organisation, whatever their role', async () => {
    const oidc = { authenticate: async () => anIdentity({ organizationId: null }) }
    await expect(new OidcAuthenticator(oidc).authenticate(call())).rejects.toMatchObject({ statusCode: 401 })
  })

  it('answers 401 to a token the SSO refuses and to a request without a bearer, which never reaches the SSO', async () => {
    const authenticate = vi.fn(async () => null)
    const auth = new OidcAuthenticator({ authenticate })
    await expect(auth.authenticate(call())).rejects.toMatchObject({ statusCode: 401 })
    await expect(auth.authenticate(req())).rejects.toMatchObject({ statusCode: 401 })
    await expect(auth.authenticate(req({ authorization: 'Basic dXNlcjpwYXNz' }))).rejects.toMatchObject({ statusCode: 401 })
    expect(authenticate).toHaveBeenCalledTimes(1)
  })

  it('answers 503, keeping the reason for the log, when the SSO cannot say', async () => {
    const cause = new Error('userinfo lacks the claims the backend needs')
    const auth = new OidcAuthenticator({ authenticate: () => Promise.reject(cause) })
    await expect(auth.authenticate(call())).rejects.toMatchObject({ statusCode: 503, message: 'Identity provider unavailable', cause })
  })

  it('connects only in oidc mode, and names the settings that are missing', async () => {
    const store = new MemoryStore()
    expect(await oidcFromEnv({ AUTH_MODE: 'jwt' }, store)).toBeUndefined()
    await expect(oidcFromEnv({ AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://sso.example.com' }, store)).rejects.toThrow('OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_AUDIENCE')
  })
})

describe('TicketStore', () => {
  it('is single-use and short-lived', async () => {
    let t = 0
    const store = new TicketStore(1000, () => t)
    const id = { userId: 'u', tenantId: 'x' }
    const ticket = await store.issue(id)
    expect(await store.consume(ticket)).toEqual(id)
    expect(await store.consume(ticket)).toBeNull()
    const late = await store.issue(id)
    t = 2000
    expect(await store.consume(late)).toBeNull()
    expect(await store.consume('made-up')).toBeNull()
  })
})

describe('DevAuthenticator and configuration', () => {
  it('accepts the dev token and rejects an anonymous call', async () => {
    const a = new DevAuthenticator()
    expect(await a.authenticate(req({ authorization: 'Bearer dev:user1' }))).toEqual({ userId: 'user1', tenantId: 'dev', email: 'user1@twake.local' })
    expect((await a.authenticate(req({ authorization: 'Bearer dev:user1', 'x-dev-roles': 'twakephone-admin' }))).roles).toEqual(['twakephone-admin'])
    await expect(a.authenticate(req())).rejects.toMatchObject({ statusCode: 401 })
  })

  it('refuses to start in cozy mode without an instance allow-list, and on an unknown mode', () => {
    expect(() => authenticatorFromEnv({ AUTH_MODE: 'cozy' })).toThrow(/COZY_INSTANCE_PATTERN/)
    expect(() => authenticatorFromEnv({ AUTH_MODE: 'nope' })).toThrow(/Unknown AUTH_MODE/)
    expect(() => authenticatorFromEnv({ AUTH_MODE: 'jwt' })).toThrow(/JWT_JWKS_URL/)
  })
})

describe('multi-tenant mode (MULTI_TENANT=1) fails closed on the tenant', () => {
  const cozyEnv = { AUTH_MODE: 'cozy', COZY_INSTANCE_PATTERN: '^https://[a-z0-9-]+\\.twake\\.local$', DEFAULT_TENANT: 'pilot' }
  const cozyCall = () => req({ authorization: 'Bearer t', 'x-cozy-instance': 'https://user1.twake.local' })
  const withStack = (attrs: Record<string, string>) => vi.stubGlobal('fetch', cozyOk(attrs))
  afterEach(() => vi.unstubAllGlobals())

  it('refuses a Cozy instance that has no organisation', async () => {
    withStack({ oidc_id: 'user1' })
    await expect(authenticatorFromEnv({ ...cozyEnv, MULTI_TENANT: '1' }).authenticate(cozyCall())).rejects.toMatchObject({ statusCode: 401 })
  })

  it('refuses a Cozy instance whose organisation is empty', async () => {
    withStack({ oidc_id: 'user1', org_id: '' })
    await expect(authenticatorFromEnv({ ...cozyEnv, MULTI_TENANT: '1' }).authenticate(cozyCall())).rejects.toMatchObject({ statusCode: 401 })
  })

  it('takes the tenant from the organisation, never from the instance hostname', async () => {
    withStack({ oidc_id: 'user1', org_id: 'acme' })
    const id = await authenticatorFromEnv({ ...cozyEnv, MULTI_TENANT: '1' }).authenticate(cozyCall())
    expect(id.tenantId).toBe('acme')
  })

  it('keeps the single-tenant fallback to DEFAULT_TENANT when the flag is not set', async () => {
    withStack({ oidc_id: 'user1' })
    const id = await authenticatorFromEnv(cozyEnv).authenticate(cozyCall())
    expect(id.tenantId).toBe('pilot')
  })

  describe('jwt', () => {
    const serve = async () => {
      const { publicKey, privateKey } = await generateKeyPair('RS256')
      const jwk = { ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'k1' }
      const server = createServer((_, res) => res.end(JSON.stringify({ keys: [jwk] })))
      await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
      const sign = (claims: object) => new SignJWT(claims as never).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer('https://auth.twake.local').setAudience('phone').setExpirationTime('5m').sign(privateKey)
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/jwks`
      return { server, sign, env: { AUTH_MODE: 'jwt', JWT_JWKS_URL: url, JWT_ISSUER: 'https://auth.twake.local', JWT_AUDIENCE: 'phone', DEFAULT_TENANT: 'pilot' } }
    }

    it('refuses a token without the tenant claim', async () => {
      const { server, sign, env } = await serve()
      try {
        const a = authenticatorFromEnv({ ...env, JWT_TENANT_CLAIM: 'org', MULTI_TENANT: '1' })
        await expect(a.authenticate(req({ authorization: `Bearer ${await sign({ sub: 'alice' })}` }))).rejects.toMatchObject({ statusCode: 401 })
      } finally { server.close() }
    })

    it('accepts a token that carries the tenant claim', async () => {
      const { server, sign, env } = await serve()
      try {
        const a = authenticatorFromEnv({ ...env, JWT_TENANT_CLAIM: 'org', MULTI_TENANT: '1' })
        expect((await a.authenticate(req({ authorization: `Bearer ${await sign({ sub: 'alice', org: 'acme' })}` }))).tenantId).toBe('acme')
      } finally { server.close() }
    })

    it('keeps the single-tenant fallback to DEFAULT_TENANT when the flag is not set', async () => {
      const { server, sign, env } = await serve()
      try {
        const a = authenticatorFromEnv({ ...env, JWT_TENANT_CLAIM: 'org' })
        expect((await a.authenticate(req({ authorization: `Bearer ${await sign({ sub: 'alice' })}` }))).tenantId).toBe('pilot')
      } finally { server.close() }
    })

    it('refuses to start in multi-tenant mode without JWT_TENANT_CLAIM', () => {
      const env = { AUTH_MODE: 'jwt', JWT_JWKS_URL: 'http://127.0.0.1:1/jwks', JWT_ISSUER: 'i', JWT_AUDIENCE: 'a', MULTI_TENANT: '1' }
      expect(() => authenticatorFromEnv(env)).toThrow(/JWT_TENANT_CLAIM/)
      expect(() => authenticatorFromEnv({ ...env, MULTI_TENANT: undefined })).not.toThrow()
    })
  })
})

describe('dev auth in production', () => {
  it('refuses to start: the dev authenticator trusts an x-dev-tenant header', () => {
    expect(() => authenticatorFromEnv({ AUTH_MODE: 'dev', NODE_ENV: 'production' })).toThrow(/dev/i)
  })

  it('still starts outside production', () => {
    expect(() => authenticatorFromEnv({ AUTH_MODE: 'dev' })).not.toThrow()
    expect(() => authenticatorFromEnv({ AUTH_MODE: 'dev', NODE_ENV: 'development' })).not.toThrow()
  })
})
