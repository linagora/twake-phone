import { Telephone } from '@linagora/twake-icons'
import { Alert, Button, IconButton, SvgIcon } from '@linagora/twake-mui'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useSearchParams } from 'react-router-dom'
import { formatNumber, isEmergencyNumber, toDialTarget } from '@twake/telephony-client'
import { useGateway } from '../gateway.js'
import { useT } from '../i18n/useT.js'
import { describeCallError, describeReason } from '../components/callErrors.js'
import { tellIfWaiting } from '../microphoneWait.js'
import { usePhone } from '../softphone.js'
import { usePeopleField } from '../usePeopleField.js'
import { PeopleResults } from '../components/PeopleResults.js'
import { CallButton } from '../ds/CallButton/CallButton.js'
import { BackspaceIcon, CallRow, Key, Keypad, NumberField } from '../ds/Keypad/Keypad.js'
import { FirstPanelTitle } from '../ds/Panel/Panel.js'

/** How long 0 is held down to type + (the international prefix), as on a phone. */
const PLUS_HOLD_MS = 600

const KEYS: [string, string][] = [['1', ''], ['2', 'ABC'], ['3', 'DEF'], ['4', 'GHI'], ['5', 'JKL'], ['6', 'MNO'], ['7', 'PQRS'], ['8', 'TUV'], ['9', 'WXYZ'], ['*', ''], ['0', '+'], ['#', '']]

export const Dialer = () => {
  const { t } = useT()
  const { client, me } = useGateway()
  const phone = usePhone()
  // Another page of the app sends a number to call as ?number=: taken, then the address bar is cleaned.
  const [params, setParams] = useSearchParams()
  // Twake Chat sends a number to call as ?dial= (ADR 0031): validated and normalised here, never dialled from the link
  // itself (a page cannot make the app place a call), only put in the field with the Call button focused once calling is possible.
  const [dialed, setDialed] = useState(() => (params.has('dial') ? toDialTarget(params.get('dial') ?? '') : undefined))
  // Set when a link brings a number, cleared once Call got the focus: a later change of state does not move the focus.
  const focusCall = useRef(!!dialed)
  const [number, setNumber] = useState(() => dialed ?? (params.get('number') ?? '').slice(0, 32))
  useEffect(() => {
    const sent = params.get('number')
    if (params.has('dial')) {
      const target = toDialTarget(params.get('dial') ?? '')
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the keypad may already be on screen when a link sends a number
      setDialed(target)
      if (target) {
        setNumber(target)
        focusCall.current = true
      }
    } else if (sent !== null) {
      setDialed(undefined)
      setNumber(sent.slice(0, 32))
    } else return
    setParams({}, { replace: true })
  }, [params, setParams])
  // Typing takes away the refusal of a link (dialed null): the field is the person's again.
  const typed = (value: string) => {
    setDialed(undefined)
    setNumber(value)
  }
  const { form, field, search, searchable, searching, toFirstFound, onEscape } = usePeopleField(number, () => typed(''))
  // One call at a time: the browser may be asking for the microphone.
  const [placing, setPlacing] = useState(false)
  // The Gateway can place the call for us (click-to-call) or the browser does it itself (softphone registered).
  const [gatewayCalls, setGatewayCalls] = useState<boolean | null>(null)
  // Click-to-call (ADR 0033): the Gateway can also ring the person's own phone (desk phone, Linphone) and have it call.
  const [onPhone, setOnPhone] = useState(false)
  // One click-to-call at a time: a second click would ring the phone twice.
  const [ringing, setRinging] = useState(false)
  // The dialer places the first call; a second one (a consultation before a transfer) is placed from the call panel.
  // The Gateway places the call when the browser cannot. A click-to-call (ADR 0033) rings the person's own phone: only
  // when this browser has no phone at all; one whose phone is connecting or failed has its own button for it.
  const gatewayCallsNow = !!gatewayCalls && (!onPhone || phone.state === 'off')
  // The phone of the organisation is suspended: no call leaves, whoever would place it.
  const suspended = me?.phone === 'suspended'
  const canCall = !suspended && ((phone.state === 'registered' && !phone.calls.length) || (phone.state !== 'registered' && gatewayCallsNow && !ringing))
  // Said as soon as the number is there: the Call button is off, and nothing else would answer the person.
  const emergencyElsewhere = isEmergencyNumber(number.trim()) && !canCall && (suspended || (phone.state !== 'connecting' && phone.state !== 'registered')) && !ringing
  const noCalls = gatewayCalls === false && phone.state === 'off'
  const [status, setStatus] = useState<{ kind: 'info' | 'error'; text: string } | null>(null)
  const callButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!focusCall.current || !canCall) return
    focusCall.current = false
    callButton.current?.focus()
    // params: the same link twice on a keypad already shown changes neither the number nor canCall.
  }, [number, canCall, params])

  useEffect(() => {
    let cancelled = false
    // eslint-disable-next-line react-hooks/set-state-in-effect -- an older message goes as the capabilities are asked again
    setStatus(null)
    client
      .getCapabilities()
      .then(caps => {
        if (cancelled) return
        setGatewayCalls(!!caps.calling?.outbound)
        setOnPhone(!!caps.clickToCall)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        // 404 is the Gateway saying "no telephony provider on this platform": calling is not configured, which is not an error.
        // Anything else (401, network) is reported as such, and calling stays possible to retry.
        if (err instanceof Error && /Gateway 404 /.test(err.message)) setGatewayCalls(false)
        else setStatus({ kind: 'error', text: t('dialer.capabilitiesFailed', { reason: describeReason(err, t) }) })
      })
    return () => {
      cancelled = true
    }
  }, [client, t])

  const press = (k: string) => {
    setDialed(undefined)
    setNumber(n => (n.length < 32 ? n + k : n))
  }
  // 0 held down types + (a number abroad: + then the country code; 00 works too).
  const hold = useRef<{ timer?: ReturnType<typeof setTimeout>; plus: boolean }>({ plus: false })
  const startHold = (k: string) => {
    if (k !== '0') return
    clearTimeout(hold.current.timer)
    hold.current.plus = false
    hold.current.timer = setTimeout(() => {
      hold.current.plus = true
      press('+')
    }, PLUS_HOLD_MS)
  }
  const endHold = () => clearTimeout(hold.current.timer)
  const click = (k: string) => {
    endHold()
    // The + was typed while the key was held: the click that ends it types nothing more.
    if (k === '0' && hold.current.plus) hold.current.plus = false
    else press(k)
  }
  // The Gateway answers once the person's phone answered (click-to-call, ADR 0033): meanwhile, it rings.
  const callOnPhone = async (target: string, dialled: string) => {
    setStatus({ kind: 'info', text: t('dialer.ringPhone', { number: formatNumber(dialled) }) })
    await client.originate(target, crypto.randomUUID())
    setStatus({ kind: 'info', text: t('dialer.placed', { number: formatNumber(dialled) }) })
  }
  const submitOnPhone = async () => {
    const target = toDialTarget(number)
    if (!target || ringing || suspended) return
    setRinging(true)
    try {
      await callOnPhone(target, number)
    } catch (err) {
      setStatus({ kind: 'error', text: t('dialer.failed', { reason: describeCallError(err, t) }) })
    } finally {
      setRinging(false)
    }
  }
  const place = async (dialled: string) => {
    const target = toDialTarget(dialled)
    if (!target || placing || suspended) return
    setPlacing(true)
    setStatus({ kind: 'info', text: t('dialer.placing', { number: formatNumber(dialled) }) })
    try {
      if (phone.state === 'registered') {
        // The call panel takes over from here: the status line has nothing more to say.
        await tellIfWaiting(phone.call(target), () => setStatus({ kind: 'info', text: t('dialer.microphone') }))
        setStatus(null)
        setNumber(n => (n === dialled ? '' : n))
      } else if (gatewayCallsNow) {
        if (ringing) return
        setRinging(true)
        await callOnPhone(target, dialled).finally(() => setRinging(false))
      } else {
        setStatus({ kind: 'error', text: t('dialer.notRegistered') })
      }
    } catch (err) {
      setStatus({ kind: 'error', text: t('dialer.failed', { reason: describeCallError(err, t) }) })
    } finally {
      setPlacing(false)
    }
  }
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (searching) toFirstFound()
    else void place(number)
  }
  const callPerson = (extension: string) => {
    typed(extension)
    // The row that had the focus goes. Not to the field: a touch screen would open its keyboard.
    form.current?.focus()
    if (canCall) void place(extension)
  }

  return (
    <>
      <FirstPanelTitle variant="h5" component="h2" id="dialer-title" className="u-mb-1">
        {t('dialer.title')}
      </FirstPanelTitle>
      {emergencyElsewhere ? (
        <Alert severity="error" role="alert" className="u-mb-1">{t('call.endedRefusedEmergency', { who: number.trim() })}</Alert>
      ) : suspended ? (
        <Alert severity="warning" role="status" className="u-mb-1">{t('dialer.suspended')}</Alert>
      ) : dialed === null ? (
        <Alert severity="error" role="alert" className="u-mb-1">{t('dialer.invalidDial')}</Alert>
      ) : noCalls ? (
        <Alert severity="info" role="status" className="u-mb-1">{t(me && !me.extension ? 'dialer.noExtension' : 'dialer.unavailable')}</Alert>
      ) : !status && (phone.state === 'failed' || phone.state === 'unregistered') ? (
        <Alert severity="info" role="status" className="u-mb-1">{t('dialer.notRegistered')}</Alert>
      ) : null}
      <form
        ref={form}
        tabIndex={-1}
        onSubmit={submit}
        onKeyDownCapture={e => {
          // Enter held down goes to a person, then would call them.
          if (e.key !== 'Enter' || !e.repeat) return
          e.preventDefault()
          e.stopPropagation()
        }}
        onKeyDown={onEscape}
      >
        <NumberField
          id="number"
          inputRef={field}
          label={t(searchable ? 'dialer.nameOrNumber' : 'dialer.number')}
          type={searchable ? 'text' : 'tel'}
          fullWidth
          className="u-mb-1-half"
          slotProps={{ htmlInput: { inputMode: searchable ? 'text' : 'tel', autoComplete: 'off', ...(searchable ? { maxLength: 100 } : {}) } }}
          value={number}
          onChange={e => typed(e.target.value)}
        />
        {searching ? (
          <PeopleResults {...search} disabled={placing} onPick={callPerson} />
        ) : (
          <>
            <Keypad role="group" aria-label={t('dialer.title')}>
              {KEYS.map(([k, letters]) => (
                <Key
                  key={k}
                  type="button"
                  onClick={() => click(k)}
                  onPointerDown={() => startHold(k)}
                  onPointerUp={endHold}
                  onPointerLeave={endHold}
                  onContextMenu={e => k === '0' && e.preventDefault()}
                  aria-label={k === '0' ? t('dialer.zeroPlus') : k}
                >
                  {k}
                  {letters ? <small aria-hidden="true">{letters}</small> : null}
                </Key>
              ))}
            </Keypad>
            <CallRow>
              <CallButton ref={callButton} type="submit" tone="answer" aria-label={t('dialer.call')} disabled={!canCall || !toDialTarget(number)}>
                <SvgIcon component={Telephone} inheritViewBox />
              </CallButton>
              <IconButton onClick={() => setNumber(n => n.slice(0, -1))} aria-label={t('dialer.backspace')} disabled={!number}>
                <BackspaceIcon />
              </IconButton>
            </CallRow>
            {/* This browser has a phone: the person may still ring their own phone instead. Never from a link alone (ADR 0031). */}
            {onPhone && phone.state !== 'off' && !suspended ? (
              <Button type="button" variant="text" fullWidth className="u-mt-1" onClick={() => void submitOnPhone()} disabled={ringing || !toDialTarget(number)}>
                {t('dialer.callOnPhone')}
              </Button>
            ) : null}
          </>
        )}
      </form>
      {status && !emergencyElsewhere && !suspended && dialed !== null && !noCalls ? (
        <Alert severity={status.kind} className="u-mt-1" role={status.kind === 'error' ? 'alert' : 'status'}>
          {status.text}
        </Alert>
      ) : null}
    </>
  )
}
