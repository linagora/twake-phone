import en from './en.json'
import fr from './fr.json'

export type Lang = 'fr' | 'en'
export type Key = keyof typeof fr

const DICTS: Record<Lang, Record<string, string>> = { fr, en }
const STORAGE_KEY = 'twakephone.lang'

export const LANGS: Lang[] = ['fr', 'en']

const isLang = (lang?: string | null): lang is Lang => LANGS.some(l => l === lang)

/** The app's language for a tag (`fr`, `fr-FR`), if it has it. */
export const langOf = (tag?: string): Lang | undefined => {
  const lang = tag?.toLowerCase().split(/[-_]/)[0]
  return isLang(lang) ? lang : undefined
}

/** The person's choice, the browser's language, then French: the first deployments are French administrations. */
export const detectLang = (navigatorLang = typeof navigator === 'undefined' ? 'fr' : navigator.language, stored?: string | null): Lang => {
  if (isLang(stored)) return stored
  return navigatorLang.toLowerCase().startsWith('en') ? 'en' : 'fr'
}

export const readStoredLang = (): string | null => {
  try {
    return localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}

export const storeLang = (lang: Lang) => {
  try {
    localStorage.setItem(STORAGE_KEY, lang)
  } catch {
    // Private mode or blocked storage: the choice lasts for the session only.
  }
}

/** Translates a key, substituting {name} placeholders. A missing key shows the key itself, never a blank. */
export const translate = (lang: Lang, key: Key, params: Record<string, string | number> = {}): string => {
  const text = DICTS[lang][key] ?? DICTS.fr[key] ?? key
  return text.replace(/\{(\w+)\}/g, (_, name: string) => (name in params ? String(params[name]) : `{${name}}`))
}
