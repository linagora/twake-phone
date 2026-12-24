/** Runtime configuration, served next to the app as config.json so one build runs on any platform. */
export interface AppConfig {
  gatewayUrl: string
  oidc: {
    authority: string
    clientId: string
    /** Scopes to ask; the default is "openid profile email". */
    scope?: string
  }
  /** The page of Twake Contacts shown on the home page; without it, only the keypad is. */
  contactsUrl?: string
  /** The Twake Workplaces the top bar may read, as CSP sources: `https://*.workplace.example.org`. */
  platformOrigins?: string[]
  /** The origins of the Workplace app that frames this one (`isWorkplaceApp`): `https://*-phone.example.org`. */
  workplaceApps?: string[]
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

/** `https` origins, or a local one: `http://localhost`, a secure context too, where the tests of the Workplace app run. */
const httpsOrigins = (name: string, value: unknown): string[] | undefined => {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every((o): o is string => typeof o === 'string' && /^(https:\/\/|http:\/\/localhost(:\d+)?$)/.test(o))) throw new Error(`config.json: ${name} must be a list of https origins`)
  return value
}

/** Validates what config.json says: a missing field is a deployment error, named as such. */
export const parseConfig = (raw: unknown): AppConfig => {
  if (!isRecord(raw)) throw new Error('config.json: not an object')
  const { gatewayUrl, oidc, contactsUrl } = raw
  if (typeof gatewayUrl !== 'string' || !/^https?:\/\//.test(gatewayUrl)) throw new Error('config.json: gatewayUrl must be an http(s) URL')
  if (!isRecord(oidc)) throw new Error('config.json: oidc is required')
  if (typeof oidc.authority !== 'string' || !/^https?:\/\//.test(oidc.authority)) throw new Error('config.json: oidc.authority must be an http(s) URL')
  if (typeof oidc.clientId !== 'string' || !oidc.clientId) throw new Error('config.json: oidc.clientId is required')
  if (contactsUrl !== undefined && (typeof contactsUrl !== 'string' || !/^https?:\/\//.test(contactsUrl))) throw new Error('config.json: contactsUrl must be an http(s) URL')
  const platformOrigins = httpsOrigins('platformOrigins', raw.platformOrigins)
  const workplaceApps = httpsOrigins('workplaceApps', raw.workplaceApps)
  return {
    gatewayUrl: gatewayUrl.replace(/\/+$/, ''),
    oidc: {
      authority: oidc.authority,
      clientId: oidc.clientId,
      ...(typeof oidc.scope === 'string' ? { scope: oidc.scope } : {})
    },
    ...(contactsUrl ? { contactsUrl } : {}),
    ...(platformOrigins ? { platformOrigins } : {}),
    ...(workplaceApps ? { workplaceApps } : {})
  }
}

export const loadConfig = async (fetchImpl: typeof fetch = fetch): Promise<AppConfig> => {
  const res = await fetchImpl('/config.json', { cache: 'no-store' })
  if (!res.ok) throw new Error(`config.json: HTTP ${res.status}`)
  return parseConfig(await res.json())
}
