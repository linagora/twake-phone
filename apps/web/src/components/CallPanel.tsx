import { Exchange, PersonAdd, Telephone } from '@linagora/twake-icons'
import { Alert, Button, Card, CardContent, List, ListItem, Stack, SvgIcon, TextField, Typography, type ButtonBaseProps } from '@linagora/twake-mui'
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import type { SoftCall } from '@twake/softphone'
import { formatNumber, isEmergencyNumber, toDialTarget, type CallVisio, type Person } from '@twake/telephony-client'
import type { ConferenceParticipant } from '@twake/telephony-types'
import { forGroup } from '../callGroup.js'
import { useGateway } from '../gateway.js'
import type { Key } from '../i18n/index.js'
import { useT } from '../i18n/useT.js'
import { usePhone } from '../softphone.js'
import { useColleague } from '../useColleague.js'
import { usePeopleField } from '../usePeopleField.js'
import { describeCallError, describeConferenceError } from './callErrors.js'
import { useCallFocus } from './useCallFocus.js'
import { PeopleResults } from './PeopleResults.js'
import { PersonAvatar } from './PersonAvatar.js'
import { CallEndIcon, MicIcon, MicOffIcon, PauseIcon } from '../ds/MediaIcons/MediaIcons.js'
import { Appear } from '../ds/Appear/Appear.js'
import { CallButton, CallControls, DialpadIcon, RowBreak, type CallButtonTone } from '../ds/CallButton/CallButton.js'
import { CallSection, CallSections, CallWindow } from '../ds/CallWindow/CallWindow.js'
import { Key as KeypadKey, SmallKeypad } from '../ds/Keypad/Keypad.js'

const TONES = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#']

const REASON_KEY: Record<NonNullable<SoftCall['endReason']>, Key> = {
  hangup: 'call.ended',
  rejected: 'call.endedRejected',
  busy: 'call.endedBusy',
  'no-answer': 'call.endedNoAnswer',
  unavailable: 'call.endedUnavailable',
  cancelled: 'call.endedCancelled',
  failed: 'call.endedFailed',
  transferred: 'call.endedTransferred',
  dnd: 'call.endedDnd',
  'answered-elsewhere': 'call.endedAnsweredElsewhere',
  'declined-elsewhere': 'call.endedDeclinedElsewhere',
  refused: 'call.endedRefusedNotAllowed',
  conference: 'call.endedConference',
  'no-network': 'call.endedNoNetwork'
}

/** Why the SIP server did not put a number through to the public network (step 6): an emergency number first. */
const REFUSAL_KEY: Record<NonNullable<SoftCall['endRefusal']>, Key> = {
  emergency: 'call.endedRefusedEmergency',
  premium: 'call.endedRefusedPremium',
  international: 'call.endedRefusedInternational',
  overseas: 'call.endedRefusedOverseas',
  invalid: 'call.endedRefusedInvalid',
  'no-trunk': 'call.endedRefusedNoTrunk',
  rights: 'call.endedRefusedRights',
  limit: 'call.endedRefusedLimit',
  fraud: 'call.endedRefusedFraud',
  'policy-unavailable': 'call.endedRefusedPolicyUnavailable',
  'not-served': 'call.endedRefusedNotServed',
  overloaded: 'call.endedRefusedOverloaded',
  'not-allowed': 'call.endedRefusedNotAllowed'
}

/** The ends of a call of ours that did not get through. */
const NOT_THROUGH: readonly SoftCall['endReason'][] = ['rejected', 'busy', 'no-answer', 'unavailable', 'failed', 'refused', 'no-network']

/** The name the SIP server gave the far end, if any. */
const nameOf = (call: SoftCall) => (call.remoteName?.toLowerCase() === 'anonymous' ? undefined : call.remoteName || undefined)

/** The far end, by name and number; a caller from the public network who hides their number (step 6) said so. */
const who = (call: SoftCall, t: (key: Key) => string, colleague?: Person) => {
  const number = call.remoteNumber === 'anonymous' ? t('call.hiddenNumber') : formatNumber(call.remoteNumber)
  const name = nameOf(call) ?? colleague?.name
  return name ? `${name} (${number})` : number
}

/**
 * How a call ended, for the person: a ringing call of theirs cancelled is a missed one (`answered-elsewhere` and
 * `declined-elsewhere` are apart), and one they declined reads the same in all their windows; one refused by a "do not
 * disturb" says the message the person called left, when they left one; a number the platform does not call says why
 * (an emergency number: to call from another phone, whatever refused the call, the SIP server's word for it or not).
 */
const reasonKey = (call: SoftCall): Key => {
  if (call.direction === 'outbound' && !call.connectedAt && NOT_THROUGH.includes(call.endReason) && isEmergencyNumber(call.remoteNumber)) return 'call.endedRefusedEmergency'
  // A conference's call (step 8b) names whoever the room called at: not who the person was with.
  if (call.room === 'conference' && (call.endReason ?? 'hangup') === 'hangup') return 'call.endedConferenceOver'
  if (call.direction === 'inbound' && call.endReason === 'cancelled') return 'call.endedMissed'
  if (call.direction === 'inbound' && call.endReason === 'rejected') return 'call.endedDeclinedElsewhere'
  if (call.endReason === 'dnd' && call.endMessage) return 'call.endedDndMessage'
  if (call.endReason === 'refused') return REFUSAL_KEY[call.endRefusal ?? 'not-allowed']
  return REASON_KEY[call.endReason ?? 'hangup']
}

/** A name or a group without a space in it goes to the next line rather than out of the window. */
const WRAP = { overflowWrap: 'anywhere' } as const

const Badge = ({ children, ...props }: { children: ReactNode; id?: string; className?: string; role?: string; 'aria-hidden'?: 'true'; 'data-testid'?: string }) => (
  <Typography component="p" variant="body2" color="textSecondary" {...props}>
    {children}
  </Typography>
)

const Actions = ({ children }: { children: ReactNode }) => (
  <Stack direction="row" spacing={1} useFlexGap className="u-flex-wrap u-mb-1">
    {children}
  </Stack>
)

/** Which group makes the phone ring, for a person who answers in its name. */
const useGroupLine = (call: SoftCall) => {
  const { t } = useT()
  const { groups } = usePhone()
  const group = call.sipCallId ? groups[call.sipCallId] : undefined
  return group && forGroup(group, t)
}

/**
 * Who the call is with, as a call screen shows it: the picture, the name, then what goes on. `CallSection` is named by
 * the whole sentence (`title`), which a screen reader hears instead. `compact` is one line, beside another call.
 */
const Party = ({ call, colleague, title, live, compact, children }: { call: SoftCall; colleague?: Person | undefined; title: string; live?: boolean; compact?: boolean; children: ReactNode }) => {
  const { t } = useT()
  const number = call.remoteNumber === 'anonymous' ? t('call.hiddenNumber') : formatNumber(call.remoteNumber)
  const name = nameOf(call) ?? colleague?.name
  const group = useGroupLine(call)
  const under = [name ? number : null, group].filter(Boolean).join(' · ')
  return (
    <Stack direction={compact ? 'row' : 'column'} spacing={compact ? 1.5 : 1} className={`u-flex-items-center u-mb-1-half ${compact ? '' : 'u-ta-center'}`}>
      <PersonAvatar {...colleague} {...(name ? { name } : {})} size={compact ? 'm' : 96} />
      <Typography id={`call-${call.id}`} component="p" className="u-visuallyhidden" {...(live ? { role: 'status' } : {})}>
        {title}
      </Typography>
      {group ? <p className="u-visuallyhidden">{group}</p> : null}
      <div aria-hidden="true" className={compact ? 'u-flex-grow-1' : undefined} style={WRAP}>
        <Typography variant={compact ? 'subtitle1' : 'h4'} component="p">
          {name ?? number}
        </Typography>
        {under ? (
          <Typography variant="body2" component="p" color="textSecondary" data-testid="call-party-detail">
            {under}
          </Typography>
        ) : null}
      </div>
      {children}
    </Stack>
  )
}

/** The colleague at the far end. Nobody is looked for when they hide their name or their number. */
const useFarEnd = (call: SoftCall | undefined) => {
  const hidden = [call?.remoteName, call?.remoteNumber].some(said => said?.toLowerCase() === 'anonymous')
  return useColleague(hidden ? undefined : call?.remoteNumber)
}

/** How the last call ended. */
const Ended = ({ call }: { call: SoftCall }) => {
  const { t } = useT()
  const colleague = useFarEnd(call)
  return (
    <Typography component="p" className="u-p-1 u-ta-center" style={WRAP}>
      {t(reasonKey(call), { who: who(call, t, colleague), message: call.endMessage ?? '' })}
    </Typography>
  )
}

/**
 * A round button with its word under it, as on a phone's call screen. The word is the button's name (aria-label). It is
 * filled while `on`. One whose word stays the same says it with aria-pressed (`pressed`); one whose word changes
 * ("Mute", then "Unmute") does not: "Unmute, pressed" would say the opposite.
 */
const RoundAction = ({ label, icon, pressed, on = pressed, tone, buttonRef, ...props }: Omit<ButtonBaseProps, 'children' | 'ref'> & { label: string; icon: ReactNode; pressed?: boolean; on?: boolean | undefined; tone?: CallButtonTone; buttonRef?: Ref<HTMLButtonElement> }) => (
  <Stack spacing={0.5} className="u-flex-items-center">
    <CallButton type="button" ref={buttonRef} {...(tone ? { tone } : {})} {...(on ? { on } : {})} aria-label={label} {...(pressed === undefined ? {} : { 'aria-pressed': pressed })} {...props}>
      {icon}
    </CallButton>
    <Typography variant="caption" aria-hidden="true" className="u-ta-center">
      {label}
    </Typography>
  </Stack>
)

/** Elapsed time of a connected call, as m:ss, refreshed every second; outside any live region, so never read aloud each second. */
const Timer = ({ since }: { since: Date }) => {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const s = Math.max(0, Math.floor((now - since.getTime()) / 1000))
  return (
    <Typography variant="body2" color="textSecondary" component="span">
      {Math.floor(s / 60)}:{String(s % 60).padStart(2, '0')}
    </Typography>
  )
}

const Incoming = ({ call, compact, keepFocus, aloud }: { call: SoftCall; compact: boolean; keepFocus: () => void; aloud: HTMLElement | null }) => {
  const { t } = useT()
  const colleague = useFarEnd(call)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!busy) keepFocus()
  }, [busy, keepFocus])
  const [error, setError] = useState<string | null>(null)
  const act = (fn: () => Promise<void>) => () => {
    void (async () => {
      setBusy(true)
      setError(null)
      try {
        await fn()
      } catch (err) {
        // The caller gave up, or another window answered first: the banner goes when the call does; say why meanwhile.
        setError(describeCallError(err, t))
      } finally {
        setBusy(false)
      }
    })()
  }
  // Not a dialog (roast of #40): nothing traps the focus, the person keeps typing where they were, and the call in
  // progress keeps its controls while a second one rings. A screen reader hears of it from the region `aloud`.
  const title = t('call.incoming', { who: who(call, t, colleague) })
  const group = useGroupLine(call)
  return (
    <CallSection aria-labelledby={`call-${call.id}`} data-testid="incoming-call">
      {/* The types of react-dom bring their own version of React's. The group, told a moment later, is a line of its own:
          the caller is not read out twice. */}
      {aloud ? (createPortal(<><p>{title}</p>{group ? <p>{group}</p> : null}</>, aloud) as ReactNode) : null}
      <Party call={call} colleague={colleague} title={title} compact={compact}>
        <Badge aria-hidden="true">{t('call.stateIncoming')}</Badge>
      </Party>
      <Stack direction="row" spacing={8} className="u-flex-justify-center">
        <RoundAction label={t('call.reject')} icon={<CallEndIcon />} tone="hangup" onClick={act(() => call.reject())} disabled={busy} />
        <RoundAction label={t('call.answer')} icon={<SvgIcon component={Telephone} inheritViewBox />} tone="answer" onClick={act(() => call.answer())} disabled={busy} />
      </Stack>
      {error ? (
        <Alert severity="error" role="alert" className="u-mt-1">
          {error}
        </Alert>
      ) : null}
    </CallSection>
  )
}

/** A click made with the keyboard: what it opens takes the focus. After a tap, a field would open the keyboard of the phone. */
const byKeyboard = (e: MouseEvent) => e.detail === 0

/** The key is prevented: the call screen would get smaller on the same Escape. */
const closeOnEscape = (e: KeyboardEvent<HTMLElement>, close: () => void) => {
  if (e.key !== 'Escape' || e.defaultPrevented) return
  e.preventDefault()
  close()
}

/** How often the participants of a conference are read again (the Gateway's reads are limited to 60 a minute). */
export const PARTICIPANTS_EVERY_MS = 5_000
/** Reads after which a panel that never finds its own call in the room takes whoever is there as there before it. */
const OWN_CALL_READS = 3

/**
 * Whom to add to a conference (step 8b): typed once, then called by the room. `run` makes the conference first when
 * the call is not one yet. The form closes as soon as it is sent: the call shows the progress, the panel any error.
 */
const AddParticipantForm = ({ id, run, onClose, onError, making, autoFocus }: { id: string; run: (number: string) => Promise<void>; onClose: () => void; onError: (message: string | null) => void; making: boolean; autoFocus: boolean }) => {
  const { t } = useT()
  const [target, setTarget] = useState('')
  const dialable = toDialTarget(target)
  const submit = (e: SyntheticEvent) => {
    e.preventDefault()
    if (!dialable) return
    onError(null)
    onClose()
    run(dialable).catch((err: unknown) => onError(describeConferenceError(err, t, { making, who: formatNumber(dialable) })))
  }
  return (
    <form id={id} onSubmit={submit} onKeyDown={e => closeOnEscape(e, onClose)} data-testid="add-participant-form">
      <TextField autoFocus={autoFocus} id={`${id}-target`} label={t('call.addParticipantTarget')} type="tel" fullWidth className="u-mb-1" slotProps={{ htmlInput: { inputMode: 'tel', autoComplete: 'off' } }} value={target} onChange={e => setTarget(e.target.value)} />
      <Actions>
        <Button type="submit" disabled={!dialable}>
          {t('call.addParticipantSubmit')}
        </Button>
      </Actions>
    </form>
  )
}

/** A participant of a conference, as the room has them: their number (or name), for the person. */
const participantLabel = (p: ConferenceParticipant) => (p.number ? formatNumber(p.number) : (p.displayName ?? p.id))

/**
 * Who a conference's panel takes as there before it: whoever came into the room no later than our own call (`you`)
 * and, for the window that made the conference, the parties it began with (`parties`), by the room's own clock
 * (`joinedAt`, never the browser's; a tie is there before). Anyone else came after, and is told, however late the
 * read comes, whatever the numbers shown (masked or hidden), on every participant's panel. `undefined` while our own
 * call is not in the room yet (read again); `null` without the room's clock.
 */
const thereBefore = (participants: ConferenceParticipant[], parties: readonly ConferenceParticipant[]): Set<string> | null | undefined => {
  const start = [...participants.filter(p => p.you), ...participants.filter(p => parties.some(q => q.id === p.id))]
  if (!start.some(p => p.you)) return undefined
  if (start.some(p => p.joinedAt === undefined)) return null
  const since = Math.max(...start.map(p => p.joinedAt!))
  return new Set(participants.filter(p => p.you || p.joinedAt === undefined || p.joinedAt <= since).map(p => p.id))
}

/**
 * A short chime when someone joins a conference (review 8b, n°2): the room plays none, and a participant nobody sees
 * coming must at least be heard. Nothing when the browser has no sound for the page (it says so elsewhere).
 */
const chime = () => {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctx) return
    const ctx = new Ctx()
    const tone = ctx.createOscillator()
    const gain = ctx.createGain()
    tone.frequency.value = 880
    gain.gain.value = 0.08
    tone.connect(gain).connect(ctx.destination)
    tone.start()
    tone.stop(ctx.currentTime + 0.15)
    tone.onended = () => void ctx.close().catch(() => undefined)
  } catch {
    // No sound: the notice is written all the same.
  }
}

/** What a conference's panel reads with (`call`, `parties`) and whom it tells (`onNotice`): the latest ones. */
type PanelInputs = { call?: string; parties: readonly ConferenceParticipant[]; onNotice: (message: string) => void }

/**
 * The participants of a conference, read again a few seconds after each answer, and at once after each action on one.
 * Every participant of the conference sees them (review 8b, n°2); the one who made it (`manage`) also mutes or
 * removes one. Each read names our own call (`call`, its SIP Call-ID), which the Gateway marks `you`. Who comes in or
 * leaves is told (`onNotice`, the panel's status region), all of a read in one message, with a chime for an arrival:
 * whoever came in after us is told at the first read too (thereBefore), a party the conference began with that left
 * before it too, and our own call never. Without the room's clock, or our own call not found in OWN_CALL_READS reads,
 * the first read is who was there. One read at a time (a slow read holds the next); an action reads again at once,
 * dropping the answer of the read before it. After an action whose button goes (a participant muted or removed), the
 * focus goes to the list, not to the top of the page.
 */
const Participants = ({ meetingId, manage, call, parties = [], onError, onNotice }: { meetingId: string; manage: boolean; call?: string; parties?: readonly ConferenceParticipant[]; onError: (message: string | null) => void; onNotice: (message: string) => void }) => {
  const { t } = useT()
  const { client, me } = useGateway()
  const [people, setPeople] = useState<ConferenceParticipant[] | null>(null)
  const [version, setVersion] = useState(0)
  const known = useRef<Map<string, string> | null>(null)
  const first = useRef<Map<string, string> | null>(null)
  const misses = useRef(0)
  const list = useRef<HTMLUListElement>(null)
  const acted = useRef(false)
  const inputs = useRef<PanelInputs>({ ...(call ? { call } : {}), parties, onNotice })
  useLayoutEffect(() => {
    inputs.current = { ...(call ? { call } : {}), parties, onNotice }
  })
  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const apply = (participants: ConferenceParticipant[]) => {
      const now = new Map(participants.map(p => [p.id, participantLabel(p)] as const))
      const ours = new Set(participants.filter(p => p.you).map(p => p.id))
      const { call: own, parties: began } = inputs.current
      first.current ??= now
      let before = known.current
      if (!before) {
        const ids = own ? thereBefore(participants, began) : null
        if (ids) {
          before = new Map([...now].filter(([id]) => ids.has(id)))
          // A party the conference began with, gone before this read: it left. Never ourselves: our own call is in
          // this read (`ids` says so), and what is told leaves ours out anyway.
          for (const p of began) if (!now.has(p.id)) before.set(p.id, participantLabel(p))
        } else if (ids === null || ++misses.current >= OWN_CALL_READS) before = first.current
        // Our own call not in the room yet: nothing fixed, the next read tells.
        else return
      }
      known.current = now
      const joined = [...now].filter(([id]) => !before.has(id) && !ours.has(id)).map(([, label]) => label)
      const left = [...before].filter(([id]) => !now.has(id) && !ours.has(id)).map(([, label]) => label)
      const told = [...joined.map(who => t('conference.joined', { who })), ...left.map(who => t('conference.left', { who }))]
      if (told.length) inputs.current.onNotice(told.join(' '))
      if (joined.length) chime()
    }
    const read = () => {
      const { call: own } = inputs.current
      client
        .getCallConference(meetingId, own ? { call: own } : {})
        .then(
          c => {
            // Gone, or read again since (an action): an older answer never takes the list back.
            if (cancelled) return
            apply(c.participants)
            setPeople(c.participants)
          },
          () => undefined
        )
        .finally(() => {
          if (!cancelled) timer = setTimeout(read, PARTICIPANTS_EVERY_MS)
        })
    }
    read()
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [client, meetingId, version, t])
  useEffect(() => {
    if (!acted.current) return
    acted.current = false
    if (!document.activeElement || document.activeElement === document.body) list.current?.focus()
  }, [people])
  const act = (fn: () => Promise<void>) => () => {
    void (async () => {
      onError(null)
      try {
        await fn()
      } catch (err) {
        onError(describeConferenceError(err, t))
      } finally {
        acted.current = true
        setVersion(v => v + 1)
      }
    })()
  }
  if (!people) return <Typography component="p" variant="body2" color="textSecondary">{t('conference.loading')}</Typography>
  const marked = people.some(p => p.you)
  return (
    <List ref={list} tabIndex={-1} aria-label={t('conference.participants')} data-testid="conference-participants">
      {people.map(p => {
        const label = participantLabel(p)
        // Ours as the Gateway marks it; by the number only when it marks none (another leg of the same extension is not us).
        const self = marked ? !!p.you : !!me?.extension && p.number === me.extension
        return (
          <ListItem key={p.id} divider data-testid="conference-participant">
            <span className="u-flex-grow-1">
              {label}
              {self ? ` ${t('conference.you')}` : ''}
              {p.muted ? (
                <>
                  {' '}
                  <Typography variant="body2" color="textSecondary" component="span">{t('conference.muted')}</Typography>
                </>
              ) : null}
            </span>
            {manage && !self ? (
              <Actions>
                {!p.muted ? (
                  <Button type="button" variant="outlined" aria-label={t('conference.muteWho', { who: label })} onClick={act(() => client.muteParticipant(meetingId, p.id))}>
                    {t('conference.mute')}
                  </Button>
                ) : null}
                <Button type="button" variant="outlined" aria-label={t('conference.removeWho', { who: label })} onClick={act(() => client.removeParticipant(meetingId, p.id))}>
                  {t('conference.remove')}
                </Button>
              </Actions>
            ) : null}
          </ListItem>
        )
      })}
    </List>
  )
}

/**
 * A question asked in place (« Terminer pour tous », leaving a conference one made: review 8b, n°7 and n°11): the focus
 * goes to it when it opens, and back to the button that opened it when it is answered "no".
 */
const Confirm = ({ id, question, children, alert = false }: { id: string; question: string; children: ReactNode; alert?: boolean }) => {
  const text = useRef<HTMLParagraphElement>(null)
  useEffect(() => text.current?.focus(), [])
  return (
    <Card variant="outlined" className="u-mb-1" role="group" aria-labelledby={id} data-testid="conference-confirm">
      <CardContent>
        <Typography id={id} ref={text} component="p" tabIndex={-1} className="u-mb-1" {...(alert ? { role: 'alert' } : {})}>
          {question}
        </Typography>
        <Actions>{children}</Actions>
      </CardContent>
    </Card>
  )
}

/**
 * A call of a conference (step 8b). Everyone in it sees who is there (the room its SIP server named: `conferenceRoom`,
 * or the one this window made); the window that made it (`conferenceOf`) also adds more, removes or mutes one, and
 * ends it for everyone; anyone else mutes their microphone or leaves. Leaving is hanging up one's own call: the others
 * go on. The one who made it is asked first (the others go on at their name), and ending it for all asks too. When the
 * conference shows in place of the call (the call panel changed under the person), the focus goes to its title.
 */
const ConferenceCall = ({ call, tones, onError, onNotice }: { call: SoftCall; tones: string; onError: (message: string | null) => void; onNotice: (message: string) => void }) => {
  const { t } = useT()
  const phone = usePhone()
  const { client } = useGateway()
  const [adding, setAdding] = useState(false)
  const [typing, setTyping] = useState(false)
  const [asking, setAsking] = useState<'leave' | 'end' | null>(null)
  const addButton = useRef<HTMLButtonElement>(null)
  const leaveButton = useRef<HTMLButtonElement>(null)
  const endButton = useRef<HTMLButtonElement>(null)
  const title = useRef<HTMLParagraphElement>(null)
  const mine = !!call.conferenceOf
  const meetingId = call.conferenceOf ? phone.rooms[call.conferenceOf] : call.conferenceRoom
  // Who the conference this window made began with (POST /calls/:id/conference): no news to it.
  const began = call.conferenceOf ? phone.parties[call.conferenceOf] : undefined
  const waitingFor = call.conferenceOf ? phone.awaiting[call.conferenceOf] : undefined
  // « Passer en visio » (step 8d): offered to the one who made the conference when Meet is there (read when it opens), not
  // while a call with the operator waits for their word, nor while a passage goes on. The passage is the Gateway's record:
  // read when the panel opens (a reloaded page finds it), and again while it runs.
  const [visioOffered, setVisioOffered] = useState(false)
  const [visio, setVisio] = useState<CallVisio | null>(null)
  const [stays, setStays] = useState<string[]>([])
  const [openingVisio, setOpeningVisio] = useState(false)
  useEffect(() => {
    if (!mine || !meetingId) return
    let cancelled = false
    client.getCapabilities().then(caps => !cancelled && setVisioOffered(caps.conference?.visio === true), () => undefined)
    client.getVisio(meetingId).then(v => !cancelled && setVisio(v), () => undefined)
    return () => {
      cancelled = true
    }
  }, [client, mine, meetingId])
  const running = visio?.state === 'running'
  useEffect(() => {
    if (!running || !meetingId) return
    let cancelled = false
    const timer = setInterval(() => void client.getVisio(meetingId).then(v => !cancelled && setVisio(v), () => undefined), 2_000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [client, running, meetingId])
  const goVisio = () => {
    // A tab the click itself opens (a popup blocker lets it), pointed at Meet's room once it is made; the page that opened
    // it is out of its reach.
    const tab = window.open('about:blank', '_blank')
    if (tab) tab.opener = null
    setOpeningVisio(true)
    void (async () => {
      onError(null)
      try {
        const passage = await client.startVisio(meetingId!)
        if (!passage.url) throw Object.assign(new Error('no link'), { code: 'VISIO_UNAVAILABLE' })
        if (tab) tab.location.href = passage.url
        onNotice(t('conference.visioOpened'))
        setVisio(passage)
      } catch (err) {
        tab?.close()
        onError(describeConferenceError(err, t))
      } finally {
        setOpeningVisio(false)
      }
    })()
  }
  const called = visio?.people.filter(p => p.status === 'called').map(p => formatNumber(p.number)) ?? []
  const failed = visio?.people.filter(p => p.status === 'failed').map(p => formatNumber(p.number)) ?? []
  const asksLeave = !!visio && (visio.state === 'done' || visio.state === 'halted') && (called.length > 0 || failed.length > 0)
  const visioGoing = !!visio && visio.state !== 'left'
  const visioHelp = waitingFor ? t('conference.errorVisioAwaiting') : visioGoing ? t('conference.visioGoing') : null
  // One decision at a time: the two buttons are off while a request is out (no double send, no crossing).
  const [deciding, setDeciding] = useState(false)
  const decide = (fn: () => Promise<void>) => () => {
    setDeciding(true)
    void (async () => {
      onError(null)
      try {
        await fn()
      } catch (err) {
        onError(describeConferenceError(err, t))
      } finally {
        setDeciding(false)
      }
    })()
  }
  // The question goes (confirmed, or given up): the focus comes back to the conference, not to the page.
  const wasWaiting = useRef(false)
  useEffect(() => {
    if (wasWaiting.current && !waitingFor) title.current?.focus()
    wasWaiting.current = !!waitingFor
  }, [waitingFor])
  const inviting = mine && meetingId ? (phone.inviting[meetingId] ?? []) : []
  const connected = call.state === 'connected' || call.state === 'held'
  useEffect(() => {
    if (!document.activeElement || document.activeElement === document.body) title.current?.focus()
  }, [])
  const guard = (fn: () => Promise<void> | void) => () => {
    void (async () => {
      onError(null)
      try {
        await fn()
      } catch (err) {
        onError(describeConferenceError(err, t))
      }
    })()
  }
  const closeAdd = () => {
    setAdding(false)
    addButton.current?.focus()
  }
  const closeAsk = () => {
    const back = asking === 'end' ? endButton : leaveButton
    setAsking(null)
    back.current?.focus()
  }
  const endForAll = guard(async () => {
    setAsking(null)
    if (meetingId) await client.endCallConference(meetingId)
  })
  return (
    <CallSection aria-labelledby={`call-${call.id}`} data-testid="conference">
      <Typography id={`call-${call.id}`} ref={title} component="p" tabIndex={-1} className="u-fw-bold u-mb-1" data-testid="call-title" style={WRAP}>
        {mine ? t('conference.title') : t('conference.titleWith', { who: who(call, t) })}
      </Typography>
      {connected && call.connectedAt ? <div className="u-mb-half"><Timer since={call.connectedAt} /></div> : null}
      {mine && !meetingId ? <Badge>{t('conference.starting')}</Badge> : null}
      {inviting.map(n => (
        <Badge key={n}>
          {t('conference.inviting', { who: formatNumber(n) })}
        </Badge>
      ))}
      {tones ? <Badge>{t('call.tonesReceived', { tones })}</Badge> : null}
      {waitingFor ? (
        // The call with the operator is kept, quiet, until the person says they hear their correspondent in the room (step
        // 8c, ADR 0025): a mailbox of the operator may have answered the number called again. The number shown is the one called.
        <Confirm id={`wait-${call.id}`} alert question={t('conference.awaiting', { who: formatNumber(waitingFor) })}>
          <Button type="button" disabled={deciding} onClick={decide(() => phone.confirmConference(call.conferenceOf!))}>
            {t('conference.confirm')}
          </Button>
          <Button type="button" variant="outlined" disabled={deciding} onClick={decide(() => phone.cancelAwaiting(call.conferenceOf!))}>
            {t('conference.giveUp')}
          </Button>
        </Confirm>
      ) : null}
      {running ? (
        <Badge role="status" data-testid="visio-running">
          {t('conference.visioRunning')}
        </Badge>
      ) : null}
      {asksLeave ? (
        <Confirm id={`visio-${call.id}`} alert question={[visio.state === 'halted' ? t('conference.visioHalted') : '', called.length ? t('conference.visioAwaiting', { who: called.join(', ') }) : '', failed.length ? t('conference.visioFailed', { who: failed.join(', ') }) : ''].filter(Boolean).join(' ')}>
          {stays.length ? <Badge>{t('conference.visioRemaining', { who: stays.join(', ') })}</Badge> : null}
          <Button
            type="button"
           
            disabled={deciding}
            onClick={decide(async () => {
              const left = await client.leaveVisio(meetingId!)
              setStays(left?.remaining ?? [])
              if (left?.left !== false) setVisio(null)
            })}
          >
            {t('conference.visioLeave')}
          </Button>
        </Confirm>
      ) : null}
      {meetingId ? <Participants key={meetingId} meetingId={meetingId} manage={mine} {...(call.sipCallId ? { call: call.sipCallId } : {})} {...(began ? { parties: began } : {})} onError={onError} onNotice={onNotice} /> : null}
      <Actions>
        {connected ? (
          <Button type="button" variant={call.muted ? 'contained' : 'outlined'} onClick={guard(() => call.setMuted(!call.muted))}>
            {call.muted ? t('call.unmute') : t('call.mute')}
          </Button>
        ) : null}
        {mine && meetingId ? (
          <Button ref={addButton} type="button" variant={adding ? 'contained' : 'outlined'} aria-pressed={adding} aria-controls={adding ? `add-${call.id}` : undefined} disabled={!!waitingFor || visioGoing} onClick={e => (adding ? closeAdd() : (setTyping(byKeyboard(e)), setAdding(true)))}>
            {t('call.addParticipant')}
          </Button>
        ) : null}
        <Button ref={leaveButton} type="button" variant="outlined" color="error" aria-expanded={mine && meetingId ? asking === 'leave' : undefined} onClick={mine && meetingId ? () => setAsking('leave') : guard(() => call.hangup())}>
          {t('conference.leave')}
        </Button>
        {mine && meetingId && visioOffered ? (
          <Button type="button" variant="outlined" disabled={!!waitingFor || openingVisio || visioGoing} aria-describedby={visioHelp ? `visio-help-${call.id}` : undefined} onClick={goVisio}>
            {t('conference.visio')}
          </Button>
        ) : null}
        {mine && meetingId ? (
          <Button ref={endButton} type="button" variant="outlined" color="error" aria-expanded={asking === 'end'} onClick={() => setAsking('end')}>
            {t('conference.end')}
          </Button>
        ) : null}
      </Actions>
      {visioHelp && visioOffered ? (
        <Badge id={`visio-help-${call.id}`}>
          {visioHelp}
        </Badge>
      ) : null}
      {asking === 'leave' ? (
        <Confirm id={`ask-${call.id}`} question={t('conference.leaveConfirm')}>
          <Button type="button" variant="outlined" color="error" onClick={endForAll}>
            {t('conference.end')}
          </Button>
          <Button type="button" variant="outlined" onClick={guard(() => call.hangup())}>
            {t('conference.leaveOnly')}
          </Button>
          <Button type="button" variant="outlined" onClick={closeAsk}>
            {t('conference.cancel')}
          </Button>
        </Confirm>
      ) : null}
      {asking === 'end' ? (
        <Confirm id={`ask-${call.id}`} question={t('conference.endConfirm')}>
          <Button type="button" variant="outlined" color="error" onClick={endForAll}>
            {t('conference.endConfirmYes')}
          </Button>
          <Button type="button" variant="outlined" onClick={closeAsk}>
            {t('conference.cancel')}
          </Button>
        </Confirm>
      ) : null}
      {adding && mine && meetingId ? <AddParticipantForm id={`add-${call.id}`} making={false} autoFocus={typing} run={n => phone.inviteToConference(meetingId, n)} onClose={closeAdd} onError={onError} /> : null}
    </CallSection>
  )
}

/** Where to send the person: a number, or someone found by name, then transferred at once or called first (consultation). */
const TransferForm = ({ call, onClose, onError, autoFocus }: { call: SoftCall; onClose: () => void; onError: (message: string | null) => void; autoFocus: boolean }) => {
  const { t } = useT()
  const phone = usePhone()
  const [target, setTarget] = useState('')
  const [chosen, setChosen] = useState('')
  const [busy, setBusy] = useState(false)
  const { form, field, search, searchable, searching, toFirstFound, onEscape } = usePeopleField(target, () => setTarget(''))
  const dialable = searching ? null : toDialTarget(target)
  const run = (fn: (target: string) => Promise<unknown>) => (e: SyntheticEvent) => {
    e.preventDefault()
    if (!dialable) return
    void (async () => {
      setBusy(true)
      onError(null)
      try {
        await fn(dialable)
        onClose()
      } catch (err) {
        onError(describeCallError(err, t))
      } finally {
        setBusy(false)
      }
    })()
  }
  // The people found push the two ways to transfer out of the window on a low screen.
  const { length: found } = search.people
  useEffect(() => {
    if (found) form.current?.scrollIntoView({ block: 'nearest' })
  }, [found, form])
  // On the key: a browser submits no form whose submit button is disabled, as it is during a search.
  const onEnter = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Enter' || !searching) return
    e.preventDefault()
    toFirstFound()
  }
  // A first Escape empties the search, the next one closes the form.
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    onEscape(e)
    closeOnEscape(e, onClose)
  }
  return (
    <form ref={form} tabIndex={-1} id={`transfer-form-${call.id}`} onSubmit={run(to => call.transfer(to))} onKeyDown={onKeyDown} data-testid="transfer-form">
      <TextField
        autoFocus={autoFocus}
        id={`transfer-${call.id}`}
        inputRef={field}
        label={t(searchable ? 'call.transferWho' : 'call.transferTarget')}
        type={searchable ? 'text' : 'tel'}
        fullWidth
        className="u-mb-1"
        slotProps={{ htmlInput: { inputMode: searchable ? 'text' : 'tel', autoComplete: 'off', ...(searchable ? { maxLength: 100 } : {}) } }}
        value={target}
        helperText={chosen}
        onChange={e => {
          setTarget(e.target.value)
          setChosen('')
        }}
        onKeyDown={onEnter}
        disabled={busy}
      />
      {searching ? (
        <PeopleResults
          {...search}
          disabled={busy}
          action="choose"
          onPick={(extension, who) => {
            setTarget(extension)
            setChosen(who)
            // The row that had the focus goes. Not to the field: a touch screen would open its keyboard.
            form.current?.focus()
          }}
        />
      ) : null}
      <Actions>
        <Button type="submit" disabled={busy || !dialable}>
          {t('call.transferBlind')}
        </Button>
        <Button type="button" variant="outlined" disabled={busy || !dialable} onClick={run(to => phone.call(to))}>
          {t('call.transferConsult')}
        </Button>
      </Actions>
    </form>
  )
}

/**
 * A call of ours that is not ringing in. A consultation (placed during `original`, which waits on hold) offers to
 * hand `original` over to the person it is with, or to drop it and go back. Errors go to the panel, under every
 * call: the one that ends (a consultation hung up) does not take the explanation with it. The call that `waits` for a
 * consultation has no control of its own: the consultation ends it (transfer) or takes it back.
 */
const Active = ({ call, tones, original, hasOther, waits, compact, onError }: { call: SoftCall; tones: string; original?: SoftCall; hasOther: boolean; waits: boolean; compact: boolean; onError: (message: string | null) => void }) => {
  const { t } = useT()
  const phone = usePhone()
  const [keypad, setKeypad] = useState(false)
  const [transfer, setTransfer] = useState(false)
  const [adding, setAdding] = useState(false)
  const [sent, setSent] = useState('')
  const [typing, setTyping] = useState(false)
  const keypadButton = useRef<HTMLButtonElement>(null)
  const transferButton = useRef<HTMLButtonElement>(null)
  const addButton = useRef<HTMLButtonElement>(null)
  const connected = call.state === 'connected' || call.state === 'held'
  const guard = (fn: () => Promise<void> | void) => () => {
    void (async () => {
      onError(null)
      try {
        await fn()
      } catch (err) {
        onError(describeCallError(err, t))
      }
    })()
  }
  // The form goes, the focus comes back to the button that opened it (not to the top of the page).
  const closeKeypad = () => {
    setKeypad(false)
    keypadButton.current?.focus()
  }
  const closeTransfer = () => {
    setTransfer(false)
    transferButton.current?.focus()
  }
  const closeAdd = () => {
    setAdding(false)
    addButton.current?.focus()
  }
  // A call a room places (step 8) is neither held nor transferred; a call between two people can become a
  // conference (step 8b), once nothing else is going on and both are on line: never a call either side holds (the
  // room would bring the other back unheld, review 8b, n°1). While it becomes one, the form stays (it says so), and
  // the call is neither held nor transferred (second review 8b, n°2).
  const room = !!call.room
  const canAdd = phone.conferenceAvailable && !room && !hasOther && !original && (call.conferencing || (call.state === 'connected' && !call.remoteHold))
  const colleague = useFarEnd(call)
  const originalColleague = useFarEnd(original)
  const title = call.transferring
    ? t('call.transferringWho', { who: who(call, t, colleague) })
    : !connected
      ? t('call.dialing', { who: who(call, t, colleague) })
      : call.state === 'held'
        ? t('call.held', { who: who(call, t, colleague) })
        : call.voicemail
          ? t('call.voicemailOf', { who: who(call, t, colleague) })
          : t('call.inProgress', { who: who(call, t, colleague) })
  const originalReady = original && (original.state === 'connected' || original.state === 'held')
  // While the transfer of the original is on its way, the consultation must stay: its dialog is what the far end
  // takes over (Replaces); hanging it up first would make the transfer fail.
  const busy = call.renegotiating || call.transferring || call.conferencing || (original?.transferring ?? false)
  const form = !connected || keypad ? null : transfer && !hasOther && !room ? 'transfer' : adding && canAdd ? 'add' : null
  const all = !keypad && !form
  return (
    <CallSection aria-labelledby={`call-${call.id}`} data-testid={original ? 'consultation' : undefined}>
      <Party call={call} colleague={colleague} title={title} live compact={compact || keypad || !!form}>
        {!connected ? <Badge aria-hidden="true">{t('call.stateDialing')}</Badge> : null}
        {call.state === 'held' ? <Badge aria-hidden="true">{t('call.stateHeld')}</Badge> : null}
        {call.voicemail ? <Badge aria-hidden="true">{t('nav.voicemail')}</Badge> : null}
        {call.transferring ? <Badge aria-hidden="true">{t('call.transferring')}</Badge> : null}
        {connected && call.connectedAt ? <Timer since={call.connectedAt} /> : null}
        {/* The line of the call on hold, just above, shows it. */}
        {original ? <Badge className="u-visuallyhidden">{t('call.consulting', { who: who(original, t, originalColleague) })}</Badge> : null}
        {call.remoteHold ? <Badge>{t('call.remoteHold')}</Badge> : null}
        {original?.transferring ? <Badge>{t('call.transferring')}</Badge> : null}
        {tones ? <Badge>{t('call.tonesReceived', { tones })}</Badge> : null}
      </Party>
      {original ? (
        <Stack direction="row" spacing={1} useFlexGap className="u-flex-wrap u-flex-justify-center u-mb-1">
          {originalReady && connected ? (
            <Button type="button" disabled={busy} style={WRAP} onClick={guard(() => original.transferTo(call))}>
              {t('call.transferComplete', { from: who(original, t, originalColleague), to: who(call, t, colleague) })}
            </Button>
          ) : null}
          {/* Hanging the consultation up is enough: the softphone takes the person on hold back by itself. */}
          <Button type="button" variant="outlined" disabled={busy} onClick={guard(() => call.hangup())}>
            {t('call.transferCancel')}
          </Button>
        </Stack>
      ) : null}
      {keypad && connected ? (
        <Appear>
        <div
          id={`dtmf-${call.id}`}
          onKeyDown={e => {
            // Enter held down on the button that opened the keypad goes on here, and would send tones.
            if (e.key === 'Enter' && e.repeat) e.preventDefault()
            closeOnEscape(e, closeKeypad)
          }}
        >
          <SmallKeypad className="u-mb-1" role="group" aria-label={t('call.keypad')}>
            {TONES.map((k, i) => (
              <KeypadKey key={k} type="button" autoFocus={typing && !i} onClick={guard(() => {
                call.sendDtmf(k)
                setSent(s => s + k)
              })} aria-label={t('call.sendTone', { tone: k })}>
                {k}
              </KeypadKey>
            ))}
          </SmallKeypad>
          {sent ? <Badge>{t('call.tonesSent', { tones: sent })}</Badge> : null}
        </div>
        </Appear>
      ) : null}
      {form ? (
        <Appear>
          {/* The focus is taken once: a form comes back by itself after a hold, when the person may be typing elsewhere. */}
          <div onFocus={() => setTyping(false)}>
            {form === 'transfer' ? (
              <TransferForm call={call} autoFocus={typing} onClose={closeTransfer} onError={onError} />
            ) : (
              <AddParticipantForm id={`add-${call.id}`} making autoFocus={typing} run={n => phone.addParticipant(call, n)} onClose={closeAdd} onError={onError} />
            )}
          </div>
        </Appear>
      ) : null}
      {/* As on a phone, the keys and the forms take the place of the controls: what closes them and hanging up stay in sight. */}
      {waits ? null : <CallControls className="u-mb-1" wide={all && !canAdd}>
        {connected ? (
          <>
            {all ? <RoundAction label={call.muted ? t('call.unmute') : t('call.mute')} icon={call.muted ? <MicOffIcon /> : <MicIcon />} on={call.muted} onClick={guard(() => call.setMuted(!call.muted))} /> : null}
            {!form ? <RoundAction buttonRef={keypadButton} label={t('call.keypad')} icon={<DialpadIcon />} pressed={keypad} aria-controls={keypad ? `dtmf-${call.id}` : undefined} onClick={e => (keypad ? closeKeypad() : (setTyping(byKeyboard(e)), setKeypad(true)))} /> : null}
            {/* With two calls, hold and resume belong to the consultation (automatic): no switching between the two. */}
            {all && !room ? <RoundAction label={call.state === 'held' ? t('call.resume') : t('call.hold')} icon={<PauseIcon />} on={call.state === 'held'} disabled={busy || hasOther} onClick={guard(() => (call.state === 'held' ? call.resume() : call.hold()))} /> : null}
            {(all || form === 'transfer') && !hasOther && !room ? <RoundAction buttonRef={transferButton} label={t('call.transfer')} icon={<SvgIcon component={Exchange} inheritViewBox />} pressed={transfer} aria-controls={form === 'transfer' ? `transfer-form-${call.id}` : undefined} disabled={busy} onClick={e => (transfer ? closeTransfer() : (setTyping(byKeyboard(e)), setTransfer(true)))} /> : null}
            {(all || form === 'add') && canAdd ? <RoundAction buttonRef={addButton} label={t('call.addParticipant')} icon={<SvgIcon component={PersonAdd} inheritViewBox />} pressed={adding} aria-controls={form === 'add' ? `add-${call.id}` : undefined} disabled={busy} onClick={e => (adding ? closeAdd() : (setTyping(byKeyboard(e)), setAdding(true)))} /> : null}
          </>
        ) : null}
        {all ? <RowBreak /> : null}
        {/* Hanging up during a transfer of this call is allowed: the far end goes on to its new call without us. */}
        <RoundAction label={t('call.hangup')} icon={<CallEndIcon />} tone="hangup" disabled={original?.transferring ?? false} onClick={guard(() => call.hangup())} />
      </CallControls>}
    </CallSection>
  )
}

/**
 * Every call of the page, in a window over it: a ringing call, the controls of the calls in progress, how
 * the last call ended (even when another goes on: a consultation that failed says so), and the last error.
 */
/** How long a call takes to fade in (the theme's entering duration). */
const ENTER_MS = 225

export const CallPanel = () => {
  const { t } = useT()
  const { calls, lastEnded, tones } = usePhone()
  const [error, setError] = useState<string | null>(null)
  const [aloud, setAloud] = useState<HTMLElement | null>(null)
  const alert = useRef<HTMLDivElement>(null)
  const status = useRef<HTMLDivElement>(null)
  const { region, keepFocus } = useCallFocus(calls.length > 0)
  // The window scrolls when it is full: what is said under the calls would be out of sight.
  useEffect(() => {
    if (error) alert.current?.scrollIntoView?.({ block: 'nearest' })
  }, [error])
  useEffect(() => {
    if (lastEnded && calls.length) status.current?.scrollIntoView?.({ block: 'nearest' })
  }, [lastEnded, calls.length])
  // Who came into or left a conference (review 8b, n°2 and n°11): written in a region always there, so it is read out.
  // Shown while the conference call it came from goes on only: never read again at the next one (second review 8b, n°7).
  // Each message its own paragraph (`seq`): the same words again are read out again.
  const [notice, setNotice] = useState<{ callId: string; text: string; seq: number } | null>(null)
  const shownNotice = notice && calls.some(c => c.id === notice.callId && c.room === 'conference' && c.state !== 'ended') ? notice : null
  // A call answered at once (it takes the place of one of ours, or joins the conference we make) never rings here.
  const ringing = (c: SoftCall) => c.direction === 'inbound' && c.state === 'ringing' && !c.replacedCallId && !c.conferenceOf
  // The call that becomes a conference goes quiet, then ends: the conference shows in its place.
  const moved = new Set(calls.flatMap(c => (c.conferenceOf ? [c.conferenceOf] : c.room === 'conference' && c.replacedCallId ? [c.replacedCallId] : [])))
  // A ringing call asks for an answer: above the others.
  const shown = calls.filter(c => !moved.has(c.id)).sort((a, b) => Number(ringing(b)) - Number(ringing(a)))
  const ours = shown.filter(c => !ringing(c))
  return (
    <>
    {/* There before any call: a screen reader reads what changes in a region it knows, not one that comes with its words. */}
    <div ref={setAloud} aria-live="assertive" className="u-visuallyhidden" data-testid="ringing-aloud" />
    {calls.length || lastEnded ? (
    <CallWindow quiet={!shown.length} title={t('call.window')} labels={{ move: t('call.windowMove'), expand: t('call.windowExpand'), reduce: t('call.windowReduce') }}>
      <CallSections ref={region} tabIndex={-1} role="group" aria-label={t('call.window')} data-testid="calls">
      {shown.map(call => {
        if (ringing(call)) return <Incoming key={call.id} call={call} compact={shown.length > 1} keepFocus={keepFocus} aloud={aloud} />
        // A call shown fades in rather than pushing the page down at once (it goes at once: hanging up is immediate).
        if (call.room === 'conference')
          return (
            <Appear key={call.id} ms={ENTER_MS}>
              <div>
                <ConferenceCall call={call} tones={tones[call.id] ?? ''} onError={setError} onNotice={text => setNotice(n => ({ callId: call.id, text, seq: (n?.seq ?? 0) + 1 }))} />
              </div>
            </Appear>
          )
        const original = call.consultationOf ? ours.find(c => c.id === call.consultationOf) : undefined
        return (
          <Appear key={call.id} ms={ENTER_MS}>
            <div>
              <Active call={call} tones={tones[call.id] ?? ''} hasOther={ours.length > 1} waits={call.state === 'held' && ours.some(c => c.consultationOf === call.id)} compact={shown.length > 1} onError={setError} {...(original ? { original } : {})} />
            </div>
          </Appear>
        )
      })}
      <div ref={status} role="status" data-testid="call-status">
        {lastEnded ? (
          <Appear>
            <div>
              <Ended call={lastEnded} />
            </div>
          </Appear>
        ) : null}
        {shownNotice ? (
          <Badge key={shownNotice.seq}>
            {shownNotice.text}
          </Badge>
        ) : null}
      </div>
      {error && calls.length ? (
        <Alert ref={alert} severity="error" role="alert">
          {error}
        </Alert>
      ) : null}
      </CallSections>
    </CallWindow>
    ) : null}
    </>
  )
}
