import { useEffect, useState } from 'react'
import type { Person } from '@twake/telephony-client'
import { useGateway } from './gateway.js'

/** The Gateway refuses a shorter one. */
const MIN_LENGTH = 2
const TYPING_MS = 250

export interface PeopleSearch {
  /** `off`: the platform has no search. `idle`: nothing to search yet. */
  status: 'off' | 'idle' | 'searching' | 'done' | 'failed'
  people: Person[]
}

/** The person's contacts that match what they type. */
export const usePeopleSearch = (query: string): PeopleSearch => {
  const { client, me } = useGateway()
  const q = query.trim()
  const on = !!me?.features?.peopleSearch
  const asked = on && q.length >= MIN_LENGTH
  const [answer, setAnswer] = useState<{ q: string; status: 'done' | 'failed'; people: Person[] } | null>(null)

  useEffect(() => {
    if (!asked) return
    let cancelled = false
    const timer = setTimeout(() => {
      client.searchPeople(q).then(
        people => !cancelled && setAnswer({ q, status: 'done', people }),
        () => !cancelled && setAnswer({ q, status: 'failed', people: [] })
      )
    }, TYPING_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [client, asked, q])

  if (!asked) return { status: on ? 'idle' : 'off', people: [] }
  if (answer?.q === q) return { status: answer.status, people: answer.people }
  // The people found so far stay while the person types on.
  return { status: 'searching', people: answer && q.startsWith(answer.q) ? answer.people : [] }
}
