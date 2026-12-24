import { Telephone } from '@linagora/twake-icons'
import { ListItem, ListItemAvatar, ListItemButton, ListItemText, SvgIcon, Typography } from '@linagora/twake-mui'
import type { Person } from '@twake/telephony-client'
import { ResultList } from '../ds/ResultList/ResultList.js'
import { useGateway } from '../gateway.js'
import { useT } from '../i18n/useT.js'
import { canCallNumber } from '../useCallNumber.js'
import type { PeopleSearch } from '../usePeopleSearch.js'
import { PersonAvatar } from './PersonAvatar.js'

export interface PeopleResultsProps extends PeopleSearch {
  disabled: boolean
  onCall: (extension: string) => void
}

export const PeopleResults = ({ status, people, disabled, onCall }: PeopleResultsProps) => {
  const { t } = useT()
  const { me } = useGateway()
  const said = () => {
    if (status === 'searching') return t('people.searching')
    if (status === 'failed') return t('people.failed')
    if (status !== 'done') return ''
    if (!people.length) return t('people.none')
    return people.length === 1 ? t('people.foundOne') : t('people.found', { count: people.length })
  }
  const row = ({ name, email, extension, avatarUrl }: Person, i: number) => {
    const who = name ?? email ?? ''
    const callable = extension !== undefined && canCallNumber(extension, me?.extension)
    const content = (
      <>
        <ListItemAvatar>
          <PersonAvatar {...(name ? { name } : {})} {...(email ? { email } : {})} {...(avatarUrl ? { avatarUrl } : {})} />
        </ListItemAvatar>
        <ListItemText
          primary={who}
          secondary={extension ? t('auth.extension', { extension }) : name ? email : undefined}
          slotProps={{ primary: { color: callable ? 'textPrimary' : 'textSecondary' }, secondary: { noWrap: true } }}
        />
      </>
    )
    return (
      <ListItem key={email ?? `${who} ${i}`} disablePadding={callable}>
        {callable ? (
          <ListItemButton disabled={disabled} onClick={() => onCall(extension)} aria-label={t('people.call', { who, extension })}>
            {content}
            <SvgIcon component={Telephone} inheritViewBox color="primary" />
          </ListItemButton>
        ) : (
          content
        )}
      </ListItem>
    )
  }
  return (
    <>
      <Typography variant="body2" color="textSecondary" role="status">
        {said()}
      </Typography>
      {people.length ? (
        <ResultList aria-label={t('people.results')}>
          {people.map(row)}
        </ResultList>
      ) : null}
    </>
  )
}
