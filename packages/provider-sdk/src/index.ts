import type {
  Call,
  CallFlow,
  Capabilities,
  ConferenceParticipant,
  DialInConfiguration,
  Endpoint,
  ForwardingRules,
  MediaSession,
  Meeting,
  OperatorCdr,
  OperatorFallback,
  OperatorLineForwards,
  OriginateRequest,
  OutboundAssignment,
  OutboundPolicy,
  OutboundProfile,
  Presence,
  ProviderStatus,
  RingGroup,
  DidRange,
  SupervisedCall,
  SupervisionMode,
  EmergencySite,
  TelephonyEvent,
  Trunk,
  TrunkStatus,
  User,
  Voicemail
} from '@twake/telephony-types'

/** An event plus the provider-side identity (User.extension) it concerns; the Gateway maps it back to a Twake user. */
export interface RoutedEvent {
  extension: string
  event: TelephonyEvent
  /**
   * A voicemail server's event (step 11a): the mailbox it is of, as the server names it (opaque to the Gateway), which
   * the Gateway hands back to `owns` with the holder of `extension`.
   */
  mailbox?: string
}

export interface TelephonyProvider {
  readonly id: string
  getStatus(): ProviderStatus
  /** Why the status is not CONNECTED, in a few words without addresses or secrets (it may be shown unauthenticated). */
  getStatusReason?(): string | undefined
  /**
   * Whether the provider hears its events now: false while its stream is down (the Gateway leaves telling the changes
   * of state to another one that hears them, ADR 0020). Absent: it has no stream to lose.
   */
  eventsConnected?(): boolean
  getCapabilities(): Promise<Capabilities>
  getPresence(user: User): Promise<Presence>
  setPresence(user: User, presence: Presence): Promise<void>
  /**
   * The presences the Gateway kept for the users of the tenant (what each person chose), handed back when the
   * provider starts: the provider applies them, and forgets any it applied for someone not in the list.
   */
  restorePresences?(entries: { user: User; presence: Presence }[]): Promise<void>
  /**
   * Who holds each extension of the tenant now, handed when the provider starts and after any change of the
   * mappings: what a provider keeps per extension for its holder (forwards, "do not disturb") does not pass to the
   * next one. `displayName` is the holder's name in the directory: what the SIP server shows the people they call.
   * `known`: the people the platform itself spoke of, holders or not. For them the list is what the platform said;
   * for anyone else, an extension missing from it may only be a listing that answered short.
   */
  syncExtensions?(holders: { extension: string; userId: string; displayName?: string }[], known?: readonly string[]): Promise<void>
  /**
   * Who of the tenant can be woken for a call (capability `push`): the people with a browser subscribed to
   * notifications, with the extension they hold. Replaces the tenant's list; a call to one of them while nothing of
   * theirs is online waits for a device to come online, and the provider tells the Gateway to wake them (`call.wake`).
   */
  setWakeable?(holders: { extension: string; userId: string }[]): Promise<void>
  /** One person's line of `setWakeable`: whether they can be woken now (`on`), the others untouched. */
  setWakeableOne?(holder: { extension: string; userId: string }, on: boolean): Promise<void>
  /**
   * Lets a room of Meet call `number` at the name of `extension` once, within `ttlSec` seconds (step 8, ADR 0018): the
   * SIP server refuses a room's call it was not told of. `token` goes with the call (ConferenceBridgeProvider's
   * dialParticipant, `grant`); `revoke` withdraws it if no call took it (one taken stays, to be read); `taken` says
   * which call took it (review 8b, n°3).
   */
  grantRoomCall?(grant: RoomCallGrant): Promise<RoomCallGrantToken>
  /**
   * Ends a call the SIP server has, by its Call-ID (a room's call that took a grant meant for another, review 8b, n°3),
   * and says what it was (third review 8b, n°1): `answered` (in progress, a BYE to both sides), `ringing` (not answered
   * yet, cancelled), undefined if it has no such call (over, never there).
   */
  endRoomCall?(callId: string): Promise<'answered' | 'ringing' | undefined>
  /**
   * A call in progress between two of the tenant's extensions, as the SIP server holds it (step 8b, ADR 0019): its
   * parties (the extensions where it reached, a ring group's member who answered, a forward's target) and the tags
   * of its dialog, which a room's call that takes its place names (Replaces). `external` for an answered call with
   * a room (no room's call takes its place: the platform has no B2BUA) or one with the public network whose number
   * it cannot say (hidden, or not a number); `CallWithOperator` for one with the public network (step 8c, ADR 0025);
   * undefined when the SIP server has no such call answered (ringing, over, never there).
   */
  callBetweenExtensions?(callId: string): Promise<CallParties | CallWithOperator | 'external' | undefined>
  /**
   * A call a room placed to one of the tenant's extensions, answered, as the SIP server holds its dialog (step 8d, ADR
   * 0026): `caller` is the extension it was placed at the name of, `callee` the one that answered, with the tags of the
   * dialog, which a call of another room that takes its place names (Replaces). Undefined for any other call, one not
   * answered yet or over; an SIP server that cannot say fails (503).
   */
  roomCallParties?(callId: string): Promise<CallParties | undefined>
  /**
   * The access number of Meet's rooms as the SIP server has it (step 8): `number` undefined when its rooms are off
   * there; undefined when it cannot say. The Gateway compares it with its own at its start.
   */
  getMeetAccess?(): Promise<{ number?: string } | undefined>
  /**
   * Whether the SIP server sends calls to the mailboxes (step 11a): undefined when it cannot say. The Gateway gives
   * the capability `voicemail` only when it does.
   */
  getVoicemailAccess?(): Promise<boolean | undefined>
  /**
   * What the SIP server has of the mailboxes: whether it sends calls to them, and the longest
   * such a call lasts, in seconds; undefined when it cannot say. The Gateway says at its start when its own differ.
   */
  getVoicemailSettings?(): Promise<{ on: boolean; maxCallSec?: number } | undefined>
  /**
   * The mailboxes of the tenant (step 11a, ADR 0022), as the voicemail server named them (VoicemailProvider's
   * syncMailboxes): replaces the list. A call to one of these extensions that nobody answers, that its "do not disturb"
   * refuses, busy or that reaches nobody goes to `mailbox`; an extension not in it has none. With `write`, the
   * SIP server itself refuses a write under an older lease than the last one written (it rejects,
   * `code` VOICEMAIL_FENCED), and leaves out the extensions withdrawn since `write.since` (`withdrawn`).
   */
  setVoicemailBoxes?(boxes: VoicemailBox[], write?: VoicemailBoxesWrite): Promise<{ withdrawn?: string[] } | void>
  /**
   * These extensions lose their mailbox at once, the others keep theirs: what a Gateway does
   * as soon as it gave an extension to someone else. Each withdrawal is numbered (voicemailMark).
   */
  withdrawVoicemailBoxes?(extensions: string[]): Promise<void>
  /** The number of the last withdrawal of mailboxes: read before the holders, for `write.since`. */
  voicemailMark?(): Promise<number>
  /**
   * The mailboxes the SIP server sends calls to now, by extension (what the last writes left): where each mailbox is
   * reached, for the voicemail server (VoicemailSyncOptions' `reached`), which then never has to keep it itself.
   */
  listVoicemailBoxes?(): Promise<VoicemailBox[]>
  /**
   * The extensions that have a line at the voicemail and telephony server (step 11c-1, ADR 0027; VoicemailProvider's
   * syncLines): replaces the list. The SIP server registers such an extension there too, for the server to ring its
   * windows. An extension not in it registers here only.
   */
  setWazoLines?(extensions: string[]): Promise<void>
  /** The extensions the SIP server has a line for now: what the last writes left. */
  listWazoLines?(): Promise<string[]>
  /**
   * Click-to-call (ADR 0033): lets the telephony server call `number` at the name of `extension`, once, within 40 s;
   * the token its call carries, and `revoke` to withdraw it when the line did not answer. Without it, the SIP server
   * refuses that call.
   */
  grantClickToCall?(extension: string, number: string): Promise<Pick<RoomCallGrantToken, 'token' | 'revoke'>>
  /**
   * The call flows the voicemail and telephony server runs now (step 11c-2, ADR 0028; VoicemailProvider's syncFlows):
   * replaces the list. A call to one of these numbers goes to that server with `route`, which it understands; a number
   * not in it is no flow.
   */
  setCallFlowRoutes?(routes: CallFlowRoute[]): Promise<void>
  /** The call flows the SIP server sends calls to now: what the last writes left. */
  listCallFlowRoutes?(): Promise<CallFlowRoute[]>
  /** Where the calls of the user's extension go (capability `forwarding`). */
  getForwarding?(user: User): Promise<ForwardingRules>
  /** Replaces those rules; targets are extensions the Gateway checked. */
  setForwarding?(user: User, rules: ForwardingRules): Promise<void>
  /** The simultaneous ring groups of the tenant (capability `groups`), by number. */
  listGroups?(): Promise<RingGroup[]>
  /**
   * Creates a group (`create`: 409 with code GROUP_EXISTS when the tenant has one of that number, GROUP_NUMBER_TAKEN
   * when the PBX has that number already) or replaces one (`replace`: 404 when the tenant has none). The Gateway
   * checked its number is no extension and its members are, or were already members.
   */
  setGroup?(group: RingGroup, mode: 'create' | 'replace'): Promise<void>
  /** Removes a group; false when the tenant has none with that number. */
  deleteGroup?(number: string): Promise<boolean>
  /**
   * The trunks of the tenant with their passwords, and its direct numbers (capability `trunks`): replaces what the
   * provider had. The Gateway checked them (ids, numbers, ranges that do not overlap).
   */
  /** Whether the SIP account of `extension` is written for the user `userId` (the sites of the emergency calls are joined to the accounts by it). */
  holdsAccount?(extension: string, userId: string): Promise<boolean>
  setTrunks?(trunks: (Trunk & { password?: string })[], dids: DidRange[], sites?: EmergencySite[]): Promise<void>
  /**
   * How the tenant's trunks are doing now (step 7): registration and servers, as the SIP server says. Undefined when
   * the provider cannot ask it (no control channel); throws when it asked and got no answer.
   */
  getTrunkStatus?(): Promise<TrunkStatus[] | undefined>
  /**
   * The outbound policy of the tenant, its rights profiles and who has which (capability `outboundPolicy`, step 6b):
   * replaces what the provider had. The Gateway checked them (ids, classes, caps, profiles named that exist).
   */
  setOutboundPolicy?(policy: OutboundPolicy, profiles: OutboundProfile[], assignments: OutboundAssignment[]): Promise<void>
  originate(request: OriginateRequest): Promise<Call>
  /** Releases connections and stops event streams. */
  close(): Promise<void>
  answer(callId: string): Promise<void>
  hangup(callId: string): Promise<void>
  hold(callId: string): Promise<void>
  resume(callId: string): Promise<void>
  transfer(callId: string, destination: string): Promise<void>
  sendDTMF(callId: string, digits: string): Promise<void>
  subscribe(): AsyncIterable<RoutedEvent>
}

/**
 * How a write of the mailboxes is checked by the SIP server itself: `fence`, the fencing token
 * of the writer's lease (a later lease has a greater one), `since`, the last withdrawal it had seen before it read the
 * holders (voicemailMark).
 */
export interface VoicemailBoxesWrite {
  fence?: number
  since?: number
}

/**
 * A call flow the voicemail and telephony server runs (step 11c-2, ADR 0028): the number callers dial, and how the SIP
 * server reaches it there (`route`, opaque to the Gateway and to the SIP server, which hands it over as it is).
 */
export interface CallFlowRoute {
  number: string
  route: string
}

/** A person's mailbox, where the SIP server sends the calls of `extension` it cannot get through (step 11a). */
export interface VoicemailBox {
  extension: string
  /** The voicemail server's own address of the mailbox (`number@context` for Wazo's Asterisk); opaque to the Gateway. */
  mailbox: string
}

/**
 * Whose mailbox: the person the Gateway holds the extension for now. A mailbox is a person's, whatever extension they
 * hold: nobody hears another's messages, and an extension given to someone else never shows
 * them the previous holder's.
 */
export interface VoicemailOwner {
  extension: string
  userId: string
  /**
   * The mailbox an event was of (RoutedEvent's `mailbox`): `owns` then says whether that very mailbox is the person's,
   * read again from the voicemail server.
   */
  mailbox?: string
}

/** What a synchronisation of the mailboxes did (VoicemailProvider's syncMailboxes). */
export interface VoicemailSync {
  /** The mailboxes, for the SIP server (TelephonyProvider's setVoicemailBoxes). */
  boxes: VoicemailBox[]
  /** The mailboxes the voicemail server refused to make or change (each one said in the log): tried again later. */
  failed: number
  /**
   * What was held back, too many at once: `park`, mailboxes of people who no longer hold an
   * extension, still reached at the extension they had; `remove`, mailboxes aside past their grace period, kept. Until
   * `release`.
   */
  heldBack?: VoicemailHeldBack
  /** The release given (VoicemailSyncOptions' `release`) was applied, one of its parts at least: `result` says which. */
  released?: boolean
  /** With a release given: what this synchronisation did of each part it named. */
  result?: VoicemailReleaseResult
}

/**
 * What came of each part of a release: how many mailboxes were set aside (`park`) or removed (`remove`), and why not all
 * those it named: `changed`, their number is no longer the one seen; `refused`, the voicemail server refused some;
 * `replaced`, another release was asked before this one was read. A part named and absent here: not known.
 */
export interface VoicemailReleaseResult {
  park?: VoicemailReleasePart
  remove?: VoicemailReleasePart
}
export interface VoicemailReleasePart {
  count: number
  reason?: 'changed' | 'refused' | 'replaced'
}

/**
 * What a synchronisation held back (VoicemailSync's `heldBack`), as it counted it. With a set-aside held back, the new
 * holders left without a mailbox meanwhile (`waiting`, when there are some), and whether no extension of the tenant
 * reaches a mailbox any more (`noneReached`: the voicemail off for everyone until the release, an id attribute
 * switched say). A release names `park`, `remove` and `of` only.
 */
export interface VoicemailHeldBack {
  park?: number
  remove?: number
  of: number
  waiting?: number
  noneReached?: boolean
}

export interface VoicemailSyncOptions {
  /**
   * Called once the voicemail server was read and before it is changed, with the mailboxes already their holder's at
   * the extensions they hold: the SIP server keeps only those meanwhile.
   */
  beforeChanges?(boxes: VoicemailBox[]): Promise<void>
  /**
   * What was held back goes this time: an administrator said it was meant, having seen these counts.
   * Applied only when the synchronisation finds exactly what was seen (VoicemailSync's `released`): a different
   * mass, larger or not, is held back again for them to see.
   */
  release?: VoicemailHeldBack
  /**
   * Asked before each change of the voicemail server: false, the synchronisation stops there and rejects (the Gateway
   * lost the right to write the mailboxes).
   */
  mayWrite?(): boolean
  /**
   * Where each mailbox is reached now, as the SIP server has it (TelephonyProvider's listVoicemailBoxes): the mailboxes
   * of people gone that are still reached at the extension they had. Without it, what the last synchronisation
   * returned.
   */
  reached?: VoicemailBox[]
  /**
   * A mailbox set aside past its grace period goes with its messages (no retention period deletes them: the Gateway's
   * VOICEMAIL_RETENTION_DAYS is 0), not only once they are gone.
   */
  removeAsideWithMessages?: boolean
}

/** How the events of the mailboxes are told (VoicemailProvider's subscribe). */
export interface VoicemailSubscribeOptions {
  /**
   * Who holds which extension now (the Gateway's directory): an event of a mailbox is told at an extension its holder
   * holds now, read at each event. Without it, the extensions of the last synchronisation.
   */
  holders?(): Promise<{ extension: string; userId: string }[]>
  /**
   * The events are heard (again): at the start of the stream and after each gap (a connection to the voicemail server
   * lost and made again), when events of the gap may have been lost. The Gateway then reads the mailboxes again.
   */
  onHeard?: () => void
}

/**
 * The voicemail server of a tenant (step 11a, ADR 0022; Wazo's, provider-wazo): one mailbox per person who holds an
 * extension, and the messages left there. A mailbox is its holder's, not an extension's: when
 * they take another extension it is reached there, messages and all; when an extension passes to someone else, they
 * get theirs, never the previous holder's.
 */
export interface VoicemailProvider {
  readonly id: string
  /** The longest a message lasts, in seconds, when the provider bounds it (compared with the SIP server's calls). */
  readonly maxMessageSec?: number
  /** How long a mailbox set aside is kept at least, in days (0: due for removal at once when it has no message left). */
  readonly graceDays?: number
  getStatus(): ProviderStatus
  /** Why the status is not CONNECTED, in a few words without addresses or secrets. */
  getStatusReason?(): string | undefined
  /**
   * A light request to the voicemail server now: getStatus says what came of it. Rejects when
   * it did not answer.
   */
  probe?(): Promise<void>
  /**
   * Who holds each extension of the tenant now: each person gets their mailbox (kept, or made), reached at the
   * extensions they hold. Those of people who hold none are set aside with their messages, out of reach of any call,
   * and removed only once past a grace period and without a message left (the retention period's). Returns the
   * mailboxes by extension, for the SIP server (TelephonyProvider's setVoicemailBoxes), and what failed or was held
   * back. One mailbox the server refuses is left out, the others done.
   */
  syncMailboxes(holders: { extension: string; userId: string; displayName?: string }[], options?: VoicemailSyncOptions): Promise<VoicemailSync>
  /**
   * A line for each of these extensions (digits) at the server, for it to ring their windows (step 11c-1, ADR 0027); those
   * of an extension nobody holds go, once `beforeRemoval` has heard which. Returns the extensions that have their line
   * now (`ready`: what the SIP server is told, TelephonyProvider's setWazoLines) and how many the server refused.
   * Without its key (no lines asked), none and none.
   */
  readonly linesOn?: boolean
  syncLines?(extensions: string[], options?: { mayWrite?(): boolean; beforeRemoval?(extensions: string[]): Promise<void> }): Promise<{ ready: string[]; failed: number }>
  /**
   * The call flows (step 11c-2, ADR 0028): sequential groups, queues and voice menus, run by the server, which rings the
   * windows of their members through the lines. Each flow gets what it needs there, and those the server has that the
   * tenant no longer does go, once `beforeRemoval` has heard their numbers (the SIP server stops sending calls there
   * first). Returns how the SIP server reaches each flow that is made now (`routes`: TelephonyProvider's setCallFlowRoutes)
   * and how many the server refused (done again at the next round). `mayWrite` is asked before each request. Without
   * lines (no `linesOn`), none and none.
   */
  readonly flowsOn?: boolean
  syncFlows?(flows: CallFlow[], options?: { mayWrite?(): boolean; beforeRemoval?(numbers: string[]): Promise<void> }): Promise<{ routes: CallFlowRoute[]; failed: number }>
  /**
   * Whether `owner.userId` has a mailbox (the events of a mailbox go to its holder only); with `owner.mailbox`, whether
   * that mailbox is theirs (read again from the voicemail server).
   */
  owns(owner: VoicemailOwner): Promise<boolean>
  /**
   * Whether a mailbox as the SIP server has it (VoicemailBox's `mailbox`) is this person's, without a request: an
   * extension given back to them whose row is already there is not withdrawn first.
   */
  mailboxIsOf?(mailbox: string, userId: string): boolean
  /** The messages of the owner's mailbox, newest first; none when they have no mailbox. */
  listMessages(owner: VoicemailOwner): Promise<Voicemail[]>
  /**
   * The recording of a message (WAV), as a stream read once (`size`: its length in bytes when known), undefined when
   * the owner's mailbox has no such message. The stream fails past the provider's bound of a recording.
   */
  getRecording(owner: VoicemailOwner, id: string): Promise<{ contentType: string; size?: number; body: AsyncIterable<Uint8Array> } | undefined>
  /** Marks a message as read (listened to); false when the owner's mailbox has no such message. */
  markRead(owner: VoicemailOwner, id: string): Promise<boolean>
  /** Deletes a message; false when the owner's mailbox has no such message. */
  deleteMessage(owner: VoicemailOwner, id: string): Promise<boolean>
  /**
   * Deletes every message of the person, in their mailbox, set aside or not (step 10's erasure); how many. Never makes
   * nor changes a mailbox: only the messages go. By the Gateway that writes the mailboxes: `mayWrite` is asked before
   * each deletion (false, it stops there and rejects).
   */
  eraseMessages(owner: Pick<VoicemailOwner, 'userId'>, options?: { mayWrite?(): boolean }): Promise<number>
  /**
   * Deletes the messages left before `before`, in every mailbox (the retention period); how many. `mayWrite` is asked
   * before each deletion: false, it stops there.
   */
  purgeMessages(before: Date, options?: { mayWrite?(): boolean }): Promise<number>
  /**
   * The `voicemail.*` events (a message left, read, deleted, whichever screen or phone did it), by an extension the
   * mailbox's holder holds (`options.holders`). The Gateway tells them to the extension's holder if the mailbox is
   * theirs (owns).
   */
  subscribe(options?: VoicemailSubscribeOptions): AsyncIterable<RoutedEvent>
  close(): Promise<void>
}

/**
 * What a supervisor can do with the calls that have a channel at the voicemail server (step 11d, ADR 0029; Wazo's,
 * provider-wazo): list them, record them with an announcement to both parties, and join them. The audio of a recording
 * is read from, and erased at, a recordings server the provider knows.
 */
export interface SupervisionProvider {
  readonly id: string
  /** The calls in progress on a line of the tenant. */
  listCalls(): Promise<SupervisedCall[]>
  /**
   * Announces the recording to both parties, then starts it. Rejects (and records nothing) when the announcement did not
   * go. `file` is the recording's own name (a UUID), `tenant` the folder it is kept in.
   */
  startRecording(call: { id: string }, file: { tenant: string; name: string }): Promise<void>
  /** Stops the recording of a call; a call already gone is not an error. */
  stopRecording(call: { id: string }): Promise<void>
  /**
   * Calls `supervisor`'s line (an extension) and puts them in the call, as `mode` says; resolves once they answered, and
   * rejects when the call did not come up (unanswered, refused, the call ended meanwhile).
   */
  spy(call: { id: string }, supervisor: { extension: string }, mode: SupervisionMode): Promise<void>
  /**
   * Click-to-call (ADR 0033): rings `line` (an extension with a line at the server: its desk phone, Linphone, its
   * windows), showing `target` as the caller; once answered, calls `target` at the line's name through the SIP server,
   * carrying `grant` (TelephonyProvider's grantClickToCall), and bridges the two. Resolves once the line answered, and
   * rejects (`refused`) when it did not.
   */
  clickToCall?(line: { extension: string }, target: string, grant: string): Promise<void>
  /** The audio of a recording (WAV) as a stream read once, undefined when the server has no such file. */
  getRecording(file: { tenant: string; name: string }): Promise<{ contentType: string; size?: number; body: AsyncIterable<Uint8Array> } | undefined>
  /** What the server has of a recording's file: its size and when it was last written (the end of the recording), undefined when it has none. */
  statRecording(file: { tenant: string; name: string }): Promise<{ size: number; modifiedAt?: string } | undefined>
  /** Erases a recording's file; false when there was none. */
  deleteRecording(file: { tenant: string; name: string }): Promise<boolean>
  close(): Promise<void>
}

export interface MediaProvider {
  getSession(user: User, endpoint: Endpoint): Promise<MediaSession>
}

export interface ConferenceBridgeProvider {
  createDialIn(meeting: Meeting): Promise<DialInConfiguration>
  removeDialIn(meetingId: string): Promise<void>
  /**
   * `from`: the extension of whoever asked for the call (step 8): the call is theirs, at their name and with their
   * rights; `grant`: the token the SIP server gave for it (TelephonyProvider's grantRoomCall), carried with the call.
   */
  dialParticipant(meetingId: string, number: string, options?: { from?: string; grant?: string }): Promise<DialedParticipant>
  disconnectParticipant(participantId: string): Promise<void>
  muteParticipant(participantId: string): Promise<void>
}

/**
 * What a room's call may do (step 8 and 8b): `extension` calls `number`, once, within `ttlSec` seconds. `replaces`
 * (step 8b): it takes the place of that call of `number` (`callid;to-tag=…;from-tag=…`, the dialog as `number` sees
 * it), answered at once by the phone that has it and never sent elsewhere; `join`: it goes to `extension` itself
 * (`number` is theirs), carries that token (Twake-Join), and only the window that asked for it answers it.
 */
export interface RoomCallGrant {
  extension: string
  number: string
  ttlSec?: number
  replaces?: string
  join?: string
  /** The room of the conference the call is for (step 8b): the SIP server names it to the phone it calls. */
  room?: string
}

/**
 * A grant of a room's call (grantRoomCall). `taken`: the call that took it, as the SIP server saw it: the From tag
 * (LiveKit SIP makes it the id of its call, which dialParticipant returns as `sipCallId`) and the Call-ID; undefined
 * while no call took it.
 */
export interface RoomCallGrantToken {
  token: string
  /** Withdraws the grant if no call took it yet; once taken, it stays (`taken` reads it, second review 8b, n°1). */
  revoke(): Promise<void>
  taken?(): Promise<{ tag: string; callId: string } | undefined>
}

/** A participant a room called (dialParticipant): `sipCallId`, the id of that call at the bridge, never shown to anyone. */
export type DialedParticipant = ConferenceParticipant & { sipCallId?: string }

/** The parties of a call between two extensions, and its dialog (callBetweenExtensions). */
export interface CallParties {
  callId: string
  /** The extension that placed it, and the From tag. */
  caller: string
  callerTag: string
  /** The extension it reached (who answered), and the To tag. */
  callee: string
  calleeTag: string
}

/**
 * An answered call between one of the tenant's extensions and a number of the public network, through the trunk
 * (callBetweenExtensions, step 8c): the number the room calls in its place (the one dialled, or the one that called
 * and did not hide it), as the SIP server wrote it down.
 */
export interface CallWithOperator {
  callId: string
  extension: string
  number: string
}

/**
 * The operator of the trunks (step 10b, ADR 0021), next to the PBX: what its own API says of the lines that carry the
 * trunks' calls, and the fallback forward it applies to them. OVHcloud's (`provider-ovh`) first. Its errors carry an
 * HTTP-like `statusCode` and a `code` (OperatorError), never a key.
 */
export interface OperatorProvider {
  /** `ovh`, the source named in the history. */
  readonly id: string
  /** The forwards set on a line now, each as it is (to a number, the voicemail...). */
  getForwards(line: string): Promise<OperatorLineForwards>
  /** Sets them to one fallback: `number` E.164; both off removes the forwards. Nothing else of the line is touched. */
  setFallback(line: string, fallback: OperatorFallback): Promise<void>
  /**
   * Sets them as given, each to a number, the voicemail or a fax (third review 10b, n°8: what was there before the
   * platform took the line, put back); absent: off. A forward elsewhere (`other`) cannot be written: refused.
   */
  setForwards(line: string, forwards: OperatorLineForwards): Promise<void>
  /**
   * The ids of the line's records of calls (CDR) dated from `from` to `to` (ISO 8601), all of them (however many
   * pages, whatever billing period they are in), each once.
   */
  listCdrIds(line: string, from: string, to: string): Promise<string[]>
  /** One of them; undefined when the operator no longer has it; `invalid` when it cannot be read as a call. */
  getCdr(line: string, id: string): Promise<OperatorCdr | undefined>
}

/**
 * How an operator's API failed, in words without keys nor addresses: `unauthorized` (the keys are refused),
 * `forbidden` (the consumer key has no right to that call), `not-found` (no such line or record), `refused` (it
 * refused the values, its words in the log), `rate` (too many requests), `unreachable` (no answer, a time out, a 5xx).
 */
export type OperatorErrorCode = 'unauthorized' | 'forbidden' | 'not-found' | 'refused' | 'rate' | 'unreachable'

export class OperatorError extends Error {
  constructor(
    readonly code: OperatorErrorCode,
    message: string,
    readonly statusCode = code === 'not-found' ? 404 : 502
  ) {
    super(message)
    this.name = 'OperatorError'
  }
}

/** Pushes a user's SIP secret where the SIP server checks it. The Gateway generates and keeps the secret. */
export interface SecretProvisioner {
  /** `holder`: the user the extension's account is for (the Gateway's user id), when the SIP server keeps it. */
  setSipSecret(extension: string, secret: string, holder?: string): Promise<void>
}

/** Provider modules export a factory; config comes from the tenant settings, secrets from env/Vault. */
export interface ProviderContext {
  tenantId: string
  site: string
}

export interface ProviderFactory<C = unknown> {
  readonly type: string
  create(config: C, context?: ProviderContext): TelephonyProvider & Partial<MediaProvider>
  /** Takes back what a provider of this configuration holds for the tenant at the telephony server, once it is closed. */
  release?(config: C, context: ProviderContext): Promise<void>
  /** Removes the tenant's trunks and numbers from the telephony server, once released, for another tenant to have them. */
  forget?(config: C, context: ProviderContext): Promise<void>
}

/**
 * A speech-to-text service (step 11b, ADR 0023; LinTO STT's, transcription-linto): a recording in, what it says out.
 * The Gateway hands it the messages of the mailboxes, one at a time, never more than its bound; it never logs what goes
 * in nor what comes out. Its errors say what failed in a few words, never a body of the service nor the audio.
 */
export interface TranscriptionProvider {
  readonly id: string
  /**
   * What the recording says (a WAV, `audio`, whole): its text, the words joined (empty when nothing was heard). Rejects
   * when the service did not answer within its bound or refused the recording.
   */
  transcribe(audio: Uint8Array, options?: { contentType?: string; signal?: AbortSignal }): Promise<{ text: string }>
  /** A light request to the service: rejects when it does not answer. */
  probe?(): Promise<void>
}
