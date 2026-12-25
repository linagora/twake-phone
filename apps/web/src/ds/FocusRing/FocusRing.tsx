// Upstream candidate: the twake-mui theme draws no keyboard focus a person can see on buttons and links (only MUI's
// faint ripple halo), which RGAA 10.7 requires of every Twake app. Belongs in the theme; this goes once it is there.
import { GlobalStyles } from '@linagora/twake-mui'

/** A 3 px ring around whatever has the keyboard focus, in the theme's primary colour (3:1 at least on white). */
export const FocusRing = () => (
  <GlobalStyles
    styles={theme => {
      const outline = `3px solid ${theme.vars?.palette.primary.dark ?? theme.palette.primary.dark}`
      return {
        ':focus-visible': { outline, outlineOffset: 2 },
        // The buttons of MUI put the outline out with a class, as strong as the rule above; a box to tick has the focus on a hidden input.
        'a:focus-visible, button:focus-visible, .MuiButtonBase-root.Mui-focusVisible': { outline, outlineOffset: 2 },
        // The list scrolls: a ring around an item would be cut.
        '.MuiMenuItem-root.Mui-focusVisible': { outline, outlineOffset: -3 }
      }
    }}
  />
)
