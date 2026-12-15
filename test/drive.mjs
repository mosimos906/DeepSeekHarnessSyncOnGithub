/**
 * End-to-end exercise of the sync engine against a throwaway DSH home and an
 * in-process fake of the GitHub Git Data API.
 *
 * The fake exists so the assertions are about *our* behaviour: which files a
 * push carries, whether a second push uploads anything, whether a pull skips a
 * live session, and whether a divergent log is reported instead of silently
 * winning. A live GitHub call would test GitHub.
 *
 *   node test/drive.mjs
 */

import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import assert from 'node:assert/strict'

import {
  planSync as planSyncEngine,
  pullNow as pullNowEngine,
  pushNow as pushNowEngine,
  resolveConflict as resolveConflictEngine,
  PreferencesStore,
  ensureDevice,
  mergeProfileManifest,
} from '../lib/engine.js'
import { compareSessionLogs, encryptBytes, decryptBytes, scanLocalSessions, splitDependencies } from '../lib/vault.js'
import { layout, projectKey, encodeSegment } from '../lib/paths.js'
import { gitBlobId } from '../lib/util.js'
import { nextRun, nextDailyRun, parseClock, describeSchedule, instantForLocalDay, zoneParts } from '../lib/schedule-next.js'
import { tokenKind } from '../lib/github-login.js'

// These checks cover the original vault engine without cross-device path
// mapping. The mapping path has its own suite in test/mapping.mjs.
const legacy = (options) => ({ workspaceMapping: false, ...options })
const planSync = (options) => planSyncEngine(legacy(options))
const pullNow = (options) => pullNowEngine(legacy(options))
const pushNow = (options) => pushNowEngine(legacy(options))
const resolveConflict = (options) => resolveConflictEngine(legacy(options))

const results = []
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      results.push({ name, ok: true })
      console.log(`  ✓ ${name}`)
    })
    .catch((error) => {
      results.push({ name, ok: false, error })
      console.log(`  ✗ ${name}\n      ${error?.message ?? error}`)
    })
}

/** A fake vault implementing headTree/blob/pushFiles over an in-memory tree. */
function fakeVault() {
  const blobs = new Map() // sha -> Buffer
  let tree = new Map() // path -> sha
  const commits = []
  return {
    repo: 'owner/vault',
    branch: 'main',
    uploads: [],
    async headTree() {
      return { commit: commits.at(-1)?.sha ?? undefined, entries: new Map(tree) }
    },
    async blob(sha) {
      const value = blobs.get(sha)
      if (value === undefined) throw new Error(`no blob ${sha}`)
      return value
    },
    async pushFiles(files, message) {
      const written = []
      const skipped = []
      for (const [path, bytes] of files) {
        const id = gitBlobId(Buffer.from(bytes))
        if (tree.get(path) === id) {
          skipped.push(path)
          continue
        }
        blobs.set(id, Buffer.from(bytes))
        tree.set(path, id)
        written.push(path)
        this.uploads.push({ path, bytes: bytes.length })
      }
      const sha = `commit-${commits.length + 1}`
      commits.push({ sha, message })
      return { commit: sha, written, skipped, removed: [] }
    },
    versions: () => commits.length,
    blobFor: (path) => blobs.get(tree.get(path)),
  }
}

/** Build a v4-style session log: header frame + one frame per event batch. */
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
  const frames = [zstdCompressSync(Buffer.from(header + '\n', 'utf8'))]
  for (const event of events) {
    frames.push(zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n', 'utf8')))
  }
  return Buffer.concat(frames)
}

function userEvent(seq, text) {
  return { type: 'user/message', seq, time: 1_700_000_000_000 + seq * 1000, data: { role: 'user', content: [{ type: 'text', text }], id: `m${seq}` } }
}

async function makeHome() {
  const home = await mkdtemp(join(tmpdir(), 'dsh-sync-test-'))
  await mkdir(join(home, 'sessions'), { recursive: true })
  await mkdir(join(home, 'storages'), { recursive: true })
  await mkdir(join(home, 'profiles', 'desktop'), { recursive: true })
  await mkdir(join(home, '.agent-presets', 'team'), { recursive: true })
  return home
}

async function writeSession(home, { id, cwd, events }) {
  const project = projectKey(cwd)
  const dir = join(home, 'sessions', project, encodeSegment(id))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), makeSessionLog({ id, cwd, events }))
  return { project, dir }
}

async function main() {
  console.log('\n▌ session log container')

  await check('multi-frame log reports every committed event', async () => {
    const home = await makeHome()
    await writeSession(home, {
      id: 'session-a',
      cwd: '/tmp/project',
      events: [userEvent(0, 'one'), userEvent(1, 'two'), userEvent(2, 'three')],
    })
    const scan = await scanLocalSessions({ home })
    assert.equal(scan.sessions.length, 1)
    assert.equal(scan.sessions[0].eventCount, 3, 'three events, not one frame')
    assert.equal(scan.sessions[0].lastSeq, 2)
    await rm(home, { recursive: true, force: true })
  })

  await check('append-only comparison classifies prefix pairs', async () => {
    const short = makeSessionLog({ id: 's', cwd: '/p', events: [userEvent(0, 'a')] })
    const long = makeSessionLog({ id: 's', cwd: '/p', events: [userEvent(0, 'a'), userEvent(1, 'b')] })
    const other = makeSessionLog({ id: 's', cwd: '/p', events: [userEvent(0, 'a'), userEvent(1, 'different')] })
    assert.equal(compareSessionLogs(short, short, 'zstd'), 'identical')
    assert.equal(compareSessionLogs(short, long, 'zstd'), 'remote-superset')
    assert.equal(compareSessionLogs(long, short, 'zstd'), 'local-superset')
    assert.equal(compareSessionLogs(long, other, 'zstd'), 'divergent')
  })

  await check('project key matches the shipped backend encoding', async () => {
    assert.equal(projectKey('/Users/beeerjack/harness'), '--Users-beeerjack-harness--')
    assert.equal(projectKey('/private/tmp'), '--private-tmp--')
    assert.equal(encodeSegment('session-1'), 'session-1')
    assert.equal(encodeSegment('..'), '~002E~002E')
  })

  console.log('\n▌ push')

  const remote = fakeVault()

  await check('push publishes sessions, workspace, presets and profile', async () => {
    const home = await makeHome()
    await writeSession(home, { id: 'session-1', cwd: '/tmp/project', events: [userEvent(0, 'hi')] })
    await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({ unit: { name: 'workspace', version: 2 }, tables: { workspaces: { w1: { path: '/tmp/project' } } } }))
    await writeFile(join(home, '.agent-presets', 'team', 'preset.yml'), 'name: team\n')
    await writeFile(join(home, 'profiles', 'desktop', 'package.json'), JSON.stringify({ name: 'profile', dsh: { profile: { bundles: ['x'] } } }))
    const result = await pushNow({
      vault: remote,
      home,
      profile: 'desktop',
      config: { sections: { sessions: true, workspaces: true, presets: true, plugins: true } },
    })
    assert.ok(result.written.includes('vault.json'), 'manifest written')
    assert.equal(result.manifest.counts.sessions, 1)
    assert.equal(result.manifest.counts.workspaces, 1)
    assert.ok(result.written.some((path) => path.startsWith('sessions/--tmp-project--/')))
    assert.ok(result.written.includes('storages/workspace.json'))
    assert.ok(result.written.includes('presets/team/preset.yml'))
    assert.ok(result.written.includes('profile/package.json'))
    await rm(home, { recursive: true, force: true })
  })

  await check('a second push of unchanged data writes no blobs', async () => {
    const home = await makeHome()
    await writeSession(home, { id: 'session-1', cwd: '/tmp/project', events: [userEvent(0, 'hi')] })
    const config = { sections: { sessions: true } }
    await pushNow({ vault: remote, home, profile: 'desktop', config })
    const before = remote.uploads.length
    const second = await pushNow({ vault: remote, home, profile: 'desktop', config })
    assert.equal(second.written.length, 0, `expected no writes, got ${second.written.join(', ')}`)
    assert.ok(second.skipped.length > 0)
    assert.equal(remote.uploads.length, before, 'no duplicate uploads')
    await rm(home, { recursive: true, force: true })
  })

  console.log('\n▌ pull')

  await check('pull installs a session that is absent locally', async () => {
    const home = await makeHome()
    const result = await pullNow({ vault: remote, home, profile: 'desktop', config: { sections: { sessions: true, workspaces: true, presets: true, plugins: true } } })
    assert.ok(result.installed.length > 0 || result.skipped.length > 0)
    const scan = await scanLocalSessions({ home })
    assert.equal(scan.sessions.length, 1, 'the pushed session landed')
    assert.equal(scan.sessions[0].header.id, 'session-1')
    await rm(home, { recursive: true, force: true })
  })

  await check('a live session is staged, never overwritten', async () => {
    const home = await makeHome()
    // A shorter local copy: a naive pull would replace it.
    await writeSession(home, { id: 'session-1', cwd: '/tmp/project', events: [] })
    const result = await pullNow({
      vault: remote,
      home,
      profile: 'desktop',
      config: { sections: { sessions: true } },
      liveSessionIds: new Set(['session-1']),
    })
    assert.equal(result.staged.length, 1, 'reported as staged')
    assert.equal(result.installed.filter((entry) => entry.path.startsWith('sessions/')).length, 0)
    const stagedFiles = await readdir(join(home, 'storages', 'sync-station', 'incoming', 'session-1'))
    assert.ok(stagedFiles.length === 1)
    const scan = await scanLocalSessions({ home })
    assert.equal(scan.sessions[0].eventCount, 0, 'local log untouched')
    await rm(home, { recursive: true, force: true })
  })

  await check('pull backs up the file it replaces', async () => {
    const home = await makeHome()
    await writeSession(home, { id: 'session-1', cwd: '/tmp/project', events: [] })
    const result = await pullNow({ vault: remote, home, profile: 'desktop', config: { sections: { sessions: true } } })
    const backups = await readdir(result.backupsDir)
    assert.ok(backups.some((name) => name.endsWith('.meta.json')), 'sidecar present')
    const meta = JSON.parse(await readFile(join(result.backupsDir, backups.find((name) => name.endsWith('.meta.json'))), 'utf8'))
    assert.ok(meta.source.includes('session-1'), `sidecar names the source: ${meta.source}`)
    await rm(home, { recursive: true, force: true })
  })

  console.log('\n▌ plan and conflicts')

  await check('plan reports a longer remote copy as a pull', async () => {
    const home = await makeHome()
    await writeSession(home, { id: 'session-1', cwd: '/tmp/project', events: [] })
    const plan = await planSync({ vault: remote, home, profile: 'desktop' })
    assert.equal(plan.counts.pullAhead, 1, JSON.stringify(plan.counts))
    assert.equal(plan.counts.conflicts, 0)
    await rm(home, { recursive: true, force: true })
  })

  await check('plan reports a longer local copy as a push', async () => {
    const home = await makeHome()
    await writeSession(home, {
      id: 'session-1',
      cwd: '/tmp/project',
      events: [userEvent(0, 'hi'), userEvent(1, 'local-only'), userEvent(2, 'more')],
    })
    const plan = await planSync({ vault: remote, home, profile: 'desktop' })
    assert.equal(plan.counts.pushAhead, 1, JSON.stringify(plan.counts))
    await rm(home, { recursive: true, force: true })
  })

  await check('divergent history becomes a conflict, not a silent overwrite', async () => {
    const home = await makeHome()
    await writeSession(home, {
      id: 'session-1',
      cwd: '/tmp/project',
      events: [userEvent(0, 'hi'), userEvent(1, 'mine')],
    })
    // Replace the vault copy with a divergent one that shares the same session
    // id and the same first event — the case a length-only heuristic would
    // "resolve" by picking a side and losing real content.
    const divergent = makeSessionLog({ id: 'session-1', cwd: '/tmp/project', events: [userEvent(0, 'hi'), userEvent(1, 'theirs')] })
    await remote.pushFiles(new Map([['sessions/--tmp-project--/session-1/session.v4.jsonl.zstd', divergent]]), 'diverge')
    const plan = await planSync({ vault: remote, home, profile: 'desktop' })
    assert.equal(plan.counts.conflicts, 1, JSON.stringify(plan.counts))
    const conflict = plan.conflicts[0]
    assert.equal(conflict.id, 'session-1')
    const kept = await resolveConflict({ vault: remote, home, profile: 'desktop', conflict, choice: 'local' })
    assert.equal(kept.kept, 'local')
    const after = await planSync({ vault: remote, home, profile: 'desktop' })
    assert.equal(after.counts.conflicts, 0, 'resolution cleared the conflict')
    // A device that still holds the previous remote copy must notice the choose-
    // local resolution instead of trusting a stale manifest hash.
    const other = await makeHome()
    await writeSession(other, {
      id: 'session-1',
      cwd: '/tmp/project',
      events: [userEvent(0, 'hi'), userEvent(1, 'theirs')],
    })
    const otherPlan = await planSync({ vault: remote, home: other, profile: 'desktop' })
    assert.equal(otherPlan.counts.conflicts, 1, 'the chosen local copy is visible through the updated manifest')
    await rm(other, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  })

  await check('a plain pull leaves a divergent local session untouched', async () => {
    const remoteDivergent = fakeVault()
    const peer = await makeHome()
    await writeSession(peer, {
      id: 'session-1',
      cwd: '/tmp/project',
      events: [userEvent(0, 'hi'), userEvent(1, 'theirs')],
    })
    await pushNow({
      vault: remoteDivergent,
      home: peer,
      profile: 'desktop',
      config: { sections: { sessions: true } },
    })

    const home = await makeHome()
    const local = await writeSession(home, {
      id: 'session-1',
      cwd: '/tmp/project',
      events: [userEvent(0, 'hi'), userEvent(1, 'mine')],
    })
    const before = await readFile(join(local.dir, 'session.v4.jsonl.zstd'))
    const result = await pullNow({
      vault: remoteDivergent,
      home,
      profile: 'desktop',
      config: { sections: { sessions: true } },
    })
    const after = await readFile(join(local.dir, 'session.v4.jsonl.zstd'))
    assert.deepEqual(after, before, 'local divergent bytes stayed unchanged')
    assert.ok(result.skipped.some((entry) => entry.path.includes('session-1')), 'pull reported the skip')
    const plan = await planSync({ vault: remoteDivergent, home, profile: 'desktop' })
    assert.equal(plan.counts.conflicts, 1, 'the conflict remains for an explicit choice')
    await rm(home, { recursive: true, force: true })
    await rm(peer, { recursive: true, force: true })
  })

  await check('a remote tree path cannot escape the DSH home', async () => {
    const malicious = fakeVault()
    const escapedName = `escape-sync-test-${process.pid}.txt`
    const evil = `profile/../../../${escapedName}`
    await malicious.pushFiles(new Map([[evil, Buffer.from('not safe')]]), 'malicious tree path')
    const home = await makeHome()
    const escaped = join(home, '..', escapedName)
    const result = await pullNow({
      vault: malicious,
      home,
      profile: 'desktop',
      config: { sections: { sessions: true, plugins: true } },
    })
    await assert.rejects(stat(escaped), { code: 'ENOENT' }, 'the crafted path was not written outside the home')
    assert.ok(result.skipped.some((entry) => entry.path === evil), 'the unsafe entry was reported as skipped')
    await rm(home, { recursive: true, force: true })
  })

  console.log('\n▌ portable profile manifests')

  await check('local link: dependencies are marked, not shipped as paths', async () => {
    const { portable, localOnly } = splitDependencies({
      'dsh-codearts-dock': '^1.4.1',
      'dsh-purge': 'link:/Users/me/harness/dsh-purge',
      'dsh-sync-station': 'link:/Users/me/harness/dsh-sync-station',
      'dsh-relative': 'file:../plugin',
    })
    assert.deepEqual(Object.keys(portable), ['dsh-codearts-dock'])
    assert.equal(localOnly.length, 3)
    // The vault must never carry a machine path: another device would try to
    // resolve it and fail on install.
    const home = await makeHome()
    await writeFile(
      join(home, 'profiles', 'desktop', 'package.json'),
      JSON.stringify({
        name: 'p',
        dependencies: { 'dsh-codearts-dock': '^1.4.1', 'dsh-purge': 'link:/Users/me/harness/dsh-purge' },
        dsh: { profile: { bundles: ['dsh-codearts-dock', 'dsh-purge'] } },
      }),
    )
    await pushNow({ vault: remote, home, profile: 'desktop', config: { sections: { plugins: true } } })
    const shipped = remote.blobFor('profile/package.json').toString('utf8')
    assert.ok(!shipped.includes('/Users/me'), `no local path in the vault: ${shipped}`)
    const shippedPkg = JSON.parse(shipped)
    assert.equal(shippedPkg.dependencies['dsh-purge'], undefined)
    assert.equal(shippedPkg.dependencies['dsh-codearts-dock'], '^1.4.1')
    assert.ok(!shippedPkg.dsh.profile.bundles.includes('dsh-purge'), 'local-only bundle not selected remotely')
    await rm(home, { recursive: true, force: true })
  })

  await check('a pull keeps this device own link: plugins', async () => {
    const local = JSON.stringify({
      name: 'p',
      dependencies: { 'dsh-purge': 'link:/Users/me/harness/dsh-purge' },
      dsh: { profile: { bundles: ['dsh-purge'] } },
    })
    const incoming = JSON.stringify({
      name: 'p',
      dependencies: { 'dsh-codearts-dock': '^1.4.1' },
      dsh: { profile: { bundles: ['dsh-codearts-dock'] } },
    })
    const merged = JSON.parse(mergeProfileManifest(Buffer.from(local), Buffer.from(incoming)).toString('utf8'))
    assert.equal(merged.dependencies['dsh-purge'], 'link:/Users/me/harness/dsh-purge', 'local link survives')
    assert.equal(merged.dependencies['dsh-codearts-dock'], '^1.4.1', 'vault dependency added')
    assert.deepEqual(merged.dsh.profile.bundles.sort(), ['dsh-codearts-dock', 'dsh-purge'])
  })

  await check('a portable spec from the vault overrides a stale local pin', async () => {
    const local = JSON.stringify({ dependencies: { dep: '^1.0.0' } })
    const incoming = JSON.stringify({ dependencies: { dep: '^2.0.0' } })
    const merged = JSON.parse(mergeProfileManifest(Buffer.from(local), Buffer.from(incoming)).toString('utf8'))
    assert.equal(merged.dependencies.dep, '^2.0.0')
  })

  console.log('\n▌ credentials')

  await check('credentials round-trip through AES-256-GCM', async () => {
    const plaintext = Buffer.from('records:\n  deepseek-account-platform/default: {}\n', 'utf8')
    const sealed = encryptBytes(plaintext, 'correct horse battery')
    assert.ok(!sealed.toString('utf8').includes('deepseek-account-platform'), 'no plaintext in ciphertext')
    assert.ok(decryptBytes(sealed, 'correct horse battery').equals(plaintext))
    assert.throws(() => decryptBytes(sealed, 'wrong passphrase'))
  })

  await check('credentials are not pushed without a passphrase', async () => {
    const home = await makeHome()
    await writeFile(join(home, '.credentials.yaml'), 'version: 1\nrecords: {}\n')
    await assert.rejects(
      pushNow({ vault: remote, home, profile: 'desktop', config: { sections: { credentials: true } } }),
      /passphrase/i,
    )
    const withPass = await pushNow({
      vault: remote,
      home,
      profile: 'desktop',
      config: { sections: { credentials: true } },
      passphrase: 'a long enough one',
    })
    assert.ok(withPass.written.includes('credentials/credentials.enc') || withPass.skipped.includes('credentials/credentials.enc'))
    await rm(home, { recursive: true, force: true })
  })

  await check('pull refuses to decrypt credentials without the passphrase', async () => {
    const home = await makeHome()
    const result = await pullNow({ vault: remote, home, profile: 'desktop', config: { sections: { credentials: true } } })
    assert.ok(result.skipped.some((entry) => entry.path.startsWith('credentials/')), JSON.stringify(result.skipped))
    assert.equal((await stat(join(home, '.credentials.yaml')).catch(() => undefined)), undefined)
    await rm(home, { recursive: true, force: true })
  })

  console.log('\n▌ preferences')

  await check('preferences persist under the storages dir', async () => {
    const home = await makeHome()
    const paths = layout({ home, profile: 'desktop' })
    const store = new PreferencesStore(paths)
    await store.load()
    await store.save({ repo: 'owner/vault', sections: { credentials: true } })
    const reread = new PreferencesStore(paths)
    const value = await reread.load()
    assert.equal(value.repo, 'owner/vault')
    assert.equal(value.sections.credentials, true)
    assert.equal(value.sections.sessions, true, 'defaults survive a partial patch')
    const device = await ensureDevice(paths)
    const again = await ensureDevice(paths)
    assert.equal(device.id, again.id, 'device id is stable')
    await rm(home, { recursive: true, force: true })
  })

  await check('a GitHub identity patch never erases the OAuth client id or sibling fields', async () => {
    const home = await makeHome()
    const paths = layout({ home, profile: 'desktop' })
    const store = new PreferencesStore(paths)
    await store.load()
    await store.save({ github: { clientId: 'client-123' } })
    const saved = await store.save({
      github: { login: 'alice', scopes: 'repo', signedInAt: '2026-12-15T00:00:00.000Z', authKind: 'oauth', tokenKind: 'oauth' },
    })
    assert.equal(saved.github.clientId, 'client-123', 'the OAuth App Client ID survives sign-in')
    assert.equal(saved.github.login, 'alice')
    assert.equal(saved.github.authKind, 'oauth')
    // Tool results must be lossless JSON: undefined would disappear in JSON and
    // would also make the Host reject the tool output.
    assert.deepEqual(JSON.parse(JSON.stringify(saved)), saved)
    await rm(home, { recursive: true, force: true })
  })

  await check('credential types are identified without exposing the token', async () => {
    assert.equal(tokenKind('github_pat_example'), 'fine-grained-pat')
    assert.equal(tokenKind('ghp_example'), 'classic-pat')
    assert.equal(tokenKind('gho_example'), 'oauth')
    assert.equal(tokenKind('ghu_example'), 'github-app')
    assert.equal(tokenKind('ghs_example'), 'github-app')
    assert.equal(tokenKind('something-else'), 'unknown')
    assert.equal(tokenKind(''), 'unknown')
  })

  console.log('\n▌ scheduled sync')

  await check('a save reports what it committed even while a listener reloads', async () => {
    const home = await makeHome()
    const paths = layout({ home, profile: 'desktop' })
    const store = new PreferencesStore(paths)
    await store.load()
    // The host's timer re-arms by reloading; that reload used to overwrite the
    // value `save` was about to return, so Settings showed the old state.
    store.subscribe(() => {
      void store.load()
    })
    const enabled = await store.save({ schedule: { enabled: true } })
    assert.equal(enabled.schedule.enabled, true, 'save reports the new state')
    const disabled = await store.save({ schedule: { enabled: false } })
    assert.equal(disabled.schedule.enabled, false)
    const persisted = await store.load()
    assert.equal(persisted.schedule.enabled, false, 'and the file agrees')
    await rm(home, { recursive: true, force: true })
  })

  await check('schedule defaults merge without dropping unrelated fields', async () => {
    const home = await makeHome()
    const paths = layout({ home, profile: 'desktop' })
    const store = new PreferencesStore(paths)
    await store.load()
    const saved = await store.save({ schedule: { intervalMinutes: 5 } })
    assert.equal(saved.schedule.intervalMinutes, 5)
    assert.equal(saved.schedule.mode, 'push', 'unset fields keep their default')
    assert.equal(saved.schedule.enabled, false, 'scheduling stays opt-in')
    assert.equal(saved.sections.sessions, true, 'sections untouched')
    await rm(home, { recursive: true, force: true })
  })

  await check('a partial schedule patch never resets the fields it omits', async () => {
    const home = await makeHome()
    const paths = layout({ home, profile: 'desktop' })
    const store = new PreferencesStore(paths)
    await store.load()
    // A re-arm listener that reloads asynchronously is what the plugin installs;
    // a read landing after a write must not publish the older document.
    store.subscribe(() => {
      void (async () => {
        await store.load()
      })()
    })
    await store.save({ schedule: { enabled: true, intervalMinutes: 15, mode: 'pull' } })
    const narrowed = await store.save({ schedule: { intervalMinutes: 60 } })
    assert.equal(narrowed.schedule.intervalMinutes, 60)
    assert.equal(narrowed.schedule.mode, 'pull', 'mode survives an interval-only edit')
    assert.equal(narrowed.schedule.enabled, true, 'enabled survives it too')
    const persisted = await new PreferencesStore(paths).load()
    assert.equal(persisted.schedule.mode, 'pull', 'and the file agrees')
    assert.equal(persisted.schedule.intervalMinutes, 60)
    await rm(home, { recursive: true, force: true })
  })

  await check('a save before the first load keeps what is already on disk', async () => {
    const home = await makeHome()
    const paths = layout({ home, profile: 'desktop' })
    await mkdir(join(home, 'storages', 'sync-station'), { recursive: true })
    await writeFile(
      paths.preferencesFile,
      JSON.stringify({ repo: 'owner/configured', deviceLabel: 'my-mac', sections: { credentials: true } }),
    )
    // The plugin arms its timer at startup and a tool call can land in the same
    // window, so a save genuinely can arrive before any load. Merging into the
    // in-memory default erased the configured repository once.
    const store = new PreferencesStore(paths)
    const saved = await store.save({ schedule: { enabled: true } })
    assert.equal(saved.repo, 'owner/configured', 'repository survives')
    assert.equal(saved.deviceLabel, 'my-mac', 'device label survives')
    assert.equal(saved.sections.credentials, true, 'a non-default section survives')
    assert.equal(saved.schedule.enabled, true, 'and the new field landed')
    const onDisk = JSON.parse(await readFile(paths.preferencesFile, 'utf8'))
    assert.equal(onDisk.repo, 'owner/configured')
    await rm(home, { recursive: true, force: true })
  })

  await check('a read racing a write never leaves state rolled back', async () => {
    const home = await makeHome()
    const paths = layout({ home, profile: 'desktop' })
    await mkdir(join(home, 'storages', 'sync-station'), { recursive: true })
    await writeFile(paths.preferencesFile, JSON.stringify({ repo: 'owner/before', deviceLabel: 'keep-me' }))

    // Both orders are legitimate interleavings; neither may lose the write or
    // resurrect a pre-write document over it.
    // Each round starts from the value the previous round committed, so the two
    // legitimate observations are "the previous commit" and "this one".
    let baseline = 'owner/before'
    for (let attempt = 0; attempt < 12; attempt++) {
      const store = new PreferencesStore(paths)
      const [read, written] = await Promise.all([
        store.load(),
        store.save({ repo: `owner/round-${attempt}` }),
      ])
      // The read was queued first, so it legitimately observes the old value;
      // what must never happen is the write being lost or the final state
      // falling back to a pre-write document.
      assert.equal(written.repo, `owner/round-${attempt}`)
      // Which of the two committed states the read observes depends on queue
      // order, and both are legitimate. Only a third value — a default, or a
      // document assembled from mismatched halves — means state was corrupted.
      const allowed = [baseline, `owner/round-${attempt}`]
      assert.ok(allowed.includes(read.repo), `a queued read sees one of the two committed states, got ${read.repo}`)
      assert.equal(store.value.repo, `owner/round-${attempt}`, 'final state is the write')
      assert.equal(store.value.deviceLabel, 'keep-me', 'an untouched field is never erased')
      const onDisk = JSON.parse(await readFile(paths.preferencesFile, 'utf8'))
      assert.equal(onDisk.repo, `owner/round-${attempt}`)
      baseline = `owner/round-${attempt}`
    }
    await rm(home, { recursive: true, force: true })
  })

  console.log('\n▌ daily scheduling')

  await check('a daily slot lands on the wall clock, not on app start', async () => {
    const zone = 'Asia/Shanghai'
    const evening = new Date('2026-11-27T18:30:00+08:00')
    const plan = nextRun({ kind: 'daily', dailyTime: '02:00', timeZone: zone }, evening)
    // 18:30 -> next 02:00 is tomorrow 02:00 local.
    assert.equal(zoneParts(zone, plan.at).day, 28)
    assert.equal(zoneParts(zone, plan.at).hour, 2)
    assert.ok(plan.delayMs > 7 * 3600_000 && plan.delayMs < 8 * 3600_000)

    const before = nextRun({ kind: 'daily', dailyTime: '02:00', timeZone: zone }, new Date('2026-11-27T01:30:00+08:00'))
    assert.equal(zoneParts(zone, before.at).day, 27, 'still today when the slot is ahead')
    assert.equal(before.delayMs, 30 * 60_000)
  })

  await check('the slot is strictly after now, so it cannot double-fire', async () => {
    const zone = 'Asia/Shanghai'
    const exactly = new Date('2026-11-27T02:00:00+08:00')
    const plan = nextRun({ kind: 'daily', dailyTime: '02:00', timeZone: zone }, exactly)
    assert.ok(plan.at.getTime() > exactly.getTime(), 'never returns the instant it was asked from')
    assert.equal(zoneParts(zone, plan.at).day, 28)
  })

  await check('a zone far from UTC picks the right local date', async () => {
    // UTC+14 is a real zone; walking UTC days instead of local ones lands a day
    // early there, which would run the sync on the wrong date.
    const zone = 'Pacific/Kiritimati'
    const now = new Date('2026-11-27T20:00:00+14:00')
    const plan = nextRun({ kind: 'daily', dailyTime: '02:00', timeZone: zone }, now)
    assert.equal(zoneParts(zone, plan.at).hour, 2)
    assert.ok(plan.at.getTime() > now.getTime())
  })

  await check('a DST gap still yields an instant instead of throwing', async () => {
    // New York springs forward at 02:00 on 2026-03-08, so 02:00 does not exist.
    const zone = 'America/New_York'
    const slot = instantForLocalDay(zone, 2026, 3, 8, 2, 0)
    assert.ok(Number.isFinite(slot.getTime()))
    const local = zoneParts(zone, slot)
    assert.ok(local.hour === 2 || local.hour === 3, `landed at ${local.hour}:00, not a crash`)
  })

  await check('a missed slot is reported so the run is not skipped for a day', async () => {
    const zone = 'Asia/Shanghai'
    const schedule = { kind: 'daily', dailyTime: '02:00', timeZone: zone, catchUp: true }
    // 06:00, slot was 02:00 — a laptop that woke up late.
    const plan = nextRun(schedule, new Date('2026-11-27T06:00:00+08:00'))
    assert.equal(plan.missed, true)
    assert.equal(plan.delayMs, 0, 'runs immediately')
    // With catch-up off, it waits for tomorrow instead.
    const off = nextRun({ ...schedule, catchUp: false }, new Date('2026-11-27T06:00:00+08:00'))
    assert.equal(off.missed, false)
    assert.equal(zoneParts(zone, off.at).day, 28)
  })

  await check('interval scheduling keeps its floor and ceiling', async () => {
    const now = new Date('2026-11-27T10:00:00+08:00')
    assert.equal(nextRun({ kind: 'interval', intervalMinutes: 30 }, now).delayMs, 30 * 60_000)
    assert.equal(nextRun({ kind: 'interval', intervalMinutes: 0 }, now).delayMs, 30 * 60_000, 'falls back to the default')
    assert.equal(nextRun({ kind: 'interval', intervalMinutes: 99999 }, now).delayMs, 24 * 60 * 60_000, 'clamped to a day')
  })

  await check('clock parsing rejects what is not a time', async () => {
    assert.deepEqual(parseClock('02:00'), { hour: 2, minute: 0 })
    assert.deepEqual(parseClock('23:59'), { hour: 23, minute: 59 })
    assert.equal(parseClock('24:00'), undefined)
    assert.equal(parseClock('02:60'), undefined)
    assert.equal(parseClock('2:5'), undefined)
    assert.equal(parseClock(''), undefined)
  })

  await check('the schedule is described the same way the UI shows it', async () => {
    assert.equal(describeSchedule({ kind: 'daily', dailyTime: '02:00', timeZone: 'Asia/Shanghai', mode: 'push' }), 'Daily at 02:00 (Asia/Shanghai), push')
    assert.equal(describeSchedule({ kind: 'interval', intervalMinutes: 15, mode: 'pull' }), 'Every 15 minutes, pull')
  })

  const failed = results.filter((entry) => entry.ok === false)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error('driver failed:', error)
  process.exitCode = 1
})
