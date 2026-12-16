/**
 * Version and release helpers for the plugin's own update card.
 *
 * This is deliberately independent of the sync repository: the plugin's source
 * is public, so an installation can check its own releases without a GitHub
 * token or a configured sync repository.
 *
 * @module dsh-github-sync/plugin-update
 */

/** Package name of this plugin in a DSH profile. */
export const PLUGIN_NAME = 'dsh-github-sync'
/** Public repository that publishes the plugin releases. */
export const PLUGIN_REPOSITORY = 'mosimos906/DeepSeekHarnessSyncOnGithub'
const API_ROOT = `https://api.github.com/repos/${PLUGIN_REPOSITORY}`

function requestHeaders() {
  return {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'dsh-github-sync',
  }
}

/**
 * Parse a strict SemVer release tag. The plugin does not need the full npm
 * grammar; build metadata is ignored and prerelease identifiers are compared
 * with the normal SemVer rules.
 * @param {string|undefined} value
 */
export function parsePluginVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(value ?? '').trim())
  if (match === null) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0
  if (left.length === 0) return 1
  if (right.length === 0) return -1
  const count = Math.max(left.length, right.length)
  for (let index = 0; index < count; index++) {
    const a = left[index]
    const b = right[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    if (a === b) continue
    const aNumeric = /^\d+$/.test(a)
    const bNumeric = /^\d+$/.test(b)
    if (aNumeric && bNumeric) return Number(a) < Number(b) ? -1 : 1
    if (aNumeric) return -1
    if (bNumeric) return 1
    return a < b ? -1 : 1
  }
  return 0
}

/**
 * Compare two version strings. Returns undefined for an invalid value.
 * @param {string} left
 * @param {string} right
 * @returns {number|undefined}
 */
export function comparePluginVersions(left, right) {
  const a = parsePluginVersion(left)
  const b = parsePluginVersion(right)
  if (a === undefined || b === undefined) return undefined
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  return comparePrerelease(a.prerelease, b.prerelease)
}

/** Whether candidate is strictly newer than current. Invalid versions are not newer. */
export function isNewerPluginVersion(candidate, current) {
  const result = comparePluginVersions(candidate, current)
  return result !== undefined && result > 0
}

/**
 * Normalize the GitHub release payload. A release without the packed tarball
 * can still be compared, but it cannot drive the tarball update path.
 * @param {any} payload
 */
export function normalizePluginRelease(payload) {
  const tag = typeof payload?.tag_name === 'string' ? payload.tag_name.trim() : ''
  const version = tag.startsWith('v') || tag.startsWith('V') ? tag.slice(1) : tag
  if (parsePluginVersion(version) === undefined) {
    throw new Error('The latest GitHub release has no recognizable version tag.')
  }
  const assets = Array.isArray(payload.assets) ? payload.assets : []
  const expectedName = `dsh-github-sync-${version}.tgz`
  const asset = assets.find((entry) => entry?.name === expectedName)
    ?? assets.find((entry) => typeof entry?.name === 'string' && /\.tgz$/i.test(entry.name))
  return {
    version,
    tag: tag === '' ? `v${version}` : tag,
    htmlUrl: typeof payload.html_url === 'string' ? payload.html_url : `https://github.com/${PLUGIN_REPOSITORY}/releases/tag/${encodeURIComponent(tag)}`,
    publishedAt: typeof payload.published_at === 'string' ? payload.published_at : null,
    assetUrl: typeof asset?.browser_download_url === 'string' ? asset.browser_download_url : null,
    assetName: typeof asset?.name === 'string' ? asset.name : null,
    assetSize: Number.isFinite(asset?.size) ? asset.size : null,
  }
}

/**
 * Read the latest public release without using the sync token.
 * @param {{fetchImpl?: typeof fetch, timeoutMs?: number}} [options]
 */
export async function fetchLatestPluginRelease(options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch
  const response = await fetchImpl(`${API_ROOT}/releases/latest`, {
    headers: requestHeaders(),
    signal: AbortSignal.timeout(options.timeoutMs ?? 10000),
  })
  if (!response.ok) {
    throw new Error(`GitHub release check failed (${response.status} ${response.statusText || 'request failed'})`)
  }
  return normalizePluginRelease(await response.json())
}

/** Resolve a release tag to the full commit id that a Git-pinned update needs. */
export async function fetchReleaseCommit(tag, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch
  const response = await fetchImpl(`${API_ROOT}/commits/${encodeURIComponent(tag)}`, {
    headers: requestHeaders(),
    signal: AbortSignal.timeout(options.timeoutMs ?? 10000),
  })
  if (!response.ok) {
    throw new Error(`Could not resolve release ${tag} to a commit (${response.status}).`)
  }
  const payload = await response.json()
  if (typeof payload?.sha !== 'string' || !/^[0-9a-f]{40}$/i.test(payload.sha)) {
    throw new Error(`GitHub did not return a full commit id for release ${tag}.`)
  }
  return payload.sha
}

/**
 * Decide how the installed copy can be replaced. A registry or properly pinned
 * Git dependency uses the plugin manager's native update path; a local checkout
 * is deliberately not overwritten; other profile installs (including release
 * tarballs) use the latest release tarball through the manager's install path.
 * @param {any} bundle BundleInfo from pluginManager.listBundles
 */
export function resolvePluginUpdateMode(bundle) {
  if (bundle === undefined || bundle === null) {
    return { mode: 'unavailable', supported: false, reason: 'bundle-not-found' }
  }
  if (bundle.update === 'registry') return { mode: 'registry', supported: true }
  if (bundle.update === 'git') return { mode: 'git', supported: true }
  const source = typeof bundle.source === 'string' ? bundle.source.trim() : ''
  if (/^(?:link:|file:)/i.test(source)) {
    return { mode: 'local', supported: false, reason: 'local-install' }
  }
  if (source === '') {
    return { mode: 'unavailable', supported: false, reason: 'source-unavailable' }
  }
  return { mode: 'tarball', supported: true }
}
