export interface Contact {
  name?: string
  /** Lowercased. */
  emails: string[]
}

/** The contacts of `user` (their email) that match. Rejects when Common Contacts does not answer. */
export type ContactSearch = (user: string, q: string) => Promise<Contact[]>

export const LIMIT = 20
/** The person waits for it as they type. */
const TIMEOUT_MS = 2_000

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '')

interface Found {
  names?: { displayName?: unknown }[]
  emailAddresses?: { value?: unknown }[]
}

/**
 * The search of Common Contacts (POST /api/people/search of the calendar side service). The secret opens the contacts of
 * anyone: `user` is never what a request says.
 */
export const contactSearch = ({ url, secret, fetchImpl = fetch, timeoutMs = TIMEOUT_MS }: { url: string; secret: string; fetchImpl?: typeof fetch; timeoutMs?: number }): ContactSearch => {
  const endpoint = `${url.replace(/\/+$/, '')}/api/people/search`
  return async (user, q) => {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ user, q, objectTypes: ['contact'], limit: LIMIT, offset: 0 }),
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (!res.ok) throw new Error(`the contact search answered ${res.status}`)
    const found: unknown = await res.json()
    if (!Array.isArray(found)) throw new Error('the contact search did not answer a list')
    const contacts = (found as (Found | null)[]).flatMap(contact => {
      const name = text(contact?.names?.[0]?.displayName)
      const emails = (contact?.emailAddresses ?? []).map(e => text(e.value).toLowerCase()).filter(Boolean)
      return name || emails.length ? [{ ...(name ? { name } : {}), emails }] : []
    })
    return contacts.slice(0, LIMIT)
  }
}

/** Undefined without CONTACTS_SEARCH_URL and CONTACTS_SEARCH_SECRET: the platform has no search. */
export const contactSearchFromEnv = (env: NodeJS.ProcessEnv): ContactSearch | undefined => {
  const { CONTACTS_SEARCH_URL: url, CONTACTS_SEARCH_SECRET: secret } = env
  if (!url && !secret) return undefined
  if (!url || !secret) throw new Error('CONTACTS_SEARCH_URL and CONTACTS_SEARCH_SECRET go together')
  if (!/^https?:\/\//.test(url)) throw new Error('CONTACTS_SEARCH_URL must be an http(s) URL')
  // In the other modes the person may choose their email (a setting of their instance, a header, a claim nobody
  // checked): they could give someone else's and read their contacts.
  if (env.AUTH_MODE !== 'oidc') throw new Error('CONTACTS_SEARCH_URL needs AUTH_MODE=oidc')
  return contactSearch({ url, secret })
}
