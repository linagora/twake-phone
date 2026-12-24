import { describe, expect, it } from 'vitest'
import { parseConfig } from './config.js'

describe('parseConfig', () => {
  const ok = { gatewayUrl: 'https://phone.example.fr/', oidc: { authority: 'https://auth.example.fr', clientId: 'twakephone-web', scope: 'openid' } }

  it('keeps the fields it knows and trims the gateway URL', () => {
    expect(parseConfig(ok)).toEqual({ gatewayUrl: 'https://phone.example.fr', oidc: { authority: 'https://auth.example.fr', clientId: 'twakephone-web', scope: 'openid' } })
  })

  it('names the missing field', () => {
    expect(() => parseConfig({ ...ok, gatewayUrl: 'phone.example.fr' })).toThrow(/gatewayUrl/)
    expect(() => parseConfig({ ...ok, oidc: { ...ok.oidc, clientId: '' } })).toThrow(/clientId/)
    expect(() => parseConfig({ gatewayUrl: ok.gatewayUrl })).toThrow(/oidc/)
    expect(() => parseConfig('nope')).toThrow(/object/)
  })

  it('keeps the page of Twake Contacts, an http(s) URL', () => {
    expect(parseConfig({ ...ok, contactsUrl: 'https://contacts.example.fr/embed/phone' }).contactsUrl).toBe('https://contacts.example.fr/embed/phone')
    expect(() => parseConfig({ ...ok, contactsUrl: 'javascript:alert(1)' })).toThrow(/contactsUrl/)
  })

  it('keeps the origins of the workplaces, https only', () => {
    expect(parseConfig({ ...ok, platformOrigins: ['https://*.example.fr'] }).platformOrigins).toEqual(['https://*.example.fr'])
    for (const platformOrigins of ['https://*.example.fr', ['http://a.example.fr'], [42]]) expect(() => parseConfig({ ...ok, platformOrigins })).toThrow(/platformOrigins/)
  })

  it('keeps the origins of the Workplace app, https only but on localhost', () => {
    for (const workplaceApps of [['https://*-phone.example.fr'], ['http://localhost:8080']]) expect(parseConfig({ ...ok, workplaceApps }).workplaceApps).toEqual(workplaceApps)
    for (const app of ['*-phone.example.fr', 'http://alice-phone.example.fr', 'http://localhost.example.fr', 'http://localhost:80.example.fr'])
      expect(() => parseConfig({ ...ok, workplaceApps: [app] }), app).toThrow(/workplaceApps/)
  })

  it('leaves optional fields out when absent', () => {
    expect(parseConfig({ gatewayUrl: 'http://gw', oidc: { authority: 'http://idp', clientId: 'c' } }).oidc).toEqual({ authority: 'http://idp', clientId: 'c' })
  })
})
