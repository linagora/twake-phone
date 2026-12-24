import type { ErrorEvent, Event, EventHint } from '@sentry/node'

const FIELDS = ['tenantId', 'reqId', 'job', 'type', 'param', 'status', 'code', 'attempts', 'subscription', 'delivery', 'generation'] as const
const CONTEXTS = ['app', 'device', 'os', 'runtime', 'trace'] as const
const ERROR_CODE = /^(?:[A-Z][A-Z0-9_]{2,63}|[0-9A-Z]{5})$/

const pick = (from: Record<string, unknown> | undefined, keys: readonly string[]) => Object.fromEntries(keys.flatMap(key => (from?.[key] === undefined ? [] : [[key, from[key]]])))

const withoutNumbers = (text: string) => text.replace(/\d{2,}/g, '#')

const codeOf = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' && ERROR_CODE.test(code) ? code : undefined
}

/**
 * What Sentry gets of an error: where it happened and what kind it is. The text of an error and the other fields of a
 * log line can hold a phone number or a person's name: they stay in the logs of the Gateway.
 */
export const scrub = (event: Event, hint: EventHint): ErrorEvent | null => {
  if (event.type) return null
  const { event_id, timestamp, level, platform, logger, release, environment, server_name, tags, sdk, sdkProcessingMetadata, message } = event
  const original = hint.originalException
  const code = codeOf(original)
  const pino = event.contexts?.pino
  const line = pino?.msg
  // Fastify logs a failed request with the text of its error as the message.
  const constant = typeof line === 'string' && !(original instanceof Error && line.includes(original.message))
  return {
    type: undefined,
    event_id,
    timestamp,
    level,
    platform,
    logger,
    release,
    environment,
    server_name,
    tags,
    sdk,
    sdkProcessingMetadata,
    ...(message ? { message: withoutNumbers(message) } : {}),
    contexts: {
      ...pick(event.contexts, CONTEXTS),
      ...(pino ? { pino: { ...pick(pino, FIELDS), ...(constant ? { msg: withoutNumbers(line) } : {}) } } : {})
    },
    ...(event.exception?.values
      ? {
          exception: {
            values: event.exception.values.map(({ type, stacktrace, mechanism }) => ({
              type,
              value: code ?? '',
              ...(mechanism ? { mechanism: { type: mechanism.type, handled: mechanism.handled } } : {}),
              ...(stacktrace ? { stacktrace: { frames: stacktrace.frames?.map(({ vars: _vars, ...frame }) => frame) } } : {})
            }))
          }
        }
      : {})
  }
}
