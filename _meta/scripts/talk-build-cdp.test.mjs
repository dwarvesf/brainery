// Tests for talk-build.mjs persistent CDP rendering, fallback to per-slide
// headless print, multi-page fatal handling, and parallel rasterize pool.
// Run: node --test _meta/scripts/talk-build-cdp.test.mjs

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { rasterizeConcurrency, runPool } from './talk-build.mjs'

const SCRIPTS = dirname(fileURLToPath(import.meta.url))
const BUILD = join(SCRIPTS, 'talk-build.mjs')
const TEMPLATE = join(SCRIPTS, '..', 'talk-template')

const has = (bin) => spawnSync('sh', ['-c', `command -v ${bin}`], { stdio: 'ignore' }).status === 0
const baseMissing = ['pdftoppm', 'pdfinfo', 'cwebp'].filter((b) => !has(b))
if (!has('pdfunite') && !has('qpdf')) baseMissing.push('pdfunite or qpdf')
if (!has('magick') && !has('sips')) baseMissing.push('magick or sips')
const skipBase = baseMissing.length ? `missing: ${baseMissing.join(', ')}` : false

function findBrowser() {
  const candidates = [
    process.env.TALK_CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter(Boolean)
  for (const c of candidates) if (existsSync(c)) return c
  for (const b of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
    const r = spawnSync('sh', ['-c', `command -v ${b}`], { encoding: 'utf8' })
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim()
  }
  return null
}

const skipBrowser = skipBase || (!findBrowser() ? 'no Chromium browser installed' : false)

function makePdf(pages, w = 1600, h = 900) {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${i + 3} 0 R`).join(' ')}] /Count ${pages} >>`]
  for (let i = 0; i < pages; i++) objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] >>`)
  let out = '%PDF-1.4\n'
  const offs = objs.map((o, i) => {
    const at = out.length
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
    return at
  })
  const xref = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

function imageHeader(path) {
  const b = readFileSync(path)
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { type: 'png', w: b.readUInt32BE(16), h: b.readUInt32BE(20) }
  if (b.length > 30 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    const chunk = b.toString('latin1', 12, 16)
    if (chunk === 'VP8 ') return { type: 'webp', w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff }
    if (chunk === 'VP8L') {
      const v = b.readUInt32LE(21)
      return { type: 'webp', w: (v & 0x3fff) + 1, h: ((v >> 14) & 0x3fff) + 1 }
    }
    if (chunk === 'VP8X') return { type: 'webp', w: b.readUIntLE(24, 3) + 1, h: b.readUIntLE(27, 3) + 1 }
  }
  return null
}

function makeFakeChrome(dir, mode) {
  const script = join(dir, `fake-chrome-${mode}.mjs`)
  const pdfHex = makePdf(1).toString('hex')
  writeFileSync(script, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args.some((a) => a.startsWith('--remote-debugging-port='))) {
  if (${JSON.stringify(mode)} === 'bad-endpoint') {
    process.stderr.write('DevTools listening on ws://127.0.0.1:1/devtools/browser/fake\\n')
  }
  process.exit(1)
}
const outArg = args.find((a) => a.startsWith('--print-to-pdf='))
if (outArg) {
  writeFileSync(outArg.slice('--print-to-pdf='.length), Buffer.from('${pdfHex}', 'hex'))
  process.exit(0)
}
process.exit(1)
`)
  chmodSync(script, 0o755)
  return script
}

function createTemplateDeck(root, name, count) {
  const deckSrc = join(root, 'assets', name, 'deck-src')
  mkdirSync(deckSrc, { recursive: true })
  copyFileSync(join(TEMPLATE, 'theme.css'), join(deckSrc, 'theme.css'))
  const sampleSlides = readdirSync(TEMPLATE).filter((f) => /^slide-\d+-.*\.html$/.test(f)).sort()
  for (let i = 0; i < count; i++) {
    const src = sampleSlides[i % sampleSlides.length]
    copyFileSync(join(TEMPLATE, src), join(deckSrc, `slide-${String(i + 1).padStart(2, '0')}.html`))
  }
  const md = join(root, `${name}.md`)
  writeFileSync(md, `---\ntitle: CDP test deck\ndescription: A deck used to verify persistent CDP rendering.\nauthors:\n  - no-such-speaker\nlayout: talk\ntalk:\n  deck: assets/${name}/deck.pdf\n---\n\nIntro.\n`)
  return { md, assetDir: join(root, 'assets', name) }
}

test('rasterizeConcurrency bounds workers cleanly', () => {
  assert.equal(rasterizeConcurrency(0, 14), 0)
  assert.equal(rasterizeConcurrency(1, 14), 1)
  assert.equal(rasterizeConcurrency(2, 14), 2)
  assert.equal(rasterizeConcurrency(6, 14), 6)
  assert.equal(rasterizeConcurrency(20, 14), 8)
  assert.equal(rasterizeConcurrency(20, 1), 2)
  assert.equal(rasterizeConcurrency(20, 4), 4)
})

test('runPool enforces concurrency limit, preserves order, and stops on error', async () => {
  let active = 0
  let maxActive = 0
  const out = await runPool([50, 10, 40, 5, 30, 15], 3, async (delay, idx) => {
    active++
    maxActive = Math.max(maxActive, active)
    await new Promise((r) => setTimeout(r, delay))
    active--
    return `${idx}:${delay}`
  })
  assert.ok(maxActive <= 3, `expected maxActive <= 3, got ${maxActive}`)
  assert.ok(maxActive >= 2, `expected parallel execution, got maxActive=${maxActive}`)
  assert.deepEqual(out, ['0:50', '1:10', '2:40', '3:5', '4:30', '5:15'])
  assert.deepEqual(await runPool([], 4, async () => 1), [])

  const started = []
  await assert.rejects(
    runPool([0, 1, 2, 3, 4], 2, async (item) => {
      started.push(item)
      await new Promise((r) => setTimeout(r, 15))
      if (item === 1) throw new Error('boom')
      return item
    }),
    /boom/,
  )
  assert.ok(!started.includes(4), `pool should stop claiming items after error, started=${started}`)
})

test('CDP end-to-end build renders 6 template slides with exact dimensions and ordered output', { skip: skipBrowser }, () => {
  const root = mkdtempSync(join(tmpdir(), 'tb-cdp-e2e-'))
  try {
    const { md, assetDir } = createTemplateDeck(root, 'cdp-deck', 6)
    const r = spawnSync(process.execPath, [BUILD, md], { encoding: 'utf8' })
    assert.ok(r.status === 0 || r.status === 1, `talk-build died (${r.status}): ${r.stderr}`)
    assert.doesNotMatch(r.stdout, /warning: CDP session unavailable/, r.stdout)
    const info = spawnSync('pdfinfo', [join(assetDir, 'deck.pdf')], { encoding: 'utf8' }).stdout
    assert.match(info, /^Pages:\s+6$/m, info)
    assert.match(info, /^Page size:\s+1200 x 675(\.\d+)? pts/m, info)

    const slideLines = r.stdout.split('\n').filter((l) => /^slides\/slide-\d+\.webp\s/.test(l))
    assert.equal(slideLines.length, 6, r.stdout)
    for (let i = 1; i <= 6; i++) {
      const nn = String(i).padStart(2, '0')
      assert.match(slideLines[i - 1], new RegExp(`^slides/slide-${nn}\\.webp\\s+3200x1800 16:9\\s+`), slideLines[i - 1])
      const slidePath = join(assetDir, 'slides', `slide-${nn}.webp`)
      const dim = imageHeader(slidePath)
      assert.deepEqual(dim, { type: 'webp', w: 3200, h: 1800 })
      assert.ok(statSync(slidePath).size <= 500 * 1024, `${slidePath} exceeded 500 KB`)
    }
    const og = join(assetDir, 'og.png')
    assert.deepEqual(imageHeader(og), { type: 'png', w: 1200, h: 630 })
    assert.ok(statSync(og).size <= 300 * 1024)
    assert.match(readFileSync(md, 'utf8'), /^  ratio: "16:9"$/m)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

for (const mode of ['startup-exit', 'bad-endpoint']) {
  test(`negative control: CDP ${mode} falls back cleanly to per-slide headless print`, { skip: skipBase }, () => {
    const root = mkdtempSync(join(tmpdir(), `tb-fallback-${mode}-`))
    try {
      const fakeChrome = makeFakeChrome(root, mode)
      const { md, assetDir } = createTemplateDeck(root, 'fallback-deck', 3)
      const r = spawnSync(process.execPath, [BUILD, md], {
        encoding: 'utf8',
        env: { ...process.env, TALK_CHROME: fakeChrome },
      })
      assert.ok(r.status === 0 || r.status === 1, `talk-build died (${r.status}): ${r.stderr}`)
      assert.match(r.stdout, /warning: CDP session unavailable/, r.stdout)
      const info = spawnSync('pdfinfo', [join(assetDir, 'deck.pdf')], { encoding: 'utf8' }).stdout
      assert.match(info, /^Pages:\s+3$/m, info)
      for (let i = 1; i <= 3; i++) {
        const slidePath = join(assetDir, 'slides', `slide-0${i}.webp`)
        assert.deepEqual(imageHeader(slidePath), { type: 'webp', w: 3200, h: 1800 })
      }
      assert.deepEqual(imageHeader(join(assetDir, 'og.png')), { type: 'png', w: 1200, h: 630 })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}

test('multi-page HTML slide fails fast with exit 2 and does not fall back', { skip: skipBrowser }, () => {
  const root = mkdtempSync(join(tmpdir(), 'tb-multipage-'))
  try {
    const name = 'overflow-deck'
    const deckSrc = join(root, 'assets', name, 'deck-src')
    mkdirSync(deckSrc, { recursive: true })
    writeFileSync(join(deckSrc, 'slide-01.html'), '<!doctype html><html><head><style>@page { size: 1600px 900px; margin: 0 } body { margin: 0 } .p { height: 900px; break-after: page; }</style></head><body><div class="p">Page 1</div><div class="p">Page 2</div></body></html>')
    const md = join(root, `${name}.md`)
    writeFileSync(md, `---\ntitle: Overflow deck\ndescription: Two-page slide.\nlayout: talk\ntalk:\n  deck: assets/${name}/deck.pdf\n---\n\nIntro.\n`)
    const r = spawnSync(process.execPath, [BUILD, md], { encoding: 'utf8' })
    assert.equal(r.status, 2, `expected exit 2, got ${r.status}: ${r.stdout} ${r.stderr}`)
    assert.match(r.stderr, /printed to 2 pages/, r.stderr)
    assert.doesNotMatch(r.stdout, /falling back to per-slide headless print/, r.stdout)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('parallel rasterize builds an 8-slide deck that passes post-check T1 to T8', { skip: skipBase }, () => {
  const root = mkdtempSync(join(tmpdir(), 'tb-raster-8-'))
  try {
    const name = 'parallel-talk'
    const dir = join(root, `${name}-root`)
    const assetDir = join(dir, 'assets', name)
    mkdirSync(assetDir, { recursive: true })
    writeFileSync(join(assetDir, 'deck.pdf'), makePdf(8))
    const notes = 'This note explains the slide in plain words, with one number and the reason it matters to the reader here.'
    const slideMd = (n, last) => {
      const base = `![Slide ${n} explains one clear idea from the deck](assets/${name}/slides/slide-0${n}.webp)`
      return n === 1 || last ? base : `${base}\n\n${notes}`
    }
    const md = join(dir, `${name}.md`)
    writeFileSync(md, `---\ntitle: Parallel rasterize talk\ndescription: Verifies parallel rasterize passes talk checks.\ndate: 2026-11-03\nlayout: talk\nimage: /content/${name}-root/assets/${name}/og.png\ntalk:\n  deck: assets/${name}/deck.pdf\n---\n\nIntro.\n\n## First part\n\n${[1, 2, 3, 4].map((n) => slideMd(n, false)).join('\n\n')}\n\n## Second part\n\n${[5, 6, 7, 8].map((n) => slideMd(n, n === 8)).join('\n\n')}\n\n---\n\nOutro.\n`)
    const r = spawnSync(process.execPath, [BUILD, md, '--from', 'pdf'], { encoding: 'utf8' })
    assert.equal(r.status, 0, `expected exit 0, got ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`)
    assert.match(r.stdout, /T1 to T8 PASS/, r.stdout)
    const slideLines = r.stdout.split('\n').filter((l) => /^slides\/slide-\d+\.webp\s/.test(l))
    assert.equal(slideLines.length, 8, r.stdout)
    for (let i = 1; i <= 8; i++) {
      assert.match(slideLines[i - 1], new RegExp(`^slides/slide-0${i}\\.webp\\s+3200x1800 16:9\\s+`), slideLines[i - 1])
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
