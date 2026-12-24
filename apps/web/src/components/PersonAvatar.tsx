import { Avatar, SvgIcon, getInitials, nameToColor, type AvatarProps } from '@linagora/twake-mui'
import { Telephone } from '@linagora/twake-icons'

export interface PersonAvatarProps {
  name?: string
  email?: string
  avatarUrl?: string
  size?: AvatarProps['size']
  /** For an avatar alone: beside the person's name, it says nothing more. */
  label?: string
}

export const PersonAvatar = ({ name = '', email = '', avatarUrl, size = 'm', label }: PersonAvatarProps) => {
  // The name first, as the top bar and the contacts of the platform do: one person, one colour on the page.
  const known = name || email.toLowerCase()
  return (
    <Avatar size={size} src={avatarUrl} color={nameToColor(known)} {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}>
      {known ? getInitials(name, email) : <SvgIcon component={Telephone} inheritViewBox />}
    </Avatar>
  )
}
