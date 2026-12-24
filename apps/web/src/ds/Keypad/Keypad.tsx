// Upstream candidate: the round keys of a phone, for the keypad of the home page and the tones of a call.
import type { CSSProperties } from 'react'
import { Button, styled, SvgIcon, TextField, type SvgIconProps, type TextFieldProps } from '@linagora/twake-mui'

export const Keypad = styled('div')({
  display: 'grid',
  gridTemplateColumns: 'repeat(3, minmax(0, 64px))',
  justifyContent: 'center',
  gap: '12px 24px'
})

/** For a call window, which a laptop shows whole. */
export const SmallKeypad = styled(Keypad)({ gridTemplateColumns: 'repeat(3, 56px)', gap: '8px 32px' })

export const Key = styled(Button)(({ theme }) => ({
  '&&': {
    width: '100%',
    minWidth: 0,
    height: 'auto',
    aspectRatio: '1',
    padding: 0,
    border: 0,
    borderRadius: '50%',
    flexDirection: 'column',
    fontSize: 24,
    lineHeight: '26px',
    fontWeight: 400,
    color: theme.vars.palette.text.primary,
    backgroundColor: theme.vars.palette.action.hover,
    '&:hover': { backgroundColor: theme.vars.palette.action.selected },
    '& small': { fontSize: 10, lineHeight: '12px', letterSpacing: 1, color: theme.vars.palette.text.secondary }
  }
}))

const FittedField = styled(TextField)(({ theme }) => ({
  '& .MuiInputBase-root': { containerType: 'inline-size' },
  '& .MuiInputBase-input': {
    paddingInline: 8,
    letterSpacing: 0,
    textAlign: 'center',
    fontSize: 'clamp(14px, calc((100cqi - 16px) / var(--ems)), 22px)',
    // On a small screen the height follows the font size: the keys would move as the person types.
    [theme.breakpoints.down('md')]: { height: 32, paddingBlock: 8 }
  }
}))

/** The number typed, as large as on a phone, smaller when it is too long for the field. Under 14px, the field scrolls. */
export const NumberField = ({ value, ...props }: Omit<TextFieldProps, 'value'> & { value: string }) => {
  // The widest digits of the font take 0.65em, a space 0.28em.
  const ems = [...value].reduce((sum, c) => sum + (c === ' ' ? 0.3 : 0.66), 0)
  return <FittedField {...props} value={value} style={{ '--ems': Math.max(1, ems) } as CSSProperties} />
}

/** The call button in the middle column, what is beside it in the last one. */
export const CallRow = styled(Keypad)({ alignItems: 'center', justifyItems: 'center', marginTop: 20, '& > :first-of-type': { gridColumn: 2 } })

// twake-icons has no "delete the last digit".
export const BackspaceIcon = (props: SvgIconProps) => (
  <SvgIcon {...props}>
    <path d="M22 3H7c-.69 0-1.23.35-1.59.88L0 12l5.41 8.11c.36.53.9.89 1.59.89h15c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2m0 16H7.07L2.4 12l4.66-7H22zm-11.59-2L14 13.41 17.59 17 19 15.59 15.41 12 19 8.41 17.59 7 14 10.59 10.41 7 9 8.41 12.59 12 9 15.59z" />
  </SvgIcon>
)
