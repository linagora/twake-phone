import { Alert, Typography, useAlert } from '@linagora/twake-mui'
import { helloMessage, parseAppMessage, type CallNumber } from '@linagora/twake-embed'
import { toDialTarget } from '@twake/telephony-client'
import { useEffect, useRef, useState } from 'react'
import { FillIframe } from '../ds/AppFrame/AppFrame.js'
import { useGateway } from '../gateway.js'
import { useT } from '../i18n/useT.js'
import { usePhone } from '../softphone.js'
import { useTheme } from '../theme.js'
import { useCallNumber } from '../useCallNumber.js'

/**
 * The number to call among those of a contact: their extension if it can be called, else the first public number that
 * can. A short public number (112, 3631) is left out: it would be dialled as the extension of a colleague.
 */
export const numberToCall = (numbers: readonly CallNumber[], can: (number: string) => boolean): string | undefined =>
  (
    numbers.find(n => n.kind === 'extension' && can(n.value)) ??
    numbers.find(n => n.kind === 'public' && can(n.value) && toDialTarget(n.value)?.startsWith('+'))
  )?.value

/**
 * The contacts of Twake Contacts, in its own page (`url`, CONTACTS_URL). A click on call there calls from here: the
 * message is taken from that frame, at that origin, and from nobody else. A link (`?dial=`) can only fill the keypad
 * (ADR 0031).
 */
export const ContactsFrame = ({ url }: { url: string }) => {
  const { t } = useT()
  const { me } = useGateway()
  const { showAlert } = useAlert()
  const phone = usePhone()
  const { call, fill, can } = useCallNumber(text => text && showAlert({ message: text, severity: 'error' }))
  const frame = useRef<HTMLIFrameElement>(null)
  const { origin } = new URL(url)
  const { theme } = useTheme()
  // As it was at first: another address would load the page again, and the shared theme wins there anyway.
  const [src] = useState(() => {
    const page = new URL(url)
    page.searchParams.set('theme', theme)
    return page.href
  })
  const callContact = (numbers: readonly CallNumber[]) => {
    const number = numberToCall(numbers, can)
    // A click in a frame counts for the pages around it: without one, the page of the frame asks by itself.
    if (number) void (navigator.userActivation?.isActive ? call(number) : fill(number))
    else showAlert({ message: t('contacts.notCallable'), severity: 'error' })
  }
  const latest = useRef(callContact)
  // eslint-disable-next-line react-hooks/refs -- the latest value, read by an effect without restarting it
  latest.current = callContact

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const page = frame.current?.contentWindow
      if (!page || event.source !== page || event.origin !== origin) return
      const message = parseAppMessage(event.data)
      if (message?.type === 'twake-embed:ready') page.postMessage(helloMessage(), origin)
      if (message?.type === 'twake-embed:call') latest.current(message.numbers)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [origin])

  // The softphone waits for a click on the document to play a blocked ringtone: a click in the frame never gets there.
  useEffect(() => {
    if (!phone.soundBlocked) return
    const onBlur = () => {
      if (frame.current && document.activeElement === frame.current) void phone.unblockAudio()
    }
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [phone])

  return (
    <>
      <Typography variant="h5" component="h2" id="contacts-title" className="u-mb-1">
        {t('contacts.title')}
      </Typography>
      {me && !me.extension ? (
        <Alert severity="info" role="status">
          {t('contacts.noPhone')}
        </Alert>
      ) : (
        <FillIframe ref={frame} src={src} title={t('contacts.title')} />
      )}
    </>
  )
}
