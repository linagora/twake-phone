import type { CallGroup } from '@twake/telephony-client'
import type { useT } from './i18n/useT.js'

/** Why the phone rings, in the words of the notification (public/sw.js). */
export const forGroup = ({ name, number }: CallGroup, t: ReturnType<typeof useT>['t']) => t('call.forGroup', { group: name ? `${name} (${number})` : number })
