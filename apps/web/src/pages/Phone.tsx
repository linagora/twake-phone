import { Grid, Typography } from '@linagora/twake-mui'
import { useT } from '../i18n/useT.js'
import { ContactsFrame } from '../components/ContactsFrame.js'
import { FillGrid } from '../ds/AppFrame/AppFrame.js'
import { Panel } from '../ds/Panel/Panel.js'
import { Dialer } from './Dialer.js'

/**
 * The home page: Twake Contacts on the left where the platform has it, the keypad on the right (above it on
 * a narrow screen).
 */
export const Phone = ({ contactsUrl }: { contactsUrl?: string }) => {
  const { t } = useT()
  return (
    <>
      <Typography variant="h4" component="h1" className="u-visuallyhidden">
        {t('phone.title')}
      </Typography>
      <FillGrid container spacing={2} direction={{ xs: 'row', md: 'row-reverse' }}>
        <Grid size={{ xs: 12, md: 4, xl: 3 }} component="section" aria-labelledby="dialer-title">
          <Panel>
            <Dialer />
          </Panel>
        </Grid>
        {contactsUrl ? (
          <Grid size={{ xs: 12, md: 8, xl: 9 }} component="section" aria-labelledby="contacts-title">
            <Panel>
              <ContactsFrame url={contactsUrl} />
            </Panel>
          </Grid>
        ) : null}
      </FillGrid>
    </>
  )
}
