import { describe, expect, it } from 'vitest'
import { detectLang, translate } from './index.js'
import en from './en.json'
import fr from './fr.json'

describe('i18n', () => {
  it('has the same keys in French and English', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(fr).sort())
  })

  it('substitutes placeholders and keeps unknown ones visible', () => {
    expect(translate('fr', 'auth.extension', { extension: '101' })).toBe('Poste 101')
    expect(translate('en', 'auth.error', {})).toBe('Sign-in failed: {reason}')
  })

  it('never leaves a French punctuation mark, or the end of a number, alone on the next line', () => {
    expect(translate('fr', 'auth.error', { reason: 'a : b' })).toBe('La connexion a échoué\u00a0: a : b')
    expect(translate('fr', 'admin.groupDeleteConfirm', { number: '600' })).toBe('Supprimer le groupe 600\u00a0?')
    expect(translate('fr', 'admin.groupsHelp')).toContain('«\u00a0ne pas déranger\u00a0»')
    expect(translate('en', 'dialer.placing', { number: '+33 1 99 00 12 34' })).toBe('Calling +33\u00a01\u00a099\u00a000\u00a012\u00a034…')
  })

  it('keeps one word for an extension, another device and the phone service', () => {
    const left = (texts: Record<string, string>, words: RegExp) => Object.entries(texts).filter(([, text]) => words.test(text))
    expect(left(fr, /numéro interne|sur un autre poste|passerelle|serveur téléphonique|plateforme téléphonique/i)).toEqual([])
    expect(left(en, /internal number|on another phone\.|gateway|telephony platform/i)).toEqual([])
  })

  it('prefers the stored language, then the browser, then French', () => {
    expect(detectLang('en-GB', 'fr')).toBe('fr')
    expect(detectLang('en-US', null)).toBe('en')
    expect(detectLang('de-DE', null)).toBe('fr')
    expect(detectLang('de-DE', 'xx')).toBe('fr')
  })
})
