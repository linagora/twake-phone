import { List, styled } from '@linagora/twake-mui'

/**
 * About as high as the keypad it takes the place of; short, it leaves what is under it in sight. Its column is narrow on
 * every screen: the names get the room.
 */
export const ResultList = styled(List, { shouldForwardProp: prop => prop !== 'short' })<{ short?: boolean }>(({ theme, short }) => ({
  maxHeight: short ? 'min(200px, 25dvh)' : 440,
  overflowY: 'auto',
  '& .MuiListItem-padding, & .MuiListItemButton-root': { paddingInline: theme.spacing(0.5), gap: theme.spacing(1.5) },
  '& .MuiListItemAvatar-root': { minWidth: 0 },
  '& .MuiListItemText-primary': { overflowWrap: 'anywhere' }
}))
