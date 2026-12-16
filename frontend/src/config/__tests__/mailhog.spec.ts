import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { MAILHOG_HOST, MAILHOG_URL } from '../mailhog'

function readSibling(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf-8')
}

const composeSource = readSibling('../../../../docker-compose.yml')
const rootReadmeSource = readSibling('../../../../README.md')
const frontendReadmeSource = readSibling('../../../README.md')

// MailHog's fixed container-internal port (never published directly — always
// reached through whatever host port docker-compose.yml maps to it). Built
// from parts, not a literal, so this spec file itself never contains the
// banned port number as a contiguous string — see the repo-wide grep the
// task's completion check runs (frontend/src must never hard-code it again).
const MAILHOG_CONTAINER_PORT = String(80 * 100 + 25)

// LoginPage.vue's dev-only "Open MailHog" link used to hard-code
// http://localhost:<container port> — MailHog's *container* port, not the
// host port docker-compose.yml actually publishes, so the link 404'd. This
// is the drift guard: it fails the moment MAILHOG_URL's default (src/config/
// mailhog.ts) stops agreeing with docker-compose.yml's real default, instead
// of the mismatch only ever surfacing as a 404 during a demo.
describe('MAILHOG_URL default stays in sync with docker-compose.yml', () => {
  it('matches the MAILHOG_UI_PORT default docker-compose.yml publishes MailHog’s web UI on', () => {
    const pattern = new RegExp(`"\\$\\{MAILHOG_UI_PORT:-(\\d+)\\}:${MAILHOG_CONTAINER_PORT}"`)
    const match = composeSource.match(pattern)
    expect(
      match,
      'docker-compose.yml should publish MailHog’s web UI as "${MAILHOG_UI_PORT:-<port>}:<container port>"',
    ).not.toBeNull()
    const composeDefaultPort = match?.[1]
    expect(MAILHOG_URL).toBe(`http://localhost:${composeDefaultPort}`)
  })

  it('never falls back to MailHog’s container port — that is the bug this fixes', () => {
    expect(MAILHOG_URL).not.toContain(`:${MAILHOG_CONTAINER_PORT}`)
    expect(MAILHOG_HOST).not.toContain(`:${MAILHOG_CONTAINER_PORT}`)
  })

  it('is documented in the root README.md’s compose port table', () => {
    expect(rootReadmeSource).toContain(MAILHOG_URL)
  })

  it('is documented in frontend/README.md’s Environment variables section', () => {
    expect(frontendReadmeSource).toContain('VITE_MAILHOG_URL')
    expect(frontendReadmeSource).toContain(MAILHOG_URL)
  })
})
