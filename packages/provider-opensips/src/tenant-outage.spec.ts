import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// ADR 0016 and second review 6b, n°1: an emergency call must not depend on the database; one placed while it is down
// longer than a read's period still goes out, presenting the caller's own number as last read. ADR 0036 put the
// organisation of every request (route[tenant], from `sip_domains`) in front of every call: what it does when the
// database does not answer decides whether that guarantee still holds. These specs run the script's own routes (a
// small interpreter of the part of OpenSIPS's language they use) against a database that answers or not.
const TPL = readFileSync(new URL('../../../docker/opensips/opensips.cfg.tpl', import.meta.url), 'utf8')

/** The body of a route of the template, as written (a route ends at the first `}` alone at the start of a line). */
const routeBody = (head: string): string => {
  const start = TPL.indexOf(`\n${head} {`)
  if (start < 0) throw new Error(`${head} is not in opensips.cfg.tpl`)
  const open = TPL.indexOf('{', start + head.length)
  const end = TPL.indexOf('\n}', open)
  return TPL.slice(open + 1, end)
}

// ---- A small interpreter of the OpenSIPS script language (the statements these routes use) ----

type Value = string | number | null
type Tok = { t: 'str' | 'num' | 'pv' | 'id' | 'op'; v: string }

const tokenize = (src: string): Tok[] => {
  const out: Tok[] = []
  let i = 0
  while (i < src.length) {
    const c = src[i]!
    if (/\s/.test(c)) { i++; continue }
    if (c === '#') { while (i < src.length && src[i] !== '\n') i++; continue }
    if (c === '"') {
      let s = ''
      i++
      while (src[i] !== '"') {
        // OpenSIPS reads \n, \r, \t, \\ and \"; any other backslash stays (the regular expressions' \+).
        if (src[i] === '\\') {
          const n = src[i + 1]!
          s += n === 'n' ? '\n' : n === 'r' ? '\r' : n === 't' ? '\t' : n === '\\' || n === '"' ? n : `\\${n}`
          i += 2
        } else s += src[i++]
      }
      i++
      out.push({ t: 'str', v: s })
      continue
    }
    if (c === '$') {
      // $(...) with its brackets and transformations, or $name(...), or $name.
      let j = i + 1
      if (src[j] === '(') {
        let depth = 0
        do {
          if (src[j] === '(' || src[j] === '{' || src[j] === '[') depth++
          else if (src[j] === ')' || src[j] === '}' || src[j] === ']') depth--
          j++
        } while (depth > 0)
      } else {
        while (/\w/.test(src[j]!)) j++
        if (src[j] === '(') j = src.indexOf(')', j) + 1
      }
      out.push({ t: 'pv', v: src.slice(i, j) })
      i = j
      continue
    }
    const num = /^-?\d+/.exec(src.slice(i))
    if (num && !(out.at(-1)?.t === 'pv' || out.at(-1)?.t === 'num' || out.at(-1)?.v === ')')) { out.push({ t: 'num', v: num[0] }); i += num[0].length; continue }
    const id = /^[A-Za-z_]\w*/.exec(src.slice(i))
    if (id) { out.push({ t: 'id', v: id[0] }); i += id[0].length; continue }
    const op = /^(==|!=|=~|>=|<=|\|\||&&|[!<>=+\-(){};,])/.exec(src.slice(i))
    if (!op) throw new Error(`cannot read the script at: ${src.slice(i, i + 40)}`)
    out.push({ t: 'op', v: op[0] })
    i += op[0].length
  }
  return out
}

type Node =
  | { k: 'block'; body: Node[] }
  | { k: 'if'; cond: Node; then: Node; else?: Node }
  | { k: 'while'; cond: Node; body: Node }
  | { k: 'return'; value?: Node }
  | { k: 'exit' }
  | { k: 'assign'; pv: string; value: Node }
  | { k: 'call'; name: string; args: Node[] }
  | { k: 'lit'; value: Value }
  | { k: 'pv'; pv: string }
  | { k: 'un'; op: string; arg: Node }
  | { k: 'bin'; op: string; l: Node; r: Node }

const parse = (toks: Tok[]): Node => {
  let p = 0
  const peek = () => toks[p]
  const eat = (v?: string) => {
    const t = toks[p++]
    if (!t || (v !== undefined && t.v !== v)) throw new Error(`expected ${v} at token ${p}: ${t?.v}`)
    return t
  }
  const statement = (): Node => {
    const t = peek()!
    if (t.v === '{') {
      eat('{')
      const body: Node[] = []
      while (peek()!.v !== '}') body.push(statement())
      eat('}')
      return { k: 'block', body }
    }
    if (t.t === 'id' && t.v === 'if') {
      eat(); eat('(')
      const cond = expr()
      eat(')')
      const then = statement()
      if (peek()?.v === 'else') { eat(); return { k: 'if', cond, then, else: statement() } }
      return { k: 'if', cond, then }
    }
    if (t.t === 'id' && t.v === 'while') {
      eat(); eat('(')
      const cond = expr()
      eat(')')
      return { k: 'while', cond, body: statement() }
    }
    if (t.t === 'id' && t.v === 'return') {
      eat()
      let value: Node | undefined
      if (peek()!.v === '(') { eat('('); value = expr(); eat(')') }
      eat(';')
      return value ? { k: 'return', value } : { k: 'return' }
    }
    if (t.t === 'id' && t.v === 'exit') { eat(); eat(';'); return { k: 'exit' } }
    if (t.t === 'pv' && toks[p + 1]?.v === '=') {
      eat(); eat('=')
      const value = expr()
      eat(';')
      return { k: 'assign', pv: t.v, value }
    }
    const e = expr()
    eat(';')
    return e
  }
  const expr = (): Node => or()
  const or = (): Node => { let l = and(); while (peek()?.v === '||') { eat(); l = { k: 'bin', op: '||', l, r: and() } } return l }
  const and = (): Node => { let l = not(); while (peek()?.v === '&&') { eat(); l = { k: 'bin', op: '&&', l, r: not() } } return l }
  const not = (): Node => (peek()?.v === '!' ? (eat(), { k: 'un', op: '!', arg: not() }) : cmp())
  const cmp = (): Node => {
    const l = add()
    const op = peek()?.v
    if (op && ['==', '!=', '=~', '>=', '<=', '>', '<'].includes(op)) { eat(); return { k: 'bin', op, l, r: add() } }
    return l
  }
  const add = (): Node => { let l = primary(); while (peek()?.v === '+' || peek()?.v === '-') { const op = eat().v; l = { k: 'bin', op, l, r: primary() } } return l }
  const primary = (): Node => {
    const t = eat()
    if (t.v === '(') { const e = expr(); eat(')'); return e }
    if (t.t === 'str') return { k: 'lit', value: t.v }
    if (t.t === 'num') return { k: 'lit', value: Number(t.v) }
    if (t.t === 'pv') return { k: 'pv', pv: t.v }
    if (t.t === 'id' && t.v === 'NULL') return { k: 'lit', value: null }
    if (t.t === 'id' && peek()?.v === '(') {
      eat('(')
      const args: Node[] = []
      while (peek()!.v !== ')') { args.push(expr()); if (peek()!.v === ',') eat(',') }
      eat(')')
      return { k: 'call', name: t.v, args }
    }
    if (t.t === 'id') return { k: 'lit', value: t.v }
    throw new Error(`unexpected ${t.v}`)
  }
  const body: Node[] = []
  while (p < toks.length) body.push(statement())
  return { k: 'block', body }
}

/** What answers the script's queries: rows by column, `-2` (no row) or `-1` (the database does not answer). */
type Db = (query: string) => Value[][] | -1
interface World {
  now: number
  db: Db
  cache: Map<string, { value: string; until: number }>
  shv: Map<string, Value>
  logs: string[]
}
interface Request {
  avp: Map<string, Value[]>
  var: Map<string, Value>
  /** The request's user part ($rU), its rewritten URI ($ru), whether it carries Replaces, the replies it sent. */
  rU?: string
  ru?: string
  replaces?: boolean
  replies?: number[]
  /** The organisations whose trunks declare the address it comes from (`attrs` of their rows of `dispatcher`). */
  declaredBy?: string[]
}

const newWorld = (db: Db): World => {
  const shv = new Map<string, Value>()
  for (const m of TPL.matchAll(/modparam\("cfgutils", "shvset", "(\w+)=([is]):([^"$]*)"\)/g)) shv.set(m[1]!, m[2] === 'i' ? Number(m[3]) : m[3]!)
  return { now: 0, db, cache: new Map(), shv, logs: [] }
}
const newRequest = (): Request => ({ avp: new Map(), var: new Map() })

class Returned extends Error { constructor(readonly code: number) { super('return') } }
class Exited extends Error {}

const num = (v: Value) => (v === null || v === '' ? 0 : Number(v))

const run = (world: World, req: Request, route: string, params: Value[] = [], source?: string): number => {
  let rc: number = 1
  const pvRef = (pv: string) => {
    const ruser = /^\$\(?rU((?:\{[^}]*\})*)\)?$/.exec(pv)
    if (ruser) return { type: 'rU', name: '', index: undefined, trans: [...ruser[1]!.matchAll(/\{([^}]*)\}/g)].map(t => t[1]!) }
    if (pv === '$ru') return { type: 'ru', name: '', index: undefined, trans: [] as string[] }
    const m = /^\$\(?(var|avp|shv|param)\(([^)]+)\)(?:\[([^\]]+)\])?((?:\{[^}]*\})*)\)?$/.exec(pv) ?? /^\$(rc|Ts)$/.exec(pv)
    if (!m) throw new Error(`pseudo-variable not supported: ${pv}`)
    return { type: m[1]!, name: m[2] ?? '', index: m[3], trans: [...(m[4] ?? '').matchAll(/\{([^}]*)\}/g)].map(t => t[1]!) }
  }
  const transform = (v: Value, t: string): Value => {
    const [name, ...a] = t.split(',')
    if (name === 's.select') { const parts = String(v ?? '').split(a[1] ?? ','); const i = Number(a[0]); return parts[i < 0 ? parts.length + i : i] ?? null }
    if (name === 're.subst') { const [, pat, to] = a.join(',').split('/'); return String(v ?? '').replace(new RegExp(pat!), to ?? '') }
    if (name === 's.int') return Number.parseInt(String(v ?? '0'), 10) || 0
    if (name === 's.decode.hexa') return Buffer.from(String(v ?? ''), 'hex').toString('utf8')
    if (name === 's.tolower') return v === null ? null : String(v).toLowerCase()
    if (name === 's.substr') { const s = String(v ?? ''); const len = Number(a[1]); return s.substr(Number(a[0]), len === 0 ? undefined : len) }
    throw new Error(`transformation not supported: ${t}`)
  }
  const read = (pv: string): Value => {
    const r = pvRef(pv)
    let v: Value
    if (r.type === 'rc') v = rc
    else if (r.type === 'Ts') v = world.now
    else if (r.type === 'rU') v = req.rU ?? null
    else if (r.type === 'var') v = req.var.get(r.name) ?? null
    else if (r.type === 'shv') v = world.shv.get(r.name) ?? null
    else if (r.type === 'param') v = params[Number(r.name) - 1] ?? null
    else {
      const list = req.avp.get(r.name) ?? []
      const i = r.index === undefined ? 0 : Number(r.index.startsWith('$') ? read(r.index) : r.index)
      v = list[i] ?? null
    }
    return r.trans.reduce(transform, v)
  }
  const write = (pv: string, v: Value) => {
    const r = pvRef(pv)
    if (r.type === 'var') req.var.set(r.name, v)
    else if (r.type === 'ru') req.ru = String(v)
    else if (r.type === 'shv') world.shv.set(r.name, v)
    else if (r.type === 'avp') {
      if (r.index === '*') { if (v === null) req.avp.delete(r.name); else throw new Error('only NULL empties an AVP') }
      else if (v === null) req.avp.get(r.name)?.shift()
      else req.avp.set(r.name, [v, ...(req.avp.get(r.name) ?? [])])
    } else throw new Error(`cannot write ${pv}`)
  }
  /** A function's string parameter: its pseudo-variables replaced, as OpenSIPS formats them. */
  const format = (s: Value) =>
    String(s ?? '').replace(/\$\((?:var|avp|shv)\([^)]+\)(?:\[[^\]]+\])?(?:\{[^}]*\})*\)|\$(?:var|avp|shv|param)\([^)]+\)/g, pv => String(read(pv) ?? '<null>'))
  const outputs = (spec: string) => spec.split(';').map(s => s.trim())
  const call = (name: string, args: Node[]): number => {
    const str = (i: number) => format(evaluate(args[i]!))
    switch (name) {
      case 'xlog': world.logs.push(str(1)); return 1
      case 'is_present_hf': return req.replaces && str(0) === 'Replaces' ? 1 : -1
      case 't_reply':
      case 'send_reply': (req.replies ??= []).push(Number(evaluate(args[0]!))); return 1
      case 'route': return run(world, req, `route[${String((args[0] as { value?: Value }).value ?? '')}]`, args.slice(1).map(evaluate))
      case 'cache_fetch': {
        const key = str(1)
        const e = world.cache.get(key)
        if (!e || (e.until && e.until <= world.now)) return -2
        write((args[2] as { pv: string }).pv, e.value)
        return 1
      }
      case 'cache_store': {
        const ttl = Number(str(3))
        world.cache.set(str(1), { value: str(2), until: ttl > 0 ? world.now + ttl : 0 })
        return 1
      }
      case 'cache_remove': world.cache.delete(str(1)); return 1
      case 'ds_is_in_list': return req.declaredBy?.some(tenant => `tenant=${tenant}` === str(5)) ? 1 : -1
      case 'sql_query_one':
      case 'sql_query': {
        const rows = world.db(str(0))
        if (rows === -1) return -1
        if (!rows.length) return -2
        const outs = outputs(String(evaluate(args[1]!)))
        // $(avp(x)[0]) is the first row's.
        for (const row of name === 'sql_query_one' ? rows.slice(0, 1) : [...rows].reverse()) outs.forEach((o, i) => write(o, row[i] ?? null))
        return 1
      }
      default: throw new Error(`function not supported by this interpreter: ${name}`)
    }
  }
  const evaluate = (n: Node): Value => {
    switch (n.k) {
      case 'lit': return n.value
      case 'pv': return read(n.pv)
      case 'call': rc = call(n.name, n.args); return rc
      case 'un': return truthy(n.arg) ? 0 : 1
      case 'bin': {
        if (n.op === '||') return truthy(n.l) || truthy(n.r) ? 1 : 0
        if (n.op === '&&') return truthy(n.l) && truthy(n.r) ? 1 : 0
        const l = evaluate(n.l)
        const r = evaluate(n.r)
        if (n.op === '+') return typeof l === 'number' && typeof r === 'number' ? l + r : typeof l === 'number' && r === null ? l : `${l ?? ''}${r ?? ''}`
        if (n.op === '-') return num(l) - num(r)
        if (n.op === '=~') return l !== null && new RegExp(String(r)).test(String(l)) ? 1 : 0
        if (n.op === '==' || n.op === '!=') {
          const same = l === null || r === null ? l === r : typeof l === 'number' || typeof r === 'number' ? num(l) === num(r) : l === r
          return (n.op === '==') === same ? 1 : 0
        }
        const [a, b] = [num(l), num(r)]
        return (n.op === '>=' ? a >= b : n.op === '<=' ? a <= b : n.op === '>' ? a > b : a < b) ? 1 : 0
      }
      default: throw new Error(`not an expression: ${n.k}`)
    }
  }
  const truthy = (n: Node): boolean => {
    const v = evaluate(n)
    return n.k === 'call' ? num(v) > 0 : v !== null && v !== 0 && v !== ''
  }
  const exec = (n: Node): void => {
    switch (n.k) {
      case 'block': n.body.forEach(exec); return
      case 'if': if (truthy(n.cond)) exec(n.then); else if (n.else) exec(n.else); return
      case 'while': { let guard = 0; while (truthy(n.cond)) { exec(n.body); if (++guard > 10000) throw new Error('loop') } return }
      case 'return': throw new Returned(n.value ? num(evaluate(n.value)) : 1)
      case 'exit': throw new Exited()
      case 'assign': write(n.pv, evaluate(n.value)); return
      default: evaluate(n)
    }
  }
  try {
    exec(parse(tokenize(source ?? routeBody(route))))
    return 1
  } catch (e) {
    if (e instanceof Returned) return e.code
    if (e instanceof Exited) return 0
    throw e
  }
}

// ---- The database: two organisations, then down ----

const ORGS: Record<string, { tenant: string; domain: string }> = {
  A: { tenant: 'spec-A', domain: 'a.example.test' },
  B: { tenant: 'spec-B', domain: 'b.example.test' }
}
interface Trunk { setid: number; number: string; password: string; direct: Value[][] | -1; sites?: Value[][] }
interface State { up: boolean; domains: Record<string, string>; trunks: Record<string, Trunk> }
const hex = (s: string) => Buffer.from(s).toString('hex')
/** Answers the queries of route[tenant] (`sip_domains`) and of the default trunks' timer, column by column. */
const database = (state: State): Db => query => {
  if (!state.up) return -1
  const quoted = [...query.matchAll(/'([^']*)'/g)].map(m => m[1]!)
  if (/FROM sip_domains sd LEFT JOIN LATERAL/.test(query)) {
    const last = /o\.tenant_id <= '([^']*)'/.exec(query)?.[1] ?? ''
    const place = (tenant: string) => `${tenant <= last ? 1 : 0}${tenant}`
    return Object.entries(state.domains)
      .sort(([, a], [, b]) => (place(a) < place(b) ? -1 : 1))
      .slice(0, 5001)
      .map(([domain, tenant]) => {
        const t = state.trunks[tenant]
        return [tenant, domain, t ? [t.setid, 'trunk.example.test', 'e164', 1, t.number, hex('login'), hex(t.password), '', ''].join('|') : '0']
      })
  }
  if (/sip_domains/.test(query)) {
    const domain = quoted.find(q => q in state.domains)
    return domain ? [[state.domains[domain]!, 1]] : []
  }
  const trunk = Object.entries(state.trunks).find(([tenant]) => quoted.includes(tenant))?.[1]
  if (/FROM subscriber s CROSS JOIN LATERAL/.test(query)) return trunk?.direct ?? []
  if (/FROM emergency_sites/.test(query)) return trunk?.sites ?? []
  throw new Error(`a query the spec's database does not know: ${query.slice(0, 120)}`)
}
const twoOrgs = (): State => ({
  up: true,
  domains: { [ORGS.A!.domain]: ORGS.A!.tenant, [ORGS.B!.domain]: ORGS.B!.tenant },
  trunks: { 'spec-A': { setid: 7, number: '+33100000000', password: 'a|b;$c', direct: [['101', '+33100000101']] } }
})
const trunkOfB = (): Trunk => ({ setid: 8, number: '+33200000000', password: 'secret-b', direct: [['101', '+33200000101']] })
const readDefaultTrunks = (world: World) => run(world, newRequest(), 'timer_route[default_trunk, 15]')
/** What an emergency call of this extension takes: the result of route[default_trunk], and the trunk it wrote. */
const emergencyOf = (world: World, tenant: string, caller = '101') => {
  const req = newRequest()
  req.avp.set('tenant', [tenant])
  req.avp.set('caller', [caller])
  const code = run(world, req, 'route[default_trunk]')
  const avp = (name: string) => req.avp.get(name)?.[0] ?? null
  return { code, setid: avp('t_setid'), presented: avp('t_presented'), user: avp('t_user'), password: avp('t_pass'), realm: avp('t_realm'), pai: avp('t_pai') }
}

const tenantOf = (world: World, domain: string) => {
  const req = newRequest()
  const code = run(world, req, 'route[tenant]', [domain])
  return { code, tenant: req.avp.get('tenant')?.[0] ?? null, domain: req.avp.get('domain')?.[0] ?? null, req }
}

describe('the organisation of a request while the database is down (ADR 0036, second review 6b, n°1)', () => {
  it('reads the organisation of a domain from sip_domains while the database answers', () => {
    const world = newWorld(database(twoOrgs()))
    expect(tenantOf(world, 'A.Example.Test')).toMatchObject({ code: 1, tenant: 'spec-A', domain: 'a.example.test' })
    expect(tenantOf(world, 'b.example.test')).toMatchObject({ code: 1, tenant: 'spec-B', domain: 'b.example.test' })
  })

  it('keeps serving a domain it resolved before, for as long as the database stays down (a REGISTER refresh, a call)', () => {
    const state = twoOrgs()
    const world = newWorld(database(state))
    expect(tenantOf(world, 'a.example.test').tenant).toBe('spec-A')
    expect(tenantOf(world, 'b.example.test').tenant).toBe('spec-B')
    state.up = false
    for (const after of [31, 600, 6 * 3600]) {
      world.now = after
      expect(tenantOf(world, 'a.example.test'), `${after} s into the outage`).toMatchObject({ code: 1, tenant: 'spec-A', domain: 'a.example.test' })
      expect(tenantOf(world, 'b.example.test'), `${after} s into the outage`).toMatchObject({ code: 1, tenant: 'spec-B', domain: 'b.example.test' })
    }
  })

  it('still refuses a domain it has never resolved while the database is down', () => {
    const state = twoOrgs()
    const world = newWorld(database(state))
    tenantOf(world, 'a.example.test')
    state.up = false
    world.now = 600
    expect(tenantOf(world, 'b.example.test')).toMatchObject({ code: -1, tenant: null, domain: null })
    expect(tenantOf(world, 'unknown.example.test')).toMatchObject({ code: -1, tenant: null, domain: null })
  })

  it('never serves from memory a domain the database said is no organisation\'s any more', () => {
    const state = twoOrgs()
    const world = newWorld(database(state))
    expect(tenantOf(world, 'b.example.test').tenant).toBe('spec-B')
    delete state.domains['b.example.test']
    world.now = 31
    expect(tenantOf(world, 'b.example.test').code).toBe(-1)
    state.up = false
    world.now = 62
    expect(tenantOf(world, 'b.example.test')).toMatchObject({ code: -1, tenant: null })
  })

  it('takes the domain\'s new organisation once the database answers again', () => {
    const state = twoOrgs()
    const world = newWorld(database(state))
    tenantOf(world, 'a.example.test')
    state.up = false
    world.now = 600
    expect(tenantOf(world, 'a.example.test').tenant).toBe('spec-A')
    state.up = true
    state.domains['a.example.test'] = 'spec-C'
    world.now = 1200
    expect(tenantOf(world, 'a.example.test').tenant).toBe('spec-C')
  })

  it('places an emergency call ten minutes into an outage on the default trunk, presenting the caller\'s own direct number', () => {
    const state = twoOrgs()
    const world = newWorld(database(state))
    // Before the outage: the timer read the default trunk and the direct numbers; 101 registered.
    run(world, newRequest(), 'timer_route[default_trunk, 15]')
    expect(tenantOf(world, 'a.example.test').tenant).toBe('spec-A')
    state.up = false
    for (let t = 15; t <= 600; t += 15) {
      world.now = t
      run(world, newRequest(), 'timer_route[default_trunk, 15]')
    }
    // The call from 101@a.example.test: its organisation, then the default trunk as last read.
    const call = tenantOf(world, 'a.example.test')
    expect(call.code, 'route[tenant] for the emergency call').toBe(1)
    call.req.avp.set('caller', ['101'])
    expect(run(world, call.req, 'route[default_trunk]')).toBe(1)
    expect(call.req.avp.get('t_setid')?.[0]).toBe(7)
    expect(call.req.avp.get('t_presented')?.[0]).toBe('+33100000101')
  })

  it('keeps the default trunk and each extension\'s direct number of its organisation through an outage (dn:<tenant>:<extension>)', () => {
    const state = twoOrgs()
    const world = newWorld(database(state))
    run(world, newRequest(), 'timer_route[default_trunk, 15]')
    state.up = false
    for (let t = 15; t <= 600; t += 15) {
      world.now = t
      run(world, newRequest(), 'timer_route[default_trunk, 15]')
    }
    const req = newRequest()
    req.avp.set('tenant', ['spec-A'])
    req.avp.set('caller', ['101'])
    expect(run(world, req, 'route[default_trunk]')).toBe(1)
    expect(req.avp.get('t_presented')?.[0]).toBe('+33100000101')
  })

  it('never presents another organisation\'s direct number of the same extension on an emergency call', () => {
    const state = twoOrgs()
    const world = newWorld(database(state))
    run(world, newRequest(), 'timer_route[default_trunk, 15]')
    const req = newRequest()
    req.avp.set('tenant', ['spec-B'])
    req.avp.set('caller', ['101'])
    // spec-B has no trunk of its own here: the default trunk is spec-A's, never lent to spec-B with spec-A's 101 number.
    run(world, req, 'route[default_trunk]')
    expect(req.avp.get('t_presented')?.[0] ?? null).not.toBe('+33100000101')
  })
})

describe('the default trunk of each organisation, as last read (ADR 0036)', () => {
  it('gives an emergency call the trunk of its own organisation, however long the database is down', () => {
    const state = twoOrgs()
    state.trunks['spec-B'] = trunkOfB()
    const world = newWorld(database(state))
    readDefaultTrunks(world)
    state.up = false
    world.now = 3600
    readDefaultTrunks(world)
    expect(emergencyOf(world, 'spec-A')).toEqual({ code: 1, setid: 7, presented: '+33100000101', user: 'login', password: 'a|b;$c', realm: '', pai: 1 })
    expect(emergencyOf(world, 'spec-B')).toEqual({ code: 1, setid: 8, presented: '+33200000101', user: 'login', password: 'secret-b', realm: '', pai: 1 })
    expect(emergencyOf(world, 'spec-B', '102')).toMatchObject({ code: 1, setid: 8, presented: '+33200000000' })
  })

  it('forgets the trunk of the organisation that has none any more, and keeps the other\'s', () => {
    const state = twoOrgs()
    state.trunks['spec-B'] = trunkOfB()
    const world = newWorld(database(state))
    readDefaultTrunks(world)
    delete state.trunks['spec-A']
    readDefaultTrunks(world)
    expect(emergencyOf(world, 'spec-A')).toMatchObject({ code: -1, setid: null })
    expect(emergencyOf(world, 'spec-B')).toMatchObject({ code: 1, setid: 8 })
  })

  it('keeps the direct numbers of an organisation whose read fails while the other\'s succeeds', () => {
    const state = twoOrgs()
    state.trunks['spec-B'] = trunkOfB()
    const world = newWorld(database(state))
    readDefaultTrunks(world)
    state.trunks['spec-A']!.direct = -1
    state.trunks['spec-B'].direct = []
    readDefaultTrunks(world)
    expect(emergencyOf(world, 'spec-A').presented).toBe('+33100000101')
    expect(emergencyOf(world, 'spec-B').presented).toBe('+33200000000')
  })

  it('presents no direct number of the default trunk before, when those of the new one are not read yet', () => {
    const state = twoOrgs()
    const world = newWorld(database(state))
    readDefaultTrunks(world)
    state.trunks['spec-A'] = { ...state.trunks['spec-A']!, setid: 9, number: '+33100000900', direct: -1 }
    readDefaultTrunks(world)
    expect(emergencyOf(world, 'spec-A')).toMatchObject({ code: 1, setid: 9, presented: '+33100000900' })
  })

  it('reads the numbers of the trunk it has just read, whichever is the first by then', () => {
    const queries: string[] = []
    const answer = database(twoOrgs())
    readDefaultTrunks(newWorld(query => { queries.push(query); return answer(query) }))
    const numbers = queries.filter(q => /FROM subscriber s CROSS JOIN|FROM emergency_sites/.test(q))
    expect(numbers).toHaveLength(2)
    for (const q of numbers) expect(q).toContain("trunk_id = (SELECT id FROM trunks WHERE tenant_id = 'spec-A' AND setid = 7)")
  })

  it('stops asking a database that no longer answers, and still keeps the trunk of every organisation', () => {
    const state: State = { up: true, domains: {}, trunks: {} }
    for (let i = 1; i <= 20; i++) {
      state.domains[`o${i}.example.test`] = `spec-${i}`
      state.trunks[`spec-${i}`] = { ...trunkOfB(), setid: i, direct: -1 }
    }
    let asked = 0
    const answer = database(state)
    const world = newWorld(query => {
      if (/FROM sip_domains sd LEFT JOIN/.test(query)) return answer(query)
      asked++
      return -1
    })
    readDefaultTrunks(world)
    expect(asked).toBe(4)
    expect(emergencyOf(world, 'spec-20')).toMatchObject({ code: 1, setid: 20 })
  })

  const nameOf = (i: number) => `spec-${String(i).padStart(4, '0')}`
  const namesOf = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, i) => nameOf(first + i))
  const manyOrgs = (count: number): State => {
    const state: State = { up: true, domains: {}, trunks: {} }
    for (let i = 1; i <= count; i++) {
      state.domains[`o${i}.example.test`] = nameOf(i)
      state.trunks[nameOf(i)] = { ...trunkOfB(), setid: i }
    }
    return state
  }
  /** Each query about numbers takes a second: five organisations a run. `read`: whose numbers, in order. */
  const slowWorld = (state: State) => {
    const answer = database(state)
    const read: string[] = []
    const world: World = newWorld(query => {
      if (/FROM subscriber s CROSS JOIN LATERAL/.test(query)) read.push(/tenant_id = '([^']*)'/.exec(query)![1]!)
      if (!/FROM sip_domains sd LEFT JOIN/.test(query)) world.now += 1
      return answer(query)
    })
    return { world, read }
  }

  it('reads the numbers of as many organisations as it can before the next run, which goes on with the others, then the first', () => {
    const { world, read } = slowWorld(manyOrgs(12))
    readDefaultTrunks(world)
    expect(world.now).toBe(10)
    expect(read).toEqual(namesOf(1, 5))
    readDefaultTrunks(world)
    readDefaultTrunks(world)
    expect(read).toEqual([...namesOf(1, 12), ...namesOf(1, 3)])
  })

  it('goes on at the same place when organisations come and go between two runs', () => {
    const state = manyOrgs(12)
    const { world, read } = slowWorld(state)
    readDefaultTrunks(world)
    for (const i of [1, 2, 5]) delete state.domains[`o${i}.example.test`]
    state.domains['new.example.test'] = 'spec-0000'
    state.trunks['spec-0000'] = trunkOfB()
    readDefaultTrunks(world)
    expect(read.slice(5)).toEqual(namesOf(6, 10))
  })

  it('goes on after the organisations whose reads failed, and comes back to them in the same run', () => {
    const state = manyOrgs(5)
    for (const i of [1, 2]) state.trunks[nameOf(i)]!.direct = -1
    const answer = database(state)
    let failing = true
    const world = newWorld(query => (failing && /FROM emergency_sites/.test(query) && /'spec-000[12]'/.test(query) ? -1 : answer(query)))
    readDefaultTrunks(world)
    expect(emergencyOf(world, nameOf(5)).presented).toBe('+33200000000')
    failing = false
    for (const i of [1, 2]) state.trunks[nameOf(i)]!.direct = [['101', '+33200000101']]
    readDefaultTrunks(world)
    for (const i of [1, 5]) expect(emergencyOf(world, nameOf(i)).presented).toBe('+33200000101')
  })

  it('says when there are more organisations than a run reads, and reads the last ones in the next', () => {
    const state = manyOrgs(5000)
    for (const trunk of Object.keys(state.trunks)) delete state.trunks[trunk]
    const world = newWorld(database(state))
    readDefaultTrunks(world)
    expect(world.logs).toEqual([])
    state.domains['one-more.example.test'] = 'spec-more'
    state.trunks['spec-more'] = trunkOfB()
    world.shv.set('dt_last', '')
    readDefaultTrunks(world)
    expect(world.logs).toEqual([expect.stringContaining('more than 5000 organisations')])
    expect(emergencyOf(world, 'spec-more').setid).toBeNull()
    readDefaultTrunks(world)
    expect(emergencyOf(world, 'spec-more').setid).toBe(8)
  })

  it('has the trunk of every organisation before it reads the numbers of the first', () => {
    const state = twoOrgs()
    state.trunks['spec-B'] = trunkOfB()
    const answer = database(state)
    const known: string[][] = []
    const world: World = newWorld(query => {
      if (/FROM subscriber s CROSS JOIN LATERAL/.test(query)) known.push([...world.cache.keys()].filter(k => k.startsWith('dt:')))
      return answer(query)
    })
    readDefaultTrunks(world)
    expect(known[0]?.sort()).toEqual(['dt:spec-A', 'dt:spec-B'])
  })

  it('presents the number of the caller\'s site on the trunk of its organisation', () => {
    const state = twoOrgs()
    state.trunks['spec-B'] = { ...trunkOfB(), sites: [['101', '+33200000999']] }
    const world = newWorld(database(state))
    readDefaultTrunks(world)
    expect(emergencyOf(world, 'spec-B').presented).toBe('+33200000999')
    expect(emergencyOf(world, 'spec-A').presented).toBe('+33100000101')
  })
})

describe('the organisation of a call from an operator is the one that owns the number called', () => {
  const owners: Record<string, Value[]> = { '+33100000101': ['spec-A', 'a.example.test'], '+33200000101': ['spec-B', 'b.example.test'] }
  const trunkIn = routeBody('route[trunk_in]')
  const step = trunkIn.slice(trunkIn.indexOf('$var(tt_found) = 0;'), trunkIn.indexOf('record_route();'))
  const operator = () => {
    const state = { up: true, asked: 0, owners: { ...owners }, domains: twoOrgs().domains }
    const world = newWorld(query => {
      if (!state.up) return -1
      if (/auth_username = /.test(query)) return [[query.includes("'0033200000101'") ? '1' : '0']]
      if (!/FROM dids d (LEFT )?JOIN sip_domains/.test(query)) return database({ ...twoOrgs(), domains: state.domains })(query)
      state.asked++
      return Object.entries(state.owners).filter(([number]) => query.includes(`'${number}'`)).map(([, row]) => row)
    })
    return { world, state }
  }
  const incoming = (declaredBy: string[], n1: string, n2 = '', world = operator().world, rU?: string) => {
    const req = newRequest()
    if (rU) req.rU = rU
    req.declaredBy = declaredBy
    req.var.set('n1', n1)
    req.var.set('n2', n2)
    run(world, req, 'route[trunk_in]', [], step)
    return { replies: req.replies ?? [], tenant: req.avp.get('tenant')?.[0] ?? null, domain: req.avp.get('domain')?.[0] ?? null }
  }

  it('tells two organisations of the same operator apart', () => {
    expect(incoming(['spec-A', 'spec-B'], '+33100000101')).toEqual({ replies: [], tenant: 'spec-A', domain: 'a.example.test' })
    expect(incoming(['spec-A', 'spec-B'], '+33200000101')).toEqual({ replies: [], tenant: 'spec-B', domain: 'b.example.test' })
  })

  it('refuses a call to an organisation from an address that only another one declares', () => {
    expect(incoming(['spec-A'], '+33200000101')).toMatchObject({ replies: [404], tenant: null })
  })

  it('reads the number of the To when that of the Request-URI is no direct number', () => {
    expect(incoming(['spec-B'], '', '+33200000101').tenant).toBe('spec-B')
    expect(incoming(['spec-B'], '+33300000000', '+33200000101').tenant).toBe('spec-B')
  })

  it('refuses a call whose first number is of an organisation that does not declare the address, whoever has the other', () => {
    expect(incoming(['spec-B'], '+33100000101', '+33200000101')).toMatchObject({ replies: [404], tenant: null })
    // The To's is the first when the Request-URI is the user a trunk registers.
    expect(incoming(['spec-B'], '+33200000101', '+33100000101', undefined, '0033200000101')).toMatchObject({ replies: [404], tenant: null })
  })

  it('answers 503, never 404, when the organisation that has the number could not be read', () => {
    const { world, state } = operator()
    incoming([], '+33100000101', '', world)
    state.up = false
    world.now = 5
    expect(incoming(['spec-A'], '+33100000101', '', world)).toMatchObject({ replies: [503], tenant: null })
  })

  it('reads the To first when the Request-URI is the user a trunk registers, even one that reads as the number of another organisation', () => {
    const both = ['spec-A', 'spec-B']
    const { world, state } = operator()
    expect(incoming(both, '+33200000101', '+33100000101', world, '0033200000101').tenant).toBe('spec-A')
    expect(incoming(both, '+33200000101', '+33100000101', world, '+33200000101').tenant).toBe('spec-B')
    expect(incoming(both, '+33200000101', '+33300000000', world, '0033200000101').tenant).toBe('spec-B')
    // Not read because the database does not answer: refused rather than given to the wrong organisation.
    state.up = false
    world.now = 3600
    expect(incoming(both, '+33200000101', '+33100000101', world, '0033200000101')).toMatchObject({ replies: [503], tenant: null })
  })

  it('answers 404 for a number of nobody, asked of the database once in 10 s', () => {
    const { world, state } = operator()
    for (const now of [0, 9]) {
      world.now = now
      expect(incoming(['spec-A', 'spec-B'], '+33300000000', '', world)).toMatchObject({ replies: [404], tenant: null })
    }
    expect(state.asked).toBe(1)
    state.owners['+33300000000'] = owners['+33100000101']!
    world.now = 11
    expect(incoming(['spec-A'], '+33300000000', '', world).tenant).toBe('spec-A')
  })

  it('takes the organisation of a number as last read while the database does not answer', () => {
    const { world, state } = operator()
    incoming(['spec-A'], '+33100000101', '', world)
    state.up = false
    world.now = 3600
    expect(incoming(['spec-A'], '+33100000101', '', world)).toMatchObject({ replies: [], tenant: 'spec-A' })
  })

  it('answers 503, never 404, for a number not read because the database does not answer', () => {
    const { world, state } = operator()
    state.up = false
    expect(incoming(['spec-A'], '+33100000101', '', world)).toMatchObject({ replies: [503], tenant: null })
  })

  it('answers 503 when the first number could not be read, whoever has the other', () => {
    const { world, state } = operator()
    incoming(['spec-B'], '+33200000101', '', world)
    state.up = false
    world.now = 5
    expect(incoming(['spec-A', 'spec-B'], '+33100000101', '+33200000101', world)).toMatchObject({ replies: [503], tenant: null })
  })

  it('answers 503 when the target of the number could not be read, 404 when there is none', () => {
    const loaded = routeBody('route[trunk_in_loaded]')
    const judged = loaded.slice(loaded.indexOf('if ($var(did_rc) < 0 && $var(did_rc) != -2)'),loaded.indexOf('$dlg_val(codecs) ='))
    const answers = (rc: number, target: Value = null) => {
      const req = newRequest()
      req.var.set('did_rc', rc)
      if (target !== null) req.avp.set('did_target', [target])
      run(operator().world, req, 'route[trunk_in_loaded]', [], judged)
      return req.replies ?? []
    }
    expect(answers(1, '101')).toEqual([])
    expect(answers(-2)).toEqual([404])
    expect(answers(1, '1 01')).toEqual([404])
    expect(answers(-1)).toEqual([503])
  })

  it('answers 480 for a number of a suspended organisation, to the operators its trunks declare only, and rings once it is back', () => {
    const { world, state } = operator()
    state.owners['+33100000101'] = ['spec-A', '-']
    expect(incoming(['spec-A'], '+33100000101', '+33200000101', world)).toMatchObject({ replies: [480], tenant: null })
    expect(incoming(['spec-B'], '+33100000101', '', world)).toMatchObject({ replies: [404], tenant: null })
    state.owners['+33100000101'] = owners['+33100000101']!
    world.now = 11
    expect(incoming(['spec-A'], '+33100000101', '', world).tenant).toBe('spec-A')
  })

  it('answers 480 as soon as the domain of the organisation is gone, its number read before or not, and 503 while the database does not answer', () => {
    const { world, state } = operator()
    incoming(['spec-A'], '+33100000101', '', world)
    delete state.domains['a.example.test']
    state.owners['+33100000101'] = ['spec-A', '-']
    world.now = 31
    expect(incoming(['spec-A'], '+33100000101', '', world)).toMatchObject({ replies: [480], tenant: null })
    world.now = 61
    expect(incoming(['spec-A'], '+33100000101', '', world)).toMatchObject({ replies: [480], tenant: null })
    state.up = false
    world.now = 3600
    expect(incoming(['spec-A'], '+33100000101', '', world)).toMatchObject({ replies: [503], tenant: null })
  })

  it('forgets who had a number once the database says nobody has it', () => {
    const { world, state } = operator()
    incoming(['spec-A'], '+33100000101', '', world)
    delete state.owners['+33100000101']
    world.now = 61
    expect(incoming(['spec-A'], '+33100000101', '', world).replies).toEqual([404])
    state.up = false
    world.now = 120
    expect(incoming(['spec-A'], '+33100000101', '', world).replies).toEqual([503])
  })
})

// Wazo's call to a line: the contact mid_registrar gave Wazo is 103%40<domain> (usrloc use_domain, ADR 0036).
describe('Wazo\'s call to a line reads the extension and its organisation from the contact', () => {
  const start = TPL.indexOf("# Wazo's call to the windows of an extension")
  const refusal = TPL.slice(start, TPL.indexOf('if (!has_body_part', start)).replace('${SIP_DOMAIN}', ORGS.A!.domain)
  const from = TPL.indexOf('if (!route(tenant, $var(wl_dom)))', start)
  const tenantStep = from < 0 ? '' : TPL.slice(from, TPL.indexOf('$dlg_val(tenant) = $avp(tenant);', from))
  const wazoCall = (rU: string, replaces = false) => {
    const world = newWorld(database(twoOrgs()))
    const req = newRequest()
    req.rU = rU
    req.replaces = replaces
    run(world, req, '', [], refusal)
    if (req.replies?.length) return { replies: req.replies, tenant: null, ru: null }
    run(world, req, '', [], tenantStep)
    return { replies: req.replies ?? [], tenant: req.avp.get('tenant')?.[0] ?? null, ru: req.ru ?? null }
  }

  it('resolves the organisation of the contact\'s domain and the extension before the "%40"', () => {
    expect(wazoCall('103%40b.example.test')).toEqual({ replies: [], tenant: 'spec-B', ru: 'sip:103@b.example.test' })
  })

  it('serves a contact Wazo kept from before (no domain) in SIP_DOMAIN\'s organisation', () => {
    expect(wazoCall('103')).toEqual({ replies: [], tenant: 'spec-A', ru: 'sip:103@a.example.test' })
  })

  it('refuses a contact whose extension is not one the SIP server could have', () => {
    expect(wazoCall('%40b.example.test').replies).toEqual([403])
    expect(wazoCall('1 03%40b.example.test').replies).toEqual([403])
    expect(wazoCall('103%40').replies).toEqual([403])
  })

  it('refuses a call that replaces another', () => {
    expect(wazoCall('103%40b.example.test', true).replies).toEqual([403])
  })

  it('answers 404 for a contact whose domain is no organisation\'s', () => {
    expect(wazoCall('103%40nowhere.example.test').replies).toEqual([404])
  })
})
