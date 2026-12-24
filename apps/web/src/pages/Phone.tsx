import { Grid, Typography } from '@linagora/twake-mui'
import { useT } from '../i18n/useT.js'
import { ContactsFrame } from '../components/ContactsFrame.js'
import { FillGrid } from '../ds/AppFrame/AppFrame.js'
import { Dialer } from './Dialer.js'

/**
 * The home page: Twake Contacts on the left where the platform has it, the keypad on the right (one above the other on
 * a narrow screen).
 */
export const Phone = ({ contactsUrl }: { contactsUrl?: string }) => {
  const { t } = useT()
  return (
    <>
      <Typography variant="h4" component="h1" className="u-visuallyhidden">
        {t('phone.title')}
      </Typography>
      <FillGrid container spacing={4}>
        {contactsUrl ? (
          <Grid size={{ xs: 12, md: 7 }} component="section" aria-labelledby="contacts-title">
            <ContactsFrame url={contactsUrl} />
          </Grid>
        ) : null}
        <Grid size={{ xs: 12, md: 5 }} component="section" aria-labelledby="dialer-title">
          <Dialer />
        </Grid>
      </FillGrid>
    </>
  )
}
