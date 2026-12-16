import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const docker = (path: string) => readFileSync(fileURLToPath(new URL(`../../../docker/${path}`, import.meta.url)), 'utf8')
const dockerfiles = ['Dockerfile.gateway', 'Dockerfile.web', 'opensips/Dockerfile', 'rtpengine/Dockerfile']

describe('image hygiene', () => {
  it.each(dockerfiles)('%s pins every base image by digest', file => {
    const stages = docker(file).split('\n').filter(line => /^\s*FROM\s/i.test(line))
    expect(stages.length).toBeGreaterThan(0)
    const [first, ...later] = stages
    const named = new Set([...stages.map(l => /\sAS\s+(\S+)/i.exec(l)?.[1]).filter(Boolean)])
    for (const line of [first, ...later]) {
      const image = line.trim().split(/\s+/)[1]
      if (named.has(image)) continue // a later stage built FROM an earlier one
      expect(image, line).toMatch(/@sha256:[0-9a-f]{64}$/)
    }
  })

  it.each(['Dockerfile.gateway', 'Dockerfile.web'])('%s runs its process under tini', file => {
    const entrypoint = docker(file).split('\n').find(l => /^\s*ENTRYPOINT\s/.test(l))
    expect(entrypoint, 'no ENTRYPOINT').toBeDefined()
    expect(entrypoint).toContain('tini')
  })

  it('OpenSIPS management FIFO is private to its owner (0600)', () => {
    const mode = /modparam\("mi_fifo",\s*"fifo_mode",\s*(\w+)\)/.exec(docker('opensips/opensips.cfg.tpl'))?.[1]
    expect(mode).toBe('0600')
  })
})
