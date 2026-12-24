// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { workplaceToReturnTo } from './workplace.js'

const { framed } = vi.hoisted(() => ({ framed: vi.fn(() => false) }))
vi.mock('../embedded.js', () => ({ isFramed: framed }))

const origins = ['https://*.example.org']
const apps = ['https://*-phone.example.org']
const openedFor = (workplace: string) => window.history.replaceState(null, '', `/?workplace=${encodeURIComponent(workplace)}`)

describe('workplaceToReturnTo', () => {
  afterEach(() => {
    framed.mockReturnValue(false)
    window.history.replaceState(null, '', '/')
  })

  it('is the page of a listed workplace, with its route', () => {
    openedFor('https://alice-phone.example.org/#/bridge/?dial=101')
    expect(workplaceToReturnTo(origins, apps)).toBe('https://alice-phone.example.org/#/bridge/?dial=101')
  })

  it('is nowhere else', () => {
    for (const other of ['https://example.com/', 'https://alice-phone.example.org.example.com/', 'https://alice-phone.example.org@example.com/', 'http://alice-phone.example.org/', 'javascript:alert(1)//-phone.example.org', '//alice-phone.example.org', 'x']) {
      openedFor(other)
      expect(workplaceToReturnTo(origins, apps), other).toBeNull()
    }
    openedFor('https://alice-phone.example.org/')
    expect(workplaceToReturnTo([], apps)).toBeNull()
  })

  it('is not another app of the workplace', () => {
    openedFor('https://alice-notes.example.org/')
    expect(workplaceToReturnTo(origins, apps)).toBeNull()
  })

  it('is no app when the deployment does not name the phone app', () => {
    openedFor('https://alice-phone.example.org/')
    expect(workplaceToReturnTo(origins)).toBeNull()
  })

  it('is not followed in a frame', () => {
    framed.mockReturnValue(true)
    openedFor('https://alice-phone.example.org/')
    expect(workplaceToReturnTo(origins, apps)).toBeNull()
  })
})
