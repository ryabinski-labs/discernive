#!/usr/bin/env node
// scripts/qa-e2e.mjs
//
// End-to-end functional QA against the local docker-compose stack: real user
// journeys driven through the real app in a real browser, asserting on what a
// person would see. Complements the suites `make test` already runs —
// tests/e2e_offline_run.bats proves one run reaches a report through the
// stack's *API*; this proves the screens around that run work, and keeps
// going into the states a happy path never reaches.
//
// Twenty-seven scenarios in two waves:
//
//   Wave 1 (happy paths and their stressors) — the auth gate, magic-link
//   sign-in through the local mail catcher, project create/list, capability
//   map render and edit-survives-reload, report, findings list and detail,
//   the live run screen, an unknown route, hostile input, double submit, run
//   start, keyboard operation, a 390px viewport, a link audit, and the API
//   authorization boundary.
//
//   Wave 2 (the unhappy ones) — dead deep links, sign-out, magic-link replay,
//   a forged token, the production-target refusal, a dead API, back/forward
//   around a create, and run cancellation.
//
// Requires the compose stack running (`make up`) and seeded (`make seed`) —
// this script never starts, seeds or stops it. It makes zero calls to any
// LLM/Anthropic API: it drives MailHog's HTTP API, the control plane, and a
// local Playwright browser, so it spends no API credit. Runs started here go
// through the runner in replay mode like every other local run.
//
// Usage:
//   node scripts/qa-e2e.mjs [options]
//   make qa-e2e
//
// Options:
//   --frontend-url <url>  Frontend origin (default: $APP_BASE_URL or
//                          http://localhost:21588).
//   --backend-url <url>   Control-plane origin (default: $BACKEND_URL or
//                          http://localhost:21587).
//   --mailhog-url <url>   MailHog API origin (default: $MAILHOG_URL or
//                          http://localhost:21589).
//   --email <address>     Address to sign in as (default: a fresh
//                          qa-e2e+<timestamp>@example.com, so runs never
//                          collide with each other or with a real user).
//   --out <dir>           Where to write screenshots and the JSON report
//                          (default: $QA_E2E_OUT or ./.qa-evidence, which is
//                          gitignored).
//   --project <id>        Seeded project to exercise (default: demo-project).
//   --run <id>            Seeded completed run (default: run_001).
//   --headed              Show the browser. Useful when a scenario fails and
//                          the screenshot is not enough.
//   --only <ids>          Comma-separated scenario ids to run, e.g. S4,S10.
//   -h, --help            Print this help and exit 0.
//
// Exit codes: 0 when every scenario selected passed and no console error,
// page error or failed request was recorded; 1 otherwise, with the failures
// summarised on stdout and the full detail in <out>/qa-report.json.
//
// ---------------------------------------------------------------------------
// A note on writing scenarios here, because five of the first nine failures
// this harness ever reported were its own bugs and not the product's:
//
//   * Do not wait on `networkidle` for /runs/:id — that screen holds an SSE
//     stream open by design, so the network never goes idle and the wait
//     always times out. Use `domcontentloaded` plus an explicit wait for
//     something on screen.
//   * The create form gates on completeness: "Create project" is disabled
//     until every required field is valid, rather than validating on submit.
//     A scenario that clicks submit on an empty form and expects an error
//     message is asserting a design this product deliberately does not have.
//   * AppCheckbox hides the real <input> behind a styled box. Click the
//     <label> (or .check({ force: true })), never the input.
//   * The capability map is not an AppTable — its rows are `.capmap__row`.
//   * The auth gate redirects to `/login?redirect=<path>`, preserving intent;
//     assert on the pathname and the `redirect` param separately.
//
// Prefer role- and label-based selectors (getByRole, getByLabel) over CSS.
// The ids on form controls come from Vue's useId() and look like
// `#text-field-v-3`: they are positional, so inserting one field silently
// repoints every selector below it at the wrong input.
// ---------------------------------------------------------------------------

import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

// Decoding a MailHog body lives in its own module so it can be tested — it
// was wrong for months precisely because nothing could reach it from a test.
// See scripts/lib/mail-body.mjs.
import { bodyOf } from './lib/mail-body.mjs'
import { loopbackOrigin } from './lib/secure-origin.mjs'

const HELP = `qa-e2e.mjs — end-to-end functional QA against the local stack

Requires the compose stack running and seeded (\`make up && make seed\`).
Talks only to MailHog, the control plane and a local Playwright browser —
never any LLM/Anthropic API, so it spends no API credit.

Usage: node scripts/qa-e2e.mjs [--frontend-url URL] [--backend-url URL]
                               [--mailhog-url URL] [--email ADDRESS]
                               [--out DIR] [--project ID] [--run ID]
                               [--headed] [--only S1,S4]
`

function parseArgs(argv) {
  const opts = {
    frontendUrl: process.env.APP_BASE_URL ?? 'http://localhost:21588',
    backendUrl: process.env.BACKEND_URL ?? 'http://localhost:21587',
    mailhogUrl: process.env.MAILHOG_URL ?? 'http://localhost:21589',
    email: `qa-e2e+${Date.now()}@example.com`,
    out: process.env.QA_E2E_OUT ?? path.resolve('.qa-evidence'),
    project: 'demo-project',
    run: 'run_001',
    headed: false,
    only: null,
    help: false,
  }
  const takesValue = {
    '--frontend-url': 'frontendUrl',
    '--backend-url': 'backendUrl',
    '--mailhog-url': 'mailhogUrl',
    '--email': 'email',
    '--out': 'out',
    '--project': 'project',
    '--run': 'run',
    '--only': 'only',
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') opts.help = true
    else if (arg === '--headed') opts.headed = true
    else if (takesValue[arg]) {
      const value = argv[++i]
      if (value === undefined) throw new Error(`${arg} needs a value`)
      opts[takesValue[arg]] = value
    } else throw new Error(`unknown argument: ${arg}`)
  }
  if (opts.only) opts.only = new Set(opts.only.split(',').map((s) => s.trim()).filter(Boolean))
  opts.out = path.resolve(opts.out)
  return opts
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(HELP)
    return
  }

  // A bare specifier resolves from *this file's* directory upward, and there
  // is no node_modules at the repo root in a fresh checkout — only inside each
  // workspace. That is fine on a machine where something happened to install
  // one at the top, and it is why this used to work locally and nowhere else;
  // CI installs the workspaces and nothing more. playwright is a dependency of
  // the runner workspace (runner/package.json), so fall back to resolving it
  // from there before giving up.
  let playwright
  try {
    playwright = await import('playwright')
  } catch {
    try {
      const requireFromRunner = createRequire(new URL('../runner/package.json', import.meta.url))
      // Resolved by path, so this is the package's CommonJS entry rather than
      // the bare-specifier import above: `chromium` is on the interop default,
      // not a named export, and reading it off the namespace gets undefined.
      const ns = await import(pathToFileURL(requireFromRunner.resolve('playwright')).href)
      playwright = ns.chromium ? ns : ns.default
      if (!playwright?.chromium) throw new Error('resolved playwright exposes no chromium')
    } catch {
      throw new Error(
        "the 'playwright' package is not installed/resolvable. It is a dependency of the runner " +
          "workspace, so run 'npm ci' in runner/ (or 'make test-runner' once), and if browsers were " +
          "never installed run 'npx playwright install chromium' once.",
      )
    }
  }

  const { backendUrl: API, mailhogUrl: MAILHOG, email: EMAIL, out: OUT } = opts
  const { url: APP, args: browserArgs, reachable } = await loopbackOrigin(opts.frontendUrl)
  if (APP !== opts.frontendUrl) {
    console.log(
      `${opts.frontendUrl} is not a secure context; driving it at ${APP} so the browser exposes WebAuthn`,
    )
  }

  await mkdir(OUT, { recursive: true })

  const results = []
  const consoleErrors = []
  const pageErrors = []
  const networkFailures = []

  async function shot(page, name) {
    await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true }).catch(() => {})
  }

  // Console errors, page errors and failed requests are collected across the
  // whole run and treated as failures in their own right — a screen that
  // "works" while throwing in the console is not working. But several
  // scenarios below provoke exactly those conditions on purpose: a dead deep
  // link is meant to 404, an authorization probe is meant to 401, and S21
  // aborts every /api/ request to see what the dashboard does with a dead
  // backend. Recording those would mean this harness reports its own test
  // fixtures as product defects, so a scenario that expects them says so and
  // collection is suspended for its duration.
  // URLs that answered 204. See the abort note in requestfailed below.
  const bodylessOk = new Set()

  let recording = true

  async function scenario(id, title, fn, { expectsErrors = false } = {}) {
    if (opts.only && !opts.only.has(id)) return
    const started = Date.now()
    recording = !expectsErrors
    try {
      const detail = await fn()
      results.push({ id, title, status: 'pass', ms: Date.now() - started, detail: detail ?? '' })
      console.log(`PASS  ${id}  ${title}`)
    } catch (error) {
      const message = String(error?.message ?? error)
      results.push({ id, title, status: 'FAIL', ms: Date.now() - started, detail: message })
      console.log(`FAIL  ${id}  ${title}\n      ${message.split('\n').slice(0, 3).join('\n      ')}`)
    } finally {
      recording = true
    }
  }

  // --- MailHog -------------------------------------------------------------

  async function clearMail() {
    await fetch(`${MAILHOG}/api/v1/messages`, { method: 'DELETE' })
  }

  async function waitForMail(to, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const res = await fetch(`${MAILHOG}/api/v2/messages?limit=20`)
      const body = await res.json()
      const hit = (body.items ?? []).find((m) =>
        (m.To ?? []).some((t) => `${t.Mailbox}@${t.Domain}`.toLowerCase() === to.toLowerCase()),
      )
      if (hit) return hit
      await sleep(400)
    }
    throw new Error(`no message for ${to} within ${timeoutMs}ms`)
  }

  function magicLinkFrom(message) {
    const match = bodyOf(message).match(/https?:\/\/[^\s"'<>)]+\/auth\/verify\?token=[A-Za-z0-9._~+/=-]+/)
    assert(match, `no /auth/verify link in the email body:\n${bodyOf(message).slice(0, 600)}`)
    return new URL(match[0])
  }

  /** Request a link for `email` and return its URL, bypassing the UI. */
  async function requestMagicLinkURL(email) {
    await clearMail()
    const res = await fetch(`${API}/auth/magic-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    })
    assert(res.ok, `magic-link request failed: ${res.status}`)
    return magicLinkFrom(await waitForMail(email))
  }

  // --- browser -------------------------------------------------------------

  const browser = await playwright.chromium.launch({ headless: !opts.headed, args: browserArgs })
  const storageStatePath = path.join(OUT, 'storage-state.json')

  // "Failed to load resource: the server responded with a status of 409" is
  // the browser narrating a fetch, not the application reporting a fault. The
  // app can be handling that 409 perfectly — the dashboard asks for a report
  // for every completed run, and a run that scored nothing correctly answers
  // 409 — and Chrome logs it either way, with no API to suppress it. Counting
  // those as defects would mean this harness fails whenever the product
  // handles an error case properly, so they are tallied separately and the
  // console-error signal is kept for what it is actually good at: uncaught
  // exceptions and explicit console.error calls from application code.
  const handledHttpErrors = []
  const RESOURCE_LOAD = /^Failed to load resource/

  function watch(context) {
    context.on('console', (msg) => {
      if (!recording || msg.type() !== 'error') return
      const entry = { url: msg.location()?.url, text: msg.text() }
      if (RESOURCE_LOAD.test(entry.text)) handledHttpErrors.push(entry)
      else consoleErrors.push(entry)
    })
    context.on('page', (page) => {
      // A page error is an uncaught exception — never expected, so it is
      // recorded even inside a scenario that expects failed requests.
      page.on('pageerror', (error) => pageErrors.push(String(error)))
      page.on('requestfailed', (req) => {
        if (!recording) return
        // The live-run screen holds `GET /runs/{id}/events` open as an SSE
        // stream and aborts it from an AbortController when it unmounts
        // (frontend/src/api/client.ts's `stream`). Every scenario that leaves
        // that screen therefore produces one `net::ERR_ABORTED` — the app
        // tidying up after itself, not a request the product failed to make.
        //
        // Whether the abort lands before the browser closes is a matter of
        // milliseconds, which is why this suite passed 29/29 locally and
        // failed the same 29/29 in CI on a busier host: the run was identical
        // and only the timing was not. A gate that reports "0 failed" and
        // exits 1 is worse than one that is merely strict.
        //
        // Scoped as narrowly as the fact allows: aborts of *this* endpoint
        // only. An aborted request anywhere else is still a failure, and a
        // non-abort failure of the events stream still is too.
        const aborted = req.failure()?.errorText === 'net::ERR_ABORTED'
        if (aborted && new URL(req.url()).pathname.endsWith('/events')) return

        // Chrome reports a *successful* bodyless 204 as an aborted request.
        // Measured directly: a raw fetch that never touches the app's API
        // client still logs net::ERR_ABORTED against a 204, and cancelling
        // the (non-null, empty) body stream does not change it. The response
        // event fires first with the 204, so a URL that answered 204 is
        // recorded above and its abort is dropped here.
        //
        // Without this, every scenario that deletes anything — removing a
        // passkey, disconnecting an integration — fails the whole run on a
        // request the product completed correctly.
        if (aborted && bodylessOk.has(req.url())) return
        networkFailures.push({ url: req.url(), method: req.method(), error: req.failure()?.errorText })
      })
      page.on('response', (res) => {
        // See the 204 note in requestfailed above.
        if (res.status() === 204) bodylessOk.add(res.url())
        if (recording && res.status() >= 500) networkFailures.push({ url: res.url(), status: res.status() })
      })
    })
    return context
  }

  async function newContext({ authed = true } = {}) {
    return watch(
      await browser.newContext({
        viewport: { width: 1440, height: 900 },
        ...(authed ? { storageState: storageStatePath } : {}),
      }),
    )
  }

  const context = watch(await browser.newContext({ viewport: { width: 1440, height: 900 } }))
  const page = await context.newPage()

  // Fill the create-project form. Label-based throughout: the ids are
  // positional (see the header note), and this form has eleven controls whose
  // visibility depends on the repo kind and target environment above them.
  async function fillNewProject(name, { repoValue = '/home/operator/samples/target-api', targetUrl = 'http://sample-targets:8080' } = {}) {
    await page.getByLabel('Project name').fill(name)
    await page.getByLabel('Repo source').selectOption('local_path')
    await sleep(300) // the dependent field below re-labels itself
    await page.getByLabel('Local path').fill(repoValue)
    // By role, exactly: the form also carries an "API base URL", so a
    // substring match resolves to both, and getByLabel matches the label's
    // text — which for a required field ends in the aria-hidden " *".
    await page.getByRole('textbox', { name: 'Base URL', exact: true }).fill(targetUrl)
    const attest = page.getByLabel('I attest this target is a non-production environment')
    if (!(await attest.isChecked())) await attest.check({ force: true })
    await sleep(200)
    assert(await attest.isChecked(), 'could not check the non-production attestation')
  }

  const projectNameCell = '.dashboard__project-name'
  const bodyRow = '.app-table__row:not(.app-table__row--head)'

  async function gotoDashboard(target = page) {
    await target.goto(`${APP}/dashboard`, { waitUntil: 'networkidle' })
    await target.waitForSelector(bodyRow, { timeout: 15_000 })
    await sleep(600)
  }

  // ==== Wave 1 =============================================================

  await scenario('S1', 'unauthenticated /dashboard is gated, not served', async () => {
    await page.goto(`${APP}/dashboard`, { waitUntil: 'networkidle' })
    await sleep(500)
    const url = new URL(page.url())
    await shot(page, 's1-auth-gate')
    assert(url.pathname === '/login', `expected /login, got ${url.pathname}`)
    // The gate must also preserve the intent, or signing in dumps you on a
    // generic landing page and you have to navigate again.
    assert(url.searchParams.get('redirect') === '/dashboard', `intent not preserved: ${url.search}`)
    return `redirected to ${url.pathname}${url.search}`
  })

  await scenario('S2', 'magic-link sign-in completes end to end via MailHog', async () => {
    await clearMail()
    await page.goto(`${APP}/login`, { waitUntil: 'networkidle' })
    await page.getByLabel(/email/i).first().fill(EMAIL)
    await shot(page, 's2a-login-filled')
    await page.getByRole('button', { name: /send|sign in|continue|link/i }).first().click()
    await sleep(800)
    await shot(page, 's2b-login-submitted')

    const mail = await waitForMail(EMAIL)
    const link = magicLinkFrom(mail)
    // The email points at whatever host the backend is configured with; drive
    // the app through the same path on the host-reachable origin.
    await page.goto(`${APP}${link.pathname}${link.search}`, { waitUntil: 'networkidle' })
    await sleep(1200)
    await shot(page, 's2c-verified')
    assert(!page.url().includes('/login'), `still on login after verify: ${page.url()}`)

    await context.storageState({ path: storageStatePath })
    return `subject="${mail.Content?.Headers?.Subject?.[0] ?? ''}" landed=${page.url()}`
  })

  await scenario('S3', 'dashboard lists the seeded project with its latest run', async () => {
    await gotoDashboard()
    await shot(page, 's3-dashboard')
    const text = await page.locator('.app-table').first().innerText()
    assert(/demo/i.test(text), `seeded project not visible in the table:\n${text}`)
    const rows = await page.locator(bodyRow).count()
    return `${rows} project row(s)`
  })

  let createdProjectName = null
  await scenario('S4', 'new project gates submit until valid, then creates', async () => {
    await page.goto(`${APP}/projects/new`, { waitUntil: 'networkidle' })
    await sleep(500)
    const submit = page.locator('button[type="submit"]').first()
    // Not a missing-validation bug: this form gates on completeness rather
    // than validating on submit, so an empty form has a disabled button and
    // no error message. Asserting for an error here asserts a different
    // product.
    assert(await submit.isDisabled(), 'Create project was enabled on an empty form')
    await shot(page, 's4a-empty-gated')

    createdProjectName = `QA smoke ${Date.now()}`
    await fillNewProject(createdProjectName)
    await shot(page, 's4b-form-filled')
    assert(!(await submit.isDisabled()), 'Create project stayed disabled on a complete form')
    await submit.click()
    await sleep(2000)
    await shot(page, 's4c-after-create')
    assert(!page.url().includes('/projects/new'), `stayed on the create form: ${page.url()}`)
    return `created "${createdProjectName}", landed on ${page.url()}`
  })

  await scenario('S4b', 'the created project is listed on the dashboard', async () => {
    await gotoDashboard()
    const text = await page.locator('.app-table').first().innerText()
    assert(text.includes(createdProjectName), `"${createdProjectName}" missing from the dashboard`)
    return 'create → list round trip holds'
  })

  await scenario('S5', 'capability map renders the seeded capabilities', async () => {
    await page.goto(`${APP}/projects/${opts.project}/capabilities`, { waitUntil: 'networkidle' })
    await sleep(1500)
    await shot(page, 's5-capability-map')
    const body = await page.locator('body').innerText()
    assert(!/failed to load|could not be loaded/i.test(body), `capability map showed an error:\n${body.slice(0, 400)}`)
    // Not an AppTable — this screen has its own row primitive.
    const rows = await page.locator('.capmap__row:not(.capmap__row--head)').count()
    assert(rows > 0, 'no capability rows rendered')
    return `${rows} capability row(s)`
  })

  await scenario('S5b', 'a capability criticality edit persists across a reload', async () => {
    await page.goto(`${APP}/projects/${opts.project}/capabilities`, { waitUntil: 'networkidle' })
    await sleep(1500)
    const select = page.locator('.capmap__row:not(.capmap__row--head) select').first()
    assert(await select.count(), 'no criticality control on a capability row')
    const before = await select.inputValue()
    const values = await select.locator('option').evaluateAll((os) => os.map((o) => o.value))
    const next = values.find((v) => v && v !== before)
    assert(next, `only one criticality option available: ${values.join(',')}`)
    await select.selectOption(next)
    await sleep(1500)
    await shot(page, 's5b-capability-edited')

    await page.reload({ waitUntil: 'networkidle' })
    await sleep(1500)
    const after = await page.locator('.capmap__row:not(.capmap__row--head) select').first().inputValue()
    assert(after === next, `edit did not persist: set ${next}, reloaded as ${after} (was ${before})`)
    return `criticality ${before} -> ${next} persisted`
  })

  await scenario('S6', 'report renders a score surface for the completed run', async () => {
    await page.goto(`${APP}/runs/${opts.run}/report`, { waitUntil: 'networkidle' })
    await sleep(1500)
    await shot(page, 's6-report')
    const body = await page.locator('body').innerText()
    assert(!/failed to load|could not be loaded/i.test(body), `report errored:\n${body.slice(0, 400)}`)
    // CONVENTIONS hard invariant 7: a Product Score only ever renders through
    // ScoreSurface, with coverage and recall attached.
    const surfaces = await page.locator('.score-surface').count()
    assert(surfaces > 0, 'no ScoreSurface rendered on a completed run report')
    return `${surfaces} score surface(s)`
  })

  // The report runs to roughly 2,950px at desktop width and 5,900px at 390px —
  // about seven phone screens, with the blocked-capability list alone
  // accounting for a third of them. The rail is what makes the counts readable
  // from the middle of that, so it is asserted as navigation, not decoration.
  await scenario('S6b', 'the report rail carries live counts and jumps to real sections', async () => {
    await page.goto(`${APP}/runs/${opts.run}/report`, { waitUntil: 'networkidle' })
    await sleep(1500)
    await shot(page, 's6b-report-rail')

    const links = page.locator('.report-rail__link')
    const count = await links.count()
    assert(count > 0, 'the report rendered no rail')

    // A rail entry that scrolls nowhere is worse than no entry: it reads as a
    // section the report has and then silently does nothing.
    for (let i = 0; i < count; i += 1) {
      const href = await links.nth(i).getAttribute('href')
      assert(href && href.startsWith('#'), `rail link ${i} is not an in-page anchor: ${href}`)
      const target = page.locator(href)
      assert(
        (await target.count()) === 1,
        `rail link ${href} points at a section that is not on the page`,
      )
    }

    // Focus has to land on the section, or a keyboard reader who jumps to
    // Evidence and presses Tab is returned to the page header.
    const before = page.url()
    await links.last().click()
    await sleep(600)
    const focusedId = await page.evaluate(() => document.activeElement?.id ?? '')
    assert(focusedId !== '', 'the rail scrolled without moving focus to the section')
    // Reading position, not navigation: eight glances at the rail must not
    // leave eight entries in the history stack.
    assert(page.url() === before, `the rail changed the URL: ${before} -> ${page.url()}`)

    return `${count} rail sections, focus landed on #${focusedId}`
  })

  await scenario('S6c', 'every metric decoder is reachable without a mouse', async () => {
    await page.goto(`${APP}/runs/${opts.run}/report`, { waitUntil: 'networkidle' })
    await sleep(1500)

    const triggers = page.locator('.metric-info__trigger')
    const count = await triggers.count()
    assert(count > 0, 'the report offers no explanation for any of its metrics')

    const first = triggers.first()
    // A `title` attribute is invisible to touch and announced inconsistently;
    // a hover-only popover is unreachable by keyboard entirely. This has to be
    // a real control that opens on Enter.
    await first.focus()
    await page.keyboard.press('Enter')
    await sleep(300)
    await shot(page, 's6c-metric-decoder')

    const panels = await page.locator('.metric-info__panel').count()
    assert(panels === 1, `Enter on a metric decoder opened ${panels} panels`)

    await page.keyboard.press('Escape')
    await sleep(300)
    assert(
      (await page.locator('.metric-info__panel').count()) === 0,
      'Escape did not dismiss the metric decoder',
    )

    return `${count} decoders, keyboard-operable`
  })

  // Issue #174. A "Tested" badge says a capability was scored; it does not say
  // how much was done to earn the word, and the run that prompted this scored
  // 31 capabilities off nothing at all. The depth line is what closes that,
  // and the failure mode it must not repeat is the one the previous redesign
  // shipped: a per-row string that is identical on every row, which costs a
  // line per capability to state one fact about the run.
  await scenario('S6d', 'the capability table says how deeply each capability was exercised', async () => {
    await page.goto(`${APP}/runs/${opts.run}/report`, { waitUntil: 'networkidle' })
    await sleep(1500)

    const depths = await page.locator('.report__capability-depth').allInnerTexts()
    const note = page.locator('.report__capabilities-note')
    const noteShown = (await note.count()) > 0

    // Exactly one of the two is correct: either the run reported counts and
    // the rows carry them, or it reported none and the page says so once.
    assert(
      depths.length > 0 || noteShown,
      'the capability table neither reports scenario counts nor says they are missing',
    )
    assert(
      !(depths.length > 0 && noteShown),
      'the page both prints scenario counts and claims none were reported',
    )

    if (depths.length > 0) {
      assert(
        depths.every((d) => /\d+\s+scenarios?|inferred/i.test(d)),
        `a depth line said something other than a count or "inferred": ${JSON.stringify(depths)}`,
      )
      // The regression guard: a per-row line that is not about the row. Ten
      // rows repeating "Scenarios not reported" is one fact about the run
      // charged ten lines, which is what the previous redesign shipped.
      assert(
        !depths.some((d) => /not reported/i.test(d)),
        'a row claims its count was not reported; that belongs in the run-level note',
      )
    }

    await shot(page, 's6d-capability-depth')
    return noteShown ? 'no counts reported, stated once' : `${depths.length} rows carry a depth line`
  })

  await scenario('S7', 'findings list opens and a finding detail resolves', async () => {
    await page.goto(`${APP}/runs/${opts.run}/findings`, { waitUntil: 'networkidle' })
    await sleep(1200)
    await shot(page, 's7a-findings-list')
    const rows = page.locator(bodyRow)
    const count = await rows.count()
    assert(count > 0, 'findings list rendered no rows for a run seeded with findings')
    await rows.first().click()
    await sleep(1200)
    await shot(page, 's7b-finding-detail')
    const body = await page.locator('body').innerText()
    assert(!/not found|failed to load/i.test(body), `finding detail errored:\n${body.slice(0, 400)}`)
    return `${count} finding row(s); detail at ${page.url()}`
  })

  // Reviewing a run's findings is a sequence, and every hop used to cost a
  // return trip to the list plus a scroll to remember where you were.
  await scenario('S7c', 'a finding offers both exits and moves through its list', async () => {
    await page.goto(`${APP}/runs/${opts.run}/findings`, { waitUntil: 'networkidle' })
    await sleep(1200)

    const rows = page.locator(bodyRow)
    const findingCount = await rows.count()
    assert(findingCount > 0, 'no findings to page through')
    await rows.first().click()
    await sleep(1200)
    await shot(page, 's7c-finding-detail-nav')

    // Two exits. A reader who arrived from the report's capability table came
    // to answer a question the report asked; the list was only the corridor.
    const nav = page.locator('.finding-detail__nav')
    assert((await nav.count()) === 1, 'the finding detail offers no return navigation')
    const reportLink = nav.locator(`a[href="/runs/${opts.run}/report"]`)
    assert((await reportLink.count()) === 1, 'no "Back to the report" exit on the finding detail')

    const pager = page.locator('.finding-detail__pager')
    if (findingCount < 2) {
      // A bookmark has no sequence, and "Finding 1 of 1" is a control that
      // cannot do anything.
      assert((await pager.count()) === 0, 'a stepper rendered for a single-finding list')
      return 'single finding: both exits present, no stepper offered'
    }

    assert((await pager.count()) === 1, 'no prev/next stepper on a multi-finding list')
    const position = await page.locator('.finding-detail__position').innerText()
    assert(/Finding 1 of /.test(position), `unexpected position text: ${position}`)

    const firstUrl = page.url()
    await page.locator('.finding-detail__pager-step').nth(1).click()
    await sleep(1200)
    assert(page.url() !== firstUrl, 'Next did not move to another finding')

    // j/k are the other vocabulary a reader might already have, and they must
    // not fire while focus is in a text control — asserted in the unit tests;
    // here we only prove the binding is live at all.
    await page.locator('body').click()
    await page.keyboard.press('k')
    await sleep(1200)
    assert(page.url() === firstUrl, `k did not step back: ${page.url()}`)

    return `${findingCount} findings, stepper and both exits work`
  })

  await scenario('S8', 'live run screen renders a terminal run without hanging', async () => {
    // `domcontentloaded`, not `networkidle`: this screen holds an SSE stream
    // open by design (the backend never closes a terminal run's stream), so
    // the network never goes idle here and `networkidle` always times out.
    await page.goto(`${APP}/runs/run_002`, { waitUntil: 'domcontentloaded' })
    await sleep(3000)
    await shot(page, 's8-live-run-cancelled')
    const body = await page.locator('body').innerText()
    assert(!/failed to load/i.test(body), `live run errored:\n${body.slice(0, 400)}`)
    assert(/cancel/i.test(body), `expected the cancelled status on screen:\n${body.slice(0, 300)}`)
    return 'cancelled run renders its terminal state'
  })

  await scenario('S9', 'an unknown route lands on a real 404 screen', async () => {
    await page.goto(`${APP}/this-route-does-not-exist-qa`, { waitUntil: 'networkidle' })
    await sleep(600)
    await shot(page, 's9-404')
    const body = await page.locator('body').innerText()
    assert(/not found|404/i.test(body), `no 404 treatment:\n${body.slice(0, 300)}`)
    return body.replace(/\s+/g, ' ').slice(0, 120)
  }, { expectsErrors: true })

  await scenario('S10', 'a hostile project name is stored and rendered as text, never markup', async () => {
    const health = await (await fetch(`${API}/healthz`)).text()
    assert(health.includes('ok'), 'backend unhealthy before the hostile-input scenario')

    await page.goto(`${APP}/projects/new`, { waitUntil: 'networkidle' })
    await sleep(500)
    const marker = `qa-xss-${Date.now()}`
    const hostile = `<img src=x onerror="window.__xss='${marker}'"> <script>window.__xss2=1</script> ünïcodé—ø ${'A'.repeat(120)}`
    await fillNewProject(hostile)
    await page.locator('button[type="submit"]').first().click()
    await sleep(2500)
    await shot(page, 's10-hostile-input')

    await gotoDashboard()
    await shot(page, 's10b-hostile-listed')

    const executed = await page.evaluate(() => ({ x1: window.__xss ?? null, x2: window.__xss2 ?? null }))
    assert(!executed.x1 && !executed.x2, `injected markup executed: ${JSON.stringify(executed)}`)
    // And it must actually be there as text, not silently dropped — a field
    // that swallows input is its own bug.
    const listed = await page.locator('.app-table').first().innerText()
    assert(listed.includes('onerror'), 'the hostile name was not rendered back as text at all')
    return 'stored and escaped; no script execution'
  })

  await scenario('S10b', 'a double-clicked create does not make two projects', async () => {
    await page.goto(`${APP}/projects/new`, { waitUntil: 'networkidle' })
    await sleep(500)
    const name = `QA dupe ${Date.now()}`
    await fillNewProject(name)
    await page.locator('button[type="submit"]').first().click({ clickCount: 2, delay: 20 }).catch(() => {})
    await sleep(2500)

    await gotoDashboard()
    const names = await page.locator(projectNameCell).allInnerTexts()
    const matches = names.filter((n) => n.trim() === name).length
    await shot(page, 's10c-double-submit')
    assert(matches === 1, `double submit produced ${matches} projects named "${name}"`)
    return 'exactly one project created'
  })

  await scenario('S10c', 'Run tests starts a run and lands on the live screen', async () => {
    await gotoDashboard()
    const button = page.locator('.dashboard__row-actions button:not([disabled])').first()
    assert(await button.count(), 'every Run tests button on the dashboard is disabled')
    await button.click()
    await sleep(3000)
    await shot(page, 's10d-run-started')
    assert(/\/runs\//.test(page.url()), `expected a live run URL, got ${page.url()}`)
    const body = await page.locator('body').innerText()
    assert(!/failed to load/i.test(body), `live run errored right after start:\n${body.slice(0, 300)}`)
    return `started, landed on ${page.url()}`
  })

  await scenario('S11', 'the projects table is reachable and operable by keyboard', async () => {
    await gotoDashboard()
    // AppTable owns focus as a single tab stop and moves an `.is-active` row
    // itself, rather than making every row tabbable.
    await page.locator('.app-table__scroll').first().focus()
    await page.keyboard.press('ArrowDown')
    await sleep(300)
    const active = await page.locator('.app-table__row--active').count()
    await shot(page, 's11-keyboard')
    assert(active === 1, `expected exactly one active row after ArrowDown, got ${active}`)
    return 'ArrowDown moves the roving active row'
  })

  await scenario('S12', 'core screens work at a 390px viewport', async () => {
    const mobile = await context.newPage()
    await mobile.setViewportSize({ width: 390, height: 844 })
    for (const [name, url] of [
      ['dashboard', `${APP}/dashboard`],
      ['capabilities', `${APP}/projects/${opts.project}/capabilities`],
      ['report', `${APP}/runs/${opts.run}/report`],
      ['findings', `${APP}/runs/${opts.run}/findings`],
    ]) {
      await mobile.goto(url, { waitUntil: 'networkidle' })
      await sleep(1200)
      await shot(mobile, `s12-mobile-${name}`)
      const overflow = await mobile.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      )
      assert(overflow <= 1, `${name} scrolls sideways at 390px by ${overflow}px`)
    }
    await mobile.close()
    return 'no horizontal page scroll at 390px on any core screen'
  })

  // Every table that declares fixed column tracks can outgrow its container
  // without saying so: macOS and iOS hide overlay scrollbars until something
  // is already scrolling, so the right-hand end of each row is not merely off
  // screen but unadvertised. Sweep the widths where the shell's own layout
  // changes — the sidebar is 14rem of the viewport from 769px up and leaves
  // flow at 768px, so a table can fit at 768px, break at 800px and fit again
  // at 1000px.
  await scenario('S12b', 'no table hides part of a row at any viewport width', async () => {
    const widths = [360, 390, 430, 480, 600, 700, 768, 800, 900, 1000, 1024, 1280, 1440]
    const routes = [
      ['dashboard', `${APP}/dashboard`],
      ['capability-map', `${APP}/projects/${opts.project}/capabilities`],
      ['report', `${APP}/runs/${opts.run}/report`],
      ['findings', `${APP}/runs/${opts.run}/findings`],
    ]
    const sweep = await context.newPage()
    const offenders = []
    const geometry = {}
    for (const [label, url] of routes) {
      geometry[label] = {}
      // One navigation per route, then resize in place.
      //
      // This used to reload at every width: 4 routes x 13 widths = 52
      // navigations, each against a Vite dev server that serves every module
      // as its own request, plus a 900ms sleep apiece. That made S12b the
      // heaviest scenario in the suite by a wide margin — 53 seconds of
      // continuous loading — and on a runner shared with the mobile emulator
      // work that host is provisioned for, it was the first thing to exhaust
      // the browser. Chromium answered `net::ERR_INSUFFICIENT_RESOURCES` and
      // the process died, which failed not just this scenario but every
      // scenario after it, each inheriting a dead page (S14b's "localStorage
      // access denied" was that, not a security regression).
      //
      // Resizing in place is not the weaker test. AppTable stacks from a
      // `matchMedia` listener rather than a CSS `@media` block, and its
      // markup is deliberately keyed on *can* stack rather than *is* stacked
      // so that crossing a breakpoint swaps a class instead of rebuilding the
      // row. A reload only ever reads `query.matches` once at mount; a resize
      // fires the `change` handler an actual user triggers, and nothing else
      // in this suite covered that path. Loading narrow from cold is still
      // covered — that is S12.
      await sweep.goto(url, { waitUntil: 'domcontentloaded' })
      // Kept, once per route rather than once per width: `domcontentloaded`
      // fires before the route's data arrives, and a table measured before
      // its rows render reports 0px hidden whatever the width. 48 of these
      // 52 sleeps were paying for a page that was already loaded.
      await sweep.waitForTimeout(900)
      for (const width of widths) {
        await sweep.setViewportSize({ width, height: 900 })
        // Two frames rather than a fixed sleep, because there is something
        // real to wait for: `change` fires synchronously, Vue flushes the
        // class on the next tick, and the browser lays out on the frame after
        // that. Waiting on the frames is both faster than a guess and exact.
        await sweep.evaluate(
          () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        )
        const measured = await sweep.evaluate(() =>
          [...document.querySelectorAll('.app-table__scroll')].map((el) => ({
            hidden: Math.round(el.scrollWidth - el.clientWidth),
            container: Math.round(el.clientWidth),
            content: Math.round(el.scrollWidth),
          })),
        )
        geometry[label][width] = measured
        const worst = Math.max(0, ...measured.map((m) => m.hidden))
        if (worst > 1) offenders.push(`${label} @${width}px hides ${worst}px`)
      }
    }
    await sweep.close()
    await writeFile(path.join(OUT, 'table-geometry.json'), JSON.stringify(geometry, null, 2))
    assert(offenders.length === 0, offenders.join('\n'))
    return `${routes.length} routes x ${widths.length} widths, nothing clipped`
  })

  await scenario('S13', 'every in-app link resolves', async () => {
    const seen = new Map()
    for (const url of [
      `${APP}/dashboard`,
      `${APP}/projects/${opts.project}/capabilities`,
      `${APP}/runs/${opts.run}/report`,
      `${APP}/runs/${opts.run}/findings`,
      `${APP}/projects/new`,
      `${APP}/`,
    ]) {
      await page.goto(url, { waitUntil: 'networkidle' })
      await sleep(800)
      const hrefs = await page.evaluate(() =>
        [...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')),
      )
      for (const href of hrefs) {
        if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) continue
        const abs = new URL(href, url).toString()
        if (abs.startsWith(APP) && !seen.has(abs)) seen.set(abs, null)
      }
    }
    const broken = []
    for (const abs of seen.keys()) {
      // Fetched from this process, not from the page, so it goes to the origin
      // Node can route to. Reported as the link the app actually renders.
      const res = await fetch(reachable(abs), { redirect: 'follow' }).catch((e) => ({
        status: 0,
        err: String(e),
      }))
      seen.set(abs, res.status)
      if (!res.status || res.status >= 400) broken.push(`${abs} -> ${res.status ?? res.err}`)
    }
    await writeFile(path.join(OUT, 'link-audit.json'), JSON.stringify([...seen], null, 2))
    assert(broken.length === 0, `broken links:\n${broken.join('\n')}`)
    return `${seen.size} in-app link(s), all resolving`
  })

  await scenario('S14', 'the API refuses unauthenticated and forged requests', async () => {
    const checks = [
      ['GET', `${API}/projects`, undefined, 401],
      ['GET', `${API}/runs/${opts.run}/report`, undefined, 401],
      ['GET', `${API}/projects`, 'Bearer not-a-real-token', 401],
      ['POST', `${API}/projects`, 'Bearer not-a-real-token', 401],
    ]
    const bad = []
    for (const [method, url, auth, want] of checks) {
      const res = await fetch(url, {
        method,
        headers: auth ? { Authorization: auth } : {},
        body: method === 'POST' ? '{}' : undefined,
      })
      if (res.status !== want) bad.push(`${method} ${url} auth=${auth ?? 'none'} -> ${res.status}, want ${want}`)
    }
    assert(bad.length === 0, bad.join('\n'))
    return `${checks.length} authorization probes all correct`
  }, { expectsErrors: true })

  // An error a person reads must be written for a person. The control plane
  // wraps errors with its own package, type and method names on the way up —
  // useful in a log, and previously returned verbatim as the HTTP body's
  // message, so a dead bookmark rendered "reports: BuildReport: runs: GetRun:
  // repository: RunRepository.GetByID: db: GetRunByID run_42: not found" in a
  // red banner beside a Retry button that could never succeed.
  await scenario('S14b', 'error bodies never carry the internal call chain', async () => {
    const token = await page.evaluate(() => window.localStorage.getItem('tp:auth:access-token'))
    assert(token, 'no session token in localStorage; S2 must run before this scenario')

    const probes = [
      ['GET', `${API}/runs/run_does_not_exist/report`, null, 404],
      ['GET', `${API}/runs/run_does_not_exist/findings`, null, 404],
      ['POST', `${API}/projects`, { repo: { kind: 'local_path', value: '/tmp/x' } }, 400],
      ['POST', `${API}/projects`, { name: 'x', repo: { kind: '', value: 'y' } }, 400],
    ]
    // Package prefixes, receiver types and method names from the layers a
    // request passes through. None of these belongs in a response body.
    const internals = /\b(reports|runs|repository|projects|capabilities|routes|db|dynamodb)\s*:|[A-Za-z]+Repository\.|\.Get[A-Z]|BuildReport|IngestResults|handle[A-Z]/
    const offenders = []
    for (const [method, url, body, wantStatus] of probes) {
      const res = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      })
      const json = await res.json().catch(() => ({}))
      const message = json?.error?.message ?? ''
      if (res.status !== wantStatus) offenders.push(`${method} ${url} -> ${res.status}, want ${wantStatus}`)
      if (!message) offenders.push(`${method} ${url} -> empty message`)
      if (internals.test(message)) offenders.push(`${method} ${url} -> leaked internals: ${message}`)
      // The sentinel's own name is not a message either: "invalid input" tells
      // a reader only that something they cannot see went wrong.
      if (/^(not found|invalid input|unauthorized|conflict|forbidden)$/i.test(message.trim())) {
        offenders.push(`${method} ${url} -> bare sentinel as the message: ${message}`)
      }
    }
    assert(offenders.length === 0, offenders.join('\n'))
    return `${probes.length} error bodies, all written for a reader`
  }, { expectsErrors: true })

  // ==== Wave 2: the states a happy path never reaches ======================

  await scenario('S15', 'a deep link to a non-existent run explains itself', async () => {
    await page.goto(`${APP}/runs/run_does_not_exist/report`, { waitUntil: 'domcontentloaded' })
    await sleep(2500)
    await shot(page, 's15-dead-run')
    const body = await page.locator('body').innerText()
    assert(body.trim().length > 60, `near-blank screen for a dead run link:\n"${body.trim()}"`)
    assert(
      /not found|could not|unavailable|failed|no run|does not exist|doesn't exist/i.test(body),
      `no explanation for a dead run link:\n${body.slice(0, 300)}`,
    )
    // A 404 cannot be retried into existence, so offering Retry is offering a
    // button that repeats the same request for the same answer.
    const retry = await page.getByRole('button', { name: /retry/i }).count()
    assert(retry === 0, 'a not-found screen offered a Retry that can never succeed')
    return body.replace(/\s+/g, ' ').slice(0, 140)
  }, { expectsErrors: true })

  await scenario('S16', 'a deep link to a non-existent capability map explains itself', async () => {
    await page.goto(`${APP}/projects/nope-not-a-project/capabilities`, { waitUntil: 'domcontentloaded' })
    await sleep(2500)
    await shot(page, 's16-dead-project')
    const body = await page.locator('body').innerText()
    assert(body.trim().length > 60, `near-blank screen for a dead project link:\n"${body.trim()}"`)
    assert(
      /not found|could not|unavailable|failed|no capabilit|does not exist/i.test(body),
      `no explanation for a dead project link:\n${body.slice(0, 300)}`,
    )
    return body.replace(/\s+/g, ' ').slice(0, 140)
  }, { expectsErrors: true })

  await scenario('S17', 'sign out clears the session and re-gates protected routes', async () => {
    // Use a dedicated session for sign-out, not the shared storageState used
    // by the other authed scenarios: sign-out revokes the bearer session
    // server-side, so sharing it would invalidate every later scenario.
    await clearMail()
    const ctx = await newContext({ authed: false })
    const p = await ctx.newPage()
    await p.goto(`${APP}/login`, { waitUntil: 'networkidle' })
    await p.getByLabel(/email/i).first().fill(EMAIL)
    await p.getByRole('button', { name: /send|sign in|continue|link/i }).first().click()
    await sleep(800)
    const mail = await waitForMail(EMAIL)
    const link = magicLinkFrom(mail)
    await p.goto(`${APP}${link.pathname}${link.search}`, { waitUntil: 'networkidle' })
    await sleep(1200)
    await gotoDashboard(p)

    const signOut = p.getByRole('button', { name: /^sign out$/i }).first()
    assert(await signOut.count(), 'no Sign out control in the shell')
    await signOut.click()
    await sleep(1500)
    await shot(p, 's17a-signed-out')

    await p.goto(`${APP}/dashboard`, { waitUntil: 'networkidle' })
    await sleep(1200)
    await shot(p, 's17b-regated')
    const url = new URL(p.url())
    assert(url.pathname === '/login', `protected route still served after sign out: ${p.url()}`)

    // Credentials only. `tp:auth:post-login-redirect` shares the namespace but
    // holds a route path the gate just wrote on the way to /login — it is
    // where to land after signing in, not proof of who you are, and matching
    // it here reports a bug that does not exist.
    const leftovers = await p.evaluate(() =>
      Object.keys(window.localStorage).filter((k) => /token|session/i.test(k)),
    )
    await ctx.close()
    assert(leftovers.length === 0, `auth-shaped keys left in localStorage: ${leftovers.join(', ')}`)
    return 're-gated and storage cleared'
  })

  await scenario('S18', 'a magic-link token cannot be replayed', async () => {
    const link = await requestMagicLinkURL(EMAIL)
    const token = link.searchParams.get('token')
    const verify = (t) =>
      fetch(`${API}/auth/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: t }),
      })

    const first = await verify(token)
    assert(first.ok, `first verify failed: ${first.status}`)
    const second = await verify(token)
    assert(second.status >= 400, `a used magic-link token verified twice (${second.status})`)

    // And the screen must say so rather than spinning or blanking.
    const ctx = await newContext({ authed: false })
    const p = await ctx.newPage()
    await p.goto(`${APP}${link.pathname}${link.search}`, { waitUntil: 'domcontentloaded' })
    await sleep(2500)
    await shot(p, 's18-replayed-token')
    const body = await p.locator('body').innerText()
    await ctx.close()
    assert(
      /expired|invalid|again|could not|used/i.test(body),
      `replayed token gave no explanation:\n${body.slice(0, 300)}`,
    )
    return `reuse rejected with ${second.status}; UI explains it`
  }, { expectsErrors: true })

  await scenario('S19', 'a forged magic-link token is refused with an explanation', async () => {
    const ctx = await newContext({ authed: false })
    const p = await ctx.newPage()
    await p.goto(`${APP}/auth/verify?token=totally-made-up-token`, { waitUntil: 'domcontentloaded' })
    await sleep(2500)
    await shot(p, 's19-forged-token')
    const body = await p.locator('body').innerText()
    const url = p.url()
    await ctx.close()
    assert(!url.includes('/dashboard'), `a forged token reached the dashboard: ${url}`)
    assert(/expired|invalid|again|could not|used/i.test(body), `no explanation:\n${body.slice(0, 300)}`)
    return body.replace(/\s+/g, ' ').slice(0, 120)
  }, { expectsErrors: true })

  await scenario('S20', 'a production target is refused without an allowlist entry', async () => {
    await page.goto(`${APP}/projects/new`, { waitUntil: 'networkidle' })
    await sleep(600)
    await page.getByLabel('Project name').fill(`QA prod boundary ${Date.now()}`)
    await page.getByLabel('Repo source').selectOption('local_path')
    await sleep(300)
    await page.getByLabel('Local path').fill('/home/operator/samples/target-api')
    await page.getByRole('textbox', { name: 'Base URL', exact: true }).fill('https://app.discernive.com')
    await page.getByLabel('Target environment').selectOption('production')
    await sleep(500)
    await shot(page, 's20a-production-selected')

    const bodyAfter = await page.locator('body').innerText()
    // Whatever the mechanism, selecting production must not be a silent
    // no-op: either the form demands an explicit authorization, or the server
    // refuses. Accept either, and check the copy changed at all.
    for (const box of await page.locator('input[type="checkbox"]').all()) {
      await box.check({ force: true }).catch(() => {})
    }
    await sleep(400)
    const submit = page.locator('button[type="submit"]').first()
    const disabled = await submit.isDisabled()
    let serverRefused = null
    if (!disabled) {
      await submit.click()
      await sleep(2500)
      await shot(page, 's20b-production-submitted')
      serverRefused = page.url().includes('/projects/new')
    }
    assert(
      disabled || serverRefused,
      'a production target was accepted with no authorization gate and no server refusal',
    )
    assert(/production/i.test(bodyAfter), 'selecting a production target changed no on-screen copy at all')
    return disabled ? 'form keeps submit disabled' : 'server refused the production target'
  }, { expectsErrors: true })

  await scenario('S21', 'the dashboard degrades to an error with a retry when the API is dead', async () => {
    const ctx = await newContext()
    const p = await ctx.newPage()
    await p.route((u) => u.pathname.startsWith('/api/'), (r) => r.abort('connectionfailed'))
    await p.goto(`${APP}/dashboard`, { waitUntil: 'domcontentloaded' })
    await sleep(3000)
    await shot(p, 's21-api-down')
    const body = await p.locator('body').innerText()
    assert(
      /failed|could not|retry|connection/i.test(body),
      `dead API produced no error state:\n${body.slice(0, 300)}`,
    )
    // Unlike a 404, a dead connection is exactly the case where Retry is the
    // right control: the same request can succeed on the next attempt.
    const hasRetry = (await p.getByRole('button', { name: /retry/i }).count()) > 0
    await ctx.close()
    assert(hasRetry, 'error state offers no way to retry a failure that could go away on its own')
    return 'error banner with a Retry control'
  }, { expectsErrors: true })

  await scenario('S22', 'going back after a create does not create a second project', async () => {
    const name = `QA back ${Date.now()}`
    await page.goto(`${APP}/projects/new`, { waitUntil: 'networkidle' })
    await sleep(600)
    await fillNewProject(name)
    await page.locator('button[type="submit"]').first().click()
    await sleep(2500)

    await page.goBack({ waitUntil: 'domcontentloaded' })
    await sleep(1500)
    await page.goForward({ waitUntil: 'domcontentloaded' }).catch(() => {})
    await sleep(1500)
    await shot(page, 's22-back-forward')

    await gotoDashboard()
    const names = await page.locator(projectNameCell).allInnerTexts()
    const n = names.filter((x) => x.trim() === name).length
    assert(n === 1, `back/forward around a create produced ${n} projects named "${name}"`)
    return 'exactly one project after back/forward'
  })

  await scenario('S23', 'a started run can be cancelled and settles terminal', async () => {
    await gotoDashboard()
    const run = page.locator('.dashboard__row-actions button:not([disabled])').first()
    assert(await run.count(), 'no startable project on the dashboard')
    await run.click()
    await sleep(3000)
    const runUrl = page.url()
    assert(/\/runs\//.test(runUrl), `did not land on a run: ${runUrl}`)
    await shot(page, 's23a-run-live')

    // In replay mode a run can reach a terminal state before this gets here,
    // and a terminal run correctly offers no Cancel. That is not a failure —
    // report it rather than asserting a race.
    const cancel = page.getByRole('button', { name: /^cancel( run)?$/i }).first()
    if (!(await cancel.count())) {
      return `no Cancel control on ${runUrl} — the run reached a terminal state first`
    }
    await cancel.click()
    await sleep(3000)
    await shot(page, 's23b-run-cancelled')
    const body = await page.locator('body').innerText()
    assert(/cancel/i.test(body), `cancel produced no visible state change:\n${body.slice(0, 300)}`)
    return `cancelled at ${runUrl}`
  })


  // ==== Wave 4: passwordless sign-in and the tenant test mailbox ==========

  await scenario('S24', 'sign-in offers no API-key method and the route is gone', async () => {
    const ctx = await newContext({ authed: false })
    const p = await ctx.newPage()
    await p.goto(`${APP}/login`, { waitUntil: 'networkidle' })
    await sleep(600)
    await shot(p, 's24-login-no-apikey')

    const body = await p.locator('body').innerText()
    assert(!/agentdraft/i.test(body), `sign-in still offers AgentDraft:\n${body.slice(0, 400)}`)
    assert(
      !(await p.locator('input[type="password"]').count()),
      'sign-in renders a secret field: it is passwordless',
    )
    assert(/sign-in link/i.test(body), 'the magic-link path is missing from sign-in')

    // The route itself, not just the control that used to reach it.
    const status = await p.evaluate(async (base) => {
      const r = await fetch(`${base}/api/auth/agentdraft`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: 'avs_live_probe' }),
      })
      return r.status
    }, APP)
    assert(status === 404, `POST /auth/agentdraft still answers ${status}`)
    await ctx.close()
    return 'no API-key sign-in control, and the route 404s'
  })

  // A real WebAuthn ceremony, driven by a CDP virtual authenticator. Anything
  // less than this — stubbing navigator.credentials, asserting the button
  // exists — proves the page renders, not that a passkey can sign anyone in.
  async function withVirtualAuthenticator(p) {
    const client = await p.context().newCDPSession(p)
    await client.send('WebAuthn.enable')
    const { authenticatorId } = await client.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        // Both required by this product: registration asks for a resident
        // key, and login is discoverable (no email is collected).
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    })
    return { client, authenticatorId }
  }

  await scenario('S25', 'a passkey registers and then signs in on its own', async () => {
    const ctx = await newContext()
    const p = await ctx.newPage()
    await withVirtualAuthenticator(p)

    await p.goto(`${APP}/settings/passkeys`, { waitUntil: 'networkidle' })
    await sleep(800)
    assert(
      !/cannot create passkeys/i.test(await p.locator('body').innerText()),
      'the virtual authenticator was not picked up by the page',
    )

    await p.getByLabel(/name this passkey/i).fill('QA virtual key')
    await p.getByRole('button', { name: /register a passkey/i }).click()
    await sleep(2500)
    await shot(p, 's25a-passkey-registered')

    const afterRegister = await p.locator('body').innerText()
    assert(/QA virtual key/.test(afterRegister), `passkey not listed after registering:\n${afterRegister.slice(0, 400)}`)
    assert(!/no passkeys yet/i.test(afterRegister), 'list still shows the empty state')

    // Sign out, then sign back in with nothing but the passkey — no email,
    // no MailHog round trip.
    await p.getByRole('button', { name: /^sign out$/i }).first().click()
    await sleep(1200)
    await p.goto(`${APP}/login`, { waitUntil: 'networkidle' })
    await sleep(600)

    const usePasskey = p.getByRole('button', { name: /passkey/i }).first()
    assert(await usePasskey.count(), 'no passkey control on sign-in')
    await usePasskey.click()
    await sleep(3000)
    await shot(p, 's25b-passkey-signed-in')

    const url = new URL(p.url())
    assert(url.pathname !== '/login', `passkey sign-in did not leave /login: ${p.url()}`)
    const token = await p.evaluate(() => window.localStorage.getItem('tp:auth:access-token'))
    assert(token, 'passkey sign-in minted no session')
    // Sign-out above revoked the shared session; persist the passkey-minted
    // session for the remaining authed scenarios.
    await ctx.storageState({ path: storageStatePath })
    await ctx.close()
    return 'registered, signed out, signed back in with the passkey alone'
  })

  await scenario('S26', 'a removed passkey stops being offered', async () => {
    const ctx = await newContext()
    const p = await ctx.newPage()
    await withVirtualAuthenticator(p)

    await p.goto(`${APP}/settings/passkeys`, { waitUntil: 'networkidle' })
    await sleep(800)
    await p.getByLabel(/name this passkey/i).fill('QA disposable key')
    await p.getByRole('button', { name: /register a passkey/i }).click()
    await sleep(2500)
    assert(/QA disposable key/.test(await p.locator('body').innerText()), 'passkey was not registered')

    const row = p.locator('li', { hasText: 'QA disposable key' }).first()
    await row.getByRole('button', { name: /^remove$/i }).click()
    await sleep(2000)
    await shot(p, 's26-passkey-removed')

    // Asserted against the list itself, not the page text: the confirmation
    // reads "Removed QA disposable key.", so a whole-body match reports a
    // successful removal as a failure.
    const rows = await p.locator('.passkeys__list li').allInnerTexts()
    assert(
      !rows.some((row) => row.includes('QA disposable key')),
      `removed passkey still listed: ${JSON.stringify(rows)}`,
    )

    // Removing the last one is allowed on purpose: the magic link is always
    // available, so it cannot lock anyone out.
    const alerts = await p.locator('[role="alert"]').allInnerTexts()
    assert(alerts.length === 0, `removing a passkey errored: ${JSON.stringify(alerts)}`)

    // And the server agrees, so this is a real deletion rather than a list
    // that merely stopped rendering it. Scoped to this scenario's own key:
    // S25 leaves one registered to the same user on purpose, so asserting an
    // empty list here would fail on a correct product.
    const remaining = await p.evaluate(async (base) => {
      const t = window.localStorage.getItem('tp:auth:access-token')
      const r = await fetch(`${base}/api/auth/webauthn/credentials`, {
        headers: { Authorization: `Bearer ${t}` },
      })
      return r.json()
    }, APP)
    assert(Array.isArray(remaining), `credential list is not an array: ${JSON.stringify(remaining)}`)
    assert(
      !remaining.some((c) => c.name === 'QA disposable key'),
      `server still holds the removed passkey: ${JSON.stringify(remaining)}`,
    )
    await ctx.close()
    return 'registered then removed; removal of the last credential is permitted'
  })

  await scenario('S27', 'the tenant AgentDraft mailbox validates before it stores', async () => {
    const ctx = await newContext()
    const p = await ctx.newPage()
    await p.goto(`${APP}/settings/integrations`, { waitUntil: 'networkidle' })
    await sleep(800)
    await shot(p, 's27a-integrations')

    const body = await p.locator('body').innerText()
    assert(/agentdraft/i.test(body), 'the integrations screen does not mention AgentDraft')
    assert(
      /configured once|whole tenant|per project/i.test(body),
      `the screen does not say this is tenant-scoped:\n${body.slice(0, 400)}`,
    )

    // Server-side validation, exercised through the API so the assertions are
    // about the rule rather than about which control is disabled.
    const token = await p.evaluate(() => window.localStorage.getItem('tp:auth:access-token'))

    // Start from "nothing configured". The no-key rule below only holds for a
    // first save — a re-save deliberately keeps the stored key so the address
    // can be edited without re-pasting a secret the UI never shows.
    await p.evaluate(
      async ([base, tok]) => {
        await fetch(`${base}/api/integrations/agentdraft`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${tok}` },
        })
      },
      [APP, token],
    )

    const probe = async (payload) =>
      p.evaluate(
        async ([base, tok, bodyJson]) => {
          const r = await fetch(`${base}/api/integrations/agentdraft`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
            body: bodyJson,
          })
          return { status: r.status, text: (await r.text()).slice(0, 300) }
        },
        [APP, token, JSON.stringify(payload)],
      )

    const badAddress = await probe({ inbox_address: 'not-an-address', api_key: 'avs_live_x' })
    assert(badAddress.status === 400, `a malformed inbox address was accepted: ${badAddress.status}`)

    // The key travels to this URL, so http would put it on the wire in clear.
    const insecure = await probe({
      inbox_address: 'agt_qa@inbox.agentdraft.io',
      base_url: 'http://api.agentdraft.io',
      api_key: 'avs_live_x',
    })
    assert(insecure.status === 400, `a plaintext base URL was accepted: ${insecure.status}`)
    assert(/https/i.test(insecure.text), `the refusal does not say why:\n${insecure.text}`)

    // /v1 is appended by the caller; a base URL carrying it yields /v1/v1.
    const withPath = await probe({
      inbox_address: 'agt_qa@inbox.agentdraft.io',
      base_url: 'https://api.agentdraft.io/v1',
      api_key: 'avs_live_x',
    })
    assert(withPath.status === 400, `a base URL with a path was accepted: ${withPath.status}`)

    const noKey = await probe({ inbox_address: 'agt_qa@inbox.agentdraft.io' })
    assert(noKey.status === 400, `a first save with no key was accepted: ${noKey.status}`)

    // And nothing was stored by any of the refusals.
    const read = await p.evaluate(
      async ([base, tok]) => {
        const r = await fetch(`${base}/api/integrations/agentdraft`, { headers: { Authorization: `Bearer ${tok}` } })
        return { status: r.status, body: await r.json() }
      },
      [APP, token],
    )
    assert(read.status === 200, `GET /integrations/agentdraft answered ${read.status}`)
    assert(read.body.configured === false, 'a refused save still configured the tenant')
    assert(!JSON.stringify(read.body).includes('avs_live'), 'the response echoed an API key')
    await ctx.close()
    return 'four refusals, none of which stored anything'
  })

  await scenario('S28', 'a project cannot set the credentials the tenant owns', async () => {
    const ctx = await newContext()
    const p = await ctx.newPage()
    await p.goto(`${APP}/dashboard`, { waitUntil: 'networkidle' })
    const token = await p.evaluate(() => window.localStorage.getItem('tp:auth:access-token'))

    const create = async (credentials) =>
      p.evaluate(
        async ([base, tok, creds]) => {
          const r = await fetch(`${base}/api/projects`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
            body: JSON.stringify({
              name: `qa-tenant-cred-${Date.now()}`,
              repo: { url: 'https://github.com/acme/web.git' },
              base_url: 'http://target-web:7101',
              non_production_attestation: true,
              scope_preset: 'quick',
              credentials: JSON.parse(creds),
            }),
          })
          return { status: r.status, text: (await r.text()).slice(0, 400) }
        },
        [APP, token, JSON.stringify(credentials)],
      )

    for (const name of ['mailbox_api_key', 'mailbox_base_url', 'login_email']) {
      const refused = await create({ [name]: 'x' })
      assert(refused.status === 400, `${name} was accepted on a project: ${refused.status}`)
      assert(refused.text.includes(name), `the refusal does not name ${name}:\n${refused.text}`)
      assert(
        /settings/i.test(refused.text),
        `the refusal does not say where to set it instead:\n${refused.text}`,
      )
    }

    // The other half of the seam: the target product's own login shape is
    // still a per-project setting and must keep working.
    const allowed = await create({
      login_request_path: '/auth/request-link',
      login_verify_path: '/auth/verify',
      login_token_param: 'token',
    })
    assert(allowed.status === 201, `the product's own login paths were refused: ${allowed.status} ${allowed.text}`)
    await ctx.close()
    return 'three tenant-owned names refused, product-owned login paths accepted'
  })

  await scenario('S29', 'the project form reads the tenant mailbox instead of asking for it', async () => {
    const ctx = await newContext()
    const p = await ctx.newPage()
    await p.goto(`${APP}/projects/new`, { waitUntil: 'networkidle' })
    await sleep(900)

    const method = p.getByLabel(/how this product signs a test account in/i)
    await method.selectOption('magic_link')
    await sleep(1200)
    await shot(p, 's29-project-magic-link')

    const panel = p.locator('.new-project__agentdraft-guide')
    assert(await panel.count(), 'no AgentDraft panel on the passwordless method')
    const text = await panel.innerText()
    assert(
      /configured once for your whole tenant|do not set it per project/i.test(text),
      `the panel does not explain tenant scoping:\n${text}`,
    )

    // The fields that used to collect the account must be gone, or the
    // duplication this feature removes comes straight back — and the API
    // would refuse the save anyway.
    const body = await p.locator('body').innerText()
    for (const label of ['Test account email', 'AgentDraft API key', 'AgentDraft API base URL']) {
      assert(!body.includes(label), `the project form still collects "${label}"`)
    }
    // The product's own login shape stays.
    assert(/link request path/i.test(body), 'the product-specific login paths are missing')
    await ctx.close()
    return 'account fields gone, tenant status shown, login paths kept'
  })

  await scenario('S30', 'an existing project can be edited and its changes persist', async () => {
    const ctx = await newContext()
    const p = await ctx.newPage()
    await p.goto(`${APP}/dashboard`, { waitUntil: 'networkidle' })
    await p.waitForSelector(bodyRow, { timeout: 15_000 })
    await sleep(600)

    const edit = p.getByRole('link', { name: /^edit$/i }).first()
    assert(await edit.count(), 'the dashboard offers no way to edit a project')
    await edit.click()
    await p.waitForLoadState('networkidle')
    await sleep(1200)
    await shot(p, 's30a-edit-loaded')

    const url = new URL(p.url())
    assert(/\/projects\/.+\/edit$/.test(url.pathname), `Edit did not open the edit screen: ${p.url()}`)

    const nameField = p.getByLabel(/project name/i)
    const original = await nameField.inputValue()
    assert(original.length > 0, 'the edit screen did not load the existing project')

    const renamed = `${original.replace(/ \(qa \d+\)$/, '')} (qa ${Date.now() % 100000})`
    await nameField.fill(renamed)
    await p.getByRole('button', { name: /save project/i }).click()
    await sleep(2500)
    await shot(p, 's30b-edit-saved')

    // Persisted, not just echoed: read it back from a fresh dashboard load.
    await p.goto(`${APP}/dashboard`, { waitUntil: 'networkidle' })
    await sleep(1200)
    const listed = await p.locator('body').innerText()
    assert(listed.includes(renamed), `the edited name is not on the dashboard:\n${listed.slice(0, 400)}`)
    await ctx.close()
    return `renamed to "${renamed}" and persisted`
  })

  await scenario('S31', 'the account-wide GitHub token validates before it stores', async () => {
    const ctx = await newContext()
    const p = await ctx.newPage()
    await p.goto(`${APP}/settings/integrations`, { waitUntil: 'networkidle' })
    await sleep(800)
    await shot(p, 's31a-github-token')

    const body = await p.locator('body').innerText()
    assert(
      /GitHub access token/i.test(body),
      `the integrations screen has no GitHub token card:\n${body.slice(0, 400)}`,
    )
    // The whole point of the card, and the thing the operator asked for: one
    // token, used by every project that does not carry its own.
    assert(
      /unless you give that project a token of its own/i.test(body),
      `the screen does not say a project may override it:\n${body.slice(0, 600)}`,
    )

    const token = await p.evaluate(() => window.localStorage.getItem('tp:auth:access-token'))

    const read = async () =>
      p.evaluate(
        async ([base, tok]) => {
          const r = await fetch(`${base}/api/integrations/github-pat`, {
            headers: { Authorization: `Bearer ${tok}` },
          })
          return { status: r.status, body: await r.json() }
        },
        [APP, token],
      )

    const probe = async (payload) =>
      p.evaluate(
        async ([base, tok, bodyJson]) => {
          const r = await fetch(`${base}/api/integrations/github-pat`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
            body: bodyJson,
          })
          return { status: r.status, text: (await r.text()).slice(0, 400) }
        },
        [APP, token, JSON.stringify(payload)],
      )

    // Captured rather than reset. Deleting first would assert against a
    // known-empty account, but it would also destroy a token that other
    // scenarios — and, on a shared stack, a real operator — rely on. What
    // this scenario is actually about is that a refusal changes nothing,
    // and that holds whether or not a token is already stored.
    const before = await read()
    assert(before.status === 200, `GET /integrations/github-pat answered ${before.status}`)

    const empty = await probe({ token: '' })
    assert(empty.status === 400, `an empty token was accepted: ${empty.status}`)

    // A classic token carries every permission its owner holds on every
    // repository they can see, and this control plane clones with it.
    const classic = await probe({ token: 'ghp_000000000000000000000000000000000000' })
    assert(classic.status === 400, `a classic token was accepted: ${classic.status}`)
    assert(
      /github_pat_/i.test(classic.text),
      `the refusal does not say which token shape is wanted:\n${classic.text}`,
    )

    // Well-formed, but not a real token: GitHub rejects it, and the refusal
    // has to arrive here rather than at the first run of every project.
    const bogus = await probe({ token: `github_pat_11QAQAQA0${'A'.repeat(50)}` })
    assert(bogus.status >= 400, `an unverifiable token was accepted: ${bogus.status}`)

    const after = await read()
    assert(after.status === 200, `GET /integrations/github-pat answered ${after.status}`)
    assert(
      JSON.stringify(after.body) === JSON.stringify(before.body),
      `a refused save changed the stored token:\n  before ${JSON.stringify(before.body)}\n  after  ${JSON.stringify(after.body)}`,
    )
    assert(!JSON.stringify(after.body).includes('github_pat_'), 'the response echoed a token')
    await ctx.close()
    return `three refusals, none of which changed the stored state (configured=${after.body.configured})`
  })

  await scenario('S32', 'the project form inherits the account GitHub token instead of asking again', async () => {
    const ctx = await newContext()
    const p = await ctx.newPage()
    await p.goto(`${APP}/dashboard`, { waitUntil: 'networkidle' })
    const token = await p.evaluate(() => window.localStorage.getItem('tp:auth:access-token'))

    // Whether this account has a token decides which of the two states the
    // form must be in, so the assertion follows the state rather than
    // assuming one — a stack with no live GitHub token still proves the
    // other half of the rule.
    const account = await p.evaluate(
      async ([base, tok]) => {
        const r = await fetch(`${base}/api/integrations/github-pat`, {
          headers: { Authorization: `Bearer ${tok}` },
        })
        return r.json()
      },
      [APP, token],
    )

    await p.goto(`${APP}/projects/new`, { waitUntil: 'networkidle' })
    await sleep(900)
    await p.getByLabel(/repo source/i).selectOption('github_pat')
    await sleep(900)
    await shot(p, 's32-project-github-token')

    const body = await p.locator('body').innerText()
    if (account.has_token === true) {
      assert(
        /Using your account's GitHub token/i.test(body),
        `the form does not say it will inherit the account token:\n${body.slice(0, 600)}`,
      )
      // The override has to be reachable, or "the account token" becomes a
      // ceiling rather than a default.
      assert(
        /Use a different token for this project/i.test(body),
        `the form offers no per-project override:\n${body.slice(0, 600)}`,
      )
      await ctx.close()
      return 'account token inherited, with the override offered'
    }

    assert(
      /Fine-grained personal access token/i.test(body),
      `with no account token the form must still ask for one:\n${body.slice(0, 600)}`,
    )
    assert(
      !/Using your account's GitHub token/i.test(body),
      'the form claims to inherit a token the account does not have',
    )
    await ctx.close()
    return 'no account token, so the form still asks for one'
  })

  await context.close()
  await browser.close()

  const passed = results.filter((r) => r.status === 'pass').length
  const failed = results.filter((r) => r.status === 'FAIL')
  const report = {
    app: APP,
    email: EMAIL,
    scenarios: results,
    passed,
    failed: failed.length,
    consoleErrors,
    pageErrors,
    networkFailures,
    handledHttpErrors,
  }
  await writeFile(path.join(OUT, 'qa-report.json'), JSON.stringify(report, null, 2))

  console.log(`\n--- ${passed} passed, ${failed.length} failed`)
  console.log(
    `console errors: ${consoleErrors.length}, page errors: ${pageErrors.length}, ` +
      `network failures: ${networkFailures.length}`,
  )
  // Informational: not a failure, but worth reading — a 4xx nobody expected
  // usually means a screen is asking for something it should not.
  if (handledHttpErrors.length) {
    const byURL = new Map()
    for (const entry of handledHttpErrors) {
      const key = (entry.url ?? '?').replace(/[0-9a-f]{8,}|run_[A-Za-z0-9]+|proj_[A-Za-z0-9]+/g, '<id>')
      byURL.set(key, (byURL.get(key) ?? 0) + 1)
    }
    console.log(`handled HTTP errors (not failures): ${handledHttpErrors.length}`)
    for (const [url, count] of byURL) console.log(`  ${count}x ${url}`)
  }
  for (const entry of consoleErrors.slice(0, 10)) console.log(`  console: ${entry.text}`)
  for (const entry of pageErrors.slice(0, 10)) console.log(`  page: ${entry}`)
  for (const entry of networkFailures.slice(0, 10)) console.log(`  network: ${JSON.stringify(entry)}`)
  console.log(`\nevidence: ${OUT}`)

  if (failed.length || consoleErrors.length || pageErrors.length || networkFailures.length) {
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
