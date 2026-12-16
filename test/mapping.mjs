/**
 * Cross-device workspace path mapping checks.
 *
 * The engine runs against two throwaway DSH homes and an in-memory fake Git
 * Data API. One machine keeps projects under <rootA>/AI/<name>, the other under
 * <rootB>/AI/<name>; the workspace ids and titles initially differ. The test
 * verifies that the second machine pulls without duplicating workspaces or
 * sessions, that session cwds are rewritten to its own project paths, and that
 * pushing the same data back is a real no-op.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'

import { planSync, pullNow, pushNow, resolveConflict, workspaceMappingReport } from '../lib/engine.js'
import { scanLocalSessions } from '../lib/vault.js'
import { projectKey, encodeSegment } from '../lib/paths.js'
import { gitBlobId, sha256 } from '../lib/util.js'
import {
  WORKSPACE_CATALOG_VAULT_PATH,
  WorkspaceMappingError,
  mergeWorkspacesForPull,
  normalizeWorkspaceDocument,
} from '../lib/workspace-map.js'
import { readSessionHeader } from '../lib/session-map.js'

const ZSTD_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }

function frame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), ZSTD_OPTIONS)
}

function makeSessionLog({ id, cwd, events }) {
  const header = JSON.stringify({
    type: 'session',
    version: 4,
    id,
    createdAt: 1_700_000_000_000,
    ...(cwd === undefined ? {} : { cwd }),
    isSeeded: false,
    delegationDepth: 0,
  })
  return Buffer.concat([frame(`${header}\n`), ...events.map((event) => frame(`${JSON.stringify(event)}\n`))])
}

function userEvent(seq, text) {
  return {
    type: 'user/message',
    seq,
    time: 1_700_000_000_000 + seq * 1000,
    data: { role: 'user', content: [{ type: 'text', text }], id: `m${seq}` },
  }
}

async function makeHome(base, name) {
  const home = join(base, name)
  await mkdir(join(home, 'sessions'), { recursive: true })
  await mkdir(join(home, 'storages'), { recursive: true })
  await mkdir(join(home, 'profiles', 'desktop'), { recursive: true })
  return home
}

async function writeSession(home, { id, cwd, events }) {
  const dir = join(home, 'sessions', projectKey(cwd), encodeSegment(id))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), makeSessionLog({ id, cwd, events }))
}

function workspaceRecord({ path: workspacePath, title, sessionIds = [], createdAt = '2026-01-01T00:00:00.000Z', updatedAt = createdAt }) {
  return { path: workspacePath, title, sessionIds, createdAt, updatedAt }
}

async function writeWorkspaceDocument(home, workspaces, order, extra = {}) {
  const document = {
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: true,
      workspaceIds: order ?? Object.keys(workspaces),
      archivedSessionIds: [],
      pinnedSessionIds: [],
      ...extra,
    },
    tables: { workspaces },
  }
  await writeFile(join(home, 'storages', 'workspace.json'), `${JSON.stringify(document, undefined, 2)}\n`)
  return document
}

async function readWorkspaceDocument(home) {
  return normalizeWorkspaceDocument(await readFile(join(home, 'storages', 'workspace.json'))).document
}

function fakeVault() {
  const blobs = new Map()
  const tree = new Map()
  const commits = []
  return {
    repo: 'owner/vault',
    branch: 'main',
    uploads: [],
    commits,
    async headTree() {
      return { commit: commits.at(-1)?.sha, entries: new Map(tree) }
    },
    async blob(sha) {
      const value = blobs.get(sha)
      if (value === undefined) throw new Error(`no blob ${sha}`)
      return value
    },
    async pushFiles(files, message) {
      const written = []
      const skipped = []
      for (const [filePath, bytes] of files) {
        const id = gitBlobId(Buffer.from(bytes))
        if (tree.get(filePath) === id) {
          skipped.push(filePath)
          continue
        }
        blobs.set(id, Buffer.from(bytes))
        tree.set(filePath, id)
        written.push(filePath)
        this.uploads.push({ path: filePath, bytes: bytes.length })
      }
      if (written.length === 0) return { commit: commits.at(-1)?.sha ?? null, written, skipped, removed: [] }
      const sha = `commit-${commits.length + 1}`
      commits.push({ sha, message })
      return { commit: sha, written, skipped, removed: [] }
    },
    blobFor(filePath) {
      return blobs.get(tree.get(filePath))
    },
    has(filePath) {
      return tree.has(filePath)
    },
  }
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

async function exists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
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

  const root = await mkdtemp(join(tmpdir(), 'dsh-github-sync-map-'))
  const projectRootA = join(root, 'pc-a', 'projects')
  const projectRootB = join(root, 'pc-b', 'projects')
  const projectA = join(projectRootA, 'AI', 'ProjectX')
  const projectB = join(projectRootA, 'AI', 'OtherProject')
  const projectAOnB = join(projectRootB, 'AI', 'ProjectX')
  const projectBOnB = join(projectRootB, 'AI', 'OtherProject')
  const rawProject = join(root, 'loose', 'NotAWorkspace')
  await mkdir(projectBOnB, { recursive: true })
  await mkdir(projectAOnB, { recursive: true })
  const homeA = await makeHome(root, 'home-a')
  const homeB = await makeHome(root, 'home-b')
  const remote = fakeVault()

  await check('device A pushes workspaces and sessions with portable workspace cwds', async () => {
    await writeSession(homeA, { id: 'session-a', cwd: projectA, events: [userEvent(0, 'from A')] })
    await writeSession(homeA, { id: 'session-b', cwd: projectB, events: [userEvent(0, 'also from A')] })
    await writeSession(homeA, { id: 'session-raw', cwd: rawProject, events: [userEvent(0, 'outside any workspace')] })
    await writeWorkspaceDocument(
      homeA,
      {
        'ws-a': workspaceRecord({ path: projectA, title: 'Project X', sessionIds: ['session-a'] }),
        'ws-b': workspaceRecord({ path: projectB, title: 'Other Project', sessionIds: ['session-b'] }),
      },
      ['ws-a', 'ws-b'],
      { defaultWorkspaceId: 'ws-a' },
    )
    const result = await pushNow({
      vault: remote,
      home: homeA,
      profile: 'desktop',
      config: SECTION_CONFIG,
    })
    assert.equal(result.manifest.version, 2)
    assert.equal(result.manifest.syncFormat, 'workspace-path-map-v1')
    assert.equal(result.manifest.counts.sessions, 3)
    assert.equal(result.manifest.counts.workspaces, 2)
    assert.ok(result.written.includes('storages/workspace.json'))

    const head = await remote.headTree()
    const manifest = JSON.parse((await remote.blob(head.entries.get('vault.json'))).toString('utf8'))
    const sessionA = manifest.sessions.find((entry) => entry.id === 'session-a')
    assert.ok(sessionA.cwd.startsWith('dsh-workspace://ws-a'))
    const canonicalProject = projectKey('dsh-workspace://ws-a')
    assert.equal(sessionA.file, `sessions/${canonicalProject}/${encodeSegment('session-a')}/session.v4.jsonl.zstd`)
    const bytes = remote.blobFor(sessionA.file)
    assert.equal(readSessionHeader(bytes, 'zstd').cwd, 'dsh-workspace://ws-a')
    assert.ok(!result.written.some((file) => file.includes(projectKey(projectA))), 'no machine-specific project directory is in the vault')
    const rawEntry = manifest.sessions.find((entry) => entry.id === 'session-raw')
    assert.equal(rawEntry.cwd, rawProject)
    assert.equal(rawEntry.file, `sessions/${projectKey(rawProject)}/${encodeSegment('session-raw')}/session.v4.jsonl.zstd`)
    assert.equal(readSessionHeader(remote.blobFor(rawEntry.file), 'zstd').cwd, rawProject)

    const workspace = normalizeWorkspaceDocument(remote.blobFor('storages/workspace.json')).document
    assert.equal(workspace.tables.workspaces['ws-a'].path, projectA, 'the vault carries the origin path as a hint')
  })

  await check('device B with its own matching workspace must pull before it may push', async () => {
    await writeSession(homeB, { id: 'session-a', cwd: projectAOnB, events: [userEvent(0, 'from A')] })
    await writeWorkspaceDocument(
      homeB,
      {
        'ws-local': workspaceRecord({ path: projectAOnB, title: 'Project X', sessionIds: ['session-a'] }),
      },
      ['ws-local'],
    )
    await assert.rejects(
      pushNow({ vault: remote, home: homeB, profile: 'desktop', config: SECTION_CONFIG }),
      (error) => error instanceof WorkspaceMappingError && error.code === 'workspace-identity',
    )
  })

  await check('a pre-existing session on B is compared with the repository using the aligned workspace id', async () => {
    const plan = await planSync({ vault: remote, home: homeB, profile: 'desktop' })
    assert.equal(plan.counts.conflicts, 0, JSON.stringify(plan.conflicts))
    assert.equal(plan.counts.pullNew, 2, 'session-b and the ungrouped session are new to B')
    assert.equal(plan.counts.pullAhead, 0)
    assert.equal(plan.counts.pushNew + plan.counts.pushAhead, 0)
    assert.equal(plan.workspaceMapping.matches.some((match) => match.remoteId === 'ws-a' && match.localId === 'ws-local'), true)
  })

  await check('device B pulls, aligns workspace ids, and maps uncoupled project roots automatically', async () => {
    const result = await pullNow({
      vault: remote,
      home: homeB,
      profile: 'desktop',
      config: SECTION_CONFIG,
      liveSessionIds: new Set(),
    })
    assert.deepEqual(result.failed, [], JSON.stringify(result.failed))
    assert.equal(result.installed.filter((entry) => String(entry.path).startsWith('sessions/')).length, 2)
    assert.equal(result.workspaceRegistryUpdated, true)
    assert.deepEqual(result.workspaceMapping.unresolved, [])

    const workspace = await readWorkspaceDocument(homeB)
    assert.deepEqual(Object.keys(workspace.tables.workspaces).sort(), ['ws-a', 'ws-b'])
    assert.equal(workspace.tables.workspaces['ws-a'].path, projectAOnB)
    assert.equal(workspace.tables.workspaces['ws-a'].title, 'Project X')
    assert.deepEqual(workspace.tables.workspaces['ws-a'].sessionIds, ['session-a'])
    assert.equal(workspace.tables.workspaces['ws-b'].path, projectBOnB, 'the inferred prefix rule maps a remote-only workspace')
    assert.deepEqual(workspace.tables.workspaces['ws-b'].sessionIds, ['session-b'])
    assert.deepEqual(workspace.global.workspaceIds, ['ws-a', 'ws-b'])
    assert.equal(workspace.global.defaultWorkspaceId, 'ws-a')

    const localA = join(homeB, 'sessions', projectKey(projectAOnB), encodeSegment('session-a'), 'session.v4.jsonl.zstd')
    const localB = join(homeB, 'sessions', projectKey(projectBOnB), encodeSegment('session-b'), 'session.v4.jsonl.zstd')
    const localRaw = join(homeB, 'sessions', projectKey(rawProject), encodeSegment('session-raw'), 'session.v4.jsonl.zstd')
    assert.equal(readSessionHeader(await readFile(localA), 'zstd').cwd, projectAOnB)
    assert.equal(readSessionHeader(await readFile(localB), 'zstd').cwd, projectBOnB)
    assert.equal(readSessionHeader(await readFile(localRaw), 'zstd').cwd, rawProject)
    assert.equal(await exists(join(homeB, 'sessions', 'sessions')), false, 'the raw session is not installed under a doubled sessions prefix')
    assert.equal(await exists(join(homeB, 'sessions', projectKey(projectA), encodeSegment('session-a'))), false, 'no session is left under the origin machine path')
    assert.equal(await exists(join(homeB, 'sessions', projectKey(projectB), encodeSegment('session-b'))), false, 'the inferred target was used for session B too')
  })

  await check('after the pull, a normal plan reports no work and pushing again is a byte-level no-op', async () => {
    const plan = await planSync({ vault: remote, home: homeB, profile: 'desktop' })
    assert.equal(plan.counts.pullNew + plan.counts.pullAhead + plan.counts.pushNew + plan.counts.pushAhead + plan.counts.conflicts, 0, JSON.stringify(plan.counts))
    const before = remote.commits.length
    const uploadsBefore = remote.uploads.length
    const result = await pushNow({ vault: remote, home: homeB, profile: 'desktop', config: SECTION_CONFIG })
    assert.equal(result.noChanges, true, JSON.stringify(result))
    assert.equal(remote.commits.length, before)
    assert.equal(remote.uploads.length, uploadsBefore)
  })

  await check('a local append is canonicalized, uploaded, and localized by the other device', async () => {
    const localA = join(homeB, 'sessions', projectKey(projectAOnB), encodeSegment('session-a'), 'session.v4.jsonl.zstd')
    const old = await readFile(localA)
    const events = [userEvent(0, 'from A'), userEvent(1, 'appended on B')]
    await writeFile(localA, makeSessionLog({ id: 'session-a', cwd: projectAOnB, events }))
    const result = await pushNow({ vault: remote, home: homeB, profile: 'desktop', config: SECTION_CONFIG })
    assert.equal(result.noChanges, false)
    assert.ok(result.written.includes(`sessions/${projectKey('dsh-workspace://ws-a')}/${encodeSegment('session-a')}/session.v4.jsonl.zstd`))
    const pulled = await pullNow({ vault: remote, home: homeA, profile: 'desktop', config: SECTION_CONFIG, liveSessionIds: new Set() })
    assert.deepEqual(pulled.failed, [])
    const localOnA = join(homeA, 'sessions', projectKey(projectA), encodeSegment('session-a'), 'session.v4.jsonl.zstd')
    const header = readSessionHeader(await readFile(localOnA), 'zstd')
    assert.equal(header.cwd, projectA)
    const scanOnA = await scanLocalSessions({ home: homeA })
    assert.ok(scanOnA.sessions.some((session) => session.header?.id === 'session-a'))
    // A's own workspace id and path survive its pull.
    const workspaceA = await readWorkspaceDocument(homeA)
    assert.equal(workspaceA.tables.workspaces['ws-a'].path, projectA)
    assert.notDeepEqual(old, await readFile(localA), 'the fixture actually changed')
  })

  await check('a mapped conflict resolved locally updates the vault session index', async () => {
    const sessionOnA = join(homeA, 'sessions', projectKey(projectA), encodeSegment('session-a'), 'session.v4.jsonl.zstd')
    const sessionOnB = join(homeB, 'sessions', projectKey(projectAOnB), encodeSegment('session-a'), 'session.v4.jsonl.zstd')
    const prefix = [userEvent(0, 'from A'), userEvent(1, 'appended on B')]
    await writeFile(sessionOnA, makeSessionLog({ id: 'session-a', cwd: projectA, events: [...prefix, userEvent(2, 'A branch')] }))
    await writeFile(sessionOnB, makeSessionLog({ id: 'session-a', cwd: projectAOnB, events: [...prefix, userEvent(2, 'B branch')] }))
    const pushed = await pushNow({ vault: remote, home: homeA, profile: 'desktop', config: SECTION_CONFIG })
    assert.equal(pushed.noChanges, false)

    const plan = await planSync({ vault: remote, home: homeB, profile: 'desktop' })
    assert.equal(plan.counts.conflicts, 1, JSON.stringify(plan.counts))
    const conflict = plan.conflicts[0]
    assert.equal(conflict.localPath, conflict.remotePath)
    const resolved = await resolveConflict({
      vault: remote,
      home: homeB,
      profile: 'desktop',
      conflict,
      choice: 'local',
    })
    assert.equal(resolved.kept, 'local')

    const head = await remote.headTree()
    const manifest = JSON.parse((await remote.blob(head.entries.get('vault.json'))).toString('utf8'))
    const entry = manifest.sessions.find((session) => session.id === 'session-a')
    const remoteBytes = await remote.blob(head.entries.get(entry.file))
    assert.equal(entry.sha256, sha256(remoteBytes), 'the manifest hash matches the resolved session blob')
    const after = await planSync({ vault: remote, home: homeB, profile: 'desktop' })
    assert.equal(after.counts.conflicts, 0, 'the resolving device is in sync after keep-local')
  })

  await check('the workspace catalog publishes every workspace and maps them by original path', async () => {
    const catalogHome = await makeHome(root, 'catalog-home')
    const otherHome = await makeHome(root, 'catalog-other')
    const catalogRemote = fakeVault()
    const projectCatalogA = join(root, 'catalog-source', 'ProjectA')
    const projectCatalogB = join(root, 'catalog-source', 'ProjectB')
    const projectCatalogC = join(root, 'catalog-source', 'ProjectC')
    const catalogConfig = {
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
    await writeWorkspaceDocument(
      catalogHome,
      {
        'cat-a': workspaceRecord({ path: projectCatalogA, title: 'Project A' }),
        'cat-b': workspaceRecord({ path: projectCatalogB, title: 'Project B' }),
      },
      ['cat-a', 'cat-b'],
    )
    const firstPush = await pushNow({ vault: catalogRemote, home: catalogHome, profile: 'desktop', config: catalogConfig })
    assert.equal(firstPush.noChanges, false)
    const firstCatalog = JSON.parse(catalogRemote.blobFor(WORKSPACE_CATALOG_VAULT_PATH).toString('utf8'))
    assert.equal(firstCatalog.kind, 'dsh-sync-workspace-catalog')
    assert.equal(firstCatalog.version, 1)
    assert.deepEqual(firstCatalog.workspaces, [
      { id: 'cat-a', title: 'Project A', path: projectCatalogA },
      { id: 'cat-b', title: 'Project B', path: projectCatalogB },
    ])

    await writeWorkspaceDocument(
      catalogHome,
      {
        'cat-a': workspaceRecord({ path: projectCatalogA, title: 'Project A' }),
        'cat-b': workspaceRecord({ path: projectCatalogB, title: 'Project B' }),
        'cat-c': workspaceRecord({ path: projectCatalogC, title: 'New Project C' }),
      },
      ['cat-a', 'cat-b', 'cat-c'],
    )
    const secondPush = await pushNow({ vault: catalogRemote, home: catalogHome, profile: 'desktop', config: catalogConfig })
    assert.equal(secondPush.noChanges, false)
    const nextCatalog = JSON.parse(catalogRemote.blobFor(WORKSPACE_CATALOG_VAULT_PATH).toString('utf8'))
    assert.deepEqual(nextCatalog.workspaces.map((entry) => entry.id), ['cat-a', 'cat-b', 'cat-c'])
    assert.equal(nextCatalog.workspaces.find((entry) => entry.id === 'cat-c').path, projectCatalogC)

    const explicitLocal = join(root, 'catalog-local', 'ProjectA')
    const report = await workspaceMappingReport({
      vault: catalogRemote,
      home: otherHome,
      profile: 'desktop',
      workspacePathRules: [{ from: projectCatalogA, to: explicitLocal, manual: true }],
    })
    assert.equal(report.catalogPath, WORKSPACE_CATALOG_VAULT_PATH)
    assert.equal(report.catalog.length, 3)
    assert.equal(report.workspaces.length, 3)
    const mapped = report.workspaces.find((entry) => entry.id === 'cat-a')
    assert.equal(mapped.title, 'Project A')
    assert.equal(mapped.remotePath, projectCatalogA)
    assert.equal(mapped.localPath, path.normalize(explicitLocal))
    assert.equal(mapped.resolved, true)
    assert.equal(mapped.pathRule, true)
    assert.equal(mapped.editable, false)
    const unresolved = report.workspaces.find((entry) => entry.id === 'cat-b')
    assert.equal(unresolved.resolved, false)
    assert.equal(unresolved.localPath, null)
    assert.equal(unresolved.remotePath, projectCatalogB)
    assert.equal(unresolved.pathRule, false)
    assert.ok(unresolved.editable)
  })

  await check('the old vault format is refused before any write can misinterpret it', async () => {
    const oldVault = fakeVault()
    await oldVault.pushFiles(
      new Map([
        ['vault.json', Buffer.from(JSON.stringify({ version: 1, kind: 'dsh-sync-station', sessions: [] }))],
        ['storages/workspace.json', Buffer.from(JSON.stringify({ unit: { name: 'workspace', version: 2 }, tables: { workspaces: {} } }))],
      ]),
      'old format',
    )
    await assert.rejects(
      planSync({ vault: oldVault, home: homeA, profile: 'desktop' }),
      (error) => error instanceof WorkspaceMappingError && error.code === 'vault-format',
    )
  })

  await check('home-directory prefixes and manual prefix rules map a brand-new device', async () => {
    const localHome = join(root, 'home-c-alice')
    await mkdir(join(localHome, 'Projects', 'HomeProj'), { recursive: true })
    await mkdir(join(localHome, 'Manual', 'RuleProj'), { recursive: true })
    const fakeRemoteHome = process.platform === 'win32'
      ? `C:\\Users\\Alice\\Projects\\HomeProj`
      : '/home/alice/Projects/HomeProj'
    const fakeRemoteRule = process.platform === 'win32'
      ? `C:\\Users\\Alice\\Manual\\RuleProj`
      : '/home/alice/Manual/RuleProj'
    const remoteDocument = {
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: ['ws-home', 'ws-rule'], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: {
        workspaces: {
          'ws-home': workspaceRecord({ path: fakeRemoteHome, title: 'HomeProj' }),
          'ws-rule': workspaceRecord({ path: fakeRemoteRule, title: 'RuleProj' }),
        },
      },
    }
    const merged = await mergeWorkspacesForPull({
      localDocument: undefined,
      remoteDocument,
      manualRules: [{ from: process.platform === 'win32' ? 'C:\\Users\\Alice\\Manual' : '/home/alice/Manual', to: join(localHome, 'Manual') }],
      localHome,
      directoryExists: async (target) => exists(target),
    })
    assert.equal(merged.document.tables.workspaces['ws-home'].path, join(localHome, 'Projects', 'HomeProj'))
    assert.equal(merged.document.tables.workspaces['ws-rule'].path, join(localHome, 'Manual', 'RuleProj'))
    assert.deepEqual(merged.unresolved, [])
  })

  await check('an unmappable remote workspace is left out instead of pointing at another machine path', async () => {
    const remoteDocument = {
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: ['ws-unmapped'], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: {
        workspaces: {
          'ws-unmapped': workspaceRecord({
            path: process.platform === 'win32' ? 'Z:\\definitely-not-here\\Project' : '/definitely-not-here/Project',
            title: 'Project',
            sessionIds: ['session-z'],
          }),
        },
      },
    }
    const merged = await mergeWorkspacesForPull({
      localDocument: undefined,
      remoteDocument,
      manualRules: [],
      localHome: join(root, 'empty-local-home'),
      directoryExists: async () => false,
    })
    assert.deepEqual(Object.keys(merged.document.tables.workspaces), [])
    assert.equal(merged.unresolved.length, 1)
    assert.equal(merged.unresolved[0].id, 'ws-unmapped')
  })

  await check('a title-only or folder-only coincidence is not treated as the same workspace', async () => {
    const localDocument = {
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: ['ws-local-title', 'ws-local-folder'], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: {
        workspaces: {
          'ws-local-title': workspaceRecord({ path: join(root, 'local', 'Books'), title: 'Budget' }),
          'ws-local-folder': workspaceRecord({ path: join(root, 'local', 'Budget'), title: 'Personal' }),
        },
      },
    }
    const remoteDocument = {
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: ['ws-remote-title', 'ws-remote-folder'], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: {
        workspaces: {
          'ws-remote-title': workspaceRecord({ path: join(root, 'remote', 'Finance'), title: 'Budget' }),
          'ws-remote-folder': workspaceRecord({ path: join(root, 'remote', 'Budget'), title: 'Corporate' }),
        },
      },
    }
    const merged = await mergeWorkspacesForPull({
      localDocument,
      remoteDocument,
      manualRules: [],
      localHome: join(root, 'empty-home'),
      directoryExists: async () => false,
    })
    assert.deepEqual(Object.keys(merged.document.tables.workspaces).sort(), ['ws-local-folder', 'ws-local-title'])
    assert.deepEqual(merged.unresolved.map((entry) => entry.id).sort(), ['ws-remote-folder', 'ws-remote-title'])
    assert.equal(merged.matches.length, 0)
  })

  const failed = results.filter((entry) => entry.ok === false)
  console.log(`\n${results.length - failed.length}/${results.length} mapping checks passed`)
  if (failed.length > 0) process.exitCode = 1
  await rm(root, { recursive: true, force: true })
}

main().catch((error) => {
  console.error('mapping test failed:', error)
  process.exitCode = 1
})
