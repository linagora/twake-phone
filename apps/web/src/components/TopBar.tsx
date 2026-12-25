import { SdkProvider, TwakeBar } from '@linagora/twake-bar'
import { Button, Stack, Typography } from '@linagora/twake-mui'
import { useAuth } from '../auth/AuthProvider.js'
import { displayNameFor } from '../auth/oidc.js'
import { useFeedback } from '../feedback.js'
import { useGateway } from '../gateway.js'
import { useT } from '../i18n/useT.js'
import { usePhone } from '../softphone.js'
import { StatusMenu } from './StatusMenu.js'

/** The top bar of the Twake apps. */
export const TopBar = ({ onSignOut }: { onSignOut: () => void }) => {
  const { t } = useT()
  const { state } = useAuth()
  const { me } = useGateway()
  const phone = usePhone()
  const feedback = useFeedback()
  const user = state.status === 'signed-in' ? state.user : null
  const platform = state.status === 'signed-in' ? state.platform : null
  const name = displayNameFor(me, user)
  const status = (
    <Stack direction="row" spacing={1.5} className="u-flex-items-center u-mh-1 u-mh-0-s">
      {/* A small screen has room for the status only: the settings say the rest. */}
      <Typography variant="body2" color="textSecondary" noWrap data-testid="who" className="u-dn-s">
        <span>
          <strong>{name}</strong>
          {me ? ' · ' : null}
        </span>
        {me ? <span>{me.extension ? t('auth.extension', { extension: me.extension }) : t('auth.noExtension')}</span> : null}
      </Typography>
      <StatusMenu />
    </Stack>
  )
  const bar = (
    <TwakeBar
      app={{ slug: 'phone', name: t('app.name'), icon: '/phone.svg', textIcon: '/phone-text.svg' }}
      onLogOut={onSignOut}
      slots={{ right: status }}
      helpItems={feedback ? [{ label: t('app.giveFeedback'), onClick: feedback, 'data-testid': 'feedback' }] : []}
      fallback={{ user: { name, email: user?.email ?? '' } }}
    />
  )
  return (
    <>
      {platform ? <SdkProvider client={platform}>{bar}</SdkProvider> : bar}
      {phone.soundBlocked ? (
        // The browser wants a gesture before any sound (ringtone, voice): this click is one.
        <Stack role="status" direction="row" spacing={1} className="u-flex-items-center u-flex-justify-center u-pv-half u-ph-1">
          <Typography variant="body2">{t('phone.soundBlocked')}</Typography>
          <Button size="small" className="u-flex-shrink-0" onClick={() => void phone.unblockAudio()}>
            {t('phone.enableSound')}
          </Button>
        </Stack>
      ) : null}
    </>
  )
}
