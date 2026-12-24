import type { Person } from '@twake/telephony-client'
import { useEffect, useState } from 'react'
import { useGateway } from './gateway.js'

/** Whom the Gateway gave last: a call that ends is said once, with the name its window already had. */
const lastGiven = new WeakMap<object, Map<string, Person | undefined>>()

/** The colleague who has this number, undefined until the Gateway first answers, and when nobody has it or it does not answer. */
export const useColleague = (number: string | undefined): Person | undefined => {
  const { client } = useGateway()
  const [found, setFound] = useState<{ number: string; person: Person | undefined }>()
  useEffect(() => {
    if (!number) return
    let cancelled = false
    client.findColleague(number).then(
      person => {
        const given = lastGiven.get(client) ?? new Map<string, Person | undefined>()
        lastGiven.set(client, given.set(number, person))
        if (!cancelled) setFound({ number, person })
      },
      () => undefined
    )
    return () => {
      cancelled = true
    }
  }, [client, number])
  if (!number) return undefined
  return found?.number === number ? found.person : lastGiven.get(client)?.get(number)
}
