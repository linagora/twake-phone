import { Eye, Gear, History, Shield, Sound, Telephone } from '@linagora/twake-icons'
import { Container, Nav, NavIcon, NavItem, NavText, Sidebar, useBreakpoints } from '@linagora/twake-mui'
import { useEffect, useMemo, useRef } from 'react'
import { Outlet, useLocation, useNavigate } from 'react-router-dom'
import { adminSectionOf } from '../admin/sections.js'
import { useAuth } from '../auth/AuthProvider.js'
import { useGateway } from '../gateway.js'
import type { Key } from '../i18n/index.js'
import { useT } from '../i18n/useT.js'
import { answerRingQueries, browserPush, calledFor, forgetPushAtSignOut, resyncPush, ringsHere, tellRinging } from '../push.js'
import { usePhone } from '../softphone.js'
import { useVoicemailTab } from '../voicemailTab.js'
import { AppFrame, FillContainer, FrameContent, FrameLayout, FrameMain } from '../ds/AppFrame/AppFrame.js'
import { NavRouteLink } from '../ds/NavRouteLink/NavRouteLink.js'
import { SkipLink } from '../ds/SkipLink/SkipLink.js'
import { CallPanel } from './CallPanel.js'
import { NewVersion } from './NewVersion.js'
import { TopBar } from './TopBar.js'

const LINKS: [string, Key, typeof Telephone][] = [
  ['/', 'nav.dialer', Telephone],
  ['/recents', 'nav.recents', History],
  ['/voicemail', 'nav.voicemail', Sound],
  ['/supervision', 'nav.supervision', Eye],
  ['/settings', 'nav.settings', Gear],
  ['/admin', 'nav.admin', Shield]
]
/** What the bottom bar of a small screen shows of the long names: up to six links are side by side there. */
const SHORT: Partial<Record<Key, Key>> = { 'nav.voicemail': 'nav.voicemailShort', 'nav.admin': 'nav.adminShort' }

export const Layout = () => {
  const { t } = useT()
  const { signOut } = useAuth()
  const { me, client, onConnected, onEvent } = useGateway()
  const phone = usePhone()
  const { isDesktop } = useBreakpoints()
  const push = useMemo(() => browserPush(), [])
  const navigate = useNavigate()
  // The mailbox (step 11a) shows only where the platform has one for this person (capability `voicemail`), with the
  // number of messages not listened to, said in the link's name.
  const voicemail = useVoicemailTab(client, me?.extension, onConnected, onEvent)
  // The administration link shows only to administrators; the Gateway refuses the others anyway.
  // The supervision (step 11d) shows to supervisors, whom the Gateway says in /me (and refuses the others anyway).
  const links = LINKS.filter(([to]) => (to !== '/admin' || me?.features?.admin) && (to !== '/supervision' || me?.features?.supervision) && (to !== '/voicemail' || (voicemail.on && me?.extension)))
  const location = useLocation()
  const { pathname, search } = location
  const keepFocus = (location.state as { keepFocus?: boolean } | null)?.keepFocus === true
  // Opened by the notification of a call: signed in, the softphone registers and the call rings here. The address
  // keeps no trace of it (a reload is no reason to do anything about that call).
  useEffect(() => {
    if (calledFor(search) !== null) void navigate(pathname, { replace: true })
  }, [search, pathname, navigate])
  // The subscription to notifications this person made on this browser, handed to the Gateway again at each start.
  useEffect(() => {
    if (me?.extension) resyncPush(client, push, me.id).catch(() => undefined)
  }, [client, push, me?.id, me?.extension])
  // The service worker asks the windows on screen before it shows the notification of a call: this one rings it
  // (registered), or may (its softphone on its way back: a quiet notification meanwhile).
  const phoneState = useRef(phone.state)
  // eslint-disable-next-line react-hooks/refs -- the latest value, read by an effect without restarting it
  phoneState.current = phone.state
  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.serviceWorker) return
    return answerRingQueries(navigator.serviceWorker, () => ringsHere(phoneState.current, document.visibilityState))
  }, [])
  // The calls this window rings: the quiet notification the service worker showed for one of them goes.
  const ringing = phone.calls
    .filter(c => c.direction === 'inbound' && c.state === 'ringing')
    .map(c => c.id)
    .join('\n')
  useEffect(() => {
    if (!ringing || typeof navigator === 'undefined' || !navigator.serviceWorker) return
    navigator.serviceWorker.ready.then(r => tellRinging(r.active, ringing.split('\n'))).catch(() => undefined)
  }, [ringing])
  const signOutHere = async () => {
    await phone.shutdown()
    // The next person on this browser does not get this one's calls.
    if (me) await forgetPushAtSignOut(client, push, me.id)
    await signOut()
  }
  const firstRender = useRef(true)
  // A route change in a SPA is a page change for assistive tech: the title says where we are, the focus follows (RGAA 8.5, 12.7).
  useEffect(() => {
    const current = LINKS.find(([to]) => (to === '/' ? pathname === '/' : pathname.startsWith(to)))
    // A part of the administration (step 7) is named before it: "Trunks – Administration – TwakePhone".
    const section = adminSectionOf(pathname)
    const name = current ? t(current[1]) : null
    document.title = name ? `${section ? `${t(section)} – ` : ''}${name} – ${t('app.name')}` : t('app.name')
    const main = document.getElementById('main')
    if (firstRender.current) firstRender.current = false
    else if (main) {
      main.scrollTop = 0
      // Picked in a select with the arrow keys: the focus stays there, to go on to the next one.
      if (!keepFocus) main.focus()
    }
  }, [pathname, keepFocus, t])
  const home = pathname === '/'
  const PageContainer = home ? FillContainer : Container
  return (
    <AppFrame>
      <SkipLink href="#main">{t('app.skip')}</SkipLink>
      <TopBar onSignOut={() => void signOutHere()} />
      <CallPanel />
      <NewVersion />
      <FrameLayout withTopBar={false}>
        <Sidebar aria-label={t('nav.label')}>
          <Nav>
            {links.map(([to, key, icon]) => (
              <NavItem
                key={to}
                sx={theme => ({ [theme.breakpoints.down('sm')]: { mx: '1px', '& .MuiBadge-badge': { fontSize: 12 } } })}
                {...(to === '/voicemail' && voicemail.unread ? { badge: <span aria-hidden="true" data-testid="voicemail-unread">{voicemail.unread}</span> } : {})}
              >
                <NavRouteLink to={to} end={to === '/'} {...(to === '/voicemail' && voicemail.unread ? { 'aria-label': t(voicemail.unread === 1 ? 'nav.voicemailUnreadOne' : 'nav.voicemailUnread', { count: voicemail.unread }) } : { 'aria-label': t(key) })}>
                  <NavIcon icon={icon} />
                  <NavText>{t((!isDesktop && SHORT[key]) || key)}</NavText>
                </NavRouteLink>
              </NavItem>
            ))}
          </Nav>
        </Sidebar>
        <FrameMain>
          <FrameContent role={undefined} id="main" tabIndex={-1}>
            <PageContainer maxWidth={home ? false : 'md'} className="u-pv-1-half">
              <Outlet />
            </PageContainer>
          </FrameContent>
        </FrameMain>
      </FrameLayout>
    </AppFrame>
  )
}
