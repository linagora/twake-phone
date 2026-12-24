import { useEffect } from 'react'

/** What a framed Twake app says when its identity provider needs the person (`@linagora/twake-embed`). */
const LOGIN_REQUIRED = 'twake-embed:login-required'
const ASKED_AT = 'twake-phone:frame-sign-in'
/** A frame that asks again this soon after a sign-in would send the page round in circles: it shows its own button. */
const COOLDOWN_MS = 5 * 60_000

/** The address of TwakePhone that signs the person in, then comes back to `workplace` (apps/web, src/auth/workplace.ts). */
export const signInAddress = (phone, workplace) => {
  const url = new URL('/', phone)
  url.searchParams.set('workplace', workplace)
  return url.toString()
}

/** Whether the page may leave for a sign-in now. Without storage nothing would stop the circle: it stays. */
export const maySignIn = (storage, now = Date.now()) => {
  try {
    const elapsed = now - Number(storage.getItem(ASKED_AT))
    if (elapsed >= 0 && elapsed < COOLDOWN_MS) return false
    storage.setItem(ASKED_AT, String(now))
    return true
  } catch {
    return false
  }
}

/** The identity provider refuses to be framed: when the frame needs it, the whole page goes there and comes back. */
export const useFrameSignIn = ({ enabled, url }) => {
  useEffect(() => {
    if (!enabled) return undefined
    const onMessage = event => {
      const frame = document.getElementById('embeddedApp')?.contentWindow
      if (event.source !== frame || event.origin !== new URL(url).origin || event.data?.type !== LOGIN_REQUIRED) return
      if (maySignIn(window.sessionStorage)) window.location.assign(signInAddress(url, window.location.href))
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [enabled, url])
}
