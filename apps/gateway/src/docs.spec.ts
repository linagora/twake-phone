import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from './app.js'
import { DevAuthenticator } from './auth.js'
import { ProviderRegistry } from './registry.js'

const saved = { NODE_ENV: process.env.NODE_ENV, API_DOCS: process.env.API_DOCS }
const restore = (key: 'NODE_ENV' | 'API_DOCS') => (saved[key] === undefined ? delete process.env[key] : (process.env[key] = saved[key]))
afterEach(() => {
  restore('NODE_ENV')
  restore('API_DOCS')
})

const docsStatus = async (env: { NODE_ENV: string; API_DOCS?: string }) => {
  process.env.NODE_ENV = env.NODE_ENV
  if (env.API_DOCS === undefined) delete process.env.API_DOCS
  else process.env.API_DOCS = env.API_DOCS
  const app = await buildApp(new ProviderRegistry([]), { auth: new DevAuthenticator() })
  try {
    return (await app.inject('/docs/')).statusCode
  } finally {
    await app.close()
  }
}

describe('Swagger UI (/docs)', () => {
  it('is not served in production by default', async () => {
    expect(await docsStatus({ NODE_ENV: 'production' })).toBe(404)
  })

  it('is served in production when API_DOCS=1', async () => {
    expect(await docsStatus({ NODE_ENV: 'production', API_DOCS: '1' })).toBe(200)
  })

  it('is served outside production by default', async () => {
    expect(await docsStatus({ NODE_ENV: 'development' })).toBe(200)
  })
})
