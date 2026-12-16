import { randomUUID } from 'node:crypto'
import pg from 'pg'
import type { TelephonyEvent, TenantId, UserId } from '@twake/telephony-types'

type Listener = (event: TelephonyEvent) => void

/** The key of a person: a JSON pair, so that no tenant id, whatever its characters, reads as another person's. */
const personKey = (tenantId: TenantId, userId: UserId) => JSON.stringify([tenantId, userId])

/** In-process fan-out of events per tenant/user: one Gateway (development, tests). PgEventBus shares it between replicas. */
export class EventBus {
  /** Per user. */
  protected readonly listeners = new Map<string, Set<Listener>>()
  /** Per tenant, apart: no user id, whatever it looks like, reaches the whole tenant. */
  private readonly tenantListeners = new Map<TenantId, Set<Listener>>()

  private static add<K>(map: Map<K, Set<Listener>>, key: K, listener: Listener): () => void {
    const set = map.get(key) ?? new Set()
    set.add(listener)
    map.set(key, set)
    return () => {
      set.delete(listener)
      if (set.size === 0 && map.get(key) === set) map.delete(key)
    }
  }

  subscribe(tenantId: TenantId, userId: UserId, listener: Listener): () => void {
    return EventBus.add(this.listeners, personKey(tenantId, userId), listener)
  }

  /** Whether a screen of the person listens, on any Gateway of the deployment. */
  async listening(tenantId: TenantId, userId: UserId): Promise<boolean> {
    return this.listeningHere(tenantId, userId)
  }

  /** Whether a screen of the person listens in this process. */
  listeningHere(tenantId: TenantId, userId: UserId) {
    return this.listeners.has(personKey(tenantId, userId))
  }

  publish(tenantId: TenantId, userId: UserId, event: TelephonyEvent) {
    this.publishHere(tenantId, userId, event)
  }

  /** To the screens of this process only: what every Gateway learns by itself. */
  publishHere(tenantId: TenantId, userId: UserId, event: TelephonyEvent) {
    this.listeners.get(personKey(tenantId, userId))?.forEach(l => l(event))
  }

  /** What everyone of a tenant hears (the presence of the others). */
  subscribeTenant(tenantId: TenantId, listener: Listener): () => void {
    return EventBus.add(this.tenantListeners, tenantId, listener)
  }

  broadcast(tenantId: TenantId, event: TelephonyEvent) {
    this.deliverTenant(tenantId, event)
  }

  protected deliverTenant(tenantId: TenantId, event: TelephonyEvent) {
    this.tenantListeners.get(tenantId)?.forEach(l => l(event))
  }
}

const CHANNEL = 'twake_events'
/** NOTIFY refuses a payload of 8000 bytes or more: a larger message goes in pieces of this many characters. */
const PIECE = 7000
/** Each replica says who has a screen on it this often; what it said lapses after PRESENCE_TTL_MS (a replica gone). */
const HEARTBEAT_MS = 5_000
const PRESENCE_TTL_MS = 15_000
const RECONNECT_MS = 1_000

type Message =
  | { t: 'user'; tenant: TenantId; user: UserId; event: TelephonyEvent }
  | { t: 'tenant'; tenant: TenantId; event: TelephonyEvent }
  /** The people with a screen on the sender, all of them. */
  | { t: 'here'; keys: string[] }
  /** A replica that starts: the others say who is on them at once. */
  | { t: 'hello' }
  | { t: 'bye' }

/**
 * The EventBus of Gateway replicas on one PostgreSQL (LISTEN/NOTIFY): an event published on any replica reaches the
 * screens of every one. The publisher's own screens hear it at once, the others' through the database; the events of
 * one replica arrive in the order it published them. `listening` is true while a screen of the person is open on any
 * replica (each says who it holds every HEARTBEAT_MS and at each change). LISTEN takes one connection of its own for
 * its whole life: never through a pooler in transaction mode. Events published while it reconnects are not heard by
 * the other replicas.
 */
export class PgEventBus extends EventBus {
  private readonly id = randomUUID()
  private client: pg.Client | null = null
  private closed = false
  private heartbeat: NodeJS.Timeout | undefined
  /** Who has a screen on each other replica, until it lapses. */
  private readonly remote = new Map<string, { keys: Set<string>; until: number }>()
  /** The pieces of the large messages under way. */
  private readonly pieces = new Map<string, string[]>()

  constructor(
    private readonly url: string,
    private readonly log: (message: string, err?: unknown) => void = (message, err) => console.error(`event bus: ${message}`, err ?? '')
  ) {
    super()
  }

  /** Whether what is published here reaches the other replicas now. */
  get connected() {
    return this.client !== null
  }

  async start() {
    await this.connect()
    this.heartbeat = setInterval(() => this.announce(), HEARTBEAT_MS)
    this.heartbeat.unref()
  }

  async close() {
    this.closed = true
    clearInterval(this.heartbeat)
    const client = this.client
    this.client = null
    if (!client) return
    await this.notify(client, { t: 'bye' }).catch(() => undefined)
    await client.end().catch(() => undefined)
  }

  override subscribe(tenantId: TenantId, userId: UserId, listener: Listener): () => void {
    const first = !this.listeningHere(tenantId, userId)
    const stop = super.subscribe(tenantId, userId, listener)
    if (first) this.announce()
    return () => {
      stop()
      if (!this.listeningHere(tenantId, userId)) this.announce()
    }
  }

  override async listening(tenantId: TenantId, userId: UserId): Promise<boolean> {
    if (this.listeningHere(tenantId, userId)) return true
    const key = personKey(tenantId, userId)
    const now = Date.now()
    for (const [replica, held] of this.remote) {
      if (held.until <= now) this.remote.delete(replica)
      else if (held.keys.has(key)) return true
    }
    return false
  }

  override publish(tenantId: TenantId, userId: UserId, event: TelephonyEvent) {
    super.publish(tenantId, userId, event)
    this.send({ t: 'user', tenant: tenantId, user: userId, event })
  }

  override broadcast(tenantId: TenantId, event: TelephonyEvent) {
    super.broadcast(tenantId, event)
    this.send({ t: 'tenant', tenant: tenantId, event })
  }

  private async connect() {
    const client = new pg.Client({ connectionString: this.url })
    client.on('notification', n => {
      if (n.channel === CHANNEL && n.payload) this.receive(n.payload)
    })
    client.on('error', err => {
      this.log('connection lost, reconnecting', err)
      this.reconnect(client)
    })
    client.on('end', () => this.reconnect(client))
    await client.connect()
    await client.query(`LISTEN ${CHANNEL}`)
    if (this.closed) return void (await client.end())
    this.client = client
    this.send({ t: 'hello' })
    this.announce()
  }

  private reconnect(lost: pg.Client) {
    if (this.closed || this.client !== lost) return
    this.client = null
    void lost.end().catch(() => undefined)
    const retry = () => {
      if (this.closed) return
      this.connect().catch((err: unknown) => {
        this.log('reconnection failed, again', err)
        setTimeout(retry, RECONNECT_MS).unref()
      })
    }
    setTimeout(retry, RECONNECT_MS).unref()
  }

  private announce() {
    this.send({ t: 'here', keys: [...this.listeners.keys()] })
  }

  private send(message: Message) {
    if (this.client) this.notify(this.client, message).catch((err: unknown) => this.log('event not shared with the other replicas', err))
  }

  /** The NOTIFYs asked, one after the other on the one connection: they leave, and arrive, in that order. */
  private sending: Promise<unknown> = Promise.resolve()

  private notify(client: pg.Client, message: Message) {
    const text = JSON.stringify({ ...message, o: this.id })
    let payloads = ['w' + text]
    if (Buffer.byteLength(text) >= PIECE) {
      const data = Buffer.from(text).toString('base64')
      const id = randomUUID()
      const n = Math.ceil(data.length / PIECE)
      payloads = Array.from({ length: n }, (_, i) => 'p' + JSON.stringify({ o: this.id, id, i, n, d: data.slice(i * PIECE, (i + 1) * PIECE) }))
    }
    const sent = this.sending.then(async () => {
      for (const p of payloads) await client.query('SELECT pg_notify($1, $2)', [CHANNEL, p])
    })
    this.sending = sent.catch(() => undefined)
    return sent
  }

  private receive(payload: string) {
    try {
      if (payload.startsWith('w')) return this.handle(JSON.parse(payload.slice(1)) as Message & { o: string })
      if (!payload.startsWith('p')) return
      const piece = JSON.parse(payload.slice(1)) as { o: string; id: string; i: number; n: number; d: string }
      if (piece.o === this.id) return
      const got = this.pieces.get(piece.id) ?? []
      got[piece.i] = piece.d
      this.pieces.set(piece.id, got)
      if (got.filter(d => d !== undefined).length < piece.n) return
      this.pieces.delete(piece.id)
      this.handle(JSON.parse(Buffer.from(got.join(''), 'base64').toString()) as Message & { o: string })
    } catch (err) {
      this.log('message of another replica not delivered', err)
    }
  }

  private handle(m: Message & { o: string }) {
    if (m.o === this.id) return
    if (m.t === 'user') this.publishHere(m.tenant, m.user, m.event)
    else if (m.t === 'tenant') this.deliverTenant(m.tenant, m.event)
    else if (m.t === 'here') this.remote.set(m.o, { keys: new Set(m.keys), until: Date.now() + PRESENCE_TTL_MS })
    else if (m.t === 'hello') this.announce()
    else this.remote.delete(m.o)
  }
}
