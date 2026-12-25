import { useEffect, useState } from 'react'
import { useGateway } from './gateway.js'
import { Reloader } from './reload.js'

/**
 * Something of the Gateway a page needs once: asked until it answers (with a backoff during an outage, and when the
 * event stream is back), then never again, so that nothing the person types is overwritten. `error` is why there is
 * no `value` yet. `read` must be stable: another one is another thing to read.
 */
export const useUntilRead = <T>(read: () => Promise<T>) => {
  const { onConnected } = useGateway()
  const [state, setState] = useState<{ value?: T; error?: unknown }>({})
  useEffect(() => {
    const reader = new Reloader(
      read,
      value => {
        reader.stop()
        setState({ value })
      },
      error => setState({ error })
    )
    reader.request()
    const stopConnected = onConnected(() => reader.request())
    return () => {
      reader.stop()
      stopConnected()
    }
  }, [read, onConnected])
  return state
}
