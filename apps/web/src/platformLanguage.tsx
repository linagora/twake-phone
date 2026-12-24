import { useEffect } from 'react'
import { useGateway } from './gateway.js'
import { langOf } from './i18n/index.js'
import { useT } from './i18n/useT.js'

/** Kept as the person's choice too, for the next opening to start in it before the Gateway answers. */
export const PlatformLanguage = () => {
  const { me } = useGateway()
  const { setLang } = useT()
  const lang = langOf(me?.language)
  useEffect(() => {
    if (lang) setLang(lang)
  }, [lang, setLang])
  return null
}
