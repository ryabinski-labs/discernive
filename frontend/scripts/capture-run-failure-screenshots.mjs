#!/usr/bin/env node
// Captures the committed docs/screenshots/*.png for ui-run-failure-reason:
//   1. LiveRunPage.vue at its terminal `failed` state, 1440px — proving the
//      failure_reason banner (LiveRunPage.vue's ErrorBanner right under the
//      status header) and the phase timeline the run reached (comprehension/
//      provisioning/recall completed, testing partway) both actually render,
//      not just pass in a unit test.
//   2. DashboardPage.vue's run history for a project with a completed, a
//      running and a failed run side by side, 1440px — proving the failed
//      row's status is visually distinct (StatusDot's red diamond vs.
//      running's pulsing accent circle and completed's green circle) with
//      its reason attached.
//
// Drives the REAL LiveRunPage.vue / DashboardPage.vue components (no
// re-implementation) via the dev-only routes in
// src/router/routes/_fixture-run-failure.ts, with every /api/* call
// answered from the committed fixtures in src/fixtures/ — no backend
// required. Run from the frontend/ directory:
//
//   node scripts/capture-run-failure-screenshots.mjs
//
// Binds the dev server to a port in this task's assigned range
// (26848-26863) rather than the project default, since other tasks'
// stacks may be running on this same machine concurrently.

import { spawn } from 'node:child_process'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { chromium } from 'playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const frontendRoot = path.resolve(__dirname, '..')
const repoRoot = path.resolve(frontendRoot, '..')
const screenshotsDir = path.join(repoRoot, 'docs', 'screenshots')

const PORT = Number(process.env.CAPTURE_PORT) || 26852
const BASE_URL = `http://127.0.0.1:${PORT}`

async function loadFixture(name) {
  const raw = await readFile(path.join(frontendRoot, 'src', 'fixtures', name), 'utf8')
  return JSON.parse(raw)
}

async function waitForServer(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok || res.status === 404) return
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`dev server at ${url} did not become ready within ${timeoutMs}ms`)
}

function startDevServer() {
  const child = spawn(
    process.execPath,
    [
      path.join(frontendRoot, 'node_modules', 'vite', 'bin', 'vite.js'),
      '--port',
      String(PORT),
      '--strictPort',
    ],
    {
      cwd: frontendRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, VITE_PORT: String(PORT) },
    },
  )
  child.stdout.on('data', () => {})
  child.stderr.on('data', () => {})
  return child
}

/** One complete SSE frame for a RunActivityEvent — same shape
 *  writeSSEEvent (backend/internal/routes/runs.go) emits: an "id:" line,
 *  a named "event:" line, and a single-line JSON "data:" field. */
function sseFrame(e) {
  const data = JSON.stringify({
    seq: e.seq,
    event_type: e.event_type,
    phase: e.phase,
    message: e.message,
    timestamp: e.timestamp ?? '2026-08-07T14:05:00.000Z',
  })
  return `id: ${e.seq}\nevent: ${e.event_type}\ndata: ${data}\n\n`
}

/** Wires one page's /api/* traffic: JSON handlers answer with a parsed
 *  body, and the one SSE handler (keyed 'events') answers as a real
 *  text/event-stream response that replays its frames and then stays open
 *  (mirroring handleRunEvents, which never closes a terminal run's stream
 *  itself — see LiveRunPage.vue's onConnectionChange fix, which is what
 *  stops this from needing to close on its own for the screenshot to be
 *  stable). An unmatched path fails loudly rather than silently falling
 *  through to a real network request. */
async function mockApi(page, { json = {}, events } = {}) {
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const url = new URL(route.request().url())
      if (events && url.pathname.endsWith('/events')) {
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: events.map(sseFrame).join(''),
        })
        return
      }
      const body = json[url.pathname]
      if (body === undefined) {
        await route.fulfill({
          status: 404,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'unmocked', message: `no fixture for ${url.pathname}` } }),
        })
        return
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    },
  )
}

async function captureLiveRunFailed(browser) {
  const fixture = await loadFixture('live-run-failed.json')
  const runId = fixture.run.run_id

  const page = await browser.newPage({ viewport: { width: 1440, height: 1400 } })
  await mockApi(page, {
    json: {
      [`/api/runs/${runId}`]: fixture.run,
      [`/api/projects/${fixture.run.project_id}/capabilities`]: fixture.capabilities,
    },
    events: fixture.events,
  })
  await page.goto(`${BASE_URL}/__fixtures/live-run-failed/${runId}`, { waitUntil: 'networkidle' })
  await page.waitForSelector('.status-dot--failed', { timeout: 10_000 })
  await page.waitForSelector('.error-banner', { timeout: 10_000 })
  const file = path.join(screenshotsDir, 'live-run-failed-1440.png')
  await page.screenshot({ path: file, fullPage: true })
  console.log(`wrote ${file}`)
  await page.close()
}

async function captureDashboardFailedRun(browser) {
  const fixture = await loadFixture('dashboard-failed-run.json')
  const projectId = fixture.project.project_id
  const failedRun = fixture.runs.find((r) => r.status === 'failed')
  const completedRun = fixture.runs.find((r) => r.status === 'completed')

  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } })
  await mockApi(page, {
    json: {
      '/api/projects': [fixture.project],
      [`/api/projects/${projectId}/runs`]: fixture.runs,
      [`/api/runs/${completedRun.run_id}/report`]: fixture.report,
    },
  })
  await page.goto(`${BASE_URL}/__fixtures/dashboard-failed-run`, { waitUntil: 'networkidle' })
  await page.waitForSelector('.app-table__row:not(.app-table__row--head)', { timeout: 10_000 })
  await page.click('.app-table__row:not(.app-table__row--head)')
  await page.waitForSelector('.dashboard__run-row', { timeout: 10_000 })
  await page.waitForSelector('.status-dot--failed', { timeout: 10_000 })
  await page.waitForFunction(
    (reason) => document.body.textContent?.includes(reason),
    failedRun.failure_reason,
    { timeout: 10_000 },
  )
  const file = path.join(screenshotsDir, 'dashboard-failed-run-1440.png')
  await page.screenshot({ path: file, fullPage: true })
  console.log(`wrote ${file}`)
  await page.close()
}

async function main() {
  await mkdir(screenshotsDir, { recursive: true })
  const server = startDevServer()
  try {
    await waitForServer(BASE_URL)
    const browser = await chromium.launch()
    try {
      await captureLiveRunFailed(browser)
      await captureDashboardFailedRun(browser)
    } finally {
      await browser.close()
    }
  } finally {
    server.kill()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
