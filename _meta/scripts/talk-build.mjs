#!/usr/bin/env node
// talk-build.mjs: build the slide files of a `layout: talk` post.
// Usage: node _meta/scripts/talk-build.mjs <post.md> [--from html|pdf]
//        node _meta/scripts/talk-build.mjs --init <post.md> [--speaker <handle>]
//
// --init copies the house deck theme (_meta/talk-template/: theme.css and the
// example layouts) into assets/<slug>/deck-src/ to start a deck. The theme is
// optional; a deck exported from any tool needs no deck-src at all. With
// --speaker, slide 2 is the speaker profile, read from
// _meta/talk-template/speakers/<handle>.json at every render, so one edit to
// that file updates the profile in every deck on its next build. The photo is
// the vault file the data file names (never hotlinked), and the render reads
// the live memo note count when the contributor page answers within seconds.
//
// The talk lives in <post-dir>/assets/<slug>/ (the slug is the note's file name):
//   deck-src/*.html   optional source, one HTML file per slide, sorted by name
//   deck.pdf          the downloadable deck, one page per slide
//   slides/slide-NN.webp, og.png   written by this script
//
// From HTML (the default when deck-src/ holds .html files): print every slide to
// a one-page PDF with headless Chrome, join the pages into deck.pdf, then go on
// as from a PDF. Each slide sets its page size, `@page { size: 1600px 900px;
// margin: 0 }` for 16:9. When deck-src has no fonts.css, the template's copy
// (the memo faces) is added to the render, so decks do not carry the fonts.
// From a PDF (decks exported from Keynote, Slides, Canva, PowerPoint): split
// each page to slides/slide-NN.webp at the page's own ratio, long edge 3200
// (2x of the 1600x900 page, so a slide shown wider than 800 CSS px stays sharp
// on a 2x screen), webp q80, 500 KB cap. Nothing is cropped or stretched.
// Post-check T5 accepts 16:9, 16:10 and 4:3, one ratio per deck.
// Always: write talk.ratio and talk.speaker to the frontmatter (speaker only
// when the first author has a speakers/<handle>.json and the writer set none),
// stamp deck.pdf with the post's Title (title), Author (the speaker's
// name from _meta/talk-template/speakers/<handle>.json when that file exists,
// else the first author handle) and Subject (description), render og.png
// (1200x630) from slide 1, then print the talk checks. Joining pages drops all
// document info, and the media-sync compression (Ghostscript /ebook) keeps what
// the file carries, so the stamp is what a reader's PDF viewer and the browser
// Save dialog show.
//
// Binaries (none are installed by this script; it names any that is missing):
// a Chromium browser for HTML (Chrome, Edge, Brave, Chromium, or $TALK_CHROME),
// pdfunite or qpdf to join pages, pdftoppm and pdfinfo (poppler), cwebp (webp),
// and ImageMagick `magick` or macOS `sips` for og.png. pngquant is optional.
// Ghostscript `gs` writes the PDF Title and Author; without it the build warns
// and leaves them out.
// Rule list: handbook/memo/post-rubric.md, "Talk posts".

import { spawn, spawnSync } from 'node:child_process'
import { closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const LONG_EDGE = 3200
const RATIOS = [[16, 9], [16, 10], [4, 3]]
const SLIDE_MAX = 500 * 1024
const OG_W = 1200
const OG_H = 630
const OG_MAX = 300 * 1024
const binCache = new Map()
const TEMPLATE = join(dirname(fileURLToPath(import.meta.url)), '..', 'talk-template')

let firstRatio = null // set by rasterize from slide 1, written to talk.ratio
let note
let assetDir
let srcDir
let deckPdf
let slideDir
let htmlSlides
let joiner
let chrome
let work

async function main() {
  const args = process.argv.slice(2)
  if (args[0] === '--init') init(args[1], args.includes('--speaker') ? args[args.indexOf('--speaker') + 1] : null)
  const fromAt = args.indexOf('--from')
  const fromArg = fromAt >= 0 ? args[fromAt + 1] : null
  note = args.find((a, i) => !a.startsWith('--') && (fromAt < 0 || i !== fromAt + 1))
  if (!note || !existsSync(note)) die('usage: talk-build.mjs <post.md> [--from html|pdf]')
  if (fromAt >= 0 && !['html', 'pdf'].includes(fromArg)) die('--from takes html or pdf')

  const name = basename(note).replace(/\.mdx?$/, '')
  assetDir = join(dirname(resolve(note)), 'assets', name)
  srcDir = join(assetDir, 'deck-src')
  deckPdf = join(assetDir, 'deck.pdf')
  slideDir = join(assetDir, 'slides')
  htmlSlides = existsSync(srcDir) ? readdirSync(srcDir).filter((f) => f.endsWith('.html')).sort() : []
  const from = fromArg ?? (htmlSlides.length ? 'html' : 'pdf')
  if (from === 'html' && !htmlSlides.length) die(`no .html slides in ${srcDir}`)
  if (from === 'pdf' && !existsSync(deckPdf)) die(`no deck.pdf in ${assetDir}; export your deck to PDF and put it there`)

  joiner = has('pdfunite') ? 'pdfunite' : has('qpdf') ? 'qpdf' : null
  chrome = from === 'html' ? findChrome() : null
  const missing = ['pdftoppm', 'pdfinfo', 'cwebp'].filter((b) => !has(b))
  if (from === 'html' && !joiner) missing.push('pdfunite or qpdf')
  if (from === 'html' && !chrome) missing.push('a Chromium browser (Chrome, Edge, Brave, Chromium, or set TALK_CHROME)')
  if (!has('magick') && !has('sips')) missing.push('magick or sips')
  if (missing.length) die(`missing: ${missing.join(', ')}. Install them and run again; this script installs nothing.`)

  work = mkdtempSync(join(tmpdir(), 'talk-build-'))
  let failed = null
  try {
    mkdirSync(slideDir, { recursive: true })
    if (from === 'html') await htmlToPdf()
    stampMeta()
    const pages = pdfPageCount(deckPdf)
    console.log(`deck.pdf: ${pages} pages, ${Math.round(statSync(deckPdf).size / 1024)} KB`)
    const firstPng = await rasterize(pages)
    writeRatio(firstRatio)
    writeSpeaker()
    makeOg(firstPng)
    const stale = readdirSync(slideDir).filter((f) => /^slide-\d+\.(webp|png)$/.test(f) && Number(f.match(/\d+/)[0]) > pages)
    if (stale.length) console.log(`note: ${stale.join(', ')} left over from a longer deck; remove them (post-check T2 flags them)`)
  } catch (err) {
    failed = err
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  if (failed) die(failed?.message || String(failed))

  // Talk checks on the post.
  const check = spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'post-check.mjs'), note], { encoding: 'utf8' })
  if (check.status !== 0 || check.stderr.trim()) die(`post-check failed to run: ${check.stderr.trim().split('\n').slice(0, 6).join(' | ')}`)
  const out = check.stdout.split('\n').filter(Boolean)
  const talkLines = out.filter((l) => /^WARN T\d /.test(l))
  const other = out.filter((l) => /^WARN /.test(l) && !/^WARN T\d /.test(l)).length
  console.log('\npost-check, talk checks:')
  if (talkLines.length) talkLines.forEach((l) => console.log(l))
  else console.log('T1 to T8 PASS')
  if (other) console.log(`(${other} other post-check warning(s); run post-check.mjs on the note to see them)`)
  process.exit(talkLines.length ? 1 : 0)
}

// The post's title, description and first author handle, read from the
// frontmatter (scalars, plus `authors` as a list, an inline list or one value).
function postMeta() {
  const lines = readFileSync(note, 'utf8').split('\n')
  const end = lines[0]?.trim() === '---' ? lines.findIndex((l, i) => i > 0 && l.trim() === '---') : -1
  const fm = end > 0 ? lines.slice(1, end) : []
  const unquote = (v) => {
    const q = v.trim().match(/^(["'])(.*)\1$/)
    if (!q) return v.trim()
    return q[1] === '"' ? q[2].replace(/\\(["\\])/g, '$1') : q[2].replace(/''/g, "'")
  }
  const scalar = (key) => unquote(fm.find((l) => l.startsWith(`${key}:`))?.slice(key.length + 1) ?? '')
  const at = fm.findIndex((l) => /^authors:/.test(l))
  let handle = ''
  if (at >= 0) {
    const rest = fm[at].slice('authors:'.length).trim()
    if (rest) handle = unquote(rest.replace(/^\[/, '').split(',')[0].replace(/\]$/, ''))
    else handle = unquote((fm.slice(at + 1).find((l) => /^\s*-\s+\S/.test(l)) ?? '').replace(/^\s*-\s+/, ''))
  }
  return { title: scalar('title'), description: scalar('description'), handle }
}

// A PDF text string for pdfmark: UTF-16BE hex, so accents and Đ survive.
function pdfText(s) {
  return `<FEFF${Buffer.from(s, 'utf16le').swap16().toString('hex').toUpperCase()}>`
}

// The `name` in speakers/<handle>.json, or null when the handle has no usable file.
function speakerName(handle) {
  const file = join(TEMPLATE, 'speakers', `${handle}.json`)
  if (!/^[\w-]+$/.test(handle) || !existsSync(file)) return null
  try { return JSON.parse(readFileSync(file, 'utf8')).name || null }
  catch { console.log(`warning: speakers/${handle}.json is not valid JSON; its name is ignored`); return null }
}

// Write Title, Author and Subject into deck.pdf with a Ghostscript pdfmark.
function stampMeta() {
  const { title, description, handle } = postMeta()
  const author = speakerName(handle) ?? handle
  const fields = [['Title', title], ['Author', author], ['Subject', description]].filter(([, v]) => v)
  if (!fields.length) return
  if (!has('gs')) return console.log('warning: gs (Ghostscript) is not installed; deck.pdf has no Title or Author')
  const marks = join(work, 'docinfo.ps')
  const stamped = join(work, 'deck-stamped.pdf')
  writeFileSync(marks, `[ ${fields.map(([k, v]) => `/${k} ${pdfText(v)}`).join(' ')} /DOCINFO pdfmark\n`)
  run('gs', ['-q', '-dNOPAUSE', '-dBATCH', '-sDEVICE=pdfwrite', '-o', stamped, marks, deckPdf])
  copyFileSync(stamped, deckPdf)
  console.log(`deck.pdf: ${fields.map(([k]) => k).join(', ')} written`)
}

async function htmlToPdf() {
  const pagesOut = new Array(htmlSlides.length)
  const printed = new Array(htmlSlides.length).fill(false)
  const stage = join(work, 'deck-src')
  cpSync(srcDir, stage, { recursive: true })
  if (!existsSync(join(stage, 'fonts.css')) && existsSync(join(TEMPLATE, 'fonts.css'))) copyFileSync(join(TEMPLATE, 'fonts.css'), join(stage, 'fonts.css'))
  await fillProfiles(stage)

  let fatalErr = null
  let session = null
  try {
    session = await startChromeCdp(chrome, join(work, 'profile-cdp'))
    for (const [k, f] of htmlSlides.entries()) {
      const pdf = join(work, `page-${String(k + 1).padStart(2, '0')}.pdf`)
      const url = pathToFileURL(join(stage, f)).href
      const loaded = session.cdp.waitForEvent('Page.loadEventFired', 20_000)
      try {
        const nav = await session.cdp.send('Page.navigate', { url })
        if (nav?.errorText) throw new Error(`Page.navigate failed for ${f}: ${nav.errorText}`)
        await loaded.promise
      } catch (err) {
        loaded.cancel()
        throw err
      }
      const evalRes = await session.cdp.send('Runtime.evaluate', {
        expression: '(async () => { await document.fonts.ready; await Promise.all([...document.images].map((img) => img.complete ? 0 : new Promise((r) => { img.onload = r; img.onerror = r }))); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))) })()',
        awaitPromise: true,
      })
      if (evalRes?.exceptionDetails) {
        const desc = evalRes.exceptionDetails.exception?.description || evalRes.exceptionDetails.text || 'Runtime.evaluate exception'
        throw new Error(`Runtime.evaluate failed for ${f}: ${desc}`)
      }
      const res = await session.cdp.send('Page.printToPDF', {
        printBackground: true,
        preferCSSPageSize: true,
        displayHeaderFooter: false,
      })
      if (!res?.data) throw new Error(`Page.printToPDF returned empty data for ${f}`)
      writeFileSync(pdf, Buffer.from(res.data, 'base64'))
      if (!existsSync(pdf) || statSync(pdf).size === 0) throw new Error(`Chrome produced no PDF for ${f}`)
      const n = pdfPageCount(pdf)
      if (n !== 1) {
        const err = new Error(`${f} printed to ${n} pages; set @page { size: 1600px 900px; margin: 0 } (or your deck's size) and keep the slide inside one page`)
        err.fatal = true
        throw err
      }
      pagesOut[k] = pdf
      printed[k] = true
    }
  } catch (err) {
    if (err?.fatal) fatalErr = err
    else console.log(`warning: CDP session unavailable (${err?.message || err}); falling back to per-slide headless print`)
  } finally {
    if (session) await session.cleanup()
  }
  if (fatalErr) throw fatalErr

  for (const [k, f] of htmlSlides.entries()) {
    if (printed[k]) continue
    const pdf = join(work, `page-${String(k + 1).padStart(2, '0')}.pdf`)
    await runChrome(pdf, [
      '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-gpu',
      '--disable-extensions', '--hide-scrollbars', '--no-pdf-header-footer',
      ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
      '--virtual-time-budget=5000', `--user-data-dir=${join(work, 'profile')}`,
      `--print-to-pdf=${pdf}`, pathToFileURL(join(stage, f)).href,
    ])
    if (!existsSync(pdf) || statSync(pdf).size === 0) throw new Error(`Chrome produced no PDF for ${f}`)
    const n = pdfPageCount(pdf)
    if (n !== 1) throw new Error(`${f} printed to ${n} pages; set @page { size: 1600px 900px; margin: 0 } (or your deck's size) and keep the slide inside one page`)
    pagesOut[k] = pdf
  }
  if (joiner === 'pdfunite') run('pdfunite', [...pagesOut, deckPdf])
  else run('qpdf', ['--empty', '--pages', ...pagesOut, '--', deckPdf])
  console.log(`deck.pdf: joined ${pagesOut.length} slides from deck-src/`)
}

export function rasterizeConcurrency(pages, cpuCount = cpus().length) {
  if (pages <= 0) return 0
  return Math.min(pages, Math.max(2, Math.min(cpuCount, 8)))
}

export async function runPool(items, concurrency, worker) {
  const results = new Array(items.length)
  if (!items.length) return results
  const limit = Math.max(1, Math.min(concurrency, items.length))
  let next = 0
  let failed = false
  let firstErr = null
  const runners = Array.from({ length: limit }, async () => {
    while (!failed) {
      const idx = next++
      if (idx >= items.length) return
      try {
        results[idx] = await worker(items[idx], idx)
      } catch (err) {
        if (!failed) {
          failed = true
          firstErr = err
        }
      }
    }
  })
  await Promise.all(runners)
  if (failed) throw firstErr
  return results
}

async function rasterize(pages) {
  const pageNums = Array.from({ length: pages }, (_, i) => i + 1)
  const results = await runPool(pageNums, rasterizeConcurrency(pages), async (p) => {
    const nn = String(p).padStart(2, '0')
    const base = join(work, `r-${nn}`)
    await runAsync('pdftoppm', ['-f', String(p), '-l', String(p), '-singlefile', '-png', '-scale-to', String(LONG_EDGE), deckPdf, base])
    const { png, w, h, ratio } = await snapRatioAsync(`${base}.png`, join(work, `f-${nn}.png`))
    const webp = join(slideDir, `slide-${nn}.webp`)
    let q = 80
    await runAsync('cwebp', ['-quiet', '-q', String(q), '-m', '6', png, '-o', webp])
    while (statSync(webp).size > SLIDE_MAX && q > 50) {
      q -= 10
      await runAsync('cwebp', ['-quiet', '-q', String(q), '-m', '6', png, '-o', webp])
    }
    const kb = Math.round(statSync(webp).size / 1024)
    return { p, nn, png, w, h, ratio, kb, q }
  })
  let first = null
  const seen = new Set()
  for (const r of results) {
    seen.add(r.ratio)
    if (r.p === 1) { first = r.png; firstRatio = r.ratio }
    console.log(`slides/slide-${r.nn}.webp  ${r.w}x${r.h} ${r.ratio}  ${r.kb} KB  q${r.q}${r.kb > SLIDE_MAX / 1024 ? `  OVER ${SLIDE_MAX / 1024} KB` : ''}`)
  }
  if (seen.size > 1) console.log(`warning: the deck mixes page ratios (${[...seen].join(', ')}); post-check T5 wants one ratio per deck`)
  for (const r of seen) if (r.startsWith('other')) console.log(`warning: a page ratio of ${r.slice(6)} is not 16:9, 16:10 or 4:3; re-export the deck at one of those (post-check T5)`)
  return first
}

// Keep the page's own ratio. pdftoppm sets the long edge to 3200; a page that
// is a supported ratio up to rounding gets its exact size (3200x1800, 3200x2000,
// 3200x2400), by at most two pixels of resize. Anything else stays as it is.
async function snapRatioAsync(png, out) {
  const [w, h] = pngSize(png)
  const long = Math.max(w, h)
  const short = Math.min(w, h)
  for (const [a, b] of RATIOS) {
    const exact = Math.round((long * b) / a)
    if (Math.abs(short - exact) > 2) continue
    const [tw, th] = w >= h ? [long, exact] : [exact, long]
    const ratio = `${a}:${b}`
    if (tw === w && th === h) return { png, w, h, ratio }
    if (has('magick')) await runAsync('magick', [png, '-resize', `${tw}x${th}!`, out])
    else { copyFileSync(png, out); await runAsync('sips', ['-z', String(th), String(tw), out]) }
    return { png: out, w: tw, h: th, ratio }
  }
  return { png, w, h, ratio: `other ${(long / short).toFixed(3)}` }
}

// Set one key of the note's `talk:` block. `overwrite` false keeps a value the
// writer set by hand. Returns true when the file changed.
function setTalkField(key, line, overwrite) {
  const text = readFileSync(note, 'utf8')
  const lines = text.split('\n')
  const end = lines[0]?.trim() === '---' ? lines.findIndex((l, i) => i > 0 && l.trim() === '---') : -1
  const at = lines.findIndex((l, i) => i > 0 && i < end && /^talk:\s*$/.test(l))
  if (at < 0) return null
  let k = at + 1
  const has = new RegExp(`^\\s+${key}:`)
  while (k < end && /^\s+\S/.test(lines[k])) {
    if (has.test(lines[k])) break
    k++
  }
  if (k < end && has.test(lines[k])) {
    if (!overwrite || lines[k] === line) return false
    lines[k] = line
  } else lines.splice(k, 0, line)
  writeFileSync(note, lines.join('\n'))
  return true
}

// Record slide 1's ratio as talk.ratio in the note's frontmatter, so the site
// knows the slide shape after media-sync has moved the rasters to the bucket.
function writeRatio(ratio) {
  if (!ratio || ratio.startsWith('other')) return
  const changed = setTalkField('ratio', `  ratio: "${ratio}"`, true)
  if (changed === null) return console.log(`warning: no talk: block in the frontmatter; add talk.ratio: "${ratio}" by hand`)
  if (changed) console.log(`talk.ratio: "${ratio}" written to the frontmatter`)
}

// Record the first author's name from speakers/<handle>.json as talk.speaker, so
// the Download button names the file after the speaker. A value set by hand stays.
function writeSpeaker() {
  const name = speakerName(postMeta().handle)
  if (!name) return
  const quoted = name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  if (setTalkField('speaker', `  speaker: "${quoted}"`, false)) console.log(`talk.speaker: "${name}" written to the frontmatter`)
}

function makeOg(firstPng) {
  const og = join(assetDir, 'og.png')
  // Letterbox, never crop: slide 1 scaled to fit 1200x630, padded with its own corner color.
  pad(firstPng, og, OG_W, OG_H)
  if (statSync(og).size > OG_MAX && has('pngquant')) run('pngquant', ['--quality=90-100', '--strip', '--force', '--output', og, og])
  const kb = Math.round(statSync(og).size / 1024)
  console.log(`og.png  ${OG_W}x${OG_H}  ${kb} KB${kb > 300 ? '  OVER 300 KB' : ''}`)
}

function pad(src, out, w, h) {
  if (has('magick')) {
    const bg = run('magick', [src, '-format', '#%[hex:p{0,0}]', 'info:']).trim().slice(0, 7)
    run('magick', [src, '-resize', `${w}x${h}`, '-background', bg, '-gravity', 'center', '-extent', `${w}x${h}`, out])
    return
  }
  // sips fallback (macOS): fit inside the box, then pad to it.
  copyFileSync(src, out)
  const [sw, sh] = pngSize(src)
  if (sw / sh > w / h) run('sips', ['--resampleWidth', String(w), out])
  else run('sips', ['--resampleHeight', String(h), out])
  run('sips', ['--padToHeightWidth', String(h), String(w), '--padColor', 'FFFFFF', out])
}

function init(target, speaker) {
  if (!target) die('usage: talk-build.mjs --init <post.md> [--speaker <handle>]')
  if (speaker && !existsSync(join(TEMPLATE, 'speakers', `${speaker}.json`))) die(`no speaker file _meta/talk-template/speakers/${speaker}.json; copy tieubao.json and fill in your own public facts`)
  const slug = basename(target).replace(/\.mdx?$/, '')
  const dest = join(dirname(resolve(target)), 'assets', slug, 'deck-src')
  if (existsSync(dest) && readdirSync(dest).some((f) => f.endsWith('.html'))) die(`${dest} already has slides; nothing copied`)
  mkdirSync(dest, { recursive: true })
  const files = readdirSync(TEMPLATE, { withFileTypes: true }).filter((d) => d.isFile() && !['fonts.css', 'profile.html'].includes(d.name)).map((d) => d.name).sort()
  let n = 0
  for (const f of files) {
    const slide = /^slide-\d+-.*\.html$/.test(f)
    const to = slide ? `slide-${String(++n).padStart(2, '0')}.html` : f
    copyFileSync(join(TEMPLATE, f), join(dest, to))
    console.log(`deck-src/${to}${to !== f ? `  (from ${f})` : ''}`)
    if (slide && n === 1) {
      if (!speaker) { console.log('(no --speaker: the profile slide is skipped; add one with your own speakers/<handle>.json)'); continue }
      const profile = readFileSync(join(TEMPLATE, 'profile.html'), 'utf8').replaceAll('{{speaker}}', speaker)
      writeFileSync(join(dest, `slide-${String(++n).padStart(2, '0')}.html`), profile)
      console.log(`deck-src/slide-${String(n).padStart(2, '0')}.html  (profile, from speakers/${speaker}.json)`)
    }
  }
  console.log(`\nStarted a deck in ${dest}. Edit the slides, add or copy layouts, then run:\n  node _meta/scripts/talk-build.mjs ${target}`)
  process.exit(0)
}

// Fill every <div class="profile" data-speaker="<id>"></div> in the staged deck
// from speakers/<id>.json. The photo is the vault file the data file names, so
// the slide never hotlinks it.
async function fillProfiles(stage) {
  const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  for (const f of readdirSync(stage).filter((x) => x.endsWith('.html'))) {
    const file = join(stage, f)
    const html = readFileSync(file, 'utf8')
    const m = html.match(/<div class="profile" data-speaker="([\w-]+)"><\/div>/)
    if (!m) continue
    const dataFile = join(TEMPLATE, 'speakers', `${m[1]}.json`)
    if (!existsSync(dataFile)) die(`${f} asks for speaker ${m[1]}, but ${dataFile} does not exist`)
    const sp = JSON.parse(readFileSync(dataFile, 'utf8'))
    // The photo is a vault path in the data file. After merge, media-sync moves
    // it to the bucket, so a later build reads memo's copy of the same path.
    let photoName = null
    if (sp.photo) {
      photoName = `speaker-${sp.id}${extname(sp.photo)}`
      const local = join(TEMPLATE, '..', '..', sp.photo)
      if (existsSync(local)) copyFileSync(local, join(stage, photoName))
      else {
        const r = await fetch(`https://memo.d.foundation/content/${sp.photo}`, { signal: AbortSignal.timeout(15000) }).catch(() => null)
        if (r?.ok) writeFileSync(join(stage, photoName), Buffer.from(await r.arrayBuffer()))
        else { console.log(`warning: photo ${sp.photo} not found locally or on memo; the profile slide has no photo`); photoName = null }
      }
    }
    const facts = [...(sp.facts ?? [])]
    if (sp.memo_contributor) {
      const r = await fetch(`https://memo.d.foundation/contributor/${sp.memo_contributor}`, { signal: AbortSignal.timeout(6000) }).catch(() => null)
      const count = r?.ok ? (await r.text()).match(/(\d[\d,]*) notes since/)?.[1] : null
      if (count) facts.push({ label: 'Memo', text: `${count} notes on memo.d.foundation` })
      else console.log('profile: memo note count unavailable, line omitted')
    }
    // Two links at most: a longer row crowds the speaker slide, whatever the speaker file lists.
    const body = `<div class="profile">${photoName ? `<img class="photo" src="${photoName}" alt="${esc(sp.name)}">` : '<div class="photo"></div>'}<div>
<div class="name">${esc(sp.name)}</div><div class="headline">${esc(sp.headline)}</div><div class="role">${esc(sp.role)}</div><div class="dither"></div>
<dl>${facts.map((x) => `<dt>${esc(x.label)}</dt><dd>${esc(x.text)}</dd>`).join('')}</dl></div></div>
<div class="links">${(sp.links ?? []).slice(0, 2).map(esc).join('  ·  ')}</div>`
    writeFileSync(file, html.replace(m[0], body))
  }
}

function pngSize(p) {
  const fd = openSync(p, 'r')
  try {
    const b = Buffer.alloc(24)
    const n = readSync(fd, b, 0, 24, 0)
    if (n < 24) throw new Error(`png header truncated: ${p}`)
    return [b.readUInt32BE(16), b.readUInt32BE(20)]
  } finally {
    closeSync(fd)
  }
}

function pdfPageCount(pdf) {
  const m = run('pdfinfo', [pdf]).match(/^Pages:\s+(\d+)/m)
  if (!m) die(`pdfinfo could not read ${pdf}`)
  return Number(m[1])
}

function stopChrome(child, cdp) {
  try { cdp?.close() } catch {}
  try { child?.stderr?.destroy() } catch {}
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((done) => {
    let settled = false
    let killTimer
    let safetyTimer
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(killTimer)
      clearTimeout(safetyTimer)
      done()
    }
    child.once('exit', finish)
    try { child.kill('SIGTERM') } catch { finish(); return }
    killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL') } catch { finish() }
      }
    }, 300)
    killTimer.unref()
    safetyTimer = setTimeout(finish, 1500)
    safetyTimer.unref()
  })
}

function createCdpClient(wsUrl, connectTimeoutMs = 15_000) {
  if (typeof WebSocket !== 'function') throw new Error('WebSocket is unavailable in this Node runtime')
  return new Promise((resolveClient, rejectClient) => {
    const ws = new WebSocket(wsUrl)
    let connected = false
    let closed = false
    let seq = 0
    const pending = new Map()
    const eventWaiters = new Map()

    const connectTimer = setTimeout(() => {
      if (connected) return
      closed = true
      try { ws.close() } catch {}
      rejectClient(new Error(`CDP WebSocket connect timed out after ${connectTimeoutMs} ms`))
    }, connectTimeoutMs)
    connectTimer.unref()

    const failAll = (err) => {
      for (const p of pending.values()) {
        clearTimeout(p.timer)
        p.reject(err)
      }
      pending.clear()
      for (const waiters of eventWaiters.values()) {
        for (const w of waiters) w.reject(err)
      }
      eventWaiters.clear()
    }

    const onError = () => {
      const err = new Error('CDP WebSocket error')
      if (!connected) {
        clearTimeout(connectTimer)
        closed = true
        rejectClient(err)
      } else {
        closed = true
        failAll(err)
      }
    }

    const onClose = () => {
      const err = new Error('CDP WebSocket closed')
      if (!connected) {
        clearTimeout(connectTimer)
        closed = true
        rejectClient(err)
      } else {
        closed = true
        failAll(err)
      }
    }

    ws.addEventListener('error', onError)
    ws.addEventListener('close', onClose)
    ws.addEventListener('message', (ev) => {
      let msg
      try { msg = JSON.parse(String(ev.data)) } catch { return }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        clearTimeout(p.timer)
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else p.resolve(msg.result)
        return
      }
      if (msg.method && eventWaiters.has(msg.method)) {
        const waiters = eventWaiters.get(msg.method)
        eventWaiters.delete(msg.method)
        for (const w of waiters) w.resolve(msg.params)
      }
    })

    ws.addEventListener('open', () => {
      if (closed) return
      connected = true
      clearTimeout(connectTimer)
      const send = (method, params = {}, timeoutMs = 30_000) => {
        if (closed) return Promise.reject(new Error('CDP WebSocket closed'))
        return new Promise((res, rej) => {
          const id = ++seq
          const timer = setTimeout(() => {
            pending.delete(id)
            rej(new Error(`CDP ${method} timed out after ${timeoutMs} ms`))
          }, timeoutMs)
          timer.unref()
          pending.set(id, { resolve: res, reject: rej, timer })
          try { ws.send(JSON.stringify({ id, method, params })) }
          catch (err) {
            clearTimeout(timer)
            pending.delete(id)
            rej(err)
          }
        })
      }
      const waitForEvent = (method, timeoutMs = 20_000) => {
        if (closed) {
          const promise = Promise.reject(new Error('CDP WebSocket closed'))
          promise.catch(() => {})
          return { promise, cancel: () => {} }
        }
        let entry
        let timer
        let done = false
        const promise = new Promise((res, rej) => {
          entry = {
            resolve: (params) => {
              if (done) return
              done = true
              clearTimeout(timer)
              res(params)
            },
            reject: (err) => {
              if (done) return
              done = true
              clearTimeout(timer)
              rej(err)
            },
          }
          if (!eventWaiters.has(method)) eventWaiters.set(method, new Set())
          eventWaiters.get(method).add(entry)
          timer = setTimeout(() => {
            eventWaiters.get(method)?.delete(entry)
            if (eventWaiters.get(method)?.size === 0) eventWaiters.delete(method)
            entry.reject(new Error(`CDP event ${method} timed out after ${timeoutMs} ms`))
          }, timeoutMs)
          timer.unref()
        })
        promise.catch(() => {})
        const cancel = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          eventWaiters.get(method)?.delete(entry)
          if (eventWaiters.get(method)?.size === 0) eventWaiters.delete(method)
        }
        return { promise, cancel }
      }
      const close = () => {
        closed = true
        failAll(new Error('CDP client closed'))
        try { ws.close() } catch {}
      }
      resolveClient({ send, waitForEvent, close })
    }, { once: true })
  })
}

async function discoverDevToolsPort(child, profileDir, timeoutMs) {
  const portFile = join(profileDir, 'DevToolsActivePort')
  return new Promise((res, rej) => {
    let settled = false
    let stderr = ''
    let pollTimer
    let deadlineTimer
    const finish = (err, port) => {
      if (settled) return
      settled = true
      clearInterval(pollTimer)
      clearTimeout(deadlineTimer)
      child.off('exit', onExit)
      child.off('error', onError)
      child.stderr?.off('data', onData)
      if (err) rej(err)
      else res(port)
    }
    const onData = (chunk) => {
      stderr += chunk.toString('utf8')
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (m) {
        try { finish(null, new URL(m[1]).port) }
        catch (err) { finish(err) }
      }
    }
    const onExit = (code, sig) => finish(new Error(`Chrome exited before DevTools ready (code=${code}, signal=${sig})`))
    const onError = (err) => finish(err)
    child.stderr?.on('data', onData)
    child.once('exit', onExit)
    child.once('error', onError)
    pollTimer = setInterval(() => {
      try {
        if (!existsSync(portFile)) return
        const firstLine = readFileSync(portFile, 'utf8').split(/\r?\n/, 1)[0]?.trim()
        if (/^\d+$/.test(firstLine) && Number(firstLine) > 0) finish(null, firstLine)
      } catch {}
    }, 50)
    pollTimer.unref()
    deadlineTimer = setTimeout(() => finish(new Error(`DevTools port not ready after ${timeoutMs} ms`)), timeoutMs)
    deadlineTimer.unref()
  })
}

async function findPageWsUrl(port, deadlineMs) {
  const opts = () => ({ headers: { connection: 'close' }, signal: AbortSignal.timeout(5000) })
  const end = Date.now() + deadlineMs
  while (Date.now() < end) {
    try {
      const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, opts())
      if (listRes.ok) {
        const list = await listRes.json()
        const target = Array.isArray(list) ? list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) : null
        if (target) return target.webSocketDebuggerUrl
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 50))
  }
  for (const method of ['PUT', 'GET']) {
    const res = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { ...opts(), method }).catch(() => null)
    if (res?.ok) {
      const target = await res.json().catch(() => null)
      if (target?.webSocketDebuggerUrl) return target.webSocketDebuggerUrl
    }
  }
  throw new Error(`no CDP page target found on port ${port}`)
}

async function startChromeCdp(chromeBin, profileDir, startupTimeoutMs = 15_000) {
  if (typeof WebSocket !== 'function') throw new Error('WebSocket is unavailable in this Node runtime')
  const chromeArgs = [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--disable-extensions', '--hide-scrollbars',
    ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
    '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, 'about:blank',
  ]
  const child = spawn(chromeBin, chromeArgs, { stdio: ['ignore', 'ignore', 'pipe'] })
  const forceKill = () => {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    } catch {}
  }
  process.once('exit', forceKill)
  let cdp = null
  const cleanup = async () => {
    process.off('exit', forceKill)
    await stopChrome(child, cdp)
  }
  try {
    const port = await discoverDevToolsPort(child, profileDir, startupTimeoutMs)
    const pageWsUrl = await findPageWsUrl(port, 5000)
    cdp = await createCdpClient(pageWsUrl, startupTimeoutMs)
    await cdp.send('Page.enable')
    return { child, cdp, cleanup }
  } catch (err) {
    await cleanup()
    throw err
  }
}

// Chrome new-headless can write its output and never exit, so poll for the
// file, wait for its size to settle, then stop the process.
function runChrome(outFile, chromeArgs) {
  return new Promise((done) => {
    const child = spawn(chrome, chromeArgs, { stdio: 'ignore' })
    const forceKill = () => {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      } catch {}
    }
    process.once('exit', forceKill)
    let finished = false
    let last = -1
    let ticks = 0
    let killTimer
    const complete = () => {
      if (finished) return
      finished = true
      clearInterval(timer)
      clearTimeout(killTimer)
      process.off('exit', forceKill)
      done()
    }
    const stopAndFinish = () => {
      clearInterval(timer)
      if (child.exitCode !== null || child.signalCode !== null) { complete(); return }
      try { child.kill('SIGTERM') } catch { complete(); return }
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL') } catch {}
        }
        complete()
      }, 500)
      killTimer.unref()
    }
    child.once('error', complete)
    child.once('exit', () => {
      if (finished) return
      complete()
    })
    const timer = setInterval(() => {
      ticks++
      const size = existsSync(outFile) ? statSync(outFile).size : 0
      const settled = size > 0 && size === last
      last = size
      if (settled || child.exitCode !== null || ticks > 120) stopAndFinish()
    }, 500)
  })
}

function findChrome() {
  const list = [
    process.env.TALK_CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter(Boolean)
  for (const c of list) if (existsSync(c)) return c
  for (const b of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
    const r = spawnSync('sh', ['-c', `command -v ${b}`], { encoding: 'utf8' })
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim()
  }
  return null
}

function has(bin) {
  if (binCache.has(bin)) return binCache.get(bin)
  const ok = spawnSync('sh', ['-c', `command -v ${bin}`], { stdio: 'ignore' }).status === 0
  binCache.set(bin, ok)
  return ok
}

function run(bin, a) {
  const r = spawnSync(bin, a, { encoding: 'utf8' })
  if (r.status !== 0) die(`${bin} ${a.join(' ')} failed: ${(r.stderr || r.stdout || '').trim().slice(0, 400)}`)
  return (r.stdout || '') + (r.stderr || '')
}

function runAsync(bin, a) {
  return new Promise((res, rej) => {
    const child = spawn(bin, a, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
    child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
    child.once('error', (err) => rej(new Error(`${bin} ${a.join(' ')} failed: ${err.message}`)))
    child.once('close', (code) => {
      if (code !== 0) rej(new Error(`${bin} ${a.join(' ')} failed: ${(stderr || stdout || '').trim().slice(0, 400)}`))
      else res(stdout + stderr)
    })
  })
}

function die(msg) {
  console.error(`talk-build: ${msg}`)
  process.exit(2)
}

const isMain = (() => {
  if (!process.argv[1]) return false
  try { return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]) }
  catch { return resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]) }
})()
if (isMain) await main()
