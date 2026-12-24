import { createHash, timingSafeEqual } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { bearer, rolesOf, type Identity } from './auth.js'
import type { ProviderRegistry } from './registry.js'

/**
 * Who administers the platform. A role asserted by the identity provider (ADMIN_ROLE in the roles claim), or a user
 * named in ADMIN_USERS for a deployment whose provider issues no roles. Nothing in a request can claim it.
 */
export interface AdminPolicy {
  /** The role that makes an administrator, as the identity provider writes it. */
  adminRole: string
  /** "tenant:user" entries; a bare user id means the default tenant. */
  adminUsers: Set<string>
  /** The roles in an organisation that open its trunks and direct numbers, and nothing else of the administration. */
  orgAdminRoles?: Set<string>
  /** What the platform's own service presents to write the trunks of any organisation. Absent: no service may. */
  platformToken?: string
}

export const DEFAULT_ADMIN_ROLE = 'twakephone-admin'
const PLATFORM_TOKEN_MIN = 32
const ORGANIZATION_ID = /^[A-Za-z0-9._:-]{1,128}$/

const sha256 = (value: string) => createHash('sha256').update(value).digest()

/** The organisation the platform's service acts for (X-Organization-Id); undefined: the request is someone else's. */
export const platformOrganization = (req: FastifyRequest, policy: AdminPolicy): string | undefined => {
  const token = bearer(req)
  if (!policy.platformToken || !token || !timingSafeEqual(sha256(token), sha256(policy.platformToken))) return undefined
  const organization = req.headers['x-organization-id']
  if (typeof organization !== 'string' || !ORGANIZATION_ID.test(organization)) throw Object.assign(new Error('X-Organization-Id: the organisation this request is for'), { statusCode: 400, code: 'ORGANIZATION_REQUIRED' })
  return organization
}

export const isTrunkAdmin = (identity: Identity, policy: AdminPolicy): boolean =>
  isAdmin(identity, policy) || (identity.orgRole !== undefined && !!policy.orgAdminRoles?.has(identity.orgRole))

export const isAdmin = (identity: Identity, policy: AdminPolicy): boolean =>
  (identity.roles ?? []).includes(policy.adminRole) || policy.adminUsers.has(`${identity.tenantId}:${identity.userId}`)

/**
 * ADMIN_ROLE (default twakephone-admin) and ADMIN_USERS ("alice,acme:bob": a bare id is in DEFAULT_TENANT);
 * ORG_ADMIN_ROLES ("owner,admin"; none by default); PLATFORM_TOKEN.
 */
export const adminPolicyFromEnv = (env: NodeJS.ProcessEnv): AdminPolicy => {
  // The same default as the authenticators: 'dev' in dev mode, 'default' otherwise.
  const defaultTenant = env.DEFAULT_TENANT ?? (env.AUTH_MODE === 'dev' ? 'dev' : 'default')
  const adminUsers = new Set(
    (env.ADMIN_USERS ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
      .map(entry => (entry.includes(':') ? entry : `${defaultTenant}:${entry}`))
  )
  const platformToken = env.PLATFORM_TOKEN?.trim() || undefined
  if (platformToken && platformToken.length < PLATFORM_TOKEN_MIN) throw new Error(`PLATFORM_TOKEN: ${PLATFORM_TOKEN_MIN} characters at least`)
  return {
    adminRole: env.ADMIN_ROLE || DEFAULT_ADMIN_ROLE,
    adminUsers,
    orgAdminRoles: new Set(rolesOf(env.ORG_ADMIN_ROLES)),
    ...(platformToken ? { platformToken } : {})
  }
}

/**
 * On a SIP server several organisations share, the first to enter a number gets its calls: without MULTI_TENANT, which
 * holds the trunks back until the platform confirms their numbers, the organisations do not manage their own trunks
 * there. One alone on the server takes nobody's calls.
 */
export const checkOrgAdminRoles = (env: NodeJS.ProcessEnv, registry: Pick<ProviderRegistry, 'tenants'>): void => {
  if (env.MULTI_TENANT !== '1' && rolesOf(env.ORG_ADMIN_ROLES).length && registry.tenants().length >= 2)
    throw new Error('ORG_ADMIN_ROLES must be empty without MULTI_TENANT=1 when several organisations share an OpenSIPS server (two providers): the numbers of the trunks are not confirmed by the platform')
}
