import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

// One active OpenSIPS and a standby that takes over when it dies (decision of 2026-12-16, active/standby; infra brief
// §B6, §B7; prod-readiness §7): the configuration as the entrypoint renders it, OpenSIPS replaced by a stub.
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

describe.skipIf(!hasEnvsubst)('the standby that takes over (active/standby)', () => {
  it('restores the calls in progress from the database when it starts, so a call answered on the active one can still be ended and billed', () => {
    const url = 'postgres://twake:secret@db.internal:5432/twake'
    const { status, stderr, cfg } = render({ OPENSIPS_DB_URL: url })
    expect(status, stderr).toBe(0)
    // dialog db_mode 2: written every db_update_period, read back at start (OpenSIPS dialog module).
    expect(modparams(cfg, 'dialog')).toContain('modparam("dialog", "db_mode", 2)')
    expect(modparams(cfg, 'dialog')).toContain(`modparam("dialog", "db_url", "${url}")`)
  })

  it('keeps the registrations in its memory only: the browsers register again on the one that takes over', () => {
    const { status, stderr, cfg } = render()
    expect(status, stderr).toBe(0)
    expect(modparams(cfg, 'usrloc')).toContain('modparam("usrloc", "working_mode_preset", "single-instance-no-db")')
    expect(modparams(cfg, 'usrloc').some((l) => l.includes('"db_url"'))).toBe(false)
  })
})

describe.skipIf(!hasEnvsubst)('the registration to the operator (brief §B6)', () => {
  it('registers the operator trunk from the active instance only (REGISTRANT_ENABLED), never from a hot standby; on by default', () => {
    for (const env of [{}, { REGISTRANT_ENABLED: '1' }] as Record<string, string>[]) {
      const { status, stderr, cfg } = render(env)
      expect(status, stderr).toBe(0)
      expect(cfg).toContain('loadmodule "uac_registrant.so"')
      expect(modparams(cfg, 'uac_registrant').length).toBeGreaterThan(0)
    }
    // A hot standby: uac_registrant never loaded, so it never REGISTERs the same AOR from another address.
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
