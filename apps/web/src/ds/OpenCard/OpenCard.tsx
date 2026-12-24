// Upstream candidate: the outlined card of twake-mui, without its frame on a small screen.
import { Card, styled } from '@linagora/twake-mui'

export const OpenCard = styled(Card)(({ theme }) => ({
  [theme.breakpoints.down('md')]: {
    marginBottom: 0,
    border: 0,
    borderRadius: 0,
    backgroundColor: 'transparent',
    '& > .MuiCardContent-root': { padding: '16px 0' },
    '& + &': { borderTop: `1px solid ${theme.vars?.palette.divider}` }
  }
})) as typeof Card
