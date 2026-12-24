// Upstream candidate: the round buttons of a call screen (twake-mui's Fab is a square of one colour in this theme).
import { ButtonBase, styled, SvgIcon, type SvgIconProps } from '@linagora/twake-mui'

export type CallButtonTone = 'plain' | 'answer' | 'hangup'

/** Green answers, red hangs up; a plain one is filled with white while on (aria-pressed). */
export const CallButton = styled(ButtonBase, { shouldForwardProp: prop => prop !== 'tone' })<{ tone?: CallButtonTone }>(({ theme, tone = 'plain' }) => ({
  width: 56,
  height: 56,
  borderRadius: '50%',
  transition: theme.transitions.create('background-color', { duration: theme.transitions.duration.shortest }),
  ...(tone === 'plain'
    ? {
        color: '#fff',
        backgroundColor: 'rgba(255, 255, 255, 0.14)',
        '&:hover': { backgroundColor: 'rgba(255, 255, 255, 0.24)' },
        '&[aria-pressed="true"]': { color: '#1d212b', backgroundColor: '#fff' }
      }
    : tone === 'answer'
      ? { color: '#fff', backgroundColor: '#16803c', '&:hover': { backgroundColor: '#126b32' } }
      : { color: '#fff', backgroundColor: '#d92d20', '&:hover': { backgroundColor: '#b42318' } }),
  '&.Mui-disabled': { opacity: 0.4 },
  '&.Mui-focusVisible': { outline: `2px solid ${theme.vars.palette.primary.main}`, outlineOffset: 3 }
}))

/** The controls of a call, three in a row as on a phone. */
export const CallControls = styled('div')({
  display: 'flex',
  flexWrap: 'wrap',
  justifyContent: 'center',
  rowGap: 16,
  maxWidth: 288,
  marginLeft: 'auto',
  marginRight: 'auto',
  '& > *': { width: 96 }
})

/** What follows goes on a row of its own. */
export const RowBreak = styled('span')({ '&&': { width: '100%' } })

// twake-icons has a grid of squares, not the twelve keys of a phone.
export const DialpadIcon = (props: SvgIconProps) => (
  <SvgIcon {...props}>
    <path d="M12 19c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2M6 1c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2m0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2m0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2m12-8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2m-6 8c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2m6 0c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2m0-6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2m-6 0c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2m0-6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2" />
  </SvgIcon>
)
