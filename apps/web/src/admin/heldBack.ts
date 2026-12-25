import { useCallback, useEffect, useRef, useState } from 'react'
import type { AdminAlert, HeldBackMailboxes } from '@twake/telephony-client'
import { useGateway } from '../gateway.js'

const HELD = ['held-back', 'held-back-remove']
export const isHeldBack = (a: Pick<AdminAlert, 'param'>) => HELD.includes(a.param)

/**
 * The mailboxes the platform holds back, read each time a list shows an alert about them: an alert keeps the counts it
 * was raised with, and a confirmation names those of now. `unread` when they could not be read.
 */
export const useHeldBack = (alerts: AdminAlert[] | null) => {
  const { client } = useGateway()
  const [held, setHeld] = useState<HeldBackMailboxes | 'unread' | null>(null)
  const reads = useRef(0)
  const read = useCallback(async () => {
    const mine = ++reads.current
    const answer = await client.getHeldBackMailboxes().catch(() => 'unread' as const)
    if (mine === reads.current) setHeld(answer)
  }, [client])
  useEffect(() => {
    if (alerts?.some(isHeldBack)) void read()
  }, [alerts, read])
  return { held, read }
}
