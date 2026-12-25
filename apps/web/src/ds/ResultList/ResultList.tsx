import { keyframes, List, styled } from '@linagora/twake-mui'

const FADE = '40px'

const reachTheEnd = keyframes`
  from, 80% { mask-position: 0 100%; }
  to { mask-position: 0 0; }
`

/**
 * About as high as the keypad it takes the place of; short, it leaves what is under it in sight. Its column is narrow on
 * every screen: the names get the room. Its last lines fade while there is more below: a touch screen shows no
 * scrollbar. The scroll itself drives the fade, so a list that does not scroll has none, nor does a browser without
 * scroll-driven animations.
 */
export const ResultList = styled(List, { shouldForwardProp: prop => prop !== 'short' })<{ short?: boolean }>(({ theme, short }) => ({
  maxHeight: short ? 'min(200px, 25dvh)' : 440,
  overflowY: 'auto',
  '@supports (animation-timeline: scroll())': {
    maskImage: `linear-gradient(#000 calc(100% - ${FADE}), transparent)`,
    maskSize: `100% calc(100% + ${FADE})`,
    maskRepeat: 'no-repeat',
    animation: `${reachTheEnd} linear both`,
    animationTimeline: 'scroll(self)'
  },
  '& .MuiListItem-padding, & .MuiListItemButton-root': { paddingInline: theme.spacing(0.5), gap: theme.spacing(1.5) },
  '& .MuiListItemAvatar-root': { minWidth: 0 },
  '& .MuiListItemText-primary': { overflowWrap: 'anywhere' }
}))
