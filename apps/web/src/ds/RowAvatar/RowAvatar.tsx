// Upstream candidate: twake-mui's ListItemAvatar keeps the same room beside the avatar on every screen.
import { ListItemAvatar, styled } from '@linagora/twake-mui'

/** The avatar of a row, closer to the name on a narrow screen, where the name needs the room. */
export const RowAvatar = styled(ListItemAvatar)(({ theme }) => ({
  [theme.breakpoints.down('sm')]: { minWidth: 0, marginRight: theme.spacing(1) }
}))
