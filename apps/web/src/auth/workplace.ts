import { loginRequiredMessage } from '@linagora/twake-embed'
import { isFramed } from '../embedded.js'
import { isWorkplaceApp } from '../workplaceApp.js'
import { isListed } from './platform.js'

/** The page of the Workplace to go back to, in the address the Workplace app opens for a sign-in (`apps/workplace`). */
const RETURN_PARAM = 'workplace'

/**
 * Framed, only the page around the app can show the identity provider: it is asked to. It answers nothing: it leaves, or
 * stays when it cannot help. Sent to any origin: the message says nothing of the person, and the app does not know yet
 * who frames it.
 */
export const askWorkplaceToSignIn = () => window.parent.postMessage(loginRequiredMessage(), '*')

/** Where to go back once signed in. Only the phone app of a listed workplace: any site can write this address. */
export const workplaceToReturnTo = (platformOrigins: string[] = [], workplaceApps?: string[]): string | null => {
  const asked = new URLSearchParams(window.location.search).get(RETURN_PARAM)
  if (!asked || isFramed() || !URL.canParse(asked)) return null
  const url = new URL(asked)
  return url.protocol === 'https:' && isListed(url.host, platformOrigins) && isWorkplaceApp(url.origin, workplaceApps) ? url.href : null
}

/** Signed in: back to the Workplace, without this page in the history. */
export const leaveFor = (workplace: string) => window.location.replace(workplace)
