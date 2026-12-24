import type { AuthConfig, SignInResult } from '@linagora/twake-oidc'
import type { AppConfig } from '../config.js'
import { isFramed } from '../embedded.js'

export const CALLBACK_PATH = '/callback'

const DEFAULT_SCOPE = 'openid profile email'

/** Who signed in, as the identity provider describes them. */
export type Profile = SignInResult['userinfo']

export const authConfigOf = (config: AppConfig, origin = window.location.origin): AuthConfig => ({
  ssoUrl: config.oidc.authority,
  clientId: config.oidc.clientId,
  scope: config.oidc.scope ?? DEFAULT_SCOPE,
  redirectUri: `${origin}${CALLBACK_PATH}`,
  postLogoutRedirectUri: `${origin}/`,
  apiUrl: config.gatewayUrl,
  framed: isFramed
})

export const displayNameOf = (p: Profile): string => p.name || p.preferred_username || p.email || p.sub

/**
 * The name to show: the Gateway's when its directory knows one (an LDAP name, a mapping), else the identity
 * provider's profile. A Gateway that only knows the user id answers with that id, which is no name.
 */
export const displayNameFor = (me: { id: string; displayName: string } | null, user: Profile | null): string => {
  if (me && me.displayName && me.displayName !== me.id) return me.displayName
  if (user) return displayNameOf(user)
  return me?.displayName ?? ''
}
