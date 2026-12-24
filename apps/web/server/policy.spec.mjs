import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { contentSecurityPolicy, securityHeaders, settingsFromEnv, TWAKE_ICONS_STYLE } from './policy.mjs'

describe('contentSecurityPolicy', () => {
  it('allows the <style> the installed twake-icons writes, by its hash, and no other inline style', () => {
    const require = createRequire(new URL('../package.json', import.meta.url))
    const source = readFileSync(require.resolve('@linagora/twake-icons'), 'utf8')
    const style = /style\.textContent = `([\s\S]*?)`;/.exec(source)?.[1]
    expect(style, 'twake-icons no longer writes its <style> this way: check what it does and update TWAKE_ICONS_STYLE').toBeDefined()
    expect(TWAKE_ICONS_STYLE).toBe(`'sha256-${createHash('sha256').update(style).digest('base64')}'`)
    const csp = contentSecurityPolicy({ gatewayUrl: 'https://phone-api.example.org/', oidcAuthority: 'https://auth.example.org/oidc' })
    expect(csp).toContain(`style-src 'self' ${TWAKE_ICONS_STYLE};`)
  })

  it('lets the app talk to the Gateway (REST and WebSocket) and the identity provider, and nothing else', () => {
    const csp = contentSecurityPolicy({ gatewayUrl: 'https://phone-api.example.org/', oidcAuthority: 'https://auth.example.org/oidc' })
    expect(csp).toContain("connect-src 'self' https://phone-api.example.org wss://phone-api.example.org https://auth.example.org")
    expect(csp).toContain("script-src 'self'")
    // Itself: the hidden frame of the silent sign-in comes back to the app.
    expect(csp).toMatch(/frame-ancestors 'self'$/)
    expect(csp).toContain("object-src 'none'")
    // The service worker of the notifications, from the app's own origin only.
    expect(csp).toContain("worker-src 'self'")
    // The recordings of the mailbox, played from what the page fetched (blob:), nothing from elsewhere.
    expect(csp).toContain("media-src 'self' blob:")
    expect(csp).not.toContain('unsafe')
  })
  it('adds the extra connect origins and the allowed ancestors', () => {
    const csp = contentSecurityPolicy({ gatewayUrl: 'http://127.0.0.1:8080', oidcAuthority: 'http://127.0.0.1:9000', connectSrc: ['wss://sip.example.org'], frameAncestors: ['https://chat.example.org', 'https://example.org'] })
    expect(csp).toContain("connect-src 'self' http://127.0.0.1:8080 ws://127.0.0.1:8080 http://127.0.0.1:9000 wss://sip.example.org")
    expect(csp).toContain("frame-ancestors 'self' https://chat.example.org https://example.org")
  })
  it('frames the identity provider, and the origin of Twake Contacts when its page is set', () => {
    const base = { gatewayUrl: 'https://x', oidcAuthority: 'https://y' }
    expect(contentSecurityPolicy(base)).toContain("frame-src 'self' https://y;")
    expect(contentSecurityPolicy({ ...base, contactsUrl: 'https://contacts.example.org/embed/phone' })).toContain("frame-src 'self' https://y https://contacts.example.org;")
    expect(() => contentSecurityPolicy({ ...base, contactsUrl: 'contacts.example.org' })).toThrow(/contactsUrl/)
  })
  it('reaches the workplaces of the top bar, and shows their avatars and the icons of their apps', () => {
    const base = { gatewayUrl: 'https://x', oidcAuthority: 'https://y' }
    expect(contentSecurityPolicy(base)).toContain("img-src 'self' data:;")
    const csp = contentSecurityPolicy({ ...base, connectSrc: ['wss://sip.example.org'], platformOrigins: ['https://*.workplace.example.org'] })
    expect(csp).toContain("connect-src 'self' https://x wss://x https://y wss://sip.example.org https://*.workplace.example.org;")
    expect(csp).toContain("img-src 'self' data: blob: https://*.workplace.example.org;")
    expect(() => contentSecurityPolicy({ ...base, platformOrigins: ['x; default-src *'] })).toThrow(/platformOrigins/)
  })
  it('refuses a Gateway or provider that is not an http(s) URL', () => {
    expect(() => contentSecurityPolicy({ gatewayUrl: 'phone-api', oidcAuthority: 'https://auth.example.org' })).toThrow(/gatewayUrl/)
    expect(() => contentSecurityPolicy({ gatewayUrl: 'https://x', oidcAuthority: '' })).toThrow(/oidcAuthority/)
  })
  it('refuses an extra source that is not a source: nothing from the environment can add a directive', () => {
    const base = { gatewayUrl: 'https://x', oidcAuthority: 'https://y' }
    for (const bad of ['x; default-src *', "'unsafe-inline'", 'https://a b', 'a,b', '*']) {
      expect(() => contentSecurityPolicy({ ...base, connectSrc: [bad] }), bad).toThrow(/connectSrc/)
      expect(() => contentSecurityPolicy({ ...base, frameAncestors: [bad] }), bad).toThrow(/frameAncestors/)
    }
    for (const ok of ["'self'", "'none'", 'https://chat.example.org', 'wss://sip.example.org:5061', '*.example.org', 'https://*.example.org', 'http://localhost:*', 'wss:']) {
      expect(contentSecurityPolicy({ ...base, connectSrc: [ok] }), ok).toContain(ok)
    }
  })
})

describe('securityHeaders', () => {
  it('denies framing by another origin by default, and lets the CSP decide once ancestors are allowed', () => {
    const none = securityHeaders({ csp: 'x' })
    expect(none['x-frame-options']).toBe('SAMEORIGIN')
    expect(securityHeaders({ csp: 'x', frameAncestors: ["'none'"] })['x-frame-options']).toBe('SAMEORIGIN')
    expect(none['x-content-type-options']).toBe('nosniff')
    expect(none['referrer-policy']).toBe('no-referrer')
    expect(none['permissions-policy']).toContain('microphone=(self)')
    expect(none['strict-transport-security']).toBeUndefined()
    const some = securityHeaders({ csp: 'x', frameAncestors: ['https://chat.example.org'], hstsMaxAge: 63072000 })
    expect(some['x-frame-options']).toBeUndefined()
    expect(some['strict-transport-security']).toBe('max-age=63072000')
    expect(securityHeaders({ csp: 'x', hstsMaxAge: 63072000, hstsIncludeSubDomains: true })['strict-transport-security']).toBe('max-age=63072000; includeSubDomains')
    expect(securityHeaders({ csp: 'x', hstsMaxAge: 0 })['strict-transport-security']).toBe('max-age=0')
  })
})

describe('settingsFromEnv', () => {
  const base = { GATEWAY_URL: 'https://phone-api.example.org', OIDC_AUTHORITY: 'https://auth.example.org', OIDC_CLIENT_ID: 'twakephone' }
  it('builds the config.json and the policy from the environment', () => {
    const s = settingsFromEnv({ ...base, OIDC_SCOPE: 'openid email', FRAME_ANCESTORS: 'https://chat.example.org, https://example.org', CONNECT_SRC: 'wss://sip.example.org', HSTS_MAX_AGE: '31536000', PORT: '3000' })
    expect(s.config).toEqual({ gatewayUrl: 'https://phone-api.example.org', oidc: { authority: 'https://auth.example.org', clientId: 'twakephone', scope: 'openid email' } })
    expect(s.policy).toEqual({ frameAncestors: ['https://chat.example.org', 'https://example.org'], connectSrc: ['wss://sip.example.org'], hstsMaxAge: 31536000, hstsIncludeSubDomains: false })
    expect(s.port).toBe(3000)
  })
  it('gives the page of Twake Contacts to the app and to the policy, apart from who may frame the app', () => {
    const s = settingsFromEnv({ ...base, CONTACTS_URL: 'https://contacts.example.org/embed/phone' })
    expect(s.config).toMatchObject({ contactsUrl: 'https://contacts.example.org/embed/phone' })
    expect(s.policy).toEqual({ contactsUrl: 'https://contacts.example.org/embed/phone', connectSrc: [] })
    expect(() => settingsFromEnv({ ...base, CONTACTS_URL: 'contacts' })).toThrow(/contactsUrl/)
  })
  it('names the variables of an older deployment that no longer do anything', () => {
    expect(settingsFromEnv(base).ignored).toEqual([])
    // Compose and Kubernetes pass a variable left empty: nothing to say about it.
    expect(settingsFromEnv({ ...base, OIDC_PROMPT: '', OIDC_RESOURCE: '' }).ignored).toEqual([])
    const old = settingsFromEnv({ ...base, OIDC_PROMPT: 'consent', OIDC_RESOURCE: 'https://phone-api.example.org', WORKPLACE_APP_ORIGINS: 'https://*-phone.example.org' })
    expect(old.ignored).toEqual(['OIDC_PROMPT', 'OIDC_RESOURCE', 'WORKPLACE_APP_ORIGINS'])
    expect(old.config).toEqual(settingsFromEnv(base).config)
  })
  it('gives the origins of the workplaces to the app and to the policy, https only', () => {
    const platformOrigins = ['https://*.a.example.org', 'https://*.b.example.org']
    const s = settingsFromEnv({ ...base, PLATFORM_ORIGINS: platformOrigins.join(' ') })
    expect(s.config).toMatchObject({ platformOrigins })
    expect(s.policy).toEqual({ connectSrc: [], platformOrigins })
    for (const bad of ['https:', '*.a.example.org', 'http://a.example.org', "'self'"]) expect(() => settingsFromEnv({ ...base, PLATFORM_ORIGINS: bad }), bad).toThrow(/platformOrigins/)
  })
  it('gives Sentry to the app, and its origin without the key to the policy', () => {
    const SENTRY_DSN = 'https://key@sentry.example.org/1'
    const s = settingsFromEnv({ ...base, SENTRY_DSN, SENTRY_ENVIRONMENT: 'dev', SENTRY_FEEDBACK_ENABLED: 'true' })
    expect(s.config.sentry).toEqual({ dsn: SENTRY_DSN, environment: 'dev', feedback: true })
    expect(settingsFromEnv({ ...base, SENTRY_DSN }).config.sentry).toEqual({ dsn: SENTRY_DSN, feedback: false })
    const csp = contentSecurityPolicy({ gatewayUrl: 'https://x', oidcAuthority: 'https://y', ...s.policy })
    expect(csp).toContain('https://y https://sentry.example.org;')
    expect(csp).not.toContain('key@')
    expect(settingsFromEnv({ ...base, SENTRY_FEEDBACK_ENABLED: 'true' }).config).not.toHaveProperty('sentry')
    expect(() => settingsFromEnv({ ...base, SENTRY_DSN: 'https://sentry.example.org/1' })).toThrow(/SENTRY_DSN/)
  })
  it('names the missing value, and refuses a bad HSTS age', () => {
    expect(() => settingsFromEnv({})).toThrow(/GATEWAY_URL is required/)
    expect(() => settingsFromEnv({ GATEWAY_URL: 'x' })).toThrow(/OIDC_AUTHORITY is required/)
    expect(() => settingsFromEnv({ ...base, HSTS_MAX_AGE: 'forever' })).toThrow(/HSTS_MAX_AGE/)
    expect(() => settingsFromEnv({ ...base, FRAME_ANCESTORS: 'https://a; script-src *' })).toThrow(/frameAncestors/)
    expect(settingsFromEnv({ ...base, HSTS_MAX_AGE: '0' }).policy).toMatchObject({ hstsMaxAge: 0 })
    expect(settingsFromEnv(base).policy).toEqual({ connectSrc: [] })
  })
  it('gives the origins of the top bars to the app and to the policy, apart from who may frame the whole app', () => {
    const s = settingsFromEnv({ ...base, FRAME_ANCESTORS: 'https://chat.example.org', BAR_ORIGINS: 'https://*.workplace.example.org, https://mail.example.org' })
    expect(s.config.barOrigins).toEqual(['https://*.workplace.example.org', 'https://mail.example.org'])
    expect(s.policy).toEqual({ frameAncestors: ['https://chat.example.org'], barOrigins: ['https://*.workplace.example.org', 'https://mail.example.org'], connectSrc: [] })
    expect(settingsFromEnv(base).config).not.toHaveProperty('barOrigins')
    expect(() => settingsFromEnv({ ...base, BAR_ORIGINS: 'https://a; script-src *' })).toThrow(/frameAncestors/)
  })
})
