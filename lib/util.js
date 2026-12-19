/**
 * Small, dependency-free helpers: hashing, atomic file writes, directory
 * walks, and size formatting.
 *
 * @module dsh-github-sync/util
 */

import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

/** Hex SHA-256 of a Buffer or string. */
export function sha256(input) {
  return createHash('sha256').update(input).digest('hex')
}

/** Hex SHA-256 of a file's bytes. */
export async function sha256File(path) {
  const bytes = await readFile(path)
  return sha256(bytes)
}

/** Lowercase hex git blob id for the same bytes (`sha1("blob <len>\0" + body)`). */
export function gitBlobId(bytes) {
  return createHash('sha1')
    .update(`blob ${bytes.length}\u0000`)
    .update(bytes)
    .digest('hex')
}

/** Random URL-safe token. */
export function token(bytes = 12) {
  return randomBytes(bytes).toString('hex')
}

/** Whether the path exists. */
export async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** `mkdir -p`. */
export async function ensureDir(path) {
  await mkdir(path, { recursive: true })
}

/**
 * Write a file so a crash can never leave a half-written artifact in place:
 * write a sibling temp file, fsync it, then rename over the target.
 */
export async function writeFileAtomic(path, bytes, mode = 0o600) {
  await ensureDir(dirname(path))
  const temp = join(dirname(path), `.${token(6)}.tmp`)
  const handle = await open(temp, 'wx', mode)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temp, path)
  try {
    await chmod(path, mode)
  } catch {
    // A filesystem without POSIX modes is not an error for the sync.
  }
}

/** Write JSON with a trailing newline, atomically. */
export async function writeJsonAtomic(path, value, mode = 0o600) {
  await writeFileAtomic(path, Buffer.from(JSON.stringify(value, undefined, 2) + '\n', 'utf8'), mode)
}

/** Read JSON, or `undefined` when the file is absent or unparsable. */
export async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** Recursive file listing with forward-slash relative paths. */
export async function walk(root, options = {}) {
  const out = []
  const skip = options.skip ?? (() => false)
  const limit = options.maxFiles ?? 4000
  let reportedLimit = false
  const reportLimit = () => {
    if (reportedLimit) return
    reportedLimit = true
    options.onLimit?.(limit)
  }
  async function visit(directory, prefix) {
    if (out.length >= limit) {
      reportLimit()
      return
    }
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      if (error?.code !== 'ENOENT') await options.onError?.(error, prefix)
      return
    }
    for (const entry of entries) {
      if (out.length >= limit) {
        reportLimit()
        return
      }
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      const absolute = join(directory, entry.name)
      if (skip(relative, entry)) continue
      if (entry.isDirectory()) await visit(absolute, relative)
      else if (entry.isFile()) out.push({ relative, absolute })
    }
  }
  await visit(root, '')
  out.sort((left, right) => left.relative.localeCompare(right.relative))
  return out
}

/** Remove a file or directory tree, ignoring absence. */
export async function remove(path) {
  await rm(path, { recursive: true, force: true })
}

/** Copy bytes to a backup path and report it. */
export async function backupFile(source, backupsDir, label) {
  const bytes = await readFile(source)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = join(backupsDir, `${label}-${stamp}`)
  await writeFileAtomic(target, bytes, 0o600)
  return target
}

/** `1.4 MB` style size. */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`
}

/** Absolute real path without resolving symlinks that may not exist yet. */
export function absolute(path) {
  return resolve(path)
}

/** ISO timestamp for reports. */
export function nowIso() {
  return new Date().toISOString()
}

/** A writable buffer view of any Buffer/Uint8Array. */
export function asBuffer(value) {
  return Buffer.isBuffer(value) ? value : Buffer.from(value)
}

/** Base64 encode / decode that tolerate both Uint8Array and string input. */
export function toBase64(value) {
  return Buffer.from(value).toString('base64')
}

export function fromBase64(text) {
  return Buffer.from(String(text ?? '').replace(/\s+/g, ''), 'base64')
}

/** Retry an async operation with linear backoff; rethrows the last failure. */
export async function retry(operation, options = {}) {
  const attempts = options.attempts ?? 3
  const baseMs = options.baseMs ?? 400
  let last
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await operation(attempt)
    } catch (error) {
      last = error
      const retriable = options.retriable?.(error) ?? true
      if (!retriable || attempt === attempts - 1) break
      await new Promise((done) => setTimeout(done, baseMs * (attempt + 1)))
    }
  }
  throw last
}

/** Write a plain text file atomically (used for README/report artifacts). */
export async function writeTextAtomic(path, text, mode = 0o600) {
  await writeFileAtomic(path, Buffer.from(text, 'utf8'), mode)
}

/** Convenience re-export so callers do not import node:fs/promises directly. */
export { writeFile, readFile }
