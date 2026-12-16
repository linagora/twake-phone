import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { buildApp } from './app.js'
import { ProviderRegistry } from './registry.js'
import { installShutdown } from './shutdown.js'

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

// The process is a stand-in: only `once('SIGTERM')` and `exit` are used by the handler.
const fakeProcess = () => {
  const proc = new EventEmitter() as EventEmitter & { exit: (code: number) => void; exits: number[] }
  proc.exits = []
  proc.exit = code => void proc.exits.push(code)
  return proc
}
const until = async (cond: () => boolean) => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise(r => setTimeout(r, 20))
}

describe('graceful shutdown on SIGTERM', () => {
  it('closes the open event sockets, stops accepting, then exits 0', async () => {
    const { app, port } = await listening()
    const ws = await openSocket(port)
    const closed = new Promise<void>(resolve => (ws.onclose = () => resolve()))
    const proc = fakeProcess()
    installShutdown(app, proc)

    proc.emit('SIGTERM')
    await closed
    await until(() => proc.exits.length > 0)

    expect(proc.exits).toEqual([0])
    expect(app.server.listening).toBe(false)
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow()
  })

  it('exits once when SIGTERM arrives twice', async () => {
    const { app } = await listening()
    const proc = fakeProcess()
    installShutdown(app, proc)
    proc.emit('SIGTERM')
    proc.emit('SIGTERM')
    await until(() => proc.exits.length > 0)
    await new Promise(r => setTimeout(r, 100))
    expect(proc.exits).toEqual([0])
  })
})
