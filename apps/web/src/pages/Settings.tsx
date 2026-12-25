import { RING_TEST_MS } from '@twake/softphone'
import { Alert, Button, Stack, TextField, Typography } from '@linagora/twake-mui'
import { useEffect, useState } from 'react'
import { useAuth } from '../auth/AuthProvider.js'
import { displayNameFor } from '../auth/oidc.js'
import { describeReason } from '../components/callErrors.js'
import { PersonAvatar } from '../components/PersonAvatar.js'
import type { AppConfig } from '../config.js'
import { SettingsSection } from '../ds/SettingsSection/SettingsSection.js'
import { useGateway } from '../gateway.js'
import { LANGS, langOf, type Lang } from '../i18n/index.js'
import { useT } from '../i18n/useT.js'
import { usePhone } from '../softphone.js'
import { THEMES, useTheme, type Theme } from '../theme.js'
import { useColleague } from '../useColleague.js'
import { EmergencySiteSettings, ForwardingSettings, PresenceSettings } from './CallRulesSettings.js'
import { NotificationSettings } from './NotificationSettings.js'

type Device = { id: string; label: string }
type Devices = { inputs: Device[]; outputs: Device[]; labelled: boolean }
type DeviceKey = 'microphoneId' | 'outputId' | 'ringerId'

const LABEL_KEY = { microphoneId: 'settings.microphone', outputId: 'settings.output', ringerId: 'settings.ringer' } as const

const canChooseOutput = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype

/**
 * The browser's audio devices. Before the microphone was allowed, browsers list one nameless device per kind, or
 * none with an id at all: nothing to choose from, the person is told why and offered to allow it.
 */
const enumerate = async (): Promise<Devices> => {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return { inputs: [], outputs: [], labelled: false }
  const all = await navigator.mediaDevices.enumerateDevices()
  const of = (kind: MediaDeviceKind) => all.filter(d => d.kind === kind && d.deviceId).map(d => ({ id: d.deviceId, label: d.label }))
  const inputs = of('audioinput')
  const outputs = of('audiooutput')
  return { inputs, outputs, labelled: all.some(d => d.kind === 'audioinput' && d.label) }
}

/**
 * Microphone, output and ringtone device. Kept in this browser (not on the server: a headset belongs to a desk,
 * not to a person), applied to the call in progress at once, and refreshed when a device is plugged or unplugged.
 */
const AudioSettings = () => {
  const { t } = useT()
  const phone = usePhone()
  const [devices, setDevices] = useState<Devices>({ inputs: [], outputs: [], labelled: true })
  const [ringing, setRinging] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    enumerate()
      .then(d => !cancelled && setDevices(d))
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [phone.devicesVersion])
  const allow = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      stream.getTracks().forEach(track => track.stop())
      setError(null)
      setDevices(await enumerate())
    } catch (err) {
      setError(t(err instanceof Error && err.name === 'NotAllowedError' ? 'settings.microphoneRefused' : 'settings.microphoneError'))
    }
  }
  const choose = (key: DeviceKey) => (id: string) => {
    const next = { ...phone.devices }
    delete next[key]
    phone.setDevices(id ? { ...next, [key]: id } : next)
  }
  const ringTest = async () => {
    setRinging(true)
    try {
      await phone.ringTest()
      await new Promise(r => setTimeout(r, RING_TEST_MS))
    } finally {
      setRinging(false)
    }
  }
  const label = (d: Device, kind: 'microphone' | 'output', index: number) => d.label || t(kind === 'microphone' ? 'settings.unnamedMicrophone' : 'settings.unnamedOutput', { n: index + 1 })
  const select = (id: string, key: DeviceKey, list: Device[], kind: 'microphone' | 'output') => {
    const chosen = phone.devices[key] ?? ''
    // A chosen device the browser does not list right now (a headset unplugged): the choice stays, and says so.
    const unplugged = chosen && !list.some(d => d.id === chosen)
    return (
      <TextField
        select
        id={id}
        label={t(LABEL_KEY[key])}
        value={chosen}
        onChange={e => choose(key)(e.target.value)}
        disabled={!list.length && !unplugged}
        fullWidth
        className="u-mb-1"
        slotProps={{ select: { native: true }, inputLabel: { shrink: true } }}
      >
        <option value="">{t('settings.defaultDevice')}</option>
        {unplugged ? (
          <option value={chosen} disabled>
            {t('settings.unpluggedDevice')}
          </option>
        ) : null}
        {list.map((d, i) => (
          <option key={d.id} value={d.id}>
            {label(d, kind, i)}
          </option>
        ))}
      </TextField>
    )
  }
  return (
    <SettingsSection id="audio" title={t('settings.audio')}>
      {!devices.labelled ? (
        <Stack spacing={1} className="u-flex-items-start u-mb-1-half">
          <Typography component="p">{t('settings.allowMicrophoneHint')}</Typography>
          <Button variant="outlined" onClick={() => void allow()}>
            {t('settings.allowMicrophone')}
          </Button>
        </Stack>
      ) : null}
      {select('microphone', 'microphoneId', devices.inputs, 'microphone')}
      {canChooseOutput ? (
        <>
          {select('output', 'outputId', devices.outputs, 'output')}
          {select('ringer', 'ringerId', devices.outputs, 'output')}
        </>
      ) : (
        <Typography variant="body2" color="textSecondary" component="p" className="u-mb-1">
          {t('settings.outputUnsupported')}
        </Typography>
      )}
      <Stack direction="row" spacing={1} useFlexGap className="u-flex-wrap u-mb-1">
        <Button variant="outlined" onClick={() => void ringTest()} disabled={ringing || phone.state === 'off'} aria-busy={ringing}>
          {t('settings.testRing')}
        </Button>
      </Stack>
      {phone.state === 'off' ? (
        <Typography variant="body2" color="textSecondary" component="p">
          {t('settings.audioNeedsPhone')}
        </Typography>
      ) : null}
      {error ? (
        <Alert severity="error" role="alert">
          {error}
        </Alert>
      ) : null}
    </SettingsSection>
  )
}

export const Settings = ({ config }: { config: AppConfig }) => {
  const { t, lang, setLang } = useT()
  const { theme, setTheme } = useTheme()
  const { state } = useAuth()
  const { me, meError } = useGateway()
  const user = state.status === 'signed-in' ? state.user : null
  const name = displayNameFor(me, user)
  const avatarUrl = useColleague(me?.extension)?.avatarUrl
  return (
    <>
      <Typography variant="h4" component="h1" className="u-mb-1">
        {t('settings.title')}
      </Typography>
      <SettingsSection id="account" title={t('settings.account')}>
        <Stack direction="row" spacing={2} className="u-flex-items-center">
          <PersonAvatar name={name} {...(user?.email ? { email: user.email } : {})} {...(avatarUrl ? { avatarUrl } : {})} />
          <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            <Typography component="p">
              <strong>{name}</strong>
            </Typography>
            {user?.email ? (
              <Typography variant="body2" color="textSecondary" component="p">
                {user.email}
              </Typography>
            ) : null}
            {me ? (
              <Typography variant="body2" color="textSecondary" component="p">
                {me.extension ? t('auth.extension', { extension: me.extension }) : t('auth.noExtension')}
              </Typography>
            ) : null}
          </div>
        </Stack>
        {meError ? (
          <Alert severity="error" role="alert" className="u-mt-1">
            {t('settings.accountError', { reason: describeReason(meError, t) })}
          </Alert>
        ) : null}
      </SettingsSection>
      {me ? (
        <>
          <PresenceSettings />
          <ForwardingSettings />
        </>
      ) : null}
      <AudioSettings />
      {me ? (
        <>
          <NotificationSettings userId={me.id} />
          <EmergencySiteSettings />
        </>
      ) : null}
      {langOf(me?.language) ? null : (
        <SettingsSection id="language" title={t('settings.language')}>
          <TextField
            select
            id="lang"
            label={t('settings.languageLabel')}
            value={lang}
            onChange={e => setLang(e.target.value as Lang)}
            fullWidth
            slotProps={{ select: { native: true }, inputLabel: { shrink: true } }}
          >
            {LANGS.map(l => (
              <option key={l} value={l}>
                {l === 'fr' ? 'Français' : 'English'}
              </option>
            ))}
          </TextField>
        </SettingsSection>
      )}
      {me?.theme ? null : (
        <SettingsSection id="appearance" title={t('settings.appearance')}>
          <TextField
            select
            id="theme"
            label={t('settings.theme')}
            value={theme}
            onChange={e => setTheme(e.target.value as Theme)}
            fullWidth
            slotProps={{ select: { native: true }, inputLabel: { shrink: true } }}
          >
            {THEMES.map(v => (
              <option key={v} value={v}>
                {t(`settings.theme.${v}`)}
              </option>
            ))}
          </TextField>
        </SettingsSection>
      )}
      <Typography variant="caption" color="textSecondary" component="p" className="u-mt-1">
        {t('settings.gateway')} <code>{config.gatewayUrl}</code>
      </Typography>
    </>
  )
}
