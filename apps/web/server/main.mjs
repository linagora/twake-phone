// Entry point of the app's container: serves dist/ with the config and policy read from the environment.
import { fileURLToPath } from 'node:url'
import { settingsFromEnv } from './policy.mjs'
import { serveApp } from './serve.mjs'

const { config, policy, ignored, noWorkplaceApp, port, host } = settingsFromEnv(process.env)
for (const name of ignored) console.warn(`${name} is ignored: see "Migration" in docs/CONFIGURATION.md`)
if (noWorkplaceApp) console.warn('WORKPLACE_APP_ORIGINS is not set: no page of FRAME_ANCESTORS sees the calls under way, gives orders on them or hands over a number')
const { origin, csp } = await serveApp({ dir: fileURLToPath(new URL('../dist/', import.meta.url)), port, host, config, policy })
console.log(`TwakePhone web app on ${origin} (gateway ${config.gatewayUrl}, identity provider ${config.oidc.authority})`)
console.log(`Content-Security-Policy: ${csp}`)
