import { History } from '@linagora/twake-icons'
import { Alert, Empty, List, ListItem, ListItemButton, ListItemText, Tab, Tabs, Typography, useAlert } from '@linagora/twake-mui'
import { useEffect, useState } from 'react'
import { formatNumber, type HistoryItem } from '@twake/telephony-client'
import { forGroup } from '../callGroup.js'
import { useGateway } from '../gateway.js'
import type { Key } from '../i18n/index.js'
import { useT } from '../i18n/useT.js'
import { isOutage, Reloader } from '../reload.js'
import { Loading } from '../components/Loading.js'
import { PersonAvatar } from '../components/PersonAvatar.js'
import { CallAction, CopyAction } from '../components/RowActions.js'
import { CallMadeIcon, CallMissedIcon, CallReceivedIcon } from '../ds/CallIcons/CallIcons.js'
import { TwoActions } from '../ds/HoverActions/HoverActions.js'
import { RowAvatar } from '../ds/RowAvatar/RowAvatar.js'
import { useCallNumber } from '../useCallNumber.js'

/** How long the history waits for the event stream before it is read without it. */
const WITHOUT_STREAM_MS = 3_000

/**
 * Missed (the phone rang, nobody took it), declined (the user refused it), a conference (step 8b), a call a mailbox
 * took for the caller (step 11a), or simply in or out.
 */
const recentLabel = (it: HistoryItem, t: (key: Key) => string) =>
  it.missed
    ? t('recents.missed')
    : it.voicemail && it.direction === 'outbound'
      ? t('recents.voicemail')
    : it.direction === 'inbound' && it.state === 'rejected'
      ? t('recents.declined')
      : it.conference
        ? t('recents.conference')
        : it.direction === 'inbound'
          ? t('recents.inbound')
          : t('recents.outbound')

const directionIcon = (it: HistoryItem) => (it.missed ? CallMissedIcon : it.direction === 'inbound' ? CallReceivedIcon : CallMadeIcon)

/** The day a call belongs to, as a list of calls on a phone says it: today, yesterday, then the date. */
export const dayLabel = (iso: string, now: Date, lang: string, t: (key: Key) => string) => {
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((day(now) - day(new Date(iso))) / 86_400_000)
  // A call a few seconds ahead (clocks apart) is today too.
  return days <= 0 ? t('recents.today') : days === 1 ? t('recents.yesterday') : new Intl.DateTimeFormat(lang, { dateStyle: 'full' }).format(new Date(iso))
}

/** The calls, newest first, in runs of the same day (the list is already in that order). */
export const byDay = <I extends { startedAt: string }>(items: readonly I[], label: (iso: string) => string) => {
  const groups: { label: string; items: I[] }[] = []
  for (const it of items) {
    const l = label(it.startedAt)
    if (groups.at(-1)?.label === l) groups.at(-1)!.items.push(it)
    else groups.push({ label: l, items: [it] })
  }
  return groups
}

export const Recents = () => {
  const { t, lang } = useT()
  const { client, me, onEvent, onConnected } = useGateway()
  const [items, setItems] = useState<HistoryItem[] | null>(null)
  const [error, setError] = useState<'outage' | 'refused' | null>(null)
  const [filter, setFilter] = useState<'all' | 'missed'>('all')
  const { showAlert } = useAlert()
  const { call, can } = useCallNumber(text => text && showAlert({ message: text, severity: 'error' }))
  // Read when the event stream is established (at once when it already is: the ends told while it was closed were
  // not heard), each time one of the user's calls ends (the Gateway records it before telling), and after a few
  // seconds without a stream (the history reads without it). One read at a time; an outage is tried again.
  useEffect(() => {
    const reloader = new Reloader(
      () => client.getHistory({ limit: 50 }),
      page => {
        setItems(page.items)
        setError(null)
      },
      err => setError(isOutage(err) ? 'outage' : 'refused')
    )
    const fallback = setTimeout(() => reloader.request(), WITHOUT_STREAM_MS)
    const stopConnected = onConnected(() => {
      clearTimeout(fallback)
      reloader.request()
    })
    const stopEvents = onEvent(event => {
      if (event.type === 'call.ended' || event.type === 'call.failed') reloader.request()
    })
    return () => {
      clearTimeout(fallback)
      reloader.stop()
      stopConnected()
      stopEvents()
    }
  }, [client, onEvent, onConnected])

  const heading = (
    <Typography variant="h4" component="h1" className="u-mb-1">
      {t('recents.title')}
    </Typography>
  )
  if (error === 'refused' || (error && !items))
    return (
      <>
        {heading}
        <Alert severity="error" role="alert">
          {t('recents.error')}
        </Alert>
      </>
    )
  if (!items) return <>{heading}<Loading /></>
  const when = new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeStyle: 'short' })
  const hour = new Intl.DateTimeFormat(lang, { timeStyle: 'short' })
  const now = new Date()
  const shown = filter === 'missed' ? items.filter(it => it.missed) : items
  const calls = (
    <>
      {shown.length === 0 ? (
        <Empty icon={History} iconLook="tile" text={t(items.length ? 'recents.noMissed' : 'recents.empty')} />
      ) : (
        byDay(shown, iso => dayLabel(iso, now, lang, t)).map((group, g) => (
          <section key={group.label} aria-labelledby={`recents-day-${g}`}>
            <Typography variant="subtitle2" component="h2" color="textSecondary" id={`recents-day-${g}`} className="u-mt-1">
              {group.label}
            </Typography>
            <List data-testid="recents">
              {group.items.map(it => {
                // One's own conference: the room called oneself in it (its number is one's own).
                const mine = it.conference && it.remoteNumber === me?.extension
                const hidden = it.remoteNumber === 'anonymous'
                const number = mine ? t('recents.conferenceMine') : hidden ? t('call.hiddenNumber') : formatNumber(it.remoteNumber)
                const person = mine || hidden ? {} : { ...(it.remoteName ? { name: it.remoteName } : {}), ...(it.remoteEmail ? { email: it.remoteEmail } : {}), ...(it.remoteAvatarUrl ? { avatarUrl: it.remoteAvatarUrl } : {}) }
                const who = person.name ? `${person.name} (${number})` : number
                const label = recentLabel(it, t)
                const Direction = directionIcon(it)
                // Step 10b: a call the operator recorded, reconciled with ours, or that reached only it (the platform out);
                // forwarded there to the fallback number (second review 10b, n°4): missed here, taken there perhaps.
                const extras = [it.group ? forGroup(it.group, t) : null, it.sources?.includes('opensips') === false ? t('recents.operatorOnly') : it.sources && it.sources.length > 1 ? t('recents.reconciled') : null, it.forwardedToFallback ? t('recents.forwardedToFallback') : null].filter(Boolean)
                const callable = !mine && can(it.remoteNumber)
                const content = (
                  <>
                    <RowAvatar>
                      <PersonAvatar {...person} />
                    </RowAvatar>
                    <ListItemText
                      primary={<span data-testid="recent-number">{person.name ?? number}</span>}
                      ellipsis={false}
                      style={{ overflowWrap: 'anywhere' }}
                      secondary={
                        <>
                          <Direction aria-hidden="true" color={it.missed ? 'error' : 'action'} className="u-mr-half" style={{ fontSize: 16, verticalAlign: 'text-bottom' }} />
                          <Typography data-testid="recent-label" variant="body2" component="span" color={it.missed ? 'error' : 'textSecondary'} className={it.missed ? 'u-fw-bold' : undefined}>
                            {label}
                          </Typography>
                          {person.name ? (
                            <>
                              {' · '}
                              <span data-testid="recent-extension">{number}</span>
                            </>
                          ) : null}
                          {/* Forwarded there to the fallback number (second review 10b, n°4): missed here, taken there perhaps. */}
                          {extras.map(e => ` · ${e}`).join('')}
                        </>
                      }
                    />
                    <Typography variant="body2" color="textSecondary" component="time" noWrap dateTime={it.startedAt} className="u-ml-1 u-flex-shrink-0">
                      {hour.format(new Date(it.startedAt))}
                    </Typography>
                  </>
                )
                const actions = [!mine && !hidden ? <CopyAction key="copy" number={it.remoteNumber} label={t('actions.copyNumberWhen', { number, when: when.format(new Date(it.startedAt)) })} /> : null,
                  // The same phone as everywhere else (the row calls too); none for a hidden number or one's own conference.
                  callable ? <CallAction key="call" number={it.remoteNumber} label={t('actions.callNumberWhen', { number, when: when.format(new Date(it.startedAt)) })} /> : null].filter(Boolean)
                return (
                  // The actions follow the row in the flow (not over it): the time stays readable.
                  <ListItem key={it.id} divider disablePadding={callable} className="u-ph-0-s">
                    {callable ? (
                      // The row calls back, as on a phone; its name says who, what and when (the visible text says it in parts).
                      <ListItemButton className="u-ph-0-s" onClick={() => void call(it.remoteNumber)} aria-label={t('recents.callBack', { who, what: [label, ...extras].join(', '), when: when.format(new Date(it.startedAt)) })}>
                        {content}
                      </ListItemButton>
                    ) : (
                      content
                    )}
                    <TwoActions>{actions}</TwoActions>
                  </ListItem>
                )
              })}
            </List>
          </section>
        ))
      )}
    </>
  )
  return (
    <>
      {heading}
      {error ? (
        <Alert severity="warning" role="alert" className="u-mb-1">
          {t('error.outOfDate')}
        </Alert>
      ) : null}
      {items.length ? (
        <>
          <Tabs segmented value={filter} onChange={(_, v: 'all' | 'missed') => setFilter(v)} aria-label={t('recents.filter')} className="u-mb-1" style={{ width: 'fit-content' }}>
            <Tab value="all" label={t('recents.all')} id="recents-tab-all" aria-controls="recents-list" />
            <Tab value="missed" label={t('recents.missedFilter')} id="recents-tab-missed" aria-controls="recents-list" />
          </Tabs>
          <div id="recents-list" role="tabpanel" aria-labelledby={`recents-tab-${filter}`}>
            {calls}
          </div>
        </>
      ) : (
        calls
      )}
    </>
  )
}
