// @vitest-environment jsdom
import type { Person } from '@twake/telephony-client'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePeopleSearch, type PeopleSearch } from './usePeopleSearch.js'

const PAUL: Person = { name: 'Paul Dupont', email: 'paul@acme.test', extension: '201' }
const { gateway } = vi.hoisted(() => {
  const features: { peopleSearch?: boolean } = {}
  return { gateway: { client: { searchPeople: vi.fn<(q: string) => Promise<Person[]>>() }, me: { features } } }
})
vi.mock('./gateway.js', () => ({ useGateway: () => gateway }))

describe('usePeopleSearch', () => {
  let root: Root
  let shown: PeopleSearch
  const Probe = ({ query }: { query: string }) => {
    shown = usePeopleSearch(query)
    return null
  }
  const type = (query: string) => act(async () => root.render(<Probe query={query} />))
  const wait = (ms = 250) => act(() => vi.advanceTimersByTimeAsync(ms))
  const { searchPeople } = gateway.client

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
    searchPeople.mockReset().mockResolvedValue([PAUL])
    gateway.me.features.peopleSearch = true
    root = createRoot(document.createElement('div'))
  })
  afterEach(() => {
    act(() => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('searches once the person stops typing', async () => {
    await type('pa')
    expect(shown).toEqual({ status: 'searching', people: [] })
    await wait(200)
    await type(' paul ')
    await wait()
    expect(searchPeople.mock.calls).toEqual([['paul']])
    expect(shown).toEqual({ status: 'done', people: [PAUL] })
  })

  it('keeps the people found while the search goes on, not those of another one', async () => {
    await type('pa')
    await wait()
    await type('paul')
    expect(shown).toEqual({ status: 'searching', people: [PAUL] })
    await type('bob')
    expect(shown).toEqual({ status: 'searching', people: [] })
  })

  it('forgets an answer that comes after another search', async () => {
    let late: (people: Person[]) => void = () => undefined
    searchPeople.mockImplementationOnce(() => new Promise(resolve => (late = resolve)))
    await type('bob')
    await wait()
    await type('paul')
    await wait()
    await act(async () => late([{ email: 'bob@acme.test' }]))
    expect(shown).toEqual({ status: 'done', people: [PAUL] })
  })

  it('says when the search failed', async () => {
    searchPeople.mockRejectedValue(new Error('Gateway 503'))
    await type('paul')
    await wait()
    expect(shown).toEqual({ status: 'failed', people: [] })
  })

  it('asks nothing for less than two characters, nor on a platform without the search', async () => {
    await type(' p ')
    await wait()
    expect(shown).toEqual({ status: 'idle', people: [] })
    gateway.me.features.peopleSearch = undefined
    await type('paul')
    await wait()
    expect(shown).toEqual({ status: 'off', people: [] })
    expect(searchPeople).not.toHaveBeenCalled()
  })
})
