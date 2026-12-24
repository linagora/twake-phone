// Upstream candidate: twake-mui's Layout, Main and Content are each `height: 100%` (or 100vh), Content with a margin on
// top: under a top bar, they run past the window. These take the height that is left, and only the content scrolls.
import { Container, Content, Grid, Layout, Main, SIDEBAR_MOBILE_HEIGHT, styled } from '@linagora/twake-mui'

/** The whole window, as a column: the top bar, then a FrameLayout. */
export const AppFrame = styled('div')({
  display: 'flex',
  flexDirection: 'column',
  height: '100dvh',
  '& > *': { flexShrink: 0 }
})

/** Takes the height left by what is above it, which never shrinks. A tall call panel leaves it 240 px, and the window scrolls. */
export const FrameLayout = styled(Layout)(({ theme }) => ({
  flex: '1 0 0',
  minHeight: 240,
  // On a small screen the sidebar is fixed at the bottom: the content ends above it.
  [theme.breakpoints.down('lg')]: {
    height: 'auto',
    minHeight: `calc(240px + var(${SIDEBAR_MOBILE_HEIGHT}, 0px))`,
    paddingBottom: `var(${SIDEBAR_MOBILE_HEIGHT}, 0px)`
  }
}))

export const FrameMain = styled(Main)(({ theme }) => ({
  minWidth: 0,
  [theme.breakpoints.down('lg')]: { height: 'auto' }
}))

/** What scrolls: it takes the focus on a new page, so that the keyboard scrolls it. Nobody tabs to it: no ring around the page. */
export const FrameContent = styled(Content)({ height: 'auto', minHeight: 0, '&:focus-visible': { outline: 'none' } })

/** The Container of a page made of a FillGrid: on a wide screen, at least as high as the frame. */
export const FillContainer = styled(Container)(({ theme }) => ({
  [theme.breakpoints.up('md')]: { display: 'flex', flexDirection: 'column', minHeight: '100%' }
}))

/** Columns as high as the page, side by side on a wide screen. */
export const FillGrid = styled(Grid)(({ theme }) => ({
  [theme.breakpoints.up('md')]: { flex: '1 0 auto', '& > *': { display: 'flex', flexDirection: 'column' } }
}))

/** The page of another app, in a column of a FillGrid: what the column has left, else a fixed height. */
export const FillIframe = styled('iframe')(({ theme }) => ({
  width: '100%',
  height: 640,
  border: 0,
  [theme.breakpoints.up('md')]: { flex: '1 0 320px', height: 'auto' }
}))
