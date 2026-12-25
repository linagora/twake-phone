import type { TrunkRecord } from './types.js'

/** What a trunk registers as at its operator, in lowercase; undefined for one that does not register, or is freed. */
export const registrationOf = (config: TrunkRecord['config']): string | undefined =>
  config.auth === 'register' && config.username && !config.freed ? `${config.username}@${config.domain}`.toLowerCase() : undefined

/** Refused as the SIP server refuses it: an operator gives a registration to one customer only. */
export const registrationTaken = () => Object.assign(new Error('Another organisation registers with this user name at this operator'), { statusCode: 409, code: 'REGISTRATION_OTHER_TENANT' })
