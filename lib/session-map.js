/**
 * Canonical session cwd transformations for cross-device sync.
 *
 * A session header records the absolute project directory in which the session
 * was created. DSH's workspace registry requires that header cwd to resolve to
 * the workspace's directory, so the value cannot be copied from one machine to
 * another. In the vault, a session whose cwd lies inside a synchronized
 * workspace is stored with a portable cwd such as
 *
 *   dsh-workspace://<workspace-id>/subdirectory
 *
 * The rest of the session log's frames are left byte-for-byte unchanged. The
 * first frame (the header) is the only frame rewritten. When such a session is
 * pulled, the portable cwd is resolved to the local workspace path and the
 * header is localized before the log is installed.
 *
 * @module dsh-github-sync/session-map
 */

import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { projectKey } from './paths.js'
import { parseHeader, scanZstdFrames } from './session-log.js'
import {
  canonicalCwdFor,
  localToCanonicalEnvironmentMap,
  localCwdFor,
  normalizeWorkspaceDocument,
  workspaceRecords,
} from './workspace-map.js'

const ZSTD_CHECKSUM = zlibConstants?.ZSTD_c_checksumFlag

/** Compress one checksummed frame, matching the DSH JSONL backend's encoding. */
function zstdFrame(text) {
  const options = ZSTD_CHECKSUM === undefined ? undefined : { params: { [ZSTD_CHECKSUM]: 1 } }
  return zstdCompressSync(Buffer.from(text, 'utf8'), options)
}

/** Compression chosen from the artifact suffix. */
export function compressionOf(fileName) {
  return String(fileName ?? '').endsWith('.zstd') ? 'zstd' : 'none'
}

/**
 * Read the session header from the first physical frame without decoding the
 * event frames.
 * @param {Buffer} bytes
 * @param {'zstd'|'none'} compression
 */
export function readSessionHeader(bytes, compression) {
  if (compression === 'none') {
    const text = bytes.toString('utf8')
    return parseHeader(text)
  }
  const { frames } = scanZstdFrames(bytes)
  if (frames.length === 0) return undefined
  const text = zstdDecompressSync(bytes.subarray(frames[0].start, frames[0].end)).toString('utf8')
  return parseHeader(text)
}

/**
 * Rewrite the portable references in a session artifact.
 *
 * Two kinds of metadata can be machine-specific: the header cwd and the
 * directory environment named by `environment/change` events. Zstandard
 * frames are independent JSONL batches, so only a frame that actually holds a
 * changed line is decoded, edited and recompressed; every other frame stays
 * byte-for-byte identical. Unchanged lines inside an edited frame are kept
 * textually intact.
 * @param {{bytes: Buffer, compression: 'zstd'|'none', cwd?: string, environmentIds?: Map<string,string>}} input
 * @returns {{bytes: Buffer, changed: boolean}}
 */
export function rewriteSessionReferences(input) {
  const { bytes, compression, cwd } = input
  const environmentIds = input.environmentIds instanceof Map ? input.environmentIds : new Map()
  let changedAny = false

  const rewriteLines = (text, headerAllowed) => {
    let changed = false
    const lines = text.split('\n')
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]
      if (line.trim() === '') continue
      let parsed
      const isHeaderLine = headerAllowed && index === 0
      if (isHeaderLine) {
        if (cwd === undefined || !line.includes('"session"')) continue
        try {
          parsed = JSON.parse(line)
        } catch {
          continue
        }
        if (parsed === null || typeof parsed !== 'object' || parsed.type !== 'session') continue
        if (parsed.cwd === cwd) continue
        parsed.cwd = cwd
        lines[index] = JSON.stringify(parsed)
        changed = true
        continue
      }
      if (environmentIds.size === 0 || !line.includes('environment/change')) continue
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (parsed?.type !== 'environment/change' || typeof parsed.data?.id !== 'string') continue
      const mapped = environmentIds.get(parsed.data.id)
      if (mapped === undefined || mapped === parsed.data.id) continue
      parsed.data.id = mapped
      lines[index] = JSON.stringify(parsed)
      changed = true
    }
    return { text: changed ? lines.join('\n') : text, changed }
  }

  if (compression === 'none') {
    const original = bytes.toString('utf8')
    const result = rewriteLines(original, true)
    changedAny = result.changed
    return { bytes: result.changed ? Buffer.from(result.text, 'utf8') : bytes, changed: changedAny }
  }

  const scan = scanZstdFrames(bytes)
  if (scan.frames.length === 0) return { bytes, changed: false }
  const frames = []
  for (let index = 0; index < scan.frames.length; index += 1) {
    const frame = scan.frames[index]
    const original = bytes.subarray(frame.start, frame.end)
    const text = zstdDecompressSync(original).toString('utf8')
    const result = rewriteLines(text, index === 0)
    if (!result.changed) {
      frames.push(original)
      continue
    }
    changedAny = true
    frames.push(zstdFrame(result.text))
  }
  return { bytes: changedAny ? Buffer.concat(frames) : bytes, changed: changedAny }
}

/**
 * Return a copy of the session artifact whose header cwd is `newCwd`.
 * Kept as the narrow header-only helper; callers that also map environments
 * use {@link rewriteSessionReferences}.
 * @param {{bytes: Buffer, compression: 'zstd'|'none', cwd: string}} input
 * @returns {Buffer}
 */
export function rewriteSessionHeader(input) {
  return rewriteSessionReferences(input).bytes
}

/**
 * Build the synchronous scan transform used when collecting local sessions for
 * the vault. Sessions whose cwd is outside every workspace are returned
 * unchanged by returning undefined from the transform.
 * @param {object|Buffer|string|undefined} workspaceDocument
 * @returns {(session: object) => ({bytes: Buffer, header: object, project: string, relative: string} | undefined)}
 */
export function createSessionCanonicalizer(workspaceDocument) {
  const parsed = normalizeWorkspaceDocument(workspaceDocument).document
  const records = parsed === undefined ? [] : workspaceRecords(parsed)
  const environmentIds = parsed === undefined ? new Map() : localToCanonicalEnvironmentMap(parsed)
  return (session) => {
    const cwd = session?.header?.cwd
    const token = canonicalCwdFor(cwd, records)
    const cwdChanged = token !== undefined && token !== cwd
    if (!cwdChanged && environmentIds.size === 0) return undefined
    const rewritten = rewriteSessionReferences({
      bytes: session.bytes,
      compression: session.compression,
      ...(cwdChanged ? { cwd: token } : {}),
      environmentIds,
    })
    if (!rewritten.changed) return undefined
    const header = cwdChanged ? { ...session.header, cwd: token } : session.header
    const project = cwdChanged ? projectKey(token) : session.project
    return {
      bytes: rewritten.bytes,
      header,
      project,
      relative: cwdChanged ? `${project}/${session.dir}/${session.fileName}` : session.relative,
    }
  }
}

/**
 * Resolve a canonical vault session for this machine.
 * @param {{bytes: Buffer, fileName: string, records: object[], environmentIds?: Map<string,string>}} input
 * @returns {{bytes: Buffer, header: object, cwd: string|undefined, canonical: boolean, error?: string}}
 */
export function localizeSession(input) {
  const compression = compressionOf(input.fileName)
  const environmentIds = input.environmentIds instanceof Map ? input.environmentIds : new Map()
  let header
  try {
    header = readSessionHeader(input.bytes, compression)
  } catch (error) {
    return { bytes: input.bytes, header: undefined, cwd: undefined, canonical: false, error: `Could not read the session header: ${error?.message ?? error}` }
  }
  if (header === undefined) {
    try {
      const rewritten = rewriteSessionReferences({ bytes: input.bytes, compression, environmentIds })
      return { bytes: rewritten.bytes, header: undefined, cwd: undefined, canonical: false }
    } catch {
      return { bytes: input.bytes, header: undefined, cwd: undefined, canonical: false }
    }
  }
  if (typeof header.cwd !== 'string' || !header.cwd.startsWith('dsh-workspace://')) {
    try {
      const rewritten = rewriteSessionReferences({ bytes: input.bytes, compression, environmentIds })
      return { bytes: rewritten.bytes, header, cwd: header.cwd, canonical: false }
    } catch (error) {
      return {
        bytes: input.bytes,
        header,
        cwd: header.cwd,
        canonical: false,
        error: `Could not localize the session environment: ${error?.message ?? error}`,
      }
    }
  }
  const localCwd = localCwdFor(header.cwd, input.records)
  if (localCwd === undefined) {
    const rest = header.cwd.slice('dsh-workspace://'.length)
    const slash = rest.indexOf('/')
    const workspaceId = slash === -1 ? rest : rest.slice(0, slash)
    return {
      bytes: input.bytes,
      header,
      cwd: header.cwd,
      canonical: true,
      error: `Workspace ${workspaceId || '(unknown)'} has no local mapping, so this session cannot be installed.`,
    }
  }
  try {
    const rewritten = rewriteSessionReferences({ bytes: input.bytes, compression, cwd: localCwd, environmentIds })
    return { bytes: rewritten.bytes, header: { ...header, cwd: localCwd }, cwd: localCwd, canonical: true }
  } catch (error) {
    return { bytes: input.bytes, header, cwd: header.cwd, canonical: true, error: `Could not localize the session header: ${error?.message ?? error}` }
  }
}

/** Whether a string is one of the plugin's canonical session cwd values. */
export function isCanonicalCwd(cwd) {
  return typeof cwd === 'string' && cwd.startsWith('dsh-workspace://')
}

export { workspaceRecords }
