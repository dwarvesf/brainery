// Tests for caching, ETag refresh, timeout/offline fallback, and worktree sharing in pre-commit-hook.sh.
// Run: node --test _meta/scripts/pre-commit-hook.test.mjs

import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const HOOK_INSTALLER = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'pre-commit-hook.sh')
const REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()

function git(cwd, args) {
  return execFileSync(REAL_GIT, args, { cwd, encoding: 'utf8' })
}

function makeRepoWithHook() {
  const repo = mkdtempSync(join(tmpdir(), 'hook-test-'))
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.name', 'Test User'])
  git(repo, ['config', 'user.email', 'test@example.com'])
  const install = spawnSync('bash', [HOOK_INSTALLER, 'install'], { cwd: repo, encoding: 'utf8' })
  assert.equal(install.status, 0, `install failed: ${install.stdout}\n${install.stderr}`)
  const hook = join(repo, '.git', 'hooks', 'pre-commit')
  assert.ok(existsSync(hook), 'installed hook missing')
  return { repo, hook, cacheDir: join(repo, '.git', 'hooks', '.cache') }
}

function runHook(hook, cwd, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(hook, [], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`hook timed out after 15000ms\nstdout: ${stdout}\nstderr: ${stderr}`))
    }, 15000)
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (status, signal) => {
      clearTimeout(timer)
      resolve({ status, signal, stdout, stderr })
    })
  })
}

async function withServer(handler, fn) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const url = `http://127.0.0.1:${port}/ci-lint.js`
  try {
    await fn({ server, url, port })
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
}

async function getClosedPortUrl() {
  const server = http.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return `http://127.0.0.1:${port}/ci-lint.js`
}

function stubScript(label) {
  return `console.log("STUB_LINT_${label}");\n`
}

test('cold fetch caches script and ETag, warm hit skips HTTP, stale TTL sends ETag 304 and replaces on 200', async () => {
  const { repo, hook, cacheDir } = makeRepoWithHook()
  const requests = []
  let mode = 'v1'

  try {
    await withServer((req, res) => {
      requests.push({ url: req.url, ifNoneMatch: req.headers['if-none-match'] ?? null })
      if (mode === 'v1') {
        if (req.headers['if-none-match'] === '"etag-v1"') {
          res.writeHead(304, { ETag: '"etag-v1"' })
          res.end()
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/javascript', ETag: '"etag-v1"' })
        res.end(stubScript('V1'))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/javascript', ETag: '"etag-v2"' })
      res.end(stubScript('V2'))
    }, async ({ url }) => {
      const cacheScript = join(cacheDir, 'ci-lint.js')
      const cacheEtag = join(cacheDir, 'ci-lint.etag')

      // 1. Cold fetch populates cache and etag.
      const cold = await runHook(hook, repo, { CI_LINT_URL: url })
      assert.equal(cold.status, 0, cold.stderr)
      assert.match(cold.stdout, /STUB_LINT_V1/)
      assert.equal(requests.length, 1)
      assert.equal(readFileSync(cacheScript, 'utf8'), stubScript('V1'))
      assert.equal(readFileSync(cacheEtag, 'utf8').trim(), '"etag-v1"')
      assert.deepEqual(readdirSync(cacheDir).sort(), ['ci-lint.etag', 'ci-lint.js'])

      // 2. Warm hit within TTL does zero HTTP requests.
      const warm = await runHook(hook, repo, { CI_LINT_URL: url, CI_LINT_CACHE_TTL: '86400' })
      assert.equal(warm.status, 0, warm.stderr)
      assert.match(warm.stdout, /Using cached ci-lint\.js/)
      assert.match(warm.stdout, /STUB_LINT_V1/)
      assert.equal(requests.length, 1)

      // 3. Stale TTL sends If-None-Match and refreshes mtime on 304 Not Modified.
      const past = new Date(Date.now() - 10_000)
      utimesSync(cacheScript, past, past)
      const beforeMtime = statSync(cacheScript).mtimeMs
      const revalidated = await runHook(hook, repo, { CI_LINT_URL: url, CI_LINT_CACHE_TTL: '0' })
      assert.equal(revalidated.status, 0, revalidated.stderr)
      assert.match(revalidated.stdout, /304 Not Modified/)
      assert.match(revalidated.stdout, /STUB_LINT_V1/)
      assert.equal(requests.length, 2)
      assert.equal(requests[1].ifNoneMatch, '"etag-v1"')
      assert.ok(statSync(cacheScript).mtimeMs > beforeMtime, 'expected mtime refresh on 304')
      assert.deepEqual(readdirSync(cacheDir).sort(), ['ci-lint.etag', 'ci-lint.js'])

      // 4. Stale TTL with new ETag + 200 OK atomically replaces cache with v2.
      mode = 'v2'
      const updated = await runHook(hook, repo, { CI_LINT_URL: url, CI_LINT_CACHE_TTL: '0' })
      assert.equal(updated.status, 0, updated.stderr)
      assert.match(updated.stdout, /STUB_LINT_V2/)
      assert.equal(requests.length, 3)
      assert.equal(requests[2].ifNoneMatch, '"etag-v1"')
      assert.equal(readFileSync(cacheScript, 'utf8'), stubScript('V2'))
      assert.equal(readFileSync(cacheEtag, 'utf8').trim(), '"etag-v2"')
      assert.deepEqual(readdirSync(cacheDir).sort(), ['ci-lint.etag', 'ci-lint.js'])
    })
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('offline, stalling server, and HTTP 500 fall back to cached copy without overwriting', async () => {
  const { repo, hook, cacheDir } = makeRepoWithHook()
  try {
    mkdirSync(cacheDir, { recursive: true })
    const cacheScript = join(cacheDir, 'ci-lint.js')
    writeFileSync(cacheScript, stubScript('CACHED'))

    // Offline / connection refused.
    const offlineUrl = await getClosedPortUrl()
    const offline = await runHook(hook, repo, {
      CI_LINT_URL: offlineUrl,
      CI_LINT_CACHE_TTL: '0',
      CI_LINT_TIMEOUT: '2',
    })
    assert.equal(offline.status, 0, offline.stderr)
    assert.match(offline.stderr, /falling back to cached copy/)
    assert.match(offline.stdout, /STUB_LINT_CACHED/)
    assert.equal(readFileSync(cacheScript, 'utf8'), stubScript('CACHED'))

    // Stalling server (accepts connection, never responds).
    await withServer(() => {
      // Intentionally hang.
    }, async ({ url }) => {
      const t0 = performance.now()
      const stalled = await runHook(hook, repo, {
        CI_LINT_URL: url,
        CI_LINT_CACHE_TTL: '0',
        CI_LINT_TIMEOUT: '2',
      })
      const elapsed = performance.now() - t0
      assert.equal(stalled.status, 0, stalled.stderr)
      assert.ok(elapsed < 5000, `expected stall timeout < 5000ms, got ${elapsed.toFixed(1)}ms`)
      assert.match(stalled.stderr, /falling back to cached copy/)
      assert.match(stalled.stdout, /STUB_LINT_CACHED/)
      assert.equal(readFileSync(cacheScript, 'utf8'), stubScript('CACHED'))
    })

    // HTTP 500 does not clobber cached script.
    await withServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'text/plain' })
      res.end('server exploded')
    }, async ({ url }) => {
      const err500 = await runHook(hook, repo, {
        CI_LINT_URL: url,
        CI_LINT_CACHE_TTL: '0',
        CI_LINT_TIMEOUT: '2',
      })
      assert.equal(err500.status, 0, err500.stderr)
      assert.match(err500.stderr, /falling back to cached copy/)
      assert.match(err500.stdout, /STUB_LINT_CACHED/)
      assert.equal(readFileSync(cacheScript, 'utf8'), stubScript('CACHED'))
      assert.deepEqual(readdirSync(cacheDir), ['ci-lint.js'])
    })
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('stalling server with no cache fails fast with clear error and leaves cache dir clean', async () => {
  const { repo, hook, cacheDir } = makeRepoWithHook()
  try {
    await withServer(() => {
      // Intentionally hang.
    }, async ({ url }) => {
      const t0 = performance.now()
      const res = await runHook(hook, repo, {
        CI_LINT_URL: url,
        CI_LINT_TIMEOUT: '2',
      })
      const elapsed = performance.now() - t0
      assert.notEqual(res.status, 0, 'expected non-zero exit without cache')
      assert.ok(elapsed < 5000, `expected fail-fast < 5000ms, got ${elapsed.toFixed(1)}ms`)
      assert.match(res.stderr, /no cached copy exists/)
      assert.deepEqual(existsSync(cacheDir) ? readdirSync(cacheDir) : [], [])
    })
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('git worktree shares common hooks cache with zero HTTP requests', async () => {
  const { repo, hook } = makeRepoWithHook()
  const wtBase = mkdtempSync(join(tmpdir(), 'hook-wt-'))
  const wtDir = join(wtBase, 'wt')
  let requestCount = 0

  try {
    writeFileSync(join(repo, 'seed.txt'), 'seed\n')
    git(repo, ['add', 'seed.txt'])
    git(repo, ['commit', '--no-verify', '-q', '-m', 'seed'])
    git(repo, ['worktree', 'add', '-q', '-b', 'wt-cache', wtDir])

    await withServer((_req, res) => {
      requestCount++
      res.writeHead(200, { 'Content-Type': 'text/javascript', ETag: '"wt-v1"' })
      res.end(stubScript('SHARED'))
    }, async ({ url }) => {
      const first = await runHook(hook, repo, { CI_LINT_URL: url })
      assert.equal(first.status, 0, first.stderr)
      assert.match(first.stdout, /STUB_LINT_SHARED/)
      assert.equal(requestCount, 1)

      const second = await runHook(hook, wtDir, { CI_LINT_URL: url, CI_LINT_CACHE_TTL: '86400' })
      assert.equal(second.status, 0, second.stderr)
      assert.match(second.stdout, /Using cached ci-lint\.js/)
      assert.match(second.stdout, /STUB_LINT_SHARED/)
      assert.equal(requestCount, 1)
    })
  } finally {
    try { git(repo, ['worktree', 'remove', '--force', wtDir]) } catch {}
    rmSync(wtBase, { recursive: true, force: true })
    rmSync(repo, { recursive: true, force: true })
  }
})

test('200 without ETag clears stale ci-lint.etag so subsequent requests do not send old If-None-Match', async () => {
  const { repo, hook, cacheDir } = makeRepoWithHook()
  const requests = []
  let mode = 'v1'

  try {
    await withServer((req, res) => {
      const inm = req.headers['if-none-match'] ?? null
      requests.push(inm)
      if (mode === 'v1') {
        res.writeHead(200, { 'Content-Type': 'text/javascript', ETag: '"etag-v1"' })
        res.end(stubScript('V1'))
        return
      }
      if (mode === 'v2-no-etag') {
        res.writeHead(200, { 'Content-Type': 'text/javascript' })
        res.end(stubScript('V2'))
        return
      }
      if (inm === '"etag-v1"') {
        res.writeHead(304, { ETag: '"etag-v1"' })
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/javascript', ETag: '"etag-v3"' })
      res.end(stubScript('V3'))
    }, async ({ url }) => {
      const cacheScript = join(cacheDir, 'ci-lint.js')
      const cacheEtag = join(cacheDir, 'ci-lint.etag')

      const r1 = await runHook(hook, repo, { CI_LINT_URL: url })
      assert.equal(r1.status, 0, r1.stderr)
      assert.equal(readFileSync(cacheScript, 'utf8'), stubScript('V1'))
      assert.equal(readFileSync(cacheEtag, 'utf8').trim(), '"etag-v1"')

      mode = 'v2-no-etag'
      const r2 = await runHook(hook, repo, { CI_LINT_URL: url, CI_LINT_CACHE_TTL: '0' })
      assert.equal(r2.status, 0, r2.stderr)
      assert.match(r2.stdout, /STUB_LINT_V2/)
      assert.equal(readFileSync(cacheScript, 'utf8'), stubScript('V2'))
      assert.equal(existsSync(cacheEtag), false, 'stale ci-lint.etag must be removed after 200 without ETag')
      assert.deepEqual(readdirSync(cacheDir), ['ci-lint.js'])

      mode = 'v3-if-no-stale-etag'
      const r3 = await runHook(hook, repo, { CI_LINT_URL: url, CI_LINT_CACHE_TTL: '0' })
      assert.equal(r3.status, 0, r3.stderr)
      assert.match(r3.stdout, /STUB_LINT_V3/)
      assert.equal(requests[2], null, 'expected no If-None-Match header after stale ETag was cleared')
      assert.equal(readFileSync(cacheScript, 'utf8'), stubScript('V3'))
      assert.equal(readFileSync(cacheEtag, 'utf8').trim(), '"etag-v3"')
    })
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('CI_LINT_REFRESH=1 skips If-None-Match and refreshes even within fresh TTL', async () => {
  const { repo, hook, cacheDir } = makeRepoWithHook()
  const requests = []

  try {
    await withServer((req, res) => {
      const inm = req.headers['if-none-match'] ?? null
      requests.push(inm)
      if (requests.length === 1) {
        res.writeHead(200, { 'Content-Type': 'text/javascript', ETag: '"etag-v1"' })
        res.end(stubScript('V1'))
        return
      }
      if (inm === '"etag-v1"') {
        res.writeHead(304, { ETag: '"etag-v1"' })
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/javascript', ETag: '"etag-v2"' })
      res.end(stubScript('V2'))
    }, async ({ url }) => {
      const cacheScript = join(cacheDir, 'ci-lint.js')
      const cacheEtag = join(cacheDir, 'ci-lint.etag')

      const r1 = await runHook(hook, repo, { CI_LINT_URL: url })
      assert.equal(r1.status, 0, r1.stderr)
      assert.equal(readFileSync(cacheScript, 'utf8'), stubScript('V1'))
      assert.equal(readFileSync(cacheEtag, 'utf8').trim(), '"etag-v1"')

      const r2 = await runHook(hook, repo, {
        CI_LINT_URL: url,
        CI_LINT_CACHE_TTL: '86400',
        CI_LINT_REFRESH: '1',
      })
      assert.equal(r2.status, 0, r2.stderr)
      assert.match(r2.stdout, /STUB_LINT_V2/)
      assert.equal(requests.length, 2)
      assert.equal(requests[1], null, 'expected CI_LINT_REFRESH=1 to omit If-None-Match')
      assert.equal(readFileSync(cacheScript, 'utf8'), stubScript('V2'))
      assert.equal(readFileSync(cacheEtag, 'utf8').trim(), '"etag-v2"')
    })
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('invalid JS HTML 200 response preserves cache and ETag, and fails fast without cache', async () => {
  const { repo, hook, cacheDir } = makeRepoWithHook()
  const { repo: emptyRepo, hook: emptyHook, cacheDir: emptyCacheDir } = makeRepoWithHook()

  try {
    mkdirSync(cacheDir, { recursive: true })
    const cacheScript = join(cacheDir, 'ci-lint.js')
    const cacheEtag = join(cacheDir, 'ci-lint.etag')
    writeFileSync(cacheScript, stubScript('V1'))
    writeFileSync(cacheEtag, '"etag-v1"\n')

    await withServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html', ETag: '"etag-bad"' })
      res.end('<!DOCTYPE html><html><body>portal</body></html>\n')
    }, async ({ url }) => {
      const cached = await runHook(hook, repo, {
        CI_LINT_URL: url,
        CI_LINT_CACHE_TTL: '86400',
        CI_LINT_REFRESH: '1',
      })
      assert.equal(cached.status, 0, cached.stderr)
      assert.match(cached.stderr, /falling back to cached copy/)
      assert.match(cached.stdout, /STUB_LINT_V1/)
      assert.equal(readFileSync(cacheScript, 'utf8'), stubScript('V1'))
      assert.equal(readFileSync(cacheEtag, 'utf8').trim(), '"etag-v1"')
      assert.deepEqual(readdirSync(cacheDir).sort(), ['ci-lint.etag', 'ci-lint.js'])

      const uncached = await runHook(emptyHook, emptyRepo, { CI_LINT_URL: url })
      assert.notEqual(uncached.status, 0, 'expected non-zero exit for invalid HTML with no cache')
      assert.match(uncached.stderr, /no cached copy exists/)
      assert.deepEqual(existsSync(emptyCacheDir) ? readdirSync(emptyCacheDir) : [], [])
    })
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(emptyRepo, { recursive: true, force: true })
  }
})
