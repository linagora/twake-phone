import { NewVersionDialog } from '@linagora/twake-react-new-version'
import { useEffect, useRef } from 'react'
import { useT } from '../i18n/useT.js'
import { isLeftAlone, MINUTE, useQuietReload } from '../quietReload.js'
import { usePhone } from '../softphone.js'

/**
 * Offers a reload once a newer build is served, never during a call: a reload ends it. A page hidden for a while, with
 * nothing to lose, reloads by itself, "Not now" or not. Only in Chromium: after such a reload Firefox does not ring
 * until the next click, and Safari was not measured.
 */
export const NewVersion = ({ running = import.meta.env.BUILD_ID, reload }: { running?: string | undefined; reload?: () => void }) => {
  const { t } = useT()
  const { calls, lastEnded, placing } = usePhone()
  const hiddenSince = useRef(Infinity)
  useEffect(() => {
    const note = () => {
      hiddenSince.current = document.hidden ? Date.now() : Infinity
    }
    note()
    document.addEventListener('visibilitychange', note)
    return () => document.removeEventListener('visibilitychange', note)
  }, [])
  const isFree = () => Date.now() - hiddenSince.current >= MINUTE && !calls.length && !lastEnded && !placing && isLeftAlone()
  useQuietReload(navigator.vendor === 'Google Inc.' ? running : undefined, isFree, reload)
  return running && !calls.length ? <NewVersionDialog running={running} appName={t('app.name')} /> : null
}

/**
 * The page of the calls in the bar of another app shows nothing between two calls: it reloads by itself then. A frame
 * keeps the right to ring that the page around it has. Not in Safari, where that is not known.
 */
export const BarNewVersion = ({ running = import.meta.env.BUILD_ID, reload }: { running?: string | undefined; reload?: () => void }) => {
  const { calls, lastEnded } = usePhone()
  useQuietReload(navigator.vendor.startsWith('Apple') ? undefined : running, () => !calls.length && !lastEnded, reload)
  return null
}
