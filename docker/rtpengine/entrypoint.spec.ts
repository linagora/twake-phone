import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Decision for this need: rtpengine's Prometheus exporter (its HTTP listener, `--listen-http`, serving /metrics) is
// off unless RTPENGINE_METRICS_LISTEN ("host:port" or "port") is set; set, the daemon is started with
// --listen-http=<that value>. Nothing else on the command line changes.

const entrypoint = fileURLToPath(new URL('./entrypoint.sh', import.meta.url))

/** Runs the real entrypoint with a stand-in `rtpengine` that writes the arguments it was started with. */
const argsOf = (env: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), 'rtpengine-entry-'))
  const out = join(dir, 'argv')
  writeFileSync(join(dir, 'rtpengine'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${out}"\n`)
  chmodSync(join(dir, 'rtpengine'), 0o755)
  const run = spawnSync('/bin/sh', [entrypoint], { env: { PATH: `${dir}:/usr/bin:/bin`, ...env }, encoding: 'utf8' })
  expect(run.status, run.stderr).toBe(0)
  return readFileSync(out, 'utf8').trim().split('\n')
}

describe('rtpengine entrypoint', () => {
  it('starts the Prometheus exporter on the address given by RTPENGINE_METRICS_LISTEN', () => {
    expect(argsOf({ RTPENGINE_METRICS_LISTEN: '0.0.0.0:9901' })).toContain('--listen-http=0.0.0.0:9901')
    expect(argsOf({ RTPENGINE_METRICS_LISTEN: '9911' })).toContain('--listen-http=9911')
  })

  it('does not open an HTTP listener unless asked to', () => {
    expect(argsOf({}).filter(a => a.startsWith('--listen-http'))).toEqual([])
    expect(argsOf({ RTPENGINE_METRICS_LISTEN: '' }).filter(a => a.startsWith('--listen-http'))).toEqual([])
  })

  it('keeps the control socket and the text CLI where they were', () => {
    const args = argsOf({ RTPENGINE_METRICS_LISTEN: '0.0.0.0:9901' })
    expect(args).toEqual(expect.arrayContaining(['--listen-ng=127.0.0.1:22222', '--listen-cli=127.0.0.1:9900', '--foreground']))
  })
})
