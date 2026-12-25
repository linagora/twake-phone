// Upstream candidate: the sections of a page as buttons side by side, or as one select where they would take more than two rows.
import { Button, Stack, styled, TextField } from '@linagora/twake-mui'
import { NavLink, useNavigate } from 'react-router-dom'

const Links = styled(Stack)(({ theme }) => ({
  flexFlow: 'row wrap',
  margin: 0,
  padding: 0,
  [theme.breakpoints.down('md')]: { display: 'none' }
})) as typeof Stack
const Select = styled('div')(({ theme }) => ({ [theme.breakpoints.up('md')]: { display: 'none' } }))
const LinkButton = styled(Button)({ minHeight: 44 }) as typeof Button

/** `current`: the address of the section shown. The page a pick opens leaves the focus on the select (`keepFocus`). */
export const SectionNav = ({ id, label, sections, current }: { id: string; label: string; sections: { to: string; name: string }[]; current: string | undefined }) => {
  const navigate = useNavigate()
  return (
    <nav aria-label={label} className="u-mb-1">
      <Links component="ul" spacing={1} useFlexGap>
        {sections.map(({ to, name }) => (
          <li key={to} className="u-dib">
            <LinkButton component={NavLink} to={to} end variant={to === current ? 'contained' : 'outlined'}>
              {name}
            </LinkButton>
          </li>
        ))}
      </Links>
      <Select>
        <TextField
          select
          id={id}
          label={label}
          value={current ?? ''}
          onChange={e => void navigate(e.target.value, { state: { keepFocus: true } })}
          fullWidth
          slotProps={{ select: { native: true }, inputLabel: { shrink: true } }}
        >
          {current ? null : <option value="" />}
          {sections.map(({ to, name }) => (
            <option key={to} value={to}>
              {name}
            </option>
          ))}
        </TextField>
      </Select>
    </nav>
  )
}
