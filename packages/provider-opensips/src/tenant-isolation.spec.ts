import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// ADR 0036: one OpenSIPS serves every organisation, each on its SIP domain; extension 101 of two organisations are two
// extensions. A statement of opensips.cfg.tpl that reads or writes a tenant's table without saying which tenant mixes
// two customers: this file fails on each one, by line, so a new statement cannot forget it either.
const TPL = readFileSync(new URL('../../../docker/opensips/opensips.cfg.tpl', import.meta.url), 'utf8')

const TENANT_TABLES = 'trunks|dids|call_rules|call_groups|display_names|emergency_sites|emergency_site_users|voicemail_boxes|push_targets|outbound_\\w+|dial_out_grants|call_flows|wazo_lines|subscriber'
const NOT_ALIAS = new Set(['WHERE', 'ON', 'SET', 'ORDER', 'LIMIT', 'LEFT', 'RIGHT', 'INNER', 'JOIN', 'CROSS', 'GROUP', 'USING', 'VALUES', 'WITH', 'AND', 'OR', 'UNION', 'RETURNING'])
/** The tenant of the request, in the script: written in the SQL string, or concatenated into it. */
const PIN = String.raw`'(?:"\s*\+\s*)?\$(?:var|avp)\(tenant\)`
/** `domain` (subscriber's key under use_domain 1) given a value: a variable, a concatenation or a literal, never empty. */
const DOMAIN_VALUE = String.raw`(?:'(?!')|\$)`
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

interface Offence {
  line: number
  table: string
  sql: string
}

/**
 * Each SQL fragment (a line: the script builds its statements one string at a time) that names a tenant's table must,
 * for each time it names it, filter that occurrence: `<alias>.tenant_id = '$var(tenant)'` (or `$avp(tenant)`), or a
 * `tenant_id` equal to another row's of the same statement; `subscriber` by its `domain` (or a `tenant_id`). And a
 * fragment whose filters only tie rows to each other must tie them to the request's tenant somewhere (a pin), unless
 * it ties them to a row of an outer fragment.
 */
const tenantBlindStatements = (source: string): { offences: Offence[]; checked: number } => {
  const offences: Offence[] = []
  let checked = 0
  source.split('\n').forEach((text, i) => {
    if (/^\s*#/.test(text)) return
    const refs = [...text.matchAll(new RegExp(String.raw`\b(?:FROM|JOIN|UPDATE|INTO)\s+(${TENANT_TABLES})\b(?:\s+(?:AS\s+)?([a-z_]\w*))?`, 'g'))].map(m => ({
      table: m[1]!,
      qualifier: m[2] && !NOT_ALIAS.has(m[2].toUpperCase()) ? m[2] : undefined
    }))
    if (!refs.length) return
    checked += refs.length
    const sql = text.trim().slice(0, 160)
    const defined = new Set(refs.map(r => r.qualifier ?? r.table))
    const needed = new Map<string, { table: string; count: number; subscriber: boolean }>()
    for (const r of refs) {
      const key = r.qualifier ?? r.table
      const n = needed.get(key) ?? { table: r.table, count: 0, subscriber: r.table === 'subscriber' }
      n.count++
      needed.set(key, n)
    }
    let pinned = false
    let outer = false
    for (const [key, { table, count, subscriber }] of needed) {
      const q = `(?:${esc(key)}\\.${key === table ? '|(?<![.\\w])' : ''})`
      const occurrences = (re: string) => (text.match(new RegExp(re, 'g')) ?? []).length
      const pins = occurrences(String.raw`${q}tenant_id\s*=\s*${PIN}`) + (subscriber ? occurrences(String.raw`${q}domain\s*=\s*${DOMAIN_VALUE}`) : 0)
      const ties = [...text.matchAll(new RegExp(String.raw`${q}tenant_id\s*=\s*(\w+)\.tenant_id|(\w+)\.tenant_id\s*=\s*${esc(key)}\.tenant_id`, 'g'))].map(m => m[1] ?? m[2]!)
      if (pins) pinned = true
      if (ties.some(t => !defined.has(t))) outer = true
      if (pins + ties.length < count) offences.push({ line: i + 1, table, sql })
    }
    if (!pinned && !outer && !offences.some(o => o.line === i + 1)) offences.push({ line: i + 1, table: refs[0]!.table, sql })
  })
  return { offences, checked }
}

/** The lines of the template (comments left out) that `re` matches, trimmed. */
const lines = (re: RegExp) => TPL.split('\n').filter(l => !/^\s*#/.test(l) && re.test(l)).map(l => l.trim())

const report = (offences: Offence[]) => [...new Set(offences.map(o => `opensips.cfg.tpl:${o.line} ${o.table}: ${o.sql}`))]

describe('the tenant guard of opensips.cfg.tpl', () => {
  it('flags a statement on a tenant table without a tenant, and passes one that has it', () => {
    const blind = `$var(q) = "SELECT 1 FROM call_rules r WHERE r.extension = '" + $rU + "'";`
    const pinned = `$var(q) = "SELECT 1 FROM call_rules r WHERE r.extension = '" + $rU + "' AND r.tenant_id = '" + $var(tenant) + "'";`
    const twice = `$var(q) = "SELECT (SELECT n.display_name FROM display_names n WHERE n.extension = 'a' AND n.tenant_id = '$var(tenant)'), (SELECT n.display_name FROM display_names n WHERE n.extension = 'b')";`
    const tied = `sql_query("SELECT 1 FROM emergency_sites es JOIN emergency_site_users eu ON eu.tenant_id = es.tenant_id JOIN subscriber sb ON sb.holder = eu.user_id AND sb.domain = '$var(domain)' WHERE es.tenant_id = '$var(tenant)'");`
    const tiedOnly = `sql_query("SELECT 1 FROM emergency_sites es JOIN emergency_site_users eu ON eu.tenant_id = es.tenant_id");`
    const correlated = `$var(c) = "(SELECT 1 FROM call_rules r WHERE r.extension = x.fb AND r.tenant_id = x.tenant_id)";`
    const account = `sql_query_one("SELECT 1 FROM subscriber s WHERE s.username = '$rU'", "$var(x)");`
    const accountOfDomain = `sql_query_one("SELECT 1 FROM subscriber s WHERE s.username = '$rU' AND s.domain = '$rd'", "$var(x)");`
    const comment = `# SELECT 1 FROM call_rules WHERE extension = 101`
    expect(tenantBlindStatements(blind).offences).toHaveLength(1)
    expect(tenantBlindStatements(pinned).offences).toEqual([])
    expect(tenantBlindStatements(twice).offences).toHaveLength(1)
    expect(tenantBlindStatements(tied).offences).toEqual([])
    expect(tenantBlindStatements(tiedOnly).offences).toHaveLength(1)
    expect(tenantBlindStatements(correlated).offences).toEqual([])
    expect(tenantBlindStatements(account).offences).toHaveLength(1)
    expect(tenantBlindStatements(accountOfDomain).offences).toEqual([])
    expect(tenantBlindStatements(comment)).toEqual({ offences: [], checked: 0 })
  })

  it('finds the statements of the script (it cannot pass for having read none)', () => {
    expect(tenantBlindStatements(TPL).checked).toBeGreaterThan(20)
  })
})

describe('opensips.cfg.tpl serves several organisations, each on its SIP domain (ADR 0036)', () => {
  it('filters by tenant every SQL statement on a tenant table (subscriber by domain)', () => {
    // The one that looks for whose number and trunk they are, before the tenant is known; a suspended organisation has
    // no row in sip_domains, and its trunk is still its own.
    const owner = "EXISTS (SELECT 1 FROM trunks b JOIN dids d ON d.tenant_id = b.tenant_id WHERE b.reg_aor <> '' AND b.auth_username = '$var(ru_user)' AND"
    const { offences } = tenantBlindStatements(TPL)
    expect(report(offences.filter(o => !o.sql.includes(owner.slice(0, 80))))).toEqual([])
    expect(lines(/b\.auth_username = '\$var\(ru_user\)'/).map(l => l.includes(owner))).toEqual([true])
  })

  it('authenticates and registers per domain: extension 101 of two domains are two accounts and two locations', () => {
    expect(lines(/^modparam\("(?:auth_db|usrloc)", "use_domain"/)).toEqual(['modparam("auth_db", "use_domain", 1)', 'modparam("usrloc", "use_domain", 1)'])
  })

  it("resolves the request's tenant from its domain in sip_domains", () => {
    expect(lines(/\bFROM sip_domains\b.*\bWHERE\b.*\bdomain\s*=.*\$(?:var|avp)\(tenant\)/), 'a query of sip_domains by domain, into $var(tenant)').toHaveLength(1)
  })

  it('checks the outbound caps and spending of the caller of its own tenant', () => {
    const calls = lines(/twake_outbound\(/)
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.filter(c => !/\$(?:var|avp)\(tenant\)/.test(c))).toEqual([])
  })

  it('counts the fraud thresholds per organisation: the caller is named with its tenant, and the profile is not one shared by all', () => {
    const checks = lines(/\bcheck_fraud\(/)
    expect(checks.length).toBeGreaterThan(0)
    for (const check of checks) {
      const [, user, profile] = /check_fraud\(\s*"([^"]*)"\s*,\s*"[^"]*"\s*,\s*([^)]+)\)/.exec(check) ?? []
      expect(user, check).toMatch(/\$(?:var|avp)\(tenant\)|\$rd|\$fd|@/)
      expect(profile?.trim(), check).not.toMatch(/^"?\d+"?$/)
    }
  })

  it('bounds the request rate of each source with pike', () => {
    expect(lines(/^loadmodule "pike\.so"/)).toEqual(['loadmodule "pike.so"'])
    expect(lines(/\bpike_check_req\(\)/).length, 'pike_check_req() called').toBeGreaterThan(0)
  })
})
