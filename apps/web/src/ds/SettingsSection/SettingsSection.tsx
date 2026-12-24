// Upstream candidate: a settings page as sections between thin lines, what each is for beside its fields.
import { styled, Typography } from '@linagora/twake-mui'
import type { ReactNode } from 'react'

const Section = styled('section')(({ theme }) => ({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 260px) minmax(0, 1fr)',
  gap: '12px 40px',
  maxWidth: 880,
  padding: '24px 0',
  borderTop: `1px solid ${theme.vars.palette.divider}`,
  '&:first-of-type': { borderTop: 0, paddingTop: 8 },
  [theme.breakpoints.down('md')]: { gridTemplateColumns: 'minmax(0, 1fr)' }
}))

export const SettingsSection = ({ id, title, hint, children }: { id: string; title: string; hint?: string; children: ReactNode }) => (
  <Section aria-labelledby={id}>
    <div>
      <Typography variant="h5" component="h2" id={id} gutterBottom={!!hint}>
        {title}
      </Typography>
      {hint ? (
        <Typography id={`${id}-hint`} variant="body2" color="textSecondary" component="p">
          {hint}
        </Typography>
      ) : null}
    </div>
    <div>{children}</div>
  </Section>
)
