import { randomUUID } from 'node:crypto'
import { defineConfig, type MetaOptions, type RsbuildPlugin } from '@rsbuild/core'
import { pluginReact } from '@rsbuild/plugin-react'

/**
 * Content Security Policy of the built page: it holds the person's tokens, so no script but ours may run. The server that
 * serves the app (apps/web/server) takes this one out and sends its own as a header, with the origins only known at
 * runtime: the Gateway, the identity provider, Twake Contacts, the SIP server. Served by anything else, the page reaches
 * its own origin and this machine only. Dev builds skip it: rsbuild injects styles inline.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  // The design system (twake-mui, through Emotion) writes <style> tags at runtime. A static host has no nonce to give
  // them; the app's server does, and its header policy keeps them to that nonce.
  "style-src 'self' 'unsafe-inline'",
  // No workplace here: its avatar and app icons need the app's server, which names PLATFORM_ORIGINS in its header.
  "img-src 'self' data:",
  // The recordings of the mailbox (step 11a), fetched with the person's token and played from a blob: URL.
  "media-src 'self' blob:",
  "font-src 'self'",
  // A local Gateway without TLS is reached over http and its event stream over ws (browsers do not take one for the other).
  "connect-src 'self' http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*",
  // The service worker of the notifications (public/sw.js, step 5): ours only.
  "worker-src 'self'",
  "frame-src 'self' http://localhost:* http://127.0.0.1:*",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'"
].join('; ')

const meta = (env: string): MetaOptions => (env === 'production' ? { 'Content-Security-Policy': { 'http-equiv': 'Content-Security-Policy', content: CSP } } : {})

const BUILD_ID = randomUUID()

/** /version.json names the build served, for the tabs that run an older one. */
const servedVersion: RsbuildPlugin = {
  name: 'served-version',
  setup: api =>
    api.processAssets({ stage: 'additional' }, ({ compilation, sources }) => compilation.emitAsset('version.json', new sources.RawSource(JSON.stringify({ build: BUILD_ID }))))
}

export default defineConfig(({ env }) => ({
  plugins: [pluginReact(), servedVersion],
  html: {
    title: 'TwakePhone',
    template: './index.html',
    meta: meta(env)
  },
  source: { entry: { index: './src/main.tsx' }, define: { 'import.meta.env.BUILD_ID': JSON.stringify(BUILD_ID) } },
  // Runtime configuration (gateway URL, OIDC) is public/config.json, copied to dist with the rest of public/.
  server: { port: 4173, historyApiFallback: true },
  dev: { writeToDisk: false }
}))
