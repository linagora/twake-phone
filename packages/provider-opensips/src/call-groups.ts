import type { RingGroup } from '@twake/telephony-types'
import type { Queryable } from './subscriber.js'

// Everything about the `call_groups` and `display_names` tables lives here (step 4c, ADR 0014): the Gateway writes
// the simultaneous ring groups an administrator sets and the directory name of each extension; opensips.cfg.tpl
// reads them at each INVITE (sqlops), rings every member of a group at once, and shows each party the other's name.

/**
 * One row per group of a tenant (ADR 0036: each organisation has its own numbers). `number` is what callers dial:
 * never an extension of the tenant (the Gateway refuses both ways), and an extension of that name would win anyway
 * (the script checks `subscriber` of the tenant's domain first). `members` are extensions, in the order the
 * administrator gave. `tenant_id` is whose group it is: OpenSIPS reads the groups of the tenant of the call, the
 * Gateway only lists, writes and reconciles its own.
 */
export const CALL_GROUPS_SCHEMA = `
CREATE TABLE IF NOT EXISTS call_groups (
    number VARCHAR(64) NOT NULL,
    tenant_id TEXT NOT NULL,
    name VARCHAR(64) DEFAULT '' NOT NULL,
    members VARCHAR(64)[] DEFAULT '{}' NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
    PRIMARY KEY (tenant_id, number)
);
`

/**
 * The directory name of each extension, as the Gateway last synchronised it: OpenSIPS puts it in the From of the
 * calls an extension places (whatever its phone claims) and in the P-Asserted-Identity of the answer it gives.
 */
export const DISPLAY_NAMES_SCHEMA = `
CREATE TABLE IF NOT EXISTS display_names (
    extension VARCHAR(64) NOT NULL,
    tenant_id TEXT NOT NULL,
    display_name VARCHAR(64) DEFAULT '' NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL,
    PRIMARY KEY (tenant_id, extension)
);
`

/** A SIP user part, as `subscriber` holds it: what OpenSIPS may put in its queries, and nothing else. */
const SIP_USER = /^[A-Za-z0-9._+-]{1,64}$/
/**
 * Most members a group has: a call of the packaged OpenSIPS carries 12 destinations at most (MAX_BRANCHES of its
 * build), so that each member's first window always rings; the script shares what is left among their other windows.
 */
export const GROUP_MEMBERS_MAX = 12
/** Longest group or display name, in characters. */
export const NAME_MAX = 64

const invalid = (message: string) => Object.assign(new Error(message), { statusCode: 400 })

/**
 * A name as it may travel in a SIP header (a quoted display name): one line, no double quote or backslash (they
 * would end or escape the quoting), spaces folded, at most NAME_MAX characters. Empty when nothing is left.
 */
export const sipDisplayName = (name: string | undefined): string =>
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is folded here
  [...(name ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029"\\]/g, ' ').replace(/\s+/g, ' ').trim()]
    .slice(0, NAME_MAX)
    .join('')
    .trim()

interface GroupRow {
  number: string
  name: string
  members: string[]
}

export interface CallGroupsOptions {
  pool: Queryable
  /** Awaited before each query: the schema check of the provider (the table may not exist yet on a fresh database). */
  ready?: () => Promise<void>
  /** The tenant whose groups these are. */
  tenantId?: string
  /** The tenant's SIP domain: the accounts a group number may not take are those of `subscriber` in it (all domains when absent). */
  domain?: string
}

/** Reads and writes the tenant's rows of `call_groups` and `display_names`. */
export class CallGroups {
  private readonly tenantId: string

  constructor(private readonly opts: CallGroupsOptions) {
    this.tenantId = opts.tenantId ?? 'default'
  }

  private async query<T>(text: string, values: unknown[]): Promise<{ rows: T[]; rowCount: number }> {
    await this.opts.ready?.()
    const res = (await this.opts.pool.query(text, values)) as { rows?: T[]; rowCount?: number | null } | undefined
    return { rows: res?.rows ?? [], rowCount: res?.rowCount ?? 0 }
  }

  async list(): Promise<RingGroup[]> {
    const { rows } = await this.query<GroupRow>('SELECT number, name, members FROM call_groups WHERE tenant_id = $1 ORDER BY number', [this.tenantId])
    return rows.map(r => ({ number: r.number, name: r.name, members: [...(r.members ?? [])] }))
  }

  /**
   * Writes a group of the tenant: `create` a new one (409 `GROUP_EXISTS` when the tenant already has a group of
   * that number, 409 `GROUP_NUMBER_TAKEN` when the number is an account of the tenant's domain), or `replace` one the
   * tenant has (404 otherwise). Another tenant's group or account of that number is another number (ADR 0036).
   * Checked again here (the Gateway did): a number and members that can be SIP user parts, a name that can be a
   * display name. The account check reads `subscriber`, what OpenSIPS routes by (an extension wins over a group there).
   */
  async set(group: RingGroup, mode: 'create' | 'replace' = 'replace') {
    if (!SIP_USER.test(group.number)) throw invalid('the group number is not a valid number')
    const name = sipDisplayName(group.name)
    if (!name) throw invalid('the group needs a name')
    const members = [...new Set(group.members)]
    if (members.length === 0 || members.length > GROUP_MEMBERS_MAX) throw invalid(`a group has 1 to ${GROUP_MEMBERS_MAX} members`)
    for (const m of members) if (!SIP_USER.test(m)) throw invalid('a member is not a valid extension')
    if (mode === 'replace') {
      const { rowCount } = await this.query('UPDATE call_groups SET name = $3, members = $4, updated_at = now() WHERE number = $1 AND tenant_id = $2', [group.number, this.tenantId, name, members])
      if (rowCount === 0) throw Object.assign(new Error('No such group'), { statusCode: 404 })
      return
    }
    const { rowCount } = await this.query(
      `INSERT INTO call_groups (number, tenant_id, name, members)
       SELECT $1::text, $2::text, $3::text, $4::text[] WHERE NOT EXISTS (SELECT 1 FROM subscriber s WHERE s.username = $1::text AND ($5::text IS NULL OR s.domain = $5::text))
       ON CONFLICT (tenant_id, number) DO NOTHING`,
      [group.number, this.tenantId, name, members, this.opts.domain ?? null]
    )
    if (rowCount > 0) return
    const { rows } = await this.query<{ tenant_id: string }>('SELECT tenant_id FROM call_groups WHERE number = $1 AND tenant_id = $2', [group.number, this.tenantId])
    if (rows[0]?.tenant_id === this.tenantId) throw Object.assign(new Error('a group of the organisation already has this number'), { statusCode: 409, code: 'GROUP_EXISTS' })
    throw Object.assign(new Error('this number is taken'), { statusCode: 409, code: 'GROUP_NUMBER_TAKEN' })
  }

  async delete(number: string): Promise<boolean> {
    if (!SIP_USER.test(number)) return false
    const { rowCount } = await this.query('DELETE FROM call_groups WHERE number = $1 AND tenant_id = $2', [number, this.tenantId])
    return rowCount > 0
  }

  /**
   * Given who holds each extension of the tenant now (and their name in the directory): the names OpenSIPS shows
   * are replaced by those; another tenant's names are theirs (ADR 0036: one OpenSIPS database serves several
   * tenants, each extension keyed by its tenant). The groups keep their members: a group rings positions
   * (the reception desk, the support line), whoever holds them, and a vacant one simply has no window to ring until
   * someone holds it again (the administration screen says which).
   */
  async reconcile(holders: { extension: string; displayName?: string }[]) {
    const extensions = holders.map(h => h.extension)
    const names = holders.map(h => sipDisplayName(h.displayName))
    // A row of no tenant, or of an extension the tenant no longer has (or whose holder has no name), is nobody's name.
    await this.query(
      `DELETE FROM display_names WHERE tenant_id = '' OR (tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM unnest($2::text[], $3::text[]) AS n(extension, display_name) WHERE n.extension = display_names.extension AND n.display_name <> ''))`,
      [this.tenantId, extensions, names]
    )
    await this.query(
      `INSERT INTO display_names (extension, tenant_id, display_name)
       SELECT n.extension, $1, n.display_name FROM unnest($2::text[], $3::text[]) AS n(extension, display_name) WHERE n.display_name <> ''
       ON CONFLICT (tenant_id, extension) DO UPDATE SET display_name = EXCLUDED.display_name, updated_at = now()
       WHERE display_names.display_name IS DISTINCT FROM EXCLUDED.display_name`,
      [this.tenantId, extensions, names]
    )
  }
}
