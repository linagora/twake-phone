// @vitest-environment jsdom
import { act, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AppConfig } from './config.js'
import { GatewayProvider, useGateway } from './gateway.js'

let options: { onInactive?: () => void } | undefined
let getMe: () => Promise<unknown>
let stops = 0
let tell: (event: { type: string }) => void
let opened: () => void
vi.mock('@twake/telephony-client', async original => ({
  ...(await original<typeof import('@twake/telephony-client')>()),
  TelephonyClient: class {
    constructor(given: { onInactive?: () => void }) {
      options = given
    }
    getMe = () => getMe()
    connect = (onEvent: (event: { type: string }) => void, given: { onOpen: () => void }) => {
      tell = onEvent
      opened = given.onOpen
      return () => void stops++
    }
  }
}))
const auth = { state: { status: 'signed-in' }, getToken: async () => 'token' }
vi.mock('./auth/AuthProvider.js', () => ({ useAuth: () => auth }))

let seen: ReturnType<typeof useGateway>
const Probe = () => {
  const gateway = useGateway()
  useEffect(() => {
    seen = gateway
  })
  return null
}
let unmount = () => {}
const open = async () => {
  const root = createRoot(document.createElement('div'))
  unmount = () => act(() => root.unmount())
  await act(async () =>
    root.render(
      <GatewayProvider config={{ gatewayUrl: 'https://gw.example.test' } as AppConfig}>
        <Probe />
      </GatewayProvider>
    )
  )
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  stops = 0
})
afterEach(() => {
  unmount()
  vi.useRealTimers()
})

it('says the member is no longer active when /me is refused for it, with no error to show', async () => {
  getMe = async () => Promise.reject(Object.assign(new Error('Gateway 403 on /me'), { status: 403, code: 'MEMBER_INACTIVE', detail: 'no longer active' }))
  await open()
  expect(seen.inactive).toBe(true)
  expect(seen.meError).toBeNull()
})

it('says it when the client hears it later, from the stream or from any request', async () => {
  getMe = async () => ({ id: 'alice', displayName: 'Alice', extension: '101' })
  await open()
  expect(seen.inactive).toBe(false)
  expect(stops).toBe(0)
  act(() => options!.onInactive!())
  expect(seen.inactive).toBe(true)
  // The stream is closed, and not opened again.
  expect(stops).toBe(1)
})

it('reads /me again when the Gateway says the phone of the organisation changed: suspended, then back', async () => {
  const alice = { id: 'alice', displayName: 'Alice', extension: '101' }
  getMe = async () => alice
  await open()
  expect(seen.me).toEqual(alice)
  getMe = async () => ({ ...alice, phone: 'suspended' })
  await act(async () => tell({ type: 'presence.changed' }))
  expect(seen.me).toEqual(alice)
  await act(async () => tell({ type: 'phone.changed' }))
  expect(seen.me).toEqual({ ...alice, phone: 'suspended' })
  getMe = async () => alice
  await act(async () => tell({ type: 'phone.changed' }))
  expect(seen.me).toEqual(alice)
  // A read that fails leaves what was known.
  getMe = async () => Promise.reject(new Error('Gateway 503 on /me'))
  await act(async () => tell({ type: 'phone.changed' }))
  expect(seen.me).toEqual(alice)
  expect(seen.meError).toBeNull()
})

it('keeps the answer of the /me asked last when an older one comes after it', async () => {
  const alice = { id: 'alice', displayName: 'Alice', extension: '101' }
  getMe = async () => alice
  await open()
  const answers: ((me: unknown) => void)[] = []
  getMe = () => new Promise(resolve => answers.push(resolve))
  await act(async () => tell({ type: 'phone.changed' }))
  await act(async () => tell({ type: 'phone.changed' }))
  await act(async () => answers[1]!(alice))
  await act(async () => answers[0]!({ ...alice, phone: 'suspended' }))
  expect(seen.me).toEqual(alice)
})

it('reads /me again when the stream comes back, not when it opens first', async () => {
  const alice = { id: 'alice', displayName: 'Alice', extension: '101' }
  getMe = async () => alice
  await open()
  getMe = async () => ({ ...alice, phone: 'suspended' })
  await act(async () => opened())
  expect(seen.me).toEqual(alice)
  await act(async () => opened())
  expect(seen.me).toEqual({ ...alice, phone: 'suspended' })
})

const down = Object.assign(new Error('Gateway 503 on /me'), { status: 503 })
/** Longer than the longest wait between two tries. */
const wait = () => act(() => vi.advanceTimersByTimeAsync(31_000))

it('says the Gateway is down as the app opens, and asks /me again until it answers, without the error', async () => {
  vi.useFakeTimers()
  const asked = vi.fn(async () => Promise.reject(down))
  getMe = asked
  await open()
  expect(seen.inactive).toBe(false)
  expect(seen.meError).toBe('Gateway 503 on /me')
  await wait()
  expect(asked.mock.calls.length).toBeGreaterThan(1)
  expect(seen.meError).toBe('Gateway 503 on /me')
  const alice = { id: 'alice', displayName: 'Alice', extension: '101' }
  const answered = vi.fn(async () => alice)
  getMe = answered
  await wait()
  expect([seen.me, seen.meError]).toEqual([alice, null])
  await wait()
  expect(answered).toHaveBeenCalledTimes(1)
})

it('asks /me again as soon as the stream opens after a first /me that failed', async () => {
  vi.useFakeTimers()
  getMe = async () => Promise.reject(down)
  await open()
  const alice = { id: 'alice', displayName: 'Alice', extension: '101' }
  getMe = async () => alice
  await act(async () => opened())
  expect([seen.me, seen.meError]).toEqual([alice, null])
})

it('shows the error and goes on asking when the first /me fails after a newer one was asked, and that one fails too', async () => {
  vi.useFakeTimers()
  const failures: ((err: unknown) => void)[] = []
  getMe = () => new Promise((_, reject) => failures.push(reject))
  await open()
  await act(async () => tell({ type: 'phone.changed' }))
  await act(async () => failures[0]!(down))
  expect(seen.meError).toBeNull()
  await act(async () => failures[1]!(down))
  expect(seen.meError).toBe('Gateway 503 on /me')
  await wait()
  expect(failures).toHaveLength(3)
})

it.each([
  ['a refusal', { status: 404 }, 'Gateway 4xx on /me'],
  ['a member no longer active', { status: 403, code: 'MEMBER_INACTIVE' }, null]
])('does not ask /me again after %s', async (_, answer, error) => {
  vi.useFakeTimers()
  const asked = vi.fn(async () => Promise.reject(Object.assign(new Error('Gateway 4xx on /me'), answer)))
  getMe = asked
  await open()
  await wait()
  expect(asked).toHaveBeenCalledTimes(1)
  expect(seen.meError).toBe(error)
})

it('asks nothing more once the member is no longer active, even while waiting to try again', async () => {
  vi.useFakeTimers()
  const asked = vi.fn(async () => Promise.reject(down))
  getMe = asked
  await open()
  act(() => options!.onInactive!())
  await wait()
  expect(asked).toHaveBeenCalledTimes(1)
  expect(stops).toBe(1)
})
