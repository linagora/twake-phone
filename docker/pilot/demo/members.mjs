// Plays the Twake platform for the demo profile: gives the three people of the Keycloak realm (twakephone-realm.json)
// their extension, with the member events the Gateway follows. The same events at each start: they change nothing twice.
import { writeFile } from 'node:fs/promises'
import { RabbitMQClient, UnroutableMessageError } from '@linagora/rabbitmq-client'

const members = [
  ['alice', 'Alice Martin', '101'],
  ['bob', 'Bob Durand', '102'],
  ['carole', 'Carole Bernard', '103']
]

const client = new RabbitMQClient({ url: process.env.RABBITMQ_URL })
await client.init()

for (const [username, displayName, extension] of members) {
  // uuid: the person's id in their token, preferred_username here.
  const event = { organizationId: 'default', uuid: username, username, displayName, extension, timestamp: '2026-01-01T00:00:00.000Z' }
  for (;;) {
    try {
      await client.publish('b2b', 'b2b.member.created', event, { mandatory: true })
      break
    } catch (err) {
      // The Gateway binds its queue once the exchange exists, which the first try creates.
      if (!(err instanceof UnroutableMessageError)) throw err
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
  }
}

// Read by the health check. The open connection keeps the process up: `up --wait` takes a container without a health
// check for ready as soon as it runs.
await writeFile('/tmp/published', '')
