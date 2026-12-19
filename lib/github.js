/**
 * GitHub vault transport.
 *
 * Uses the Git Data API rather than the Contents API: one commit carries many
 * files, so a push that touches 40 sessions does not become 40 commits and 40
 * chances to leave the vault half-updated. Blobs are addressed by their git
 * object id, computed locally, so re-pushing unchanged files costs one tree
 * read and no uploads.
 *
 * @module dsh-github-sync/github
 */

import { execFile } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { gitBlobId } from './util.js'

const run = promisify(execFile)
const API = 'https://api.github.com'
const DEFAULT_BRANCH = 'main'
const USER_AGENT = 'dsh-github-sync'
/** A whole request, including a 1 MiB blob upload, must finish in this window. */
const REQUEST_TIMEOUT_MS = 60_000
/** Additional metadata requests after a network, rate-limit or server failure. */
const API_RETRY_ATTEMPTS = 5
const API_RETRY_BASE_MS = 1000
const API_RETRY_MAX_MS = 30_000
/** GitHub refuses blobs at and above this size through the JSON API. */
export const MAX_BLOB_BYTES = 95 * 1024 * 1024
/**
 * Large blob writes can be throttled by GitHub with a misleading 401
 * "Bad credentials" or a bodyless 400 while reads with the same token keep
 * working. Retry after increasing pauses; the token is revalidated with a read
 * before each retry.
 */
const BLOB_RETRY_DELAYS = [2000, 5000, 10000, 20000, 30000, 60000]
const MAX_RETRY_WAIT_MS = 120_000

/** A GitHub API failure carrying the status and the server's message. */
export class GitHubError extends Error {
  constructor(status, message, details) {
    super(message)
    this.name = 'GitHubError'
    this.status = status
    this.details = details
  }
}

/** A blob upload that failed after its own retry window. */
export class BlobUploadError extends GitHubError {
  constructor(cause, path, size) {
    const status = cause instanceof GitHubError ? cause.status : 0
    const detail = cause instanceof GitHubError ? cause.details : cause instanceof Error ? cause.message : String(cause)
    super(status, `${cause instanceof Error ? cause.message : String(cause)} (blob ${path} failed, ${size} bytes)`, detail)
    this.name = 'BlobUploadError'
    this.blobPath = path
    this.blobSize = size
    this.cause = cause
    if (cause instanceof GitHubError && cause.retryAfterMs !== undefined) this.retryAfterMs = cause.retryAfterMs
    if (cause instanceof GitHubError && cause.authFailure === true) this.authFailure = true
  }
}

/**
 * Resolve a credential: explicit config first, then the Host credential store,
 * then the `gh` CLI the user already signed in with.
 * @param {{configToken?: string, resolveCredential?: (name: string) => Promise<string|undefined>}} options
 * @returns {Promise<string|undefined>}
 */
export async function resolveTokenDetail(options = {}) {
  if (typeof options.configToken === 'string' && options.configToken.trim() !== '') {
    return { token: options.configToken.trim(), source: 'config' }
  }
  for (const name of ['GITHUB_TOKEN', 'GH_TOKEN']) {
    if (typeof options.resolveCredential === 'function') {
      try {
        const value = await options.resolveCredential(name)
        if (typeof value === 'string' && value.trim() !== '') {
          return { token: value.trim(), source: `credential:${name}` }
        }
      } catch {
        // A credential backend without this ref is not a failure worth reporting.
      }
    }
    const fromEnv = process.env[name]
    if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
      return { token: fromEnv.trim(), source: `env:${name}` }
    }
  }
  for (const bin of ['gh']) {
    try {
      const { stdout } = await run(bin, ['auth', 'token'], { timeout: 8000 })
      const value = String(stdout ?? '').trim()
      if (value !== '') return { token: value, source: 'gh-cli' }
    } catch {
      // No gh CLI, or it is signed out; the caller reports the missing token.
    }
  }
  return { token: undefined, source: null }
}

/**
 * Just the token, for callers that do not need to explain where it came from.
 * @param {{configToken?: string, resolveCredential?: (name: string) => Promise<string|undefined>}} options
 * @returns {Promise<string|undefined>}
 */
export async function resolveToken(options) {
  return (await resolveTokenDetail(options)).token
}

/** Parse a Retry-After header (seconds or HTTP date) into a bounded wait. */
function retryAfterMs(response) {
  const value = response.headers.get('retry-after')
  if (value !== null) {
    const seconds = Number(value)
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(MAX_RETRY_WAIT_MS, seconds * 1000)
    const date = Date.parse(value)
    if (Number.isFinite(date)) return Math.min(MAX_RETRY_WAIT_MS, Math.max(0, date - Date.now()))
  }
  if (response.status !== 403 && response.status !== 429) return undefined
  const remaining = response.headers.get('x-ratelimit-remaining')
  const reset = Number(response.headers.get('x-ratelimit-reset'))
  if (remaining !== '0' || !Number.isFinite(reset) || reset <= 0) return undefined
  return Math.min(MAX_RETRY_WAIT_MS, Math.max(0, reset * 1000 - Date.now()))
}

/** One authenticated JSON/raw request against the REST API. */
async function request(token, method, path, body, accept = 'application/vnd.github+json', raw = false) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: accept,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      'User-Agent': USER_AGENT,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    let detail = text.trim()
    try {
      const parsed = JSON.parse(text)
      detail = parsed?.message ?? ''
      if (parsed?.errors?.length) {
        detail += ` (${parsed.errors.map((e) => (typeof e === 'string' ? e : e?.message ?? e?.code ?? '')).join('; ')})`
      }
    } catch {
      // Keep the raw text when the server did not answer with JSON.
    }
    detail = detail.trim().slice(0, 2000)
    let headers = ''
    if (detail === '') {
      const parts = []
      for (const name of ['x-github-request-id', 'retry-after', 'server']) {
        const value = response.headers.get(name)
        if (value !== null) parts.push(`${name}=${value}`)
      }
      if (parts.length > 0) headers = ` (${parts.join('; ')})`
    }
    let redirect = ''
    if (response.redirected) {
      try {
        const final = new URL(response.url)
        redirect = ` (redirected to ${final.origin}${final.pathname})`
      } catch {
        redirect = ' (redirected)'
      }
    }
    const reason = detail || response.statusText || 'request failed'
    const error = new GitHubError(response.status, `${method} ${path}${redirect} → ${response.status} ${reason}${headers}`.trim(), detail)
    const retryAfter = retryAfterMs(response)
    if (retryAfter !== undefined) error.retryAfterMs = retryAfter
    throw error
  }
  if (raw) return Buffer.from(await response.arrayBuffer())
  if (response.status === 204) return undefined
  return response.json()
}

const isRetriable = (error) =>
  error instanceof GitHubError
    ? error.status >= 500
      || error.status === 429
      || error.status === 408
      || (error.status === 403 && error.retryAfterMs !== undefined)
    : true

const isRetriableBlobWrite = (error) =>
  error instanceof GitHubError
    ? error.status === 400
      || error.status === 401
      || error.status === 408
      || error.status === 429
      || error.status >= 500
      || (error.status === 403 && error.retryAfterMs !== undefined)
    : true

/**
 * GitHub client bound to one token and one repository.
 */
export class GitHubVault {
  /**
   * @param {{token: string, repo: string, branch?: string, log?: (line: string) => void}} options
   */
  constructor(options) {
    this.token = options.token
    this.repo = options.repo
    this.branch = options.branch ?? DEFAULT_BRANCH
    this.log = options.log ?? (() => {})
  }

  /** `owner/name` as separate parts, or a thrown explanation. */
  static parseRepo(spec) {
    const cleaned = String(spec ?? '').trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '')
    const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(cleaned)
    if (match === null) return undefined
    return { owner: match[1], name: match[2] }
  }

  /** Request with bounded exponential retries for transport, throttling and 5xx failures. */
  async call(method, path, body, accept, raw) {
    let lastError
    for (let attempt = 0; attempt < API_RETRY_ATTEMPTS; attempt++) {
      try {
        return await request(this.token, method, path, body, accept, raw)
      } catch (error) {
        lastError = error
        if (!isRetriable(error) || attempt === API_RETRY_ATTEMPTS - 1) throw error
        const backoff = Math.min(API_RETRY_MAX_MS, API_RETRY_BASE_MS * 2 ** attempt)
        const retryWait = error instanceof GitHubError && error.retryAfterMs !== undefined
          ? Math.max(backoff, error.retryAfterMs)
          : backoff
        await delay(Math.min(MAX_RETRY_WAIT_MS, retryWait))
      }
    }
    throw lastError
  }

  /** The authenticated account, used to default the repo owner. */
  async viewer() {
    return this.call('GET', '/user')
  }

  /** Whether the repository exists and this token can read it. */
  async repoInfo() {
    const { owner, name } = GitHubVault.parseRepo(this.repo) ?? {}
    if (owner === undefined) throw new GitHubError(400, `Repository name must be in owner/name form: ${this.repo}`)
    try {
      return await this.call('GET', `/repos/${owner}/${name}`)
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return undefined
      throw error
    }
  }

  /** Create a private repository when it does not exist yet. */
  async ensureRepo() {
    const existing = await this.repoInfo()
    if (existing !== undefined) return { created: false, repo: existing }
    const { owner, name } = GitHubVault.parseRepo(this.repo) ?? {}
    if (owner === undefined) throw new GitHubError(400, `Repository name must be in owner/name form: ${this.repo}`)
    const me = await this.viewer()
    const endpoint = owner.toLowerCase() === String(me.login).toLowerCase() ? '/user/repos' : `/orgs/${owner}/repos`
    const repo = await this.call('POST', endpoint, {
      name,
      private: true,
      auto_init: false,
      description: 'DSH GitHub Sync vault — private cross-device sync for sessions and plugin settings',
    })
    return { created: true, repo }
  }

  /** Current head commit of the branch, or undefined when the branch is unborn. */
  async head() {
    const { owner, name } = GitHubVault.parseRepo(this.repo) ?? {}
    try {
      const ref = await this.call('GET', `/repos/${owner}/${name}/git/ref/heads/${this.branch}`)
      const sha = typeof ref?.object?.sha === 'string' ? ref.object.sha : undefined
      return sha
    } catch (error) {
      if (error instanceof GitHubError && (error.status === 404 || error.status === 409)) return undefined
      throw error
    }
  }

  /** Map of every path in the head tree to its blob id. */
  async headTree() {
    const sha = await this.head()
    if (sha === undefined) return { commit: undefined, entries: new Map() }
    const { owner, name } = GitHubVault.parseRepo(this.repo)
    const commit = await this.call('GET', `/repos/${owner}/${name}/git/commits/${sha}`)
    const entries = await this.treeMap(commit.tree.sha)
    return { commit: sha, tree: commit.tree.sha, entries }
  }

  /**
   * Read a complete tree map. The recursive GitHub endpoint can truncate very
   * large repositories; when it does, walk the subtrees explicitly instead of
   * silently treating the partial map as complete.
   */
  async treeMap(treeSha) {
    const { owner, name } = GitHubVault.parseRepo(this.repo)
    const recursive = await this.call('GET', `/repos/${owner}/${name}/git/trees/${treeSha}?recursive=1`)
    if (recursive?.truncated !== true) {
      const entries = new Map()
      for (const entry of recursive?.tree ?? []) {
        if (entry.type === 'blob') entries.set(String(entry.path), String(entry.sha))
      }
      return entries
    }
    const entries = new Map()
    const pending = [[treeSha, '']]
    while (pending.length > 0) {
      const [sha, prefix] = pending.pop()
      const listing = await this.call('GET', `/repos/${owner}/${name}/git/trees/${sha}`)
      if (listing?.truncated === true) {
        throw new GitHubError(500, 'The repository tree is too large to read completely; nothing was changed.')
      }
      for (const entry of listing?.tree ?? []) {
        const full = `${prefix}${String(entry.path)}`
        if (entry.type === 'tree') pending.push([String(entry.sha), `${full}/`])
        else if (entry.type === 'blob') entries.set(full, String(entry.sha))
      }
    }
    return entries
  }

  /** Read one blob's bytes by id. */
  async blob(sha) {
    const { owner, name } = GitHubVault.parseRepo(this.repo)
    return this.call('GET', `/repos/${owner}/${name}/git/blobs/${sha}`, undefined, 'application/vnd.github.raw', true)
  }

  /** Upload one blob, backing off when GitHub throttles a large write. */
  async createBlob(owner, name, bytes, retryDelays = BLOB_RETRY_DELAYS) {
    const body = {
      content: Buffer.from(bytes).toString('base64'),
      encoding: 'base64',
    }
    const path = `/repos/${owner}/${name}/git/blobs`
    for (let attempt = 0; ; attempt++) {
      try {
        // Use one attempt here so this method, not the metadata retry loop,
        // controls the longer recovery window for a dropped upload.
        return await request(this.token, 'POST', path, body)
      } catch (error) {
        if (!isRetriableBlobWrite(error) || attempt >= retryDelays.length) throw error
        if (error instanceof GitHubError && (error.status === 400 || error.status === 401)) {
          // Large writes are throttled with 400/401 while reads still succeed.
          // If a read with the same token also fails, this is a real credential error.
          try {
            await this.call('GET', `/repos/${owner}/${name}`)
          } catch (verifyError) {
            if (
              verifyError instanceof GitHubError
              && (verifyError.status === 401 || verifyError.status === 403 || verifyError.status === 404)
            ) {
              error.authFailure = true
              throw error
            }
            // A network or server failure during token revalidation does not
            // prove the credential is bad; retry the blob instead of giving up.
          }
        }
        const base = retryDelays[attempt] ?? 0
        const retryAfterWait = error instanceof GitHubError && error.retryAfterMs !== undefined
          ? Math.max(base, error.retryAfterMs)
          : base
        const wait = Math.min(MAX_RETRY_WAIT_MS, retryAfterWait)
        await delay(wait + (wait > 0 ? Math.floor(Math.random() * 500) : 0))
      }
    }
  }

  /**
   * Give an unborn repository its first commit.
   *
   * The Git Data API answers 409 "Git Repository is empty" for blob creation on
   * a repository with no commit, so this client cannot bootstrap itself that
   * way. The Contents API can: one authenticated put creates the ref, the tree
   * and the commit together.
   * @returns {Promise<{seeded: true, commit: string}>}
   */
  async seed() {
    const { owner, name } = GitHubVault.parseRepo(this.repo)
    const content = Buffer.from(
      [
        '# DSH GitHub Sync vault',
        '',
        'This repository is maintained by the DSH GitHub Sync plugin. It stores session history, workspaces and plugin settings.',
        '',
        '- `vault.json` is the sync manifest written by the plugin. Do not edit it by hand.',
        '- `sessions/` groups session logs by id using the same layout as DSH on this device.',
        '- `credentials/` (only present when explicitly enabled) holds AES-256-GCM ciphertext only.',
        '',
        `Initialized at: ${new Date().toISOString()}`,
        '',
      ].join('\n'),
      'utf8',
    ).toString('base64')
    await this.call('PUT', `/repos/${owner}/${name}/contents/README.md`, {
      message: 'sync: initialize vault',
      content,
      branch: this.branch,
    })
    const sha = await this.head()
    if (sha === undefined) throw new GitHubError(500, 'The branch was seeded but its head cannot be read; the repository may not allow writes')
    return { seeded: true, commit: sha }
  }

  /** Read one path from the head tree, or undefined when absent. */
  async readPath(path, state = undefined) {
    const snapshot = state ?? (await this.headTree())
    const sha = snapshot.entries.get(path)
    if (sha === undefined) return undefined
    return this.blob(sha)
  }

  /**
   * Publish a set of files as ONE commit.
   *
   * Files whose git blob id already matches the head tree are skipped, so a
   * steady-state push uploads only what genuinely changed.
   * @param {Map<string, Buffer>} files path → bytes (forward-slash, vault-relative)
   * @param {string} message commit message
   * @returns {Promise<{commit: string, written: string[], skipped: string[], removed: string[]}>}
   */
  async pushFiles(files, message, options = {}) {
    const { owner, name } = GitHubVault.parseRepo(this.repo)
    let state = await this.headTree()
    // An unborn repository rejects blob creation with 409, so the first push has
    // to seed a commit before the Git Data path can be used at all.
    if (state.commit === undefined && options.seed !== false) {
      await this.seed()
      state = await this.headTree()
    }
    const tree = []
    const written = []
    const skipped = []
    const expected = new Map()
    for (const [path, bytes] of files) {
      const id = gitBlobId(bytes)
      expected.set(path, id)
      if (state.entries.get(path) === id) {
        skipped.push(path)
        continue
      }
      if (bytes.length >= MAX_BLOB_BYTES) {
        throw new GitHubError(413, `File is too large to upload as one blob (${bytes.length} bytes); it bypassed the chunker and was not sent: ${path}`)
      }
      let created
      try {
        created = await this.createBlob(owner, name, bytes, options.blobRetryDelays)
      } catch (error) {
        throw new BlobUploadError(error, path, bytes.length)
      }
      tree.push({ path, mode: '100644', type: 'blob', sha: created.sha })
      written.push(path)
    }
    const removed = []
    for (const path of options.remove ?? []) {
      if (state.entries.has(path)) {
        tree.push({ path, mode: '100644', type: 'blob', sha: null })
        removed.push(path)
      }
    }
    if (tree.length === 0) {
      return { commit: state.commit, written: [], skipped, removed: [] }
    }
    if (process.env.DSH_SYNC_DRY_RUN === '1') {
      return { commit: state.commit, written, skipped, removed, dryRun: true }
    }
    const newTree = await this.call('POST', `/repos/${owner}/${name}/git/trees`, {
      ...(state.tree === undefined ? {} : { base_tree: state.tree }),
      tree,
    })
    const commit = await this.call('POST', `/repos/${owner}/${name}/git/commits`, {
      message,
      tree: newTree.sha,
      parents: state.commit === undefined ? [] : [state.commit],
    })
    // Never move the branch to a commit whose tree is not exactly the payload
    // this push intended to publish. The commit exists as an unreferenced
    // object if verification fails; the branch stays on the previous head.
    let committedTree = commit?.tree?.sha
    if (committedTree === undefined) {
      const stored = await this.call('GET', `/repos/${owner}/${name}/git/commits/${commit.sha}`)
      committedTree = stored?.tree?.sha
    }
    if (committedTree !== newTree.sha) {
      throw new GitHubError(502, 'Remote verification failed: the new commit does not point to the tree this push built. The branch was not updated.')
    }
    const remoteEntries = await this.treeMap(newTree.sha)
    const missing = []
    for (const [path, id] of expected) {
      if (remoteEntries.get(path) !== id) missing.push(path)
    }
    for (const path of removed) {
      if (remoteEntries.has(path)) missing.push(`${path} (was not removed)`)
    }
    if (missing.length > 0) {
      const shown = missing.slice(0, 5).join(', ')
      throw new GitHubError(
        502,
        `Remote verification failed for ${missing.length} path(s) (${shown}${missing.length > 5 ? ', …' : ''}). The branch was not updated.`,
      )
    }
    const headBeforeUpdate = await this.head()
    if (headBeforeUpdate !== state.commit) {
      throw new GitHubError(409, 'The repository head changed while this push was uploading. The branch was not updated; pull and push again.')
    }
    if (state.commit === undefined) {
      await this.call('POST', `/repos/${owner}/${name}/git/refs`, { ref: `refs/heads/${this.branch}`, sha: commit.sha })
    } else {
      await this.call('PATCH', `/repos/${owner}/${name}/git/refs/heads/${this.branch}`, { sha: commit.sha, force: false })
    }
    let verifiedHead = await this.head()
    for (let attempt = 0; verifiedHead !== commit.sha && attempt < 3; attempt++) {
      await delay(500 * (attempt + 1))
      verifiedHead = await this.head()
    }
    if (verifiedHead !== commit.sha) {
      throw new GitHubError(502, `The branch update completed but its head (${verifiedHead ?? 'unreadable'}) does not match the pushed commit ${commit.sha}. Run Push again to compare the repository state.`)
    }
    return { commit: commit.sha, written, skipped, removed, verified: true }
  }
}
