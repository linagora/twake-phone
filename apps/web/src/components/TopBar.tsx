import { SdkProvider, TwakeBar } from '@linagora/twake-bar'
import { Logout } from '@linagora/twake-icons'
import { Button, Chip, IconButton, Stack, SvgIcon, Toolbar, Tooltip, Typography, type ChipProps } from '@linagora/twake-mui'
import { useAuth } from '../auth/AuthProvider.js'
import { displayNameFor } from '../auth/oidc.js'
import { isFramed } from '../embedded.js'
import { useGateway } from '../gateway.js'
import { useT } from '../i18n/useT.js'
import { usePhone } from '../softphone.js'

/** The softphone's registration, coloured by what it means for calls. */
const PHONE_STATE_COLOR: Record<string, ChipProps['color']> = { registered: 'success', failed: 'error', unregistered: 'error' }

/** The top bar of the Twake apps. Framed, the page around has it already: only the person and their phone show. */
export const TopBar = ({ onSignOut }: { onSignOut: () => void }) => {
  const { t } = useT()
  const { state } = useAuth()
  const { me } = useGateway()
  const phone = usePhone()
  const user = state.status === 'signed-in' ? state.user : null
  const platform = state.status === 'signed-in' ? state.platform : null
  const name = displayNameFor(me, user)
  const status = (
    <Stack direction="row" spacing={1.5} className="u-flex-items-center u-mh-1">
      <Typography variant="body2" color="textSecondary" noWrap data-testid="who">
        <span className="u-dn-s">
          <strong>{name}</strong>
          {me ? ' · ' : null}
        </span>
        {me ? <span>{me.extension ? t('auth.extension', { extension: me.extension }) : t('auth.noExtension')}</span> : null}
      </Typography>
      {phone.state !== 'off' ? (
        <Chip
          size="small"
          variant="outlined"
          color={PHONE_STATE_COLOR[phone.state]}
          role="status"
          data-testid="phone-state"
          title={phone.detail ?? undefined}
          label={t(`phone.${phone.state}`)}
        />
      ) : null}
    </Stack>
  )
  const bar = (
    <TwakeBar
      app={{ slug: 'phone', name: t('app.name'), icon: '/phone.svg', textIcon: '/phone-text.svg' }}
      onLogOut={onSignOut}
      slots={{ right: status }}
      fallback={{ user: { name, email: user?.email ?? '' } }}
    />
  )
  return (
    <>
      {isFramed() ? (
        <Toolbar variant="dense" className="u-flex-justify-end">
          {status}
          <Tooltip title={t('auth.signout')}>
            <IconButton onClick={onSignOut} aria-label={t('auth.signout')}>
              <SvgIcon component={Logout} inheritViewBox />
            </IconButton>
          </Tooltip>
        </Toolbar>
      ) : platform ? (
        <SdkProvider client={platform}>{bar}</SdkProvider>
      ) : (
        bar
      )}
      {phone.soundBlocked ? (
        // The browser wants a gesture before any sound (ringtone, voice): this click is one.
        <Stack role="status" direction="row" spacing={1} className="u-flex-items-center u-flex-justify-center u-pv-half">
          <Typography variant="body2">{t('phone.soundBlocked')}</Typography>
          <Button size="small" onClick={() => void phone.unblockAudio()}>
            {t('phone.enableSound')}
          </Button>
        </Stack>
      ) : null}
    </>
  )
}
