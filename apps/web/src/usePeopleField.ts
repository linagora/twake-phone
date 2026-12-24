import { useRef, type KeyboardEvent } from 'react'
import { usePeopleSearch } from './usePeopleSearch.js'

/** A field that takes a number, or a name where the platform has the search, and the keys that go with it. */
export const usePeopleField = (text: string, clear: () => void) => {
  const form = useRef<HTMLFormElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const search = usePeopleSearch(/\p{L}/u.test(text) ? text : '')
  const searchable = search.status !== 'off'
  const searching = searchable && search.status !== 'idle'
  /** Goes to the first person who can be picked, and picks nobody. Waits for the answer: the list may still change. */
  const toFirstFound = () => {
    if (search.status === 'done') form.current?.querySelector<HTMLElement>('li [role="button"]')?.focus()
  }
  const onEscape = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Escape' || !searching) return
    // The call screen would take the key too, and get smaller.
    e.preventDefault()
    clear()
    field.current?.focus()
  }
  return { form, field, search, searchable, searching, toFirstFound, onEscape }
}
