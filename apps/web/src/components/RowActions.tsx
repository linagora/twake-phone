import { Copy, Telephone } from '@linagora/twake-icons'
import { IconButton, SvgIcon, Tooltip, useAlert } from '@linagora/twake-mui'
import { formatNumber } from '@twake/telephony-client'
import { useT } from '../i18n/useT.js'
import { useCallNumber } from '../useCallNumber.js'

/** An action of a row: an icon, named by its label (aria-label and tooltip, the same text). */
const RowAction = ({ label, icon, onClick }: { label: string; icon: typeof Telephone; onClick: () => void }) => (
  <Tooltip title={label}>
    <IconButton onClick={onClick} aria-label={label} color={icon === Telephone ? 'primary' : 'default'}>
      <SvgIcon component={icon} inheritViewBox />
    </IconButton>
  </Tooltip>
)

/** Calls the number (the shared way, `useCallNumber`); nothing for a number that cannot be called. */
export const CallAction = ({ number, label }: { number: string; label: string }) => {
  const { showAlert } = useAlert()
  const { call, can } = useCallNumber(text => text && showAlert({ message: text, severity: 'error' }))
  return can(number) ? <RowAction label={label} icon={Telephone} onClick={() => void call(number)} /> : null
}

/** Copies the number, and says so (or that the browser refused). */
export const CopyAction = ({ number, label }: { number: string; label: string }) => {
  const { t } = useT()
  const { showAlert } = useAlert()
  const copy = () =>
    navigator.clipboard
      .writeText(number)
      .then(() => showAlert({ message: t('actions.copied', { number: formatNumber(number) }), severity: 'success', role: 'status', duration: 3_000 }))
      .catch(() => showAlert({ message: t('actions.copyFailed'), severity: 'error' }))
  return number && number !== 'anonymous' ? <RowAction label={label} icon={Copy} onClick={() => void copy()} /> : null
}
