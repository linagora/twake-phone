import { useCallback, useEffect, useRef, useState } from 'react'
import type { AdminAlert, HeldBackCounts, HeldBackMailboxes, MailboxRelease } from '@twake/telephony-client'
import { useGateway } from '../gateway.js'
import { useRefresh } from './ui.js'

const HELD = ['held-back', 'held-back-remove']
export const isHeldBack = (a: Pick<AdminAlert, 'param'>) => HELD.includes(a.param)

/** How long after an answer a confirmation that waits is read again. */
export const HELD_REFRESH_MS = 3_000

/** The last confirmation a synchronisation read. */
export const lastRelease = (held: HeldBackMailboxes): MailboxRelease | undefined => held.releases?.find(r => !r.replaced)

/** `given`: a confirmation given here, or seen waiting: its counts, and the last one a synchronisation read before it. */
type Read = { held: HeldBackMailboxes | 'unread' | null; given?: { counts: HeldBackCounts; after?: string } }
const pendingOf = ({ held, given }: Read) => {
  if (!held || held === 'unread') return undefined
  if (held.release) return { counts: held.heldBack ?? held.release, waitingFor: held.release.waitingFor }
  // Taken by a synchronisation, its result not written yet.
  return given && lastRelease(held)?.at === given.after ? { counts: held.heldBack ?? given.counts, waitingFor: undefined } : undefined
}

/**
 * The mailboxes the platform holds back, read each time a list shows an alert about them: an alert keeps the counts it
 * was raised with, and a confirmation names those of now. `unread` when they could not be read. `pending`: a
 * confirmation that waits, read again until its result is there.
 */
export const useHeldBack = (alerts: AdminAlert[] | null) => {
  const { client } = useGateway()
  const [state, setState] = useState<Read>({ held: null })
  const { held } = state
  const reads = useRef(0)
  const read = useCallback(async () => {
    const mine = ++reads.current
    const answer = await client.getHeldBackMailboxes().catch(() => 'unread' as const)
    if (mine !== reads.current) return
    setState(before => {
      // Not read this time while a confirmation waits: it still waits, and is read again.
      if (answer === 'unread') return pendingOf(before) ? before : { held: answer }
      return { held: answer, given: answer.release ? { counts: answer.release, after: lastRelease(answer)?.at } : before.given }
    })
  }, [client])
  useEffect(() => {
    if (alerts?.some(isHeldBack)) void read()
  }, [alerts, read])
  const confirm = async (counts: HeldBackCounts) => {
    const after = held && held !== 'unread' ? lastRelease(held)?.at : undefined
    await client.releaseHeldBackMailboxes(counts)
    setState(before => ({ ...before, given: { counts, after } }))
    await read()
  }
  const pending = pendingOf(state)
  useRefresh(read, HELD_REFRESH_MS, !!pending)
  return { held, pending, read, confirm }
}
