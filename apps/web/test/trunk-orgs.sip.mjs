// The trunks of several organisations on one SIP stack (ADR 0036), without a browser: acme and beta are customers of the
// same operator, which calls from one address, and both have an extension 101 and 102; gamma has no trunk. Same stack
// and variables as trunk.sip.mjs (SIP_UDP, SIP_TRUNK, TRUNK_ADVERTISE, OPENSIPS_DB_URL, OPENSIPS_MI_URL), and
// the stack's TRUNK_DENSITY, to run after it, never at the same time. These steps play LiveKit SIP (SIP_MEET,
// MEET_SIP_USER, MEET_SIP_PASSWORD, MEET_NUMBER, MEET_PIN_TRIES, MEET_CALLS_PER_CALLER, as there) and Wazo's Asterisk
// (SIP_WAZO_LINES, the stack's socket for its lines).
// Fictional numbers only. What it writes is removed at the end.
import { randomBytes } from 'node:crypto'
import { createSocket } from 'node:dgram'
import pg from 'pg'
import { disableRegistration } from '../../../packages/provider-opensips/dist/events.js'
import { OpensipsProvider } from '../../../packages/provider-opensips/dist/index.js'
import { SubscriberProvisioner } from '../../../packages/provider-opensips/dist/subscriber.js'
import { buildApp } from '../../gateway/dist/app.js'
import { encrypt } from '../../gateway/dist/crypto.js'
import { MemberAccounts } from '../../gateway/dist/member-events.js'
import { OrganisationPhones } from '../../gateway/dist/organisation-phones.js'
import { storedOpensipsFactory } from '../../gateway/dist/providers.js'
import { ProviderRegistry } from '../../gateway/dist/registry.js'
import { MemoryStore } from '../../gateway/dist/store/memory.js'
import { sipPhone } from './sip-phone.mjs'
import { startOperator } from './sip-trunk.mjs'

const SIP_UDP = process.env.SIP_UDP ?? '127.0.0.1:5060'
const SIP_TRUNK = process.env.SIP_TRUNK ?? '127.0.0.1:5070'
const TRUNK_ADVERTISE = process.env.TRUNK_ADVERTISE ?? ''
const DB_URL = process.env.OPENSIPS_DB_URL ?? 'postgres://twake:twake@127.0.0.1:54320/twake'
const [miHost, miPort] = (process.env.OPENSIPS_MI_URL ?? 'udp:127.0.0.1:8880').replace(/^udp:/, '').split(':')
const TRUNK_DENSITY = Number(process.env.TRUNK_DENSITY ?? 600)
const SIP_MEET = process.env.SIP_MEET ?? '127.0.0.1:5090'
const MEET_SIP_USER = process.env.MEET_SIP_USER ?? 'livekit'
// The development stack's, never a real one.
const MEET_SIP_PASSWORD = process.env.MEET_SIP_PASSWORD ?? 'twake-meet-dev-only'
const MEET_NUMBER = process.env.MEET_NUMBER ?? '8000'
const MEET_PIN_TRIES = Number(process.env.MEET_PIN_TRIES ?? 10)
const MEET_CALLS_PER_CALLER = Number(process.env.MEET_CALLS_PER_CALLER ?? 2)
const SIP_WAZO_LINES = process.env.SIP_WAZO_LINES ?? '127.0.0.2:5096'
const PASSWORD = 'not-a-real-password'
// Of the Gateway this suite starts.
process.env.AUTH_MODE = 'dev'
process.env.LOG_LEVEL ??= 'warn'
/** timer_route[default_trunk] reads the default trunks every 15 s. */
const DEFAULT_TRUNK_READ_MS = 17_000

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const header = (msg, name) => msg?.headers.get(name)?.[0] ?? ''
let failed = 0
const step = async (name, fn) => {
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL ${name}\n     ${err instanceof Error ? err.message : String(err)}`)
  }
}
const expect = (what, ok, detail = '') => {
  if (!ok) throw new Error(`${what}${detail ? `: ${detail}` : ''}`)
}
const mi = (method, params) =>
  new Promise((resolve, reject) => {
    const s = createSocket('udp4')
    const t = setTimeout(() => (s.close(), reject(new Error(`MI ${method}: no answer`))), 3000)
    s.on('message', m => {
      clearTimeout(t)
      s.close()
      resolve(JSON.parse(m.toString()))
    })
    s.send(JSON.stringify({ jsonrpc: '2.0', method, id: 1, ...(params ? { params } : {}) }), Number(miPort), miHost)
  })
const reload = async () => {
  for (const m of ['ds_reload', 'reg_reload', 'dp_reload']) await mi(m)
}

const nat = TRUNK_ADVERTISE ? { [TRUNK_ADVERTISE.includes(':') ? TRUNK_ADVERTISE : `${TRUNK_ADVERTISE}:${SIP_TRUNK.split(':')[1]}`]: SIP_TRUNK } : {}
const org = async (name, { user, number, sources, extensions = ['101', '102'], registerDelayMs }) => {
  const tenantId = `trunk-orgs-${name}`
  const domain = `${name}.trunk-orgs.test`
  const prov = new SubscriberProvisioner({ databaseUrl: DB_URL, realm: domain })
  await prov.ensureSchema()
  await prov.claimDomain(tenantId)
  const tables = prov.trunkTables({ tenantId, socket: `udp:${SIP_TRUNK}`, ...(TRUNK_ADVERTISE ? { advertise: TRUNK_ADVERTISE } : {}) })
  const phones = {}
  const secrets = {}
  for (const ext of extensions) {
    const secret = (secrets[ext] = randomBytes(8).toString('hex'))
    await prov.setSipSecret(ext, secret, `${tenantId}-${ext}`)
    phones[ext] = await sipPhone({ proxy: SIP_UDP, domain, user: ext, password: secret })
  }
  const grants = prov.dialOutGrants({ tenantId })
  if (!user) return { tenantId, domain, prov, tables, phones, secrets, grants }
  // The operator's side of this customer: its own account and port, the address every customer has.
  const operator = await startOperator({ opensips: SIP_TRUNK, user, password: PASSWORD, nat, registerDelayMs })
  // The same ids in both organisations: they are only unique within one.
  const trunk = { id: 'main', auth: 'register', domain: 'operator.example', proxies: [operator.address], ...(sources ? { sources } : {}), username: user, password: PASSWORD, codecs: ['PCMA'], numberFormat: 'e164', defaultNumber: `${number}0` }
  const did = { id: 'desk', trunkId: 'main', first: `${number}1`, last: `${number}1`, target: '101' }
  return { tenantId, domain, prov, tables, phones, secrets, grants, operator, trunk, did }
}

const acme = await org('acme', { user: 'acme-line', number: '+3319900040' })
const beta = await org('beta', { user: 'beta-line', number: '+3319900050', sources: ['127.0.0.4'] })
const gamma = await org('gamma', { extensions: ['101'] })
const orgs = [acme, beta, gamma]
const betaOnly = await startOperator({ opensips: SIP_TRUNK, user: 'beta-line', password: PASSWORD, nat, bind: '127.0.0.4' })
const db = new pg.Client({ connectionString: DB_URL })
await db.connect()

const rang = (phone, callId) => [...phone.calls.values()].some(c => c.callId === callId && c.invite)
const sentTo = (operator, call) => operator.state.attempts.some(a => header(a, 'call-id') === call.callId)
/** A call placed by `ext` of `from` reaches its own operator account, presenting `number`, and never `other`'s. */
const goesOut = async (from, other, dialled, number, ext = '101') => {
  from.operator.state.next.push({ reply: '486 Busy Here' })
  const call = await from.phones[ext].dial(dialled)
  const at = await from.operator.until(`the call to ${dialled}`, () => from.operator.state.invites.find(c => c.callId === call.callId), 10_000)
  expect('the number presented', header(at.invite, 'from').includes(`sip:${number}@`), header(at.invite, 'from'))
  expect("nothing on the other organisation's trunk", !sentTo(other.operator, call))
}
/** A call of `operator` to `number` rings `ext` of `to`, never that of `other`. */
const comesIn = async (operator, number, to, other, { ext = '101', ...options } = {}) => {
  const placed = await operator.call(number, options)
  const answer = await placed.final
  expect('answered', answer.status === 200, answer.first)
  expect(`its ${ext} rang`, rang(to.phones[ext], placed.callId))
  expect(`the other organisation's ${ext} did not`, !rang(other.phones[ext], placed.callId))
  expect('BYE', (await placed.hangup()).status === 200)
}
/** A call of `operator` to `number` is answered `status`, and rings nobody. */
const isRefused = async (operator, number, status, options) => {
  const placed = await operator.call(number, options)
  const answer = await placed.final
  expect(`the call to ${number}`, answer.status === status, answer.first)
  for (const o of orgs) for (const p of Object.values(o.phones)) expect(`${p.user} of ${o.tenantId} did not ring`, !rang(p, placed.callId))
}
// The calls the platform places at the name of a 101, each with the Gateway's grant: LiveKit SIP for a room, Wazo for a
// click-to-call. Neither names an organisation: both call the address of their socket.
const placers = [
  {
    via: 'meet',
    phone: await sipPhone({ proxy: SIP_MEET, domain: SIP_MEET, user: MEET_SIP_USER, password: MEET_SIP_PASSWORD, from: '101' }),
    grant: (o, number, ext = '101') => o.grants.grant(ext, number)
  },
  {
    via: 'click-to-call',
    phone: await sipPhone({ proxy: SIP_WAZO_LINES, domain: SIP_WAZO_LINES, user: '101' }),
    grant: (o, number, ext = '101') => o.grants.grantClickToCall(ext, number)
  }
]
const granted = async (placer, o, number) => placer.phone.dial(number, { extra: [`X-Twake-Grant: ${await placer.grant(o, number)}`] })
const cdrOf = async callId => {
  for (let i = 0; i < 50; i++) {
    const row = (await db.query('SELECT tenant_id, caller, via FROM acc WHERE callid = $1', [callId])).rows[0]
    if (row) return row
    await sleep(100)
  }
  throw new Error(`no CDR of ${callId}`)
}
/** The Gateway of a platform of several organisations (what MULTI_TENANT=1 sets), with the trunk of `o` in use before its start. */
const gatewayOf = async o => {
  const secretsKey = randomBytes(32)
  const platformToken = randomBytes(24).toString('hex')
  const { id, password, ...config } = o.trunk
  const store = new MemoryStore()
  const declare = async (...numbers) => store.upsertTrunk({ tenantId: o.tenantId, id, config: { ...config, numbers }, passwordEnc: encrypt(password, secretsKey) })
  await declare()
  await store.upsertDid({ tenantId: o.tenantId, ...o.did })
  let handed = 0
  const create = () => {
    const provider = new OpensipsProvider({
      websocketUrl: 'ws://127.0.0.1',
      domain: o.domain,
      tenantId: o.tenantId,
      sipSecretFor: async ext => o.secrets[ext],
      events: { miUrl: `udp:${miHost}:${miPort}` },
      trunks: o.tables
    })
    const setTrunks = provider.setTrunks.bind(provider)
    provider.setTrunks = async (...set) => {
      await setTrunks(...set)
      handed++
    }
    return provider
  }
  const registry = new ProviderRegistry([{ tenantId: o.tenantId, type: 'opensips', config: {} }], [{ type: 'opensips', create }])
  const accounts = new MemberAccounts({ store, reserved: async () => [] })
  const app = await buildApp(registry, {
    store,
    secretsKey,
    memberAccounts: accounts,
    confirmNumbers: true,
    sharedPlatform: true,
    admin: { adminRole: 'twakephone-admin', adminUsers: new Set(), orgAdminRoles: new Set(['owner']), platformToken }
  })
  return {
    start: () => registry.startAll(),
    declare,
    /** Resolves once the SIP server has what `change` leads to. */
    handsOver: async change => {
      const before = handed
      await change()
      for (let i = 0; handed === before; i++) {
        expect('the numbers handed to the SIP server', i < 150)
        await sleep(100)
      }
    },
    member: (event, uuid, fields) => accounts.apply(`b2b.member.${event}`, { organizationId: o.tenantId, uuid, username: uuid, ...fields }),
    decide: async decision => {
      const answer = await app.inject({
        method: 'PUT',
        url: '/api/v1/admin/numbers/decisions',
        headers: { authorization: `Bearer ${platformToken}`, 'x-organization-id': o.tenantId },
        payload: { decidedBy: 'trunk-orgs', ...decision }
      })
      expect('the decision', answer.statusCode === 200, answer.body)
    },
    close: () => app.close()
  }
}

/** A platform that gives the phone to organisations and takes it back, from its events, with the providers of a deployment. */
const platformOf = async members => {
  const secretsKey = randomBytes(32)
  const platformToken = randomBytes(24).toString('hex')
  const store = new MemoryStore()
  const env = { OPENSIPS_DB_URL: DB_URL, OPENSIPS_TRUNK_SOCKET: `udp:${SIP_TRUNK}`, OPENSIPS_TRUNK_ADVERTISE: TRUNK_ADVERTISE }
  const registry = new ProviderRegistry([], [storedOpensipsFactory({ store, key: secretsKey, env })])
  const settingsFor = tenantId => ({
    type: 'opensips',
    config: { websocketUrl: 'ws://127.0.0.1', domain: members.find(o => o.tenantId === tenantId).domain, subscriberDbUrlRef: 'env:OPENSIPS_DB_URL', events: { miUrl: `udp:${miHost}:${miPort}` } }
  })
  const phones = new OrganisationPhones({ store, registry, settingsFor, log: { warn: console.warn, error: console.error } })
  const app = await buildApp(registry, {
    store,
    secretsKey,
    confirmNumbers: true,
    sharedPlatform: true,
    admin: { adminRole: 'twakephone-admin', adminUsers: new Set(), orgAdminRoles: new Set(['owner']), platformToken }
  })
  for (const o of members) await store.upsertMapping({ tenantId: o.tenantId, userId: `${o.tenantId}-101`, extension: '101' })
  const ask = async (method, url, headers, payload) => {
    const answer = await app.inject({ method, url: `/api/v1/admin/${url}`, headers, ...(payload ? { payload } : {}) })
    return { status: answer.statusCode, body: answer.json() }
  }
  const owner = o => ({ 'x-dev-user': 'olivia', 'x-dev-tenant': o.tenantId, 'x-dev-org-role': 'owner' })
  const event = (name, o, fields) => phones.apply(`b2b.organization.${name}`, { organizationId: o.tenantId, timestamp: new Date().toISOString(), ...fields })
  return {
    seats: (o, phoneSeats) => event('updated', o, { phoneSeats }),
    deleted: o => event('deleted', o),
    saves: (o, { id, ...trunk }) => ask('PUT', `trunks/${id}`, owner(o), trunk),
    directs: (o, { id, ...did }) => ask('PUT', `dids/${id}`, owner(o), did),
    confirms: (o, { first, last }) =>
      ask('PUT', 'numbers/decisions', { authorization: `Bearer ${platformToken}`, 'x-organization-id': o.tenantId }, { first, last, state: 'confirmed', decidedBy: 'trunk-orgs' }),
    refusals: async o => ((await ask('GET', 'trunks/status', owner(o))).body.refused ?? []).map(r => r.code),
    close: () => app.close()
  }
}

/** A second number of acme, to its 102, that no call reaches before the steps about it. */
const second = { ...acme.did, id: 'second', first: '+33199000402', last: '+33199000402', target: '102' }

try {
  await step('both organisations register their trunk with the same operator', async () => {
    await acme.tables.set([acme.trunk], [acme.did, second])
    await beta.tables.set([beta.trunk], [beta.did])
    await reload()
    for (const o of [acme, beta]) await o.operator.registered(1)
    for (const o of orgs) for (const p of Object.values(o.phones)) expect(`registration of ${p.user}`, (await p.register()) === 200)
  })

  await step('102 calls 101: the one of its own organisation answers', async () => {
    for (const [o, other] of [[acme, beta], [beta, acme]]) {
      const call = await o.phones['102'].dial('101')
      expect('answered', call.final.status === 200, call.final.first)
      expect('its 101 rang', rang(o.phones['101'], call.callId))
      expect("the other organisation's 101 did not", !rang(other.phones['101'], call.callId))
      await o.phones['102'].hangup(call)
    }
  })

  await step('with more phones registered than one MI datagram lists, a Gateway that starts still knows the phones and the call in progress of its organisation', async () => {
    const others = Array.from({ length: 300 }, (_, i) => `${1000 + i}@many.trunk-orgs.test`)
    const gateway = accounts =>
      new OpensipsProvider({
        websocketUrl: 'ws://127.0.0.1',
        domain: acme.domain,
        tenantId: acme.tenantId,
        sipSecretFor: async ext => acme.secrets[ext],
        events: { miUrl: `udp:${miHost}:${miPort}` },
        logger: { info: () => undefined, warn: () => undefined },
        ...(accounts ? { accounts } : {})
      })
    const started = []
    const call = await acme.phones['102'].dial('101')
    try {
      expect('answered', call.final.status === 200, call.final.first)
      for (const aor of others) await mi('ul_add', { table_name: 'location', aor, contact: `sip:phone@${'x'.repeat(200)}.invalid`, expires: 120, q: '1', flags: 0, cflags: '0', methods: 0 })
      const [reads, lists] = [gateway({ reconcile: async () => [], extensions: () => acme.prov.extensions() }), gateway()]
      started.push(reads, lists)
      for (let i = 0; reads.getStatus() !== 'CONNECTED'; i++) {
        expect('the state read', i < 50, reads.getStatusReason())
        await sleep(100)
      }
      const statuses = [...reads.presences()].map(([ext, { status }]) => `${ext} ${status}`).sort().join()
      expect('its two phones, in a call', statuses === '101 busy,102 busy', statuses)
      expect('the whole list does not fit', lists.getStatus() === 'DEGRADED', lists.getStatus())
    } finally {
      for (const p of started) await p.close()
      for (const aor of others) await mi('ul_rm', { table_name: 'location', aor })
      await acme.phones['102'].hangup(call)
    }
  })

  await step(`the access number: ${MEET_CALLS_PER_CALLER} calls at the same time (486), and the tries of a PIN (403), are those of a 101 in its own organisation; the 101 of the other one is let through`, async () => {
    const dial = (o, giveUpMs = 1_500) => o.phones['101'].dial(MEET_NUMBER, { giveUpMs })
    const refusal = call => (call.final ? `${call.final.status} ${header(call.final, 'twake-call-refused')}`.trim() : 'none')
    const letThrough = (what, call) => expect(what, !call.final || !header(call.final, 'twake-call-refused'), refusal(call))
    const inProgress = async () => Number((await mi('profile_get_size', { profile: 'meet_all' })).result?.Profile?.count ?? 0)
    const counted = async (what, n) => {
      for (let i = 0; (await inProgress()) !== n; i++) {
        expect(what, i < 400, `${await inProgress()} calls, not ${n}`)
        await sleep(100)
      }
    }
    await mi('cache_remove_chunk', { glob: 'pin:*' })
    try {
      const held = Array.from({ length: MEET_CALLS_PER_CALLER }, () => dial(acme, 6_000))
      await counted("the calls of acme's 101", MEET_CALLS_PER_CALLER)
      letThrough("the call of beta's 101", await dial(beta))
      const oneMore = await dial(acme)
      expect("one more call of acme's 101", refusal(oneMore) === '486 meet-busy', refusal(oneMore))
      for (const call of await Promise.all(held)) letThrough("a call of acme's 101", call)
      await counted('the end of the calls', 0)

      await mi('cache_store', { system: 'local', attr: `pin:c:101@${acme.tenantId}`, value: String(MEET_PIN_TRIES), expire: 600 })
      const tried = await dial(acme)
      expect("a try of acme's 101 past its number", refusal(tried) === '403 pin-tries', refusal(tried))
      letThrough("the first try of beta's 101", await dial(beta))
      await counted('the end of the tries', 0)
    } finally {
      await mi('cache_remove_chunk', { glob: 'pin:*' })
    }
  })

  await step("a call from the operator's one address goes to the organisation that has the number", async () => {
    await comesIn(acme.operator, acme.did.first, acme, beta)
    await comesIn(acme.operator, beta.did.first, beta, acme)
    await comesIn(beta.operator, acme.did.first, acme, beta)
  })

  await step("a server only beta declares reaches beta's number, and not acme's (404)", async () => {
    await comesIn(betaOnly, beta.did.first, beta, acme)
    await isRefused(betaOnly, acme.did.first, 404)
  })

  await step("the Request-URI and the To name two organisations: the call is the Request-URI's, or nobody's (404)", async () => {
    await comesIn(acme.operator, beta.did.first, acme, beta, { ruri: acme.did.first })
    await comesIn(acme.operator, acme.did.first, beta, acme, { ruri: beta.did.first })
    await isRefused(betaOnly, beta.did.first, 404, { ruri: acme.did.first })
  })

  await step(`a server past ${TRUNK_DENSITY} requests in 2 s gets no answer until it slows down, and the operator still reaches the other organisation`, async () => {
    let answers = 0
    const sources = await Promise.all(['127.0.0.4', '127.0.0.5', '127.0.0.6', '127.1.0.5'].map(async address => {
      const source = createSocket('udp4')
      source.on('message', () => answers++)
      await new Promise(resolve => source.bind(0, address, resolve))
      return source
    }))
    const [host, port] = SIP_TRUNK.split(':')
    const options = async (count, from = [sources[0]], maxForwards = 70) => {
      answers = 0
      for (let i = 0; i < count; i++) {
        const id = randomBytes(6).toString('hex')
        const source = from[i % from.length]
        const { address, port: sourcePort } = source.address()
        source.send(`OPTIONS sip:${SIP_TRUNK} SIP/2.0\r\nVia: SIP/2.0/UDP ${address}:${sourcePort};branch=z9hG4bK${id}\r\nMax-Forwards: ${maxForwards}\r\nFrom: <sip:${address}>;tag=${id}\r\nTo: <sip:${SIP_TRUNK}>\r\nCall-ID: ${id}\r\nCSeq: 1 OPTIONS\r\nContent-Length: 0\r\n\r\n`, Number(port), host)
        // Not faster than the socket is read.
        if (i % 50 === 49) await sleep(5)
      }
      await sleep(200)
      return answers
    }
    try {
      // cachedb_local creates a counter outside its lock: the first requests, read at once by several processes, can count as one.
      const most = TRUNK_DENSITY + 10
      const first = await options(TRUNK_DENSITY + 200)
      expect('the answers to the burst', first > 0 && first <= most, `${first}`)
      expect('the answers just after', (await options(20)) === 0, `${answers}`)
      // No trunk declares the others: one count for the two of a network (/16), another for the third.
      const undeclared = await options(TRUNK_DENSITY + 200, sources.slice(1, 3), 0)
      expect('the answers to two addresses no trunk declares', undeclared > 0 && undeclared <= most, `${undeclared}`)
      expect('the answers to an address of another network', (await options(20, sources.slice(3), 0)) === 20, `${answers}`)
      await comesIn(acme.operator, acme.did.first, acme, beta)
      await sleep(2_500)
      expect('the answers once slowed down', (await options(20)) === 20, `${answers}`)
    } finally {
      for (const source of sources) source.close()
    }
  })

  await step("a call out leaves by the trunk of the caller's organisation, with its number", async () => {
    await goesOut(acme, beta, '0199009999', acme.did.first)
    await goesOut(beta, acme, '0199009999', beta.did.first)
  })

  await step('an organisation without a trunk cannot call out through those of the others', async () => {
    const call = await gamma.phones['101'].dial('0199009999')
    expect('refused', call.final.status >= 400, call.final.first)
    for (const o of [acme, beta]) expect('nothing sent', !sentTo(o.operator, call))
  })

  for (const placer of placers) {
    await step(`${placer.via}: a call placed at the name of a 101 is that of the organisation whose grant it carries: its 102 rings, its trunk and its number, its CDR`, async () => {
      for (const [o, other] of [[acme, beta], [beta, acme]]) {
        const inside = await granted(placer, o, '102')
        expect('answered', inside.final.status === 200, inside.final.first)
        expect('its 102 rang', rang(o.phones['102'], inside.callId))
        expect("the other organisation's 102 did not", !rang(other.phones['102'], inside.callId))
        await placer.phone.hangup(inside)
        const cdr = await cdrOf(inside.callId)
        expect('the CDR', cdr.tenant_id === o.tenantId && cdr.caller === '101' && cdr.via === placer.via, JSON.stringify(cdr))
        o.operator.state.next.push({ reply: '486 Busy Here' })
        const out = await granted(placer, o, '0199009999')
        const at = await o.operator.until('the call out', () => o.operator.state.invites.find(c => c.callId === out.callId), 10_000)
        expect('the number presented', header(at.invite, 'from').includes(`sip:${o.did.first}@`), header(at.invite, 'from'))
        expect("nothing on the other organisation's trunk", !sentTo(other.operator, out))
      }
    })

    await step(`${placer.via}: without a trunk, no call out through those of the others; a grant for a person of another organisation only, or none, is refused (403)`, async () => {
      const out = await granted(placer, gamma, '0199009999')
      expect('without a trunk', out.final.status >= 400, out.final.first)
      for (const o of [acme, beta]) expect('nothing sent', !sentTo(o.operator, out))
      const notGranted = (what, call) => {
        expect(what, call.final.status === 403 && header(call.final, 'twake-call-refused') === 'not-granted', `${call.final.first} ${header(call.final, 'twake-call-refused')}`)
        for (const o of orgs) for (const p of Object.values(o.phones)) expect(`${p.user} of ${o.tenantId} did not ring`, !rang(p, call.callId))
      }
      // gamma has no 102.
      notGranted('the grant of a 102 of gamma', await placer.phone.dial('101', { extra: [`X-Twake-Grant: ${await placer.grant(gamma, '101', '102')}`] }))
      notGranted('a grant nobody gave', await placer.phone.dial('102', { extra: [`X-Twake-Grant: ${randomBytes(16).toString('hex')}`] }))
    })
  }

  await step('a number or a registration of another organisation is refused (409), and changes nothing', async () => {
    const refusal = (trunk, did) => beta.tables.set([trunk], [did]).then(() => undefined, err => `${err.statusCode} ${err.code}`)
    const number = await refusal(beta.trunk, { ...beta.did, first: acme.did.first, last: acme.did.first })
    expect('the number', number === '409 NUMBER_OTHER_TENANT', String(number))
    const registration = await refusal({ ...beta.trunk, username: acme.trunk.username }, beta.did)
    expect('the registration', registration === '409 REGISTRATION_OTHER_TENANT', String(registration))
    await reload()
    await comesIn(beta.operator, beta.did.first, beta, acme)
  })

  await step('while the database does not answer, a call to a direct number gets 503, its organisation read before or not, and rings once it does', async () => {
    await comesIn(acme.operator, acme.did.first, acme, beta)
    const locker = new pg.Client({ connectionString: DB_URL })
    await locker.connect()
    try {
      await locker.query('BEGIN')
      await locker.query('LOCK TABLE dids IN ACCESS EXCLUSIVE MODE')
      await isRefused(acme.operator, acme.did.first, 503)
      await isRefused(acme.operator, second.first, 503)
      await isRefused(acme.operator, beta.did.first, 503, { ruri: second.first })
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined)
      await locker.end()
    }
    await comesIn(acme.operator, second.first, acme, beta, { ext: '102' })
  })

  await step('a number that goes from acme to beta rings at beta from the next call', async () => {
    await comesIn(acme.operator, second.first, acme, beta, { ext: '102' })
    await acme.tables.set([acme.trunk], [acme.did])
    await beta.tables.set([beta.trunk], [beta.did, second])
    await reload()
    await mi('cache_remove_chunk', { glob: '*did_org:*' })
    await comesIn(acme.operator, second.first, beta, acme, { ext: '102' })
  })

  const [first, last] = ['+33199000403', '+33199000404']
  const gateway = await gatewayOf(acme)
  try {
    await step('the work number of a member rings nobody (404) and is not presented while it waits for the platform', async () => {
      await gateway.handsOver(gateway.start)
      await gateway.handsOver(async () => {
        await gateway.declare({ first, last })
        await gateway.member('created', 'alice', { extension: '102', workPhone: '01 99 00 04 03' })
        await gateway.member('created', 'bob', { extension: '101', workPhone: last })
      })
      for (const number of [first, last]) await isRefused(acme.operator, number, 404)
      await goesOut(acme, beta, '0199009999', acme.trunk.defaultNumber, '102')
    })

    await step('once confirmed it rings their extension from the next call and is presented, unless an administrator gave them another; it follows the member it moves to', async () => {
      await gateway.handsOver(() => gateway.decide({ first, last, state: 'confirmed' }))
      await comesIn(acme.operator, first, acme, beta, { ext: '102' })
      await comesIn(acme.operator, last, acme, beta)
      await goesOut(acme, beta, '0199009999', first, '102')
      await goesOut(acme, beta, '0199009999', acme.did.first)
      await gateway.handsOver(async () => {
        await gateway.member('updated', 'alice', { workPhone: '' })
        await gateway.member('updated', 'bob', { workPhone: first })
      })
      await comesIn(acme.operator, first, acme, beta)
      await isRefused(acme.operator, last, 404)
      await goesOut(acme, beta, '0199009999', acme.trunk.defaultNumber, '102')
    })

    await step('it rings nobody (404) while its member is disabled, and rings them again once enabled; refused by the platform, it rings nobody (404), and the other numbers still ring', async () => {
      await gateway.handsOver(() => gateway.member('disabled', 'bob'))
      await isRefused(acme.operator, first, 404)
      await gateway.handsOver(() => gateway.member('enabled', 'bob'))
      await comesIn(acme.operator, first, acme, beta)
      await gateway.handsOver(() => gateway.decide({ first, last, state: 'refused', reason: 'not_yours' }))
      await isRefused(acme.operator, first, 404)
      await comesIn(acme.operator, acme.did.first, acme, beta)
    })
  } finally {
    await gateway.close()
    const { forget } = await acme.tables.set([acme.trunk], [acme.did])
    for (const glob of forget) await mi('cache_remove_chunk', { glob })
  }

  await step('while the trunks cannot be read, 112 leaves by the trunk of its own organisation, and by none without one', async () => {
    await sleep(DEFAULT_TRUNK_READ_MS)
    const locker = new pg.Client({ connectionString: DB_URL })
    await locker.connect()
    try {
      await locker.query('BEGIN')
      await locker.query('LOCK TABLE trunks IN ACCESS EXCLUSIVE MODE')
      await goesOut(acme, beta, '112', acme.did.first)
      await goesOut(beta, acme, '112', beta.did.first)
      const call = await gamma.phones['101'].dial('112')
      expect('without a trunk', call.final.status === 503, call.final.first)
      for (const o of [acme, beta]) expect('nothing sent', !sentTo(o.operator, call))
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined)
      await locker.end()
    }
  })

  await step('a suspended organisation: its trunk is un-REGISTERed, its phones neither register nor call (112 included), a call to its number gets 480, the other one is served; it registers and rings again once back', async () => {
    const { registrations } = acme.operator.state
    // Instead of waiting the 60 s an owner and the 30 s a domain stay cached.
    const forget = async () => {
      for (const glob of ['*dom:*', '*did_org:*']) await mi('cache_remove_chunk', { glob })
    }
    await acme.prov.releaseDomain(acme.tenantId, r => disableRegistration(`udp:${miHost}:${miPort}`, r))
    await acme.operator.until('the un-REGISTER', () => registrations.at(-1)?.expires === 0)
    await forget()
    // Its own phones: no registration, and no call, an emergency number included.
    const refused = await acme.phones['101'].register()
    expect('the registration of its 101 refused', refused === 404, `${refused}`)
    for (const dialled of ['102', '112']) {
      const call = await acme.phones['101'].dial(dialled)
      expect(`its call to ${dialled} refused`, call.final.status === 403 && header(call.final, 'twake-call-refused') === 'not-served', `${call.final.first} ${header(call.final, 'twake-call-refused')}`)
      for (const o of [acme, beta]) expect(`${dialled} not sent to an operator`, !sentTo(o.operator, call))
    }
    await isRefused(acme.operator, acme.did.first, 480)
    await isRefused(betaOnly, acme.did.first, 404)
    await comesIn(acme.operator, beta.did.first, beta, acme)
    // The reloads of another organisation's changes.
    await reload()
    const seen = registrations.length
    await sleep(12_000)
    expect('no REGISTER while suspended', registrations.length === seen, `${registrations.length - seen}`)

    await acme.prov.claimDomain(acme.tenantId)
    for (const [ext, secret] of Object.entries(acme.secrets)) await acme.prov.setSipSecret(ext, secret, `${acme.tenantId}-${ext}`)
    await acme.tables.set([acme.trunk], [acme.did])
    await reload()
    await forget()
    await acme.operator.until('the REGISTER', () => registrations.at(-1)?.expires > 0, 30_000)
    expect('registration of 101', (await acme.phones['101'].register()) === 200)
    await comesIn(acme.operator, acme.did.first, acme, beta)
  })

  const delta = await org('delta', { user: 'delta-line', number: '+3319900060', extensions: ['101'], registerDelayMs: 150 })
  orgs.push(delta)
  const epsilon = await org('epsilon', { extensions: ['101'] })
  orgs.push(epsilon)
  const returned = await startOperator({ opensips: SIP_TRUNK, user: 'returned-line', password: PASSWORD, nat })
  const platform = await platformOf([delta, epsilon])
  try {
    const { registrations } = delta.operator.state
    const line = { ...delta.trunk, numbers: [{ first: '+33199000600', last: '+33199000609' }] }
    const number = delta.did.first
    const done = (what, { status, body }) => expect(what, status < 300, `${status} ${JSON.stringify(body)}`)
    const registeredAs = async user => ((await mi('reg_list')).result?.Records ?? []).filter(r => r.AOR === `sip:${user}@operator.example`).length
    const serversAt = async ({ address }) => (await mi('ds_list')).result.PARTITIONS.flatMap(p => p.SETS.flatMap(s => s.Destinations)).filter(d => new RegExp(`:${address.replaceAll('.', '\\.')}(?!\\d)`).test(`:${d.URI.replace(/^sips?:/, '')}`)).length
    const phoneOf = async o => {
      await o.prov.setSipSecret('101', o.secrets['101'], `${o.tenantId}-101`)
      expect(`registration of the 101 of ${o.tenantId}`, (await o.phones['101'].register()) === 200)
    }

    await step('a deleted organisation: its trunk is un-REGISTERed, OpenSIPS lists neither its registration nor its server, and its number rings nobody', async () => {
      for (const o of [delta, epsilon]) {
        await platform.seats(o, 5)
        await phoneOf(o)
      }
      done('the trunk', await platform.saves(delta, line))
      done('the confirmation', await platform.confirms(delta, line.numbers[0]))
      done('the direct number', await platform.directs(delta, delta.did))
      await delta.operator.registered(1)
      await comesIn(delta.operator, number, delta, epsilon)
      expect('listed before', (await registeredAs('delta-line')) === 1 && (await serversAt(delta.operator)) > 0)

      await platform.deleted(delta)
      await delta.operator.until('the un-REGISTER', () => registrations.at(-1)?.expires === 0)
      expect('the registrations listed', (await registeredAs('delta-line')) === 0, `${await registeredAs('delta-line')}`)
      expect('the servers listed', (await serversAt(delta.operator)) === 0, `${await serversAt(delta.operator)}`)
      await isRefused(delta.operator, number, 404)
    })

    await step('another organisation takes its user name and its number: it registers, and the next call rings there', async () => {
      const seen = registrations.length
      done('the trunk', await platform.saves(epsilon, line))
      done('the confirmation', await platform.confirms(epsilon, line.numbers[0]))
      done('the direct number', await platform.directs(epsilon, delta.did))
      await delta.operator.until('the REGISTER', () => registrations.slice(seen).some(r => r.expires > 0))
      await comesIn(delta.operator, number, epsilon, delta)
    })

    await step('the deleted organisation comes back: its trunk does not register until it is saved again, and what the other one took stays there', async () => {
      const seen = registrations.length
      await platform.seats(delta, 5)
      await sleep(12_000)
      await mi('cache_remove_chunk', { glob: '*dom:*' })
      await phoneOf(delta)
      expect('no REGISTER', registrations.length === seen, `${registrations.length - seen}`)
      expect('one registration', (await registeredAs('delta-line')) === 1, `${await registeredAs('delta-line')}`)
      const refusals = await platform.refusals(delta)
      expect('its trunk waits', refusals.join() === 'TRUNK_FREED', refusals.join())
      await comesIn(delta.operator, number, epsilon, delta)

      const same = await platform.saves(delta, line)
      expect('the same user name', same.status === 409 && same.body.code === 'REGISTRATION_OTHER_TENANT', `${same.status} ${same.body.code}`)
      const own = { first: '+33199000700', last: '+33199000709' }
      done('its trunk saved again', await platform.saves(delta, { ...line, username: 'returned-line', proxies: [returned.address], defaultNumber: own.first, numbers: [own] }))
      done('the confirmation', await platform.confirms(delta, own))
      done('its direct number', await platform.directs(delta, { ...delta.did, first: '+33199000701', last: '+33199000701' }))
      await returned.registered(1)
      await comesIn(returned, '+33199000701', delta, epsilon)
      await comesIn(delta.operator, number, epsilon, delta)
    })
  } finally {
    await platform.close()
    await returned.close()
  }

  await step("an organisation that removes its trunk leaves the other's in service", async () => {
    await acme.tables.set([], [])
    await reload()
    await goesOut(beta, acme, '0199009999', beta.did.first)
    await comesIn(beta.operator, beta.did.first, beta, acme)
  })

  await step('the calls of an organisation whose domain is no longer served are refused for that reason, not as declined', async () => {
    await db.query('DELETE FROM sip_domains WHERE tenant_id = $1', [acme.tenantId])
    await mi('cache_remove_chunk', { glob: '*dom:*' })
    const call = await acme.phones['101'].dial('102')
    expect('refused', call.final.status === 403 && header(call.final, 'twake-call-refused') === 'not-served', `${call.final.first} ${header(call.final, 'twake-call-refused')}`)
  })
} finally {
  for (const { phone } of placers) await phone.close().catch(() => undefined)
  for (const o of orgs) {
    await o.tables.set([], []).catch(err => console.log(`trunks not removed: ${err.message}`))
    for (const [ext, p] of Object.entries(o.phones)) {
      await p.close().catch(() => undefined)
      await o.prov.removeSipSecret(ext).catch(() => undefined)
    }
    for (const table of ['sip_domains', 'dial_out_grants']) await db.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [o.tenantId]).catch(() => undefined)
    await o.prov.close()
    await o.operator?.close()
  }
  await betaOnly.close()
  await reload().catch(() => undefined)
  for (const glob of ['*dom:*', '*did_org:*']) await mi('cache_remove_chunk', { glob }).catch(() => undefined)
  await db.end()
}
console.log(failed ? `${failed} step(s) failed` : 'all steps passed')
process.exit(failed ? 1 : 0)
