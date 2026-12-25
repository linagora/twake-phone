/** Organisations whose registrations are read at the same time: past about a hundred, the MI loses requests. */
const AT_ONCE = 8

/** Reads the state of one OpenSIPS for the providers of all its organisations, which start together after a restart. */
export class StateReader {
  private static readonly byMi = new Map<string, StateReader>()
  private free = AT_ONCE
  private readonly turns: (() => void)[] = []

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
}
