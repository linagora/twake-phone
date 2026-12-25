import dgram from 'node:dgram'
import { parseUdpUrl } from '../src/events.js'

/** A stand-in for OpenSIPS's mi_datagram and event_datagram: answers MI over UDP, pushes events to whoever subscribed. */
export const fakeOpensips = async () => {
  const socket = dgram.createSocket('udp4')
  const subscriptions: { event: string; socket: string; expire: number }[] = []
  const requests: { id: string; method: string; params: unknown[] }[] = []
  /**
   * `down`: received but never answered (requests still counts them). `upSince`, `upTime`: what MI `uptime` says.
   * `unknownEvents`: events its script does not declare (MI `raise_event` refuses them). `eventsVia`: the socket the
   * events raised through the MI are sent from (another address than the MI's), this one's when absent.
   */
  const state = {
    down: false,
    received: 0,
    upSince: 'Wed Oct 14 18:00:00 2026',
    upTime: '600 [sec]',
    dump: { Domains: [{ name: 'location', hash_size: 512, AORs: [] as unknown[] }] },
    dialogs: { Dialogs: [] as unknown[] },
    /** What MI dlg_list_ctx answers for a Call-ID (step 8b): the dialog, with its context; 404 for any other. */
    dialogContexts: new Map<string, unknown>(),
    /** The methods whose answer does not fit in one datagram: OpenSIPS sends this text instead. */
    unreadable: new Set<string>(),
    /** The calls (Call-IDs) whose entry alone does not fit in one datagram. */
    oversized: new Set<string>(),
    /** Called once a page of dialogs (its index) or an extension's registrations (its address of record) were sent. */
    answered: undefined as ((what: number | string) => void) | undefined,
    /** What MI ds_list answers (step 7): the servers of the trunks. */
    dispatcher: { PARTITIONS: [{ name: 'default', SETS: [] as unknown[] }] },
    /** What MI reg_list answers for one registration, by its address of record: a state per request, the last one stays. */
    registrants: new Map<string, unknown[]>(),
    /** An MI error for reg_reload, reg_list and reg_disable: -32601 is a standby without uac_registrant (REGISTRANT_ENABLED=0). */
    regError: undefined as { code: number; message: string } | undefined,
    unknownEvents: new Set<string>(),
    /** An MI error for cache_remove (the cache of the tenant's domain, step 6b). */
    cacheError: undefined as { code: number; message: string } | undefined,
    /** What MI shv_get answers (step 8: meet_on, meet_number); undefined: the method is unknown. */
    shv: undefined as { name: string; type: number; value: unknown }[] | undefined,
    shvAs: 'lists' as 'lists' | 'VARs',
    eventsVia: undefined as dgram.Socket | undefined
  }
  socket.on('message', (raw, rinfo) => {
    state.received++
    if (state.down) return
    const req = JSON.parse(raw.toString()) as { id: string; method: string; params: unknown[] }
    requests.push({ id: req.id, method: req.method, params: req.params })
    const reply = (body: Record<string, unknown>) => socket.send(JSON.stringify({ jsonrpc: '2.0', id: req.id, ...body }), rinfo.port, rinfo.address)
    if (state.unreadable.has(req.method)) return socket.send('500 Internal error', rinfo.port, rinfo.address)
    if (req.method === 'event_subscribe') {
      const [event, to, expire] = req.params as [string, string, number]
      if (event === 'E_NOPE') return reply({ error: { code: -32602, message: 'Event not found' } })
      // expire 0: unsubscribes, as OpenSIPS does.
      if (expire === 0) {
        for (let i = subscriptions.length - 1; i >= 0; i--) if (subscriptions[i]!.event === event && subscriptions[i]!.socket === to) subscriptions.splice(i, 1)
      } else subscriptions.push({ event, socket: to, expire })
      return reply({ result: 'OK' })
    }
    if (req.method === 'raise_event') {
      // As OpenSIPS: 404 for an event its script does not know, 480 when nobody subscribed, else to each subscriber.
      const [event, params] = req.params as [string, string | undefined]
      if (state.unknownEvents.has(event)) return reply({ error: { code: 404, message: 'Event not registered' } })
      const to = subscriptions.filter(s => s.event === event)
      if (!to.length) return reply({ error: { code: 480, message: 'Temporarily Unavailable' } })
      const body = JSON.stringify({ jsonrpc: '2.0', method: event, params: params ? JSON.parse(params) : {} })
      for (const s of to) {
        const { host, port } = parseUdpUrl(s.socket, 'subscriber')
        ;(state.eventsVia ?? socket).send(body, port, host)
      }
      return reply({ result: 'OK' })
    }
    if (req.method === 'uptime') return reply({ result: { Now: 'Wed Oct 14 18:10:00 2026', 'Up since': state.upSince, 'Up time': state.upTime } })
    if (req.method === 'ul_dump') return reply({ result: state.dump })
    if (req.method === 'dlg_list') return reply({ result: state.dialogs })
    if (req.method === 'ul_show_contact') {
      const { aor } = req.params as unknown as { aor: string }
      const record = state.dump.Domains[0]!.AORs.find(a => (a as { AOR: string }).AOR === aor)
      reply(record ? { result: record } : { error: { code: 404, message: 'AOR not found' } })
      return state.answered?.(aor)
    }
    if (req.method === 'dlg_list_ctx') {
      const { index, counter, callid } = req.params as unknown as { index?: number; counter?: number; callid?: string }
      const tooLong = () => socket.send('500 Internal error', rinfo.port, rinfo.address)
      if (index !== undefined) {
        const page = (state.dialogs.Dialogs as { callid: string }[]).slice(index, index + counter!)
        if (page.some(d => state.oversized.has(d.callid))) return tooLong()
        reply({ result: { count: state.dialogs.Dialogs.length, Dialogs: page.map(d => state.dialogContexts.get(d.callid) ?? d) } })
        return state.answered?.(index)
      }
      if (state.oversized.has(String(callid))) return tooLong()
      const dialog = state.dialogContexts.get(String(callid))
      // 'fail': an MI that answers another error than "no such dialog" (review 8b, n°10).
      if (dialog === 'fail') return reply({ error: { code: 500, message: 'Internal error' } })
      return reply(dialog ? { result: { Dialog: dialog } } : { error: { code: 404, message: 'No such dialog' } })
    }
    if (req.method === 'dlg_end_dlg') {
      // Ends the dialog of that Call-ID (review 8b, n°3), as OpenSIPS takes a Call-ID for a dialog id.
      const id = String((req.params as unknown as { dialog_id?: unknown }).dialog_id)
      if (!state.dialogContexts.has(id)) return reply({ error: { code: 404, message: 'No such dialog' } })
      state.dialogContexts.delete(id)
      return reply({ result: 'OK' })
    }
    if (state.regError && ['reg_reload', 'reg_list', 'reg_disable'].includes(req.method)) return reply({ error: state.regError })
    if (req.method === 'ds_list') return reply({ result: state.dispatcher })
    if (req.method === 'reg_list') {
      const { aor, contact } = req.params as unknown as { aor: string; contact: string }
      const states = state.registrants.get(aor)
      if (!states) return reply({ error: { code: 404, message: 'No such registrant' } })
      return reply({ result: { Registrant: { AOR: aor, state: states.length > 1 ? states.shift() : states[0], enabled: 'yes', binding: contact } } })
    }
    // As OpenSIPS 3.6 answers it: a list of lists of variables (shvAs 'VARs': the shape of other versions).
    if (req.method === 'shv_get' && state.shv) return reply({ result: state.shvAs === 'VARs' ? { VARs: state.shv } : [state.shv] })
    // The trunks (step 6): OpenSIPS reads its tables again.
    if (req.method === 'cache_remove' || req.method === 'cache_remove_chunk') return reply(state.cacheError ? { error: state.cacheError } : { result: 'OK' })
    if (['ds_reload', 'reg_reload', 'reg_disable', 'dp_reload', 'fraud_reload'].includes(req.method)) return reply({ result: 'OK' })
    if (req.method === 'ul_rm') {
      // Removes the AOR from the location table, as OpenSIPS does (OK even when it is not there).
      const [, aor] = req.params as [string, string]
      const domain = state.dump.Domains[0]!
      domain.AORs = domain.AORs.filter(a => (a as { AOR: string }).AOR !== aor)
      return reply({ result: 'OK' })
    }
    return reply({ error: { code: -32601, message: 'Method not found' } })
  })
  await new Promise<void>(r => socket.bind(0, '127.0.0.1', r))
  const url = `udp:127.0.0.1:${socket.address().port}`
  const send = (raw: string) => {
    const last = subscriptions[subscriptions.length - 1]
    if (!last) throw new Error('nobody subscribed')
    const { host, port } = parseUdpUrl(last.socket, 'subscriber')
    socket.send(raw, port, host)
  }
  const push = (method: string, params: Record<string, unknown>) => send(JSON.stringify({ jsonrpc: '2.0', method, params }))
  /** OpenSIPS restarted: its subscribers forgotten, a new start time. */
  const restart = (upSince: string) => {
    subscriptions.splice(0)
    state.upSince = upSince
  }
  return { url, subscriptions, requests, state, push, send, restart, close: () => new Promise<void>(r => socket.close(r)) }
}
