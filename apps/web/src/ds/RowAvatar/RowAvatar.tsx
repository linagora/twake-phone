// Upstream candidate: twake-mui's ListItemAvatar keeps the same room beside the avatar on every screen.
import { ListItemAvatar, styled } from '@linagora/twake-mui'

/** The avatar of a row. On a narrow screen, where the name needs the room, only the gap of the row is beside it. */
export const RowAvatar = styled(ListItemAvatar)(({ theme }) => ({
  minWidth: 0,
  marginRight: theme.spacing(2),
  [theme.breakpoints.down('sm')]: { marginRight: 0 }
}))
