// Upstream candidate: the title of a group of fields, in the colour of the text it titles (the theme draws it as a hint).
import { FormLabel, styled } from '@linagora/twake-mui'
import type { ReactNode } from 'react'

const Label = styled(FormLabel)(({ theme }) => ({ color: theme.vars?.palette.text.primary })) as typeof FormLabel

export const Legend = ({ className, children }: { className?: string; children: ReactNode }) => (
  <Label component="legend" className={className}>
    {children}
  </Label>
)
