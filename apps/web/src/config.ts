export interface SentryConfig {
  dsn: string
  environment?: string
  /** Offers the feedback form. */
  feedback?: boolean
}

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
  /** The origins of the Twake apps whose top bar frames `/embed/call`; `*` stands for one part of a host name. */
  barOrigins?: string[]
  /** Where the errors of the app go; without it, nowhere. */
  sentry?: SentryConfig
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

const httpsOrigins = (name: string, value: unknown): string[] | undefined => {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every((o): o is string => typeof o === 'string' && o.startsWith('https://'))) throw new Error(`config.json: ${name} must be a list of https origins`)
  return value
}

const sentryOf = (raw: unknown): SentryConfig | undefined => {
  if (raw === undefined) return undefined
  if (!isRecord(raw) || typeof raw.dsn !== 'string' || !/^https?:\/\/[^/]+@/.test(raw.dsn)) throw new Error('config.json: sentry.dsn must be a Sentry DSN')
  return { dsn: raw.dsn, ...(typeof raw.environment === 'string' ? { environment: raw.environment } : {}), feedback: raw.feedback === true }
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
  const sentry = sentryOf(raw.sentry)
  return {
    gatewayUrl: gatewayUrl.replace(/\/+$/, ''),
    oidc: {
      authority: oidc.authority,
      clientId: oidc.clientId,
      ...(typeof oidc.scope === 'string' ? { scope: oidc.scope } : {})
    },
    ...(contactsUrl ? { contactsUrl } : {}),
    ...(platformOrigins ? { platformOrigins } : {}),
    ...(Array.isArray(raw.barOrigins) && raw.barOrigins.every((o): o is string => typeof o === 'string') ? { barOrigins: raw.barOrigins } : {}),
    ...(sentry ? { sentry } : {})
  }
}

export const loadConfig = async (fetchImpl: typeof fetch = fetch): Promise<AppConfig> => {
  const res = await fetchImpl('/config.json', { cache: 'no-store' })
  if (!res.ok) throw new Error(`config.json: HTTP ${res.status}`)
  return parseConfig(await res.json())
}
