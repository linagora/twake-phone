// Upstream candidate: twake-mui's ListItemAvatar keeps the same room beside the avatar on every screen.
import { ListItemAvatar, styled } from '@linagora/twake-mui'

/** The avatar of a row, close to the name, and closer on a narrow screen, where the name needs the room. */
export const RowAvatar = styled(ListItemAvatar)(({ theme }) => ({
  minWidth: 0,
  marginRight: theme.spacing(2),
  [theme.breakpoints.down('sm')]: { marginRight: theme.spacing(1.5) }
}))
