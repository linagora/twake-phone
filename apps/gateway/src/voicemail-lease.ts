import type { Store } from './store/types.js'

// Which Gateway writes the mailboxes of a tenant (step 11a, ADR 0022): the one that
// holds the lease `voicemail:<tenant>` of the store (takeWebhookLease, the lease of step 10a), within its write
// window only. Only a Gateway with a voicemail server for the tenant takes it: one without never writes
// `voicemail_boxes`. One whose voicemail server answers and whose events are heard takes it at once from one that has
// one it does not reach: the mailboxes never wait behind a Gateway that cannot do them. What each can do is asked anew
// at each renewal (a request to the voicemail server, not what its last request left). The lease's fencing token
// (`fence`, its generation: one more for each lease taken, whatever the clocks) goes with each write of
// `voicemail_boxes`, where the database refuses one older than the last written; a Gateway refused so while it holds
// the lease gives it back (`drop`): the one that takes it next, this one included, has a greater token.

/** The role of the lease of the mailboxes of `tenantId`. */
export const voicemailRole = (tenantId: string) => `voicemail:${tenantId}`

/**
 * What a Gateway can do for the mailboxes of a tenant: 2 its voicemail server answers and its events are heard, 1 it
 * has one it does not reach; undefined it has none (it never takes the lease).
 */
export type VoicemailWeight = 2 | 1 | undefined

export interface VoicemailLeaseOptions {
  store: Pick<Store, 'takeWebhookLease' | 'clock'>
  /** Who this Gateway is for the lease. */
  holder: string
  /**
   * How long the lease is taken for: 45 s by default (renewed every third; a write to the voicemail server, its retries
   * included, takes 10 s at most: provider-wazo's writeTimeoutMs; a third is 15 s).
   */
  ms?: number
  /** The tenants this Gateway may write the mailboxes of, and what it can do for each (asked at each renewal). */
  tenants: () => Iterable<readonly [tenantId: string, weight: VoicemailWeight | Promise<VoicemailWeight>]>
  /** Called when this Gateway may write the mailboxes of `tenantId` from now on (its write window opened). */
  onLead: (tenantId: string) => void
  logger: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void; error(obj: object, msg: string): void }
  now?: () => number
  /** The role of the lease of a tenant (voicemailRole by default): the same machinery leads other work, one Gateway each. */
  role?: (tenantId: string) => string
  /** What the logs call the work led ('mailboxes' by default). */
  label?: string
}

/** The leases of the mailboxes, one per tenant, held by this Gateway or not. */
export class VoicemailLeases {
  private readonly ms: number
  private readonly now: () => number
  /** The write window of each lease held: this clock reckoned on the store's (skew). */
  private readonly held = new Map<string, { writeFrom: number; writeUntil: number; generation: number }>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private skew = 0
  private skewError = 0
  private timer: ReturnType<typeof setInterval> | undefined
  private renewal: Promise<void> | undefined
  private closed = false
  private readonly role: (tenantId: string) => string
  private readonly label: string

  constructor(private readonly options: VoicemailLeaseOptions) {
    this.ms = options.ms ?? 45_000
    this.now = options.now ?? Date.now
    this.role = options.role ?? voicemailRole
    this.label = options.label ?? 'mailboxes'
  }

  /** The store's clock as this Gateway reckons it. */
  private clock() {
    return this.now() + this.skew
  }

  /**
   * Whether this Gateway may write the mailboxes of `tenantId` now (in Wazo, in `voicemail_boxes`, the release of the
   * guard): it holds the lease, its window opened and has not closed, whatever its reckoning of the store's clock is
   * off by. Asked before each write: a Gateway that lost the lease mid-round stops there.
   */
  mayWrite(tenantId: string) {
    const lease = this.held.get(tenantId)
    if (!lease || this.closed) return false
    const at = this.clock()
    return at - this.skewError >= lease.writeFrom && at + this.skewError < lease.writeUntil
  }

  start() {
    void this.renew()
    this.timer = setInterval(() => void this.renew(), Math.max(50, Math.floor(this.ms / 3)))
    this.timer.unref()
  }

  /**
   * The fencing token of the lease of `tenantId` held now (its generation): unchanged while this Gateway keeps it,
   * greater for each lease taken after it, by any Gateway, this one included once it gave it back.
   */
  fence(tenantId: string) {
    return this.held.get(tenantId)?.generation
  }

  /**
   * Gives back the lease of `tenantId` at once: the SIP server's database refused a write under it (a later token
   * written there). The next renewal takes a new one, if this Gateway is still the one to write.
   */
  async drop(tenantId: string) {
    // A renewal under way first: one that ended after this would set again a window the store says given back.
    await this.renewal?.catch(() => undefined)
    clearTimeout(this.timers.get(tenantId))
    this.timers.delete(tenantId)
    if (!this.held.delete(tenantId)) return
    await this.options.store.takeWebhookLease(this.role(tenantId), this.options.holder, 0).catch(() => undefined)
  }

  /** Once the renewal under way, if any, is over (whatever its outcome). */
  async settled() {
    await this.renewal?.catch(() => undefined)
  }

  /** Takes or renews the leases (one renewal at a time), reading the store's clock again. */
  renew(): Promise<void> {
    this.renewal ??= this.renewAll().finally(() => (this.renewal = undefined))
    return this.renewal
  }

  private async renewAll() {
    if (this.closed) return
    try {
      const before = this.now()
      const db = Date.parse(await this.options.store.clock())
      const after = this.now()
      this.skew = db - (before + after) / 2
      this.skewError = (after - before) / 2
    } catch (err) {
      this.options.logger.error({ err }, `${this.label}: the clock of the store not read, the leases of the mailboxes not renewed`)
      this.held.clear()
      return
    }
    const seen = new Set<string>()
    // What it can do for each, asked of all at once (each answer bounded by whoever asks it).
    const weighed = await Promise.all([...this.options.tenants()].map(async ([tenantId, weight]) => [tenantId, await Promise.resolve(weight).catch(() => 1 as const)] as const))
    for (const [tenantId, weight] of weighed) {
      if (weight === undefined || this.closed) continue
      seen.add(tenantId)
      try {
        const lease = await this.options.store.takeWebhookLease(this.role(tenantId), this.options.holder, this.ms, weight)
        const had = this.held.has(tenantId)
        // Stopped meanwhile: a lease taken is kept for stop() to give back, nothing more.
        if (this.closed) {
          if (lease) this.held.set(tenantId, { writeFrom: Date.parse(lease.writeFrom), writeUntil: Date.parse(lease.writeUntil), generation: lease.generation })
          return
        }
        if (!lease) {
          if (had) this.options.logger.warn({ tenantId }, `${this.label}: another Gateway writes them now`)
          this.held.delete(tenantId)
          continue
        }
        this.held.set(tenantId, { writeFrom: Date.parse(lease.writeFrom), writeUntil: Date.parse(lease.writeUntil), generation: lease.generation })
        if (!had) {
          this.options.logger.info({ tenantId, from: lease.writeFrom, weight }, `${this.label}: written by this Gateway`)
          this.whenWritable(tenantId)
        }
      } catch (err) {
        this.held.delete(tenantId)
        this.options.logger.error({ err, tenantId }, `${this.label}: their lease not renewed`)
      }
    }
    // A tenant no longer this Gateway's to write (its voicemail server gone): its lease is not renewed, it lapses.
    for (const tenantId of [...this.held.keys()]) if (!seen.has(tenantId)) this.held.delete(tenantId)
  }

  /** onLead once the window of the lease taken opens (what the holder before could still write is done). */
  private whenWritable(tenantId: string) {
    clearTimeout(this.timers.get(tenantId))
    const lease = this.held.get(tenantId)
    if (!lease || this.closed) return
    const wait = lease.writeFrom + this.skewError - this.clock()
    if (wait <= 0) {
      this.timers.delete(tenantId)
      this.options.onLead(tenantId)
      return
    }
    const t = setTimeout(() => this.whenWritable(tenantId), Math.ceil(wait) + 1)
    t.unref()
    this.timers.set(tenantId, t)
  }

  /** Stops renewing, and gives back the leases held: another Gateway writes from a third of the lease later. */
  async stop() {
    this.closed = true
    clearInterval(this.timer)
    for (const t of this.timers.values()) clearTimeout(t)
    await this.renewal?.catch(() => undefined)
    for (const tenantId of [...this.held.keys()]) await this.options.store.takeWebhookLease(this.role(tenantId), this.options.holder, 0).catch(() => undefined)
    this.held.clear()
  }
}
