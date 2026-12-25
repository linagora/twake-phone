import { NewVersionDialog } from '@linagora/twake-react-new-version'
import { useT } from '../i18n/useT.js'
import { useQuietReload } from '../quietReload.js'
import { usePhone } from '../softphone.js'

/** Offers a reload once a newer build is served, never during a call: a reload ends it. */
export const NewVersion = ({ running = import.meta.env.BUILD_ID }: { running?: string | undefined }) => {
  const { t } = useT()
  const { calls } = usePhone()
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
