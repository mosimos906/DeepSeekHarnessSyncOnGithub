/**
 * Chunked large-file transport: a file above the threshold becomes a descriptor
 * plus fixed-size blobs, pull reassembles it, an unchanged rerun is a no-op,
 * and replacing/shrinking it removes the old chunks. Also verifies that the
 * old 24 MiB collection cap no longer drops a session log, that chunked
 * sessions participate in plan/pull comparison, and that a missing chunk
 * becomes a reported failure instead of a silent skip.
 *
 *   node test/chunking.mjs
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { planSync, pullNow, pushNow } from '../lib/engine.js'
import { BlobUploadError } from '../lib/github.js'
import { scanLocalSessions } from '../lib/vault.js'
import {
  CHUNK_MAGIC,
  CHUNK_MIN_SIZE_BYTES,
  CHUNK_ROOT,
  CHUNK_SIZE_BYTES,
  CHUNK_THRESHOLD_BYTES,
  isChunkStoragePath,
  packVaultFiles,
  readVaultFile,
} from '../lib/chunks.js'
import { gitBlobId } from '../lib/util.js'

const results = []
async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`  ✓ ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`  ✗ ${name}\n      ${error?.stack ?? error}`)
  }
}

function fakeVault(behavior = {}) {
  const blobs = new Map()
  const tree = new Map()
  const commits = []
  let pushCalls = 0
  return {
    repo: 'owner/vault',
    branch: 'main',
    uploads: [],
    commits,
    get pushCalls() {
      return pushCalls
    },
    async headTree() {
      return { commit: commits.at(-1)?.sha, entries: new Map(tree) }
    },
    async blob(sha) {
      const value = blobs.get(sha)
      if (value === undefined) throw new Error(`no blob ${sha}`)
      return value
    },
    async pushFiles(files, message, options = {}) {
      pushCalls += 1
      if (behavior.failBlobFirst === true && pushCalls === 1) {
        throw new BlobUploadError(new TypeError('simulated network failure'), 'chunk', 1024)
      }
      const written = []
      const skipped = []
      const removed = []
      const dropped = new Set(behavior.dropPaths ?? [])
      for (const path of options.remove ?? []) {
        if (tree.delete(path)) removed.push(path)
      }
      for (const [path, value] of files) {
        const bytes = Buffer.from(value)
        const id = gitBlobId(bytes)
        if (tree.get(path) === id) {
          skipped.push(path)
          continue
        }
        written.push(path)
        this.uploads.push({ path, bytes: bytes.length })
        if (dropped.has(path)) continue
        blobs.set(id, bytes)
        tree.set(path, id)
      }
      if (written.length === 0 && removed.length === 0) {
        return { commit: commits.at(-1)?.sha ?? null, written, skipped, removed }
      }
      const sha = `commit-${commits.length + 1}`
      commits.push({ sha, message })
      return { commit: sha, written, skipped, removed }
    },
    blobFor(path) {
      return blobs.get(tree.get(path))
    },
    paths() {
      return [...tree.keys()]
    },
    removePath(path) {
      const sha = tree.get(path)
      tree.delete(path)
      return sha
    },
    restorePath(path, sha) {
      tree.set(path, sha)
    },
  }
}

async function makeHome(root, name, { attachments = false } = {}) {
  const home = join(root, name)
  await mkdir(join(home, 'sessions'), { recursive: true })
  await mkdir(join(home, 'storages'), { recursive: true })
  await mkdir(join(home, 'profiles', 'desktop'), { recursive: true })
  if (attachments) await mkdir(join(home, 'attachments'), { recursive: true })
  return home
}

const ATTACHMENTS_ONLY = {
  sections: {
    sessions: false,
    workspaces: false,
    presets: false,
    plugins: false,
    prompt: false,
    credentials: false,
    attachments: true,
  },
}

const SESSIONS_ONLY = {
  sections: {
    sessions: true,
    workspaces: false,
    presets: false,
    plugins: false,
    prompt: false,
    credentials: false,
    attachments: false,
  },
}

function makePlainSession({ id, events, padding = '' }) {
  const header = JSON.stringify({
    type: 'session',
    version: 4,
    id,
    createdAt: 1_700_000_000_000,
    isSeeded: false,
    delegationDepth: 0,
  })
  const lines = [header]
  for (const event of events) lines.push(JSON.stringify(event))
  return Buffer.from(`${lines.join('\n')}\n${padding}`, 'utf8')
}

function userEvent(seq, text) {
  return {
    type: 'user/message',
    seq,
    time: 1_700_000_000_000 + seq * 1000,
    data: { role: 'user', content: [{ type: 'text', text }], id: `m${seq}` },
  }
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-github-sync-chunks-'))
  try {
    await check('packing creates a descriptor and chunks that read back byte-identically', async () => {
      const big = Buffer.from(Array.from({ length: 300 }, (_, index) => index % 251))
      const small = Buffer.from('{"unit":{"name":"workspace"}}\n')
      const files = new Map([
        ['attachments/test.bin', big],
        ['storages/workspace.json', small],
        ['vault.json', Buffer.from('{"kind":"dsh-sync-station"}\n')],
      ])
      const packed = packVaultFiles(files, { chunkThreshold: 100, chunkSize: 64 })
      assert.equal(packed.chunkedFiles, 1)
      assert.equal(packed.chunkCount, Math.ceil(big.length / 64))
      assert.ok(packed.files.get('attachments/test.bin').subarray(0, CHUNK_MAGIC.length).toString() === CHUNK_MAGIC)
      assert.ok([...packed.files.keys()].some(isChunkStoragePath))
      const chunkPaths = [...packed.files.keys()].filter(isChunkStoragePath)
      assert.equal(chunkPaths.length, packed.chunkCount)
      for (const path of chunkPaths) assert.ok(packed.files.get(path).length <= 64)
      assert.equal(packed.files.get('storages/workspace.json').toString(), small.toString())
      assert.equal(packed.files.get('vault.json').toString(), '{"kind":"dsh-sync-station"}\n')

      const entries = new Map()
      const blobs = new Map()
      for (const [path, bytes] of packed.files) {
        const id = gitBlobId(bytes)
        entries.set(path, id)
        blobs.set(id, bytes)
      }
      const remote = { blob: async (sha) => blobs.get(sha) }
      assert.deepEqual(await readVaultFile(remote, { entries }, 'attachments/test.bin'), big)
      assert.deepEqual(await readVaultFile(remote, { entries }, 'storages/workspace.json'), small)

      const missing = new Map(entries)
      missing.delete(chunkPaths[0])
      await assert.rejects(
        () => readVaultFile(remote, { entries: missing }, 'attachments/test.bin'),
        (error) => error.message.includes('incomplete') && error.message.includes('Nothing was installed'),
      )

      const unchanged = packVaultFiles(files, { chunkThreshold: 100, chunkSize: 64 })
      const again = packVaultFiles(files, { previousEntries: entries, chunkThreshold: 100, chunkSize: 64 })
      assert.deepEqual([...again.files.keys()], [...unchanged.files.keys()])
      assert.deepEqual(again.removals, [])

      const replaced = Buffer.from('a different but still large payload'.repeat(8))
      const changed = packVaultFiles(new Map([['attachments/test.bin', replaced]]), {
        previousEntries: entries,
        chunkThreshold: 100,
        chunkSize: 64,
      })
      assert.ok(changed.removals.length > 0)
      assert.ok(changed.removals.every(isChunkStoragePath))
      for (const path of chunkPaths) assert.ok(!changed.files.has(path))
    })

    await check('a session log over the old 24 MiB cap is still collected', async () => {
      const home = await makeHome(root, 'large-session-home')
      const dir = join(home, 'sessions', '--project--', 'session-large')
      await mkdir(dir, { recursive: true })
      const header = JSON.stringify({ type: 'session', version: 4, id: 'session-large', createdAt: 1_700_000_000_000, cwd: 'C:\\project' }) + '\n'
      const prefix = '{"type":"user/message","seq":1,"time":1700000001000,"data":{"text":"'
      const suffix = '"}}\n'
      const bytes = Buffer.concat([
        Buffer.from(header),
        Buffer.from(prefix),
        Buffer.alloc(24 * 1024 * 1024 + 1, 0x78),
        Buffer.from(suffix),
      ])
      assert.ok(bytes.length > 24 * 1024 * 1024)
      await writeFile(join(dir, 'session.v4.jsonl'), bytes)
      const scan = await scanLocalSessions({ home })
      assert.equal(scan.sessions.length, 1)
      assert.equal(scan.sessions[0].bytes.length, bytes.length)
    })

    await check('attachments above the threshold round-trip, update, and shrink without leaving old chunks', async () => {
      const homeA = await makeHome(root, 'home-a', { attachments: true })
      const homeB = await makeHome(root, 'home-b')
      const homeC = await makeHome(root, 'home-c')
      const original = Buffer.from(Array.from({ length: 200 }, (_, index) => (index * 7) % 256))
      await writeFile(join(homeA, 'attachments', 'big.bin'), original)
      const remote = fakeVault()
      const settings = { chunkThreshold: 32, chunkSize: 16 }

      const first = await pushNow({
        vault: remote,
        home: homeA,
        profile: 'desktop',
        config: ATTACHMENTS_ONLY,
        ...settings,
      })
      assert.equal(first.manifest.version, 4)
      assert.equal(first.manifest.chunking.chunkBytes, 16)
      assert.equal(first.manifest.chunking.thresholdBytes, 32)
      assert.equal(first.chunkedFiles, 1)
      assert.equal(first.chunkCount, Math.ceil(original.length / 16))
      assert.ok(first.written.includes('attachments/big.bin'))
      assert.ok(first.writtenLogical.includes('attachments/big.bin'))
      assert.ok(!first.writtenLogical.some(isChunkStoragePath))
      assert.ok(remote.paths().some((path) => path.startsWith(`${CHUNK_ROOT}/`)))

      const second = await pushNow({
        vault: remote,
        home: homeA,
        profile: 'desktop',
        config: ATTACHMENTS_ONLY,
        ...settings,
      })
      assert.equal(second.noChanges, true)
      assert.equal(remote.commits.length, 1)
      assert.equal(second.written.length, 0)

      const pulled = await pullNow({
        vault: remote,
        home: homeB,
        profile: 'desktop',
        config: ATTACHMENTS_ONLY,
        liveSessionIds: new Set(),
      })
      assert.deepEqual(pulled.failed, [])
      assert.deepEqual(await readFile(join(homeB, 'attachments', 'big.bin')), original)

      const firstChunk = remote.paths().find(isChunkStoragePath)
      const savedSha = remote.removePath(firstChunk)
      const missingChunkPull = await pullNow({
        vault: remote,
        home: homeC,
        profile: 'desktop',
        config: ATTACHMENTS_ONLY,
        liveSessionIds: new Set(),
      })
      assert.equal(missingChunkPull.failed.length, 1)
      assert.equal(missingChunkPull.failed[0].path, 'attachments/big.bin')
      assert.ok(missingChunkPull.failed[0].reason.includes('incomplete'))
      await assert.rejects(readFile(join(homeC, 'attachments', 'big.bin')))
      remote.restorePath(firstChunk, savedSha)

      const replacement = Buffer.from(Array.from({ length: 200 }, (_, index) => (index * 11 + 3) % 256))
      await writeFile(join(homeA, 'attachments', 'big.bin'), replacement)
      const changed = await pushNow({
        vault: remote,
        home: homeA,
        profile: 'desktop',
        config: ATTACHMENTS_ONLY,
        ...settings,
      })
      assert.equal(changed.noChanges, false)
      assert.equal(changed.removedChunks, Math.ceil(original.length / 16))
      assert.ok(remote.paths().filter(isChunkStoragePath).length === Math.ceil(replacement.length / 16))
      assert.deepEqual(
        await readFile(join(homeB, 'attachments', 'big.bin')),
        original,
        'the other device keeps its copy until it pulls again',
      )

      const small = Buffer.from('now below the threshold\n')
      await writeFile(join(homeA, 'attachments', 'big.bin'), small)
      const shrunk = await pushNow({
        vault: remote,
        home: homeA,
        profile: 'desktop',
        config: ATTACHMENTS_ONLY,
        ...settings,
      })
      assert.equal(shrunk.noChanges, false)
      assert.equal(shrunk.chunkedFiles, 0)
      assert.equal(shrunk.removedChunks, Math.ceil(replacement.length / 16))
      assert.equal(remote.paths().filter(isChunkStoragePath).length, 0)
      assert.equal(shrunk.manifest.version, 4, 'the chunked/environment format marker stays sticky')
      assert.deepEqual(await readFile(join(homeB, 'attachments', 'big.bin')), original)
    })

    await check('a chunked session is compared by plan and reassembled by pull', async () => {
      const homeA = await makeHome(root, 'session-a')
      const homeB = await makeHome(root, 'session-b')
      const sessionDir = join(homeA, 'sessions', '--project--', 'session-chunked')
      await mkdir(sessionDir, { recursive: true })
      const sessionPath = join(sessionDir, 'session.v4.jsonl')
      const firstBytes = makePlainSession({
        id: 'session-chunked',
        events: [userEvent(0, `hello ${'x'.repeat(300)}`)],
      })
      await writeFile(sessionPath, firstBytes)
      const remote = fakeVault()
      const settings = { chunkThreshold: 64, chunkSize: 32 }

      const pushed = await pushNow({
        vault: remote,
        home: homeA,
        profile: 'desktop',
        config: SESSIONS_ONLY,
        workspaceMapping: false,
        ...settings,
      })
      assert.equal(pushed.manifest.version, 3)
      assert.equal(pushed.chunkedFiles, 1)
      assert.ok(remote.paths().some((path) => path.startsWith(`${CHUNK_ROOT}/`)))
      const remoteSession = 'sessions/--project--/session-chunked/session.v4.jsonl'
      assert.ok(remote.paths().includes(remoteSession))

      const planned = await planSync({
        vault: remote,
        home: homeB,
        profile: 'desktop',
        workspaceMapping: false,
      })
      assert.equal(planned.counts.pullNew, 1)
      const pulled = await pullNow({
        vault: remote,
        home: homeB,
        profile: 'desktop',
        config: SESSIONS_ONLY,
        workspaceMapping: false,
        liveSessionIds: new Set(),
      })
      assert.deepEqual(pulled.failed, [])
      assert.deepEqual(await readFile(join(homeB, 'sessions', '--project--', 'session-chunked', 'session.v4.jsonl')), firstBytes)

      const secondBytes = makePlainSession({
        id: 'session-chunked',
        events: [userEvent(0, `hello ${'x'.repeat(300)}`), userEvent(1, 'appended')],
      })
      await writeFile(sessionPath, secondBytes)
      const appended = await pushNow({
        vault: remote,
        home: homeA,
        profile: 'desktop',
        config: SESSIONS_ONLY,
        workspaceMapping: false,
        ...settings,
      })
      assert.equal(appended.chunkedFiles, 1)
      const plannedAhead = await planSync({
        vault: remote,
        home: homeB,
        profile: 'desktop',
        workspaceMapping: false,
      })
      assert.equal(plannedAhead.counts.pullAhead, 1)
      const pulledAhead = await pullNow({
        vault: remote,
        home: homeB,
        profile: 'desktop',
        config: SESSIONS_ONLY,
        workspaceMapping: false,
        liveSessionIds: new Set(),
      })
      assert.deepEqual(pulledAhead.failed, [])
      assert.deepEqual(await readFile(join(homeB, 'sessions', '--project--', 'session-chunked', 'session.v4.jsonl')), secondBytes)

      remote.removePath(remoteSession)
      const missingSession = await pullNow({
        vault: remote,
        home: homeB,
        profile: 'desktop',
        config: SESSIONS_ONLY,
        workspaceMapping: false,
        liveSessionIds: new Set(),
      })
      assert.equal(missingSession.failed.length, 1)
      assert.ok(missingSession.failed[0].reason.includes('missing from the repository tree'))
    })

    await check('files that cannot be collected stop the push before anything is uploaded', async () => {
      const home = await makeHome(root, 'warning-home')
      const remote = fakeVault()
      await assert.rejects(
        () => pushNow({
          vault: remote,
          home,
          profile: 'desktop',
          config: {
            sections: {
              sessions: false,
              workspaces: false,
              presets: false,
              plugins: false,
              prompt: true,
              credentials: false,
              attachments: false,
            },
          },
        }),
        (error) => error.code === 'push-incomplete'
          && error.warnings.some((warning) => warning.includes('prompt-inject.md was not found')),
      )
      assert.equal(remote.pushCalls, 0)
      assert.equal(remote.uploads.length, 0)
      assert.equal(remote.commits.length, 0)
    })

    await check('a session directory with no log stops the push instead of being omitted', async () => {
      const home = await makeHome(root, 'empty-session-home')
      await mkdir(join(home, 'sessions', '--project--', 'empty-session'), { recursive: true })
      const remote = fakeVault()
      await assert.rejects(
        () => pushNow({
          vault: remote,
          home,
          profile: 'desktop',
          config: SESSIONS_ONLY,
          workspaceMapping: false,
        }),
        (error) => error.code === 'push-incomplete'
          && error.warnings.some((warning) => warning.includes('empty-session') && warning.includes('no session log')),
      )
      assert.equal(remote.pushCalls, 0)
      assert.equal(remote.commits.length, 0)
    })

    await check('a failed blob upload retries the push with smaller chunks', async () => {
      const home = await makeHome(root, 'adaptive-home', { attachments: true })
      await writeFile(join(home, 'attachments', 'adaptive.bin'), Buffer.alloc(4096, 0x5a))
      const remote = fakeVault({ failBlobFirst: true })
      const result = await pushNow({
        vault: remote,
        home,
        profile: 'desktop',
        config: ATTACHMENTS_ONLY,
        chunkSize: 1024,
        chunkThreshold: 1024,
        minChunkSize: 512,
      })
      assert.equal(remote.pushCalls, 2, 'the failed transport attempt is retried')
      assert.equal(result.adaptiveChunkRetries, 1)
      assert.equal(result.chunkSize, 512)
      assert.equal(result.manifest.chunking.chunkBytes, 512)
      assert.equal(result.chunkedFiles, 1)
      assert.equal(result.chunkCount, 8)
      assert.equal(result.verified, true)

      const commitsBefore = remote.commits.length
      const stable = await pushNow({
        vault: remote,
        home,
        profile: 'desktop',
        config: ATTACHMENTS_ONLY,
      })
      assert.equal(stable.noChanges, true)
      assert.equal(stable.chunkSize, 512, 'the next default push keeps the repository’s smaller chunk layout')
      assert.equal(stable.chunkCount, 8)
      assert.equal(remote.commits.length, commitsBefore, 'following the remote chunk size avoids a re-chunk commit')
    })

    await check('a push whose remote tree is missing a file is rejected', async () => {
      const home = await makeHome(root, 'verify-home', { attachments: true })
      await writeFile(join(home, 'attachments', 'must-exist.bin'), Buffer.from('the whole point of the push'))
      const remote = fakeVault({ dropPaths: ['attachments/must-exist.bin'] })
      await assert.rejects(
        () => pushNow({
          vault: remote,
          home,
          profile: 'desktop',
          config: ATTACHMENTS_ONLY,
          chunkSize: 1024,
          chunkThreshold: 1024,
        }),
        (error) => error.code === 'push-verification' && /Remote verification failed/.test(error.message),
      )
      assert.equal(remote.pushCalls, 1)
      assert.ok(remote.paths().includes('attachments/must-exist.bin') === false)
    })

    await check('chunk dimensions stay within the unstable-network budget', async () => {
      assert.equal(CHUNK_SIZE_BYTES, 1024 * 1024)
      assert.equal(CHUNK_THRESHOLD_BYTES, CHUNK_SIZE_BYTES)
      assert.equal(CHUNK_MIN_SIZE_BYTES, 256 * 1024)
      assert.ok(CHUNK_ROOT.startsWith('.dsh-sync/'))
    })
  } finally {
    const failed = results.filter((entry) => entry.ok === false)
    console.log(`\n${results.length - failed.length}/${results.length} chunking checks passed`)
    if (failed.length > 0) process.exitCode = 1
    await rm(root, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error('chunking test failed:', error)
  process.exitCode = 1
})
