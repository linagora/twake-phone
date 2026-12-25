import { Bottom, Check } from '@linagora/twake-icons'
import { Chip, Divider, ListItemText, ListSubheader, Menu, MenuItem, SvgIcon, useAlert, type ChipProps } from '@linagora/twake-mui'
import { useId, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { refusalKey } from '../callRules.js'
import { useGateway } from '../gateway.js'
import { useT } from '../i18n/useT.js'
import { DAY_STARTS_AT, inAnHour, tomorrowMorning, useMyPresence } from '../presence.js'
import { usePhone } from '../softphone.js'
import { describeReason } from './callErrors.js'

/** The softphone's registration, coloured by what it means for calls. */
const PHONE_STATE_COLOR: Record<string, ChipProps['color']> = { registered: 'success', failed: 'error', unregistered: 'error' }

/** Whether calls reach the person: the phone's trouble first, then what they chose. The status can be chosen here. */
export const StatusMenu = () => {
  const { t, lang } = useT()
  const { me } = useGateway()
  const { state, detail } = usePhone()
  const { presence, reading, choose } = useMyPresence()
  const { showAlert } = useAlert()
  const navigate = useNavigate()
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const menuId = useId()
  // Before the state of this browser's phone, and with no status to choose: nobody of the organisation is called.
  if (me?.phone === 'suspended')
    return (
      <span role="status" data-testid="phone-state">
        <Chip size="small" variant="outlined" color="error" label={t('phone.suspended')} title={t('dialer.suspended')} style={{ maxWidth: 'calc(100vw - 140px)' }} />
      </span>
    )
  if (state === 'off') return null
  const choice = presence?.choice
  const chosen = choice?.status ?? 'available'
  const held = state === 'registered' && (chosen === 'dnd' || chosen === 'away') ? chosen : null
  const label = held ? t(`presence.${held}`) : t(`phone.${state}`)
  const color = held ? 'warning' : PHONE_STATE_COLOR[state]
  const until = held && choice?.until ? new Date(choice.until).toLocaleString(lang === 'fr' ? 'fr-FR' : 'en-GB', { dateStyle: 'short', timeStyle: 'short' }) : null
  const ends = until ? t('settings.presenceUntil', { status: label, date: until }) : undefined
  const title = detail ? describeReason(detail, t) : ends
  const close = () => setAnchor(null)
  const pick = (status: 'available' | 'dnd', end?: string) => () => {
    close()
    const message = status === 'dnd' && chosen === 'dnd' ? choice?.message : undefined
    choose(status, { ...(end ? { until: end } : {}), ...(message ? { message } : {}) }).catch((err: unknown) => showAlert({ message: t(refusalKey(err) ?? 'settings.presenceSaveError'), severity: 'error' }))
  }
  const item = (text: string, onClick: () => void, selected = false) => (
    <MenuItem onClick={onClick} selected={selected}>
      <ListItemText primary={text} />
      {selected ? <SvgIcon component={Check} inheritViewBox fontSize="small" className="u-ml-1" /> : null}
    </MenuItem>
  )
  const morning = new Date(2000, 0, 1, DAY_STARTS_AT).toLocaleTimeString(lang === 'fr' ? 'fr-FR' : 'en-GB', { timeStyle: 'short' })
  // The rest of the bar takes 140px of a small screen: a long state is cut there, not the account menu.
  const chip = { size: 'small', variant: 'outlined', color, title: title ?? label, label, style: { maxWidth: 'calc(100vw - 140px)' } } as const
  return (
    <>
      <span role="status" data-testid="phone-state">
        {reading === 'ready' ? (
          <Chip
            {...chip}
            component="button"
            clickable
            onClick={(e: { currentTarget: HTMLElement }) => setAnchor(e.currentTarget)}
            onDelete={(e: { currentTarget: HTMLElement }) => setAnchor(e.currentTarget.parentElement)}
            deleteIcon={<SvgIcon component={Bottom} inheritViewBox />}
            aria-haspopup="menu"
            aria-expanded={!!anchor}
            aria-controls={anchor ? menuId : undefined}
          />
        ) : (
          <Chip {...chip} />
        )}
      </span>
      {/* While it fades out, its invisible backdrop would take the next click on the page. */}
      <Menu id={menuId} anchorEl={anchor} open={!!anchor} onClose={close} data-testid="status-menu" {...(anchor ? {} : { style: { pointerEvents: 'none' } })}>
        {ends ? <ListSubheader role="presentation">{ends}</ListSubheader> : null}
        {item(t('presence.available'), pick('available'), chosen === 'available')}
        <Divider />
        {item(t('status.dndHour'), pick('dnd', inAnHour()))}
        {item(t('status.dndTomorrow', { time: morning }), pick('dnd', tomorrowMorning()))}
        {item(t('status.dnd'), pick('dnd'), chosen === 'dnd' && !choice?.until)}
        <Divider />
        {item(t('status.more'), () => {
          close()
          void navigate('/settings')
        })}
      </Menu>
    </>
  )
}
