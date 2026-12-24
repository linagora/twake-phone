import { NewVersionDialog } from '@linagora/twake-react-new-version'
import { useT } from '../i18n/useT.js'
import { usePhone } from '../softphone.js'

/** Offers a reload once a newer build is served, never during a call: a reload ends it. */
export const NewVersion = ({ running = import.meta.env.BUILD_ID }: { running?: string | undefined }) => {
  const { t } = useT()
  const { calls } = usePhone()
  return running && !calls.length ? <NewVersionDialog running={running} appName={t('app.name')} /> : null
}
