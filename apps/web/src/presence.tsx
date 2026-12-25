import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { MyPresence } from '@twake/telephony-client'
import type { ChosenStatus } from './callRules.js'
import { useGateway } from './gateway.js'

/** 404: no telephony platform for this organisation (or no extension): nothing to choose. */
type Reading = 'loading' | 'ready' | 'absent' | 'failed'

interface MyStatus {
  presence: MyPresence | null
  reading: Reading
  /** Rejects with the Gateway's refusal; the status shown stays as it was. */
  choose: (status: ChosenStatus, options?: { until?: string; message?: string }) => Promise<MyPresence>
}

const PresenceContext = createContext<MyStatus>({ presence: null, reading: 'absent', choose: () => Promise.reject(new Error('no PresenceProvider')) })

/** The hour "until tomorrow" ends at. */
export const DAY_STARTS_AT = 8

/** setTimeout fires at once beyond this. */
const LONGEST_TIMER_MS = 2 ** 31 - 1

/** The person's own status, one for the whole app: chosen in one place or another tab, every place shows it. */
export const PresenceProvider = ({ children }: { children: ReactNode }) => {
  const { client, me, onEvent, onConnected } = useGateway()
  const [presence, setPresence] = useState<MyPresence | null>(null)
  const [reading, setReading] = useState<Reading>('loading')
  // The answer of an older request never replaces that of a newer one.
  const latest = useRef(0)
  const userId = me?.id
  const suspended = me?.phone === 'suspended'
  const read = useCallback(() => {
    const mine = ++latest.current
    client.getPresence().then(
      answer => {
        if (mine !== latest.current) return
        setPresence(answer)
        setReading('ready')
      },
      (err: unknown) => {
        if (mine !== latest.current) return
        if ((err as { status?: unknown } | null)?.status === 404) {
          setPresence(null)
          setReading('absent')
        } else setReading(before => (before === 'ready' ? before : 'failed'))
      }
    )
  }, [client])
  useEffect(() => {
    if (!userId) return
    // Not left to onConnected alone: the live connection may never open.
    read()
    const stops = [onConnected(read), onEvent(event => event.type === 'presence.changed' && event.payload.userId === userId && read())]
    return () => stops.forEach(stop => stop())
    // suspended: a suspended organisation has no status to read, until it has seats again.
  }, [userId, suspended, onConnected, onEvent, read])

  const until = presence?.choice?.until
  useEffect(() => {
    if (!until) return
    const timer = setTimeout(read, Math.min(Math.max(Date.parse(until) - Date.now(), 0) + 1_000, LONGEST_TIMER_MS))
    return () => clearTimeout(timer)
  }, [until, read])

  const choose = useCallback<MyStatus['choose']>(
    async (status, options) => {
      const answer = await client.setPresence(status, options)
      latest.current++
      setPresence(answer)
      setReading('ready')
      return answer
    },
    [client]
  )
  const value = useMemo(() => ({ presence, reading, choose }), [presence, reading, choose])
  return <PresenceContext.Provider value={value}>{children}</PresenceContext.Provider>
}

export const useMyPresence = () => useContext(PresenceContext)

export const inAnHour = (now = new Date()) => new Date(now.getTime() + 3_600_000).toISOString()

export const tomorrowMorning = (now = new Date()) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, DAY_STARTS_AT).toISOString()
