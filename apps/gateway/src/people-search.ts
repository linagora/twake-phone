import { LIMIT, type Contact } from './contact-search.js'
import type { Colleague } from './member-names.js'

type Person = Partial<Colleague>

/** Letters that Unicode does not split into a plain one and a mark. */
const PLAIN: Record<string, string> = { ł: 'l', ø: 'o', đ: 'd', ß: 'ss', æ: 'ae', œ: 'oe', ı: 'i' }

const fold = (text: string) =>
  text
    .normalize('NFD')
    .toLowerCase()
    .replace(/[\p{M}'’ʼ`]/gu, '')
    .replace(/[łøđßæœı]/g, c => PLAIN[c]!)
    .replace(/[\p{Pd}\s]+/gu, ' ')

/** Every word of `q` is in the name or before the @: a domain, which all the colleagues share, would find them all. */
const matcher = (q: string) => {
  const words = fold(q).split(' ').filter(Boolean)
  const email = q.toLowerCase()
  return (person: Person) => {
    const text = fold(`${person.name ?? ''} ${person.email?.split('@')[0] ?? ''}`)
    return (words.length > 0 && words.every(w => text.includes(w))) || !!person.email?.startsWith(email)
  }
}

/** One row for each email: those who can be called, then the other colleagues, then the other contacts. */
export const mergePeople = (q: string, contacts: Contact[] = [], members = new Map<string, Person | undefined>()): Person[] => {
  const matches = matcher(q)
  const colleagues = [...members.values()].filter((m): m is Person => !!m && matches(m)).sort((a, b) => (a.name ?? a.email ?? '').localeCompare(b.name ?? b.email ?? ''))
  const rows = new Map<unknown, Person>(colleagues.map(m => [m.email, m]))
  for (const { name, emails } of contacts) {
    const member = emails.map(e => members.get(e)).find(m => m)
    const email = member?.email ?? emails[0]
    const key = email ?? Symbol()
    rows.set(key, { ...(name ? { name } : {}), ...(email ? { email } : {}), ...rows.get(key), ...member })
  }
  return [...rows.values()].sort((a, b) => Number(!a.extension) - Number(!b.extension)).slice(0, LIMIT)
}
