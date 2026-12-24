import type { SignInResult } from '@linagora/twake-oidc'
import { createSdk, type Sdk } from '@linagora/twake-sdk'
import { isFramed } from '../embedded.js'

const HOST = /^[a-z0-9.-]+(:\d+)?$/i

/** Until the platform answers, the bar has no account menu, hence no sign-out. */
const WAITING_TIMEOUT_MS = 5_000

/** As the browser reads the same list in the CSP: `https://*.example.org` is any host under example.org, not example.org. */
export const isListed = (host: string, origins: string[]) =>
  origins.some(origin => {
    const listed = origin.toLowerCase().replace('https://', '')
    return listed.startsWith('*.') ? host.toLowerCase().endsWith(listed.slice(1)) : host.toLowerCase() === listed
  })

/**
 * The person's Twake Workplace, which the top bar shows (home, the other apps, the account). It receives the person's id
 * token, hence only one of `platformOrigins`. Null when the identity provider names none, or one that is not listed, and in
 * a frame, where the page around the app has the bar.
 */
export const platformOf = ({ tokenSet, userinfo }: SignInResult, platformOrigins: string[] = []): Sdk | null => {
  const { workplaceFqdn } = userinfo as { workplaceFqdn?: unknown }
  const idToken = tokenSet.id_token
  if (isFramed() || !idToken || typeof workplaceFqdn !== 'string' || !HOST.test(workplaceFqdn) || !isListed(workplaceFqdn, platformOrigins)) return null
  return createSdk({ platformURL: `https://${workplaceFqdn}`, idToken, waitingTimeout: WAITING_TIMEOUT_MS })
}

/** A platform that did not answer at the sign-in is asked again with each renewed one. */
export const retryPlatform = (platform: Sdk | null, { tokenSet }: SignInResult) => {
  if (platform?.status === 'public' && tokenSet.id_token) platform.login(tokenSet.id_token).catch(() => undefined)
}
