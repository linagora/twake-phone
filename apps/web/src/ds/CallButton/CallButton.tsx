// Upstream candidate: the round buttons of a call screen (twake-mui's Fab is a square of one colour in this theme).
import { ButtonBase, styled } from '@linagora/twake-mui'

export type CallButtonTone = 'plain' | 'answer' | 'hangup'

const PALETTE = { answer: 'success', hangup: 'error' } as const

/** Green answers, red hangs up; a plain one is filled while on (aria-pressed). */
export const CallButton = styled(ButtonBase, { shouldForwardProp: prop => prop !== 'tone' })<{ tone?: CallButtonTone }>(({ theme, tone = 'plain' }) => ({
  width: 56,
  height: 56,
  borderRadius: '50%',
  transition: theme.transitions.create('background-color', { duration: theme.transitions.duration.shortest }),
  ...(tone === 'plain'
    ? {
        color: theme.vars.palette.text.primary,
        backgroundColor: theme.vars.palette.action.selected,
        '&:hover': { backgroundColor: theme.vars.palette.action.focus },
        '&[aria-pressed="true"]': { color: theme.vars.palette.background.default, backgroundColor: theme.vars.palette.text.primary }
      }
    : {
        color: theme.vars.palette[PALETTE[tone]].contrastText,
        backgroundColor: theme.vars.palette[PALETTE[tone]].dark,
        '&:hover': { backgroundColor: theme.vars.palette[PALETTE[tone]].main }
      }),
  '&.Mui-disabled': { opacity: 0.4 },
  '&.Mui-focusVisible': { outline: `2px solid ${theme.vars.palette.primary.main}`, outlineOffset: 3 }
}))
