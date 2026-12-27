/**
 * What travels between devices, and how one device's vault is assembled.
 *
 * The vault is an ordinary git repository whose layout mirrors a DSH home:
 *
 *   vault.json                     manifest (files, hashes, counts, device)
 *   sessions/<projectKey>/<id>/…   the shipped JSONL artifacts, same grouping
 *   storages/workspace.json        workspace registry document
 *   presets/**                     ~/.dsh/.agent-presets
 *   profile/package.json           profile dependency + bundle selection
 *   profile/cordis.patch.yml       profile patch layer
 *   customization/prompt-inject.md optional user prompt layer
 *   credentials/…                  opt-in only, encrypted client-side
 *
 * Every section is independently switchable, because they are not equally
 * sensitive: sessions are history, `credentials/` is secret material, and a
 * user who wants one rarely wants the other by default.
 *
 * @module dsh-github-sync/vault
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { decodeLog, parseHeader, summarizeLog } from './session-log.js'
import { layout, relativeTo } from './paths.js'
import { sha256, walk } from './util.js'
import { ENVIRONMENT_VAULT_VERSION } from './chunks.js'
import {
  WORKSPACE_CATALOG_VAULT_PATH,
  normalizeWorkspaceDocument,
  workspaceCatalog,
} from './workspace-map.js'

/** Latest vault layout version. Format 3 adds chunked files; format 4 adds DSH 0.4 workspace environments. */
export const VAULT_VERSION = ENVIRONMENT_VAULT_VERSION

/** Section identifiers and their defaults. */
export const SECTIONS = {
  sessions: { default: true, label: 'Sessions and message history' },
  workspaces: { default: true, label: 'Workspace grouping and pins' },
  presets: { default: true, label: 'Agent presets' },
  plugins: { default: true, label: 'Plugin inventory and enabled settings' },
  prompt: { default: false, label: 'Custom prompt layer (prompt-inject.md)' },
  credentials: { default: false, label: 'API credentials (encrypted)' },
  attachments: { default: false, label: 'Attachment objects' },
}

/** Resolve the enabled section set for one configuration. */
export function enabledSections(config = {}) {
  const enabled = new Set()
  for (const [key, meta] of Object.entries(SECTIONS)) {
    const configured = config.sections?.[key]
    if (configured === undefined ? meta.default : configured === true) enabled.add(key)
  }
  return enabled
}

/** Artifact suffixes the session backend recognizes. */
const LOG_NAMES = new Set(['session.v4.jsonl.zstd', 'session.v4.jsonl', 'session.v3.jsonl.zstd', 'session.v3.jsonl'])

/**
 * Describe every stored session artifact on this device.
 * @param {{home?: string, transform?: (session: object) => object|undefined}} options
 * @returns {Promise<{root: string, sessions: object[], skipped: object[]}>}
 */
export async function scanLocalSessions(options = {}) {
  const paths = layout(options)
  const root = paths.sessionsRoot
  const sessions = []
  const skipped = []
  let projectDirs = []
  try {
    projectDirs = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      skipped.push({ project: 'sessions', dir: '', reason: `the sessions root could not be read: ${error?.message ?? error}` })
    }
    return { root, sessions, skipped }
  }
  for (const project of projectDirs) {
    if (!project.isDirectory()) continue
    const projectPath = join(root, project.name)
    let sessionDirs = []
    try {
      sessionDirs = await readdir(projectPath, { withFileTypes: true })
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        skipped.push({ project: project.name, dir: '', reason: `the session project could not be read: ${error?.message ?? error}` })
      }
      continue
    }
    for (const sessionDir of sessionDirs) {
      if (!sessionDir.isDirectory()) continue
      const dirPath = join(projectPath, sessionDir.name)
      let files = []
      try {
        files = await readdir(dirPath, { withFileTypes: true })
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          skipped.push({ project: project.name, dir: sessionDir.name, reason: `the session directory could not be read: ${error?.message ?? error}` })
        }
        continue
      }
      const log = files.find((file) => file.isFile() && LOG_NAMES.has(file.name))
      if (log === undefined) {
        skipped.push({ project: project.name, dir: sessionDir.name, reason: 'no session log in directory' })
        continue
      }
      const absolute = join(dirPath, log.name)
      let bytes
      try {
        bytes = await readFile(absolute)
      } catch (error) {
        skipped.push({ project: project.name, dir: sessionDir.name, reason: `unreadable: ${error?.message ?? error}` })
        continue
      }
      const compression = log.name.endsWith('.zstd') ? 'zstd' : 'none'
      const summary = summarizeLog(bytes, compression)
      const session = {
        project: project.name,
        dir: sessionDir.name,
        fileName: log.name,
        relative: `${project.name}/${sessionDir.name}/${log.name}`,
        bytes,
        size: bytes.length,
        compression,
        header: summary.header,
        eventCount: summary.eventCount,
        lastSeq: summary.lastSeq,
        lastTime: summary.lastTime,
        hash: sha256(bytes),
      }
      if (typeof options.transform === 'function') {
        let mapped
        try {
          mapped = options.transform(session)
        } catch (error) {
          skipped.push({ project: project.name, dir: sessionDir.name, reason: `mapping failed: ${error?.message ?? error}` })
          continue
        }
        if (mapped !== undefined && mapped !== null) {
          if (mapped.bytes !== undefined) bytes = mapped.bytes
          if (mapped.header !== undefined) session.header = mapped.header
          if (mapped.project !== undefined) session.project = mapped.project
          if (mapped.relative !== undefined) session.relative = mapped.relative
          session.bytes = bytes
          session.size = bytes.length
          session.hash = sha256(bytes)
        }
      }
      sessions.push(session)
    }
  }
  sessions.sort((left, right) => (right.lastTime ?? 0) - (left.lastTime ?? 0))
  return { root, sessions, skipped }
}

/** Read the workspace registry document, if present. */
async function readWorkspaceDocument(paths, warnings) {
  let bytes
  try {
    bytes = await readFile(paths.workspaceFile)
  } catch (error) {
    if (error?.code !== 'ENOENT') warnings.push(`The workspace registry could not be read: ${error?.message ?? error}`)
    return undefined
  }
  try {
    return { bytes, document: JSON.parse(bytes.toString('utf8')) }
  } catch (error) {
    warnings.push(`The workspace registry is not valid JSON: ${error?.message ?? error}`)
    return undefined
  }
}

/**
 * Split a profile dependency spec into what travels and what cannot.
 *
 * `link:/Users/me/harness/plugin` and `file:../plugin` name a path on THIS
 * machine. Written to the vault unchanged, `pnpm install` on the other device
 * fails outright — the directory does not exist there — so a pull would hand a
 * user a profile that cannot boot. Such entries travel as a `localOnly` list
 * instead: the other device is told the plugin exists locally and is left to
 * install it from wherever it lives there.
 * @param {Record<string, string>} dependencies
 */
export function splitDependencies(dependencies) {
  const portable = {}
  const localOnly = []
  for (const [name, spec] of Object.entries(dependencies ?? {})) {
    if (typeof spec !== 'string') continue
    if (spec.startsWith('link:') || spec.startsWith('file:')) {
      localOnly.push({ name, spec })
      continue
    }
    portable[name] = spec
  }
  return { portable, localOnly }
}

/** Read the profile's plugin state, with local paths marked rather than shipped as paths. */
async function readPluginState(paths, warnings) {
  const out = new Map()
  for (const [name, absolute] of [
    ['profile/package.json', join(paths.profileDir, 'package.json')],
    ['profile/cordis.patch.yml', join(paths.profileDir, 'cordis.patch.yml')],
  ]) {
    try {
      out.set(name, await readFile(absolute))
    } catch (error) {
      // A profile without that file simply contributes nothing. A file that
      // exists but cannot be read is different: report it instead of silently
      // claiming the profile was fully synced.
      if (error?.code !== 'ENOENT') warnings.push(`Profile file could not be read: ${name} — ${error?.message ?? error}`)
    }
  }
  let manifest = { dependencies: {}, bundles: [], localOnly: [] }
  const raw = out.get('profile/package.json')
  if (raw !== undefined) {
    try {
      const parsed = JSON.parse(raw.toString('utf8'))
      const { portable, localOnly } = splitDependencies(parsed.dependencies)
      manifest = {
        dependencies: portable,
        bundles: parsed?.dsh?.profile?.bundles ?? [],
        localOnly,
      }
      // The shipped manifest is rewritten without the machine-specific specs:
      // keeping them would both break the other device and leak the local path
      // layout of this one into a git history.
      const cleaned = {
        ...parsed,
        dependencies: portable,
        dsh: {
          ...parsed.dsh,
          ...(parsed.dsh?.profile === undefined
            ? {}
            : {
                profile: {
                  ...parsed.dsh.profile,
                  bundles: (parsed.dsh.profile.bundles ?? []).filter(
                    (bundle) => portable[bundle] !== undefined || !localOnly.some((entry) => entry.name === bundle),
                  ),
                },
              }),
        },
      }
      out.set('profile/package.json', Buffer.from(JSON.stringify(cleaned, undefined, 2) + '\n', 'utf8'))
    } catch {
      manifest = { dependencies: {}, bundles: [], localOnly: [] }
      warnings.push('Profile manifest could not be parsed; the plugin inventory was not included.')
    }
  }
  return { files: out, manifest }
}

/**
 * Assemble the vault for one push.
 * @param {{config: object, device: object, home?: string, profile?: string}} options
 * @returns {Promise<{files: Map<string, Buffer>, manifest: object, warnings: string[]}>}
 */
export async function collectVault(options) {
  const paths = layout({ home: options.home, profile: options.profile })
  const selected = enabledSections(options.config)
  const files = new Map()
  const warnings = []
  const counts = {}
  const sessionIndex = []

  if (selected.has('sessions')) {
    const scan = await scanLocalSessions({ home: paths.home, transform: options.transform })
    // A stale .lock beside a log is a local single-writer marker; a lock file
    // copied to another device would read as "someone is still writing" and
    // block the open, so only the log artifact itself travels.
    for (const session of scan.sessions) {
      files.set(`sessions/${session.relative}`, session.bytes)
      sessionIndex.push({
        id: session.header?.id ?? session.dir,
        cwd: session.header?.cwd,
        project: session.project,
        dir: session.dir,
        file: `sessions/${session.relative}`,
        events: session.eventCount,
        lastSeq: session.lastSeq,
        lastTime: session.lastTime,
        size: session.size,
        sha256: session.hash,
        createdAt: session.header?.createdAt ?? null,
      })
    }
    counts.sessions = sessionIndex.length
    for (const skip of scan.skipped) warnings.push(`Session skipped: ${skip.project}/${skip.dir} — ${skip.reason}`)
  }

  if (selected.has('workspaces')) {
    let workspaceBytes
    if (options.workspaceDocumentOverride !== undefined) {
      workspaceBytes = Buffer.isBuffer(options.workspaceDocumentOverride)
        ? options.workspaceDocumentOverride
        : Buffer.from(String(options.workspaceDocumentOverride), 'utf8')
    } else {
      const workspace = await readWorkspaceDocument(paths, warnings)
      if (workspace !== undefined) {
        workspaceBytes = workspace.bytes
      }
    }
    if (workspaceBytes !== undefined) {
      files.set('storages/workspace.json', workspaceBytes)
      const parsedWorkspace = normalizeWorkspaceDocument(workspaceBytes)
      warnings.push(...parsedWorkspace.warnings)
      const normalized = parsedWorkspace.document
      counts.workspaces = Object.keys(normalized?.tables?.workspaces ?? {}).length
      if (normalized !== undefined) {
        files.set(
          WORKSPACE_CATALOG_VAULT_PATH,
          Buffer.from(`${JSON.stringify(workspaceCatalog(normalized), undefined, 2)}\n`, 'utf8'),
        )
      }
    }
  }

  if (selected.has('presets')) {
    const listed = await walk(paths.presets, {
      skip: (relative) => relative.startsWith('.') || relative.includes('/.git/'),
      maxFiles: 400,
      onLimit: (limit) => warnings.push(`Only the first ${limit} preset files were included; the rest were not sent.`),
      onError: (error, relative) => warnings.push(`Preset directory could not be read: ${relative || 'presets'} — ${error?.message ?? error}`),
    })
    for (const file of listed) {
      try {
        const bytes = await readFile(file.absolute)
        files.set(`presets/${file.relative}`, bytes)
      } catch (error) {
        warnings.push(`Preset file could not be read: ${file.relative} — ${error?.message ?? error}`)
      }
    }
    counts.presets = listed.length
  }

  let pluginManifest = { dependencies: {}, bundles: [] }
  if (selected.has('plugins')) {
    const plugins = await readPluginState(paths, warnings)
    for (const [path, bytes] of plugins.files) files.set(path, bytes)
    pluginManifest = plugins.manifest
    counts.plugins = Object.keys(pluginManifest.dependencies).length
  }

  if (selected.has('prompt')) {
    try {
      const bytes = await readFile(join(paths.home, 'prompt-inject.md'))
      files.set('customization/prompt-inject.md', bytes)
      counts.prompt = 1
    } catch {
      warnings.push('prompt-inject.md was not found, so the custom prompt layer was not included.')
    }
  }

  if (selected.has('credentials')) {
    const enclosed = await collectCredentials(paths, options.encryptor, warnings)
    if (enclosed !== undefined) {
      files.set('credentials/credentials.enc', enclosed)
      counts.credentials = 1
    }
  }

  if (selected.has('attachments')) {
    const listed = await walk(paths.attachments, {
      maxFiles: 1000,
      onLimit: (limit) => warnings.push(`Only the first ${limit} attachment files were included; the rest were not sent.`),
      onError: (error, relative) => warnings.push(`Attachment directory could not be read: ${relative || 'attachments'} — ${error?.message ?? error}`),
    })
    let included = 0
    for (const file of listed) {
      try {
        const bytes = await readFile(file.absolute)
        files.set(`attachments/${file.relative}`, bytes)
        included += 1
      } catch (error) {
        if (error?.code !== 'ENOENT') warnings.push(`Attachment could not be read: ${file.relative} — ${error?.message ?? error}`)
      }
    }
    counts.attachments = included
  }

  const manifest = {
    version: options.workspaceMapping === true ? 2 : 1,
    kind: 'dsh-sync-station',
    ...(options.workspaceMapping === true ? { syncFormat: 'workspace-env-map-v1' } : {}),
    // A caller that is only asking "would anything change?" passes the previous
    // timestamp; a fresh one every run would make the manifest differ on every
    // push and turn a no-op into a real commit.
    pushedAt: options.pushedAt === undefined ? new Date().toISOString() : options.pushedAt,
    device: options.device ?? {},
    sections: [...selected],
    counts,
    plugins: pluginManifest,
    sessions: sessionIndex,
    files: [...files.entries()]
      .map(([path, bytes]) => ({ path, size: bytes.length, sha256: sha256(bytes) }))
      .sort((left, right) => left.path.localeCompare(right.path)),
  }
  files.set('vault.json', Buffer.from(JSON.stringify(manifest, undefined, 2) + '\n', 'utf8'))
  return { files, manifest, warnings }
}

/**
 * Encrypt the credential document before it can ever reach a remote.
 *
 * AES-256-GCM with a key stretched from the user's passphrase (scrypt), so the
 * vault repository never holds a plaintext secret — a private repo is not a
 * secret store, and a personal access token with `repo` scope cannot read this
 * without the passphrase.
 * @param {Buffer} plaintext
 * @param {string} passphrase
 * @returns {Buffer}
 */
export function encryptBytes(plaintext, passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < 8) {
    throw new Error('The credential encryption passphrase must be at least 8 characters. Credentials are never written to the remote repository without one.')
  }
  const salt = randomBytes(16)
  const key = scryptSync(passphrase, salt, 32)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const sealed = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  const header = Buffer.from(JSON.stringify({ v: 1, kdf: 'scrypt', cipher: 'aes-256-gcm' }), 'utf8')
  const headerLength = Buffer.alloc(2)
  headerLength.writeUInt16BE(header.length, 0)
  return Buffer.concat([Buffer.from('DSHSYNC1', 'utf8'), headerLength, header, salt, iv, tag, sealed])
}

/**
 * Decrypt a sealed credential blob produced by {@link encryptBytes}.
 * @param {Buffer} blob
 * @param {string} passphrase
 * @returns {Buffer}
 */
export function decryptBytes(blob, passphrase) {
  const magic = Buffer.from('DSHSYNC1', 'utf8')
  if (!blob.subarray(0, magic.length).equals(magic)) throw new Error('Unrecognized credential file format.')
  let offset = magic.length
  const headerLength = blob.readUInt16BE(offset)
  offset += 2
  offset += headerLength
  const salt = blob.subarray(offset, offset + 16)
  offset += 16
  const iv = blob.subarray(offset, offset + 12)
  offset += 12
  const tag = blob.subarray(offset, offset + 16)
  offset += 16
  const sealed = blob.subarray(offset)
  const key = scryptSync(passphrase, salt, 32)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  try {
    return Buffer.concat([decipher.update(sealed), decipher.final()])
  } catch {
    throw new Error('Could not decrypt the credentials: the passphrase is wrong or the file is damaged.')
  }
}

async function collectCredentials(paths, encryptor, warnings) {
  let plaintext
  try {
    plaintext = await readFile(paths.credentials)
  } catch (error) {
    if (error?.code !== 'ENOENT') warnings.push(`The credential file could not be read: ${error?.message ?? error}`)
    return undefined
  }
  if (typeof encryptor !== 'function') {
    throw new Error('Credential sync is enabled without an encryption passphrase. Set a passphrase first; plaintext credentials are never written to the remote repository.')
  }
  return encryptor(plaintext)
}

/** Recover the session index from a fetched `vault.json`. */
export function parseManifest(bytes) {
  try {
    const manifest = JSON.parse(Buffer.from(bytes).toString('utf8'))
    if (manifest?.kind !== 'dsh-sync-station') return undefined
    return manifest
  } catch {
    return undefined
  }
}

/**
 * Whether a remote session artifact is an append-only extension of a local one.
 *
 * Session logs never rewrite history, so two copies of one session are almost
 * always a prefix and a longer prefix. Deciding that numerically (event count
 * plus a prefix check on the decoded lines) lets the pull take the longer copy
 * without asking, and reserves the conflict prompt for genuinely divergent
 * histories.
 * @param {Buffer} localBytes
 * @param {Buffer} remoteBytes
 * @param {'zstd'|'none'} compression
 * @returns {'identical'|'remote-superset'|'local-superset'|'divergent'}
 */
export function compareSessionLogs(localBytes, remoteBytes, compression) {
  if (localBytes.equals(remoteBytes)) return 'identical'
  let localLines
  let remoteLines
  try {
    localLines = decodeLog(localBytes, compression).split('\n').filter((line) => line.trim() !== '')
    remoteLines = decodeLog(remoteBytes, compression).split('\n').filter((line) => line.trim() !== '')
  } catch {
    return 'divergent'
  }
  if (localLines.length === 0 || remoteLines.length === 0) return 'divergent'
  if (localLines[0] !== remoteLines[0]) return 'divergent'
  const localIsPrefix = localLines.length <= remoteLines.length && localLines.every((line, index) => line === remoteLines[index])
  if (localIsPrefix) return localLines.length === remoteLines.length ? 'identical' : 'remote-superset'
  const remoteIsPrefix = remoteLines.length < localLines.length && remoteLines.every((line, index) => line === localLines[index])
  if (remoteIsPrefix) return 'local-superset'
  return 'divergent'
}

/** Header of a remote artifact without decoding the whole log. */
export function remoteSessionHeader(bytes, compression) {
  const summary = summarizeLog(bytes, compression)
  return { header: summary.header, eventCount: summary.eventCount, lastSeq: summary.lastSeq, lastTime: summary.lastTime }
}

/** Whether a vault path belongs to a section. */
export function sectionOfPath(path) {
  if (path.startsWith('sessions/')) return 'sessions'
  if (path === 'storages/workspace.json') return 'workspaces'
  if (path.startsWith('presets/')) return 'presets'
  if (path.startsWith('profile/')) return 'plugins'
  if (path.startsWith('customization/')) return 'prompt'
  if (path.startsWith('credentials/')) return 'credentials'
  if (path.startsWith('attachments/')) return 'attachments'
  if (path === 'vault.json') return 'manifest'
  return 'unknown'
}

export { parseHeader, relativeTo }
