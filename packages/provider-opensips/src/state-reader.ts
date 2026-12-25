import { MI_UNREADABLE, parseDlgPage, type OpensipsEvents } from './events.js'

type Dialog = ReturnType<typeof parseDlgPage>['dialogs'][number]

interface Waiting {
  events: OpensipsEvents
  take: (dialog: Dialog) => void
  resolve: (unread: number) => void
  reject: (err: unknown) => void
}

/** An index no dialog has: the answer holds their number alone. */
const PAST_THE_LAST = 2_000_000_000
/** Organisations whose registrations are read at the same time: past about a hundred, the MI loses requests. */
const AT_ONCE = 8

export const unlessTooLong = (err: unknown): undefined => {
  if ((err as { code?: unknown }).code !== MI_UNREADABLE) throw err
}

/** Reads the state of one OpenSIPS for the providers of all its organisations, which start together after a restart. */
export class StateReader {
  private static readonly byMi = new Map<string, StateReader>()
  private free = AT_ONCE
  private readonly turns: (() => void)[] = []
  private waiting: Waiting[] = []
  private reading = false

  static of(miUrl: string): StateReader {
    const reader = this.byMi.get(miUrl) ?? new StateReader()
    this.byMi.set(miUrl, reader)
    return reader
  }

  async inTurn(read: () => Promise<void>) {
    if (this.free > 0) this.free--
    else await new Promise<void>(resolve => this.turns.push(resolve))
    try {
      await read()
    } finally {
      const next = this.turns.shift()
      if (next) next()
      else this.free++
    }
  }

  /**
   * Hands `take` each dialog of OpenSIPS, of every organisation, in a reading that starts after this call. Returns how
   * many could not be read: their answer does not fit in one datagram.
   */
  dialogs(events: OpensipsEvents, take: (dialog: Dialog) => void): Promise<number> {
    return new Promise((resolve, reject) => {
      this.waiting.push({ events, take, resolve, reject })
      if (!this.reading) void this.readForAll()
    })
  }

  private async readForAll() {
    this.reading = true
    while (this.waiting.length) {
      // Who asks from here on waits for the next reading: the pages this one is past may lack a call that began since.
      const readers = new Set(this.waiting)
      this.waiting = []
      await this.readFor(readers, 2)
    }
    this.reading = false
  }

  /**
   * A reading that fails may be the fault of the one it goes through: the others get one more, through another. One that
   * closed does not count: several may close together.
   */
  private async readFor(readers: Set<Waiting>, attempts: number): Promise<void> {
    const [through] = readers
    if (!through) return
    try {
      const unread = await this.readDialogs(through.events, dialog => {
        for (const r of readers) {
          try {
            r.take(dialog)
          } catch (err) {
            readers.delete(r)
            r.reject(err)
          }
        }
      })
      for (const r of readers) r.resolve(unread)
    } catch (err) {
      through.reject(err)
      readers.delete(through)
      const left = through.events.closed ? attempts : attempts - 1
      if (left > 0) return this.readFor(readers, left)
      for (const r of readers) r.reject(err)
    }
  }

  /**
   * One dialog a page, up then down: one that ends moves the next ones down a place (the way up misses one), one that
   * starts moves them up (the way down would).
   */
  private async readDialogs(events: OpensipsEvents, take: (dialog: Dialog) => void) {
    const seen = new Set<string>()
    let { count } = parseDlgPage(await events.call('dlg_list_ctx', { index: PAST_THE_LAST, counter: 1 }))
    let unread = 0
    const read = async (index: number) => {
      const answer = await events.call('dlg_list_ctx', { index, counter: 1 }).catch(unlessTooLong)
      if (answer === undefined) {
        unread++
        return
      }
      const page = parseDlgPage(answer)
      count = page.count
      for (const dialog of page.dialogs) {
        // A call from one organisation to another through an operator that keeps its Call-ID has a dialog in each.
        const key = JSON.stringify([dialog.tenant, dialog.callid])
        if (seen.has(key)) continue
        seen.add(key)
        take(dialog)
      }
    }
    for (let index = 0; index < count; index++) await read(index)
    unread = 0
    for (let index = count - 1; index >= 0; index--) await read(index)
    return unread
  }
}
