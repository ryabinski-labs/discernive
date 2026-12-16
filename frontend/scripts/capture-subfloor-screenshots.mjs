#!/usr/bin/env node
// Captures the committed docs/screenshots/*.png for ui-subfloor-evidence:
//   1. The Report screen at a sub-floor (~60%) recall estimate, at 1440px
//      and 390px — proving ScoreSurface.vue's UX-8 "low-confidence map"
//      badge (ScoreSurface.vue:144,176-178) actually renders in the same
//      visual block as the score, not just in its unit tests.
//   2. The Capability map showing a blocked capability and a soft-removed
//      (excluded) one side by side with distinct labels/reasons.
//
// Drives the REAL ReportPage.vue / CapabilityMapPage.vue components (no
// re-implementation) via the dev-only routes in
// src/router/routes/_fixture-subfloor.ts, with every /api/* call answered
// from the committed fixtures in src/fixtures/ — no backend required. Run
// from the frontend/ directory:
//
//   node scripts/capture-subfloor-screenshots.mjs
//
// Binds the dev server to a port in this task's assigned range
// (27824-27839) rather than the project default (22912), since other tasks'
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

const PORT = Number(process.env.CAPTURE_PORT) || 27826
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

/** Wires one page's /api/* traffic to the fixture data needed for the given
 *  screen — an unmatched path fails loudly (404 with a labelled body)
 *  rather than silently falling through to a real network request. */
async function mockApi(page, handlers) {
  // Matched as a predicate over the parsed URL, not a glob string — a glob
  // like '**/api/**' also matches Vite's own dev-server module requests
  // (e.g. /src/api/index.ts, which legitimately contains an "/api/"
  // segment), 404-ing the app's own source and breaking the dynamic
  // import before it ever reaches the router.
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    async (route) => {
      const url = new URL(route.request().url())
      const body = handlers[url.pathname]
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

async function captureReport(browser) {
  const reportFixture = await loadFixture('report-low-recall.json')
  const runId = 'fixture-run-low-recall'

  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } })
    await mockApi(page, { [`/api/runs/${runId}/report`]: reportFixture })
    await page.goto(`${BASE_URL}/__fixtures/report-low-recall/${runId}`, { waitUntil: 'networkidle' })
    await page.waitForSelector('.score-surface__low-confidence-badge', { timeout: 10_000 })
    const file = path.join(screenshotsDir, `report-low-recall-${width}.png`)
    await page.screenshot({ path: file, fullPage: true })
    console.log(`wrote ${file}`)
    await page.close()
  }
}

async function captureCapabilityMap(browser) {
  const fixture = await loadFixture('capability-map-blocked-vs-excluded.json')
  const projectId = 'fixture-project-1'

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await mockApi(page, {
    [`/api/projects/${projectId}`]: fixture.project,
    [`/api/projects/${projectId}/capabilities`]: fixture.map,
    [`/api/projects/${projectId}/runs`]: fixture.runs,
    [`/api/runs/fixture-run-1/report`]: fixture.report,
  })
  await page.goto(`${BASE_URL}/__fixtures/capability-map-blocked-vs-excluded/${projectId}`, {
    waitUntil: 'networkidle',
  })
  await page.waitForSelector('.capmap__blocked-tag', { timeout: 10_000 })
  await page.waitForSelector('.capmap__removed-tag', { timeout: 10_000 })
  const file = path.join(screenshotsDir, 'capability-map-blocked-vs-excluded-1440.png')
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
      await captureReport(browser)
      await captureCapabilityMap(browser)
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
