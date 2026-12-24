import { EventEmitter } from 'node:events'
import { handleSignals } from '@linagora/twake-node-server'
import { describe, expect, it } from 'vitest'
import { buildApp } from './app.js'
import { ProviderRegistry } from './registry.js'
import { drain } from './shutdown.js'

const listening = async () => {
  process.env.AUTH_MODE = 'dev'
  const app = await buildApp(new ProviderRegistry([]))
  await app.listen({ host: '127.0.0.1', port: 0 })
  const port = (app.server.address() as { port: number }).port
  return { app, port }
}

const openSocket = (port: number) =>
  new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws?user=alice`)
    ws.onmessage = () => resolve(ws)
    ws.onerror = () => reject(new Error('socket refused'))
  })

describe('graceful shutdown on SIGTERM', () => {
  it('closes the open event sockets, stops accepting, then exits 0', async () => {
    const { app, port } = await listening()
    const ws = await openSocket(port)
    const closed = new Promise<number>(resolve => (ws.onclose = event => resolve(event.code)))
    const signals = new EventEmitter()
    const exited = new Promise<number>(resolve =>
      handleSignals({ log: app.log, deadlineMs: 5_000, signals, exit: resolve }).started(() => drain(app))
    )

    signals.emit('SIGTERM')

    expect(await closed).toBe(1001)
    expect(await exited).toBe(0)
    expect(app.server.listening).toBe(false)
    await expect(fetch(`http://127.0.0.1:${port}/health/live`)).rejects.toThrow()
  })

  it('exits 1 when the shutdown outlasts its deadline', async () => {
    const { app } = await listening()
    const signals = new EventEmitter()
    const exited = new Promise<number>(resolve =>
      handleSignals({ log: app.log, deadlineMs: 20, signals, exit: resolve }).started(() => new Promise(() => {}))
    )

    signals.emit('SIGTERM')

    expect(await exited).toBe(1)
    await app.close()
  })
})
