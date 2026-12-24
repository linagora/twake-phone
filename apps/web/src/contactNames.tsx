import { helloMessage, lookupMessage, parseAppMessage } from '@linagora/twake-embed'
import { toDialTarget } from '@twake/telephony-client'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

interface ContactNames {
  nameOf: (number: string) => string | undefined
  ask: (number: string) => void
}

const ContactNamesContext = createContext<ContactNames>({ nameOf: () => undefined, ask: () => undefined })

/** A number of the public network, always written the same way; undefined for an extension or a hidden number. */
const outsideNumber = (number: string) => {
  const target = toDialTarget(number)
  return target?.startsWith('+') ? target : undefined
}

/**
 * How long the page may leave its questions without an answer before a later one loads it again: Twake Contacts was
 * down, or the person was not signed in to it. Its first answer waits until it has read every contact.
 */
export const RELOAD_AFTER_MS = 120_000

/** The names Twake Contacts gives to the numbers from outside, asked to its page (`url`) in a hidden frame. */
export const ContactNamesProvider = ({ url, children }: { url: string | undefined; children: ReactNode }) => {
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map())
  const [loads, setLoads] = useState(0)
  /** Since when the page owes an answer; 0 before the first question, which loads it. */
  const waitingSince = useRef(0)
  const frame = useRef<HTMLIFrameElement>(null)
  const ready = useRef(false)
  /** Whether each number asked about has its name. The number is the id of its question. */
  const answered = useRef(new Map<string, boolean>())
  const origin = url && new URL(url).origin

  const post = useCallback(
    (number: string) => {
      if (origin) frame.current?.contentWindow?.postMessage(lookupMessage(number, number), origin)
    },
    [origin]
  )
  const ask = useCallback(
    (number: string) => {
      if (answered.current.get(number)) return
      const now = Date.now()
      if (waitingSince.current && ![...answered.current.values()].includes(false)) waitingSince.current = now
      if (now - waitingSince.current > RELOAD_AFTER_MS) {
        waitingSince.current = now
        ready.current = false
        setLoads(n => n + 1)
      }
      if (answered.current.has(number)) return
      answered.current.set(number, false)
      if (ready.current) post(number)
    },
    [post]
  )

  useEffect(() => {
    if (!origin) return
    const onMessage = (event: MessageEvent) => {
      const page = frame.current?.contentWindow
      if (!page || event.source !== page || event.origin !== origin) return
      const message = parseAppMessage(event.data)
      if (message?.type === 'twake-embed:ready') {
        ready.current = true
        page.postMessage(helloMessage(), origin)
        for (const [number, done] of answered.current) if (!done) post(number)
      }
      if (message?.type === 'twake-embed:lookup-done' && answered.current.has(message.id)) {
        const { id, name } = message
        if (name) {
          answered.current.set(id, true)
          setNames(known => new Map(known).set(id, name))
        } else {
          // Nobody has the number, or the search failed: the page does not say which, so ask again next time.
          answered.current.delete(id)
        }
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [origin, post])

  const value = useMemo<ContactNames>(() => ({ nameOf: number => names.get(outsideNumber(number) ?? ''), ask }), [names, ask])
  return (
    <ContactNamesContext.Provider value={value}>
      {children}
      {url && loads ? <iframe key={loads} ref={frame} src={url} title="Twake Contacts" hidden /> : null}
    </ContactNamesContext.Provider>
  )
}

/** Gives the names known so far: a number is shown without waiting for its name. */
export const useContactNames = (numbers: readonly string[] = []) => {
  const { nameOf, ask } = useContext(ContactNamesContext)
  const outside = numbers.flatMap(n => outsideNumber(n) ?? []).join(' ')
  useEffect(() => {
    if (outside) outside.split(' ').forEach(ask)
  }, [outside, ask])
  return nameOf
}
