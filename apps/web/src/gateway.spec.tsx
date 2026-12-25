// @vitest-environment jsdom
import { act, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AppConfig } from './config.js'
import { GatewayProvider, useGateway } from './gateway.js'

let options: { onInactive?: () => void } | undefined
let getMe: () => Promise<unknown>
let stops = 0
vi.mock('@twake/telephony-client', () => ({
  MEMBER_INACTIVE: 'MEMBER_INACTIVE',
  TelephonyClient: class {
    constructor(given: { onInactive?: () => void }) {
      options = given
    }
    getMe = () => getMe()
    connect = () => () => void stops++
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
afterEach(() => unmount())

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

it('keeps any other refusal of /me as an error', async () => {
  getMe = async () => Promise.reject(Object.assign(new Error('Gateway 503 on /me'), { status: 503 }))
  await open()
  expect(seen.inactive).toBe(false)
  expect(seen.meError).toBe('Gateway 503 on /me')
})
