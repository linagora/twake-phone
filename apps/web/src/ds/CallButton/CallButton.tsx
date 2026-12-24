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
