import { readFileSync } from 'node:fs'
import { initSentry } from '@linagora/twake-node-telemetry/sentry'
import { SERVICE } from './service.js'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }

initSentry({ service: SERVICE, version })
