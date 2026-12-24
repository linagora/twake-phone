import { Grid, Typography } from '@linagora/twake-mui'
import { useT } from '../i18n/useT.js'
import { ContactsFrame } from '../components/ContactsFrame.js'
import { FillGrid } from '../ds/AppFrame/AppFrame.js'
import { Dialer } from './Dialer.js'
import { Directory } from './Directory.js'

/**
 * The home page: the people to call on the left, the keypad on the right (one above the other on a narrow screen).
 * The people are those of Twake Contacts where the platform has it, else those of the directory of the Gateway.
 */
export const Phone = ({ contactsUrl }: { contactsUrl?: string }) => {
  const { t } = useT()
  return (
    <>
      <Typography variant="h4" component="h1" className="u-visuallyhidden">
        {t('phone.title')}
      </Typography>
      <FillGrid container spacing={4}>
        <Grid size={{ xs: 12, md: 7 }} component="section" aria-labelledby={contactsUrl ? 'contacts-title' : 'directory-title'}>
          {contactsUrl ? <ContactsFrame url={contactsUrl} /> : <Directory />}
        </Grid>
        <Grid size={{ xs: 12, md: 5 }} component="section" aria-labelledby="dialer-title">
          <Dialer />
        </Grid>
      </FillGrid>
    </>
  )
}
