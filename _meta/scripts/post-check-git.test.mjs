// Tests for batched git state checks in post-check.mjs.
// Run: node --test _meta/scripts/post-check-git.test.mjs

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const CHECK = join(dirname(fileURLToPath(import.meta.url)), 'post-check.mjs')
const REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()

const NOTE_WITH_MISSING_PNG = [
  '---',
  'title: Missing raster fixture',
  'description: A fixture post referencing a raster removed after merge.',
  '---',
  '',
  '![Diagram {#fig-demo}](assets/missing.png \'Diagram. Caption sentence.\')',
  '',
].join('\n')

function git(cwd, args) {
  return execFileSync(REAL_GIT, args, { cwd, encoding: 'utf8' })
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'post-check-git-'))
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.name', 'Test User'])
  git(dir, ['config', 'user.email', 'test@example.com'])
  return dir
}

function commitFile(repo, rel, content = NOTE_WITH_MISSING_PNG) {
  const full = join(repo, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
  git(repo, ['add', '--', rel])
  git(repo, ['commit', '-q', '-m', `add ${rel}`])
  return full
}

function makeGitShim(baseDir) {
  const shimDir = join(baseDir, 'git-shim')
  const logFile = join(baseDir, 'git-forks.log')
  mkdirSync(shimDir, { recursive: true })
  writeFileSync(logFile, '')
  const shim = join(shimDir, 'git')
  writeFileSync(shim, `#!/bin/sh\necho "$*" >> "${logFile}"\nexec "${REAL_GIT}" "$@"\n`)
  chmodSync(shim, 0o755)
  return {
    env: { ...process.env, PATH: `${shimDir}:${process.env.PATH}` },
    forks: () => readFileSync(logFile, 'utf8').split('\n').filter(Boolean),
  }
}

function runCheck(cwd, files, env = process.env) {
  const r = spawnSync(process.execPath, [CHECK, ...files], { cwd, env, encoding: 'utf8' })
  assert.equal(r.status, 0, `post-check failed: ${r.stderr}`)
  return r.stdout
}

test('untracked file reports WARN asset-missing', () => {
  const repo = makeRepo()
  try {
    commitFile(repo, 'seed.md', '---\ntitle: Seed\ndescription: Seed note.\n---\n\nSeed.\n')
    writeFileSync(join(repo, 'untracked.md'), NOTE_WITH_MISSING_PNG)
    const out = runCheck(repo, ['untracked.md'])
    assert.match(out, /^WARN asset-missing untracked\.md:/m, out)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('clean committed tracked file reports PASS for missing raster', () => {
  const repo = makeRepo()
  try {
    commitFile(repo, 'clean.md')
    const out = runCheck(repo, ['clean.md'])
    assert.match(out, /^PASS clean\.md$/m, out)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('modified tracked file (unstaged) reports WARN asset-missing', () => {
  const repo = makeRepo()
  try {
    commitFile(repo, 'dirty.md')
    writeFileSync(join(repo, 'dirty.md'), NOTE_WITH_MISSING_PNG + '\nEdited.\n')
    const out = runCheck(repo, ['dirty.md'])
    assert.match(out, /^WARN asset-missing dirty\.md:/m, out)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('modified tracked file (staged) reports WARN asset-missing', () => {
  const repo = makeRepo()
  try {
    commitFile(repo, 'staged-mod.md')
    writeFileSync(join(repo, 'staged-mod.md'), NOTE_WITH_MISSING_PNG + '\nStaged edit.\n')
    git(repo, ['add', '--', 'staged-mod.md'])
    const out = runCheck(repo, ['staged-mod.md'])
    assert.match(out, /^WARN asset-missing staged-mod\.md:/m, out)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('newly staged file not yet in HEAD reports WARN asset-missing', () => {
  const repo = makeRepo()
  try {
    commitFile(repo, 'seed.md', '---\ntitle: Seed\ndescription: Seed note.\n---\n\nSeed.\n')
    writeFileSync(join(repo, 'new-staged.md'), NOTE_WITH_MISSING_PNG)
    git(repo, ['add', '--', 'new-staged.md'])
    const out = runCheck(repo, ['new-staged.md'])
    assert.match(out, /^WARN asset-missing new-staged\.md:/m, out)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('unborn repo with zero commits does not crash and reports WARN asset-missing', () => {
  const repo = makeRepo()
  try {
    writeFileSync(join(repo, 'unborn.md'), NOTE_WITH_MISSING_PNG)
    git(repo, ['add', '--', 'unborn.md'])
    const out = runCheck(repo, ['unborn.md'])
    assert.match(out, /^WARN asset-missing unborn\.md:/m, out)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('file outside any git repo reports WARN asset-missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'post-check-nogit-'))
  try {
    const file = join(dir, 'outside.md')
    writeFileSync(file, NOTE_WITH_MISSING_PNG)
    const out = runCheck(dir, [file])
    assert.match(out, /^WARN asset-missing .*outside\.md:/m, out)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('special paths (spaces, single quote, double quote, Unicode) preserve exact state', () => {
  const repo = makeRepo()
  try {
    const cleanPaths = [
      'notes/with spaces.md',
      "notes/member's note.md",
      'notes/quoted "title".md',
      'notes/tiếng-việt-bài-viết.md',
    ]
    const dirtyPaths = [
      'dirty/with spaces.md',
      "dirty/member's note.md",
      'dirty/quoted "title".md',
      'dirty/tiếng-việt-sửa.md',
    ]
    const untrackedPath = 'untracked/mới "quote" \'s.md'

    for (const rel of cleanPaths) commitFile(repo, rel)
    for (const rel of dirtyPaths) {
      commitFile(repo, rel)
      writeFileSync(join(repo, rel), NOTE_WITH_MISSING_PNG + '\nChanged.\n')
    }
    mkdirSync(dirname(join(repo, untrackedPath)), { recursive: true })
    writeFileSync(join(repo, untrackedPath), NOTE_WITH_MISSING_PNG)

    const out = runCheck(repo, [...cleanPaths, ...dirtyPaths, untrackedPath])
    for (const rel of cleanPaths) {
      assert.ok(out.includes(`PASS ${rel}\n`), `expected PASS for ${rel}:\n${out}`)
    }
    for (const rel of [...dirtyPaths, untrackedPath]) {
      assert.ok(out.includes(`WARN asset-missing ${rel}:`), `expected WARN asset-missing for ${rel}:\n${out}`)
    }
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('multi-file batch forks git exactly twice', () => {
  const repo = makeRepo()
  const shimBase = mkdtempSync(join(tmpdir(), 'post-check-shim-'))
  try {
    const files = []
    for (let i = 0; i < 28; i++) {
      const rel = `batch/note-${String(i).padStart(2, '0')}.md`
      const full = join(repo, rel)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, NOTE_WITH_MISSING_PNG)
      files.push(rel)
    }
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'add batch notes'])

    writeFileSync(join(repo, files[3]), NOTE_WITH_MISSING_PNG + '\nDirty.\n')
    writeFileSync(join(repo, files[11]), NOTE_WITH_MISSING_PNG + '\nStaged dirty.\n')
    git(repo, ['add', '--', files[11]])
    const untracked = 'batch/untracked.md'
    writeFileSync(join(repo, untracked), NOTE_WITH_MISSING_PNG)

    const shim = makeGitShim(shimBase)
    const out = runCheck(repo, [...files, untracked], shim.env)
    const forks = shim.forks()
    assert.equal(forks.length, 2, `expected exactly 2 git forks, got ${forks.length}: ${JSON.stringify(forks)}`)

    for (let i = 0; i < files.length; i++) {
      if (i === 3 || i === 11) {
        assert.ok(out.includes(`WARN asset-missing ${files[i]}:`), `expected WARN for ${files[i]}`)
      } else {
        assert.ok(out.includes(`PASS ${files[i]}\n`), `expected PASS for ${files[i]}`)
      }
    }
    assert.ok(out.includes(`WARN asset-missing ${untracked}:`))
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(shimBase, { recursive: true, force: true })
  }
})

test('git worktree handles clean and modified files with exactly 2 git forks', () => {
  const mainRepo = makeRepo()
  const wtBase = mkdtempSync(join(tmpdir(), 'post-check-wt-'))
  const wtDir = join(wtBase, 'wt')
  const shimBase = mkdtempSync(join(tmpdir(), 'post-check-wt-shim-'))
  try {
    commitFile(mainRepo, 'a.md')
    commitFile(mainRepo, 'b.md')
    git(mainRepo, ['worktree', 'add', '-q', '-b', 'wt-branch', wtDir])
    writeFileSync(join(wtDir, 'b.md'), NOTE_WITH_MISSING_PNG + '\nWorktree edit.\n')

    const shim = makeGitShim(shimBase)
    const out = runCheck(wtDir, ['a.md', 'b.md'], shim.env)
    assert.ok(out.includes('PASS a.md\n'), out)
    assert.ok(out.includes('WARN asset-missing b.md:'), out)
    const forks = shim.forks()
    assert.equal(forks.length, 2, `expected exactly 2 git forks in worktree, got ${forks.length}: ${JSON.stringify(forks)}`)
  } finally {
    try { git(mainRepo, ['worktree', 'remove', '--force', wtDir]) } catch {}
    rmSync(wtBase, { recursive: true, force: true })
    rmSync(shimBase, { recursive: true, force: true })
    rmSync(mainRepo, { recursive: true, force: true })
  }
})
