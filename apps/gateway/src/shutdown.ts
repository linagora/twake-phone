import type { FastifyInstance } from 'fastify'
import '@fastify/websocket'

/** The event sockets are told to reconnect elsewhere: `close` waits for the requests in flight, never for a socket. */
export const drain = async (app: FastifyInstance): Promise<void> => {
  for (const socket of app.websocketServer.clients) socket.close(1001, 'shutting down')
  await app.close()
}
