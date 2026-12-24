// Upstream candidate: the ThemeProvider of twake-mui does not turn on `enableColorScheme`, so the browser draws the
// scrollbars and the lists of the native selects in light on a dark page.
import { GlobalStyles } from '@linagora/twake-mui'

export const NativeColors = () => <GlobalStyles styles={{ ':root': { colorScheme: 'light' }, '[data-theme="dark"]': { colorScheme: 'dark' } }} />
