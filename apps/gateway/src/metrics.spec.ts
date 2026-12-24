import type { ProviderFactory, TelephonyProvider } from '@twake/telephony-provider-sdk'
import type { Call, TelephonyEvent } from '@twake/telephony-types'
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.js'
import { createMetrics, metricsPortFromEnv, serveMetrics } from './metrics.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'

process.env.AUTH_MODE = 'dev'

// Decision for this need: the metrics are served on their own port (METRICS_PORT), by `serveMetrics`, never by the
// application of buildApp (so never under /api, never behind the public listener). `createMetrics()` is the one
// registry a Gateway owns; buildApp(registry, { metrics }) feeds it. Without METRICS_PORT nothing listens.

const as = (user: string, tenant = 'acme-secret') => ({ 'x-dev-user': user, 'x-dev-tenant': tenant })
const NUMBER = '+33612345678'
const call = (id: string, state: Call['state']): Call => ({ id, direction: 'inbound', state, remoteNumber: NUMBER })
const event = (type: string, c: Call) => ({ type, timestamp: new Date().toISOString(), payload: { call: c } }) as TelephonyEvent

/** Every sample of a family, `name{labels} value`, labels parsed; histogram `_count`/`_sum`/`_bucket` are other names. */
const samples = (text: string, name: string) =>
  text
    .split('\n')
    .filter(l => l.startsWith(`${name}{`) || l.startsWith(`${name} `))
    .map(l => {
      const m = /^[a-zA-Z_:][a-zA-Z0-9_:]*(?:\{(.*)\})?\s+(\S+)/.exec(l)!
      const labels = Object.fromEntries([...(m[1] ?? '').matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g)].map(x => [x[1], x[2]]))
      return { labels, value: Number(m[2]) }
    })
const total = (text: string, name: string, where: Record<string, string> = {}) =>
  samples(text, name)
    .filter(s => Object.entries(where).every(([k, v]) => s.labels[k] === v))
    .reduce((n, s) => n + s.value, 0)

type Fake = { push: (e: { extension: string; event: TelephonyEvent }) => void; end: () => void }
/** A provider whose events the test sends when it wants, and whose originate can be made to fail. */
const setup = async (opts: { originateFails?: boolean; historyFails?: boolean; subscribeFails?: boolean; sharedPlatform?: boolean } = {}) => {
  const queue: { extension: string; event: TelephonyEvent }[] = []
  let wake: (() => void) | undefined
  let over = false
  const fake: Fake = {
    push: e => {
      queue.push(e)
      wake?.()
    },
    end: () => {
      over = true
      wake?.()
    }
  }
  const factory: ProviderFactory<unknown> = {
    type: 'fake',
    create: () =>
      ({
        getStatus: () => 'CONNECTED',
        getCapabilities: async () => ({ calling: { outbound: true } }) as never,
        subscribe: async function* () {
          if (opts.subscribeFails) throw new Error('OpenSIPS MI does not answer')
          while (!over) {
            if (queue.length) yield queue.shift()!
            else await new Promise<void>(r => (wake = r))
          }
        },
        originate: async () => {
          if (opts.originateFails) throw new Error('OpenSIPS refused')
          return call('placed-1', 'new')
        },
        hold: async () => {},
        close: async () => {}
      }) as unknown as TelephonyProvider
  }
  const store = new MemoryStore()
  await store.upsertMapping({ tenantId: 'acme-secret', userId: 'alice', extension: '4242' })
  if (opts.historyFails) store.listHistory = async () => { throw new Error('connection terminated') }
  const metrics = createMetrics()
  const registry = new ProviderRegistry([{ tenantId: 'acme-secret', type: 'fake', config: {} }], [factory])
  const app = await buildApp(registry, { store, metrics, ...(opts.sharedPlatform ? { sharedPlatform: true } : {}) })
  registry.startAll()
  await new Promise(r => setTimeout(r, 50))
  closers.push(async () => {
    fake.end()
    await app.close()
  })
  return { app, metrics, fake, store }
}
const closers: (() => Promise<void>)[] = []
afterEach(async () => {
  while (closers.length) await closers.pop()!()
})

describe('where the metrics are served', () => {
  it('serves /metrics in the Prometheus text format on its own port', async () => {
    const server = await serveMetrics(createMetrics(), { port: 0, host: '127.0.0.1' })
    closers.push(server.close)
    const res = await fetch(`http://127.0.0.1:${server.port}/metrics`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/)
    const body = await res.text()
    expect(body).toMatch(/^# TYPE twakephone_\w+ (counter|gauge|histogram)$/m)
  })

  it('serves nothing but /metrics on that port', async () => {
    const server = await serveMetrics(createMetrics(), { port: 0, host: '127.0.0.1' })
    closers.push(server.close)
    for (const path of ['/', '/api/v1/me', '/health', '/metrics/extra']) expect((await fetch(`http://127.0.0.1:${server.port}${path}`)).status).toBe(404)
  })

  it('does not expose /metrics on the application, authenticated or not, under /api or not', async () => {
    const { app } = await setup()
    for (const url of ['/metrics', '/api/v1/metrics']) {
      for (const headers of [{}, as('alice')]) expect([url, (await app.inject({ url, headers })).statusCode]).toEqual([url, 404])
    }
  })

  it('listens only when METRICS_PORT is set, and refuses a value that is not a port', () => {
    expect(metricsPortFromEnv({})).toBeUndefined()
    expect(metricsPortFromEnv({ METRICS_PORT: '' })).toBeUndefined()
    expect(metricsPortFromEnv({ METRICS_PORT: '9464' })).toBe(9464)
    for (const bad of ['abc', '0', '70000', '94.5', '-1']) expect(() => metricsPortFromEnv({ METRICS_PORT: bad })).toThrow(/METRICS_PORT/)
  })
})

describe('what is measured', () => {
  it('names every metric twakephone_ and includes the process and runtime defaults', async () => {
    const { metrics } = await setup()
    const text = await metrics.render()
    const names = [...text.matchAll(/^# TYPE (\S+) /gm)].map(m => m[1]!)
    expect(names.length).toBeGreaterThan(5)
    expect(names.filter(n => !n.startsWith('twakephone_'))).toEqual([])
    expect(names).toContain('twakephone_process_cpu_user_seconds_total')
    expect(names).toContain('twakephone_nodejs_heap_size_used_bytes')
  })

  it('counts HTTP requests and times them by route template and status', async () => {
    const { app, metrics } = await setup()
    await app.inject('/health/live')
    await app.inject('/health/live')
    await app.inject({ url: '/api/v1/me', headers: as('alice') })
    await app.inject('/api/v1/me') // 401
    const text = await metrics.render()
    expect(total(text, 'twakephone_http_requests_total', { route: '/health/live', status: '200' })).toBe(2)
    expect(total(text, 'twakephone_http_requests_total', { route: '/api/v1/me', status: '401' })).toBe(1)
    expect(total(text, 'twakephone_http_request_duration_seconds_count', { route: '/health/live' })).toBe(2)
    expect(text).toMatch(/^twakephone_http_request_duration_seconds_bucket\{[^}]*le="/m)
  })

  it('labels a route by its template, never by the ids in the path, and keeps unknown paths in one series', async () => {
    const { app, metrics } = await setup()
    for (const id of ['call-aaa', 'call-bbb']) await app.inject({ method: 'POST', url: `/api/v1/calls/${id}/hold`, headers: as('alice') })
    for (const p of ['/nope-1', '/nope-2', '/wp-admin/x']) await app.inject(p)
    const routes = samples(await metrics.render(), 'twakephone_http_requests_total').map(s => s.labels.route!)
    expect(routes.some(r => /^\/api\/v1\/calls\/:\w+\/hold$/.test(r))).toBe(true)
    expect(routes.filter(r => /call-aaa|call-bbb|nope|wp-admin/.test(r))).toEqual([])
    expect(new Set(routes.filter(r => !r.startsWith('/api'))).size).toBeLessThanOrEqual(1)
  })

  it('follows the open WebSocket connections up and down', async () => {
    const { app, metrics } = await setup()
    await app.listen({ port: 0, host: '127.0.0.1' })
    const port = (app.server.address() as { port: number }).port
    const open = (user: string) =>
      new Promise<WebSocket>(resolve => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws?user=${user}`)
        ws.onmessage = () => resolve(ws)
      })
    const a = await open('alice')
    const b = await open('bob')
    expect(total(await metrics.render(), 'twakephone_websocket_connections')).toBe(2)
    a.close()
    await new Promise(r => setTimeout(r, 100))
    expect(total(await metrics.render(), 'twakephone_websocket_connections')).toBe(1)
    b.close()
    await new Promise(r => setTimeout(r, 100))
    expect(total(await metrics.render(), 'twakephone_websocket_connections')).toBe(0)
  })

  it('counts the errors of the provider: a refused call and a lost event stream', async () => {
    const refused = await setup({ originateFails: true })
    const res = await refused.app.inject({ method: 'POST', url: '/api/v1/calls', headers: as('alice'), payload: { target: '102' } })
    expect(res.statusCode).toBeGreaterThanOrEqual(500)
    expect(total(await refused.metrics.render(), 'twakephone_provider_errors_total')).toBeGreaterThanOrEqual(1)

    const lost = await setup({ subscribeFails: true })
    expect(total(await lost.metrics.render(), 'twakephone_provider_errors_total')).toBeGreaterThanOrEqual(1)
  })

  it('counts the alerts about every caller of the platform and logs them with no organisation named when several share it, and leaves them to the administrators of the only one', async () => {
    const raised = (kind: 'meet' | 'voicemail', param: string) =>
      ({ extension: '4242', event: { type: 'alert.raised', timestamp: '2026-12-25T10:00:00.000Z', payload: { alert: { kind, param, scope: 'tenant', ...(kind === 'meet' ? { number: '8000' } : { extension: '4242' }), value: 101, threshold: 100 } } } }) as { extension: string; event: TelephonyEvent }
    const alerts = [raised('meet', 'meet-calls'), raised('meet', 'pin-tries'), raised('meet', 'pin-tries'), raised('voicemail', 'calls-all'), raised('voicemail', 'hidden-all'), raised('voicemail', 'hidden-calls')]
    const kept = async (store: MemoryStore) => (await store.listAlerts('acme-secret')).map(r => r.alert.param).sort()

    const shared = await setup({ sharedPlatform: true })
    const logged: unknown[][] = []
    const warn = shared.app.log.warn.bind(shared.app.log)
    shared.app.log.warn = (...args: Parameters<typeof warn>) => {
      logged.push(args)
      return warn(...args)
    }
    for (const a of alerts) shared.fake.push(a)
    await expect.poll(() => kept(shared.store)).toEqual(['hidden-calls'])
    const text = await shared.metrics.render()
    expect(samples(text, 'twakephone_platform_alerts_total')).toEqual([
      { labels: { param: 'meet-calls' }, value: 1 },
      { labels: { param: 'pin-tries' }, value: 2 },
      { labels: { param: 'calls-all' }, value: 1 },
      { labels: { param: 'hidden-all' }, value: 1 }
    ])
    expect(logged.filter(([, message]) => /alert: /.test(String(message))).map(([fields, message]) => [message, fields])).toEqual([
      ['platform alert: meet meet-calls', { alert: { kind: 'meet', param: 'meet-calls', value: 101, threshold: 100 } }],
      ['platform alert: meet pin-tries', { alert: { kind: 'meet', param: 'pin-tries', value: 101, threshold: 100 } }],
      ['platform alert: meet pin-tries', { alert: { kind: 'meet', param: 'pin-tries', value: 101, threshold: 100 } }],
      ['platform alert: voicemail calls-all', { alert: { kind: 'voicemail', param: 'calls-all', value: 101, threshold: 100 } }],
      ['platform alert: voicemail hidden-all', { alert: { kind: 'voicemail', param: 'hidden-all', value: 101, threshold: 100 } }],
      ['telephony alert: voicemail hidden-calls', expect.objectContaining({ tenantId: 'acme-secret' })]
    ])

    const alone = await setup()
    for (const a of alerts) alone.fake.push(a)
    await expect.poll(() => kept(alone.store)).toEqual(['calls-all', 'hidden-all', 'hidden-calls', 'meet-calls', 'pin-tries'])
    expect(total(await alone.metrics.render(), 'twakephone_platform_alerts_total')).toBe(0)
  })

  it('times the queries to the store, and counts those that fail', async () => {
    const ok = await setup()
    await ok.app.inject({ url: '/api/v1/calls/history', headers: as('alice') })
    const text = await ok.metrics.render()
    expect(total(text, 'twakephone_db_query_duration_seconds_count')).toBeGreaterThanOrEqual(1)
    expect(total(text, 'twakephone_db_query_errors_total')).toBe(0)

    const ko = await setup({ historyFails: true })
    const res = await ko.app.inject({ url: '/api/v1/calls/history', headers: as('alice') })
    expect(res.statusCode).toBeGreaterThanOrEqual(500)
    expect(total(await ko.metrics.render(), 'twakephone_db_query_errors_total')).toBeGreaterThanOrEqual(1)
  })

  it('counts the calls in progress: up when one rings, back down when it ends', async () => {
    const { metrics, fake } = await setup()
    fake.push({ extension: '4242', event: event('call.ringing', call('c1', 'ringing')) })
    fake.push({ extension: '4242', event: event('call.ringing', call('c2', 'ringing')) })
    await new Promise(r => setTimeout(r, 100))
    expect(total(await metrics.render(), 'twakephone_calls_active')).toBe(2)
    fake.push({ extension: '4242', event: event('call.ended', { ...call('c1', 'ended') }) })
    await new Promise(r => setTimeout(r, 100))
    expect(total(await metrics.render(), 'twakephone_calls_active')).toBe(1)
  })
})

describe('what a label may say', () => {
  it('never carries a tenant, a user, an extension or a phone number, after some traffic', async () => {
    const { app, metrics, fake } = await setup()
    await app.listen({ port: 0, host: '127.0.0.1' })
    const port = (app.server.address() as { port: number }).port
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws?user=alice&tenant=acme-secret`)
    fake.push({ extension: '4242', event: event('call.ringing', call('c1', 'ringing')) })
    await app.inject({ url: '/api/v1/me', headers: as('alice') })
    await app.inject({ method: 'POST', url: '/api/v1/calls', headers: as('alice'), payload: { target: NUMBER } })
    await app.inject({ url: '/api/v1/calls/history', headers: as('alice') })
    await app.inject({ url: `/api/v1/contacts/${NUMBER}`, headers: as('alice') })
    await app.inject({ url: '/api/v1/unknown/4242', headers: as('alice') })
    await app.inject({ url: '/api/v1/me', headers: as('mallory', 'other-tenant') })
    await new Promise(r => setTimeout(r, 100))

    const text = await metrics.render()
    expect(text).toMatch(/^twakephone_http_requests_total\{/m)
    const labelNames = new Set([...text.matchAll(/[{,]([a-zA-Z_][a-zA-Z0-9_]*)="/g)].map(m => m[1]!))
    expect([...labelNames].filter(n => /tenant|user|ext|number|phone|msisdn|caller|callee|did/i.test(n))).toEqual([])
    const values = [...text.matchAll(/[{,][a-zA-Z_][a-zA-Z0-9_]*="((?:[^"\\]|\\.)*)"/g)].map(m => m[1]!)
    for (const secret of ['acme-secret', 'other-tenant', 'alice', 'mallory', '4242', '33612345678', 'c1', 'placed-1']) expect([secret, values.filter(v => v.includes(secret))]).toEqual([secret, []])
    ws.close()
  })
})
