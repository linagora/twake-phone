import { Alert, Typography } from '@linagora/twake-mui'
import { Outlet, useLocation } from 'react-router-dom'
import { ADMIN_SECTIONS } from '../../admin/sections.js'
import { describeReason } from '../../components/callErrors.js'
import { SectionNav } from '../../ds/SectionNav/SectionNav.js'
import { useGateway } from '../../gateway.js'
import { useT } from '../../i18n/useT.js'

const Title = ({ children }: { children: string }) => (
  <Typography variant="h4" component="h1" className="u-mb-1">
    {children}
  </Typography>
)

/**
 * The administration (steps 2c, 4c and 7): its parts behind a navigation of their own, for administrators only. The
 * Gateway decides who is one, and refuses the others whatever they send (403); this screen only says so.
 */
export const Admin = () => {
  const { t } = useT()
  const { me, meError } = useGateway()
  const { pathname } = useLocation()
  if (!me) {
    return (
      <>
        <Title>{t('admin.title')}</Title>
        {meError ? (
          <Alert severity="error" role="alert">
            {t('admin.error', { reason: describeReason(meError, t) })}
          </Alert>
        ) : (
          <Typography component="p" role="status">
            {t('admin.loading')}
          </Typography>
        )}
      </>
    )
  }
  if (me.features?.admin !== true) {
    return (
      <>
        <Title>{t('admin.title')}</Title>
        <Alert severity="info" role="alert">
          {t('admin.forbidden')}
        </Alert>
      </>
    )
  }
  const sections = ADMIN_SECTIONS.map(([path, key]) => ({ to: `/admin/${path}`, name: t(key) }))
  return (
    <>
      <Title>{t('admin.title')}</Title>
      <SectionNav id="admin-section" label={t('admin.nav.label')} sections={sections} current={sections.find(s => s.to === pathname.replace(/\/$/, ''))?.to} />
      <Outlet />
    </>
  )
}
