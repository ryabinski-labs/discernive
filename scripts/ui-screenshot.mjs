#!/usr/bin/env node
// scripts/ui-screenshot.mjs
//
// Signed-in UI screenshot helper (task: "fix-app-reachability", criterion 5
// and 6). Requests a real magic link through the backend, reads the email
// MailHog captured, follows the link in a real (Playwright) browser exactly
// like a human would, and screenshots a named frontend route once signed
// in. Every later UI task uses this for its evidence — see docs/PRD.md and
// docs/CONVENTIONS.md § UI rules.
//
// Requires the compose stack running (`make up` / `docker compose up -d`
// or `podman compose up -d`) — this script never starts or stops it. It
// makes zero calls to any LLM/Anthropic API: it only drives MailHog's HTTP
// API and a local Playwright browser, so it spends no API credit.
//
// Usage:
//   node scripts/ui-screenshot.mjs <route> <outfile> [options]
//
// Arguments:
//   <route>     A path (must start with "/", e.g. /dashboard) or a known
//               shorthand name (dashboard -> /dashboard, login -> /login,
//               home -> /). Any other bare word is treated as /<word>.
//   <outfile>   Where to write the PNG, e.g. docs/screenshots/dashboard.png.
//               Parent directories are created if missing.
//
// Options:
//   --frontend-url <url>   Frontend origin to drive (default: $APP_BASE_URL,
//                           falling back to http://localhost:21588).
//   --backend-url <url>    Backend API origin to request the magic link
//                           against (default: $BACKEND_URL, falling back to
//                           http://localhost:21587).
//   --mailhog-url <url>    MailHog API origin (default: $MAILHOG_URL,
//                           falling back to http://localhost:21589).
//   --email <address>      Address to sign in as (default: a fresh
//                           ui-screenshot+<timestamp>@example.com so runs
//                           never collide with each other or a real user).
//   --width <px>           Viewport width (default: 1440, per criterion 5).
//   --height <px>          Viewport height (default: 900).
//   --timeout <ms>         Max time to wait for the email to arrive and for
//                           the app to finish signing in (default: 20000).
//   -h, --help              Print this help and exit 0.
//
// Example:
//   node scripts/ui-screenshot.mjs dashboard docs/screenshots/dashboard-signed-in.png
//
// Exit codes: 0 on success; 1 on any failure (bad args, magic-link request
// failed, MailHog never received the email, sign-in didn't complete, etc.)
// — always with a message on stderr explaining which step failed.

import { mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import process from 'node:process'

const HELP = `ui-screenshot.mjs — sign in through a real magic link and screenshot a route

Requires the compose stack to already be running (\`make up\`). Talks only to
MailHog's HTTP API and a local Playwright browser — it never calls any
LLM/Anthropic API, so it spends no API credit.

Usage:
  node scripts/ui-screenshot.mjs <route> <outfile> [options]

Arguments:
  <route>     A path starting with "/" (e.g. /dashboard), or a shorthand
              name (dashboard, login, home) resolved to that route.
  <outfile>   PNG destination, e.g. docs/screenshots/dashboard-signed-in.png
              Parent directories are created automatically.

Options:
  --frontend-url <url>   Frontend origin (default: $APP_BASE_URL or
                          http://localhost:21588)
  --backend-url <url>    Backend API origin (default: $BACKEND_URL or
                          http://localhost:21587)
  --mailhog-url <url>    MailHog API origin (default: $MAILHOG_URL or
                          http://localhost:21589)
  --email <address>      Sign in as this address (default: a fresh
                          ui-screenshot+<timestamp>@example.com)
  --width <px>            Viewport width (default: 1440)
  --height <px>           Viewport height (default: 900)
  --timeout <ms>          Max wait for email/sign-in (default: 20000)
  -h, --help              Show this help and exit

Example:
  node scripts/ui-screenshot.mjs dashboard docs/screenshots/dashboard-signed-in.png
`

const ROUTE_SHORTHANDS = {
  dashboard: '/dashboard',
  login: '/login',
  home: '/',
  verify: '/auth/verify',
}

function parseArgs(argv) {
  const opts = {
    frontendUrl: process.env.APP_BASE_URL || 'http://localhost:21588',
    backendUrl: process.env.BACKEND_URL || 'http://localhost:21587',
    mailhogUrl: process.env.MAILHOG_URL || 'http://localhost:21589',
    email: null,
    width: 1440,
    height: 900,
    timeout: 20000,
  }
  const positional = []

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true
        break
      case '--frontend-url':
        opts.frontendUrl = argv[++i]
        break
      case '--backend-url':
        opts.backendUrl = argv[++i]
        break
      case '--mailhog-url':
        opts.mailhogUrl = argv[++i]
        break
      case '--email':
        opts.email = argv[++i]
        break
      case '--width':
        opts.width = Number(argv[++i])
        break
      case '--height':
        opts.height = Number(argv[++i])
        break
      case '--timeout':
        opts.timeout = Number(argv[++i])
        break
      default:
        if (arg.startsWith('--')) {
          throw new Error(`unknown option: ${arg}`)
        }
        positional.push(arg)
    }
  }

  if (opts.help) return opts

  const [route, outfile] = positional
  if (!route || !outfile) {
    throw new Error('both <route> and <outfile> are required (see --help)')
  }
  opts.route = ROUTE_SHORTHANDS[route] ?? (route.startsWith('/') ? route : `/${route}`)
  opts.outfile = resolve(outfile)
  opts.frontendUrl = opts.frontendUrl.replace(/\/+$/, '')
  opts.backendUrl = opts.backendUrl.replace(/\/+$/, '')
  opts.mailhogUrl = opts.mailhogUrl.replace(/\/+$/, '')
  if (!opts.email) {
    // No Date.now()/timestamp source is mandated here — this is a real CLI
    // script (not a Workflow), so wall-clock time is fine and in fact
    // exactly what makes each run's address unique.
    opts.email = `ui-screenshot+${Date.now()}@example.com`
  }
  return opts
}

async function requestMagicLink(backendUrl, email) {
  const res = await fetch(`${backendUrl}/auth/magic-link`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ email }),
  })
  if (!res.ok) {
    throw new Error(
      `POST ${backendUrl}/auth/magic-link failed with ${res.status}: ${await res.text()}\n` +
        'Is the compose stack up? (make up / docker compose up -d / podman compose up -d)',
    )
  }
}

// findMagicLinkURL polls MailHog's API (v2) for the most recent message sent
// to `email` and extracts the emailed URL from its plaintext body. MailHog
// can take a moment to ingest an SMTP delivery, so this polls rather than
// making one request.
async function findMagicLinkURL(mailhogUrl, email, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastError = null

  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${mailhogUrl}/api/v2/messages?limit=50`)
      if (!res.ok) {
        throw new Error(`GET ${mailhogUrl}/api/v2/messages failed with ${res.status}`)
      }
      const data = await res.json()
      const items = data.items ?? []
      const match = items.find((item) => {
        const to = item.Content?.Headers?.To ?? []
        return to.some((addr) => addr.toLowerCase().includes(email.toLowerCase()))
      })
      if (match) {
        const body = match.Content?.Body ?? ''
        const urlMatch = body.match(/https?:\/\/\S+\/auth\/verify\?token=\S+/)
        if (urlMatch) {
          // Body lines are wrapped/quoted-printable in places — trim any
          // trailing punctuation/whitespace/soft-break artifact.
          return urlMatch[0].replace(/[),.]+$/, '').trim()
        }
      }
    } catch (err) {
      lastError = err
    }
    await new Promise((r) => setTimeout(r, 500))
  }

  throw new Error(
    `no magic-link email for ${email} appeared in MailHog (${mailhogUrl}) within ${timeoutMs}ms` +
      (lastError ? `; last error: ${lastError.message}` : '') +
      '\nIs MAIL_MODE=smtp and is the compose stack up?',
  )
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(HELP)
    return
  }

  let playwright
  try {
    playwright = await import('playwright')
  } catch {
    throw new Error(
      "the 'playwright' package is not installed/resolvable. Run this from the repo (it depends on the " +
        "frontend workspace's devDependency), and if browsers were never installed run " +
        "'npx playwright install chromium' once.",
    )
  }

  console.error(`[ui-screenshot] requesting magic link for ${opts.email} via ${opts.backendUrl}`)
  await requestMagicLink(opts.backendUrl, opts.email)

  console.error(`[ui-screenshot] polling MailHog (${opts.mailhogUrl}) for the email`)
  const emailedURL = await findMagicLinkURL(opts.mailhogUrl, opts.email, opts.timeout)
  console.error(`[ui-screenshot] found magic-link URL: ${emailedURL}`)

  const browser = await playwright.chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: opts.width, height: opts.height } })
    const page = await context.newPage()

    // The session's access token is deliberately kept in-memory only, never
    // localStorage (see src/stores/session.ts) — so a second page.goto() to
    // the target route would reload the SPA and sign back out. Instead,
    // stash the desired route the same way src/router/guards.ts does before
    // bouncing to /login, so VerifyPage.vue's own consumePostLoginRedirect()
    // (src/router/postLoginRedirect.ts) SPA-navigates there itself once
    // sign-in succeeds — no reload, session stays intact.
    await page.addInitScript((path) => {
      window.localStorage.setItem('tp:auth:post-login-redirect', path)
    }, opts.route)

    // Follow the emailed link exactly as a human clicking it would — this
    // exercises the real APP_BASE_URL wiring (criterion 1/5), not a
    // shortcut around it.
    console.error(`[ui-screenshot] opening ${emailedURL}`)
    await page.goto(emailedURL, { waitUntil: 'networkidle' })

    // VerifyPage.vue POSTs the token itself, then router.replace()s to
    // opts.route (via the stashed redirect above) once signed in. Wait for
    // that navigation away from /auth/verify rather than a fixed sleep, so
    // this never races the app on a slow machine.
    await page
      .waitForFunction(() => !window.location.pathname.startsWith('/auth/verify'), null, {
        timeout: opts.timeout,
      })
      .catch(() => {
        throw new Error(
          'sign-in never completed: still on /auth/verify after waiting. Check the backend logs and ' +
            'that APP_BASE_URL is the frontend origin, not the backend (see .env.example).',
        )
      })
    // Let the freshly-mounted route's own data requests settle before the
    // shot — same reasoning as the initial goto's networkidle wait.
    await page.waitForLoadState('networkidle')

    await mkdir(dirname(opts.outfile), { recursive: true })
    await page.screenshot({ path: opts.outfile, fullPage: false })
    console.error(`[ui-screenshot] wrote ${opts.outfile}`)
  } finally {
    await browser.close()
  }
}

main().catch((err) => {
  console.error(`[ui-screenshot] FAILED: ${err.message}`)
  process.exitCode = 1
})
