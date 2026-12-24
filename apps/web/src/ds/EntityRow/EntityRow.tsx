// Upstream candidate: a row of a list for one thing with a name, its facts and its actions, readable from 320px.
import { ListItem, Stack, styled, Typography } from '@linagora/twake-mui'
import type { ReactNode, Ref } from 'react'

const Row = styled(ListItem)({
  flexWrap: 'wrap',
  alignItems: 'flex-start',
  gap: '12px 16px',
  '&:last-of-type': { borderBottom: 0 }
})
/** The actions go under the text when the two do not fit side by side. */
const Text = styled('div')({ flex: '1 1 16rem', minWidth: 0, overflowWrap: 'anywhere' })

/** `rowRef`: the row can take the focus. */
export const EntityRow = ({ title, note, actions, rowRef, children }: { title: ReactNode; note?: string | undefined; actions?: ReactNode; rowRef?: Ref<HTMLLIElement> | undefined; children?: ReactNode }) => (
  <Row divider disableGutters ref={rowRef} tabIndex={rowRef ? -1 : undefined}>
    <Text>
      <Typography variant="h6" component="h3" gutterBottom>
        {title}
        {note ? (
          <Typography component="span" variant="body2" color="textSecondary">
            {' '}
            · {note}
          </Typography>
        ) : null}
      </Typography>
      {children}
    </Text>
    {actions ? (
      <Stack direction="row" spacing={1} useFlexGap className="u-flex-wrap u-flex-items-center">
        {actions}
      </Stack>
    ) : null}
  </Row>
)

const FactRow = styled('div')({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 3fr)',
  columnGap: 16,
  marginBottom: 4
})

/** Facts as a description list: the names in one column, the values in the other. */
export const Facts = ({ label, children }: { label?: string; children: ReactNode }) => (
  <Typography component="dl" aria-label={label} className="u-m-0">
    {children}
  </Typography>
)

/** `empty`: the value only says that nothing is set. */
export const Fact = ({ term, empty, children }: { term: string; empty?: boolean; children: ReactNode }) => (
  <FactRow>
    <Typography component="dt" variant="body2">
      {term}
    </Typography>
    <Typography component="dd" variant="body2" color={empty ? 'textSecondary' : undefined} className="u-m-0">
      {children}
    </Typography>
  </FactRow>
)
