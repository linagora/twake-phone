// @vitest-environment jsdom
import { TwakeMuiThemeProvider } from '@linagora/twake-mui'
import type { Person } from '@twake/telephony-client'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PeopleResults, type PeopleResultsProps } from './PeopleResults.js'

const ALICE: Person = { name: 'Alice Martin', email: 'alice@example.com', extension: '201', avatarUrl: 'https://alice.example.com/public/avatar' }
const BOB: Person = { name: 'Bob Durand', email: 'bob@example.org' }

vi.mock('../gateway.js', () => ({ useGateway: () => ({ me: { extension: '101' } }) }))
const i18n = { lang: 'en', t: (key: string, vars?: Record<string, string>) => (vars ? `${key} ${Object.values(vars).join(' | ')}` : key) }
vi.mock('../i18n/useT.js', () => ({ useT: () => i18n }))

describe('PeopleResults', () => {
  let root: Root
  let host: HTMLDivElement
  const onPick = vi.fn<PeopleResultsProps['onPick']>()
  const show = (props: Partial<PeopleResultsProps>) =>
    act(() =>
      root.render(
        <TwakeMuiThemeProvider>
          <PeopleResults status="done" people={[]} disabled={false} onPick={onPick} {...props} />
        </TwakeMuiThemeProvider>
      )
    )
  const texts = () => [...host.querySelectorAll('li .MuiListItemText-root')].map(row => row.textContent)
  const callable = () => host.querySelectorAll<HTMLElement>('li [role="button"]')
  const said = () => host.querySelector('[role="status"]')?.textContent

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    onPick.mockReset()
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  })

  it('calls the extension of the person picked', () => {
    show({ people: [BOB, ALICE] })
    expect(texts()).toEqual(['Bob Durandbob@example.org', 'Alice Martinauth.extension 201'])
    expect(host.querySelector('img')?.src).toBe(ALICE.avatarUrl)
    expect(callable()).toHaveLength(1)
    act(() => callable()[0]!.click())
    expect(onPick.mock.calls).toEqual([['201', 'Alice Martin']])
  })

  it('has nobody to call among oneself and the contacts without a number', () => {
    show({ people: [BOB, { ...ALICE, extension: '101' }] })
    expect(texts()).toHaveLength(2)
    expect(callable()).toHaveLength(0)
  })

  it('shows the email of someone without a name, once', () => {
    show({ people: [{ email: 'carol@example.com' }] })
    expect(texts()).toEqual(['carol@example.com'])
  })

  it('cuts a long email, never an extension', () => {
    show({ people: [BOB, ALICE] })
    expect([...host.querySelectorAll('.MuiListItemText-secondary')].map(line => [line.textContent, line.classList.contains('MuiTypography-noWrap')])).toEqual([
      ['bob@example.org', true],
      ['auth.extension 201', false]
    ])
  })

  it('fades at the bottom as far as it can scroll', () => {
    show({ people: [BOB, ALICE] })
    const list = [...host.querySelector('ul')!.classList].at(-1)!
    const css = [...document.querySelectorAll('style')].map(style => style.textContent).join('')
    expect(css).toMatch(new RegExp(`\\.${list}\\{[^}]*mask-image:linear-gradient[^}]*animation-timeline:scroll\\(self\\)`))
  })

  it('says how the search goes', () => {
    const says = (props: Partial<PeopleResultsProps>) => {
      show(props)
      return said()
    }
    expect(says({ status: 'searching' })).toBe('people.searching')
    expect(says({ status: 'failed' })).toBe('people.failed')
    expect(says({})).toBe('people.none')
    expect(says({ people: [ALICE] })).toBe('people.foundOne')
    expect(says({ people: [ALICE, BOB] })).toBe('people.found 2')
  })
})
