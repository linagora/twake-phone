import { Typography } from '@linagora/twake-mui'
import { useEffect, useState } from 'react'
import { useT } from '../i18n/useT.js'

/** How long an answer may take before the page says it is waiting: a fast one does not flash the text. */
const SAID_AFTER_MS = 500

/** The wait for the first list of a page. The region is there from the start, empty: a text put in it is said once. */
export const Loading = () => {
  const { t } = useT()
  const [late, setLate] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), SAID_AFTER_MS)
    return () => clearTimeout(timer)
  }, [])
  return (
    <Typography role="status" color="textSecondary" component="p">
      {late ? t('app.loading') : null}
    </Typography>
  )
}
