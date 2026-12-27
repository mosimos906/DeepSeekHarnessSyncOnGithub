/**
 * Chunked transport for vault files that are too large to be one GitHub blob.
 *
 * A logical vault file above {@link CHUNK_THRESHOLD_BYTES} is stored as a small
 * descriptor at its original path plus fixed-size chunks under
 * `.dsh-sync/chunks/<path-hash>/<content-hash>/`. The original path stays the
 * path every other part of the engine uses, so a session or attachment does
 * not need a second identity; a pull reassembles the chunks before installing
 * the file. The format is deliberately self-describing and content-addressed:
 * unchanged files are no-ops, changed files get a new chunk set, and obsolete
 * chunks can be removed by the next push.
 *
 * Vault format 3 introduced this support. Older clients refuse the format
 * instead of installing a descriptor as if it were the original file. Format 4
 * builds on it with DSH 0.4 workspace environments and portable environment
 * ids in session logs.
 *
 * @module dsh-github-sync/chunks
 */

import { sha256 } from './util.js'

/**
 * Default bytes in one uploaded blob. One MiB keeps each request small enough
 * to complete on an unstable connection while still avoiding excessive API
 * call counts. The descriptor records this value, so a pull can reassemble
 * chunks written with any earlier/default size.
 */
export const CHUNK_SIZE_BYTES = 1024 * 1024
/** Lowest automatic fallback used when a connection still rejects larger uploads. */
export const CHUNK_MIN_SIZE_BYTES = 256 * 1024
/**
 * Files larger than this are chunked. Keeping the threshold equal to the chunk
 * size means no single upload is larger than one chunk, which avoids the
 * misleading 400/401 throttling GitHub applies to large blob writes and keeps
 * every request recoverable with a bounded retry on a poor connection.
 */
export const CHUNK_THRESHOLD_BYTES = CHUNK_SIZE_BYTES

/** Vault format introduced for chunked files. */
export const CHUNK_VAULT_VERSION = 3
/** Vault format introduced for DSH 0.4 workspace environments. */
export const ENVIRONMENT_VAULT_VERSION = 4
/** Name recorded in the manifest so a reader can tell which chunk layout it has. */
export const CHUNK_FORMAT = 'split-blob-v1'

/** Reserved top-level namespace. Payload sections never live here. */
export const VAULT_INTERNAL_ROOT = '.dsh-sync'
/** Reserved namespace holding chunk blobs. */
export const CHUNK_ROOT = `${VAULT_INTERNAL_ROOT}/chunks`
/** First line of the small file stored at a chunked file's original path. */
export const CHUNK_MAGIC = 'DSHSYNC-CHUNKS/1\n'
export const CHUNK_KIND = 'dsh-sync-chunked-file'

const MAX_DESCRIPTOR_BYTES = 2 * 1024 * 1024
const MAGIC_BUFFER = Buffer.from(CHUNK_MAGIC, 'utf8')

function isSafeVaultPath(path) {
  if (typeof path !== 'string' || path === '' || path.includes('\u0000') || path.includes('\\')) return false
  for (const part of path.split('/')) {
    if (part === '' || part === '.' || part === '..' || /^[A-Za-z]:/.test(part)) return false
  }
  return true
}

function chunkPrefix(path) {
  return `${CHUNK_ROOT}/${sha256(path)}/`
}

/** Whether a path is inside the plugin's reserved internal namespace. */
export function isInternalVaultPath(path) {
  return path === VAULT_INTERNAL_ROOT || path.startsWith(`${VAULT_INTERNAL_ROOT}/`)
}

/** Whether a path is one of the chunk blobs (not a logical vault file). */
export function isChunkStoragePath(path) {
  return path.startsWith(`${CHUNK_ROOT}/`)
}

function assertSettings(chunkSize, chunkThreshold) {
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) throw new Error('The chunk size must be a positive integer.')
  if (!Number.isInteger(chunkThreshold) || chunkThreshold < 0) throw new Error('The chunk threshold must be a non-negative integer.')
}

/** Build a descriptor and the chunk files for one logical file. */
export function createChunkedFile(path, bytes, chunkSize = CHUNK_SIZE_BYTES) {
  if (isInternalVaultPath(path)) throw new Error(`The vault path ${path} is reserved for chunk metadata.`)
  if (!isSafeVaultPath(path)) throw new Error(`The vault path ${String(path)} is not safe to chunk.`)
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) throw new Error('The chunk size must be a positive integer.')
  const body = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  const contentHash = sha256(body)
  const prefix = `${chunkPrefix(path)}${contentHash}/`
  const chunks = []
  const files = new Map()
  for (let offset = 0, index = 0; offset < body.length; offset += chunkSize, index++) {
    const chunk = body.subarray(offset, Math.min(offset + chunkSize, body.length))
    const chunkPath = `${prefix}${String(index).padStart(6, '0')}`
    chunks.push({ path: chunkPath, size: chunk.length, sha256: sha256(chunk) })
    files.set(chunkPath, chunk)
  }
  const descriptor = {
    kind: CHUNK_KIND,
    version: 1,
    path,
    size: body.length,
    sha256: contentHash,
    chunkSize,
    chunks,
  }
  return {
    descriptor,
    descriptorBytes: Buffer.concat([
      MAGIC_BUFFER,
      Buffer.from(`${JSON.stringify(descriptor, undefined, 2)}\n`, 'utf8'),
    ]),
    files,
    chunkCount: chunks.length,
  }
}

/**
 * Parse a chunk descriptor, or return undefined for an ordinary file.
 *
 * A file is only treated as a descriptor when it starts with CHUNK_MAGIC. Once
 * it does, malformed metadata is an error: silently returning the descriptor
 * bytes would install a JSON header as the user's session or attachment.
 * @param {Buffer} bytes
 * @param {string} [expectedPath]
 */
export function parseChunkDescriptor(bytes, expectedPath) {
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_DESCRIPTOR_BYTES) return undefined
  if (bytes.length < MAGIC_BUFFER.length || !bytes.subarray(0, MAGIC_BUFFER.length).equals(MAGIC_BUFFER)) return undefined
  let parsed
  try {
    parsed = JSON.parse(bytes.subarray(MAGIC_BUFFER.length).toString('utf8'))
  } catch {
    throw new Error(`The chunk descriptor${expectedPath === undefined ? '' : ` for ${expectedPath}`} is not valid JSON.`)
  }
  if (parsed?.kind !== CHUNK_KIND || parsed?.version !== 1) {
    throw new Error(`The chunk descriptor${expectedPath === undefined ? '' : ` for ${expectedPath}`} has an unsupported format.`)
  }
  if (!isSafeVaultPath(parsed.path)) {
    throw new Error(`The chunk descriptor${expectedPath === undefined ? '' : ` for ${expectedPath}`} has an unsafe file path.`)
  }
  if (expectedPath !== undefined && parsed.path !== expectedPath) {
    throw new Error(`The chunk descriptor at ${expectedPath} names a different file (${parsed.path}).`)
  }
  if (!Number.isSafeInteger(parsed.size) || parsed.size < 0) {
    throw new Error(`The chunk descriptor for ${parsed.path} has an invalid size.`)
  }
  if (!Number.isInteger(parsed.chunkSize) || parsed.chunkSize <= 0) {
    throw new Error(`The chunk descriptor for ${parsed.path} has an invalid chunk size.`)
  }
  if (!Array.isArray(parsed.chunks)) {
    throw new Error(`The chunk descriptor for ${parsed.path} has no chunk list.`)
  }
  const expectedChunks = parsed.size === 0 ? 0 : Math.ceil(parsed.size / parsed.chunkSize)
  if (parsed.chunks.length !== expectedChunks) {
    throw new Error(`The chunk descriptor for ${parsed.path} lists ${parsed.chunks.length} chunks, but ${expectedChunks} are required.`)
  }
  if (typeof parsed.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(parsed.sha256)) {
    throw new Error(`The chunk descriptor for ${parsed.path} has an invalid content hash.`)
  }
  const prefix = `${chunkPrefix(parsed.path)}${parsed.sha256}/`
  let total = 0
  for (let index = 0; index < parsed.chunks.length; index++) {
    const chunk = parsed.chunks[index]
    if (
      typeof chunk?.path !== 'string'
      || chunk.path !== `${prefix}${String(index).padStart(6, '0')}`
      || !isSafeVaultPath(chunk.path)
    ) {
      throw new Error(`The chunk descriptor for ${parsed.path} has an invalid chunk path.`)
    }
    if (!Number.isInteger(chunk.size) || chunk.size <= 0 || chunk.size > parsed.chunkSize) {
      throw new Error(`The chunk descriptor for ${parsed.path} has an invalid chunk size.`)
    }
    if (typeof chunk.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(chunk.sha256)) {
      throw new Error(`The chunk descriptor for ${parsed.path} has an invalid chunk hash.`)
    }
    total += chunk.size
  }
  if (total !== parsed.size) {
    throw new Error(`The chunk descriptor for ${parsed.path} does not cover the declared file size.`)
  }
  return parsed
}

/**
 * Read a logical vault file, reassembling chunks when its path holds a
 * descriptor. Returns undefined when the path is absent from the tree.
 * @param {{blob: (sha: string) => Promise<Buffer>}} vault
 * @param {{entries: Map<string, string>}} state
 * @param {string} path
 */
export async function readVaultFile(vault, state, path) {
  const entrySha = state.entries.get(path)
  if (entrySha === undefined) return undefined
  const raw = await vault.blob(entrySha)
  const descriptor = parseChunkDescriptor(raw, path)
  if (descriptor === undefined) return raw
  const pieces = []
  for (const chunk of descriptor.chunks) {
    const chunkSha = state.entries.get(chunk.path)
    if (chunkSha === undefined) {
      throw new Error(`Chunked file ${path} is incomplete: ${chunk.path} is missing. Nothing was installed for this file.`)
    }
    const bytes = await vault.blob(chunkSha)
    if (bytes.length !== chunk.size || sha256(bytes) !== chunk.sha256) {
      throw new Error(`Chunked file ${path} failed its integrity check at ${chunk.path}. Nothing was installed for this file.`)
    }
    pieces.push(bytes)
  }
  const combined = Buffer.concat(pieces, descriptor.size)
  if (combined.length !== descriptor.size || sha256(combined) !== descriptor.sha256) {
    throw new Error(`Chunked file ${path} failed its integrity check after reassembly. Nothing was installed for this file.`)
  }
  return combined
}

/**
 * Convert logical files into their physical tree representation.
 *
 * Files at or below the threshold travel unchanged. Larger files become a
 * descriptor plus chunk blobs. When a previously chunked path is replaced by
 * different content (or by a smaller, unchunked file), the old chunks under
 * that path's namespace are returned in `removals` so the same commit can
 * delete them.
 * @param {Map<string, Buffer>} files
 * @param {{previousEntries?: Map<string, string>, chunkSize?: number, chunkThreshold?: number}} [options]
 */
export function packVaultFiles(files, options = {}) {
  const chunkSize = options.chunkSize ?? CHUNK_SIZE_BYTES
  const chunkThreshold = options.chunkThreshold ?? CHUNK_THRESHOLD_BYTES
  assertSettings(chunkSize, chunkThreshold)

  const previousByPrefix = new Map()
  for (const path of options.previousEntries?.keys?.() ?? []) {
    if (!isChunkStoragePath(path)) continue
    const rest = path.slice(`${CHUNK_ROOT}/`.length)
    const slash = rest.indexOf('/')
    if (slash <= 0) continue
    const prefix = `${CHUNK_ROOT}/${rest.slice(0, slash)}/`
    const list = previousByPrefix.get(prefix) ?? []
    list.push(path)
    previousByPrefix.set(prefix, list)
  }

  const physical = new Map()
  const removed = new Set()
  let chunkedFiles = 0
  let chunkCount = 0
  for (const [path, value] of files) {
    if (isInternalVaultPath(path)) throw new Error(`The vault path ${path} is reserved for chunk metadata.`)
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value)
    if (path === 'vault.json') {
      physical.set(path, bytes)
      continue
    }
    const prefix = chunkPrefix(path)
    const oldChunks = previousByPrefix.get(prefix) ?? []
    if (bytes.length > chunkThreshold) {
      const chunked = createChunkedFile(path, bytes, chunkSize)
      physical.set(path, chunked.descriptorBytes)
      for (const [chunkPath, chunkBytes] of chunked.files) physical.set(chunkPath, chunkBytes)
      chunkedFiles += 1
      chunkCount += chunked.chunkCount
    } else {
      physical.set(path, bytes)
    }
    for (const oldChunk of oldChunks) {
      if (!physical.has(oldChunk)) removed.add(oldChunk)
    }
  }
  return {
    files: physical,
    removals: [...removed],
    chunkedFiles,
    chunkCount,
    chunkSize,
    chunkThreshold,
  }
}

/**
 * Mark a manifest as using the chunked format and never lower a format version
 * another feature already raised. Format 3 is sticky: once a repository has
 * seen chunks, later pushes keep the marker even if the current device has no
 * large files, so an old reader can never misinterpret a later commit.
 */
export function applyChunkFormat(manifest, packed, previousVersion) {
  if (manifest === null || manifest === undefined) return false
  const currentVersion = Number.isInteger(manifest.version) ? manifest.version : 0
  const previous = Number.isInteger(previousVersion) ? previousVersion : 0
  if (previous < CHUNK_VAULT_VERSION && currentVersion < CHUNK_VAULT_VERSION && packed.chunkedFiles === 0) return false
  manifest.version = Math.max(currentVersion, previous, CHUNK_VAULT_VERSION)
  manifest.chunkFormat = CHUNK_FORMAT
  manifest.chunking = {
    version: 1,
    chunkBytes: packed.chunkSize,
    thresholdBytes: packed.chunkThreshold,
  }
  return true
}
