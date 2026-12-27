/**
 * DSH 0.4 workspace-environment compatibility.
 *
 * DSH 0.4 stores workspace.json as domain version 3: a workspace names a
 * default environment and the environment owns an ordered directory list. It
 * also records that environment id inside session logs. Every device creates
 * its own random ids when migrating, so the vault must carry portable ids and
 * translate them at the boundary. These checks cover both directions, the
 * secondary-directory cwd token, no-op pushes with differing local ids, an
 * environment-resource update, and reading an older format-3 vault.
 *
 *   node test/workspace-v3.mjs
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { planSync, pullNow, pushNow } from '../lib/engine.js'
import { projectKey, encodeSegment } from '../lib/paths.js'
import { decodeLog, scanZstdFrames } from '../lib/session-log.js'
import { readSessionHeader, rewriteSessionReferences } from '../lib/session-map.js'
import { gitBlobId, sha256 } from '../lib/util.js'
import {
  canonicalEnvironmentId,
  canonicalizeWorkspaceEnvironments,
  normalizeWorkspaceDocument,
  serializeWorkspaceDocument,
} from '../lib/workspace-map.js'

const ZSTD_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }

function frame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), ZSTD_OPTIONS)
}

function userEvent(seq, text) {
  return {
    type: 'user/message',
    seq,
    time: 1_700_000_000_000 + seq * 1000,
    data: { role: 'user', content: [{ type: 'text', text }], id: `m${seq}` },
  }
}

function environmentEvent(seq, id) {
  return {
    type: 'environment/change',
    seq,
    time: 1_700_000_000_000 + seq * 1000,
    data: { id },
  }
}

function makeSessionLog({ id, cwd, events }) {
  const header = JSON.stringify({
    type: 'session',
    version: 4,
    id,
    createdAt: 1_700_000_000_000,
    cwd,
    isSeeded: false,
    delegationDepth: 0,
  })
  return Buffer.concat([frame(`${header}\n`), ...events.map((event) => frame(`${JSON.stringify(event)}\n`))])
}

async function writeSession(home, { id, cwd, events }) {
  const dir = join(home, 'sessions', projectKey(cwd), encodeSegment(id))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), makeSessionLog({ id, cwd, events }))
}

function environmentRecord(resources, createdAt, updatedAt) {
  return {
    resources: resources.map((resource) => ({ kind: 'dir', path: resource })),
    createdAt,
    updatedAt: updatedAt ?? createdAt,
  }
}

async function writeWorkspace(home, options) {
  const {
    workspaceId,
    environmentId,
    title,
    resources,
    sessionIds,
    createdAt,
    updatedAt,
    environmentCreatedAt,
    environmentUpdatedAt,
  } = options
  const document = {
    unit: { name: 'workspace', version: 3 },
    global: {
      initialized: true,
      workspaceIds: [workspaceId],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
    tables: {
      workspaces: {
        [workspaceId]: {
          title,
          defaultEnvironmentId: environmentId,
          sessionIds,
          createdAt,
          updatedAt,
        },
      },
      environments: {
        [environmentId]: environmentRecord(resources, environmentCreatedAt ?? createdAt, environmentUpdatedAt),
      },
    },
  }
  await mkdir(join(home, 'storages'), { recursive: true })
  await writeFile(join(home, 'storages', 'workspace.json'), `${JSON.stringify(document, undefined, 2)}\n`)
  return document
}

async function readRawWorkspace(home) {
  return JSON.parse(await readFile(join(home, 'storages', 'workspace.json'), 'utf8'))
}

function environmentIdsInSession(bytes) {
  let text
  try {
    text = decodeLog(bytes, 'zstd')
  } catch {
    text = decodeLog(bytes, 'none')
  }
  const ids = []
  for (const line of text.split('\n').slice(1)) {
    if (!line.trim()) continue
    const event = JSON.parse(line)
    if (event.type === 'environment/change') ids.push(event.data.id)
  }
  return ids
}

function fakeVault() {
  const blobs = new Map()
  const tree = new Map()
  const commits = []
  return {
    repo: 'owner/vault',
    branch: 'main',
    commits,
    async headTree() {
      return { commit: commits.at(-1)?.sha, entries: new Map(tree) }
    },
    async blob(sha) {
      const value = blobs.get(sha)
      if (value === undefined) throw new Error(`no blob ${sha}`)
      return value
    },
    async pushFiles(files, message, options = {}) {
      const written = []
      const skipped = []
      const removed = []
      for (const [filePath, bytes] of files) {
        const id = gitBlobId(Buffer.from(bytes))
        if (tree.get(filePath) === id) {
          skipped.push(filePath)
          continue
        }
        blobs.set(id, Buffer.from(bytes))
        tree.set(filePath, id)
        written.push(filePath)
      }
      for (const removedPath of options.remove ?? []) {
        if (!files.has(removedPath) && tree.delete(removedPath)) removed.push(removedPath)
      }
      if (written.length === 0 && removed.length === 0) {
        return { commit: commits.at(-1)?.sha ?? null, written, skipped, removed }
      }
      const sha = `commit-${commits.length + 1}`
      commits.push({ sha, message })
      return { commit: sha, written, skipped, removed }
    },
    blobFor(filePath) {
      return blobs.get(tree.get(filePath))
    },
  }
}

async function makeHome(root, name) {
  const home = join(root, name)
  await mkdir(join(home, 'sessions'), { recursive: true })
  await mkdir(join(home, 'storages'), { recursive: true })
  await mkdir(join(home, 'profiles', 'desktop'), { recursive: true })
  return home
}

const SECTION_CONFIG = {
  sections: {
    sessions: true,
    workspaces: true,
    presets: false,
    plugins: false,
    prompt: false,
    credentials: false,
    attachments: false,
  },
}

async function main() {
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

  const root = await mkdtemp(join(tmpdir(), 'dsh-github-sync-v3-'))
  const homeA = await makeHome(root, 'home-a')
  const homeB = await makeHome(root, 'home-b')
  const rootA = join(root, 'pc-a')
  const rootB = join(root, 'pc-b')
  const mainA = join(rootA, 'ProjectX')
  const extraA = join(rootA, 'Shared')
  const docsA = join(rootA, 'Docs')
  const extraCwdA = join(extraA, 'src')
  const mainB = join(rootB, 'ProjectX')
  const extraB = join(rootB, 'Shared')
  const docsB = join(rootB, 'Docs')
  const extraCwdB = join(extraB, 'src')
  for (const directory of [mainA, extraA, docsA, extraCwdA, mainB, extraB, extraCwdB]) {
    await mkdir(directory, { recursive: true })
  }

  const workspaceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const environmentA = '11111111-1111-4111-8111-111111111111'
  const environmentB = '22222222-2222-4222-8222-222222222222'
  const canonicalEnvironment = canonicalEnvironmentId(workspaceId)
  const createdAt = '2026-01-01T00:00:00.000Z'
  const environmentUpdatedAt = '2026-02-01T00:00:00.000Z'
  const remote = fakeVault()

  await check('canonical environment ids are stable UUIDs and v2 registries normalize to v3', async () => {
    assert.match(canonicalEnvironment, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(canonicalEnvironmentId('ws-a'), canonicalEnvironmentId('ws-a'))
    assert.notEqual(canonicalEnvironmentId('ws-a'), canonicalEnvironmentId('ws-b'))
    const legacy = {
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: ['ws-a'], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: {
        workspaces: {
          'ws-a': { path: '/old/project', title: 'Old', sessionIds: ['s1'], createdAt, updatedAt: createdAt },
        },
      },
    }
    const normalized = normalizeWorkspaceDocument(legacy).document
    assert.equal(normalized.unit.version, 3)
    assert.equal(normalized.tables.workspaces['ws-a'].defaultEnvironmentId, canonicalEnvironmentId('ws-a'))
    assert.equal(normalized.tables.workspaces['ws-a'].path, '/old/project')
    assert.deepEqual(normalized.tables.environments[canonicalEnvironmentId('ws-a')].resources, [
      { kind: 'dir', path: '/old/project' },
    ])
    const clean = serializeWorkspaceDocument(normalized)
    assert.equal(clean.unit.version, 3)
    assert.deepEqual(Object.keys(clean.tables.workspaces['ws-a']).sort(), [
      'createdAt',
      'defaultEnvironmentId',
      'sessionIds',
      'title',
      'updatedAt',
    ])
    assert.deepEqual(Object.keys(clean.tables.environments[canonicalEnvironmentId('ws-a')].resources[0]).sort(), ['kind', 'path'])
    const canonical = canonicalizeWorkspaceEnvironments(normalized)
    assert.equal(canonical.tables.workspaces['ws-a'].defaultEnvironmentId, canonicalEnvironmentId('ws-a'))
  })

  await check('environment event rewriting touches only the changed zstd frame', async () => {
    const bytes = makeSessionLog({
      id: 'frame-check',
      cwd: mainA,
      events: [userEvent(0, 'untouched'), environmentEvent(1, environmentA)],
    })
    const before = scanZstdFrames(bytes).frames
    const rewritten = rewriteSessionReferences({
      bytes,
      compression: 'zstd',
      environmentIds: new Map([[environmentA, canonicalEnvironment]]),
    })
    assert.equal(rewritten.changed, true)
    const after = scanZstdFrames(rewritten.bytes).frames
    assert.equal(after.length, before.length)
    assert.ok(bytes.subarray(before[0].start, before[0].end).equals(rewritten.bytes.subarray(after[0].start, after[0].end)), 'header frame unchanged')
    assert.ok(bytes.subarray(before[1].start, before[1].end).equals(rewritten.bytes.subarray(after[1].start, after[1].end)), 'user event frame unchanged')
    assert.equal(environmentIdsInSession(rewritten.bytes)[0], canonicalEnvironment)
    assert.equal(
      zstdDecompressSync(rewritten.bytes.subarray(after[2].start, after[2].end)).toString('utf8').includes(canonicalEnvironment),
      true,
    )
  })

  await check('device A pushes a version-4 snapshot with portable environment ids', async () => {
    await writeWorkspace(homeA, {
      workspaceId,
      environmentId: environmentA,
      title: 'Project X',
      resources: [mainA, extraA],
      sessionIds: ['session-main', 'session-extra'],
      createdAt,
      updatedAt: createdAt,
      environmentCreatedAt: createdAt,
      environmentUpdatedAt: createdAt,
    })
    await writeSession(homeA, {
      id: 'session-main',
      cwd: mainA,
      events: [userEvent(0, 'from A'), environmentEvent(1, environmentA)],
    })
    await writeSession(homeA, {
      id: 'session-extra',
      cwd: extraCwdA,
      events: [userEvent(0, 'from A extra'), environmentEvent(1, environmentA)],
    })

    const result = await pushNow({ vault: remote, home: homeA, profile: 'desktop', config: SECTION_CONFIG })
    assert.equal(result.manifest.version, 4)
    assert.equal(result.manifest.syncFormat, 'workspace-env-map-v1')
    assert.equal(result.manifest.counts.sessions, 2)
    assert.equal(result.manifest.counts.workspaces, 1)

    const rawWorkspace = JSON.parse(remote.blobFor('storages/workspace.json').toString('utf8'))
    assert.equal(rawWorkspace.unit.version, 3)
    const workspace = rawWorkspace.tables.workspaces[workspaceId]
    assert.equal(workspace.defaultEnvironmentId, canonicalEnvironment)
    assert.equal('path' in workspace, false)
    assert.deepEqual(rawWorkspace.tables.environments[canonicalEnvironment].resources, [
      { kind: 'dir', path: mainA },
      { kind: 'dir', path: extraA },
    ])

    const mainToken = `dsh-workspace://${workspaceId}`
    const extraToken = `dsh-workspace://${workspaceId}//1/src`
    const mainFile = `sessions/${projectKey(mainToken)}/${encodeSegment('session-main')}/session.v4.jsonl.zstd`
    const extraFile = `sessions/${projectKey(extraToken)}/${encodeSegment('session-extra')}/session.v4.jsonl.zstd`
    assert.equal(readSessionHeader(remote.blobFor(mainFile), 'zstd').cwd, mainToken)
    assert.equal(readSessionHeader(remote.blobFor(extraFile), 'zstd').cwd, extraToken)
    assert.deepEqual(environmentIdsInSession(remote.blobFor(mainFile)), [canonicalEnvironment])
    assert.deepEqual(environmentIdsInSession(remote.blobFor(extraFile)), [canonicalEnvironment])
  })

  await check('device B pulls while keeping its own environment id and localizes session references', async () => {
    await writeWorkspace(homeB, {
      workspaceId,
      environmentId: environmentB,
      title: 'Project X',
      resources: [mainB, extraB],
      sessionIds: [],
      createdAt,
      updatedAt: createdAt,
      environmentCreatedAt: createdAt,
      environmentUpdatedAt: createdAt,
    })
    const plan = await planSync({ vault: remote, home: homeB, profile: 'desktop' })
    assert.equal(plan.counts.pullNew, 2)
    assert.equal(plan.counts.conflicts, 0)
    const pulled = await pullNow({ vault: remote, home: homeB, profile: 'desktop', config: SECTION_CONFIG, liveSessionIds: new Set() })
    assert.deepEqual(pulled.failed, [])
    assert.equal(pulled.workspaceRegistryUpdated, true)

    const rawWorkspace = await readRawWorkspace(homeB)
    assert.equal(rawWorkspace.unit.version, 3)
    assert.equal(rawWorkspace.tables.workspaces[workspaceId].defaultEnvironmentId, environmentB)
    assert.deepEqual(rawWorkspace.tables.environments[environmentB].resources, [
      { kind: 'dir', path: mainB },
      { kind: 'dir', path: extraB },
    ])
    assert.equal(rawWorkspace.tables.environments[canonicalEnvironment], undefined)

    const mainFile = join(homeB, 'sessions', projectKey(mainB), encodeSegment('session-main'), 'session.v4.jsonl.zstd')
    const extraFile = join(homeB, 'sessions', projectKey(extraCwdB), encodeSegment('session-extra'), 'session.v4.jsonl.zstd')
    assert.equal(readSessionHeader(await readFile(mainFile), 'zstd').cwd, mainB)
    assert.equal(readSessionHeader(await readFile(extraFile), 'zstd').cwd, extraCwdB)
    assert.deepEqual(environmentIdsInSession(await readFile(mainFile)), [environmentB])
    assert.deepEqual(environmentIdsInSession(await readFile(extraFile)), [environmentB])
  })

  await check('differing local environment ids still produce a byte-level no-op push', async () => {
    const plan = await planSync({ vault: remote, home: homeB, profile: 'desktop' })
    assert.equal(plan.counts.pullNew + plan.counts.pullAhead + plan.counts.pushNew + plan.counts.pushAhead + plan.counts.conflicts, 0, JSON.stringify(plan.counts))
    const commitsBefore = remote.commits.length
    const pushed = await pushNow({ vault: remote, home: homeB, profile: 'desktop', config: SECTION_CONFIG })
    assert.equal(pushed.noChanges, true, JSON.stringify(pushed))
    assert.equal(remote.commits.length, commitsBefore)
  })

  await check('a local append using B environment id round-trips through canonical vault ids', async () => {
    const extraFile = join(homeB, 'sessions', projectKey(extraCwdB), encodeSegment('session-extra'), 'session.v4.jsonl.zstd')
    await writeFile(extraFile, makeSessionLog({
      id: 'session-extra',
      cwd: extraCwdB,
      events: [userEvent(0, 'from A extra'), environmentEvent(1, environmentB), userEvent(2, 'appended on B')],
    }))
    const pushed = await pushNow({ vault: remote, home: homeB, profile: 'desktop', config: SECTION_CONFIG })
    assert.equal(pushed.noChanges, false)
    const extraToken = `dsh-workspace://${workspaceId}//1/src`
    const remoteFile = `sessions/${projectKey(extraToken)}/${encodeSegment('session-extra')}/session.v4.jsonl.zstd`
    assert.deepEqual(environmentIdsInSession(remote.blobFor(remoteFile)), [canonicalEnvironment])

    const pulled = await pullNow({ vault: remote, home: homeA, profile: 'desktop', config: SECTION_CONFIG, liveSessionIds: new Set() })
    assert.deepEqual(pulled.failed, [])
    const localFile = join(homeA, 'sessions', projectKey(extraCwdA), encodeSegment('session-extra'), 'session.v4.jsonl.zstd')
    assert.equal(readSessionHeader(await readFile(localFile), 'zstd').cwd, extraCwdA)
    assert.deepEqual(environmentIdsInSession(await readFile(localFile)), [environmentA])
    const plan = await planSync({ vault: remote, home: homeA, profile: 'desktop' })
    assert.equal(plan.counts.conflicts, 0)
    assert.equal(plan.counts.pushNew + plan.counts.pushAhead, 0)
  })

  await check('a newer environment resource list propagates and maps secondary directories', async () => {
    await writeWorkspace(homeA, {
      workspaceId,
      environmentId: environmentA,
      title: 'Project X',
      resources: [mainA, extraA, docsA],
      sessionIds: ['session-main', 'session-extra'],
      createdAt,
      updatedAt: createdAt,
      environmentCreatedAt: createdAt,
      environmentUpdatedAt,
    })
    const pushed = await pushNow({ vault: remote, home: homeA, profile: 'desktop', config: SECTION_CONFIG })
    assert.equal(pushed.noChanges, false)
    const vaultWorkspace = JSON.parse(remote.blobFor('storages/workspace.json').toString('utf8'))
    assert.deepEqual(vaultWorkspace.tables.environments[canonicalEnvironment].resources, [
      { kind: 'dir', path: mainA },
      { kind: 'dir', path: extraA },
      { kind: 'dir', path: docsA },
    ])

    const pulled = await pullNow({ vault: remote, home: homeB, profile: 'desktop', config: SECTION_CONFIG, liveSessionIds: new Set() })
    assert.deepEqual(pulled.failed, [])
    assert.equal(pulled.workspaceRegistryUpdated, true)
    const rawWorkspace = await readRawWorkspace(homeB)
    assert.equal(rawWorkspace.tables.workspaces[workspaceId].defaultEnvironmentId, environmentB)
    assert.deepEqual(rawWorkspace.tables.environments[environmentB].resources, [
      { kind: 'dir', path: mainB },
      { kind: 'dir', path: extraB },
      { kind: 'dir', path: docsB },
    ])
    assert.equal(rawWorkspace.tables.environments[environmentB].updatedAt, environmentUpdatedAt)
  })

  await check('a DSH 0.4 device reads a format-3 vault with a version-2 workspace registry', async () => {
    const legacyHome = await makeHome(root, 'home-legacy-v3')
    const legacyMain = join(root, 'new-pc', 'OldProject')
    await mkdir(legacyMain, { recursive: true })
    const legacyWorkspaceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const legacyEnvironment = '33333333-3333-4333-8333-333333333333'
    const legacyCreatedAt = '2025-12-01T00:00:00.000Z'
    await writeWorkspace(legacyHome, {
      workspaceId: legacyWorkspaceId,
      environmentId: legacyEnvironment,
      title: 'Old Project',
      resources: [legacyMain],
      sessionIds: [],
      createdAt: legacyCreatedAt,
      updatedAt: legacyCreatedAt,
      environmentCreatedAt: legacyCreatedAt,
      environmentUpdatedAt: legacyCreatedAt,
    })
    const oldToken = `dsh-workspace://${legacyWorkspaceId}`
    const oldProject = projectKey(oldToken)
    const oldDir = encodeSegment('legacy-session')
    const oldFile = `sessions/${oldProject}/${oldDir}/session.v4.jsonl.zstd`
    const oldBytes = makeSessionLog({ id: 'legacy-session', cwd: oldToken, events: [userEvent(0, 'legacy')] })
    const oldRemoteMain = join(root, 'old-pc', 'OldProject')
    const oldWorkspace = {
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: [legacyWorkspaceId], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: {
        workspaces: {
          [legacyWorkspaceId]: {
            path: oldRemoteMain,
            title: 'Old Project',
            sessionIds: ['legacy-session'],
            createdAt: legacyCreatedAt,
            updatedAt: legacyCreatedAt,
          },
        },
      },
    }
    const oldWorkspaceBytes = Buffer.from(`${JSON.stringify(oldWorkspace, undefined, 2)}\n`)
    const oldManifest = {
      version: 3,
      kind: 'dsh-sync-station',
      syncFormat: 'workspace-path-map-v1',
      pushedAt: legacyCreatedAt,
      device: { id: 'old-device' },
      sections: ['sessions', 'workspaces'],
      counts: { sessions: 1, workspaces: 1 },
      sessions: [{
        id: 'legacy-session',
        cwd: oldToken,
        project: oldProject,
        dir: oldDir,
        file: oldFile,
        events: 1,
        lastSeq: 0,
        lastTime: 1_700_000_000_000,
        size: oldBytes.length,
        sha256: sha256(oldBytes),
        createdAt: 1_700_000_000_000,
      }],
      files: [
        { path: oldFile, size: oldBytes.length, sha256: sha256(oldBytes) },
        { path: 'storages/workspace.json', size: oldWorkspaceBytes.length, sha256: sha256(oldWorkspaceBytes) },
      ],
    }
    const oldRemote = fakeVault()
    await oldRemote.pushFiles(new Map([
      ['vault.json', Buffer.from(`${JSON.stringify(oldManifest, undefined, 2)}\n`)],
      ['storages/workspace.json', oldWorkspaceBytes],
      [oldFile, oldBytes],
    ]), 'legacy snapshot')

    const pulled = await pullNow({ vault: oldRemote, home: legacyHome, profile: 'desktop', config: SECTION_CONFIG, liveSessionIds: new Set() })
    assert.deepEqual(pulled.failed, [])
    const rawWorkspace = await readRawWorkspace(legacyHome)
    assert.equal(rawWorkspace.unit.version, 3)
    assert.equal(rawWorkspace.tables.workspaces[legacyWorkspaceId].defaultEnvironmentId, legacyEnvironment)
    assert.deepEqual(rawWorkspace.tables.environments[legacyEnvironment].resources, [{ kind: 'dir', path: legacyMain }])
    const localFile = join(legacyHome, 'sessions', projectKey(legacyMain), oldDir, 'session.v4.jsonl.zstd')
    assert.equal(readSessionHeader(await readFile(localFile), 'zstd').cwd, legacyMain)

    const migrated = await pushNow({ vault: oldRemote, home: legacyHome, profile: 'desktop', config: SECTION_CONFIG })
    assert.equal(migrated.noChanges, false)
    assert.equal(migrated.manifest.version, 4)
    const upgraded = JSON.parse(oldRemote.blobFor('storages/workspace.json').toString('utf8'))
    assert.equal(upgraded.unit.version, 3)
    assert.equal(upgraded.tables.workspaces[legacyWorkspaceId].defaultEnvironmentId, canonicalEnvironmentId(legacyWorkspaceId))
    assert.ok(upgraded.tables.environments[canonicalEnvironmentId(legacyWorkspaceId)])
    assert.equal('path' in upgraded.tables.workspaces[legacyWorkspaceId], false)
  })

  const failed = results.filter((entry) => entry.ok === false)
  console.log(`\n${results.length - failed.length}/${results.length} workspace-v3 checks passed`)
  if (failed.length > 0) process.exitCode = 1
  await rm(root, { recursive: true, force: true })
}

main().catch((error) => {
  console.error('workspace-v3 test failed:', error)
  process.exitCode = 1
})
