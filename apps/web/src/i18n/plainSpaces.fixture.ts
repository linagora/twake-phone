type I18n = typeof import('./index.js')

/** For the specs that read whole sentences: the translator with ordinary spaces (index.spec.ts checks the unbreakable ones). */
export const plainSpaces = async (original: () => Promise<I18n>): Promise<I18n> => {
  const i18n = await original()
  return { ...i18n, translate: (...args) => i18n.translate(...args).replaceAll('\u00a0', ' ') }
}
