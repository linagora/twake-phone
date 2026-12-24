import { createServer } from 'node:http'
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client'
import type { Store } from './store/types.js'

const seconds = (start: bigint) => Number(process.hrtime.bigint() - start) / 1e9

/** The alerts (`param`) whose count is of the callers of every organisation together. */
export const PLATFORM_ALERTS = ['meet-calls', 'pin-tries', 'calls-all', 'hidden-all']

/**
 * What a Gateway measures. Labels say what kind of thing happened (a route template, a status), never who or which
 * call: a tenant, a user, an extension, a number or a call id would be one series each and would leak.
 */
export const createMetrics = () => {
  const register = new Registry()
  collectDefaultMetrics({ register, prefix: 'twakephone_' })
  const requests = new Counter({ name: 'twakephone_http_requests_total', help: 'HTTP requests by route template and status', labelNames: ['route', 'status'], registers: [register] })
  const duration = new Histogram({
    name: 'twakephone_http_request_duration_seconds',
    help: 'HTTP request duration by route template',
    labelNames: ['route'],
    buckets: [0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [register]
  })
  const sockets = new Gauge({ name: 'twakephone_websocket_connections', help: 'Open WebSocket connections', registers: [register] })
  const providerErrors = new Counter({ name: 'twakephone_provider_errors_total', help: 'Calls to a telephony provider that failed, and event streams that were lost', registers: [register] })
  const dbDuration = new Histogram({
    name: 'twakephone_db_query_duration_seconds',
    help: 'Duration of the queries to the store',
    buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5],
    registers: [register]
  })
  const dbErrors = new Counter({ name: 'twakephone_db_query_errors_total', help: 'Queries to the store that failed', registers: [register] })
  const platformAlerts = new Counter({
    name: 'twakephone_platform_alerts_total',
    help: 'Alerts about the callers of all organisations together: the access number of the rooms, the mailboxes',
    labelNames: ['param'],
    registers: [register]
  })
  // At 0 from the start: Prometheus's increase() misses a series that appears at 1.
  for (const param of PLATFORM_ALERTS) platformAlerts.inc({ param }, 0)
  const active = new Set<string>()
  new Gauge({
    name: 'twakephone_calls_active',
    help: 'Calls that rang or were answered and have not ended, as the provider events told',
    registers: [register],
    collect() {
      this.set(active.size)
    }
  })
  return {
    render: () => register.metrics(),
    contentType: register.contentType,
    /** `route`: the Fastify route template, or undefined for a path no route matched (one series). */
    request: (route: string | undefined, status: number, elapsedSec: number) => {
      requests.inc({ route: route ?? 'unmatched', status: String(status) })
      duration.observe({ route: route ?? 'unmatched' }, elapsedSec)
    },
    socketOpened: () => sockets.inc(),
    socketClosed: () => sockets.dec(),
    providerError: () => providerErrors.inc(),
    platformAlert: (param: string) => platformAlerts.inc({ param }),
    call: (id: string, ended: boolean) => void (ended ? active.delete(id) : active.add(id)),
    /** The store, each of its methods timed, and counted when it rejects. */
    store: <S extends Store>(store: S): S =>
      new Proxy(store, {
        get(target, name, receiver) {
          const value: unknown = Reflect.get(target, name, receiver)
          if (typeof value !== 'function') return value
          // runExclusive holds its lock for a whole periodic job: its time and the job's failures are not queries.
          if (name === 'runExclusive') return (value as (...a: unknown[]) => unknown).bind(target)
          return (...args: unknown[]): unknown => {
            const start = process.hrtime.bigint()
            const result: unknown = (value as (...a: unknown[]) => unknown).apply(target, args)
            if (!(result instanceof Promise)) return result
            return result.then(
              (v: unknown) => {
                dbDuration.observe(seconds(start))
                return v
              },
              (err: unknown) => {
                dbDuration.observe(seconds(start))
                dbErrors.inc()
                throw err
              }
            )
          }
        }
      })
  }
}
export type Metrics = ReturnType<typeof createMetrics>

/** The metrics on a port of their own, GET /metrics only: the public listener never carries them. */
export const serveMetrics = async (metrics: Metrics, { port, host = '0.0.0.0' }: { port: number; host?: string }) => {
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url?.split('?')[0] !== '/metrics') return void res.writeHead(404).end()
    metrics.render().then(
      body => res.writeHead(200, { 'content-type': metrics.contentType }).end(body),
      () => res.writeHead(500).end()
    )
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, host, resolve))
  return {
    port: (server.address() as { port: number }).port,
    close: () =>
      new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
  }
}

/** METRICS_PORT: unset or empty means no listener. */
export const metricsPortFromEnv = (env: Record<string, string | undefined>) => {
  const raw = env.METRICS_PORT
  if (!raw) return undefined
  const port = /^\d+$/.test(raw) ? Number(raw) : NaN
  if (!(port >= 1 && port <= 65535)) throw new Error(`METRICS_PORT must be a port number from 1 to 65535, got ${JSON.stringify(raw)}`)
  return port
}
