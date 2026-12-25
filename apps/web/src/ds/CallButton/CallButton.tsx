// Upstream candidate: the round buttons of a call screen (twake-mui's Fab is a square of one colour in this theme).
import { ButtonBase, styled, SvgIcon, type SvgIconProps } from '@linagora/twake-mui'

export type CallButtonTone = 'plain' | 'answer' | 'hangup'

const PALETTE = { answer: 'success', hangup: 'error' } as const

/** Green answers, red hangs up; a plain one is filled while `on`. */
export const CallButton = styled(ButtonBase, { shouldForwardProp: prop => prop !== 'tone' && prop !== 'on' })<{ tone?: CallButtonTone; on?: boolean }>(({ theme, tone = 'plain', on }) => ({
  width: 56,
  height: 56,
  borderRadius: '50%',
  transition: theme.transitions.create('background-color', { duration: theme.transitions.duration.shortest }),
  ...(tone === 'plain'
    ? on
      ? { color: theme.vars.palette.background.default, backgroundColor: theme.vars.palette.text.primary }
      : {
          color: theme.vars.palette.text.primary,
          backgroundColor: theme.vars.palette.action.selected,
          '&:hover': { backgroundColor: theme.vars.palette.action.focus }
        }
    : {
        color: theme.vars.palette.common.white,
        backgroundColor: theme.vars.palette[PALETTE[tone]].dark,
        '&:hover': { backgroundColor: theme.vars.palette[PALETTE[tone]].main }
      }),
  '&.Mui-disabled': { opacity: 0.4 },
  '&.Mui-focusVisible': { outline: `2px solid ${theme.vars.palette.primary.main}`, outlineOffset: 3 }
}))

/** The controls of a call, three in a row as on a phone; `wide`: four, for a last one not to be alone on its row. */
export const CallControls = styled('div', { shouldForwardProp: prop => prop !== 'wide' })<{ wide?: boolean }>(({ wide }) => ({
  display: 'flex',
  flexWrap: 'wrap',
  justifyContent: 'center',
  rowGap: 16,
  maxWidth: wide ? 320 : 288,
  marginLeft: 'auto',
  marginRight: 'auto',
  '& > *': { width: wide ? 80 : 96 }
}))

/** What follows goes on a row of its own. */
export const RowBreak = styled('span')({ '&&': { width: '100%' } })

// twake-icons has a grid of squares, not the twelve keys of a phone.
export const DialpadIcon = (props: SvgIconProps) => (
  <SvgIcon {...props}>
    <path d="M12 19c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2M6 1c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2m0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2m0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2m12-8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2m-6 8c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2m6 0c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2m0-6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2m-6 0c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2m0-6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2" />
  </SvgIcon>
)
