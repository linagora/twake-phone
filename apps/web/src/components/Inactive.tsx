import { Button, Typography } from '@linagora/twake-mui'
import type { ReactNode } from 'react'
import { useAuth } from '../auth/AuthProvider.js'
import { useGateway } from '../gateway.js'
import { useT } from '../i18n/useT.js'
import { usePhone } from '../softphone.js'
import { CenteredPage } from './CenteredPage.js'

const Inactive = () => {
  const { t } = useT()
  const { signOut } = useAuth()
  return (
    <CenteredPage>
      <Typography variant="h4" component="h1" gutterBottom>
        {t('inactive.title')}
      </Typography>
      <Typography component="p" className="u-mb-1">{t('inactive.body')}</Typography>
      <Button onClick={() => void signOut()}>{t('inactive.signOut')}</Button>
    </CenteredPage>
  )
}

/**
 * The app, for a member the platform has: one it deleted or disabled gets a screen that says so in its place.
 * A call under way is never cut: the screen waits for its end.
 */
export const ActiveOnly = ({ children }: { children: ReactNode }) => {
  const { inactive } = useGateway()
  const { calls } = usePhone()
  return inactive && !calls.length ? <Inactive /> : <>{children}</>
}
