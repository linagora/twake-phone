import { DeadLetterError, type RabbitMQClient } from '@linagora/rabbitmq-client'

export type PlatformQueueClient = Pick<RabbitMQClient, 'init' | 'subscribe' | 'close'>

export interface PlatformQueueOptions {
  retryMs?: number
  log?: { warn: (o: object, msg: string) => void }
}

/** PostgreSQL refuses the values themselves (class 22, data exception): it will each time. */
const isBadData = (err: unknown) => /^22/.test(String((err as { code?: unknown } | null)?.code))

/**
 * One queue on an exchange of the platform, read by one Gateway of the deployment, one message at a time: messages
 * apply in the order they were sent. One that cannot be applied (the database down) is tried again until it is, for the
 * same reason.
 */
export const readPlatformQueue = (
  client: PlatformQueueClient,
  { exchange, routingKey, queue }: { exchange: string; routingKey: string; queue: string },
  apply: (routingKey: string, message: unknown) => Promise<unknown>,
  { retryMs = 10_000, log }: PlatformQueueOptions = {}
) => {
  let closed = false
  let timer: NodeJS.Timeout | undefined
  const handle = async (message: unknown, { routingKey: said }: { routingKey: string }) => {
    try {
      await apply(said, message)
    } catch (err) {
      throw isBadData(err) ? new DeadLetterError((err as Error).message) : err
    }
  }
  const connect = async (): Promise<void> => {
    try {
      await client.init()
      await client.subscribe(exchange, routingKey, queue, handle, {
        deadLetterExchange: 'twake-phone.dlx',
        passiveExchanges: true,
        concurrency: 1,
        maxRetries: Infinity,
        maxRetryDelay: 60_000,
        // RabbitMQ 4 drops a message given back 20 times unless told otherwise; 3.13 refuses the -1 that means never.
        queueArguments: { 'x-single-active-consumer': true, 'x-delivery-limit': 1_000_000 }
      })
    } catch (err) {
      if (closed) return
      log?.warn({ err, queue }, 'platform events: not listening, trying again')
      timer = setTimeout(() => void connect(), retryMs)
      timer.unref()
    }
  }
  void connect()
  return {
    close: async () => {
      closed = true
      clearTimeout(timer)
      await client.close()
    }
  }
}
