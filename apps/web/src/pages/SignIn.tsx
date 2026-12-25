import { Alert, Button, Typography } from '@linagora/twake-mui'
import { useCallback, useEffect, useState } from 'react'
import { useAuth } from '../auth/AuthProvider.js'
import { isFramed } from '../embedded.js'
import { describeReason } from '../components/callErrors.js'
import { CenteredPage } from '../components/CenteredPage.js'
import { useT } from '../i18n/useT.js'

/** Shown when the app cannot sign the person in by itself: an error, a sign-out in another window, or a frame. */
export const SignIn = () => {
  const { t } = useT()
  const { state, signIn } = useAuth()
  // Why the sign-in could not start (identity provider unreachable, its metadata refused): read here.
  const [failed, setFailed] = useState<string>()
  const error = failed ?? (state.status === 'anonymous' ? state.error : undefined)
  const start = useCallback(() => {
    setFailed(undefined)
    signIn().catch((err: unknown) => setFailed(err instanceof Error ? err.message : String(err)))
  }, [signIn])
  // A window of the app left signed out when a notification is clicked: the service worker brings it forward.
  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.serviceWorker) return
    const onMessage = (e: MessageEvent) => {
      const path = (e.data as { type?: unknown; path?: unknown } | null)?.type === 'twakephone.open' ? (e.data as { path?: unknown }).path : null
      if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) return
      window.history.replaceState(null, '', path)
      // A framed sign-in is a popup, which a browser opens only on a click.
      if (!isFramed()) start()
    }
    navigator.serviceWorker.addEventListener('message', onMessage)
    return () => navigator.serviceWorker.removeEventListener('message', onMessage)
  }, [start])
  return (
    <CenteredPage>
      <Typography variant="h3" component="h1" gutterBottom>
        {t('app.name')}
      </Typography>
      <Typography component="p" className="u-mb-1">{t('auth.welcome')}</Typography>
      {error ? (
        <Alert severity="error" role="alert" className="u-mb-1">
          {t('auth.error', { reason: describeReason(error, t, 'auth.noAnswer') })}
        </Alert>
      ) : null}
      <Button onClick={start}>{t('auth.signin')}</Button>
    </CenteredPage>
  )
}
