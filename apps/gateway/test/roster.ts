import { MemberAccounts, type MemberAccountsOptions } from '../src/member-events.js'
import type { Store } from '../src/store/types.js'

export type Person = { id: string; displayName: string; numbers: { type: 'extension'; number: string }[] }

/**
 * The members of an organisation as the platform tells of them: `run` applies the events of what changed in `people`
 * since the last run, those who left first.
 */
export class Roster {
  readonly accounts: MemberAccounts
  private told = new Map<string, { displayName: string; extension: string }>()
  private at = Date.now()

  constructor(
    store: Store,
    private readonly people: () => Person[],
    reserved: MemberAccountsOptions['reserved'] = async () => []
  ) {
    this.accounts = new MemberAccounts({ store, reserved })
  }

  async run() {
    const now = new Map(this.people().map(p => [p.id, { displayName: p.displayName, extension: p.numbers[0]?.number ?? '' }]))
    for (const id of this.told.keys()) if (!now.has(id)) await this.say('deleted', id)
    for (const [id, member] of now) {
      const before = this.told.get(id)
      if (!before) await this.say('created', id, member)
      else if (before.displayName !== member.displayName || before.extension !== member.extension) await this.say('updated', id, member)
    }
    this.told = now
  }

  private say(event: string, uuid: string, member: object = {}) {
    return this.accounts.apply(`b2b.member.${event}`, { organizationId: 'A', uuid, username: uuid, ...member, timestamp: new Date(++this.at).toISOString() })
  }
}
