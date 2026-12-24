// The HTTP response policy of the app: Content Security Policy and the other security headers. Exported on its own
// so the policy can be tested without a server, and read by whoever fronts the app with another server.

const origin = url => new URL(url).origin
const wsOrigin = url => origin(url).replace(/^http/, 'ws')

/**
 * The one <style> twake-icons writes as it loads (fill and spin of its icons), before any nonce can reach it: allowed by
 * its hash. policy.spec.mjs reads it again from the installed package, so an upgrade that changes it fails there.
 */
export const TWAKE_ICONS_STYLE = "'sha256-gs8BvQ8gzJbYzI8cTybw28fZQ7yPtOVC7IcEDrtjhjA='"

/** One CSP source: a keyword, a scheme, a host (with optional scheme, port and wildcard). Nothing that could end the directive. */
const SOURCE = /^('self'|'none'|[a-z][a-z0-9+.-]*:|(?:[a-z][a-z0-9+.-]*:\/\/)?(?:\*\.)?[a-z0-9.-]+(?::(?:\d+|\*))?)$/i
const sources = (name, list) => {
  for (const item of list) if (!SOURCE.test(item)) throw new Error(`${name}: ${JSON.stringify(item)} is not a CSP source (an origin such as https://chat.example.org, or 'none')`)
  return list
}

/** The origins, among those that may frame the app, that are not the app. */
const othersAmong = frameAncestors => frameAncestors.filter(source => source !== "'self'" && source !== "'none'")

/**
 * The policy the served page runs under. Scripts, styles and fonts are the build's only; the page connects to the
 * Gateway (REST and WebSocket) and to the identity provider, plus what `connectSrc` adds (the SIP WebSocket of step 3);
 * `frameAncestors` says who else may embed the app (the Twake origins once Twake Chat shows it). The app embeds itself:
 * the hidden frame of the silent sign-in goes to the identity provider and comes back to the app.
 * `contactsUrl`: the page of Twake Contacts the app shows.
 * `platformOrigins`: the workplaces the top bar reads, with the avatar they serve; the icons of their apps are blob: URLs.
 * `styleNonce`: the nonce of the page's answer, carried by the `<style>` tags the design system (twake-mui, through
 * Emotion) writes at runtime; no other inline style runs.
 */
export const contentSecurityPolicy = ({ gatewayUrl, oidcAuthority, contactsUrl, frameAncestors = [], connectSrc = [], platformOrigins = [], styleNonce }) => {
  for (const [name, value] of Object.entries({ gatewayUrl, oidcAuthority, ...(contactsUrl !== undefined ? { contactsUrl } : {}) })) {
    if (typeof value !== 'string' || !/^https?:\/\//.test(value)) throw new Error(`${name} must be an http(s) URL`)
  }
  // The app sends the person's id token there: no scheme alone, no plain HTTP.
  for (const item of platformOrigins) if (!/^https:\/\/(\*\.)?[a-z0-9.-]+(:\d+)?$/i.test(item)) throw new Error(`platformOrigins: ${JSON.stringify(item)} is not an https origin (such as https://*.workplace.example.org)`)
  const connect = [...new Set(["'self'", origin(gatewayUrl), wsOrigin(gatewayUrl), origin(oidcAuthority), ...sources('connectSrc', connectSrc), ...platformOrigins])]
  sources('frameAncestors', frameAncestors)
  return [
    "default-src 'self'",
    "script-src 'self'",
    `style-src 'self' ${TWAKE_ICONS_STYLE}${styleNonce ? ` 'nonce-${styleNonce}'` : ''}`,
    `img-src ${["'self'", 'data:', ...(platformOrigins.length ? ['blob:', ...platformOrigins] : [])].join(' ')}`,
    // The recordings of the mailbox (step 11a), fetched with the person's token and played from a blob: URL.
    "media-src 'self' blob:",
    "font-src 'self'",
    `connect-src ${connect.join(' ')}`,
    // The service worker of the notifications (public/sw.js, step 5): ours only.
    "worker-src 'self'",
    `frame-src ${[...new Set(["'self'", origin(oidcAuthority), ...(contactsUrl ? [origin(contactsUrl)] : [])])].join(' ')}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `frame-ancestors ${["'self'", ...othersAmong(frameAncestors)].join(' ')}`
  ].join('; ')
}

/** Headers of every answer. X-Frame-Options only when no other origin may frame the app: with some allowed, the CSP decides. */
export const securityHeaders = ({ csp, frameAncestors = [], hstsMaxAge, hstsIncludeSubDomains = false }) => ({
  'content-security-policy': csp,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  // Step 3 needs the microphone, for this origin only; nothing else.
  'permissions-policy': 'microphone=(self), camera=(), geolocation=(), payment=()',
  ...(othersAmong(frameAncestors).length ? {} : { 'x-frame-options': 'SAMEORIGIN' }),
  // max-age=0 retracts a policy sent earlier; subdomains only on request, when every one of them is served over TLS.
  ...(hstsMaxAge !== undefined ? { 'strict-transport-security': `max-age=${hstsMaxAge}${hstsIncludeSubDomains ? '; includeSubDomains' : ''}` } : {})
})

/** A space- or comma-separated list from the environment. */
export const parseList = value => (value ?? '').split(/[\s,]+/).filter(Boolean)

/**
 * What the server needs, from the environment: the runtime config.json it serves (GATEWAY_URL, OIDC_AUTHORITY,
 * OIDC_CLIENT_ID, optional OIDC_SCOPE, CONTACTS_URL, PLATFORM_ORIGINS, WORKPLACE_APP_ORIGINS), and the policy (CONTACTS_URL,
 * FRAME_ANCESTORS, CONNECT_SRC, PLATFORM_ORIGINS, HSTS_MAX_AGE, HSTS_INCLUDE_SUBDOMAINS=1). A missing or malformed value is a deployment
 * error, named. `ignored`: the variables of an older version still set, which no longer do anything. `anyFrameCommands`:
 * pages may frame the app, and none is named as the Workplace app, so each of them sees the calls and gives orders on them.
 */
export const settingsFromEnv = env => {
  const need = name => {
    if (!env[name]) throw new Error(`${name} is required`)
    return env[name]
  }
  const platformOrigins = parseList(env.PLATFORM_ORIGINS)
  const workplaceApps = parseList(env.WORKPLACE_APP_ORIGINS)
  for (const item of workplaceApps) {
    // A browser leaves :443 out of an origin: with it, the item would match no page.
    if (!/^https:\/\/[a-z0-9.*-]+(:(?!443$)\d+)?$/i.test(item)) throw new Error(`WORKPLACE_APP_ORIGINS: ${JSON.stringify(item)} is not an https origin (such as https://*-phone.example.org)`)
    // In one of the last two names, * would take in domains of anyone.
    if (/\*[^.]*(\.[^.]*)?$/.test(item)) throw new Error(`WORKPLACE_APP_ORIGINS: ${JSON.stringify(item)} has a * in its domain (it goes before it, as in https://*-phone.example.org)`)
  }
  const config = {
    gatewayUrl: need('GATEWAY_URL'),
    oidc: {
      authority: need('OIDC_AUTHORITY'),
      clientId: need('OIDC_CLIENT_ID'),
      ...(env.OIDC_SCOPE ? { scope: env.OIDC_SCOPE } : {})
    },
    ...(env.CONTACTS_URL ? { contactsUrl: env.CONTACTS_URL } : {}),
    ...(platformOrigins.length ? { platformOrigins } : {}),
    ...(workplaceApps.length ? { workplaceApps } : {})
  }
  const frameAncestors = parseList(env.FRAME_ANCESTORS)
  const hstsMaxAge = env.HSTS_MAX_AGE ? Number(env.HSTS_MAX_AGE) : undefined
  if (hstsMaxAge !== undefined && !(Number.isInteger(hstsMaxAge) && hstsMaxAge >= 0)) throw new Error('HSTS_MAX_AGE must be a number of seconds')
  const policy = {
    ...(frameAncestors.length ? { frameAncestors } : {}),
    ...(env.CONTACTS_URL ? { contactsUrl: env.CONTACTS_URL } : {}),
    connectSrc: parseList(env.CONNECT_SRC),
    ...(platformOrigins.length ? { platformOrigins } : {}),
    ...(hstsMaxAge !== undefined ? { hstsMaxAge, hstsIncludeSubDomains: env.HSTS_INCLUDE_SUBDOMAINS === '1' } : {})
  }
  // Checked now, so a bad value stops the start, not a page.
  contentSecurityPolicy({ gatewayUrl: config.gatewayUrl, oidcAuthority: config.oidc.authority, ...policy })
  return {
    config,
    policy,
    ignored: ['OIDC_PROMPT', 'OIDC_RESOURCE'].filter(name => env[name]),
    anyFrameCommands: frameAncestors.length > 0 && !workplaceApps.length,
    port: Number(env.PORT ?? 8080),
    host: env.HOST ?? '0.0.0.0'
  }
}
