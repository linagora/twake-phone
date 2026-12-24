import { describe, expect, it } from 'vitest'
import { isWorkplaceApp } from './workplaceApp.js'

describe('isWorkplaceApp', () => {
  const apps = ['https://*-phone.example.org', 'https://phone.*.example.net']

  it('is the phone app of any workplace', () => {
    for (const origin of ['https://alice-phone.example.org', 'https://a-b-phone.example.org', 'https://phone.alice.example.net']) expect(isWorkplaceApp(origin, apps), origin).toBe(true)
  })

  it('is not another app, another domain, nor another scheme or port', () => {
    for (const origin of ['https://alice-notes.example.org', 'https://-phone.example.org', 'https://x.alice-phone.example.org', 'https://alice-phone.example.org.example.com', 'https://alice-phonexexample.org', 'http://alice-phone.example.org', 'https://alice-phone.example.org:8443', 'null', ''])
      expect(isWorkplaceApp(origin, apps), origin).toBe(false)
  })

  it('takes every character of the setting but * as it is written', () => {
    for (const app of ['https://(alice|bob)-phone.example.org', 'https://alic.?-phone.example.org', 'https://[a-z]+-phone.example.org']) expect(isWorkplaceApp('https://alice-phone.example.org', [app]), app).toBe(false)
  })

  it('is no page when the deployment names none', () => {
    for (const none of [undefined, []]) expect(isWorkplaceApp('https://alice-phone.example.org', none)).toBe(false)
  })
})
