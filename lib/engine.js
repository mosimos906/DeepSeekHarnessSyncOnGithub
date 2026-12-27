/**
 * The sync engine: one place that decides what a push and a pull would do,
 * executes them, and keeps a durable last-sync record so "what changed since I
 * last synced" has an answer that survives a restart.
 *
 * Design decisions worth stating, because they are the ones users feel:
 *
 * - **Push is additive and idempotent.** A file whose git blob id already
 *   matches the vault head is skipped, so pushing twice is one no-op commit.
 * - **Pull never clobbers a live session.** Writing a log under a session the
 *   Host currently holds open would race the writer, so a live session is
 *   staged and reported instead of installed.
 * - **Append-only history is resolved by length.** Two copies of one session
 *   are a prefix and a longer prefix; the longer one wins without a prompt, and
 *   only a genuinely divergent log becomes a conflict.
 * - **Every overwrite is backed up first.** Pull takes a copy into
 *   `storages/sync-station/backups/` before replacing any existing file.
 *
 * @module dsh-github-sync/engine
 */

import { copyFile, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { layout, projectKey } from './paths.js'
import {
  compareSessionLogs,
  collectVault,
  decryptBytes,
  encryptBytes,
  parseManifest,
  remoteSessionHeader,
  scanLocalSessions,
} from './vault.js'
import { BlobUploadError, GitHubVault } from './github.js'
import { ensureDir, exists, gitBlobId, nowIso, readJson, remove, sha256, token, walk, writeFileAtomic, writeJsonAtomic } from './util.js'
import {
  CHUNK_SIZE_BYTES,
  CHUNK_MIN_SIZE_BYTES,
  CHUNK_THRESHOLD_BYTES,
  CHUNK_VAULT_VERSION,
  ENVIRONMENT_VAULT_VERSION,
  applyChunkFormat,
  isInternalVaultPath,
  packVaultFiles,
  readVaultFile,
} from './chunks.js'
import { createSessionCanonicalizer, localizeSession } from './session-map.js'
import {
  WORKSPACE_CATALOG_VAULT_PATH,
  WORKSPACE_VAULT_PATH,
  WorkspaceMappingError,
  applyRule,
  canonicalToLocalEnvironmentMap,
  canonicalizeWorkspaceEnvironments,
  emptyWorkspaceDocument,
  isDirectoryPath,
  mergeWorkspacesForPull,
  mergeWorkspacesForVault,
  normalizeWorkspaceDocument,
  serializeWorkspaceDocument,
  workspaceRecords,
} from './workspace-map.js'

/** Vault-relative path of the manifest. */
const MANIFEST_PATH = 'vault.json'

/**
 * Vault formats this build can read. Format 2 added workspace-relative cwds,
 * format 3 added chunks, and format 4 adds DSH 0.4 workspace environments and
 * portable environment ids in session logs.
 */
const MAPPED_VAULT_VERSIONS = new Set([2, CHUNK_VAULT_VERSION, ENVIRONMENT_VAULT_VERSION])

/**
 * A push is all-or-nothing for the selected sections. This means the same
 * guarantee as the Git commit: a successful result only exists when every
 * selected local item was collected and the remote tree and branch head were
 * verified again after the update.
 */
export class PushIncompleteError extends Error {
  constructor(warnings) {
    const shown = warnings.slice(0, 20)
    const more = warnings.length > shown.length ? `\n- …and ${warnings.length - shown.length} more` : ''
    super(
      `Push stopped before uploading anything: ${warnings.length} selected item(s) could not be collected. `
      + `Fix these or disable their section, then push again.\n${shown.map((warning) => `- ${warning}`).join('\n')}${more}`,
    )
    this.name = 'PushIncompleteError'
    this.code = 'push-incomplete'
    this.status = 422
    this.warnings = [...warnings]
    this.details = [...warnings]
  }
}

/** The remote did not match the snapshot this push attempted to publish. */
export class PushVerificationError extends Error {
  constructor(message, details = []) {
    super(message)
    this.name = 'PushVerificationError'
    this.code = 'push-verification'
    this.status = 502
    this.details = [...details]
  }
}

/**
 * Re-read the branch after the ref update and prove the committed tree still
 * contains every physical path this push built, with the exact blob ids, and
 * that removed chunks are gone. A short retry covers a transient stale HEAD
 * response; a permanent mismatch must never be reported as success.
 */
async function verifyRemoteSnapshot(vault, commit, expectedFiles, removals) {
  const expected = new Map()
  for (const [path, bytes] of expectedFiles) expected.set(path, gitBlobId(bytes))
  let lastProblems = []
  for (let attempt = 0; attempt < 3; attempt++) {
    const state = await vault.headTree()
    const problems = []
    if (state.commit !== commit) problems.push(`branch head is ${state.commit ?? 'unreadable'} instead of ${commit}`)
    for (const [path, id] of expected) {
      if (state.entries.get(path) !== id) problems.push(path)
    }
    for (const path of removals) {
      if (state.entries.has(path)) problems.push(`${path} (was not removed)`)
    }
    if (problems.length === 0) return
    lastProblems = problems
    if (attempt < 2) await new Promise((done) => setTimeout(done, 300 * (attempt + 1)))
  }
  const shown = lastProblems.slice(0, 5).join(', ')
  throw new PushVerificationError(
    `Remote verification failed after the push: ${lastProblems.length} entry/entries did not match the local snapshot (${shown}${lastProblems.length > 5 ? ', …' : ''}). `
    + `The branch may already contain commit ${commit}; run Preview and Push again instead of assuming the transfer completed.`,
    lastProblems,
  )
}

/**
 * Split a vault-relative path into safe segments. A pull must never let a
 * crafted tree entry escape its section root; the manifest / tree come from a
 * remote repository even when that repository is private, and Windows treats a
 * backslash inside a segment as another separator.
 */
function vaultPathSegments(vaultPath) {
  if (typeof vaultPath !== 'string' || vaultPath === '' || vaultPath.includes('\u0000')) return undefined
  const parts = vaultPath.split('/')
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') return undefined
    if (part.includes('\\')) return undefined
    if (/^[A-Za-z]:/.test(part)) return undefined
  }
  return parts
}

function isWithinRoot(root, target) {
  const base = resolve(root)
  const resolved = resolve(target)
  return resolved === base || resolved.startsWith(`${base}${sep}`)
}

/** Read and normalize this device's workspace registry. */
async function readLocalWorkspaceDocument(paths) {
  let bytes
  try {
    bytes = await readFile(paths.workspaceFile)
  } catch (error) {
    const warnings = error?.code === 'ENOENT'
      ? []
      : [`The workspace registry could not be read: ${error?.message ?? error}`]
    return { bytes: undefined, document: undefined, warnings }
  }
  const normalized = normalizeWorkspaceDocument(bytes)
  return { bytes, document: normalized.document, warnings: normalized.warnings }
}

/** Read and normalize the workspace registry stored in the vault. */
async function readVaultWorkspaceDocument(vault, state) {
  const snapshot = state ?? (await vault.headTree())
  const bytes = await readVaultFile(vault, snapshot, WORKSPACE_VAULT_PATH)
  if (bytes === undefined) return { bytes: undefined, document: undefined, warnings: [] }
  const normalized = normalizeWorkspaceDocument(bytes)
  return {
    bytes,
    document: normalized.document === undefined ? undefined : canonicalizeWorkspaceEnvironments(normalized.document),
    warnings: normalized.warnings,
  }
}

/** This build cannot safely consume an older mapped vault or one newer than it knows. */
function assertMappedVault(manifest) {
  if (manifest === undefined || manifest === null) return
  if (!MAPPED_VAULT_VERSIONS.has(manifest.version)) {
    throw new WorkspaceMappingError(
      `The repository uses vault format ${String(manifest.version ?? 'unknown')}; this build reads formats 2, ${CHUNK_VAULT_VERSION}, and ${ENVIRONMENT_VAULT_VERSION}. Update the GitHub sync plugin on every device. A format-1 repository written by the old dsh-sync-station layout cannot be migrated; use a fresh private repository.`,
      'vault-format',
    )
  }
}

/** Mapped sessions need the workspace registry to resolve their cwd. */
function assertMappingSections(sections) {
  if (sections?.sessions !== false && sections?.workspaces === false) {
    throw new WorkspaceMappingError(
      'GitHub sync maps session project paths through the Workspaces section. Enable Workspaces, or disable Sessions, before syncing.',
      'mapping-needs-workspaces',
    )
  }
}

/** Options shared by the mapping helpers. */
function mappingContext(options) {
  return {
    manualRules: options.workspacePathRules ?? [],
    localHome: options.localHome ?? homedir(),
    directoryExists: isDirectoryPath,
    canonicalizePath: async (candidate) => {
      try {
        return await realpath(candidate)
      } catch {
        return candidate
      }
    },
  }
}

/** Default preferences; every field is user-editable in Settings. */
export const DEFAULT_PREFERENCES = {
  repo: '',
  branch: 'main',
  autoPullOnStart: true,
  autoPushOnIdle: false,
  sections: {
    sessions: true,
    workspaces: true,
    presets: true,
    plugins: true,
    prompt: false,
    credentials: false,
    attachments: false,
  },
  keepBackups: 10,
  deviceLabel: '',
  /**
   * Local-only remote-prefix to local-prefix workspace path rules. These are
   * never shipped to the vault; they help a device whose project roots differ
   * from the remote paths.
   */
  workspacePathRules: [],
  /** Scheduled background sync: off by default, opt-in per device. */
  schedule: {
    enabled: false,
    /**
     * How the next run is chosen.
     *
     * `interval` is a plain timer; `daily` targets a wall-clock time, which is
     * what a nightly run means — an interval anchored to whenever the
     * app happened to start drifts a little every launch.
     */
    // Defaults to a nightly slot, which is what most people mean by a
    // background sync, and a 30-minute timer on a laptop mostly just wakes up to
    // push a session that has not changed.
    kind: 'daily',
    intervalMinutes: 30,
    /** `HH:mm` in the schedule's own time zone, used when kind is 'daily'. */
    dailyTime: '02:00',
    /** IANA zone for dailyTime; null means this machine's zone. */
    timeZone: null,
    /**
     * Run at the next opportunity after the machine wakes instead of waiting for
     * the following day. A laptop asleep at 02:00 would otherwise skip the night
     * entirely, which is the common case for "run at night".
     */
    catchUp: true,
    /** What a tick does. Push is the safe default; pulling unattended is not. */
    mode: 'push',
    /** Skip a tick while another turn is running, so a sync never interrupts work. */
    onlyWhenIdle: true,
  },
  /** GitHub sign-in state; the token itself lives in the Host credential store. */
  github: {
    /** OAuth App client id used for the device flow; the user supplies it once. */
    clientId: '',
    login: null,
    avatarUrl: null,
    scopes: null,
    signedInAt: null,
    /** How the saved identity was supplied: token, oauth, or null. */
    authKind: null,
    /** Token type inferred from its public prefix, for display only. */
    tokenKind: null,
  },
  lastSyncAt: null,
  lastCommit: null,
  lastDirection: null,
}

/**
 * Merge a stored document over the defaults.
 *
 * Extracted because both `load()` and `save()` need the identical result: two
 * merge expressions that drift apart are how a partial write starts erasing a
 * configured value.
 * @param {unknown} stored parsed file contents, possibly undefined
 * @param {object} fallback value to keep when the file has no such field
 */
function mergePreferences(stored, fallback = DEFAULT_PREFERENCES) {
  if (stored === undefined || stored === null || typeof stored !== 'object' || Array.isArray(stored)) {
    return {
      ...DEFAULT_PREFERENCES,
      ...fallback,
      sections: { ...DEFAULT_PREFERENCES.sections, ...(fallback.sections ?? {}) },
      schedule: { ...DEFAULT_PREFERENCES.schedule, ...(fallback.schedule ?? {}) },
      github: { ...DEFAULT_PREFERENCES.github, ...(fallback.github ?? {}) },
    }
  }
  return {
    ...DEFAULT_PREFERENCES,
    ...fallback,
    ...stored,
    sections: { ...DEFAULT_PREFERENCES.sections, ...(fallback.sections ?? {}), ...(stored.sections ?? {}) },
    schedule: { ...DEFAULT_PREFERENCES.schedule, ...(fallback.schedule ?? {}), ...(stored.schedule ?? {}) },
    github: { ...DEFAULT_PREFERENCES.github, ...(fallback.github ?? {}), ...(stored.github ?? {}) },
  }
}

/**
 * Durable preferences + last-sync record, separate from the plugin's Config so
 * the save path never has to rewrite the profile patch.
 */
export class PreferencesStore {
  constructor(paths, log) {
    this.paths = paths
    this.log = log ?? (() => {})
    this.value = { ...DEFAULT_PREFERENCES }
    this.listeners = new Set()
    /**
     * Serializes every load and save.
     *
     * Both operations read the file and then assign derived state, so letting
     * them interleave means one publishes a document computed from bytes the
     * other already replaced — which is how "enable scheduled sync" reported the
     * old value, and how a partial write erased a configured repository. A
     * ticket comparison cannot fix it: a read that loses the race has nothing
     * fresh to return yet. Queueing makes the ordering real instead of guessed.
     */
    this.chain = Promise.resolve()
    this.ticket = 0
  }

  /**
   * Observe committed saves.
   *
   * The timer needs this: a user who changes the interval in Settings must not
   * wait out the previous interval before the new one applies, and a save made
   * from the agent tool has to reach the same timer. Notifying only after the
   * write lands means the timer never arms from a value that failed to persist.
   * @param {() => void} listener
   * @returns {() => void}
   */
  subscribe(listener) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Run one operation after every previously queued one has settled. */
  enqueue(operation) {
    const run = this.chain.then(operation, operation)
    // The chain must not reject for queued callers, or one failed save would
    // poison every later read; the caller still sees its own rejection.
    this.chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  load() {
    return this.enqueue(async () => {
      const stored = await readJson(this.paths.preferencesFile)
      this.loaded = true
      this.value = mergePreferences(stored, this.value)
      return this.value
    })
  }

  /**
   * Commit a partial patch.
   *
   * The base is read from DISK, not from memory. A `save()` can arrive before
   * the first `load()` ever completed — the timer arms at startup and a tool
   * call can land in the same window — and merging into the in-memory default
   * would then write a document whose unmentioned fields are defaults. That is
   * exactly how the configured repository and device label were erased once.
   */
  save(patch) {
    return this.enqueue(async () => {
    this.ticket += 1
    const onDisk = await readJson(this.paths.preferencesFile)
    const base = mergePreferences(onDisk, this.value)
    const next = {
      ...base,
      ...patch,
      sections: { ...base.sections, ...(patch?.sections ?? {}) },
      schedule: { ...base.schedule, ...(patch?.schedule ?? {}) },
      github: { ...base.github, ...(patch?.github ?? {}) },
    }
    this.value = next
    this.loaded = true
    await writeJsonAtomic(this.paths.preferencesFile, next, 0o600)
    // Snapshot before notifying. A listener is free to call `load()` — the
    // timer's re-arm does exactly that — and that reload reassigns `this.value`
    // asynchronously while this call is still in flight. Returning `this.value`
    // at the end would then hand the caller the value it just overwrote instead
    // of the one it just committed.
    const saved = { ...next, sections: { ...next.sections }, schedule: { ...next.schedule }, github: { ...next.github } }
    for (const listener of [...this.listeners]) {
      try {
        listener(saved)
      } catch (error) {
        this.log(`Preference listener failed: ${error?.message ?? error}`)
      }
    }
    return saved
    })
  }
}

/** A device identity that is stable per install but never a hardware fingerprint. */
export async function ensureDevice(paths) {
  const stored = await readJson(paths.deviceFile)
  if (stored?.id !== undefined) return stored
  const device = { id: token(8), createdAt: nowIso(), host: process.env.DSH_DEVICE_LABEL ?? '' }
  await writeJsonAtomic(paths.deviceFile, device, 0o600)
  return device
}

/** Human summary of a session for the UI table. */
function describeSession(session) {
  return {
    id: session.header?.id ?? session.dir,
    title: session.header?.title ?? session.header?.agentPreset ?? session.dir,
    cwd: session.header?.cwd ?? '',
    project: session.project,
    dir: session.dir,
    events: session.eventCount,
    lastSeq: session.lastSeq,
    lastTime: session.lastTime,
    size: session.size,
    path: session.relative,
  }
}

/**
 * Build the diff between this device and the vault.
 *
 * Pure reading: it fetches the manifest and the session artifacts it needs,
 * performs no writes, and reports counts so a caller can decide before acting.
 * @param {object} options
 * @returns {Promise<object>}
 */
export async function planSync(options) {
  const paths = layout({ home: options.home, profile: options.profile })
  const vault = options.vault
  const mapping = options.workspaceMapping !== false
  const state = await vault.headTree()
  const manifestBytes = state.entries.has(MANIFEST_PATH)
    ? await vault.blob(state.entries.get(MANIFEST_PATH))
    : undefined
  const manifest = manifestBytes === undefined ? undefined : parseManifest(manifestBytes)
  let transform
  let workspaceMappingPreview
  if (mapping) {
    assertMappedVault(manifest)
    const localWorkspace = await readLocalWorkspaceDocument(paths)
    const remoteWorkspace = await readVaultWorkspaceDocument(vault, state)
    const merged = await mergeWorkspacesForPull({
      localDocument: localWorkspace.document,
      remoteDocument: remoteWorkspace.document,
      ...mappingContext(options),
    })
    transform = createSessionCanonicalizer(merged.document ?? localWorkspace.document)
    workspaceMappingPreview = {
      matches: merged.matches ?? [],
      rules: merged.rules ?? [],
      unresolved: merged.unresolved ?? [],
      warnings: merged.warnings ?? [],
    }
  }
  const local = await scanLocalSessions({ home: paths.home, transform })
  const remoteBySession = new Map()
  for (const entry of manifest?.sessions ?? []) {
    remoteBySession.set(entry.id, entry)
  }
  const localById = new Map()
  for (const session of local.sessions) {
    if (session.header?.id !== undefined) localById.set(session.header.id, session)
  }

  const pull = []
  const push = []
  const conflicts = []

  for (const [id, remote] of remoteBySession) {
    const mine = localById.get(id)
    if (mine === undefined) {
      pull.push({ id, kind: 'new', remote: { events: remote.events, cwd: remote.cwd, lastTime: remote.lastTime, size: remote.size, path: remote.file } })
      continue
    }
    if (remote.sha256 === mine.hash) continue
    const remoteBytes = await readVaultFile(vault, state, remote.file)
    if (remoteBytes === undefined) {
      throw new Error(`The repository manifest lists ${remote.file}, but that file is missing from the current tree.`)
    }
    const verdict = compareSessionLogs(mine.bytes, remoteBytes, remote.file.endsWith('.zstd') ? 'zstd' : 'none')
    if (verdict === 'remote-superset') {
      pull.push({ id, kind: 'ahead', remote: { events: remote.events, localEvents: mine.eventCount, lastTime: remote.lastTime, path: remote.file } })
    } else if (verdict === 'local-superset') {
      push.push({ id, kind: 'ahead', localEvents: mine.eventCount, remoteEvents: remote.events, path: mine.relative })
    } else if (verdict === 'divergent') {
      conflicts.push({
        id,
        kind: 'session-divergent',
        localEvents: mine.eventCount,
        remoteEvents: remote.events,
        localTime: mine.lastTime,
        remoteTime: remote.lastTime,
        localPath: `sessions/${mine.relative}`,
        remotePath: remote.file,
      })
    }
  }

  for (const [id, mine] of localById) {
    if (remoteBySession.has(id)) continue
    push.push({ id, kind: 'new', localEvents: mine.eventCount, localTime: mine.lastTime, path: mine.relative })
  }

  // Non-session sections are compared as whole documents: they are small,
  // and a field-level merge would invent policy the Host itself does not have.
  const otherSections = []
  const wanted = new Map()
  for (const [path, sha] of state.entries) {
    if (path === MANIFEST_PATH || path.startsWith('sessions/') || isInternalVaultPath(path)) continue
    wanted.set(path, sha)
  }
  const sectionPaths = [...new Set([...wanted.keys()].map((path) => path.split('/')[0]))]
  for (const section of sectionPaths) {
    const localHash = await hashLocalSection(paths, section)
    const remoteHashes = [...wanted.entries()].filter(([path]) => path.split('/')[0] === section)
    otherSections.push({
      section,
      local: localHash,
      remote: remoteHashes.length,
    })
  }

  const counts = {
    pullNew: pull.filter((item) => item.kind === 'new').length,
    pullAhead: pull.filter((item) => item.kind === 'ahead').length,
    pushNew: push.filter((item) => item.kind === 'new').length,
    pushAhead: push.filter((item) => item.kind === 'ahead').length,
    conflicts: conflicts.length,
    localSessions: local.sessions.length,
    remoteSessions: (manifest?.sessions ?? []).length,
  }
  return {
    vault: {
      manifest: manifest === undefined
        ? null
        : {
            pushedAt: manifest.pushedAt,
            device: manifest.device,
            counts: manifest.counts,
            sections: manifest.sections,
            files: Array.isArray(manifest.files) ? manifest.files.length : 0,
          },
      commit: state.commit,
      branch: vault.branch,
      repo: vault.repo,
    },
    local: { root: paths.sessionsRoot, sessions: local.sessions.length },
    pull,
    push,
    conflicts,
    otherSections,
    counts,
    ...(workspaceMappingPreview === undefined ? {} : { workspaceMapping: workspaceMappingPreview }),
    checkedAt: nowIso(),
  }
}

/**
 * Read the repository's workspaces and report how each one maps locally.
 *
 * This is the read-only feed for the panel's per-workspace path inputs. It
 * avoids the session comparison that `planSync` performs, so opening the
 * mapping card does not download large session logs just to fill a form.
 * @param {object} options
 */
export async function workspaceMappingReport(options) {
  const paths = layout({ home: options.home, profile: options.profile })
  const state = await options.vault.headTree()
  const manifestBytes = state.entries.has(MANIFEST_PATH)
    ? await options.vault.blob(state.entries.get(MANIFEST_PATH))
    : undefined
  const manifest = manifestBytes === undefined ? undefined : parseManifest(manifestBytes)
  if (manifestBytes !== undefined && manifest === undefined) {
    throw new WorkspaceMappingError(
      'The repository manifest could not be read. This build cannot map the vault safely.',
      'invalid-manifest',
    )
  }
  assertMappedVault(manifest)
  const localWorkspace = await readLocalWorkspaceDocument(paths)
  const remoteWorkspace = await readVaultWorkspaceDocument(options.vault, state)
  const merged = await mergeWorkspacesForPull({
    localDocument: localWorkspace.document,
    remoteDocument: remoteWorkspace.document,
    ...mappingContext(options),
  })
  const unresolvedIds = new Set((merged.unresolved ?? []).map((entry) => entry.id))
  const manualRules = (merged.rules ?? []).filter((rule) => rule.manual === true)

  let catalog
  try {
    const bytes = await readVaultFile(options.vault, state, WORKSPACE_CATALOG_VAULT_PATH)
    if (bytes !== undefined) {
      const parsed = JSON.parse(bytes.toString('utf8'))
      if (parsed?.kind === 'dsh-sync-workspace-catalog' && Array.isArray(parsed.workspaces)) {
        catalog = parsed.workspaces
      }
    }
  } catch {
    // The authoritative registry still supplies the mapping list. The catalog
    // is a convenience file for Git readers and does not block pull.
  }

  return {
    workspaces: (merged.mappings ?? []).map((mapping) => {
      const pathRule = manualRules.some((rule) => applyRule(mapping.remotePath, rule) !== undefined)
      const unresolved = unresolvedIds.has(mapping.remoteId)
      return {
        id: mapping.remoteId,
        title: mapping.title,
        remotePath: mapping.remotePath,
        localPath: unresolved ? null : mapping.localPath,
        resolved: !unresolved,
        how: mapping.how,
        pathRule,
        // The panel only asks for a folder when no rule or local workspace
        // already determines one. Existing mappings stay visible and can be
        // changed through a more specific manual rule.
        editable: unresolved && !pathRule,
      }
    }),
    unresolved: merged.unresolved ?? [],
    rules: merged.rules ?? [],
    warnings: [...localWorkspace.warnings, ...remoteWorkspace.warnings, ...(merged.warnings ?? [])],
    catalogPath: WORKSPACE_CATALOG_VAULT_PATH,
    catalog: catalog ?? null,
  }
}

/** Aggregate local state of one top-level vault section. */
async function hashLocalSection(paths, section) {
  switch (section) {
    case 'storages': {
      return (await exists(paths.workspaceFile)) ? 1 : 0
    }
    case 'presets': {
      const listed = await walk(paths.presets, { maxFiles: 400 })
      return listed.length
    }
    case 'profile': {
      let count = 0
      for (const name of ['package.json', 'cordis.patch.yml']) {
        if (await exists(join(paths.profileDir, name))) count += 1
      }
      return count
    }
    case 'customization': {
      return (await exists(join(paths.home, 'prompt-inject.md'))) ? 1 : 0
    }
    case 'credentials': {
      return (await exists(paths.credentials)) ? 1 : 0
    }
    case 'attachments': {
      return (await walk(paths.attachments, { maxFiles: 1000 })).length
    }
    default:
      return 0
  }
}

/**
 * Push this device's selected sections to the vault as one commit.
 * @param {object} options
 * @returns {Promise<object>}
 */
async function pushOnce(options) {
  const paths = layout({ home: options.home, profile: options.profile })
  const device = await ensureDevice(paths)
  const sections = { sections: options.config?.sections }
  const previous = await readRemoteManifest(options.vault)
  const mapping = options.workspaceMapping !== false
  const selected = options.config?.sections ?? {}
  const preflightWarnings = []
  let sessionTransform
  let workspaceDocumentOverride

  if (mapping) {
    assertMappingSections(selected)
    assertMappedVault(previous.manifest)
    const localWorkspace = await readLocalWorkspaceDocument(paths)
    if (selected.workspaces !== false) {
      const remoteWorkspace = await readVaultWorkspaceDocument(options.vault)
      preflightWarnings.push(...localWorkspace.warnings, ...remoteWorkspace.warnings)
      const merged = await mergeWorkspacesForVault({
        localDocument: localWorkspace.document,
        remoteDocument: remoteWorkspace.document,
        ...mappingContext(options),
      })
      preflightWarnings.push(...(merged.warnings ?? []))
      if (merged.mirrors.length > 0) {
        const mirror = merged.mirrors[0]
        throw new WorkspaceMappingError(
          `The workspace "${mirror.localTitle}" on this device appears to be the same project as "${mirror.remoteTitle}" in the repository (matched by ${mirror.how}). Pull first so the plugin can align their workspace IDs and paths, then push again.`,
          'workspace-identity',
        )
      }
      if (merged.document !== undefined) {
        workspaceDocumentOverride = Buffer.from(`${JSON.stringify(serializeWorkspaceDocument(merged.document), undefined, 2)}\n`, 'utf8')
      }
      // Local sessions carry local workspace ids; after a pull those ids match
      // the repository's ids. The session header is made portable here.
      sessionTransform = createSessionCanonicalizer(localWorkspace.document ?? emptyWorkspaceDocument())
    }
  }

  /**
   * Is this push a real no-op?
   *
   * The manifest carries a timestamp, so it differs from the committed one on
   * every single call. Deciding "nothing changed" has to ignore the manifest and
   * compare the *physical* payload blobs against the head tree. Large payload
   * files are packed into descriptors plus chunks before this comparison, so a
   * large file that did not change is still a no-op.
   */
  // Follow the repository's existing chunking when it is smaller than this
  // build's default. That keeps two devices from re-chunking the same files
  // back and forth after one side needed a smaller transport chunk.
  const remoteChunking = previous.manifest?.chunking ?? {}
  const remoteChunkSize = Number.isInteger(remoteChunking.chunkBytes) && remoteChunking.chunkBytes > 0
    ? remoteChunking.chunkBytes
    : undefined
  const remoteThreshold = Number.isInteger(remoteChunking.thresholdBytes) && remoteChunking.thresholdBytes >= 0
    ? remoteChunking.thresholdBytes
    : undefined
  const requestedChunkSize = options.chunkSize ?? CHUNK_SIZE_BYTES
  const effectiveChunkSize = remoteChunkSize === undefined
    ? requestedChunkSize
    : Math.min(requestedChunkSize, remoteChunkSize)
  const effectiveThreshold = options.chunkThreshold !== undefined
    ? (remoteThreshold === undefined
        ? options.chunkThreshold
        : Math.min(options.chunkThreshold, remoteThreshold))
    : Math.min(CHUNK_THRESHOLD_BYTES, effectiveChunkSize, remoteThreshold ?? Number.MAX_SAFE_INTEGER)
  const chunkSettings = {
    chunkSize: effectiveChunkSize,
    chunkThreshold: effectiveThreshold,
  }
  const draft = await collectVault({
    config: sections,
    device: { ...device, label: options.deviceLabel ?? device.id },
    home: paths.home,
    profile: paths.profile,
    workspaceMapping: mapping,
    ...(sessionTransform === undefined ? {} : { transform: sessionTransform }),
    ...(workspaceDocumentOverride === undefined ? {} : { workspaceDocumentOverride }),
    ...(previous.manifest?.pushedAt === undefined ? {} : { pushedAt: previous.manifest.pushedAt }),
    encryptor: options.passphrase === undefined ? undefined : (plaintext) => encryptBytes(plaintext, options.passphrase),
  })
  if (mapping) draft.manifest.version = ENVIRONMENT_VAULT_VERSION
  const warnings = [...new Set([...preflightWarnings, ...draft.warnings])]
  if (options.dryRun !== true && warnings.length > 0) throw new PushIncompleteError(warnings)
  const head = await options.vault.headTree()
  const packed = packVaultFiles(draft.files, {
    previousEntries: head.entries,
    ...chunkSettings,
  })
  // Format 3 is sticky. Once the repository has seen chunks, every later push
  // keeps the marker even when this device currently has no large files.
  applyChunkFormat(draft.manifest, packed, previous.manifest?.version)
  const applyManifest = () => {
    packed.files.set(MANIFEST_PATH, Buffer.from(`${JSON.stringify(draft.manifest, undefined, 2)}\n`, 'utf8'))
  }
  applyManifest()

  const changes = []
  for (const [path, bytes] of packed.files) {
    if (path === MANIFEST_PATH) continue
    if (head.entries.get(path) !== gitBlobId(bytes)) changes.push(path)
  }
  for (const path of packed.removals) {
    if (!packed.files.has(path) && head.entries.has(path)) changes.push(path)
  }
  const payloadWouldChange = changes.length > 0
  const chunking = {
    chunkedFiles: packed.chunkedFiles,
    chunkCount: packed.chunkCount,
    removedChunks: packed.removals.length,
    chunkSize: packed.chunkSize,
    chunkThreshold: packed.chunkThreshold,
  }

  if (options.dryRun === true) {
    return {
      dryRun: true,
      files: packed.files.size,
      logicalFiles: draft.files.size,
      ...chunking,
      manifest: draft.manifest,
      warnings,
      planned: [...packed.files.keys()].slice(0, 200),
      wouldChange: payloadWouldChange,
      changes: changes.slice(0, 200),
    }
  }
  if (!payloadWouldChange) {
    return {
      commit: head.commit ?? null,
      written: [],
      writtenLogical: [],
      skipped: [...packed.files.keys()],
      skippedLogical: [...draft.files.keys()],
      removed: [],
      ...chunking,
      manifest: draft.manifest,
      warnings,
      sections: draft.manifest.sections,
      noChanges: true,
    }
  }

  // The no-op comparison used the previous timestamp. A real commit gets a
  // fresh one; the payload (and therefore the chunk set) is unchanged.
  draft.manifest.pushedAt = nowIso()
  applyManifest()
  const message = options.message ?? `sync: push from ${device.id} (${draft.manifest.counts.sessions ?? 0} sessions)`
  let result
  try {
    result = await options.vault.pushFiles(packed.files, message, { remove: packed.removals })
  } catch (error) {
    if (error instanceof BlobUploadError) error.chunkSize = packed.chunkSize
    throw error
  }
  const logical = new Set(draft.files.keys())
  await verifyRemoteSnapshot(options.vault, result.commit, packed.files, packed.removals)
  return {
    ...result,
    ...chunking,
    writtenLogical: (result.written ?? []).filter((path) => logical.has(path)),
    skippedLogical: (result.skipped ?? []).filter((path) => logical.has(path)),
    manifest: draft.manifest,
    warnings,
    sections: draft.manifest.sections,
    noChanges: result.written.length === 0 && (result.removed?.length ?? 0) === 0,
    verified: true,
  }
}

/**
 * Push with one bounded transport fallback: if a blob upload exhausts its
 * retries, rebuild the same snapshot with smaller chunks and try again. A
 * failed attempt has not moved the branch, so retrying cannot duplicate a
 * partial commit. Credential failures are never retried.
 */
export async function pushNow(options) {
  const initialChunkSize = options.chunkSize ?? CHUNK_SIZE_BYTES
  const minimumChunkSize = options.minChunkSize ?? CHUNK_MIN_SIZE_BYTES
  let chunkSize = initialChunkSize
  let adaptiveChunkRetries = 0
  for (;;) {
    const attemptOptions = adaptiveChunkRetries === 0
      ? { ...options, chunkSize }
      : { ...options, chunkSize, chunkThreshold: chunkSize }
    try {
      const result = await pushOnce(attemptOptions)
      if (adaptiveChunkRetries > 0 && result !== null && typeof result === 'object') {
        result.adaptiveChunkRetries = adaptiveChunkRetries
      }
      return result
    } catch (error) {
      if (
        !(error instanceof BlobUploadError)
        || error.authFailure === true
      ) throw error
      // pushOnce may have followed a smaller chunk layout already recorded in
      // the repository manifest; adapt from that actual size rather than the
      // caller's nominal default.
      const failedChunkSize = Number.isInteger(error.chunkSize) && error.chunkSize > 0
        ? error.chunkSize
        : chunkSize
      const currentChunkSize = Math.min(chunkSize, failedChunkSize)
      if (currentChunkSize <= minimumChunkSize) throw error
      const nextSize = Math.max(minimumChunkSize, Math.floor(currentChunkSize / 2))
      if (nextSize >= currentChunkSize) throw error
      chunkSize = nextSize
      adaptiveChunkRetries += 1
    }
  }
}

/**
 * One file write destination for a pulled vault path, with the guards a pull
 * needs: never overwrite a live session, always back up what it replaces.
 */
async function installPath(paths, vaultPath, bytes, options) {
  if (vaultPath === MANIFEST_PATH) return { status: 'skipped', reason: 'manifest is local-only' }
  if (vaultPathSegments(vaultPath) === undefined) {
    return { status: 'skipped', reason: 'The repository contains an unsafe file path; nothing was written for it.' }
  }
  if (vaultPath.startsWith('sessions/')) {
    const parsed = parseSessionPath(paths, vaultPath)
    if (parsed === undefined) return { status: 'skipped', reason: 'unrecognized session path' }
    if (options.liveSessionIds?.has(parsed.id) === true) {
      const staged = join(paths.stagingDir, parsed.id, parsed.fileName)
      await writeFileAtomic(staged, bytes, 0o600)
      return { status: 'staged', reason: 'This session is running on this device. It was written to the staging directory; close the session and pull again to install it.', staged }
    }
    const target = join(paths.sessionsRoot, parsed.project, parsed.dir, parsed.fileName)
    if (await exists(target)) {
      const existing = await readFile(target)
      const verdict = compareSessionLogs(existing, bytes, parsed.compression)
      if (verdict === 'identical') return { status: 'unchanged' }
      if (verdict === 'local-superset') return { status: 'skipped', reason: 'The local copy has more events; kept the local copy.' }
      if (verdict === 'divergent') {
        return {
          status: 'skipped',
          reason: 'Both this device and the repository contain different events for this session. Preview the changes and resolve the conflict before pulling it.',
        }
      }
      await backupFilePath(target, paths, options.backupsDir)
    }
    await writeFileAtomic(target, bytes, 0o644)
    return { status: 'written', target }
  }
  if (vaultPath.startsWith('credentials/')) {
    if (typeof options.passphrase !== 'string' || options.passphrase === '') {
      return { status: 'skipped', reason: 'A passphrase is required to decrypt credentials; nothing was installed.' }
    }
    let plaintext
    try {
      plaintext = decryptBytes(bytes, options.passphrase)
    } catch (error) {
      return { status: 'failed', reason: error?.message ?? String(error) }
    }
    const target = paths.credentials
    if (await exists(target)) await backupFilePath(target, paths, options.backupsDir)
    await writeFileAtomic(target, plaintext, 0o600)
    return { status: 'written', target }
  }
  const target = localPathForVaultPath(paths, vaultPath)
  if (target === undefined) return { status: 'skipped', reason: 'unknown section' }
  if (await exists(target)) {
    const current = await readFile(target)
    if (current.equals(bytes)) return { status: 'unchanged' }
    if (options.backup !== false) await backupFilePath(target, paths, options.backupsDir)
    // The vault's profile manifest omits machine-specific `link:`/`file:`
    // dependencies because they cannot resolve on another device. Overwriting
    // this device's manifest wholesale would therefore DELETE its own local
    // plugins — so the incoming dependency block is merged into the existing
    // one instead of replacing it.
    if (vaultPath === 'profile/package.json') {
      const merged = mergeProfileManifest(current, bytes)
      await writeFileAtomic(target, merged, 0o600)
      return { status: 'written', target, merged: true }
    }
  }
  await writeFileAtomic(target, bytes, 0o600)
  return { status: 'written', target }
}

/**
 * Update the vault's session index for a conflict resolved with "keep local".
 * Pushing only the session blob leaves every other device trusting the old
 * manifest hash; that device would skip the session and never notice the new
 * content. The manifest update travels in the same commit as the session.
 */
function manifestWithResolvedLocalSession(previous, file, mine, device, minimumVersion) {
  if (previous === null || previous === undefined) return undefined
  const next = JSON.parse(JSON.stringify(previous))
  const session = {
    id: mine.header?.id ?? mine.dir,
    cwd: mine.header?.cwd,
    project: mine.project,
    dir: mine.dir,
    file,
    events: mine.eventCount,
    lastSeq: mine.lastSeq,
    lastTime: mine.lastTime,
    size: mine.bytes.length,
    sha256: sha256(mine.bytes),
    createdAt: mine.header?.createdAt ?? null,
  }
  if (!Array.isArray(next.sessions)) next.sessions = []
  const index = next.sessions.findIndex((entry) => entry?.id === session.id)
  if (index === -1) next.sessions.push(session)
  else next.sessions[index] = session
  if (Array.isArray(next.files)) {
    const files = new Map(next.files.map((entry) => [entry.path, entry]))
    files.set(file, { path: file, size: session.size, sha256: session.sha256 })
    next.files = [...files.values()].sort((left, right) => left.path.localeCompare(right.path))
  } else {
    next.files = [{ path: file, size: session.size, sha256: session.sha256 }]
  }
  if (next.counts !== null && typeof next.counts === 'object') next.counts.sessions = next.sessions.length
  else next.counts = { sessions: next.sessions.length }
  next.pushedAt = nowIso()
  if (device !== undefined) next.device = device
  if (Number.isInteger(minimumVersion)) {
    next.version = Math.max(Number.isInteger(next.version) ? next.version : 0, minimumVersion)
  }
  return Buffer.from(`${JSON.stringify(next, undefined, 2)}\n`, 'utf8')
}

/** Read and parse the vault manifest, or throw a useful error for a resolve. */
async function manifestForResolve(vault, state) {
  const sha = state.entries.get(MANIFEST_PATH)
  if (sha === undefined) throw new Error('The repository has no manifest, so this conflict cannot be recorded safely yet.')
  const manifest = parseManifest(await vault.blob(sha))
  if (manifest === undefined) throw new Error('The repository manifest could not be read, so this conflict cannot be recorded safely yet.')
  return manifest
}

/**
 * Pack the two files a conflict resolution publishes (one session plus the
 * updated manifest). The session may be large, so this path must use the same
 * chunking rules as a normal push and remove chunks of the previous copy.
 */
function packResolvedFiles(files, options, state, previousVersion) {
  const manifestBytes = files.get(MANIFEST_PATH)
  const manifest = manifestBytes === undefined ? undefined : parseManifest(manifestBytes)
  if (manifest === undefined) throw new Error('The repository manifest could not be updated for this conflict.')
  const packed = packVaultFiles(files, {
    previousEntries: state.entries,
    chunkSize: options.chunkSize ?? CHUNK_SIZE_BYTES,
    chunkThreshold: options.chunkThreshold ?? CHUNK_THRESHOLD_BYTES,
  })
  if (applyChunkFormat(manifest, packed, previousVersion)) {
    packed.files.set(MANIFEST_PATH, Buffer.from(`${JSON.stringify(manifest, undefined, 2)}\n`, 'utf8'))
  }
  return { packed, manifest }
}

/**
 * Merge a pulled profile manifest into the local one.
 *
 * Rules, in the order they matter:
 * - dependencies present locally but absent from the vault survive (they are
 *   this device's own `link:` installs, which the vault deliberately omits);
 * - vault dependencies are added, and a differing portable spec is updated;
 * - bundle selection is the union, because a bundle absent from the vault is
 *   either local-only or freshly installed here, and dropping it would disable
 *   a working plugin;
 * - any other top-level field keeps the local value unless the vault has a
 *   value the local file lacks.
 * @param {Buffer} localBytes
 * @param {Buffer} vaultBytes
 * @returns {Buffer}
 */
export function mergeProfileManifest(localBytes, vaultBytes) {
  let local
  let incoming
  try {
    local = JSON.parse(localBytes.toString('utf8'))
    incoming = JSON.parse(vaultBytes.toString('utf8'))
  } catch {
    // An unparsable side cannot be merged field by field; the vault copy is the
    // only coherent document and the caller has already backed up the old one.
    return vaultBytes
  }
  if (typeof local !== 'object' || local === null || typeof incoming !== 'object' || incoming === null) return vaultBytes
  const dependencies = { ...(incoming.dependencies ?? {}), ...(local.dependencies ?? {}) }
  // A portable spec from the vault wins over a stale local pin of the same
  // package; only local `link:` entries (which the vault never carries) stay.
  for (const [name, spec] of Object.entries(incoming.dependencies ?? {})) {
    const currentSpec = local.dependencies?.[name]
    if (typeof currentSpec === 'string' && (currentSpec.startsWith('link:') || currentSpec.startsWith('file:'))) continue
    dependencies[name] = spec
  }
  const localBundles = local?.dsh?.profile?.bundles ?? []
  const incomingBundles = incoming?.dsh?.profile?.bundles ?? []
  const bundles = [...incomingBundles, ...localBundles.filter((name) => !incomingBundles.includes(name))]
  return Buffer.from(
    JSON.stringify(
      {
        ...local,
        ...incoming,
        dependencies,
        dsh: {
          ...local.dsh,
          ...incoming.dsh,
          profile: { ...local?.dsh?.profile, ...incoming?.dsh?.profile, bundles },
        },
      },
      undefined,
      2,
    ) + '\n',
    'utf8',
  )
}

/** `sessions/<project>/<dir>/<file>` → the pieces a write needs. */
function parseSessionPath(paths, vaultPath) {
  const parts = vaultPathSegments(vaultPath)
  if (parts === undefined || parts.length < 4 || parts[0] !== 'sessions') return undefined
  const [, project, dir, ...rest] = parts
  const fileName = rest.join('/')
  if (!fileName.startsWith('session.')) return undefined
  const absolute = resolve(join(paths.sessionsRoot, project, dir, ...rest))
  if (isWithinRoot(paths.sessionsRoot, absolute) === false) return undefined
  const id = dir
  return {
    id,
    project,
    dir,
    fileName,
    compression: fileName.endsWith('.zstd') ? 'zstd' : 'none',
    absolute,
  }
}

/** Map a non-session vault path onto this DSH home. */
function localPathForVaultPath(paths, vaultPath) {
  const parts = vaultPathSegments(vaultPath)
  if (parts === undefined) return undefined
  const [section, ...rest] = parts
  if (rest.length === 0) return undefined
  const roots = {
    storages: paths.storages,
    presets: paths.presets,
    profile: paths.profileDir,
    customization: paths.home,
    attachments: paths.attachments,
  }
  const root = roots[section]
  if (root === undefined) return undefined
  const target = join(root, ...rest)
  return isWithinRoot(root, target) ? target : undefined
}

/** Whether a vault path belongs to a section enabled by the current sync settings. */
function sectionEnabled(vaultPath, sections) {
  const section = vaultPath.split('/')[0]
  switch (section) {
    case 'sessions':
      return sections?.sessions !== false
    case 'storages':
      return sections?.workspaces !== false
    case 'profile':
      return sections?.plugins !== false
    case 'presets':
      return sections?.presets !== false
    case 'customization':
      return sections?.prompt === true
    case 'credentials':
      return sections?.credentials === true
    case 'attachments':
      return sections?.attachments === true
    default:
      return false
  }
}

/** Copy a file into the backups directory and record its original path. */
async function backupFilePath(target, paths, backupsDir) {
  await ensureDir(backupsDir)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  // Normalize separators before taking the tail: on Windows `join()` produces
  // backslashes, and a drive-letter colon in a backup file name makes copyFile
  // fail. Keep the last three meaningful segments and sanitize the rest.
  const flat = target
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^[A-Za-z]:\//, '')
    .split('/')
    .slice(-3)
    .join('_')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
  const base = join(backupsDir, `${stamp}__${flat}`)
  await copyFile(target, base)
  // The flat name is lossy by design (it must be one filename), so the original
  // absolute path travels beside it; a restore that guessed from the name would
  // write the file back into the wrong directory.
  await writeJsonAtomic(`${base}.meta.json`, { source: target, at: nowIso() }, 0o600)
  return base
}

/** Delete the oldest backups beyond the retention count, with their metadata. */
export async function pruneBackups(backupsDir, keep = 10) {
  let entries = []
  try {
    entries = await readdir(backupsDir)
  } catch {
    return 0
  }
  const files = []
  for (const entry of entries) {
    // The sidecar keeps the original path next to its blob; deleting them as
    // separate units would either leak metadata or drop a restore target.
    if (entry.endsWith('.meta.json')) continue
    const absolute = join(backupsDir, entry)
    try {
      const info = await stat(absolute)
      if (info.isFile()) files.push({ entry, absolute, time: info.mtimeMs })
    } catch {
      // Raced with another prune; not an error.
    }
  }
  files.sort((left, right) => right.time - left.time)
  let removed = 0
  for (const file of files.slice(Math.max(0, Math.floor(keep)))) {
    await remove(file.absolute)
    await remove(`${file.absolute}.meta.json`)
    removed += 1
  }
  return removed
}

/**
 * Path-mapping pull. Sessions in the vault carry either a portable workspace
 * cwd or their original path. Portable sessions are localized before install;
 * a workspace registry merged with local paths is written after the sessions so
 * the paths on disk and the registry agree. Nothing is installed over a
 * divergent local log; that needs an explicit conflict resolution.
 */
async function pullWithMapping(options) {
  const paths = layout({ home: options.home, profile: options.profile })
  const state = options.state ?? (await options.vault.headTree())
  const backupsDir = options.backupsDir ?? paths.backupsDir
  await ensureDir(backupsDir)
  await ensureDir(paths.stagingDir)
  const live = new Set(options.liveSessionIds ?? [])
  const sections = options.config?.sections ?? {}
  assertMappingSections(sections)
  const sessionsEnabled = sections.sessions !== false
  const workspacesEnabled = sections.workspaces !== false
  const installed = []
  const staged = []
  const skipped = []
  const failed = []
  const reported = { sessions: 0, staged: 0 }

  const manifestBytes = state.entries.has(MANIFEST_PATH) ? await options.vault.blob(state.entries.get(MANIFEST_PATH)) : undefined
  const manifest = manifestBytes === undefined ? undefined : parseManifest(manifestBytes)
  if (manifestBytes !== undefined && manifest === undefined) {
    throw new WorkspaceMappingError(
      'The repository manifest could not be read. This build cannot tell how to map the vault safely, so nothing was installed.',
      'invalid-manifest',
    )
  }
  assertMappedVault(manifest)
  const plan = options.plan ?? (await planSync({ ...options, workspaceMapping: true }))

  const localWorkspace = await readLocalWorkspaceDocument(paths)
  const remoteWorkspace = await readVaultWorkspaceDocument(options.vault, state)
  const workspaceMerge = workspacesEnabled
    ? await mergeWorkspacesForPull({
        localDocument: localWorkspace.document,
        remoteDocument: remoteWorkspace.document,
        ...mappingContext(options),
      })
    : { document: localWorkspace.document, matches: [], rules: [], mappings: [], unresolved: [], warnings: [] }
  const workspaceList = workspaceRecords(workspaceMerge.document ?? localWorkspace.document ?? emptyWorkspaceDocument())
  const environmentIds = canonicalToLocalEnvironmentMap(workspaceMerge.document ?? localWorkspace.document ?? emptyWorkspaceDocument())

  /** Every local session, so a session cannot be installed at a second path. */
  const localSessions = sessionsEnabled ? await scanLocalSessions({ home: paths.home }) : { sessions: [] }
  const localById = new Map()
  for (const session of localSessions.sessions) {
    if (session.header?.id !== undefined) localById.set(session.header.id, session)
  }

  for (const entry of manifest?.sessions ?? []) {
    if (sessionsEnabled === false) break
    const parts = vaultPathSegments(entry.file)
    if (parts === undefined || parts.length < 4 || parts[0] !== 'sessions') {
      failed.push({ id: entry.id, path: entry.file, reason: 'Unrecognized session path.' })
      continue
    }
    const sha = state.entries.get(entry.file)
    if (sha === undefined) {
      failed.push({ id: entry.id, path: entry.file, reason: 'The manifest lists this session, but the file is missing from the repository tree.' })
      continue
    }
    let bytes
    try {
      bytes = await readVaultFile(options.vault, state, entry.file)
    } catch (error) {
      failed.push({ id: entry.id, path: entry.file, reason: error?.message ?? String(error) })
      continue
    }
    if (bytes === undefined) continue
    const fileName = parts.at(-1)
    const dir = parts.at(-2)
    const localized = localizeSession({ bytes, fileName, records: workspaceList, environmentIds })
    if (localized.error !== undefined) {
      failed.push({ id: entry.id, path: entry.file, reason: localized.error })
      continue
    }

    let targetRelative
    if (localized.canonical) {
      if (localized.cwd === undefined) {
        failed.push({ id: entry.id, path: entry.file, reason: 'A portable session had no mapped local cwd.' })
        continue
      }
      targetRelative = `${projectKey(localized.cwd)}/${dir}/${fileName}`
    } else {
      targetRelative = parts.slice(1).join('/')
    }
    const targetVaultPath = `sessions/${targetRelative}`

    const existing = localById.get(entry.id)
    if (existing !== undefined && existing.relative !== targetRelative) {
      // Avoid a second copy of the same session after a workspace mapping
      // changed. The old copy is left alone and surfaced for the user.
      skipped.push({
        id: entry.id,
        path: targetVaultPath,
        reason: `Session ${entry.id} already exists at sessions/${existing.relative}, while the current mapping points to sessions/${targetRelative}. The old copy was left untouched to avoid a duplicate session. Remove or move it, or restore the previous mapping, then pull again.`,
      })
      continue
    }

    const result = await installPath(paths, targetVaultPath, localized.bytes, { ...options, liveSessionIds: live, backupsDir })
    if (result.status === 'written') {
      installed.push({ path: targetVaultPath, ...result })
      reported.sessions += 1
    } else if (result.status === 'staged') {
      staged.push({ id: entry.id, path: targetVaultPath, staged: result.staged, reason: result.reason })
      reported.staged += 1
    } else if (result.status === 'failed') {
      failed.push({ id: entry.id, path: targetVaultPath, reason: result.reason })
    } else if (result.status === 'skipped') {
      skipped.push({ id: entry.id, path: targetVaultPath, reason: result.reason })
    }
  }

  // Everything else in the vault except sessions, the manifest and the
  // workspace document, which is merged below instead of copied verbatim.
  for (const [path, sha] of state.entries) {
    if (isInternalVaultPath(path)) continue
    if (path.startsWith('sessions/') || path === MANIFEST_PATH || path === WORKSPACE_VAULT_PATH) continue
    if (sectionEnabled(path, sections) === false) continue
    let bytes
    try {
      bytes = await readVaultFile(options.vault, state, path)
    } catch (error) {
      failed.push({ path, reason: error?.message ?? String(error) })
      continue
    }
    if (bytes === undefined) continue
    const result = await installPath(paths, path, bytes, { ...options, liveSessionIds: live, backupsDir })
    if (result.status === 'written') installed.push({ path, ...result })
    else if (result.status === 'skipped') skipped.push({ path, reason: result.reason })
    else if (result.status === 'failed') failed.push({ path, reason: result.reason })
  }

  let workspaceRegistryUpdated = false
  if (workspacesEnabled) {
    const baselineBytes = JSON.stringify(serializeWorkspaceDocument(localWorkspace.document ?? emptyWorkspaceDocument()))
    const mergedDocument = serializeWorkspaceDocument(workspaceMerge.document)
    if (baselineBytes !== JSON.stringify(mergedDocument)) {
      const target = paths.workspaceFile
      if (await exists(target)) await backupFilePath(target, paths, backupsDir)
      await writeFileAtomic(target, Buffer.from(`${JSON.stringify(mergedDocument, undefined, 2)}\n`, 'utf8'), 0o600)
      workspaceRegistryUpdated = true
      installed.push({ path: WORKSPACE_VAULT_PATH, target, merged: true })
    }
  }

  const pruned = await pruneBackups(backupsDir, options.keepBackups ?? 10)
  return {
    ...reported,
    installed,
    staged,
    skipped,
    failed,
    prunedBackups: pruned,
    backupsDir,
    manifest: manifest === undefined ? null : { pushedAt: manifest.pushedAt, device: manifest.device, counts: manifest.counts },
    planCounts: plan.counts,
    pulledAt: nowIso(),
    workspaceMapping: {
      matches: workspaceMerge.matches ?? [],
      rules: workspaceMerge.rules ?? [],
      unresolved: workspaceMerge.unresolved ?? [],
      warnings: workspaceMerge.warnings ?? [],
    },
    workspaceRegistryUpdated,
    restartRequired: workspaceRegistryUpdated,
  }
}

/**
 * Pull the vault into this DSH home.
 * @param {object} options
 * @returns {Promise<object>}
 */
export async function pullNow(options) {
  if (options.workspaceMapping !== false) return pullWithMapping(options)
  const paths = layout({ home: options.home, profile: options.profile })
  const plan = options.plan ?? (await planSync(options))
  const state = options.state ?? (await options.vault.headTree())
  const backupsDir = options.backupsDir ?? paths.backupsDir
  await ensureDir(backupsDir)
  await ensureDir(paths.stagingDir)
  const live = new Set(options.liveSessionIds ?? [])
  const installed = []
  const staged = []
  const skipped = []
  const failed = []

  const sectionSet = new Set([...Object.entries(options.config?.sections ?? {})
    .filter(([, value]) => value === true)
    .map(([key]) => key), 'manifest'])
  const allow = (path) => {
    if (path === MANIFEST_PATH) return false
    if (isInternalVaultPath(path)) return false
    const section = path.split('/')[0]
    if (section === 'sessions') return options.config?.sections?.sessions !== false
    if (section === 'storages') return options.config?.sections?.workspaces !== false
    if (section === 'profile') return options.config?.sections?.plugins !== false
    if (section === 'presets') return options.config?.sections?.presets !== false
    if (section === 'customization') return options.config?.sections?.prompt === true
    if (section === 'credentials') return options.config?.sections?.credentials === true
    if (section === 'attachments') return options.config?.sections?.attachments === true
    return sectionSet.has(section)
  }

  // Session artifacts first, longest copy wins.
  const manifestBytes = state.entries.has(MANIFEST_PATH) ? await options.vault.blob(state.entries.get(MANIFEST_PATH)) : undefined
  const manifest = manifestBytes === undefined ? undefined : parseManifest(manifestBytes)
  const reported = { sessions: 0, staged: 0 }
  for (const entry of manifest?.sessions ?? []) {
    if (allow(entry.file) === false) continue
    const sha = state.entries.get(entry.file)
    if (sha === undefined) {
      failed.push({ path: entry.file, reason: 'The manifest lists this session, but the file is missing from the repository tree.' })
      continue
    }
    let bytes
    try {
      bytes = await readVaultFile(options.vault, state, entry.file)
    } catch (error) {
      failed.push({ path: entry.file, reason: error?.message ?? String(error) })
      continue
    }
    if (bytes === undefined) continue
    const result = await installPath(paths, entry.file, bytes, { ...options, liveSessionIds: live, backupsDir })
    if (result.status === 'written') {
      installed.push({ path: entry.file, ...result })
      reported.sessions += 1
    } else if (result.status === 'staged') {
      staged.push({ id: entry.id, path: entry.file, staged: result.staged, reason: result.reason })
      reported.staged += 1
    } else if (result.status === 'failed') {
      failed.push({ path: entry.file, reason: result.reason })
    } else if (result.status === 'skipped') {
      skipped.push({ path: entry.file, reason: result.reason })
    }
  }

  // Everything else in the vault that belongs to an enabled section.
  for (const [path, sha] of state.entries) {
    if (path.startsWith('sessions/') || path === MANIFEST_PATH || isInternalVaultPath(path)) continue
    if (allow(path) === false) continue
    let bytes
    try {
      bytes = await readVaultFile(options.vault, state, path)
    } catch (error) {
      failed.push({ path, reason: error?.message ?? String(error) })
      continue
    }
    if (bytes === undefined) continue
    const result = await installPath(paths, path, bytes, { ...options, liveSessionIds: live, backupsDir })
    if (result.status === 'written') installed.push({ path, ...result })
    else if (result.status === 'skipped') skipped.push({ path, reason: result.reason })
    else if (result.status === 'failed') failed.push({ path, reason: result.reason })
  }

  const pruned = await pruneBackups(backupsDir, options.keepBackups ?? 10)
  return {
    ...reported,
    installed,
    staged,
    skipped,
    failed,
    prunedBackups: pruned,
    backupsDir,
    manifest: manifest === undefined ? null : { pushedAt: manifest.pushedAt, device: manifest.device, counts: manifest.counts },
    planCounts: plan.counts,
    pulledAt: nowIso(),
  }
}

/**
 * Resolve one saved conflict.
 *
 * The vault never holds a merge: a session log is append-only, so a divergent
 * pair has no common continuation. The honest choices are "keep mine" (re-push
 * it over the vault copy) or "keep theirs" (install the vault copy locally).
 * @param {object} options
 */
async function resolveConflictWithMapping(options) {
  const paths = layout({ home: options.home, profile: options.profile })
  const { conflict, choice } = options
  if (conflict?.id === undefined) throw new Error('A conflict session id is required.')
  if (choice !== 'local' && choice !== 'remote') throw new Error('choice must be either local or remote.')
  if (conflict.localPath !== conflict.remotePath) {
    throw new WorkspaceMappingError(
      'This session sits at different project paths locally and in the repository. Complete a pull first so workspace ids and paths are aligned; then resolve the conflict.',
      'conflict-path-mismatch',
    )
  }
  const localWorkspace = await readLocalWorkspaceDocument(paths)
  const state = await options.vault.headTree()
  if (choice === 'local') {
    const scan = await scanLocalSessions({ home: paths.home, transform: createSessionCanonicalizer(localWorkspace.document) })
    const mine = scan.sessions.find((session) => session.header?.id === conflict.id)
    if (mine === undefined) throw new Error(`Session ${conflict.id} was not found on this device.`)
    const previousManifest = await manifestForResolve(options.vault, state)
    const deviceInfo = await ensureDevice(paths)
    const device = { ...deviceInfo, label: options.deviceLabel ?? deviceInfo.id }
    const manifest = manifestWithResolvedLocalSession(previousManifest, conflict.localPath, mine, device, ENVIRONMENT_VAULT_VERSION)
    if (manifest === undefined) throw new Error('The repository manifest could not be updated for this conflict.')
    const files = new Map([
      [conflict.localPath, mine.bytes],
      [MANIFEST_PATH, manifest],
    ])
    const { packed } = packResolvedFiles(files, options, state, previousManifest.version)
    const result = await options.vault.pushFiles(packed.files, `sync: keep local copy of ${conflict.id}`, { remove: packed.removals })
    return {
      id: conflict.id,
      kept: 'local',
      commit: result.commit,
      path: conflict.localPath,
      manifestUpdated: true,
      chunkedFiles: packed.chunkedFiles,
      chunkCount: packed.chunkCount,
    }
  }
  const rawLocal = await scanLocalSessions({ home: paths.home })
  const mine = rawLocal.sessions.find((session) => session.header?.id === conflict.id)
  if (mine === undefined) throw new Error(`Session ${conflict.id} was not found on this device.`)
  const sha = state.entries.get(conflict.remotePath)
  if (sha === undefined) throw new Error(`The repository does not contain ${conflict.remotePath}.`)
  const bytes = await readVaultFile(options.vault, state, conflict.remotePath)
  if (bytes === undefined) throw new Error(`The repository does not contain ${conflict.remotePath}.`)
  const remoteWorkspace = await readVaultWorkspaceDocument(options.vault, state)
  const merge = await mergeWorkspacesForPull({
    localDocument: localWorkspace.document,
    remoteDocument: remoteWorkspace.document,
    ...mappingContext(options),
  })
  const records = workspaceRecords(merge.document ?? localWorkspace.document ?? emptyWorkspaceDocument())
  const environmentIds = canonicalToLocalEnvironmentMap(merge.document ?? localWorkspace.document ?? emptyWorkspaceDocument())
  const fileName = String(conflict.remotePath).split('/').at(-1)
  const localized = localizeSession({ bytes, fileName, records, environmentIds })
  if (localized.error !== undefined) throw new WorkspaceMappingError(localized.error, 'conflict-localization')
  const target = join(paths.sessionsRoot, mine.relative)
  await ensureDir(paths.backupsDir)
  await backupFilePath(target, paths, paths.backupsDir)
  await writeFileAtomic(target, localized.bytes, 0o644)
  return { id: conflict.id, kept: 'remote', path: conflict.remotePath, localPath: join(paths.sessionsRoot, mine.relative) }
}

export async function resolveConflict(options) {
  if (options.workspaceMapping !== false) return resolveConflictWithMapping(options)
  const paths = layout({ home: options.home, profile: options.profile })
  const { conflict, choice } = options
  if (conflict?.id === undefined) throw new Error('A conflict session id is required.')
  if (choice !== 'local' && choice !== 'remote') throw new Error('choice must be either local or remote.')
  const local = await scanLocalSessions({ home: paths.home })
  const mine = local.sessions.find((session) => session.header?.id === conflict.id)
  if (mine === undefined) throw new Error(`Session ${conflict.id} was not found on this device.`)
  const state = await options.vault.headTree()
  if (choice === 'remote') {
    const sha = state.entries.get(conflict.remotePath)
    if (sha === undefined) throw new Error(`The repository does not contain ${conflict.remotePath}.`)
    const bytes = await readVaultFile(options.vault, state, conflict.remotePath)
    if (bytes === undefined) throw new Error(`The repository does not contain ${conflict.remotePath}.`)
    await ensureDir(paths.backupsDir)
    await backupFilePath(join(paths.sessionsRoot, mine.relative), paths, paths.backupsDir)
    await writeFileAtomic(join(paths.sessionsRoot, mine.relative), bytes, 0o644)
    return { id: conflict.id, kept: 'remote', path: conflict.remotePath }
  }
  const previousManifest = await manifestForResolve(options.vault, state)
  const deviceInfo = await ensureDevice(paths)
  const device = { ...deviceInfo, label: options.deviceLabel ?? deviceInfo.id }
  const manifest = manifestWithResolvedLocalSession(previousManifest, conflict.localPath, mine, device)
  if (manifest === undefined) throw new Error('The repository manifest could not be updated for this conflict.')
  const files = new Map([
    [conflict.localPath, mine.bytes],
    [MANIFEST_PATH, manifest],
  ])
  const { packed } = packResolvedFiles(files, options, state, previousManifest.version)
  const result = await options.vault.pushFiles(packed.files, `sync: keep local copy of ${conflict.id}`, { remove: packed.removals })
  return {
    id: conflict.id,
    kept: 'local',
    commit: result.commit,
    path: conflict.localPath,
    manifestUpdated: true,
    chunkedFiles: packed.chunkedFiles,
    chunkCount: packed.chunkCount,
  }
}

/** Read the vault's manifest for a read-only status panel. */
export async function readRemoteManifest(vault) {
  const state = await vault.headTree()
  const sha = state.entries.get(MANIFEST_PATH)
  if (sha === undefined) return { manifest: null, commit: state.commit }
  const bytes = await vault.blob(sha)
  return { manifest: parseManifest(bytes) ?? null, commit: state.commit, raw: bytes.length }
}

/** Sessions the Host currently holds open, read through the live agent registry. */
export function liveSessionIds(ctx) {
  const ids = new Set()
  try {
    const sessions = ctx.get('sessions')
    for (const session of sessions?.list?.() ?? []) ids.add(String(session.id))
  } catch {
    // No session store in this composition: nothing is live.
  }
  return ids
}

export { GitHubVault }
