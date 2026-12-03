// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * Functional check of the march page in Playwright's Chromium: every
 * plan loads, assembles and draws, and the page reports a result.
 * Timings here come from a software rasterizer and mean nothing about a
 * device; the device runs are `spike.py page --serve`.
 *
 *   node scripts/volume-spike/headless.mjs scripts/volume-spike/out/page
 */
import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { chromium } = require('playwright')
const root = resolve(process.argv[2])
const layouts = JSON.parse(readFileSync(join(root, 'layout.json'), 'utf8'))
const TYPES = { '.html': 'text/html', '.json': 'application/json', '.png': 'image/png', '.mp4': 'video/mp4',
  '.webm': 'video/webm' }

const server = createServer((req, res) => {
  // Only files inside the page folder: a path that resolves outside it
  // (`..`, encoded or not) is a 404.
  let file
  try {
    file = resolve(root, '.' + decodeURIComponent(new URL(req.url, 'http://x').pathname))
  } catch {
    res.writeHead(400).end()
    return
  }
  if (file !== root && !file.startsWith(root + sep)) {
    res.writeHead(404).end()
    return
  }
  // Read before the head is written, so a directory or a vanished file
  // is a 404 rather than a second head on a sent response.
  let body
  try {
    if (!statSync(file).isFile()) throw new Error('not a file')
    body = readFileSync(file)
  } catch {
    res.writeHead(404).end()
    return
  }
  res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' })
  res.end(body)
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const port = server.address().port

// A Playwright the repo pins may expect a browser build other than the
// one installed; an explicit CHROMIUM path (or the cloud image's) wins.
const executablePath = process.env.CHROMIUM || (existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined)
const browser = await chromium.launch({ executablePath, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] })
const page = await browser.newPage({ viewport: { width: 640, height: 400 } })
const out = {}
let failed = false
for (const plan of Object.keys(layouts)) {
  await page.goto(`http://127.0.0.1:${port}/march.html?plan=${plan}&src=png&steps=32,64&seconds=1`)
  await page.waitForFunction(() => window.__marchResult !== null, null, { timeout: 180_000 })
  const r = await page.evaluate(() => window.__marchResult)
  await page.screenshot({ path: join(root, `headless_${plan}.png`) })
  out[plan] = r
  if (r.errors.length) failed = true
  console.log(`${plan}: ${r.errors.length ? 'ERROR ' + r.errors.join('; ') : 'ok'}  ` +
    r.steps.map(s => `steps ${s.steps}: ${s.intervalMedianMs?.toFixed(0)} ms/frame`).join(', ') +
    `  (${r.renderer}, MAX_TEXTURE_SIZE ${r.maxTexture})`)
}
// The video path (upload per presented frame, header reads, two-frame
// assembly, seeks) through a VP9 copy, since this Chromium has no HEVC
// decoder (it plays the 4K control's H.264, which goes the same way for
// a like-for-like check). The copy is a second lossy generation; the
// header blocks are what has to survive it.
for (const plan of Object.keys(layouts)) {
  const webm = layouts[plan].video.replace(/\.mp4$/, '.webm')
  try { statSync(join(root, webm)) } catch { continue }
  // Software VP9 cannot decode 8192x4096 at 30 fps, so an 8K plan
  // plays at a sixteenth of real time (Chromium's floor): long enough to
  // assemble several timesteps from every frame, too slow to time seeks
  // (owed on devices).
  const slow = layouts[plan].frame.width > 4096
  const q = slow ? 'steps=8&seconds=45&seek=0&rate=0.0625' : 'steps=32&seconds=4&seek=1'
  await page.goto(`http://127.0.0.1:${port}/march.html?plan=${plan}&src=video&copy=webm&${q}`)
  await page.waitForFunction(() => window.__marchResult !== null, null, { timeout: 180_000 })
  const r = await page.evaluate(() => window.__marchResult)
  out[`${plan}_video`] = r
  const v = r.video || {}
  // A video path that assembled nothing, misread a header or lost a seek
  // is broken even when the page threw nothing.
  const broken = []
  if (!v.steps) broken.push('no timestep assembled')
  if (v.badHeader) broken.push(`${v.badHeader} bad headers`)
  if (v.seekTimeouts) broken.push(`${v.seekTimeouts} seek timeouts`)
  if (r.errors.length || broken.length) failed = true
  r.errors.push(...broken)
  console.log(`${plan} video (${webm}): ${r.errors.length ? 'ERROR ' + r.errors.join('; ') : 'ok'}  presented ${v.presented}, ` +
    `timesteps ${v.steps}, dropped timesteps ${v.dropped}, skipped timesteps ${v.skipped}, bad headers ${v.badHeader}, ` +
    `dropped frames ${v.droppedByMetadata}, ` +
    `seeks ${JSON.stringify((v.seekMs || []).map(Math.round))}, seek timeouts ${v.seekTimeouts ?? 0}`)
}
writeFileSync(join(root, 'headless.json'), JSON.stringify(out, null, 1))
await browser.close()
server.close()
process.exit(failed ? 1 : 0)
