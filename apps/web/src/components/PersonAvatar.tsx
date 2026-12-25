import { Avatar, SvgIcon, getInitials, nameToColor, styled, type AvatarProps } from '@linagora/twake-mui'
import { Telephone } from '@linagora/twake-icons'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'

export interface PersonAvatarProps {
  name?: string
  email?: string
  avatarUrl?: string
  size?: AvatarProps['size']
  /** For an avatar alone: beside the person's name, it says nothing more. */
  label?: string
}

const Image = styled('img')({ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' })

/** The picture once it has loaded, `children` until then. Avatar's own `src` leaves the circle empty meanwhile. */
const Picture = ({ src, children }: { src: string; children: ReactNode }) => {
  const image = useRef<HTMLImageElement>(null)
  const [loaded, setLoaded] = useState(false)
  // Before the first paint: a picture the browser already has shows without the initials first.
  useLayoutEffect(() => {
    if (image.current?.complete && image.current.naturalWidth) setLoaded(true)
  }, [])
  return (
    <>
      <Image ref={image} src={src} alt="" onLoad={() => setLoaded(true)} style={{ visibility: loaded ? 'visible' : 'hidden' }} />
      {loaded ? null : children}
    </>
  )
}

export const PersonAvatar = ({ name = '', email = '', avatarUrl, size = 'm', label }: PersonAvatarProps) => {
  // The name first, as the top bar and the contacts of the platform do: one person, one colour on the page.
  const known = name || email.toLowerCase()
  const initials = known ? getInitials(name, email) : <SvgIcon component={Telephone} inheritViewBox />
  return (
    <Avatar size={size} color={nameToColor(known)} {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}>
      {avatarUrl ? (
        <Picture key={avatarUrl} src={avatarUrl}>
          {initials}
        </Picture>
      ) : (
        initials
      )}
    </Avatar>
  )
}
