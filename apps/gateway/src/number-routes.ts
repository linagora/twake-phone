import type { FastifyInstance, FastifyRequest } from 'fastify'
import { claimsOf, isNumberBlock, merged, REFUSAL_REASONS, statusOf, within, type NumberDecision, type RefusalReason } from './number-claims.js'
import type { Store } from './store/types.js'

const DECIDED_BY = /^[\x21-\x7e]{1,128}$/

export interface NumberRoutes {
  store: Pick<Store, 'listTrunks' | 'listDids' | 'listNumberDecisions' | 'decideNumbers'>
  /** Who reads the numbers of an organisation: its administrators of trunks, and the platform's service for it. */
  reader: (req: FastifyRequest) => Promise<{ tenantId: string }>
  /** The organisation the platform's service acts for; undefined when the request is not the platform's. */
  platform: (req: FastifyRequest) => string | undefined
  /** Runs in the organisation's turn for its trunks: they do not change between the check of a decision and its write. */
  inTurn: <T>(tenantId: string, run: () => Promise<T>) => Promise<T>
  /** Told once a decision is kept for an organisation. */
  decided?: (tenantId: string) => void
  now?: () => Date
}

const refused = (statusCode: number, code: string, message: string) => Object.assign(new Error(message), { statusCode, code })

/** A decision as the platform's service sends it: a range in E.164, confirmed, or refused for a reason of the list. */
export const parseDecision = (body: unknown): NumberDecision & { decidedBy: string } => {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const first = b.first
  const last = b.last ?? first
  if (typeof first !== 'string' || typeof last !== 'string' || !isNumberBlock({ first, last })) throw refused(400, 'NUMBERS_INVALID', 'first, last: two numbers in E.164, of the same length, in order')
  const decidedBy = b.decidedBy
  if (typeof decidedBy !== 'string' || !DECIDED_BY.test(decidedBy)) throw refused(400, 'NUMBERS_INVALID', 'decidedBy: who or what decided, 128 characters at most, without spaces')
  if (b.state === 'confirmed' && b.reason === undefined) return { first, last, state: 'confirmed', decidedBy }
  if (b.state === 'refused' && REFUSAL_REASONS.includes(b.reason as RefusalReason)) return { first, last, state: 'refused', reason: b.reason as RefusalReason, decidedBy }
  throw refused(400, 'NUMBERS_INVALID', `state: confirmed, or refused with a reason (${REFUSAL_REASONS.join(', ')})`)
}

/**
 * Where the numbers an organisation declares stand, and the platform's decisions about them. Reading is open to the
 * administrators of the organisation's trunks; deciding is the platform's service alone.
 */
export const numberRoutes = (v1: FastifyInstance, { store, reader, platform, inTurn, decided, now = () => new Date() }: NumberRoutes) => {
  const claims = async (tenantId: string) =>
    claimsOf((await store.listTrunks(tenantId)).map(t => ({ id: t.id, defaultNumber: t.config.defaultNumber, numbers: t.config.numbers })), await store.listDids(tenantId))
  const standing = async (tenantId: string) => {
    const decisions = await store.listNumberDecisions(tenantId)
    return { items: (await claims(tenantId)).map(claim => ({ ...claim, ...statusOf(tenantId, claim, decisions) })) }
  }

  v1.get('/admin/numbers/claims', async req => standing((await reader(req)).tenantId))

  v1.put('/admin/numbers/decisions', async req => {
    const tenantId = platform(req)
    if (!tenantId) {
      await reader(req)
      throw refused(403, 'PLATFORM_ONLY', 'The platform decides the numbers of an organisation')
    }
    const { decidedBy, ...decision } = parseDecision(req.body)
    const { takenBy } = await inTurn(tenantId, async () => {
      // Only what the organisation declares is decided: a confirmation ahead of a trunk would wait for whoever writes it.
      const declared = merged(within(merged(await claims(tenantId)), [decision]))
      if (declared.length !== 1 || declared[0]!.first !== decision.first || declared[0]!.last !== decision.last) {
        throw refused(409, 'NUMBERS_NOT_DECLARED', 'The organisation does not declare all of these numbers on its trunks')
      }
      return store.decideNumbers({ ...decision, tenantId, decidedBy, decidedAt: now().toISOString() })
    })
    // Said to the platform's service alone: an organisation never reads the name of another one here.
    if (takenBy) throw refused(409, 'NUMBERS_TAKEN', `Some of these numbers are confirmed for the organisation ${takenBy}`)
    decided?.(tenantId)
    return standing(tenantId)
  })
}
