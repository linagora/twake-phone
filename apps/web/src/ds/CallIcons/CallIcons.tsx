// Upstream candidate: twake-icons has no arrow for a call made, received or missed.
import { SvgIcon, type SvgIconProps } from '@linagora/twake-mui'

export const CallMadeIcon = (props: SvgIconProps) => (
  <SvgIcon {...props}>
    <path d="M9 5v2h6.59L4 18.59 5.41 20 17 8.41V15h2V5z" />
  </SvgIcon>
)

export const CallReceivedIcon = (props: SvgIconProps) => (
  <SvgIcon {...props}>
    <path d="M20 5.41 18.59 4 7 15.59V9H5v10h10v-2H8.41z" />
  </SvgIcon>
)

export const CallMissedIcon = (props: SvgIconProps) => (
  <SvgIcon {...props}>
    <path d="M19.59 7 12 14.59 6.41 9H11V7H3v8h2v-4.59l7 7 9-9z" />
  </SvgIcon>
)
