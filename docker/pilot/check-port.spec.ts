import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type AddressInfo, type Server } from 'node:net'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('./check-port.sh', import.meta.url))
const check = (port: number, process: string) => spawnSync(script, [String(port), process], { encoding: 'utf8' })

describe('check-port.sh', () => {
  let server: Server
  let port: number
  const title = process.title
  beforeEach(async () => {
    process.title = 'port-holder'
    server = createServer()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })
  afterEach(() => {
    process.title = title
    server.close()
  })

  it('succeeds when the process expected listens on the port', () => {
    const run = check(port, 'port-holder')
    expect(run.status, run.stdout + run.stderr).toBe(0)
    expect(run.stdout).toBe('')
  })

  it('succeeds when another process has the port on another address', async () => {
    const other = spawn(process.execPath, ['-e', `process.title = 'other'; require('node:net').createServer().listen(${port}, '127.0.0.2', () => console.log('ready'))`])
    try {
      await once(other.stdout, 'data')
      expect(check(port, 'port-holder').status).toBe(0)
      expect(check(port, 'other').status).toBe(0)
    } finally {
      other.kill()
    }
  })

  it('names the process that holds the port instead', () => {
    const run = check(port, 'caddy')
    expect(run.status).toBe(1)
    expect(run.stdout).toContain(`caddy does not listen on ${port}`)
    expect(run.stdout).toMatch(new RegExp(`^ *${process.pid} .*port-holder`, 'm'))
  })

  it('gives the program of that process, never its arguments', () => {
    process.title = 'port-holder --token=s3cret'
    const run = check(port, 'caddy')
    expect(run.stdout).not.toContain('s3cret')
    expect(run.stdout).toContain(`/proc/${process.pid}/exe -> ${process.execPath}`)
  })

  it('says so when nothing holds the port', async () => {
    await new Promise(resolve => server.close(resolve))
    const run = check(port, 'caddy')
    expect(run.status).toBe(1)
    expect(run.stdout).toContain('What holds the port:\nnothing\n')
  })
})
