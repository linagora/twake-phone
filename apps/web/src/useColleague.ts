import type { Person } from '@twake/telephony-client'
import { useEffect, useState } from 'react'
import { useGateway } from './gateway.js'

/** The colleague who has this number, undefined until the Gateway answers, and when nobody has it or it does not answer. */
export const useColleague = (number: string | undefined): Person | undefined => {
  const { client } = useGateway()
  const [found, setFound] = useState<{ number: string; person: Person | undefined }>()
  useEffect(() => {
    if (!number) return
    let cancelled = false
    client.findColleague(number).then(
      person => !cancelled && setFound({ number, person }),
      () => undefined
    )
    return () => {
      cancelled = true
    }
  }, [client, number])
  return found?.number === number ? found?.person : undefined
}
