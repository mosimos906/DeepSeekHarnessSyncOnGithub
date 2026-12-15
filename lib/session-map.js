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
import { decodeLog, parseHeader, scanZstdFrames } from './session-log.js'
import {
  canonicalCwdFor,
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
 * Return a copy of the session artifact whose header cwd is `newCwd`.
 *
 * For the usual DSH layout (a header-only first frame followed by event
 * frames) this rewrites only the header frame and preserves every event frame
 * byte-for-byte. A log with an unusual first frame falls back to a full
 * decode and re-encode with header and event content unchanged.
 * @param {{bytes: Buffer, compression: 'zstd'|'none', cwd: string}} input
 * @returns {Buffer}
 */
export function rewriteSessionHeader(input) {
  const { bytes, compression, cwd } = input
  if (compression === 'none') {
    const text = bytes.toString('utf8')
    const newline = text.indexOf('\n')
    const firstLine = newline === -1 ? text : text.slice(0, newline)
    const header = JSON.parse(firstLine)
    if (header === null || typeof header !== 'object' || header.type !== 'session') return bytes
    if (header.cwd === cwd) return bytes
    const rest = newline === -1 ? '\n' : text.slice(newline)
    return Buffer.from(`${JSON.stringify({ ...header, cwd })}${rest}`, 'utf8')
  }
  const scan = scanZstdFrames(bytes)
  if (scan.frames.length === 0) return bytes
  const first = scan.frames[0]
  const firstText = zstdDecompressSync(bytes.subarray(first.start, first.end)).toString('utf8')
  const firstLines = firstText.split('\n').filter((line) => line.trim() !== '')
  if (firstLines.length === 1) {
    const header = parseHeader(firstText)
    if (header === undefined) return bytes
    if (header.cwd === cwd) return bytes
    const newFrame = zstdFrame(`${JSON.stringify({ ...header, cwd })}\n`)
    return Buffer.concat([newFrame, bytes.subarray(first.end)])
  }
  // Unusual first frame: decode the whole log and rebuild a header-only frame
  // plus one event frame. Event text itself is not changed.
  const plaintext = decodeLog(bytes, 'zstd')
  const newline = plaintext.indexOf('\n')
  const firstLine = newline === -1 ? plaintext : plaintext.slice(0, newline)
  let header
  try {
    header = JSON.parse(firstLine)
  } catch {
    return bytes
  }
  if (header === null || typeof header !== 'object' || header.type !== 'session') return bytes
  if (header.cwd === cwd) return bytes
  const rest = newline === -1 ? '' : plaintext.slice(newline + 1)
  const frames = [zstdFrame(`${JSON.stringify({ ...header, cwd })}\n`)]
  if (rest !== '') frames.push(zstdFrame(rest))
  return Buffer.concat(frames)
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
  return (session) => {
    const cwd = session?.header?.cwd
    const token = canonicalCwdFor(cwd, records)
    if (token === undefined) return undefined
    if (token === cwd) return undefined
    const bytes = rewriteSessionHeader({ bytes: session.bytes, compression: session.compression, cwd: token })
    const project = projectKey(token)
    return {
      bytes,
      header: { ...session.header, cwd: token },
      project,
      relative: `${project}/${session.dir}/${session.fileName}`,
    }
  }
}

/**
 * Resolve a canonical vault session for this machine.
 * @param {{bytes: Buffer, fileName: string, records: object[]}} input
 * @returns {{bytes: Buffer, header: object, cwd: string|undefined, canonical: boolean, error?: string}}
 */
export function localizeSession(input) {
  const compression = compressionOf(input.fileName)
  let header
  try {
    header = readSessionHeader(input.bytes, compression)
  } catch (error) {
    return { bytes: input.bytes, header: undefined, cwd: undefined, canonical: false, error: `Could not read the session header: ${error?.message ?? error}` }
  }
  if (header === undefined) {
    return { bytes: input.bytes, header: undefined, cwd: undefined, canonical: false }
  }
  if (typeof header.cwd !== 'string' || !header.cwd.startsWith('dsh-workspace://')) {
    return { bytes: input.bytes, header, cwd: header.cwd, canonical: false }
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
    const bytes = rewriteSessionHeader({ bytes: input.bytes, compression, cwd: localCwd })
    return { bytes, header: { ...header, cwd: localCwd }, cwd: localCwd, canonical: true }
  } catch (error) {
    return { bytes: input.bytes, header, cwd: header.cwd, canonical: true, error: `Could not localize the session header: ${error?.message ?? error}` }
  }
}

/** Whether a string is one of the plugin's canonical session cwd values. */
export function isCanonicalCwd(cwd) {
  return typeof cwd === 'string' && cwd.startsWith('dsh-workspace://')
}

export { workspaceRecords }
