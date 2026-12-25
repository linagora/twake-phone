import { useEffect, useState } from 'react'
import { useGateway } from './gateway.js'
import { Reloader } from './reload.js'

/**
 * Something of the Gateway a page needs once: asked until it answers (with a backoff during an outage, and when the
 * event stream is back), then never again, so that nothing the person types is overwritten. Only the end of a
 * suspension asks again: what a suspended organisation is told it does not have, it has again. `error` is why there
 * is no `value` yet. `read` must be stable: another one is another thing to read.
 */
export const useUntilRead = <T>(read: () => Promise<T>) => {
  const { me, onConnected } = useGateway()
  const [state, setState] = useState<{ value?: T; error?: unknown }>({})
  const suspended = me?.phone === 'suspended'
  const [before, setBefore] = useState({ suspended, returns: 0 })
  if (before.suspended !== suspended) setBefore({ suspended, returns: before.returns + (suspended ? 0 : 1) })
  const { returns } = before
  useEffect(() => {
    const reader = new Reloader(
      read,
      value => {
        reader.stop()
        setState({ value })
      },
      error => setState(known => ('value' in known ? known : { error }))
    )
    reader.request()
    const stopConnected = onConnected(() => reader.request())
    return () => {
      reader.stop()
      stopConnected()
    }
  }, [read, returns, onConnected])
  return state
}
