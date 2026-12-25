// Upstream candidate: the bordered panel of the home pages of Twake Tasks and Twake Space, without its frame on a small screen.
import { styled, Typography } from '@linagora/twake-mui'

/** The title of the first panel: with no frame around it, it is the title of the page, of the same size as on the others. */
export const FirstPanelTitle = styled(Typography)(({ theme }) => ({
  [theme.breakpoints.down('md')]: theme.typography.h4
})) as typeof Typography

export const Panel = styled('div')(({ theme }) => ({
  display: 'flex',
  flexDirection: 'column',
  flex: '1 0 auto',
  padding: 24,
  border: `1px solid ${theme.vars.palette.divider}`,
  borderRadius: 16,
  backgroundColor: theme.vars.palette.background.paper,
  [theme.breakpoints.down('md')]: { padding: 0, border: 0, borderRadius: 0 }
}))
