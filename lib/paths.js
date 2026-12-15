/**
 * Local layout of a DSH home, plus the two encodings the session store uses
 * for directory names.
 *
 * The encodings are a re-implementation of the shipped JSONL backend, not an
 * approximation: a wrong `projectKey` would put a pulled session under a
 * directory the Host never scans, and the session would look "lost" despite
 * being on disk. `~XXXX` escapes plus the 251-character bound are the exact
 * rules (`encodeSegment` / `projectKey` in dsh-session-persistence-jsonl).
 *
 * @module dsh-github-sync/paths
 */

import { homedir } from 'node:os'
import { join, sep } from 'node:path'

/** Root of the installed DSH home (`DSH_HOME` is set by the launcher). */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : join(homedir(), '.dsh')
}

/** Name of the profile this process booted (`DSH_PROFILE`, else `desktop`). */
export function profileName() {
  const fromEnv = process.env.DSH_PROFILE
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : 'desktop'
}

/** Encode one raw string as a filesystem-safe path segment. */
export function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let index = 0; index < raw.length; index++) {
    const code = raw.charCodeAt(index)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/** Readable, bounded directory key for one project path. */
export function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let index = 0; index < cwd.length; index++) {
    const code = cwd.charCodeAt(index)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

/** Every filesystem location the plugin reads or writes. */
export function layout(overrides = {}) {
  const home = overrides.home ?? dshHome()
  const profile = overrides.profile ?? profileName()
  return {
    home,
    profile,
    sessionsRoot: join(home, 'sessions'),
    storages: join(home, 'storages'),
    workspaceFile: join(home, 'storages', 'workspace.json'),
    attachments: join(home, 'attachments'),
    presets: join(home, '.agent-presets'),
    credentials: join(home, '.credentials.yaml'),
    profileDir: join(home, 'profiles', profile),
    stateDir: join(home, 'storages', 'sync-station'),
    preferencesFile: join(home, 'storages', 'sync-station', 'preferences.json'),
    backupsDir: join(home, 'storages', 'sync-station', 'backups'),
    stagingDir: join(home, 'storages', 'sync-station', 'incoming'),
    deviceFile: join(home, 'storages', 'sync-station', 'device.json'),
  }
}

/** `/a/b` → `a/b`, without trailing separator noise. */
export function toForwardSlashes(path) {
  return sep === '/' ? path : path.split(sep).join('/')
}

/** Strip one known root from an absolute path so the result is vault-relative. */
export function relativeTo(root, absolute) {
  const normalizedRoot = toForwardSlashes(root).replace(/\/+$/, '')
  const normalized = toForwardSlashes(absolute)
  if (normalized === normalizedRoot) return ''
  if (!normalized.startsWith(normalizedRoot + '/')) return undefined
  return normalized.slice(normalizedRoot.length + 1)
}
