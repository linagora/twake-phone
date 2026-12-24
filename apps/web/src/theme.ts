import { useApplyColorScheme, useColorScheme } from '@linagora/twake-mui'
import { useEffect } from 'react'
import { useGateway } from './gateway.js'

/** What a person chooses, in the words of the platform. */
export const THEMES = ['light', 'dark', 'auto'] as const
export type Theme = (typeof THEMES)[number]

/** The theme chosen in this browser, where MUI keeps it (light at first), and how to change it. */
export const useTheme = (): { theme: Theme; setTheme: (theme: Theme) => void } => {
  const { mode } = useColorScheme()
  return { theme: mode === 'system' ? 'auto' : (mode ?? 'light'), setTheme: useApplyColorScheme() }
}

/** Kept in the browser too, for the next opening to start in it before the Gateway answers. */
export const PlatformTheme = () => {
  const { me } = useGateway()
  const { setTheme } = useTheme()
  const theme = me?.theme
  useEffect(() => {
    if (theme) setTheme(theme)
  }, [theme, setTheme])
  return null
}
