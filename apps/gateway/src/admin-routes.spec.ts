import { describe, expect, it } from 'vitest'
import { adminPolicyFromEnv, checkOrgAdminRoles, isAdmin } from './admin.js'
import { buildApp } from './app.js'
import { storedOpensipsFactory } from './providers.js'
import { ProviderRegistry } from './registry.js'
import { API_CSP, DOCS_CSP, securityHeadersFor } from './security.js'
import { MemoryStore } from './store/memory.js'
import { checkNumbersOnce } from './trunks.js'
import { parseUserMap } from './directory.js'

const policy = { adminRole: 'twakephone-admin', adminUsers: new Set(['dev:root']) }
const as = (user: string, roles?: string, tenant = 'dev') => ({ 'x-dev-user': user, 'x-dev-tenant': tenant, ...(roles ? { 'x-dev-roles': roles } : {}) })

const appWith = async (opts: { store?: MemoryStore } = {}) => {
  process.env.AUTH_MODE = 'dev'
  return buildApp(new ProviderRegistry([]), { store: opts.store ?? new MemoryStore(), admin: policy })
}

describe('admin policy', () => {
  it('admits a role of the identity provider or a user named in ADMIN_USERS, tenant included', () => {
    expect(isAdmin({ userId: 'u', tenantId: 'dev', roles: ['twakephone-admin'] }, policy)).toBe(true)
    expect(isAdmin({ userId: 'u', tenantId: 'dev', roles: ['user'] }, policy)).toBe(false)
    expect(isAdmin({ userId: 'root', tenantId: 'dev' }, policy)).toBe(true)
    expect(isAdmin({ userId: 'root', tenantId: 'acme' }, policy)).toBe(false)
  })
  it('reads ADMIN_ROLE and ADMIN_USERS, a bare user id being in the default tenant', () => {
    const p = adminPolicyFromEnv({ DEFAULT_TENANT: 'acme', ADMIN_USERS: ' alice, other:bob ,' })
    expect(p.adminRole).toBe('twakephone-admin')
    expect([...p.adminUsers]).toEqual(['acme:alice', 'other:bob'])
    expect(adminPolicyFromEnv({ ADMIN_ROLE: 'phone-admin' })).toEqual({ adminRole: 'phone-admin', adminUsers: new Set(), orgAdminRoles: new Set() })
    // The same default tenant as the dev authenticator, so ADMIN_USERS=alice works on a dev box.
    expect([...adminPolicyFromEnv({ AUTH_MODE: 'dev', ADMIN_USERS: 'alice' }).adminUsers]).toEqual(['dev:alice'])
  })
  it('reads ORG_ADMIN_ROLES and PLATFORM_TOKEN, and refuses to start with a short token', () => {
    expect(adminPolicyFromEnv({ ORG_ADMIN_ROLES: 'owner,admin' }).orgAdminRoles).toEqual(new Set(['owner', 'admin']))
    expect(adminPolicyFromEnv({ PLATFORM_TOKEN: `${'x'.repeat(32)}\n` }).platformToken).toBe('x'.repeat(32))
    expect(() => adminPolicyFromEnv({ PLATFORM_TOKEN: 'short' })).toThrow(/PLATFORM_TOKEN/)
  })
  it('refuses ORG_ADMIN_ROLES where several organisations share a SIP server whose numbers nobody confirms, and nowhere else', () => {
    const opensips = storedOpensipsFactory({ store: new MemoryStore() })
    const record = (type: string) => ({ tenantId: 'acme', type, config: {} })
    const start = (env: NodeJS.ProcessEnv, ...records: { tenantId: string; type: string; config: unknown }[]) => () => checkOrgAdminRoles(env, new ProviderRegistry(records, [opensips]))
    const shared = { ORG_ADMIN_ROLES: 'owner,admin' }
    const beta = (type: string) => ({ ...record(type), tenantId: 'beta' })
    expect(start(shared)).not.toThrow()
    expect(start(shared, record('opensips'))).not.toThrow()
    expect(start(shared, record('opensips'), beta('asterisk'))).not.toThrow()
    expect(start(shared, record('opensips'), beta('opensips'))).toThrow(/ORG_ADMIN_ROLES/)
    expect(start({ ...shared, MULTI_TENANT: '1' }, record('opensips'), beta('opensips'))).not.toThrow()
    expect(start({ ...shared, ORG_ADMIN_ROLES: ' ,' }, record('opensips'), beta('opensips'))).not.toThrow()
    expect(start({ MULTI_TENANT: '1' }, record('opensips'), beta('opensips'))).not.toThrow()
  })
  it('refuses to start when two organisations of the SIP server entered the same number, as a direct number or among those of a trunk', async () => {
    const store = new MemoryStore()
    const config = { auth: 'ip' as const, domain: 'operator.example', proxies: ['192.0.2.20'], codecs: ['PCMA' as const], numberFormat: 'e164' as const, defaultNumber: '+33199000110' }
    await store.upsertTrunks(['acme', 'beta', 'gamma'].map(tenantId => ({ tenantId, id: 'main', config })))
    const did = (tenantId: string, first: string, last = first) => store.upsertDid({ tenantId, id: 'desk', trunkId: 'main', first, last, target: '101' })
    await did('acme', '+33199000100', '+33199000109')
    await did('beta', '+33199000110')
    await did('gamma', '+33199000105')
    await expect(checkNumbersOnce({}, store, ['acme', 'beta'])).resolves.toBeUndefined()
    // gamma has no SIP server: what it saved carries no call, and must not keep the others' from starting.
    await expect(checkNumbersOnce({}, store, ['acme', 'beta', 'gamma'])).rejects.toThrow(/\+33199000105.*(acme.*gamma|gamma.*acme)/)
    await store.upsertTrunk({ tenantId: 'beta', id: 'main', config: { ...config, numbers: [{ first: '+33199000108', last: '+33199000110' }] } })
    await expect(checkNumbersOnce({}, store, ['acme', 'beta'])).rejects.toThrow(/acme.*beta|beta.*acme/)
    // Twice within one organisation is that organisation's own.
    await expect(checkNumbersOnce({}, store, ['beta'])).resolves.toBeUndefined()
    // For several organisations, the platform's decision says who has it.
    await expect(checkNumbersOnce({ MULTI_TENANT: '1' }, store, ['acme', 'beta', 'gamma'])).resolves.toBeUndefined()
  })
})

describe('admin routes', () => {
  it('says in /me who is an administrator, and keeps the others out', async () => {
    const app = await appWith()
    expect((await app.inject({ url: '/api/v1/me', headers: as('bob') })).json().features).toEqual({ admin: false })
    expect((await app.inject({ url: '/api/v1/me', headers: as('root') })).json().features.admin).toBe(true)
    expect((await app.inject({ url: '/api/v1/me', headers: as('carol', 'staff twakephone-admin') })).json().features.admin).toBe(true)
  })

  it('keeps every administration route to the administrators (step 7): 403 for anyone else, whatever they send, 401 without a session', async () => {
    const app = await appWith()
    const routes: [string, string, unknown?][] = [
      ['GET', '/api/v1/admin/users'],
      ['GET', '/api/v1/admin/groups'],
      ['POST', '/api/v1/admin/groups', { number: '200', name: 'x', members: ['101'] }],
      ['PUT', '/api/v1/admin/groups/200', { name: 'x', members: ['101'] }],
      ['DELETE', '/api/v1/admin/groups/200'],
      ['GET', '/api/v1/admin/trunks'],
      ['GET', '/api/v1/admin/trunks/status'],
      ['PUT', '/api/v1/admin/trunks/operator', { auth: 'ip', domain: 'operator.example', codecs: ['PCMA'], defaultNumber: '+33199000100' }],
      ['DELETE', '/api/v1/admin/trunks/operator'],
      ['GET', '/api/v1/admin/dids'],
      ['PUT', '/api/v1/admin/dids/staff', { trunkId: 'operator', first: '+33199000101', target: '101' }],
      ['DELETE', '/api/v1/admin/dids/staff'],
      ['GET', '/api/v1/admin/outbound'],
      ['PUT', '/api/v1/admin/outbound', {}],
      ['PUT', '/api/v1/admin/outbound/users/bob', { profileId: null }],
      ['GET', '/api/v1/admin/alerts'],
      ['POST', '/api/v1/admin/alerts/1/acknowledge']
    ]
    for (const [method, url, payload] of routes) {
      const opts = { method: method as 'GET', url, ...(payload ? { payload } : {}) }
      expect((await app.inject({ ...opts, headers: as('bob', 'staff') })).statusCode, `${method} ${url}`).toBe(403)
      // The role of another tenant's administrator is no role here, nor a header of one's own.
      expect((await app.inject({ ...opts, headers: { ...as('bob'), 'x-admin': 'true' } })).statusCode, `${method} ${url}`).toBe(403)
      expect((await app.inject(opts)).statusCode, `${method} ${url} anonymous`).toBe(401)
    }
  })

  it('lists the people who hold an extension for the administrators: user id, extension, name and department, nothing more (step 7)', async () => {
    const store = new MemoryStore()
    await store.upsertMapping({ tenantId: 'dev', userId: 'amartin', extension: '101', displayName: 'Alice Martin', department: 'Direction', source: 'event', syncedAt: '2026-10-16T08:00:00.000Z' })
    await store.upsertMapping({ tenantId: 'dev', userId: 'jdupont', extension: '102' })
    await store.upsertMapping({ tenantId: 'acme', userId: 'other', extension: '101' })
    const app = await appWith({ store })
    const res = await app.inject({ url: '/api/v1/admin/users', headers: as('root') })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ items: [{ userId: 'amartin', extension: '101', displayName: 'Alice Martin', department: 'Direction' }, { userId: 'jdupont', extension: '102' }] })
  })

  it('seeds DEV_USER_MAP only where no mapping exists: a restart never undoes a member event', async () => {
    const store = new MemoryStore()
    await store.upsertMapping({ tenantId: 'dev', userId: 'alice', extension: '101', displayName: 'Alice Martin', source: 'event' })
    process.env.DEV_USER_MAP = 'alice:199,bob:102'
    try {
      expect(parseUserMap(process.env.DEV_USER_MAP)).toHaveLength(2)
      await buildApp(new ProviderRegistry([]), { store })
    } finally {
      delete process.env.DEV_USER_MAP
    }
    expect(await store.getMappingByUser('dev', 'alice')).toMatchObject({ extension: '101', source: 'event' })
    expect(await store.getMappingByUser('dev', 'bob')).toMatchObject({ extension: '102', source: 'manual' })
  })
})

describe('security headers', () => {
  it('are on every answer of the API, and let the OpenAPI UI run', async () => {
    const app = await appWith()
    const me = await app.inject({ url: '/api/v1/me', headers: as('bob') })
    expect(me.headers['content-security-policy']).toBe(API_CSP)
    expect(me.headers['x-content-type-options']).toBe('nosniff')
    expect(me.headers['x-frame-options']).toBe('DENY')
    expect(me.headers['referrer-policy']).toBe('no-referrer')
    expect(me.headers['cache-control']).toBe('no-store')
    expect(me.headers['strict-transport-security']).toBeUndefined()
    const notFound = await app.inject({ url: '/nowhere' })
    expect(notFound.headers['content-security-policy']).toBe(API_CSP)
    const docs = await app.inject({ url: '/docs/' })
    expect(docs.headers['content-security-policy']).toBe(DOCS_CSP)
    expect(docs.headers['cache-control']).toBeUndefined()
    // The UI's page runs under that policy: external scripts only, no inline one.
    expect(docs.statusCode).toBe(200)
    expect(docs.body).toMatch(/<script src=/)
    expect(docs.body.replace(/<script src="[^"]*"[^>]*>\s*<\/script>/g, '')).not.toMatch(/<script/)
  })

  it('adds HSTS only when asked, subdomains on request, and lets max-age=0 retract it', () => {
    expect(securityHeadersFor('/api/v1/me', { hstsMaxAge: 31536000 })['strict-transport-security']).toBe('max-age=31536000')
    expect(securityHeadersFor('/api/v1/me', { hstsMaxAge: 31536000, hstsIncludeSubDomains: true })['strict-transport-security']).toBe('max-age=31536000; includeSubDomains')
    expect(securityHeadersFor('/api/v1/me', { hstsMaxAge: 0 })['strict-transport-security']).toBe('max-age=0')
    expect(securityHeadersFor('/api/v1/me')['strict-transport-security']).toBeUndefined()
    expect(securityHeadersFor('/docs')['content-security-policy']).toBe(DOCS_CSP)
    expect(securityHeadersFor('/docsx')['content-security-policy']).toBe(API_CSP)
  })
})
