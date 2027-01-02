// Tests for _meta/scripts/compress-media.sh fast-skip, negative controls, bad
// inputs, and the NUL-delimited media-sync.yml compression/upload/strip flow.
// Run: node --test _meta/scripts/compress-media.test.mjs

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const SCRIPTS = dirname(fileURLToPath(import.meta.url))
const COMPRESS = join(SCRIPTS, 'compress-media.sh')
const WORKFLOW = join(SCRIPTS, '..', '..', '.github', 'workflows', 'media-sync.yml')

const which = (bin) => {
  const r = spawnSync('sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : null
}

const hasImageTools = Boolean(which('magick') && which('cwebp') && which('dwebp'))
const skipImg = hasImageTools ? false : 'missing magick, cwebp, or dwebp'

function makeSpyEnv(root, tools = ['dwebp', 'cwebp', 'magick', 'sips', 'pngquant']) {
  const binDir = join(root, 'spy-bin')
  const logFile = join(root, 'spy.log')
  mkdirSync(binDir, { recursive: true })
  writeFileSync(logFile, '')
  for (const tool of tools) {
    const real = which(tool)
    if (!real) continue
    const wrapper = join(binDir, tool)
    writeFileSync(wrapper, `#!/usr/bin/env bash\nprintf '%s\\n' '${tool}' >> '${logFile}'\nexec '${real}' "$@"\n`)
    chmodSync(wrapper, 0o755)
  }
  const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}` }
  const calls = () => readFileSync(logFile, 'utf8').split('\n').filter(Boolean)
  const reset = () => writeFileSync(logFile, '')
  return { env, calls, reset, binDir }
}

function webpSize(path) {
  const b = readFileSync(path)
  assert.ok(b.length >= 25 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP')
  const chunk = b.toString('latin1', 12, 16)
  if (chunk === 'VP8 ') return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff]
  if (chunk === 'VP8L') {
    const v = b.readUInt32LE(21)
    return [(v & 0x3fff) + 1, ((v >> 14) & 0x3fff) + 1]
  }
  if (chunk === 'VP8X') return [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1]
  throw new Error(`unexpected WebP chunk: ${chunk}`)
}

function makeUncompressedPng(w, h, noisy = false) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc32 = (buf) => {
    let c = 0xffffffff
    for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(td))
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr.set([8, 2, 0, 0, 0], 8)
  const stride = w * 3 + 1
  const raw = Buffer.alloc(stride * h)
  let x = 0x12345678
  for (let y = 0; y < h; y++) {
    raw[y * stride] = 0
    if (noisy) {
      for (let i = 1; i < stride; i++) {
        x = (x * 1664525 + 1013904223) >>> 0
        raw[y * stride + i] = (x >>> 24) & 0xff
      }
    } else {
      for (let px = 0; px < w; px++) {
        const i = 1 + px * 3
        raw[y * stride + i] = (px * 255) / w
        raw[y * stride + i + 1] = (y * 255) / h
        raw[y * stride + i + 2] = ((px + y) >> 4) % 2 === 0 ? 40 : 210
      }
    }
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 0 })), chunk('IEND', Buffer.alloc(0))])
}

function runCompress(file, env) {
  return spawnSync('bash', [COMPRESS, file], { encoding: 'utf8', env })
}

function makeJpegWithExif(w, h) {
  const soi = Buffer.from([0xff, 0xd8])
  const app1Payload = Buffer.from('Exif\0\0test-metadata-padding', 'latin1')
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0x00, app1Payload.length + 2]), app1Payload])
  const sof0 = Buffer.alloc(11)
  sof0.set([0xff, 0xc0, 0x00, 0x09, 0x08], 0)
  sof0.writeUInt16BE(h, 5)
  sof0.writeUInt16BE(w, 7)
  sof0.set([0x01, 0x01], 9)
  const eoi = Buffer.from([0xff, 0xd9])
  return Buffer.concat([soi, app1, sof0, eoi])
}

function makeVp8xWebp(w, h, flags = 0x10) {
  const buf = Buffer.alloc(30)
  buf.write('RIFF', 0, 'latin1')
  buf.writeUInt32LE(22, 4)
  buf.write('WEBP', 8, 'latin1')
  buf.write('VP8X', 12, 'latin1')
  buf.writeUInt32LE(10, 16)
  buf[20] = flags
  buf.writeUIntLE(w - 1, 24, 3)
  buf.writeUIntLE(h - 1, 27, 3)
  return buf
}

test('already-budgeted talk slide WebP (VP8) fast-skips at nested and top-level paths', { skip: skipImg }, () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-skip-webp-'))
  try {
    const spy = makeSpyEnv(root)
    const srcPng = join(root, 'src.png')
    spawnSync('magick', ['-size', '3200x1800', 'gradient:#1b1c1f-#f5f4f2', srcPng])
    for (const rel of ['posts/assets/demo/slides/slide-01.webp', 'assets/demo/slides/slide-01.webp']) {
      const slide = join(root, rel)
      mkdirSync(dirname(slide), { recursive: true })
      const rWebp = spawnSync('cwebp', ['-quiet', '-q', '80', '-m', '6', srcPng, '-o', slide])
      assert.equal(rWebp.status, 0)
      assert.ok(statSync(slide).size <= 512000)
      const before = readFileSync(slide)
      const mtimeBefore = statSync(slide).mtimeMs
      spy.reset()
      const r = runCompress(slide, spy.env)
      assert.equal(r.status, 0, r.stderr)
      assert.equal(r.stdout, '', r.stdout)
      assert.deepEqual(spy.calls(), [], `expected 0 encoder/decoder calls for ${rel}`)
      assert.deepEqual(readFileSync(slide), before)
      assert.equal(statSync(slide).mtimeMs, mtimeBefore)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('already-budgeted VP8L, VP8X, PNG, and JPEG with EXIF fast-skip with 0 codec forks', { skip: skipImg }, () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-skip-formats-'))
  try {
    const spy = makeSpyEnv(root)
    const srcPng = join(root, 'small.png')
    const vp8l = join(root, 'lossless.webp')
    const vp8x = join(root, 'extended.webp')
    const jpg = join(root, 'photo.jpg')
    spawnSync('magick', ['-size', '1200x800', 'xc:#f5f4f2', srcPng])
    assert.equal(spawnSync('cwebp', ['-quiet', '-lossless', srcPng, '-o', vp8l]).status, 0)
    writeFileSync(vp8x, makeVp8xWebp(1600, 900))
    writeFileSync(jpg, makeJpegWithExif(1600, 1200))

    for (const file of [srcPng, vp8l, vp8x, jpg]) {
      spy.reset()
      const before = readFileSync(file)
      const r = runCompress(file, spy.env)
      assert.equal(r.status, 0, `${file}: ${r.stderr}`)
      assert.deepEqual(spy.calls(), [], `expected 0 codec calls for ${file}`)
      assert.deepEqual(readFileSync(file), before)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('negative control: oversize dimensions still decode and resize', { skip: skipImg }, () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-neg-dim-'))
  try {
    const spy = makeSpyEnv(root)
    const bigSlide = join(root, 'posts/assets/demo/slides/slide-01.webp')
    const bigRegular = join(root, 'posts/assets/demo/hero.webp')
    mkdirSync(dirname(bigSlide), { recursive: true })
    const p1 = join(root, 'big1.png')
    const p2 = join(root, 'big2.png')
    spawnSync('magick', ['-size', '3600x2025', 'gradient:#222222-#dddddd', p1])
    spawnSync('magick', ['-size', '2000x1125', 'gradient:#222222-#dddddd', p2])
    assert.equal(spawnSync('cwebp', ['-quiet', '-q', '80', p1, '-o', bigSlide]).status, 0)
    assert.equal(spawnSync('cwebp', ['-quiet', '-q', '80', p2, '-o', bigRegular]).status, 0)
    assert.ok(statSync(bigSlide).size < 512000)
    assert.ok(statSync(bigRegular).size < 204800)

    spy.reset()
    const r1 = runCompress(bigSlide, spy.env)
    assert.equal(r1.status, 0, r1.stderr)
    assert.ok(spy.calls().includes('dwebp') && spy.calls().includes('cwebp'), `calls: ${spy.calls()}`)
    const [w1, h1] = webpSize(bigSlide)
    assert.ok(Math.max(w1, h1) <= 3200, `expected <=3200px, got ${w1}x${h1}`)

    spy.reset()
    const r2 = runCompress(bigRegular, spy.env)
    assert.equal(r2.status, 0, r2.stderr)
    assert.ok(spy.calls().includes('dwebp') && spy.calls().includes('cwebp'), `calls: ${spy.calls()}`)
    const [w2, h2] = webpSize(bigRegular)
    assert.ok(Math.max(w2, h2) <= 1600, `expected <=1600px, got ${w2}x${h2}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('negative control: oversize byte size still compresses in place', { skip: skipImg }, () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-neg-size-'))
  try {
    const spy = makeSpyEnv(root)
    const png = join(root, 'big.png')
    writeFileSync(png, makeUncompressedPng(1200, 800))
    const pngBefore = statSync(png).size
    assert.ok(pngBefore > 204800)

    spy.reset()
    const r1 = runCompress(png, spy.env)
    assert.equal(r1.status, 0, r1.stderr)
    assert.ok(spy.calls().includes('magick') || spy.calls().includes('sips'), `calls: ${spy.calls()}`)
    assert.ok(statSync(png).size < pngBefore, `expected PNG to shrink: ${pngBefore} -> ${statSync(png).size}`)

    const slideSrc = join(root, 'noisy.png')
    const bigSlide = join(root, 'posts/assets/demo/slides/slide-02.webp')
    mkdirSync(dirname(bigSlide), { recursive: true })
    writeFileSync(slideSrc, makeUncompressedPng(1400, 900, true))
    assert.equal(spawnSync('cwebp', ['-quiet', '-lossless', slideSrc, '-o', bigSlide]).status, 0)
    const slideBefore = statSync(bigSlide).size
    assert.ok(slideBefore > 512000, `expected lossless noisy WebP > 500 KB, got ${slideBefore}`)

    spy.reset()
    const r2 = runCompress(bigSlide, spy.env)
    assert.equal(r2.status, 0, r2.stderr)
    assert.ok(spy.calls().includes('dwebp') && spy.calls().includes('cwebp'), `calls: ${spy.calls()}`)
    assert.ok(statSync(bigSlide).size < slideBefore, `expected WebP to shrink: ${slideBefore} -> ${statSync(bigSlide).size}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('bad conditions: corrupt, empty, missing, and special Unicode filenames exit cleanly', () => {
  const root = mkdtempSync(join(tmpdir(), 'cm-bad-'))
  try {
    const empty = join(root, 'empty.webp')
    const corruptWebp = join(root, 'corrupt.webp')
    const corruptPng = join(root, 'corrupt.png')
    const corruptJpg = join(root, 'corrupt.jpg')
    const special = join(root, 'posts/assets/demo/slides/slide "01" tiếng Việt.webp')
    mkdirSync(dirname(special), { recursive: true })
    writeFileSync(empty, Buffer.alloc(0))
    writeFileSync(corruptWebp, Buffer.from('not a real webp file'))
    writeFileSync(corruptPng, Buffer.from([137, 80, 78, 71, 0, 0]))
    writeFileSync(corruptJpg, Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x04]))
    writeFileSync(special, makeVp8xWebp(3200, 1800))

    for (const file of [empty, corruptWebp, corruptPng, corruptJpg, special, join(root, 'does-not-exist.webp')]) {
      const r = runCompress(file, process.env)
      assert.equal(r.status, 0, `${file} failed: ${r.stderr}`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('media-sync NUL pipeline retries transient uploads, batches git rm once, and aborts on persistent failure', () => {
  const wf = readFileSync(WORKFLOW, 'utf8')
  assert.match(wf, /-print0/)
  assert.match(wf, /xargs -0 -P 4 -n 1 bash _meta\/scripts\/compress-media\.sh < "\$files_nul"/)
  assert.match(wf, /xargs -0 -P 6 -n 1 bash -c/)
  assert.match(wf, /xargs -0 git rm -qf -- < "\$files_nul"/)

  const runMatch = wf.match(/files_nul=\$\(mktemp\)[\s\S]*?xargs -0 git rm -qf -- < "\$files_nul"/)
  assert.ok(runMatch, 'could not locate media-sync pipeline block')
  const pipeline = runMatch[0]
    .replace(/sudo apt-get[^\n]*\n/g, '')
    .replace(/npm i -g wrangler@4[^\n]*\n/g, '')
    .replace(/sleep \$\(\(attempt \* 2\)\)/g, 'sleep 0.01')

  const makeRepo = (name, failAlways) => {
    const repo = mkdtempSync(join(tmpdir(), `ms-repo-${name}-`))
    const binDir = join(repo, 'mock-bin')
    const stateDir = join(repo, 'mock-state')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(join(repo, '_meta/scripts'), { recursive: true })
    writeFileSync(join(repo, '_meta/scripts/compress-media.sh'), readFileSync(COMPRESS))
    chmodSync(join(repo, '_meta/scripts/compress-media.sh'), 0o755)

    const files = [
      'posts/assets/demo/slides/slide-01.webp',
      'posts/assets/demo/slides/slide with spaces.webp',
      'posts/assets/demo/slides/slide \'quote\'.webp',
      'posts/assets/demo/slides/slide "tiếng Việt".webp',
    ]
    for (const rel of files) {
      mkdirSync(dirname(join(repo, rel)), { recursive: true })
      writeFileSync(join(repo, rel), makeVp8xWebp(3200, 1800))
    }

    const gitRmLog = join(stateDir, 'git-rm.log')
    const uploadLog = join(stateDir, 'upload.log')
    const failOnceFlag = join(stateDir, 'failed-once')
    writeFileSync(gitRmLog, '')
    writeFileSync(uploadLog, '')

    const realGit = which('git')
    writeFileSync(join(binDir, 'git'), `#!/usr/bin/env bash
if [ "\${1:-}" = "rm" ]; then
  printf 'RM:%s\\n' "$#" >> '${gitRmLog}'
fi
exec '${realGit}' "$@"
`)
    chmodSync(join(binDir, 'git'), 0o755)

    writeFileSync(join(binDir, 'wrangler'), `#!/usr/bin/env bash
if [ "${failAlways ? '1' : '0'}" = "1" ]; then
  printf 'FAIL:%s\\n' "$3" >> '${uploadLog}'
  exit 1
fi
if [ ! -f '${failOnceFlag}' ]; then
  : > '${failOnceFlag}'
  printf 'RETRY:%s\\n' "$3" >> '${uploadLog}'
  exit 1
fi
printf 'OK:%s\\n' "$3" >> '${uploadLog}'
exit 0
`)
    chmodSync(join(binDir, 'wrangler'), 0o755)

    spawnSync(realGit, ['init', '-q'], { cwd: repo })
    spawnSync(realGit, ['config', 'user.email', 'test@example.com'], { cwd: repo })
    spawnSync(realGit, ['config', 'user.name', 'Test'], { cwd: repo })
    spawnSync(realGit, ['add', '.'], { cwd: repo })
    spawnSync(realGit, ['commit', '-qm', 'init'], { cwd: repo })

    const res = spawnSync('bash', ['-euo', 'pipefail', '-c', pipeline], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
    })
    return { repo, files, res, gitRmLog, uploadLog }
  }

  const okRun = makeRepo('ok', false)
  try {
    assert.equal(okRun.res.status, 0, okRun.res.stderr + okRun.res.stdout)
    const uploads = readFileSync(okRun.uploadLog, 'utf8').trim().split('\n').filter(Boolean)
    assert.ok(uploads.some((l) => l.startsWith('RETRY:')), `expected transient retry, got ${uploads}`)
    assert.equal(uploads.filter((l) => l.startsWith('OK:')).length, okRun.files.length)
    const rmCalls = readFileSync(okRun.gitRmLog, 'utf8').trim().split('\n').filter(Boolean)
    assert.equal(rmCalls.length, 1, `expected 1 batched git rm, got ${rmCalls}`)
    for (const rel of okRun.files) assert.equal(existsSync(join(okRun.repo, rel)), false, `${rel} should be stripped`)
  } finally {
    rmSync(okRun.repo, { recursive: true, force: true })
  }

  const badRun = makeRepo('fail', true)
  try {
    assert.notEqual(badRun.res.status, 0, 'expected persistent upload failure to abort pipeline')
    const rmCalls = readFileSync(badRun.gitRmLog, 'utf8').trim().split('\n').filter(Boolean)
    assert.equal(rmCalls.length, 0, `git rm must not run after upload failure, got ${rmCalls}`)
    for (const rel of badRun.files) assert.equal(existsSync(join(badRun.repo, rel)), true, `${rel} must remain intact`)
  } finally {
    rmSync(badRun.repo, { recursive: true, force: true })
  }
})
