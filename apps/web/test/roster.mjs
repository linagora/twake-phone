/**
 * The members of an organisation as the platform tells of them: `run` applies the event of each change made to
 * `people` since the last run, those who left first.
 */
export const memberRoster = ({ accounts, tenantId, people }) => {
  let told = new Map()
  let at = Date.now()
  const say = (event, uuid, member = {}) => {
    // Strictly newer each time: an event as old as the last one is not news.
    at = Math.max(at + 1, Date.now())
    return accounts.apply(`b2b.member.${event}`, { organizationId: tenantId, uuid, username: uuid, ...member, timestamp: new Date(at).toISOString() })
  }
  return {
    async run() {
      const now = new Map(people.map(({ id, displayName, extension }) => [id, { displayName, extension }]))
      for (const id of told.keys()) if (!now.has(id)) await say('deleted', id)
      for (const [id, member] of now) {
        const before = told.get(id)
        if (!before) await say('created', id, member)
        else if (before.displayName !== member.displayName || before.extension !== member.extension) await say('updated', id, member)
      }
      told = now
    }
  }
}
