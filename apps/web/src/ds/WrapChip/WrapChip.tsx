// Upstream candidate: a small chip whose words go to a second line when its column is narrow (the theme cuts them).
import { Chip, styled, type ChipProps } from '@linagora/twake-mui'

const Wrapping = styled(Chip)({
  height: 'auto',
  minHeight: 24,
  '& .MuiChip-label': { whiteSpace: 'normal', paddingTop: 2, paddingBottom: 2 }
}) as typeof Chip

export const WrapChip = ({ color, label }: Pick<ChipProps, 'color' | 'label'>) => <Wrapping component="span" size="small" variant="outlined" color={color} label={label} />
