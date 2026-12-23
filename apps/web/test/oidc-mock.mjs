// A throwaway OpenID provider for the web e2e: any login is accepted, access tokens are JWTs for the Gateway.
import Provider from 'oidc-provider'

// Logins are the LDAP uids: the SSO and the directory name people the same way, as LemonLDAP::NG does on an LDAP.
const NAMES = { amartin: 'Alice Martin', jdupont: 'Jean Dupont', bdurand: 'Bob Durand' }
/** Roles the provider asserts in the access token, as LemonLDAP::NG would from a group: alice administers the platform. */
const ROLES = { amartin: ['staff', 'twakephone-admin'], bdurand: ['staff'] }

const claimsOf = id => ({ sub: id, name: NAMES[id] ?? id, email: `${id}@example.test` })

/**
 * Starts the provider on `port`; `appOrigin` is the web app allowed to sign in. Returns a stop function. On `localhost`, and so
 * must the app be: the hidden frame of the silent sign-in gets the provider's cookies on the same site only.
 * `accessTokenTtl` (seconds): the app renews its token when it asks the Gateway something, not before.
 */
export const startOidcMock = async ({ port, appOrigin, audience, accessTokenTtl = 600 }) => {
  const issuer = `http://localhost:${port}`
  const provider = new Provider(issuer, {
    clients: [
      {
        client_id: 'twakephone-web',
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code'],
        response_types: ['code'],
        redirect_uris: [`${appOrigin}/callback`],
        post_logout_redirect_uris: [`${appOrigin}/`]
      }
    ],
    pkce: { required: () => true },
    scopes: ['openid', 'profile', 'email'],
    claims: { openid: ['sub'], profile: ['name'], email: ['email'] },
    features: {
      devInteractions: { enabled: true },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => 'https://gateway.twakephone.test',
        useGrantedResource: () => true,
        getResourceServerInfo: () => ({ scope: 'openid profile email', audience, accessTokenFormat: 'jwt' })
      }
    },
    // Custom claims in the JWT access token: what the Gateway reads as roles (JWT_ROLES_CLAIM=roles), and the email Meet identifies a person by (step 8d).
    extraTokenClaims: async (_ctx, token) => ({ roles: ROLES[token.accountId] ?? [], email: `${token.accountId}@example.test` }),
    findAccount: async (_ctx, id) => ({ accountId: id, claims: async () => claimsOf(id) }),
    cookies: { keys: ['twakephone-e2e'] },
    // The grant and the session behind a renewal last an hour: a window that stays idle for ten minutes is not signed out, as the
    // runs that last half an hour with windows idle for most of it need.
    ttl: { AccessToken: accessTokenTtl, IdToken: 600, Session: 3600, Grant: 3600, Interaction: 600 }
  })
  // The app runs on another origin: no SameSite trap, and plain http is fine for a local test.
  provider.proxy = true
  // This provider refuses at /me a token meant for the Gateway, which LemonLDAP::NG and Keycloak take: answered here.
  provider.use(async (ctx, next) => {
    if (ctx.path !== '/me') return next()
    ctx.set('access-control-allow-origin', appOrigin)
    ctx.set('access-control-allow-headers', 'authorization')
    if (ctx.method === 'OPTIONS') {
      ctx.status = 204
      return
    }
    const [, payload] = ctx.get('authorization').split('.')
    ctx.body = claimsOf(JSON.parse(Buffer.from(payload, 'base64url').toString()).sub)
  })
  const server = await new Promise(resolve => {
    const s = provider.listen(port, 'localhost', () => resolve(s))
  })
  return { issuer, jwksUrl: `${issuer}/jwks`, stop: () => new Promise(r => server.close(r)) }
}

const bearers = new WeakMap()
/** Keeps the bearer the pages of `context` send: the app holds it in memory only. */
export const watchBearer = context =>
  context.on('request', req => {
    const { authorization } = req.headers()
    if (authorization?.startsWith('Bearer ')) bearers.set(context, authorization.slice('Bearer '.length))
  })
/** The access token of the person signed in on `page`, whose context is watched. */
export const bearerOf = page => {
  const bearer = bearers.get(page.context())
  if (!bearer) throw new Error('no access token sent from this browser yet')
  return bearer
}
