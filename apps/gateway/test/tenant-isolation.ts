import { outboundVersion } from '../src/outbound.js'
import type { SharedStore } from '../src/store/contract.js'
import type { PgStore, SYSTEM_METHODS } from '../src/store/pg.js'
import { type HistoryEntry, WEBHOOK_STATE_ROLE } from '../src/store/types.js'

export const [A, B] = ['org-a', 'org-b']

const AT = '2026-10-05T10:00:00.000Z'
const [BEFORE, AFTER] = ['2026-10-05T09:00:00.000Z', '2026-10-05T11:00:00.000Z']
const FUTURE = '2100-01-01T00:00:00.000Z'
const HOUR = 3_600_000
const QUOTA = { perSubscription: 2, perTenant: 2, windowMs: HOUR }
const LEASE = { role: 'transcripts', holder: 'gateway', generation: 1 }
const DIGIT = { shared: 1, [A]: 2, [B]: 3 }

/** `shared` names rows both organisations have; the name of an organisation, rows it alone has. */
export type Key = 'shared' | typeof A | typeof B

/** What `tenantId` keeps under `key`. An id that is unique in the deployment (`uid`) differs between organisations. */
export const rowsOf = (tenantId: string, key: Key) => {
  const n = DIGIT[key]!
  const uid = `${key}-of-${tenantId}`
  const uuid = (row: number) => `00000000-0000-4000-8000-000000000${DIGIT[tenantId as Key]}${n}${row}`
  const mark = `written by ${tenantId}`
  const [user, gone, call, remote, did] = [`user-${key}`, `gone-${key}`, `call-${key}`, `+3361234567${n}`, `+3319900010${n}`]
  const history = (over: Partial<HistoryEntry> = {}): HistoryEntry => ({
    tenantId, userId: user, callId: call, direction: 'inbound', remoteNumber: remote, startedAt: AT, endedAt: AT, durationSec: 60, state: 'ended', answered: true, ...over
  })
  const cdr = { id: `cdr-${key}`, line: 'line', direction: 'inbound' as const, calling: remote, called: did, startedAt: AT, durationSec: 60 }
  return {
    email: `person-${key}@example.org`,
    key, tenantId, uid, uuid, mark, user, gone, call, remote, did, history, cdr,
    goneNumber: `+3319900020${n}`,
    extension: `10${n}`,
    goneExtension: `20${n}`,
    mapping: { tenantId, userId: user, extension: `10${n}`, displayName: mark },
    presence: { tenantId, userId: user, status: 'busy' as const, since: AT, message: mark },
    conference: { tenantId, meetingId: uid, ownerUserId: user, pin: '1234', createdAt: AT },
    visio: { tenantId, oldRoom: uid, meetRoom: `meet-${uid}`, ownerUserId: user, slug: mark, state: 'running' as const, createdAt: AT },
    people: [{ key: 'p', number: remote, kind: 'number' as const }],
    push: { tenantId, userId: user, endpoint: `https://push.example.org/${uid}`, p256dh: mark, auth: mark, createdAt: AT },
    trunk: { tenantId, id: `trunk-${key}`, config: { name: mark, defaultNumber: `+3319900020${n}` } as never, passwordEnc: mark },
    didRange: { tenantId, id: `did-${key}`, trunkId: `trunk-${key}`, first: did, last: did, target: `10${n}` },
    site: { tenantId, id: `site-${key}`, name: mark, address: mark, trunkId: `trunk-${key}`, number: did, members: [user] },
    flow: { tenantId, number: `60${n}`, name: mark, kind: 'menu' as const, members: [], choices: { 1: mark } },
    alert: { tenantId, at: AT, alert: { kind: 'limit' as const, param: key } },
    subscription: { tenantId, id: uid, url: 'https://crm.example.org/in', events: ['call.missed' as const], description: mark, enabled: true, secretEnc: mark, failures: 0, createdAt: AT, updatedAt: AT },
    recording: { tenantId, id: uuid(1), extension: `10${n}`, userId: user, displayName: mark, callId: call, startedBy: user, startedAt: AT, state: 'ready' as const },
    supervision: { at: AT, actor: user, action: 'listen-recording' as const, extension: `10${n}`, recordingId: uuid(1) },
    transcript: { tenantId, holder: user, messageId: `message-${key}`, extension: `10${n}`, receivedAt: AT, status: 'pending' as const, notice: 'pending' as const },
    identity: { tenantId, userId: user }
  }
}
type Rows = ReturnType<typeof rowsOf>

const outbound = (tenantId: string) => ({ tenantId, policy: { defaultProfile: tenantId }, profiles: [{ id: tenantId, allowed: [] }], assignments: [{ userId: 'user-shared', profileId: tenantId }] })
const stateChange = (r: Rows, state: string) => ({ tenantId: r.tenantId, subject: `presence:${r.user}`, state, holder: LEASE.holder })
const missed = (r: Rows, id: string) => () => ({ id, type: 'call.missed' as const, body: r.mark, subjectUser: r.user })

export const seed = async (s: SharedStore, tenantId: string) => {
  await s.takeWebhookLease(LEASE.role, LEASE.holder, HOUR)
  await s.takeWebhookLease(WEBHOOK_STATE_ROLE, LEASE.holder, HOUR)
  await s.upsertProvider({ tenantId, type: 'opensips', config: { tenantId } })
  await s.upsertTenantIntegration({ tenantId, kind: 'operator', type: 'ovh', config: { tenantId }, secretsEnc: tenantId })
  await s.setOutbound(outbound(tenantId))
  await s.setWebhookDomains(tenantId, [`${tenantId}.example.org`])
  for (const key of ['shared', tenantId] as Key[]) {
    const r = rowsOf(tenantId, key)
    await s.upsertMapping({ ...r.mapping, userId: r.gone, extension: r.goneExtension })
    await s.addHistory(r.history({ userId: r.gone, callId: `gone-${key}` }))
    await s.deleteHistory(tenantId, r.gone, [r.goneNumber], { since: BEFORE })
    await s.deleteMapping(tenantId, r.gone)
    await s.upsertMapping(r.mapping)
    await s.addHistory(r.history())
    await s.addHistory(r.history({ callId: `settled-${key}` }))
    await s.addOperatorCdrs(tenantId, 'ovh', [r.cdr, { ...r.cdr, id: `forward-${key}`, forwarded: true }, { ...r.cdr, id: `settled-${key}` }])
    await s.settleOperatorCdrs(tenantId, 'ovh', [{ id: `settled-${key}`, outcome: 'matched', callId: `settled-${key}` }])
    await s.putOperatorState(tenantId, `cursor:${key}`, r.mark)
    await s.putOperatorState(tenantId, `member:${key}`, { email: r.email })
    await s.takeOperatorQuota(tenantId, key, HOUR, 9)
    await s.addTranscript(r.transcript, LEASE, 9)
    await s.addTranscript({ ...r.transcript, messageId: `done-${key}` }, LEASE, 9)
    await s.updateTranscript(tenantId, r.user, `done-${key}`, { status: 'done', text: r.mark, noticeEvent: r.uid }, LEASE)
    await s.setUserPresence(r.presence)
    await s.setUserPresence({ ...r.presence, userId: `late-${key}`, until: AT })
    await s.setSipSecret(tenantId, r.user, r.mark)
    await s.claimConference(r.conference)
    await s.claimVisio(r.visio, r.people)
    await s.savePushSubscription(r.push)
    await s.upsertTrunk(r.trunk)
    await s.upsertDid({ ...r.didRange, target: r.goneExtension })
    await s.upsertDid(r.didRange)
    // The number both organisations declare is confirmed for neither: a confirmation is one organisation's.
    await s.decideNumbers({ tenantId, first: r.did, last: r.did, decidedAt: AT, decidedBy: r.mark, ...(key === 'shared' ? { state: 'refused', reason: 'proof_needed' } : { state: 'confirmed' }) })
    await s.upsertSite(r.site)
    await s.upsertCallFlow(r.flow)
    await s.addAlert(r.alert)
    await s.addWebhookSubscription(r.subscription, 9)
    await s.enqueueWebhookDelivery(tenantId, r.uid, 'pending', 'test', r.mark, key === 'shared' ? undefined : AT, undefined, { ...QUOTA, perTenant: 9 })
    await s.setWebhookState(stateChange(r, 'busy'), () => null)
    await s.addRecording(r.recording)
    await s.addRecording({ ...r.recording, id: r.uuid(2), state: 'recording' })
    await s.addSupervisionLog(tenantId, r.supervision)
    await s.putTicket(r.uid, r.identity, HOUR)
  }
  // A person this organisation alone has, in a call and with a number only the other one has records of.
  const other = tenantId === A ? B : A
  await s.addHistory(rowsOf(tenantId, other).history({ userId: `user-${tenantId}`, callId: `settled-${other}` }))
  await s.enqueueWebhookEvent(tenantId, 'queued', 'call.missed', tenantId, BEFORE, { subjectUser: 'user-shared' })
  // Each subscription has some pending already: these are recorded failed.
  await s.enqueueWebhookEvent(tenantId, 'failed', 'call.missed', tenantId, AFTER, { subjectUser: 'user-shared', maxPending: 1 })
}

const failedDelivery = async (s: SharedStore, r: Rows) => (await s.listWebhookDeliveries(r.tenantId, r.uid, { status: 'failed' }))[0]?.id ?? 'none'

/** What a call is given: `r`, rows as A would write them; `of`, the rows whose keys it names, A's or B's. */
interface Call {
  s: SharedStore
  r: Rows
  of: Rows
  /** Marks a delivery as taken by a Gateway, with `claim`. */
  take(deliveryId: string, claim: string): Promise<unknown>
}
export type Calls = Record<string, (c: Call) => Promise<unknown>>

/** A call of each method made for one organisation, A. */
export const FOR_ONE = {
  upsertProvider: ({ s }) => s.upsertProvider({ tenantId: A, type: 'opensips', config: {} }),
  getTenantIntegration: ({ s }) => s.getTenantIntegration(A, 'operator'),
  upsertTenantIntegration: ({ s }) => s.upsertTenantIntegration({ tenantId: A, kind: 'operator', type: 'ovh', config: {}, secretsEnc: 'new' }),
  deleteTenantIntegration: ({ s }) => s.deleteTenantIntegration(A, 'operator'),
  getMappingByUser: ({ s, of }) => s.getMappingByUser(A, of.user),
  getMappingByExtension: ({ s, of }) => s.getMappingByExtension(A, of.extension),
  upsertMapping: ({ s, of }) => s.upsertMapping({ ...of.mapping, tenantId: A, extension: of.goneExtension }),
  listMappings: ({ s }) => s.listMappings(A),
  deleteMapping: async ({ s, of }) => [await s.deleteMapping(A, of.user), await s.deleteMapping(A, of.gone, { left: true })],
  applyMappings: ({ s, of }) => s.applyMappings(A, { remove: [{ userId: of.user }, { userId: of.gone, left: true }], write: [{ ...of.mapping, tenantId: A, extension: of.goneExtension }] }),
  addHistory: ({ s, r }) => s.addHistory(r.history({ callId: 'new' })),
  listHistory: ({ s, of }) => s.listHistory(A, of.user),
  deleteHistory: ({ s, of }) => s.deleteHistory(A, of.user, [of.did], { since: BEFORE }),
  historyErasedAt: ({ s, of }) => s.historyErasedAt(A, of.gone),
  numbersErasedAt: async ({ s, of }) => [...(await s.numbersErasedAt(A, [of.goneNumber]))],
  erasedCalls: ({ s }) => s.erasedCalls(A, BEFORE, AFTER),
  numberChangedAt: async ({ s, of }) => [await s.numberChangedAt(A, of.goneExtension, 'none'), await s.numberChangedAt(A, 'none', of.did)],
  numberChanged: ({ s, of }) => s.numberChanged(A, of.did),
  knownOperatorCdrs: ({ s, of }) => s.knownOperatorCdrs(A, 'ovh', [of.cdr.id]),
  addOperatorCdrs: ({ s, r }) => s.addOperatorCdrs(A, 'ovh', [r.cdr, { ...r.cdr, id: 'new' }]),
  pendingOperatorCdrs: ({ s }) => s.pendingOperatorCdrs(A, 'ovh', FUTURE, 9),
  historyNear: ({ s }) => s.historyNear(A, { direction: 'inbound', from: BEFORE, to: AFTER, limit: 9 }),
  operatorForwardsNear: ({ s }) => s.operatorForwardsNear(A, 'ovh', 'line', BEFORE, AFTER),
  settleOperatorCdrs: ({ s, r, of }) =>
    s.settleOperatorCdrs(A, 'ovh', [
      { id: of.cdr.id, outcome: 'matched', callId: of.call },
      // To a person who erased their history, in one organisation or the other.
      { id: `forward-${of.key === 'shared' ? 'shared' : A}`, outcome: 'orphan', entry: r.history({ userId: of.gone, callId: 'erased' }) },
      { id: `forward-${of.key}`, outcome: 'orphan', entry: r.history({ callId: 'orphan' }) }
    ]),
  operatorCdrStats: ({ s }) => s.operatorCdrStats(A, 'ovh', BEFORE),
  getOperatorState: ({ s, of }) => s.getOperatorState(A, `cursor:${of.key}`),
  listOperatorState: ({ s }) => s.listOperatorState(A, 'cursor:'),
  operatorStateWithEmail: ({ s, of }) => s.operatorStateWithEmail(A, of.email),
  putOperatorState: ({ s, of }) => s.putOperatorState(A, `cursor:${of.key}`, 'new'),
  deleteOperatorState: ({ s, of }) => s.deleteOperatorState(A, `cursor:${of.key}`),
  eraseLeft: ({ s, of }) => s.eraseLeft(A, of.user, { while: [], keep: [], mark: { key: `cursor:${of.key}`, value: 'erased' } }),
  takeOperatorQuota: ({ s, of }) => s.takeOperatorQuota(A, of.key, HOUR, 2),
  addTranscript: async ({ s, r, of }) => [await s.addTranscript({ ...r.transcript, messageId: 'new' }, LEASE, 3), await s.addTranscript({ ...of.transcript, tenantId: A }, LEASE, 9)],
  updateTranscript: ({ s, of }) => s.updateTranscript(A, of.user, of.transcript.messageId, { status: 'done', text: 'new' }, LEASE),
  deleteTranscript: ({ s, of }) => s.deleteTranscript(A, of.user, of.transcript.messageId, LEASE),
  eraseTranscripts: async ({ s, of }) => [await s.eraseTranscripts(A, { holder: of.user }, LEASE, true), await s.eraseTranscripts(A, { before: AFTER }, LEASE, false)],
  listTranscripts: ({ s, of }) => s.listTranscripts(A, of.user),
  dueTranscripts: async ({ s }) => [await s.dueTranscripts(A, 'transcribe', 9), await s.dueTranscripts(A, 'notice', 9)],
  staleTranscripts: ({ s }) => s.staleTranscripts(A, FUTURE),
  transcriptsChangedSince: ({ s }) => s.transcriptsChangedSince(A, BEFORE, 9),
  getUserPresence: ({ s, of }) => s.getUserPresence(A, of.user),
  setUserPresence: ({ s, of }) => s.setUserPresence({ ...of.presence, tenantId: A, message: 'new' }),
  deleteUserPresence: ({ s, of }) => s.deleteUserPresence(A, of.user),
  listUserPresences: ({ s }) => s.listUserPresences(A),
  getSipSecret: ({ s, of }) => s.getSipSecret(A, of.user),
  setSipSecret: ({ s, of }) => s.setSipSecret(A, of.user, 'new'),
  getConference: ({ s, of }) => s.getConference(of.uid, A),
  getVisio: ({ s, of }) => s.getVisio(of.uid, A),
  getVisioByMeetRoom: ({ s, of }) => s.getVisioByMeetRoom(of.visio.meetRoom, A),
  countConferences: async ({ s }) => [await s.countConferences(A), await s.countConferences(A, 'user-shared')],
  listConferences: ({ s, of }) => s.listConferences(A, of.user),
  listVisios: ({ s, of }) => s.listVisios(A, of.user),
  listPushSubscriptions: ({ s, of }) => s.listPushSubscriptions(A, of.user),
  listPushUsers: ({ s }) => s.listPushUsers(A),
  deletePushSubscription: ({ s, of }) => s.deletePushSubscription(A, of.user, of.push.endpoint),
  listTrunks: ({ s }) => s.listTrunks(A),
  upsertTrunk: ({ s, of }) => s.upsertTrunk({ ...of.trunk, tenantId: A, passwordEnc: 'new' }),
  upsertTrunks: ({ s, of }) => s.upsertTrunks([{ ...of.trunk, tenantId: A, passwordEnc: 'new' }]),
  deleteTrunk: ({ s, of }) => s.deleteTrunk(A, of.trunk.id),
  listDids: ({ s }) => s.listDids(A),
  upsertDid: ({ s, r, of }) => s.upsertDid({ ...r.didRange, id: of.didRange.id, first: of.did, last: of.did, target: '110' }),
  deleteDid: ({ s, of }) => s.deleteDid(A, of.didRange.id),
  listSites: ({ s }) => s.listSites(A),
  upsertSite: ({ s, r, of }) => s.upsertSite({ ...r.site, id: of.site.id, name: 'new', members: [of.user] }),
  deleteSite: ({ s, of }) => s.deleteSite(A, of.site.id),
  listCallFlows: ({ s }) => s.listCallFlows(A),
  upsertCallFlow: ({ s, of }) => s.upsertCallFlow({ ...of.flow, tenantId: A, name: 'new' }),
  deleteCallFlow: ({ s, of }) => s.deleteCallFlow(A, of.flow.number),
  getOutbound: ({ s }) => s.getOutbound(A),
  setOutbound: async ({ s }) => {
    const handed: unknown[] = []
    await s.setOutbound({ ...outbound(A), profiles: [] }, outboundVersion(outbound(A)), async rules => void handed.push(rules))
    return handed
  },
  holdOutbound: async ({ s }) => {
    let rules: unknown
    await s.holdOutbound(A, async kept => void (rules = kept))
    return rules
  },
  addAlert: ({ s, of }) => s.addAlert({ ...of.alert, tenantId: A }),
  listAlerts: ({ s }) => s.listAlerts(A),
  acknowledgeAlert: async ({ s, of }) => {
    const alert = (await s.listAlerts(of.tenantId, { param: of.alert.alert.param }))[0]
    return alert && s.acknowledgeAlert(A, alert.id, 'user', AFTER, alert.lastAt, alert.count)
  },
  addRecording: ({ s, r }) => s.addRecording({ ...r.recording, id: r.uuid(3) }),
  getRecording: ({ s, of }) => s.getRecording(A, of.recording.id),
  getRecordingUnderWay: ({ s, of }) => s.getRecordingUnderWay(A, of.call),
  listRecordingsUnderWay: ({ s }) => s.listRecordingsUnderWay(A),
  listRecordings: ({ s }) => s.listRecordings(A),
  updateRecording: ({ s, of }) => s.updateRecording(A, of.recording.id, ['ready'], { state: 'erasing' }),
  listRecordingsToErase: ({ s }) => s.listRecordingsToErase(AFTER, 9, A),
  eraseRecordingsOf: ({ s, of }) => s.eraseRecordingsOf(A, of.user),
  addSupervisionLog: ({ s, r }) => s.addSupervisionLog(A, r.supervision),
  listSupervisionLog: ({ s }) => s.listSupervisionLog(A),
  listWebhookSubscriptions: ({ s }) => s.listWebhookSubscriptions(A),
  getWebhookSubscription: ({ s, of }) => s.getWebhookSubscription(A, of.uid),
  addWebhookSubscription: ({ s, r }) => s.addWebhookSubscription({ ...r.subscription, id: 'new' }, 3),
  updateWebhookSubscription: ({ s, of }) => s.updateWebhookSubscription({ ...of.subscription, tenantId: A, enabled: false }),
  renewWebhookSecret: ({ s, of }) => s.renewWebhookSecret(A, of.uid, 'new', null, AFTER),
  pauseWebhookSubscription: ({ s, of }) => s.pauseWebhookSubscription(A, of.uid, AFTER),
  resumeWebhookSubscription: ({ s, of }) => s.resumeWebhookSubscription(A, of.uid),
  disableFailingWebhookSubscription: ({ s, of }) => s.disableFailingWebhookSubscription(A, of.uid, AFTER),
  deleteWebhookSubscription: ({ s, of }) => s.deleteWebhookSubscription(A, of.uid),
  getWebhookDomains: ({ s }) => s.getWebhookDomains(A),
  setWebhookDomains: ({ s }) => s.setWebhookDomains(A, ['new.example.org']),
  enqueueWebhookEvent: ({ s }) => s.enqueueWebhookEvent(A, 'new', 'call.missed', '{}', AT),
  enqueueWebhookDelivery: ({ s, of }) => s.enqueueWebhookDelivery(A, of.uid, 'new', 'test', '{}', undefined, 9, QUOTA),
  listWebhookDeliveries: ({ s, of }) => s.listWebhookDeliveries(A, of.uid),
  replayWebhookDelivery: async ({ s, of }) => s.replayWebhookDelivery(A, of.uid, await failedDelivery(s, of), undefined, 9, QUOTA),
  eraseWebhookSubject: ({ s, of }) => s.eraseWebhookSubject(A, of.user),
  setWebhookState: ({ s, r, of }) => s.setWebhookState({ ...stateChange(of, 'available'), tenantId: A }, missed(r, `new-${of.user}`)),
  listWebhookStates: ({ s }) => s.listWebhookStates(A, 'presence:'),
  listNumberDecisions: ({ s }) => s.listNumberDecisions(A),
  forgetUndeclaredNumbers: async ({ s, of }) => {
    await s.deleteDid(A, of.didRange.id)
    await s.forgetUndeclaredNumbers(A)
  }
} satisfies Calls

/** Methods that find a row by a key unique in the deployment: the caller checks the organisation of the row. */
export const BY_KEY = {
  claimConference: ({ s, r }) => s.claimConference({ ...r.conference, meetingId: 'new' }),
  findConference: ({ s, r }) => s.findConference(r.uid),
  setConferencePin: ({ s, r }) => s.setConferencePin(r.uid, null),
  replaceConferencePin: ({ s, r }) => s.replaceConferencePin(r.uid, '1234', '5678'),
  decideConference: ({ s, r }) => s.decideConference(r.uid, 'confirmed'),
  deleteConference: ({ s, r }) => s.deleteConference(r.uid),
  claimVisio: ({ s, r }) => s.claimVisio({ ...r.visio, oldRoom: 'new', meetRoom: 'new' }, r.people),
  moveVisioPerson: ({ s, r }) => s.moveVisioPerson(r.uid, 'p', 'pending', 'calling'),
  setVisioState: ({ s, r }) => s.setVisioState(r.uid, 'done'),
  deleteVisio: ({ s, r }) => s.deleteVisio(r.uid),
  savePushSubscription: ({ s, r }) => s.savePushSubscription({ ...r.push, auth: 'new' }),
  deletePushEndpoint: ({ s, r }) => s.deletePushEndpoint(r.push.endpoint),
  putTicket: ({ s, r }) => s.putTicket('new', r.identity, HOUR),
  takeTicket: ({ s, r }) => s.takeTicket(r.uid),
  completeWebhookDelivery: async ({ s, r, take }) => {
    const id = (await s.listWebhookDeliveries(A, r.uid, { status: 'pending' }))[0]!.id
    await take(id, 'claim')
    return s.completeWebhookDelivery(id, 'claim', { delivered: true, status: 200 })
  }
} satisfies Calls

/** Calls that give a key of another organisation with the name of their own. */
export const KEY_TAKEN: Calls = {
  claimConference: ({ s, of }) => s.claimConference({ ...of.conference, tenantId: A, pin: '0000' }),
  claimVisio: ({ s, of }) => s.claimVisio({ ...of.visio, tenantId: A, state: 'left' }, of.people),
  savePushSubscription: ({ s, of }) => s.savePushSubscription({ ...of.push, tenantId: A, auth: 'new' }),
  addRecording: ({ s, of }) => s.addRecording({ ...of.recording, tenantId: A }).catch(() => undefined),
  addWebhookSubscription: ({ s, of }) => s.addWebhookSubscription({ ...of.subscription, tenantId: A }, 9).catch(() => undefined)
}

/** Methods that work on the rows of every organisation at once: the start, the periodic jobs and the webhook queue. */
export const FOR_ALL = [
  'tenantsWithState', 'listProviders', 'listTenantIntegrations', 'purgeAlerts', 'purgeErasures', 'purgeOperatorCdrs', 'purgeSupervisionLog', 'purgeWebhookDeliveries', 'deletePurgedRecordings',
  'claimWebhookDeliveries', 'sweepWebhookDeliveries', 'listAllNumberDecisions', 'decideNumbers', 'confirmNumbersInUse'
] as const

/** Methods that reach the rows of no organisation. */
type ForNone = (typeof SYSTEM_METHODS)['deployment'][number] | 'migrate' | 'close' | 'clock' | 'takeWebhookLease'
type Unlisted = Exclude<keyof PgStore, keyof typeof FOR_ONE | keyof typeof BY_KEY | (typeof FOR_ALL)[number] | ForNone>
/** `yarn typecheck` fails here, with the name of the method, when one of PgStore is in none of these lists. */
export const EVERY_METHOD_LISTED: [Unlisted] extends [never] ? true : Unlisted = true
