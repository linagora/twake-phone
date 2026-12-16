import type { FastifyInstance } from 'fastify'
import '@fastify/websocket'

type Signals = { once(signal: 'SIGTERM' | 'SIGINT', handler: () => void): unknown; exit(code: number): unknown }

/**
 * On SIGTERM (or SIGINT), once: stop accepting, tell the event sockets to reconnect elsewhere, finish the requests in
 * flight, exit 0. Without it a rolling update cuts the calls' event stream and the requests mid-answer.
 */
export const installShutdown = (app: FastifyInstance, proc: Signals): void => {
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    for (const socket of app.websocketServer.clients) socket.close(1001, 'shutting down')
    app.close().then(
      () => proc.exit(0),
      (err: unknown) => {
        app.log.error({ err }, 'shutdown failed')
        proc.exit(1)
      }
    )
  }
  proc.once('SIGTERM', stop)
  proc.once('SIGINT', stop)
}
