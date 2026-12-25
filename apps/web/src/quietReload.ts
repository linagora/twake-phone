import { fetchServedBuild, isNewBuild } from '@linagora/twake-react-new-version'
import { useEffect, useRef } from 'react'
import { useAuth } from './auth/AuthProvider.js'
import { useGateway } from './gateway.js'

export const MINUTE = 60_000
/** Every page notices a deployment at the same moment, and each reload is a registration: they spread over this long. */
export const SPREAD_MS = 9 * MINUTE
const RELOADED_KEY = 'twakephone.reloadedFor'

const reloadedFor = () => {
  try {
    return sessionStorage.getItem(RELOADED_KEY)
  } catch {
    return null
  }
}
/** False when the browser keeps nothing: the page could not tell that it already reloaded for this build. */
const rememberReload = (build: string) => {
  try {
    sessionStorage.setItem(RELOADED_KEY, build)
    return true
  } catch {
    return false
  }
}

/**
 * Reloads a page that runs another build than the one served, once `isFree` says that nothing would be lost. It looks
 * when the page is shown or hidden and when the event stream opens. Any doubt (no answer, a sign-in that would need
 * the person) leaves the page as it is until the next of these.
 */
export const useQuietReload = (running: string | undefined, isFree: () => boolean, reload = () => window.location.reload()) => {
  const { onConnected } = useGateway()
  const { renewNow } = useAuth()
  const latest = useRef({ isFree, reload })
  // eslint-disable-next-line react-hooks/refs -- the latest value, read by an effect without restarting it
  latest.current = { isFree, reload }

  useEffect(() => {
    if (!running) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    let looking = false
    const wait = (ms: number) => new Promise<void>(resolve => (timer = setTimeout(resolve, ms)))
    const newBuild = async () => {
      const build = await fetchServedBuild()
      return isNewBuild(running, build) && build !== reloadedFor() ? build : null
    }
    const look = async () => {
      // One minute at least: while a deployment goes on, the old build and the new one both answer.
      await wait(MINUTE + Math.random() * SPREAD_MS)
      if (!(await newBuild())) return
      while (!stopped && !latest.current.isFree()) await wait(MINUTE)
      if (stopped) return
      const build = await newBuild()
      if (!build || !(await renewNow()) || stopped || !latest.current.isFree()) return
      if (rememberReload(build)) latest.current.reload()
    }
    const onChance = () => {
      if (looking) return
      looking = true
      void look().finally(() => {
        looking = false
      })
    }
    document.addEventListener('visibilitychange', onChance)
    const stopConnected = onConnected(onChance)
    return () => {
      stopped = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onChance)
      stopConnected()
    }
  }, [running, onConnected, renewNow])
}
