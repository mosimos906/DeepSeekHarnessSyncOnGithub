/**
 * Portable workspace identity and automatic path mapping.
 *
 * DSH's workspace registry stores one absolute directory per workspace. Two
 * machines generally keep the same projects under different roots, so syncing
 * `workspace.json` verbatim would make the second machine point at paths that
 * do not exist there. This module keeps workspace IDs as the stable identity
 * and translates paths:
 *
 * - a workspace that already exists locally (same id, overlapping sessions,
 *   matching path, or a matching title + folder name) keeps its local path;
 * - a prefix rule inferred from one matched pair (for example C:/Work <->
 *   D:/Projects) is applied to the other remote workspaces that share it;
 * - a home-directory prefix is mapped to the local home when the mapped folder
 *   exists;
 * - when nothing can be inferred, the remote path is kept and reported as
 *   unresolved.
 *
 * The vault's workspace document is a merge of every device's registry. When
 * pulling, local paths win for existing workspaces and matching local IDs are
 * renamed to the remote IDs so all devices converge on one ID. The session
 * logs use a canonical cwd of the form `dsh-workspace://<id>[/relative]`, so
 * their bytes stay identical across machines; the engine localizes only when
 * writing to a device.
 *
 * @module dsh-github-sync/workspace-map
 */

import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

/** Vault-relative path of the DSH workspace registry document. */
export const WORKSPACE_VAULT_PATH = 'storages/workspace.json'
/** Vault-relative path of the readable workspace name/path catalog. */
export const WORKSPACE_CATALOG_VAULT_PATH = 'storages/workspace-catalog.json'

/** Scheme used for a workspace-relative canonical session cwd. */
export const WORKSPACE_CWD_SCHEME = 'dsh-workspace://'

const UNIT = { name: 'workspace', version: 2 }

/** A sync conflict caused by workspace identity or path mapping. */
export class WorkspaceMappingError extends Error {
  constructor(message, code = 'workspace-mapping') {
    super(message)
    this.name = 'WorkspaceMappingError'
    this.code = code
    this.status = 409
  }
}

/** Return a plain empty registry document. */
export function emptyWorkspaceDocument(initialized = false) {
  return {
    unit: { ...UNIT },
    global: {
      initialized,
      workspaceIds: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
    tables: { workspaces: {} },
  }
}

/**
 * Parse and normalize a DSH workspace registry document.
 *
 * Unknown fields are dropped because the DSH domain schema validates this
 * document at load time. Records missing a usable path are omitted with a
 * warning rather than poisoning the whole merge.
 * @param {Buffer|string|object|undefined} input
 * @returns {{ document?: object, warnings: string[] }}
 */
export function normalizeWorkspaceDocument(input) {
  const warnings = []
  if (input === undefined || input === null) return { document: undefined, warnings }
  let value = input
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return { document: undefined, warnings: ['The workspace document is not valid JSON.'] }
    }
  } else if (Buffer.isBuffer(value)) {
    try {
      value = JSON.parse(value.toString('utf8'))
    } catch {
      return { document: undefined, warnings: ['The workspace document is not valid JSON.'] }
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { document: undefined, warnings: ['The workspace document is not an object.'] }
  }
  if (typeof value.tables !== 'object' || value.tables === null || typeof value.tables.workspaces !== 'object' || value.tables.workspaces === null) {
    return { document: undefined, warnings: ['The workspace document has no tables.workspaces object.'] }
  }

  const table = {}
  for (const [id, record] of Object.entries(value.tables.workspaces)) {
    if (typeof id !== 'string' || id === '') continue
    if (typeof record !== 'object' || record === null) {
      warnings.push(`Workspace ${id} is not an object and was skipped.`)
      continue
    }
    if (typeof record.path !== 'string' || record.path.trim() === '') {
      warnings.push(`Workspace ${id} has no usable path and was skipped.`)
      continue
    }
    const sessionIds = []
    for (const sessionId of Array.isArray(record.sessionIds) ? record.sessionIds : []) {
      if (typeof sessionId === 'string' && sessionId !== '' && !sessionIds.includes(sessionId)) sessionIds.push(sessionId)
    }
    table[id] = {
      path: record.path,
      title: typeof record.title === 'string' && record.title.trim() !== ''
        ? record.title
        : basenameOf(record.path) || id,
      sessionIds,
      createdAt: typeof record.createdAt === 'string' ? record.createdAt : new Date(0).toISOString(),
      updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : (typeof record.createdAt === 'string' ? record.createdAt : new Date(0).toISOString()),
    }
  }

  const global = value.global !== null && typeof value.global === 'object' && !Array.isArray(value.global)
    ? value.global
    : {}
  const order = []
  for (const id of Array.isArray(global.workspaceIds) ? global.workspaceIds : []) {
    if (typeof id === 'string' && table[id] !== undefined && !order.includes(id)) order.push(id)
  }
  for (const id of Object.keys(table)) {
    if (!order.includes(id)) order.push(id)
  }
  const uniqueIds = (list) => {
    const output = []
    for (const id of Array.isArray(list) ? list : []) {
      if (typeof id === 'string' && id !== '' && !output.includes(id)) output.push(id)
    }
    return output
  }
  const archivedSessionIds = uniqueIds(global.archivedSessionIds)
  const pinnedSessionIds = uniqueIds(global.pinnedSessionIds).filter((id) => !archivedSessionIds.includes(id))
  const normalizedGlobal = {
    initialized: Boolean(global.initialized || order.length > 0),
    workspaceIds: order,
    archivedSessionIds,
    pinnedSessionIds,
  }
  if (typeof global.defaultWorkspaceId === 'string' && global.defaultWorkspaceId !== '') {
    normalizedGlobal.defaultWorkspaceId = global.defaultWorkspaceId
  }
  return {
    document: {
      unit: { ...UNIT },
      global: normalizedGlobal,
      tables: { workspaces: table },
    },
    warnings,
  }
}

/** Workspace records in registry order. */
export function workspaceRecords(document) {
  const table = document?.tables?.workspaces ?? {}
  const order = Array.isArray(document?.global?.workspaceIds) ? document.global.workspaceIds : []
  const output = []
  for (const id of order) {
    if (table[id] !== undefined) output.push({ id, ...table[id] })
  }
  for (const [id, record] of Object.entries(table)) {
    if (!order.includes(id)) output.push({ id, ...record })
  }
  return output
}

/**
 * A small, stable catalog for humans and for the other device's mapping UI.
 *
 * It intentionally omits timestamps and session membership: adding one session
 * must not rewrite this file, while adding, renaming or path-hinting a
 * workspace must. Paths come from the merged registry, whose remote path hint
 * stays stable for workspaces already known to the repository.
 * @param {object|undefined} document normalized workspace registry
 */
export function workspaceCatalog(document) {
  return {
    kind: 'dsh-sync-workspace-catalog',
    version: 1,
    workspaces: workspaceRecords(document).map((record) => ({
      id: record.id,
      title: record.title,
      path: record.path,
    })),
  }
}

/** Build a lookup of workspace records by id. */
export function workspaceMap(records) {
  return new Map(records.map((record) => [record.id, record]))
}

// ── path helpers ──────────────────────────────────────────────────────────────

function looksWindows(value) {
  return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value)
}

function stripTrailing(value) {
  const text = String(value ?? '').replace(/\\/g, '/')
  if (text === '/') return '/'
  if (/^[A-Za-z]:\/$/.test(text)) return text.slice(0, 2)
  return text.replace(/\/+$/, '')
}

/** Normalize a path for rule comparison without resolving it against the host. */
export function comparablePath(value) {
  return stripTrailing(value).toLowerCase()
}

/** Case-insensitive path comparison for Windows-style paths and the Windows host. */
function samePath(left, right) {
  if (looksWindows(left) || looksWindows(right) || process.platform === 'win32') {
    return comparablePath(left) === comparablePath(right)
  }
  return stripTrailing(left) === stripTrailing(right)
}

function baseName(value) {
  const normalized = stripTrailing(value)
  const parts = normalized.split('/').filter((part) => part !== '')
  return parts.at(-1) ?? ''
}

/** Basename of a path, regardless of the host platform. */
export function basenameOf(value) {
  return baseName(value)
}

function commonSuffixCount(left, right) {
  const a = String(left).replace(/\\/g, '/').split('/').filter((part) => part !== '')
  const b = String(right).replace(/\\/g, '/').split('/').filter((part) => part !== '')
  const insensitive = looksWindows(left) || looksWindows(right) || process.platform === 'win32'
  let count = 0
  while (count < a.length && count < b.length) {
    const aPart = insensitive ? a[a.length - 1 - count].toLowerCase() : a[a.length - 1 - count]
    const bPart = insensitive ? b[b.length - 1 - count].toLowerCase() : b[b.length - 1 - count]
    if (aPart !== bPart) break
    count += 1
  }
  return count
}

function prefixWithSuffixRemoved(value, suffixCount) {
  const normalized = stripTrailing(value)
  const leading = normalized.startsWith('/')
  const parts = normalized.split('/').filter((part) => part !== '')
  const keep = parts.length - suffixCount
  if (keep <= 0) return ''
  const joined = parts.slice(0, keep).join('/')
  return leading ? `/${joined}` : joined
}

function inHome(value) {
  const normalized = String(value).replace(/\\/g, '/')
  let match = /^[A-Za-z]:\/Users\/[^/]+(\/.*)?$/i.exec(normalized)
  if (match !== null) return { style: 'windows', relative: (match[1] ?? '').replace(/^\/+/, '') }
  match = /^\/Users\/[^/]+(\/.*)?$/.exec(normalized)
  if (match !== null) return { style: 'posix', relative: (match[1] ?? '').replace(/^\/+/, '') }
  match = /^\/home\/[^/]+(\/.*)?$/.exec(normalized)
  if (match !== null) return { style: 'posix', relative: (match[1] ?? '').replace(/^\/+/, '') }
  return undefined
}

// ── rules ─────────────────────────────────────────────────────────────────────

/** Normalize one user-supplied prefix rule. */
export function normalizeRule(rule) {
  if (rule === null || typeof rule !== 'object') return undefined
  const from = stripTrailing(rule.from)
  const to = stripTrailing(rule.to)
  if (from === '' || to === '') return undefined
  return { from, to, manual: rule.manual === true }
}

/** Infer prefix rules from workspace pairs that were already matched. */
export function derivePrefixRules(pairs) {
  const rules = []
  for (const pair of pairs) {
    if (pair.remotePath === pair.localPath) continue
    const count = commonSuffixCount(pair.remotePath, pair.localPath)
    if (count <= 0) continue
    const from = prefixWithSuffixRemoved(pair.remotePath, count)
    const to = prefixWithSuffixRemoved(pair.localPath, count)
    if (from === '' || to === '') continue
    rules.push({ from, to, manual: false })
  }
  // A remote prefix that maps to two different local prefixes is ambiguous.
  const conflict = new Set()
  for (let first = 0; first < rules.length; first += 1) {
    for (let second = first + 1; second < rules.length; second += 1) {
      if (rules[first].from === rules[second].from && rules[first].to !== rules[second].to) conflict.add(rules[first].from)
    }
  }
  const seen = new Set()
  return rules.filter((rule) => {
    if (conflict.has(rule.from)) return false
    const key = `${rule.from}\u0000${rule.to}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function applyRule(remotePath, rule) {
  const remote = stripTrailing(remotePath)
  const from = stripTrailing(rule.from)
  if (from === '') return undefined
  const insensitive = looksWindows(remote) || looksWindows(from) || process.platform === 'win32'
  const haystack = insensitive ? remote.toLowerCase() : remote
  const needle = insensitive ? from.toLowerCase() : from
  if (haystack !== needle && !haystack.startsWith(needle.endsWith('/') ? needle : `${needle}/`)) return undefined
  const remainder = haystack === needle ? '' : remote.slice(from.length).replace(/^\/+/, '')
  const to = stripTrailing(rule.to)
  return remainder === '' ? to : `${to}/${remainder}`
}

function chooseRule(remotePath, rules) {
  for (const pass of [true, false]) {
    let best
    for (const rule of rules) {
      if (rule.manual !== pass) continue
      if (applyRule(remotePath, rule) === undefined) continue
      if (best === undefined || rule.from.length > best.from.length) best = rule
    }
    if (best !== undefined) return best
  }
  return undefined
}

function localHomeCandidate(remotePath, localHome) {
  if (localHome === undefined || localHome === null || localHome === '') return undefined
  const home = inHome(remotePath)
  if (home === undefined) return undefined
  const target = path.join(localHome, ...home.relative.split('/').filter((part) => part !== ''))
  return target
}

/** Whether a directory exists on this machine. */
export async function isDirectoryPath(target) {
  try {
    return (await stat(target)).isDirectory()
  } catch {
    return false
  }
}

// ── workspace matching ────────────────────────────────────────────────────────

function scorePair(local, remote) {
  const overlap = local.sessionIds.filter((id) => remote.sessionIds.includes(id)).length
  if (overlap > 0) return { score: 1000 + overlap, how: 'sessions' }
  if (samePath(local.path, remote.path)) return { score: 900, how: 'path' }
  const titleEqual = local.title.trim().toLowerCase() === remote.title.trim().toLowerCase()
  const baseEqual = baseName(local.path).toLowerCase() === baseName(remote.path).toLowerCase()
  if (titleEqual && baseEqual) return { score: 700, how: 'title-and-folder' }
  return undefined
}

/**
 * Match local workspaces to remote ones. The strongest signals win:
 * overlapping sessions, identical paths, then title/folder matches. Ambiguous
 * best candidates are deliberately left unmatched rather than guessed.
 * @param {{records: object[], remoteRecords: object[]}} input
 */
export function matchWorkspaceRecords(localRecords, remoteRecords) {
  const matches = []
  const usedLocal = new Set()
  const usedRemote = new Set()
  const localById = new Map(localRecords.map((record) => [record.id, record]))
  const remoteById = new Map(remoteRecords.map((record) => [record.id, record]))

  for (const remote of remoteRecords) {
    const local = localById.get(remote.id)
    if (local === undefined) continue
    matches.push({ remoteId: remote.id, localId: local.id, how: 'id', score: Number.POSITIVE_INFINITY })
    usedLocal.add(local.id)
    usedRemote.add(remote.id)
  }

  if (usedRemote.size < remoteRecords.length && usedLocal.size < localRecords.length) {
    const candidates = []
    for (const remote of remoteRecords) {
      if (usedRemote.has(remote.id)) continue
      for (const local of localRecords) {
        if (usedLocal.has(local.id)) continue
        const scored = scorePair(local, remote)
        if (scored !== undefined) candidates.push({ localId: local.id, remoteId: remote.id, ...scored })
      }
    }
    // Pair only mutual unique best scores. Weaker coincidences (same title in
    // different projects, a generic folder name) stay unpaired.
    for (;;) {
      const active = candidates.filter((candidate) => !usedLocal.has(candidate.localId) && !usedRemote.has(candidate.remoteId))
      if (active.length === 0) break
      const byRemote = new Map()
      const byLocal = new Map()
      for (const candidate of active) {
        if (!byRemote.has(candidate.remoteId)) byRemote.set(candidate.remoteId, [])
        byRemote.get(candidate.remoteId).push(candidate)
        if (!byLocal.has(candidate.localId)) byLocal.set(candidate.localId, [])
        byLocal.get(candidate.localId).push(candidate)
      }
      const remoteBest = new Map()
      for (const [remoteId, list] of byRemote) {
        const top = Math.max(...list.map((entry) => entry.score))
        const winners = list.filter((entry) => entry.score === top)
        if (winners.length === 1) remoteBest.set(remoteId, winners[0])
      }
      const picks = []
      for (const [remoteId, candidate] of remoteBest) {
        const localCandidates = byLocal.get(candidate.localId) ?? []
        const top = Math.max(...localCandidates.map((entry) => entry.score))
        const winners = localCandidates.filter((entry) => entry.score === top)
        if (winners.length === 1 && winners[0].remoteId === remoteId) picks.push(candidate)
      }
      if (picks.length === 0) break
      for (const pick of picks) {
        if (usedRemote.has(pick.remoteId) || usedLocal.has(pick.localId)) continue
        usedRemote.add(pick.remoteId)
        usedLocal.add(pick.localId)
        matches.push({ remoteId: pick.remoteId, localId: pick.localId, how: pick.how, score: pick.score })
      }
    }
  }
  return {
    matches,
    matchesByRemoteId: new Map(matches.map((match) => [match.remoteId, match])),
    localById,
    remoteById,
  }
}

/**
 * Find local workspaces that look like remote ones while having different IDs.
 * A push must not silently create a second workspace for the same project.
 */
export function findWorkspaceMirrors(localDocument, remoteDocument) {
  const local = normalizeWorkspaceDocument(localDocument).document
  const remote = normalizeWorkspaceDocument(remoteDocument).document
  if (local === undefined || remote === undefined) return []
  const localRecords = workspaceRecords(local)
  const remoteRecords = workspaceRecords(remote)
  const { matches } = matchWorkspaceRecords(localRecords, remoteRecords)
  return matches
    .filter((match) => match.how !== 'id' && match.how !== 'title' && match.how !== 'folder')
    .map((match) => {
      const localRecord = localRecords.find((record) => record.id === match.localId)
      const remoteRecord = remoteRecords.find((record) => record.id === match.remoteId)
      return {
        localId: match.localId,
        remoteId: match.remoteId,
        localTitle: localRecord?.title ?? match.localId,
        remoteTitle: remoteRecord?.title ?? match.remoteId,
        how: match.how,
        score: match.score,
      }
    })
}

// ── merge helpers ─────────────────────────────────────────────────────────────

function uniqueStrings(values) {
  const output = []
  for (const value of values) {
    if (typeof value === 'string' && value !== '' && !output.includes(value)) output.push(value)
  }
  return output
}

function mergedOrder(base, extra) {
  const output = [...base]
  for (const id of extra) {
    if (!output.includes(id)) output.push(id)
  }
  return output
}

function earlier(left, right) {
  return left <= right ? left : right
}

function later(left, right) {
  return left >= right ? left : right
}

function sessionState({ localGlobal, remoteGlobal, localWorkspaceIds, remoteWorkspaceIds, preferLocal }) {
  const localUniverse = new Set([
    ...localWorkspaceIds,
    ...localGlobal.archivedSessionIds,
    ...localGlobal.pinnedSessionIds,
  ])
  const remoteUniverse = new Set([
    ...remoteWorkspaceIds,
    ...remoteGlobal.archivedSessionIds,
    ...remoteGlobal.pinnedSessionIds,
  ])
  const archived = []
  const pinned = []
  if (preferLocal) {
    for (const id of localGlobal.archivedSessionIds) archived.push(id)
    for (const id of remoteGlobal.archivedSessionIds) if (!localUniverse.has(id)) archived.push(id)
    for (const id of localGlobal.pinnedSessionIds) pinned.push(id)
    for (const id of remoteGlobal.pinnedSessionIds) if (!localUniverse.has(id)) pinned.push(id)
  } else {
    for (const id of remoteGlobal.archivedSessionIds) archived.push(id)
    for (const id of localGlobal.archivedSessionIds) if (!remoteUniverse.has(id)) archived.push(id)
    for (const id of remoteGlobal.pinnedSessionIds) pinned.push(id)
    for (const id of localGlobal.pinnedSessionIds) if (!remoteUniverse.has(id)) pinned.push(id)
  }
  const archivedIds = uniqueStrings(archived)
  return {
    archivedSessionIds: archivedIds,
    pinnedSessionIds: uniqueStrings(pinned).filter((id) => !archivedIds.includes(id)),
  }
}

function finalizeDocument({
  table,
  order,
  localDocument,
  remoteDocument,
  localGlobal,
  remoteGlobal,
  preferLocal,
  localFinalIdByOldId,
}) {
  const finalOrder = []
  for (const id of order) {
    if (table[id] !== undefined && !finalOrder.includes(id)) finalOrder.push(id)
  }
  for (const id of Object.keys(table)) if (!finalOrder.includes(id)) finalOrder.push(id)

  const localWorkspaceIds = workspaceRecords(normalizeWorkspaceDocument(localDocument).document ?? emptyWorkspaceDocument()).flatMap((record) => record.sessionIds)
  const remoteWorkspaceIds = workspaceRecords(normalizeWorkspaceDocument(remoteDocument).document ?? emptyWorkspaceDocument()).flatMap((record) => record.sessionIds)
  const state = sessionState({
    localGlobal: localGlobal ?? emptyWorkspaceDocument().global,
    remoteGlobal: remoteGlobal ?? emptyWorkspaceDocument().global,
    localWorkspaceIds,
    remoteWorkspaceIds,
    preferLocal,
  })

  const global = {
    initialized: Boolean(localGlobal?.initialized || remoteGlobal?.initialized || finalOrder.length > 0),
    workspaceIds: finalOrder,
    archivedSessionIds: state.archivedSessionIds,
    pinnedSessionIds: state.pinnedSessionIds,
  }

  const defaultCandidates = preferLocal
    ? [localGlobal?.defaultWorkspaceId, remoteGlobal?.defaultWorkspaceId]
    : [remoteGlobal?.defaultWorkspaceId, localGlobal?.defaultWorkspaceId]
  for (const candidate of defaultCandidates) {
    if (typeof candidate === 'string' && table[candidate] !== undefined) {
      global.defaultWorkspaceId = candidate
      break
    }
  }
  if (preferLocal && localGlobal?.defaultWorkspaceId !== undefined && localFinalIdByOldId?.has(localGlobal.defaultWorkspaceId)) {
    const mapped = localFinalIdByOldId.get(localGlobal.defaultWorkspaceId)
    if (table[mapped] !== undefined) global.defaultWorkspaceId = mapped
  }
  if (remoteGlobal?.defaultWorkspaceId !== undefined && table[remoteGlobal.defaultWorkspaceId] !== undefined && global.defaultWorkspaceId === undefined) {
    global.defaultWorkspaceId = remoteGlobal.defaultWorkspaceId
  }
  if (!preferLocal && localGlobal?.defaultWorkspaceId !== undefined && localFinalIdByOldId?.has(localGlobal.defaultWorkspaceId)) {
    const mapped = localFinalIdByOldId.get(localGlobal.defaultWorkspaceId)
    if (table[mapped] !== undefined) global.defaultWorkspaceId = mapped
  }

  return {
    unit: { ...UNIT },
    global,
    tables: { workspaces: table },
  }
}

function finalSessionLists(table, order, ownerBySession) {
  // First attach every owned session so no ownership is dropped; then remove a
  // session from every other workspace to keep DSH's one-owner invariant.
  for (const [sessionId, owner] of ownerBySession) {
    const record = table[owner]
    if (record !== undefined && !record.sessionIds.includes(sessionId)) record.sessionIds.push(sessionId)
  }
  for (const id of order) {
    const record = table[id]
    if (record === undefined) continue
    record.sessionIds = record.sessionIds.filter((sessionId) => ownerBySession.get(sessionId) === id)
  }
}

function cloneRecord(record) {
  return {
    path: record.path,
    title: record.title,
    sessionIds: [...record.sessionIds],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

function mergedRecord(localRecord, remoteRecord, { path: chosenPath, title, preferLocalTitle }) {
  if (localRecord !== undefined && remoteRecord !== undefined) {
    return {
      path: chosenPath,
      title: preferLocalTitle ? localRecord.title : (remoteRecord.title || localRecord.title),
      sessionIds: mergedOrder(localRecord.sessionIds, remoteRecord.sessionIds),
      createdAt: earlier(localRecord.createdAt, remoteRecord.createdAt),
      updatedAt: later(localRecord.updatedAt, remoteRecord.updatedAt),
    }
  }
  if (remoteRecord !== undefined) {
    // An unmatched remote record may still have a computed local path from a
    // prefix or home rule.
    return { ...cloneRecord(remoteRecord), path: chosenPath ?? remoteRecord.path }
  }
  return cloneRecord(localRecord)
}

function createRuleSet(rules) {
  const output = []
  const seen = new Set()
  for (const raw of rules) {
    const rule = normalizeRule(raw)
    if (rule === undefined) continue
    const key = `${rule.from}\u0000${rule.to}\u0000${rule.manual ? '1' : '0'}`
    if (seen.has(key)) continue
    seen.add(key)
    output.push(rule)
  }
  return output
}

async function resolveLocalPath(remotePath, rules, exists, localHome, canonicalize) {
  const normalizeExisting = async (candidate, how, existsNow) => {
    if (existsNow && typeof canonicalize === 'function') {
      try {
        return { path: await canonicalize(candidate), how, exists: true }
      } catch {
        // The directory could disappear between the stat and the realpath.
      }
    }
    return { path: candidate, how, exists: existsNow }
  }
  const rule = chooseRule(remotePath, rules)
  if (rule !== undefined) {
    const candidate = applyRule(remotePath, rule)
    if (candidate !== undefined) {
      const localPath = path.normalize(candidate)
      return normalizeExisting(localPath, 'rule', await exists(localPath))
    }
  }
  const homeCandidate = localHomeCandidate(remotePath, localHome)
  if (homeCandidate !== undefined && (await exists(homeCandidate))) {
    return normalizeExisting(homeCandidate, 'home', true)
  }
  const same = await exists(remotePath)
  if (same) return normalizeExisting(remotePath, 'same-path', true)
  return { path: remotePath, how: 'fallback', exists: false }
}

/**
 * Merge a remote workspace registry into this device's registry.
 *
 * The returned document is what this device should persist as its local
 * `workspace.json`. Matching local workspace ids are renamed to the remote ids
 * so all devices converge on the repository's identity.
 * @param {object} options
 */
export async function mergeWorkspacesForPull(options) {
  const localParsed = normalizeWorkspaceDocument(options.localDocument)
  const remoteParsed = normalizeWorkspaceDocument(options.remoteDocument)
  const warnings = [...localParsed.warnings, ...remoteParsed.warnings]
  if (remoteParsed.document === undefined) {
    return {
      document: localParsed.document,
      matches: [],
      rules: createRuleSet(options.manualRules ?? []),
      mappings: [],
      unresolved: [],
      warnings,
    }
  }
  const local = localParsed.document ?? emptyWorkspaceDocument()
  const remote = remoteParsed.document
  const localRecords = workspaceRecords(local)
  const remoteRecords = workspaceRecords(remote)
  const matching = matchWorkspaceRecords(localRecords, remoteRecords)
  const localById = matching.localById
  const remoteById = matching.remoteById
  const autoRules = derivePrefixRules(
    matching.matches
      .map((match) => {
        const localRecord = localById.get(match.localId)
        const remoteRecord = remoteById.get(match.remoteId)
        return { remotePath: remoteRecord?.path ?? '', localPath: localRecord?.path ?? '' }
      })
      .filter((pair) => pair.remotePath !== '' && pair.localPath !== ''),
  )
  const rules = createRuleSet([...(options.manualRules ?? []), ...autoRules])
  const exists = typeof options.directoryExists === 'function' ? options.directoryExists : async () => false
  const canonicalize = typeof options.canonicalizePath === 'function' ? options.canonicalizePath : undefined
  const localHome = options.localHome

  const localFinalId = new Map()
  for (const match of matching.matches) localFinalId.set(match.localId, match.remoteId)
  for (const record of localRecords) if (!localFinalId.has(record.id)) localFinalId.set(record.id, record.id)

  const table = {}
  const mappings = []
  const unresolved = []
  const skippedRemoteIds = new Set()
  const pathKey = (value) => comparablePath(value)
  const occupiedLocalPaths = new Set(localRecords.map((record) => pathKey(record.path)))

  for (const remoteRecord of remoteRecords) {
    const match = matching.matchesByRemoteId.get(remoteRecord.id)
    const localRecord = match === undefined ? undefined : localById.get(match.localId)
    let chosenPath = remoteRecord.path
    let include = true
    if (localRecord !== undefined) {
      chosenPath = localRecord.path
    } else {
      const resolved = await resolveLocalPath(remoteRecord.path, rules, exists, localHome, canonicalize)
      chosenPath = resolved.path
      if (resolved.how === 'fallback' || path.isAbsolute(chosenPath) === false) {
        unresolved.push({ id: remoteRecord.id, title: remoteRecord.title, remotePath: remoteRecord.path, localPath: chosenPath })
        // With no local counterpart, no rule, no home match and no directory at
        // the remote path, keeping the remote path would create a workspace that
        // points at another machine's directory. Leave it out until the user
        // creates a local workspace (or adds a prefix rule) and pull again.
        skippedRemoteIds.add(remoteRecord.id)
        include = false
      } else if (occupiedLocalPaths.has(pathKey(chosenPath))) {
        // DSH's registry cannot hold two workspaces for the same directory.
        unresolved.push({ id: remoteRecord.id, title: remoteRecord.title, remotePath: remoteRecord.path, localPath: chosenPath })
        skippedRemoteIds.add(remoteRecord.id)
        include = false
      }
    }
    if (include) {
      table[remoteRecord.id] = mergedRecord(localRecord, remoteRecord, {
        path: chosenPath,
        title: remoteRecord.title,
        preferLocalTitle: false,
      })
      occupiedLocalPaths.add(pathKey(chosenPath))
    }
    mappings.push({
      remoteId: remoteRecord.id,
      localId: localRecord?.id ?? remoteRecord.id,
      finalId: remoteRecord.id,
      remotePath: remoteRecord.path,
      localPath: chosenPath,
      title: remoteRecord.title,
      how: localRecord === undefined ? (unresolved.at(-1)?.id === remoteRecord.id ? 'fallback' : 'new') : (match.how === 'id' ? 'id' : match.how),
    })
  }

  for (const localRecord of localRecords) {
    const matched = matching.matches.some((match) => match.localId === localRecord.id)
    if (!matched) table[localRecord.id] = cloneRecord(localRecord)
  }

  // Remote ownership wins for sessions covered by the repository; local-only
  // sessions keep their local workspace.
  const ownerBySession = new Map()
  for (const remoteRecord of remoteRecords) {
    if (skippedRemoteIds.has(remoteRecord.id)) continue
    for (const sessionId of remoteRecord.sessionIds) {
      if (!ownerBySession.has(sessionId)) ownerBySession.set(sessionId, remoteRecord.id)
    }
  }
  for (const localRecord of localRecords) {
    const finalId = localFinalId.get(localRecord.id)
    for (const sessionId of localRecord.sessionIds) {
      if (!ownerBySession.has(sessionId)) ownerBySession.set(sessionId, finalId)
    }
  }
  finalSessionLists(table, [...new Set([...localRecords.map((record) => localFinalId.get(record.id)), ...remoteRecords.map((record) => record.id)])], ownerBySession)

  const order = [
    ...localRecords.map((record) => localFinalId.get(record.id)),
    ...remoteRecords.filter((record) => table[record.id] !== undefined && !matching.matchesByRemoteId.has(record.id)).map((record) => record.id),
  ]
  const document = finalizeDocument({
    table,
    order,
    localDocument: local,
    remoteDocument: remote,
    localGlobal: local.global,
    remoteGlobal: remote.global,
    preferLocal: false,
    localFinalIdByOldId: localFinalId,
  })

  return { document, matches: matching.matches, rules, mappings, unresolved, warnings }
}

/**
 * Merge this device's registry into the repository's registry for upload.
 *
 * Local IDs and paths stay authoritative for workspaces known here. Remote-only
 * workspaces are preserved so a push never deletes another device's records. A
 * matching remote workspace with a different local id is returned in `mirrors`
 * and must be resolved with a pull before the push is accepted.
 */
export async function mergeWorkspacesForVault(options) {
  const localParsed = normalizeWorkspaceDocument(options.localDocument)
  const remoteParsed = normalizeWorkspaceDocument(options.remoteDocument)
  const warnings = [...localParsed.warnings, ...remoteParsed.warnings]
  const local = localParsed.document
  const remote = remoteParsed.document
  if (local === undefined) {
    return {
      document: remote,
      mirrors: [],
      matches: [],
      rules: createRuleSet(options.manualRules ?? []),
      warnings,
    }
  }
  if (remote === undefined) {
    return {
      document: local,
      mirrors: [],
      matches: [],
      rules: createRuleSet(options.manualRules ?? []),
      warnings,
    }
  }
  const localRecords = workspaceRecords(local)
  const remoteRecords = workspaceRecords(remote)
  const matching = matchWorkspaceRecords(localRecords, remoteRecords)
  const mirrors = findWorkspaceMirrors(local, remote)
  const localById = matching.localById
  const remoteById = matching.remoteById
  const table = {}
  const localOrder = localRecords.map((record) => record.id)

  for (const localRecord of localRecords) {
    const remoteRecord = remoteById.get(localRecord.id)
    if (remoteRecord !== undefined) {
      // Keep the repository's path hint and timestamps for a known workspace.
      // The path in the vault is only a hint for a new device, and keeping it
      // stable makes a no-op push byte-identical after a pull. Local title and
      // newly collected session membership still move forward.
      table[localRecord.id] = {
        path: remoteRecord.path,
        title: localRecord.title,
        sessionIds: mergedOrder(localRecord.sessionIds, remoteRecord.sessionIds),
        createdAt: remoteRecord.createdAt,
        updatedAt: remoteRecord.updatedAt,
      }
    } else {
      table[localRecord.id] = cloneRecord(localRecord)
    }
  }
  for (const remoteRecord of remoteRecords) {
    if (localById.has(remoteRecord.id)) continue
    table[remoteRecord.id] = cloneRecord(remoteRecord)
  }

  const order = [...localOrder, ...remoteRecords.filter((record) => !localById.has(record.id)).map((record) => record.id)]
  const ownerBySession = new Map()
  for (const localRecord of localRecords) {
    for (const sessionId of localRecord.sessionIds) {
      if (!ownerBySession.has(sessionId)) ownerBySession.set(sessionId, localRecord.id)
    }
  }
  for (const remoteRecord of remoteRecords) {
    for (const sessionId of remoteRecord.sessionIds) {
      if (!ownerBySession.has(sessionId)) ownerBySession.set(sessionId, remoteRecord.id)
    }
  }
  finalSessionLists(table, order, ownerBySession)

  const document = finalizeDocument({
    table,
    order,
    localDocument: local,
    remoteDocument: remote,
    localGlobal: local.global,
    remoteGlobal: remote.global,
    preferLocal: true,
    localFinalIdByOldId: undefined,
  })

  return {
    document,
    mirrors,
    matches: matching.matches,
    rules: createRuleSet([...(options.manualRules ?? []), ...derivePrefixRules([])]),
    warnings,
  }
}

// ── session cwd mapping ───────────────────────────────────────────────────────

/** Whether a workspace path contains a cwd, using host filesystem semantics. */
function relativeInside(rootPath, cwd) {
  if (typeof rootPath !== 'string' || rootPath === '' || typeof cwd !== 'string' || cwd === '') return undefined
  try {
    const rootResolved = path.resolve(rootPath)
    const cwdResolved = path.resolve(cwd)
    const relative = path.relative(rootResolved, cwdResolved)
    if (relative === '') return ''
    if (relative.startsWith('..') || path.isAbsolute(relative)) return undefined
    return relative
  } catch {
    return undefined
  }
}

/**
 * Return the canonical workspace-relative cwd for a local absolute cwd.
 *
 * The deepest containing workspace wins. Sessions outside every workspace are
 * not mapped; their bytes are synchronized verbatim so unrelated history is
 * never rewritten.
 * @param {string|undefined} cwd
 * @param {object[]} records workspace records (with ids)
 */
export function canonicalCwdFor(cwd, records) {
  if (typeof cwd !== 'string' || cwd === '') return undefined
  let best
  let bestDepth = -1
  for (const record of records) {
    const relative = relativeInside(record.path, cwd)
    if (relative === undefined) continue
    const depth = record.path.replace(/[\\/]+$/, '').split(/[\\/]/).length
    if (depth > bestDepth) {
      best = { record, relative }
      bestDepth = depth
    }
  }
  if (best === undefined) return undefined
  if (String(best.record.id).includes('/')) return undefined
  const token = `${WORKSPACE_CWD_SCHEME}${best.record.id}`
  if (best.relative === '') return token
  return `${token}/${best.relative.split(path.sep).join('/')}`
}

/**
 * Decode a canonical cwd against this device's workspace records. Returns
 * undefined for an unknown workspace or an unsafe relative path.
 */
export function localCwdFor(token, records) {
  if (typeof token !== 'string' || !token.startsWith(WORKSPACE_CWD_SCHEME)) return undefined
  const rest = token.slice(WORKSPACE_CWD_SCHEME.length)
  const slash = rest.indexOf('/')
  const id = slash === -1 ? rest : rest.slice(0, slash)
  const relative = slash === -1 ? '' : rest.slice(slash + 1)
  if (id === '') return undefined
  const record = records.find((entry) => entry.id === id)
  if (record === undefined) return undefined
  if (relative === '') return record.path
  if (relative.startsWith('/') || relative.includes('\\')) return undefined
  const parts = relative.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return undefined
  return path.join(record.path, ...parts)
}

/** Turn an absolute local path into a local path with the canonical workspace root. */
export function canonicalizeCwd(cwd, records) {
  return canonicalCwdFor(cwd, records)
}

export { createRuleSet, applyRule, chooseRule, inHome, localHomeCandidate, samePath, stripTrailing }
