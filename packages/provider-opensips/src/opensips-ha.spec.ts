import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Several OpenSIPS instances on one database (infra brief §B6, §B7; prod-readiness §7): the configuration as the
// entrypoint renders it, OpenSIPS replaced by a stub. That the instances really share the phones is only proven by
// SIP between two of them, which the Compose stack cannot run yet (one opensips service, host network, fixed ports).
const dir = fileURLToPath(new URL('../../../docker/opensips/', import.meta.url))
const hasEnvsubst = spawnSync('sh', ['-c', 'command -v envsubst']).status === 0
const tmp = mkdtempSync(join(tmpdir(), 'twakephone-opensips-ha-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
writeFileSync(join(tmp, 'cert.pem'), 'test')
writeFileSync(join(tmp, 'key.pem'), 'test')
writeFileSync(join(tmp, 'opensips'), '#!/bin/sh\nexit 0\n')
chmodSync(join(tmp, 'opensips'), 0o755)

const render = (env: Record<string, string> = {}) => {
  const out = join(tmp, `opensips-${Math.random().toString(36).slice(2)}.cfg`)
  const run = spawnSync('sh', [join(dir, 'entrypoint.sh')], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', CFG_TEMPLATE: join(dir, 'opensips.cfg.tpl'), CFG_OUT: out, OPENSIPS_BIN: join(tmp, 'opensips'), TLS_CERT: join(tmp, 'cert.pem'), TLS_KEY: join(tmp, 'key.pem'), TRUNK_SQL: join(tmp, 'none.sql'), ...env },
    encoding: 'utf8'
  })
  return { status: run.status, stderr: run.stderr, cfg: run.status === 0 ? readFileSync(out, 'utf8') : '' }
}
const modparams = (cfg: string, module: string) => cfg.split('\n').filter((l) => l.startsWith(`modparam("${module}"`))

// The columns usrloc 3.6 reads and writes (OpenSIPS scripts/postgres/usrloc-create.sql, table version 1013).
const LOCATION_COLUMNS = ['contact_id', 'username', 'domain', 'contact', 'received', 'path', 'expires', 'q', 'callid', 'cseq', 'last_modified', 'flags', 'cflags', 'user_agent', 'socket', 'methods', 'sip_instance', 'kv_store', 'attr']
const TRUNK_SQL_FILE = readFileSync(join(dir, 'trunk.sql'), 'utf8')

describe.skipIf(!hasEnvsubst)('several OpenSIPS instances: the registrations (brief §B6)', () => {
  it('keeps the registrations in the shared database, so another instance finds a phone registered on this one and a restarted one finds it again', () => {
    const url = 'postgres://twake:secret@db.internal:5432/twake'
    const { status, stderr, cfg } = render({ OPENSIPS_DB_URL: url })
    expect(status, stderr).toBe(0)
    expect(cfg).not.toContain('single-instance-no-db')
    // sql-only: no copy in memory, every lookup reads the table every instance writes (usrloc 3.6, working_mode_preset).
    expect(modparams(cfg, 'usrloc')).toContain('modparam("usrloc", "working_mode_preset", "sql-only")')
    expect(modparams(cfg, 'usrloc')).toContain(`modparam("usrloc", "db_url", "${url}")`)
    // Still one location per organisation (ADR 0036).
    expect(modparams(cfg, 'usrloc')).toContain('modparam("usrloc", "use_domain", 1)')
  })

  it('creates the location table OpenSIPS 3.6 reads before it starts, with the tables of the trunks (trunk.sql)', () => {
    expect(TRUNK_SQL_FILE).toMatch(/CREATE TABLE IF NOT EXISTS location \(/)
    expect(TRUNK_SQL_FILE).toMatch(/\('location', 1013\)/)
  })
})

// Against a real PostgreSQL (TEST_DATABASE_URL): the table as entrypoint.sh creates it (trunk.sql), written as usrloc
// writes it on one instance and read as another one reads it.
if (process.env.TEST_DATABASE_URL) {
  describe('the location table every instance shares (brief §B6)', () => {
    const schema = 'spec_opensips_ha'
    const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2, options: `-c search_path=${schema} -c client_min_messages=warning` })
    beforeAll(async () => {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await pool.query(`CREATE SCHEMA ${schema}`)
    })
    afterAll(async () => {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await pool.end()
    })

    it('is made by trunk.sql, again at every start without harm, at the version usrloc 3.6 checks', async () => {
      await pool.query(TRUNK_SQL_FILE)
      await pool.query(TRUNK_SQL_FILE)
      const columns = await pool.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'location'", [schema])
      expect(columns.rows.map((r) => r.column_name).sort()).toEqual([...LOCATION_COLUMNS].sort())
      const version = await pool.query<{ table_version: number }>("SELECT table_version FROM version WHERE table_name = 'location'")
      expect(version.rows).toEqual([{ table_version: 1013 }])
    })

    it('gives the instance that looks up 101 of one organisation the contact another instance saved for it, never the 101 of another', async () => {
      // As usrloc's sql-only mode inserts a contact (instance A, the phone's WebSocket on it).
      const insert = 'INSERT INTO location (username, domain, contact, received, path, expires, q, callid, cseq, last_modified, flags, cflags, user_agent, socket, methods, sip_instance, kv_store, attr) VALUES ($1, $2, $3, $4, NULL, $5, 1.0, $6, 1, now(), 0, NULL, $7, $8, 8191, NULL, NULL, NULL)'
      const expires = Math.floor(Date.now() / 1000) + 300
      await pool.query(insert, ['101', 'acme.phone.example', 'sip:a1b2@df7jal23ls0d.invalid;transport=ws', 'sip:198.51.100.7:50001;transport=ws', expires, 'call-acme', 'JsSIP', 'ws:10.0.0.1:8088'])
      await pool.query(insert, ['101', 'beta.phone.example', 'sip:c3d4@kq8sl2ma9z1x.invalid;transport=ws', 'sip:203.0.113.9:50002;transport=ws', expires, 'call-beta', 'JsSIP', 'ws:10.0.0.1:8088'])
      // As instance B's lookup reads an address of record (use_domain 1).
      const found = await pool.query<{ contact: string }>('SELECT contact FROM location WHERE username = $1 AND domain = $2 AND expires > $3', ['101', 'acme.phone.example', Math.floor(Date.now() / 1000)])
      expect(found.rows).toEqual([{ contact: 'sip:a1b2@df7jal23ls0d.invalid;transport=ws' }])
    })
  })
}

describe.skipIf(!hasEnvsubst)('several OpenSIPS instances: the registration to the operator (brief §B6)', () => {
  it('registers the operator trunk from the designated instance only (REGISTRANT_ENABLED), on by default for a single instance', () => {
    for (const env of [{}, { REGISTRANT_ENABLED: '1' }]) {
      const { status, stderr, cfg } = render(env)
      expect(status, stderr).toBe(0)
      expect(cfg).toContain('loadmodule "uac_registrant.so"')
      expect(modparams(cfg, 'uac_registrant').length).toBeGreaterThan(0)
    }
    // Every other instance: uac_registrant never loaded, so it never REGISTERs the same AOR from another address.
    const { status, stderr, cfg } = render({ REGISTRANT_ENABLED: '0' })
    expect(status, stderr).toBe(0)
    expect(cfg).not.toMatch(/^loadmodule "uac_registrant\.so"/m)
    expect(modparams(cfg, 'uac_registrant')).toEqual([])
    // It still takes the operator's calls and calls out through the trunk.
    for (const module of ['dispatcher', 'dialplan', 'uac_auth']) expect(cfg).toContain(`loadmodule "${module}.so"`)
  })

  it('refuses a REGISTRANT_ENABLED that is neither 1 nor 0, rather than guess whether this instance registers', () => {
    for (const value of ['yes', '2', 'true', ' 1']) {
      const { status, stderr } = render({ REGISTRANT_ENABLED: value })
      expect(status, value).toBe(1)
      expect(stderr).toMatch(/REGISTRANT_ENABLED/)
    }
  })
})

describe.skipIf(!hasEnvsubst)('several rtpengines (brief §B7)', () => {
  const socks = (cfg: string) => modparams(cfg, 'rtpengine').filter((l) => l.includes('"rtpengine_sock"'))

  it('keeps a single rtpengine as it is', () => {
    const { status, stderr, cfg } = render({ RTPENGINE_SOCK: 'udp:127.0.0.1:22222' })
    expect(status, stderr).toBe(0)
    expect(socks(cfg)).toEqual(['modparam("rtpengine", "rtpengine_sock", "udp:127.0.0.1:22222")'])
  })

  it('puts every rtpengine of RTPENGINE_SOCK in one set, so the calls are spread over them and a new call goes to another when one is lost', () => {
    const one = 'modparam("rtpengine", "rtpengine_sock", "udp:10.0.0.11:22222 udp:10.0.0.12:22222 udp:10.0.0.13:22223")'
    for (const list of ['udp:10.0.0.11:22222,udp:10.0.0.12:22222,udp:10.0.0.13:22223', 'udp:10.0.0.11:22222 udp:10.0.0.12:22222 udp:10.0.0.13:22223', 'udp:10.0.0.11:22222, udp:10.0.0.12:22222 ,udp:10.0.0.13:22223']) {
      const { status, stderr, cfg } = render({ RTPENGINE_SOCK: list })
      expect(status, `${list}: ${stderr}`).toBe(0)
      expect(socks(cfg), list).toEqual([one])
    }
  })

  it('refuses an RTPENGINE_SOCK it cannot read as rtpengine control sockets, naming the variable', () => {
    for (const bad of [',', 'udp:10.0.0.11', 'udp:10.0.0.11:22222,udp:10.0.0.12', 'udp:10.0.0.11:22222")\nloadmodule "exec.so', 'udp:10.0.0.11:99999']) {
      const { status, stderr } = render({ RTPENGINE_SOCK: bad })
      expect(status, JSON.stringify(bad)).toBe(1)
      expect(stderr, JSON.stringify(bad)).toMatch(/RTPENGINE_SOCK/)
    }
  })
})

describe.skipIf(!hasEnvsubst)('the metrics of OpenSIPS (prod-readiness §7)', () => {
  it('serves no metrics and opens no HTTP port by default', () => {
    const { status, stderr, cfg } = render()
    expect(status, stderr).toBe(0)
    expect(cfg).not.toMatch(/^loadmodule "(httpd|prometheus)\.so"/m)
    expect(modparams(cfg, 'httpd')).toEqual([])
    expect(modparams(cfg, 'prometheus')).toEqual([])
  })

  it('exposes the statistics to Prometheus on OPENSIPS_METRICS_PORT, on the loopback unless told otherwise', () => {
    const { status, stderr, cfg } = render({ OPENSIPS_METRICS_PORT: '9434' })
    expect(status, stderr).toBe(0)
    const httpd = cfg.indexOf('loadmodule "httpd.so"')
    const prometheus = cfg.indexOf('loadmodule "prometheus.so"')
    expect(httpd).toBeGreaterThan(-1)
    // prometheus needs httpd loaded before it.
    expect(prometheus).toBeGreaterThan(httpd)
    expect(modparams(cfg, 'httpd')).toContain('modparam("httpd", "ip", "127.0.0.1")')
    expect(modparams(cfg, 'httpd')).toContain('modparam("httpd", "port", 9434)')
    // Its default exports nothing: some statistics must be named.
    const stats = modparams(cfg, 'prometheus').map((l) => /^modparam\("prometheus", "statistics", "([^"]*)"\)$/.exec(l)?.[1]).filter((s) => s !== undefined)
    expect(stats.length).toBeGreaterThan(0)
    expect(stats.join(' ').trim()).not.toBe('')
  })

  it('listens on a private address when given one (OPENSIPS_METRICS_IP), never on a public one or on every address', () => {
    const { status, stderr, cfg } = render({ OPENSIPS_METRICS_PORT: '9434', OPENSIPS_METRICS_IP: '10.0.0.5' })
    expect(status, stderr).toBe(0)
    expect(modparams(cfg, 'httpd')).toContain('modparam("httpd", "ip", "10.0.0.5")')
    for (const ip of ['203.0.113.5', '0.0.0.0', '*', 'localhost; rm']) {
      const bad = render({ OPENSIPS_METRICS_PORT: '9434', OPENSIPS_METRICS_IP: ip })
      expect(bad.status, ip).toBe(1)
      expect(bad.stderr, ip).toMatch(/OPENSIPS_METRICS_IP/)
    }
  })

  it('refuses an OPENSIPS_METRICS_PORT that is not a port httpd takes (1024 to 65535)', () => {
    for (const port of ['metrics', '80', '1023', '65536', '9434x']) {
      const { status, stderr } = render({ OPENSIPS_METRICS_PORT: port })
      expect(status, port).toBe(1)
      expect(stderr, port).toMatch(/OPENSIPS_METRICS_PORT/)
    }
  })

  it('has the httpd and prometheus modules in the image (not in the base package)', () => {
    const dockerfile = readFileSync(join(dir, 'Dockerfile'), 'utf8')
    // OpenSIPS packaging/debian/rules: httpd is in opensips-http-modules, prometheus in opensips-prometheus-module.
    expect(dockerfile).toMatch(/\bopensips-http-modules\b/)
    expect(dockerfile).toMatch(/\bopensips-prometheus-module\b/)
  })
})
