/**
 * Host half of DSH GitHub Sync.
 *
 * One service owns the operations (status, plan, push, pull, resolve,
 * preferences); an HTTP route table for the browser panel and an agent tool are
 * thin adapters over it, so the left-sidebar panel and the model can never drift
 * apart in what a "push" means.
 *
 * The engine is derived from the MIT-licensed dsh-sync-station project. This
 * package adds a left-sidebar panel, an in-app personal-access-token flow, a
 * Persian language pack, private-repository enforcement and updated copy.
 *
 * @module dsh-github-sync/index
 */

import { join } from 'node:path'
import { readFile, readdir, stat } from 'node:fs/promises'
import { layout } from './lib/paths.js'
import {
  DEFAULT_PREFERENCES,
  GitHubVault,
  PreferencesStore,
  ensureDevice,
  liveSessionIds,
  planSync,
  pullNow,
  pushNow,
  pruneBackups,
  readRemoteManifest,
  resolveConflict,
  workspaceMappingReport,
} from './lib/engine.js'
import { scanLocalSessions } from './lib/vault.js'
import { resolveTokenDetail } from './lib/github.js'
import { startDeviceFlow, pollDeviceFlow, describeToken } from './lib/github-login.js'
import { nextRun, describeSchedule, parseClock } from './lib/schedule-next.js'
import { ensureDir, readJson, token as randomToken, writeFileAtomic, writeJsonAtomic } from './lib/util.js'
import {
  PLUGIN_NAME,
  PLUGIN_REPOSITORY,
  fetchLatestPluginRelease,
  fetchReleaseCommit,
  isNewerPluginVersion,
  resolvePluginUpdateMode,
} from './lib/plugin-update.js'

/** Loader plugin name. */
export const name = 'dsh-github-sync'

/** Host services the plugin consumes. The tool registry is its primary surface. */
export const inject = ['tools']

/** Route prefix served to the browser panel. */
const ROUTE = '/plugins/dsh-github-sync'

/** Largest body accepted: preferences or one token, never a vault upload. */
const MAX_BODY_BYTES = 64 * 1024

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const BRANCH_NAME = /^[A-Za-z0-9._/-]+$/
const PLUGIN_PACKAGE_URL = new URL('./package.json', import.meta.url)
const PLUGIN_RELEASE_CACHE_MS = 5 * 60 * 1000
const PLUGIN_UPDATE_STALE_MS = 10 * 60 * 1000

let pluginVersion
/** The version of the code currently loaded by this Host process. */
async function readPluginVersion() {
  if (pluginVersion === undefined) {
    pluginVersion = readFile(PLUGIN_PACKAGE_URL, 'utf8')
      .then((text) => JSON.parse(text).version ?? null)
      .catch(() => null)
  }
  return pluginVersion
}

/** A typed failure that the route layer turns into a 4xx instead of a 500. */
class InputError extends Error {
  constructor(message, status = 400, code) {
    super(message)
    this.name = 'InputError'
    this.status = status
    if (code !== undefined) this.code = code
  }
}

/** Strip undefined values so tool results stay lossless JSON. */
function jsonSafe(value) {
  return value === undefined ? null : JSON.parse(JSON.stringify(value))
}

/**
 * Resolve a repository name once, accepting both owner/name and a copied
 * GitHub URL. The canonical value is owner/name.
 * @param {string} value
 * @returns {{ repo: string, owner: string, name: string } | undefined}
 */
function parseRepository(value) {
  const cleaned = String(value ?? '').trim().replace(/^https:\/\/github\.com\//, '').replace(/\/+$/, '').replace(/\.git$/, '')
  if (!REPO_NAME.test(cleaned)) return undefined
  const [owner, name] = cleaned.split('/')
  return { repo: `${owner}/${name}`, owner, name }
}

/** Validate the branch name stored in preferences. */
function normalizeBranch(value) {
  const branch = String(value ?? '').trim()
  if (branch === '') return 'main'
  if (
    branch.length > 200 ||
    !BRANCH_NAME.test(branch) ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.includes('..') ||
    branch.includes('//')
  ) {
    throw new InputError('The branch name may contain letters, digits, dots, underscores, hyphens and single slashes only.')
  }
  return branch
}

/** Validate and clean a preferences patch from the browser. */
function readPreferencesPatch(body) {
  const patch = body?.preferences
  if (patch === undefined || patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new InputError('The request body is missing a preferences object.')
  }
  const clean = {}
  if ('repo' in patch) {
    if (typeof patch.repo !== 'string') throw new InputError('repo must be a string.')
    const parsed = parseRepository(patch.repo)
    if (patch.repo.trim() !== '' && parsed === undefined) throw new InputError('The repository name must be in owner/name form.')
    clean.repo = parsed?.repo ?? ''
  }
  if ('branch' in patch) clean.branch = normalizeBranch(patch.branch)
  if ('deviceLabel' in patch) {
    if (typeof patch.deviceLabel !== 'string') throw new InputError('deviceLabel must be a string.')
    clean.deviceLabel = patch.deviceLabel.trim().slice(0, 80)
  }
  if ('keepBackups' in patch) {
    const keep = Number(patch.keepBackups)
    if (!Number.isInteger(keep) || keep < 1 || keep > 100) throw new InputError('keepBackups must be an integer between 1 and 100.')
    clean.keepBackups = keep
  }
  if ('workspacePathRules' in patch) {
    if (!Array.isArray(patch.workspacePathRules)) throw new InputError('workspacePathRules must be an array.')
    if (patch.workspacePathRules.length > 500) throw new InputError('At most 500 workspace path rules are supported.')
    const rules = []
    for (const entry of patch.workspacePathRules) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new InputError('Each workspace path rule must be an object with from and to strings.')
      }
      const from = typeof entry.from === 'string' ? entry.from.trim() : ''
      const to = typeof entry.to === 'string' ? entry.to.trim() : ''
      if (from === '' || to === '') throw new InputError('Each workspace path rule needs a non-empty from and to path.')
      if (from.length > 1024 || to.length > 1024) throw new InputError('Workspace path rules are limited to 1024 characters per path.')
      rules.push({ from, to, manual: true })
    }
    clean.workspacePathRules = rules
  }
  for (const key of ['autoPullOnStart', 'autoPushOnIdle']) {
    if (key in patch) {
      if (typeof patch[key] !== 'boolean') throw new InputError(`${key} must be true or false.`)
      clean[key] = patch[key]
    }
  }
  if ('sections' in patch) {
    if (patch.sections === null || typeof patch.sections !== 'object' || Array.isArray(patch.sections)) {
      throw new InputError('sections must be an object.')
    }
    const sections = {}
    for (const [key, value] of Object.entries(patch.sections)) {
      if (!(key in DEFAULT_PREFERENCES.sections)) throw new InputError(`Unknown sync section: ${key}`)
      if (typeof value !== 'boolean') throw new InputError(`The section "${key}" must be true or false.`)
      sections[key] = value
    }
    clean.sections = sections
  }
  if ('schedule' in patch) {
    if (patch.schedule === null || typeof patch.schedule !== 'object' || Array.isArray(patch.schedule)) {
      throw new InputError('schedule must be an object.')
    }
    const schedule = {}
    for (const [key, value] of Object.entries(patch.schedule)) {
      switch (key) {
        case 'enabled':
        case 'catchUp':
        case 'onlyWhenIdle': {
          if (typeof value !== 'boolean') throw new InputError(`schedule.${key} must be true or false.`)
          schedule[key] = value
          break
        }
        case 'kind': {
          if (value !== 'daily' && value !== 'interval') throw new InputError('schedule.kind must be daily or interval.')
          schedule.kind = value
          break
        }
        case 'mode': {
          if (value !== 'push' && value !== 'pull') throw new InputError('schedule.mode must be push or pull.')
          schedule.mode = value
          break
        }
        case 'intervalMinutes': {
          const minutes = Math.round(Number(value))
          if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) {
            throw new InputError('schedule.intervalMinutes must be between 1 and 1440.')
          }
          schedule.intervalMinutes = minutes
          break
        }
        case 'dailyTime': {
          if (parseClock(value) === undefined) throw new InputError('schedule.dailyTime must use HH:mm, for example 02:00.')
          schedule.dailyTime = String(value).trim()
          break
        }
        case 'timeZone': {
          const timeZone = value === null ? '' : String(value).trim()
          if (timeZone !== '') {
            try {
              new Intl.DateTimeFormat('en-US', { timeZone })
            } catch {
              throw new InputError(`Unknown IANA time zone: ${timeZone}`)
            }
          }
          schedule.timeZone = timeZone === '' ? null : timeZone
          break
        }
        default:
          throw new InputError(`Unknown schedule field: ${key}`)
      }
    }
    clean.schedule = schedule
  }
  return clean
}

/**
 * Activate the plugin.
 * @param {any} ctx Host plugin context
 * @param {any} config row configuration
 */
export function apply(ctx, config = {}) {
  const logger = createLogger()
  const paths = layout()
  const preferences = new PreferencesStore(paths, logger)
  const updateStateFile = join(paths.stateDir, `plugin-update-${String(paths.profile).replace(/[^A-Za-z0-9._-]/g, '_')}.json`)
  let pluginUpdateBusy = false
  let pluginReleaseCache = null
  let pluginReleaseCheck

  /** Operations run one at a time: two concurrent pushes would fight the same ref. */
  let busy = null
  const serialize = (label, operation) => {
    if (busy !== null) {
      return Promise.reject(new InputError(`A sync task is already running (${busy}). Wait for it to finish.`, 409))
    }
    busy = label
    return Promise.resolve()
      .then(operation)
      .finally(() => {
        busy = null
      })
  }

  const credentialLookup = async (reference) => {
    const credentials = ctx.get('credentials')
    if (credentials === undefined) return undefined
    try {
      const resolved = await credentials.resolve(reference)
      return resolved?.value
    } catch {
      return undefined
    }
  }

  const tokenCache = { value: undefined, source: null, at: 0 }
  /** Resolve the token once a minute, reporting where it came from. */
  const tokenDetail = async (force = false) => {
    if (!force && tokenCache.value !== undefined && Date.now() - tokenCache.at < 60_000) {
      return { token: tokenCache.value, source: tokenCache.source }
    }
    const detail = await resolveTokenDetail({
      configToken: config.token,
      resolveCredential: credentialLookup,
    })
    tokenCache.value = detail.token
    tokenCache.source = detail.source
    tokenCache.at = Date.now()
    return detail
  }
  const accessToken = async (force = false) => (await tokenDetail(force)).token

  /** Optional DSH services are looked up lazily so the plugin still works without them. */
  const pluginManagerService = () => {
    try {
      return ctx.get('pluginManager')
    } catch {
      return undefined
    }
  }

  const readPluginBundle = async () => {
    const manager = pluginManagerService()
    if (manager === undefined) return { manager: undefined, bundle: undefined }
    try {
      const list = await manager.listBundles({ names: [PLUGIN_NAME] })
      return {
        manager,
        bundle: Array.isArray(list) ? list.find((entry) => entry?.name === PLUGIN_NAME) : undefined,
      }
    } catch (error) {
      logger(`Could not read plugin bundle metadata: ${error?.message ?? error}`)
      return { manager, bundle: undefined }
    }
  }

  const latestPluginRelease = async (refresh = false) => {
    if (!refresh && pluginReleaseCache !== null && Date.now() - pluginReleaseCache.at < PLUGIN_RELEASE_CACHE_MS) {
      return pluginReleaseCache.value
    }
    if (pluginReleaseCheck !== undefined) return pluginReleaseCheck
    pluginReleaseCheck = fetchLatestPluginRelease()
      .then((value) => {
        pluginReleaseCache = { value, at: Date.now() }
        return value
      })
      .finally(() => {
        pluginReleaseCheck = undefined
      })
    return pluginReleaseCheck
  }

  const isRecentUpdate = (state) => {
    if (state?.status !== 'running' || typeof state.startedAt !== 'string') return false
    const started = Date.parse(state.startedAt)
    return Number.isFinite(started) && Date.now() - started < PLUGIN_UPDATE_STALE_MS
  }

  /**
   * Installed/running version, the latest public release and whether the
   * current installation can be replaced by the DSH plugin manager.
   */
  const pluginUpdateInfo = async (refresh = false) => {
    const currentVersion = await readPluginVersion()
    const { manager, bundle } = await readPluginBundle()
    const mode = manager === undefined
      ? { mode: 'unavailable', supported: false, reason: 'manager-unavailable' }
      : resolvePluginUpdateMode(bundle)
    let latest = null
    let error = null
    try {
      latest = await latestPluginRelease(refresh)
    } catch (failure) {
      error = failure?.message ?? String(failure)
    }
    const storedState = await readJson(updateStateFile)
    const updateRunning = pluginUpdateBusy || isRecentUpdate(storedState)
    const installedVersion = typeof bundle?.version === 'string' ? bundle.version : currentVersion
    const updateAvailable = latest !== null && currentVersion !== null && isNewerPluginVersion(latest.version, currentVersion)
    const aheadOfRelease = latest !== null && currentVersion !== null && isNewerPluginVersion(currentVersion, latest.version)
    const restartNeeded = updateAvailable && installedVersion !== null && !isNewerPluginVersion(latest.version, installedVersion)
    let reason = null
    if (latest === null) reason = 'check-failed'
    else if (currentVersion === null) reason = 'version-unavailable'
    else if (updateRunning) reason = 'already-running'
    else if (!updateAvailable) reason = aheadOfRelease ? 'ahead-of-release' : 'up-to-date'
    else if (!mode.supported) reason = mode.reason
    else if (restartNeeded) reason = 'restart-required'
    else if (mode.mode === 'tarball' && latest.assetUrl === null) reason = 'asset-missing'
    const canUpdate = updateAvailable
      && mode.supported
      && !restartNeeded
      && !updateRunning
      && (mode.mode !== 'tarball' || latest.assetUrl !== null)
    return {
      currentVersion,
      installedVersion,
      latest,
      updateAvailable,
      aheadOfRelease,
      restartNeeded,
      canUpdate,
      updateMode: mode.mode,
      updateSupported: mode.supported,
      updateReason: reason,
      updateState: storedState ?? null,
      updateRunning,
      installed: {
        found: bundle !== undefined,
        version: bundle?.version ?? null,
        source: bundle?.source ?? null,
        update: bundle?.update ?? null,
        managerAvailable: manager !== undefined,
      },
      error,
      checkedAt: new Date().toISOString(),
    }
  }

  /**
   * Start a self-update without waiting for it in the HTTP handler. The
   * plugin manager may unload this plugin while it installs the next version,
   * so the progress lives in a small file that both the old and the new copy
   * of the panel can read.
   */
  const startPluginUpdate = async () => {
    if (busy !== null) throw new InputError(`A sync task is already running (${busy}). Wait for it to finish.`, 409, 'sync-busy')
    if (pluginUpdateBusy) throw new InputError('A plugin update is already running.', 409, 'plugin-update-running')
    const storedState = await readJson(updateStateFile)
    if (isRecentUpdate(storedState)) {
      throw new InputError('A plugin update is already running.', 409, 'plugin-update-running')
    }
    const info = await pluginUpdateInfo(true)
    if (info.error !== null) throw new InputError(`Could not check GitHub for the latest plugin release: ${info.error}`, 502, 'plugin-update-check-failed')
    if (!info.updateAvailable) throw new InputError('This plugin is already on the latest release.', 400, 'plugin-update-not-needed')
    if (!info.canUpdate) {
      const reasons = {
        'local-install': 'This plugin is installed from a local checkout, so it is not replaced automatically. Update the checkout and restart DSH.',
        'bundle-not-found': 'DSH does not list this plugin as a profile bundle, so it cannot be updated from here.',
        'source-unavailable': 'DSH did not report how this plugin was installed, so it cannot be updated from here.',
        'asset-missing': 'The latest release does not include the plugin tarball.',
        'restart-required': 'A newer version is already installed. Restart DSH to use it.',
        'already-running': 'A plugin update is already running.',
        'manager-unavailable': 'The DSH plugin manager is not available in this profile.',
      }
      throw new InputError(reasons[info.updateReason] ?? 'This plugin installation cannot be updated automatically.', 400, 'plugin-update-unavailable')
    }
    const manager = pluginManagerService()
    if (manager === undefined) throw new InputError('The DSH plugin manager is not available in this profile.', 503, 'plugin-update-unavailable')
    const latest = info.latest
    const requestId = randomToken(8)
    const base = {
      status: 'running',
      profile: paths.profile,
      fromVersion: info.currentVersion,
      targetVersion: latest.version,
      mode: info.updateMode,
      requestId,
      startedAt: new Date().toISOString(),
    }
    await writeJsonAtomic(updateStateFile, base, 0o600)
    busy = 'plugin-update'
    pluginUpdateBusy = true
    void (async () => {
      try {
        let result
        if (info.updateMode === 'tarball') {
          if (latest.assetUrl === null) throw new Error('The latest release does not include the plugin tarball.')
          const previousSource = typeof info.installed.source === 'string' ? info.installed.source : ''
          const installTarball = () => manager.installBundle(latest.assetUrl, {
            enabled: true,
            expected: { name: PLUGIN_NAME, version: latest.version },
            requestId: randomToken(8),
          })
          result = await installTarball()
          if (result?.application === 'failed' && result?.error?.code === 'already-installed') {
            // With HMR the manager refuses to install a package that is already
            // a profile dependency (installBundle cannot replace it). The
            // manager's updateBundle has no tarball mode, so remove the old
            // copy and install the release in two steps. The running copy keeps
            // this background promise alive long enough to finish the install.
            if (typeof manager.removeBundle !== 'function') {
              result = { ...result, error: { code: 'already-installed', diagnostic: 'The plugin manager cannot remove the installed copy in this DSH version.' } }
            } else {
              const removal = await manager.removeBundle(PLUGIN_NAME)
              if (removal?.application === 'failed' || removal?.application === 'cancelled') {
                result = removal
              } else {
                const target = await installTarball()
                if ((target?.application === 'failed' || target?.application === 'cancelled') && previousSource !== '') {
                  try {
                    const restore = await manager.installBundle(previousSource, {
                      enabled: true,
                      requestId: randomToken(8),
                    })
                    if (restore?.application === 'failed' && target.error === undefined) {
                      target.error = restore.error ?? { code: 'restore-failed', diagnostic: 'The previous plugin version could not be restored.' }
                    }
                  } catch (failure) {
                    if (target.error === undefined) {
                      target.error = { code: 'restore-failed', diagnostic: failure?.message ?? String(failure) }
                    }
                  }
                }
                result = target
              }
            }
          }
        } else if (info.updateMode === 'git') {
          const commit = await fetchReleaseCommit(latest.tag)
          const update = await manager.updateBundle(PLUGIN_NAME, latest.version, {
            spec: `github:${PLUGIN_REPOSITORY}#${commit}`,
            requestId,
          })
          result = update?.result
        } else if (info.updateMode === 'registry') {
          const update = await manager.updateBundle(PLUGIN_NAME, latest.version, { requestId })
          result = update?.result
        } else {
          throw new Error(`Unsupported plugin update mode: ${String(info.updateMode)}`)
        }
        const application = result?.application ?? 'failed'
        const status = application === 'applied'
          ? 'applied'
          : application === 'restart-required'
            ? 'restart-required'
            : application === 'cancelled'
              ? 'cancelled'
              : 'failed'
        await writeJsonAtomic(updateStateFile, {
          ...base,
          status,
          application,
          stage: result?.stage ?? null,
          error: result?.error?.diagnostic ?? result?.error?.code ?? null,
          warnings: result?.warnings ?? [],
          finishedAt: new Date().toISOString(),
        }, 0o600)
      } catch (failure) {
        await writeJsonAtomic(updateStateFile, {
          ...base,
          status: 'failed',
          application: 'failed',
          error: failure?.message ?? String(failure),
          finishedAt: new Date().toISOString(),
        }, 0o600).catch(() => {})
      } finally {
        pluginUpdateBusy = false
        if (busy === 'plugin-update') busy = null
      }
    })()
    return { ok: true, started: true, targetVersion: latest.version, mode: info.updateMode, state: base }
  }

  /**
   * Build a GitHub client from the saved repository and the available token.
   * Privacy is checked separately, because status needs to report a public
   * repository without treating the status read itself as an error.
   */
  const makeVault = async () => {
    const stored = await preferences.load()
    const repoSpec = String(config.repo ?? '').trim() !== '' ? String(config.repo).trim() : String(stored.repo ?? '').trim()
    if (repoSpec === '') {
      throw new InputError('No sync repository is configured. Enter a private GitHub repository as owner/name in the GitHub sync panel.', 400)
    }
    const parsed = parseRepository(repoSpec)
    if (parsed === undefined) throw new InputError(`The repository name must be in owner/name form: ${repoSpec}`, 400)
    const auth = await accessToken()
    if (auth === undefined) {
      throw new InputError('No GitHub token was found. Paste a personal access token, sign in with GitHub, set GITHUB_TOKEN or GH_TOKEN, or run gh auth login.', 400, 'no-github-token')
    }
    return {
      vault: new GitHubVault({
        token: auth,
        repo: parsed.repo,
        branch: String(stored.branch ?? config.branch ?? 'main'),
        log: logger,
      }),
      stored,
      repoSpec: parsed.repo,
    }
  }

  /**
   * Refuse to push session data to a public repository.
   * @param {GitHubVault} client
   * @param {{allowMissing?: boolean}} options
   */
  const requirePrivate = async (client, options = {}) => {
    const info = await client.repoInfo()
    if (info === undefined) {
      if (options.allowMissing === true) return undefined
      throw new InputError(
        `Repository ${client.repo} was not found, or this token cannot access it. Create the private repository or check the name and token permissions.`,
        404,
      )
    }
    if (info.private !== true) {
      throw new InputError(
        `GitHub sync only writes to private repositories. ${client.repo} is public. Change its visibility to private in GitHub, or use a different repository.`,
        400,
      )
    }
    return info
  }

  /** A configured, existing, private repository, or a typed failure. */
  const vault = async () => {
    const prepared = await makeVault()
    prepared.info = await requirePrivate(prepared.vault)
    return prepared
  }

  /**
   * Pulling a vault that carries encrypted credentials must not silently skip
   * them. Check before any write so the user can enter the passphrase and
   * retry a complete pull.
   */
  const assertPullPassphrase = async (client, stored, passphrase) => {
    if (stored.sections?.credentials !== true) return
    if (typeof passphrase === 'string' && passphrase !== '') return
    const state = await client.headTree()
    const hasCredentials = [...state.entries.keys()].some((path) => path.startsWith('credentials/'))
    if (hasCredentials === false) return
    throw new InputError(
      'This repository contains encrypted credentials. Enter the encryption passphrase to pull them; nothing was installed.',
      400,
      'credentials-passphrase-required',
    )
  }

  /** Everything the browser panel needs in one round trip. */
  const status = async () => {
    const stored = await preferences.load()
    const device = await ensureDevice(paths)
    const repoSpec = String(config.repo ?? '').trim() !== '' ? String(config.repo).trim() : String(stored.repo ?? '').trim()
    const auth = await tokenDetail()
    const authPresent = auth.token !== undefined
    const local = await describeLocal(paths)
    let remote
    if (repoSpec !== '' && authPresent) {
      try {
        const { vault: client } = await makeVault()
        const info = await client.repoInfo()
        if (info === undefined) {
          remote = { exists: false, repo: repoSpec, branch: client.branch, private: null, error: null }
        } else {
          const manifest = await readRemoteManifest(client)
          remote = {
            exists: true,
            repo: repoSpec,
            branch: client.branch,
            private: info.private === true,
            defaultBranch: info.default_branch ?? null,
            canPush: info.permissions?.push === true,
            commit: manifest.commit ?? null,
            manifest: manifest.manifest === null
              ? null
              : {
                  pushedAt: manifest.manifest.pushedAt ?? null,
                  device: manifest.manifest.device ?? null,
                  counts: manifest.manifest.counts ?? {},
                },
            error: null,
          }
        }
      } catch (error) {
        remote = { exists: null, repo: repoSpec, error: error?.message ?? String(error), private: null }
      }
    } else {
      remote = {
        exists: null,
        repo: repoSpec,
        error: repoSpec === '' ? 'No repository configured.' : 'No GitHub credentials found.',
        private: null,
      }
    }
    return {
      ok: true,
      plugin: name,
      version: await readPluginVersion(),
      device: { id: device.id, label: stored.deviceLabel || device.id, createdAt: device.createdAt ?? null },
      preferences: {
        ...stored,
        repo: repoSpec,
        sections: { ...DEFAULT_PREFERENCES.sections, ...(stored.sections ?? {}) },
        schedule: { ...DEFAULT_PREFERENCES.schedule, ...(stored.schedule ?? {}) },
        github: { ...DEFAULT_PREFERENCES.github, ...(stored.github ?? {}) },
      },
      credential: {
        present: authPresent,
        hint: authPresent ? null : 'Paste a personal access token, sign in with GitHub, set GITHUB_TOKEN or GH_TOKEN, or run gh auth login.',
        source: auth.source ?? null,
      },
      local,
      remote,
      busy,
      paths: {
        home: paths.home,
        sessions: paths.sessionsRoot,
        backups: paths.backupsDir,
        staging: paths.stagingDir,
      },
    }
  }

  /** Counts and size of what a push would carry. */
  const describeLocal = async (paths) => {
    const scan = await scanLocalSessions({ home: paths.home })
    let bytes = 0
    for (const session of scan.sessions) bytes += session.size
    let backups = 0
    try {
      backups = (await readdir(paths.backupsDir)).length
    } catch {
      backups = 0
    }
    return {
      sessions: scan.sessions.length,
      bytes,
      newest: scan.sessions[0]?.lastTime ?? null,
      backups,
      skipped: scan.skipped.length,
    }
  }

  /** Register the HTTP surface used by the browser panel. */
  const registerRoutes = (server) => {
    const route = (suffix, handler, method = 'POST') => {
      server.effect(
        () =>
          server.webServer.register({
            kind: 'exact',
            path: `${ROUTE}${suffix}`,
            // DSH's WebServer owns route admission: Host/Origin checks and the
            // authenticated Peer are handled by Connection/Token before this
            // handler runs. The old `connection.requestRejection` API no
            // longer exists in 0.3.0-rc.2.
            auth: 'required',
            handler: (req, res) => {
              void respond(req, res, handler, method)
            },
          }),
        `github-sync route ${suffix}`,
      )
    }

    route('/status', status, 'GET')
    route('/workspace-mapping', async () => {
      const { vault: client, stored } = await vault()
      const report = await workspaceMappingReport({
        vault: client,
        home: paths.home,
        profile: paths.profile,
        workspacePathRules: stored.workspacePathRules,
      })
      return { ok: true, ...report }
    }, 'GET')
    route('/plugin/update-check', async (body) => ({ ok: true, ...(await pluginUpdateInfo(body?.refresh === true)) }))
    route('/plugin/update', async () => startPluginUpdate())
    route('/plugin/update-status', async () => {
      const state = await readJson(updateStateFile)
      return { ok: true, state: state ?? null }
    }, 'GET')
    route('/preferences', async (body) => {
      const clean = readPreferencesPatch(body)
      const saved = await preferences.save(clean)
      return { ok: true, preferences: saved }
    })

    // ── GitHub sign-in (OAuth device flow) ──────────────────────────────────
    const logins = new Map()
    route('/login/start', async (body) => {
      const stored = await preferences.load()
      const clientId = String(body?.clientId ?? stored.github?.clientId ?? config.oauthClientId ?? '').trim()
      if (clientId === '') throw new InputError('No GitHub OAuth App Client ID is configured yet.')
      if (clientId.length > 200) throw new InputError('That OAuth App Client ID is too long.')
      const flow = await startDeviceFlow({ clientId })
      const id = randomToken(8)
      logins.set(id, { deviceCode: flow.deviceCode, clientId, startedAt: Date.now(), expiresIn: flow.expiresIn })
      for (const [key, attempt] of logins) {
        if (Date.now() - attempt.startedAt > attempt.expiresIn * 1000) logins.delete(key)
      }
      await preferences.save({ github: { clientId } })
      return {
        ok: true,
        attempt: {
          id,
          userCode: flow.userCode,
          verificationUri: flow.verificationUri,
          expiresIn: flow.expiresIn,
          interval: flow.interval,
        },
      }
    })
    route('/login/poll', async (body) => {
      const id = String(body?.attemptId ?? '')
      const attempt = logins.get(id)
      if (attempt === undefined) throw new InputError('This sign-in attempt is no longer valid. Start again.')
      if (Date.now() - attempt.startedAt > attempt.expiresIn * 1000) {
        logins.delete(id)
        throw new InputError('The device code expired. Start sign-in again.')
      }
      const result = await pollDeviceFlow({ clientId: attempt.clientId, deviceCode: attempt.deviceCode })
      if (result.status !== 'authorized') return { ok: true, status: result.status }
      logins.delete(id)
      const tokenValue = result.token
      const stored = await preferences.load()
      const who = await describeToken(tokenValue, stored.repo)
      const credentials = ctx.get('credentials')
      if (credentials === undefined) throw new InputError('This profile has no credential service, so the token cannot be stored.', 503)
      await credentials.set('GITHUB_TOKEN', tokenValue)
      tokenCache.value = undefined
      tokenCache.source = null
      tokenCache.at = 0
      const saved = await preferences.save({
        github: {
          login: who.login,
          avatarUrl: who.avatarUrl,
          scopes: who.scopes,
          signedInAt: new Date().toISOString(),
          authKind: 'oauth',
          tokenKind: who.tokenKind,
        },
      })
      return { ok: true, status: 'authorized', account: who, github: saved.github }
    })
    route('/login/status', async () => {
      const stored = await preferences.load()
      const auth = await tokenDetail(true)
      if (auth.token === undefined) return { ok: true, signedIn: false, source: null, github: stored.github }
      try {
        const who = await describeToken(auth.token, stored.repo)
        return { ok: true, signedIn: true, source: auth.source, account: who, github: stored.github }
      } catch (error) {
        return { ok: true, signedIn: false, source: auth.source, problem: error?.message ?? String(error), github: stored.github }
      }
    })
    route('/login/signout', async () => {
      const credentials = ctx.get('credentials')
      if (credentials !== undefined) {
        try {
          await credentials.unset('GITHUB_TOKEN')
        } catch {
          // An absent reference is already signed out.
        }
      }
      tokenCache.value = undefined
      tokenCache.source = null
      tokenCache.at = 0
      const saved = await preferences.save({
        github: { login: null, avatarUrl: null, scopes: null, signedInAt: null, authKind: null, tokenKind: null },
      })
      return { ok: true, github: saved.github }
    })

    // ── Personal access token ────────────────────────────────────────────────
    route('/token', async (body) => {
      const tokenValue = typeof body?.token === 'string' ? body.token.trim() : ''
      if (tokenValue === '') throw new InputError('Paste a GitHub personal access token first.', 400, 'token-missing')
      if (tokenValue.length > 512) throw new InputError('That token is too long to be a GitHub credential.', 400, 'token-too-long')
      const credentials = ctx.get('credentials')
      if (credentials === undefined) throw new InputError('This profile has no credential service, so the token cannot be stored.', 503, 'credential-service-missing')
      const stored = await preferences.load()
      const who = await describeToken(tokenValue, stored.repo)
      await credentials.set('GITHUB_TOKEN', tokenValue)
      tokenCache.value = undefined
      tokenCache.source = null
      tokenCache.at = 0
      const saved = await preferences.save({
        github: {
          login: who.login,
          avatarUrl: who.avatarUrl,
          scopes: who.scopes,
          signedInAt: new Date().toISOString(),
          authKind: 'token',
          tokenKind: who.tokenKind,
        },
      })
      return { ok: true, account: who, github: saved.github, repoAccess: who.repoAccess ?? null, repoReason: who.repoReason ?? null }
    })

    route('/plan', async () => {
      const { vault: client, stored } = await vault()
      return { ok: true, plan: await planSync({ vault: client, home: paths.home, profile: paths.profile, workspacePathRules: stored.workspacePathRules }) }
    })
    route('/push', async (body) => {
      const { vault: client, stored } = await vault()
      const passphrase = typeof body?.passphrase === 'string' ? body.passphrase : undefined
      if (stored.sections?.credentials === true && (passphrase === undefined || passphrase === '')) {
        throw new InputError('Credential sync is enabled, but no encryption passphrase was provided. Nothing was uploaded.', 400, 'credentials-passphrase-required')
      }
      return serialize('push', async () => {
        const result = await pushNow({
          vault: client,
          home: paths.home,
          profile: paths.profile,
          config: { sections: stored.sections },
          deviceLabel: stored.deviceLabel,
          workspacePathRules: stored.workspacePathRules,
          passphrase,
          message: typeof body?.message === 'string' ? body.message.slice(0, 200) : undefined,
        })
        await preferences.save({
          lastSyncAt: new Date().toISOString(),
          lastCommit: result.commit ?? null,
          lastDirection: 'push',
        })
        return { ok: true, result }
      })
    })
    route('/pull', async (body) => {
      const { vault: client, stored } = await vault()
      const passphrase = typeof body?.passphrase === 'string' ? body.passphrase : undefined
      await assertPullPassphrase(client, stored, passphrase)
      return serialize('pull', async () => {
        const result = await pullNow({
          vault: client,
          home: paths.home,
          profile: paths.profile,
          config: { sections: stored.sections },
          liveSessionIds: liveSessionIds(ctx),
          passphrase,
          keepBackups: stored.keepBackups,
          workspacePathRules: stored.workspacePathRules,
        })
        await preferences.save({ lastSyncAt: new Date().toISOString(), lastDirection: 'pull' })
        return { ok: true, result }
      })
    })
    route('/resolve', async (body) => {
      const { vault: client, stored } = await vault()
      const choice = body?.choice
      if (choice !== 'local' && choice !== 'remote') throw new InputError('choice must be either local or remote.')
      return serialize('resolve', async () => {
        const result = await resolveConflict({ vault: client, home: paths.home, profile: paths.profile, conflict: body.conflict, choice, workspacePathRules: stored.workspacePathRules, deviceLabel: stored.deviceLabel })
        return { ok: true, result }
      })
    })
    route('/create-repo', async () => {
      const { vault: client } = await makeVault()
      return serialize('create-repo', async () => {
        const existing = await client.repoInfo()
        if (existing !== undefined) {
          if (existing.private !== true) {
            throw new InputError(
              `Repository ${client.repo} already exists and is public. Change it to private in GitHub, or use another repository.`,
              400,
            )
          }
          return { ok: true, result: { created: false, repo: existing, seeded: false } }
        }
        try {
          const result = await client.ensureRepo()
          if (result.created) await client.seed()
          return { ok: true, result: { ...result, seeded: result.created === true } }
        } catch (error) {
          const extra = error?.status === 403
            ? ' GitHub refused the request. For a fine-grained token, grant "Repository creation" (read and write) or "Administration" (read and write); a classic token needs the "repo" scope. The token must be allowed to create repositories for this owner.'
            : ''
          throw new InputError(`${error?.message ?? String(error)}${extra}`, error?.status === 403 ? 403 : 500)
        }
      })
    })
    route('/backups', async () => {
      let entries = []
      try {
        entries = await readdir(paths.backupsDir)
      } catch {
        entries = []
      }
      const files = []
      for (const entry of entries) {
        const absolute = join(paths.backupsDir, entry)
        try {
          const info = await stat(absolute)
          files.push({ name: entry, size: info.size, time: info.mtimeMs })
        } catch {
          // Raced with a prune.
        }
      }
      files.sort((left, right) => right.time - left.time)
      return { ok: true, backups: files.slice(0, 100), dir: paths.backupsDir }
    }, 'GET')
    route('/prune-backups', async () => {
      const stored = await preferences.load()
      return { ok: true, removed: await pruneBackups(paths.backupsDir, stored.keepBackups ?? 10) }
    })
    route('/restore-backup', async (body) => {
      const backupName = String(body?.name ?? '')
      if (!/^[A-Za-z0-9._:-]+$/.test(backupName)) throw new InputError('That backup file name is not valid.')
      const source = join(paths.backupsDir, backupName)
      const bytes = await readFile(source)
      const sidecar = await readJson(`${source}.meta.json`)
      if (typeof sidecar?.source !== 'string') {
        throw new InputError('This backup lacks the .meta.json source record, so its destination cannot be determined.')
      }
      await ensureDir(join(sidecar.source, '..'))
      await writeFileAtomic(sidecar.source, bytes, 0o600)
      return { ok: true, restored: sidecar.source, bytes: bytes.length }
    })
  }

  ctx.inject(['webServer'], (child) => {
    registerRoutes(child)
    logger(`Registered HTTP routes at ${ROUTE}`)
  })

  /** One agent-facing operation implementation, shared by every action. */
  const handleTool = async (args) => {
    const action = String(args?.action ?? '')
    if (action === 'status') {
      const snapshot = await status()
      return {
        ok: true,
        summary: [
          `Plugin: dsh-github-sync ${snapshot.version ?? 'unknown'}`,
          `Local sessions: ${snapshot.local.sessions} (${snapshot.local.bytes} B)`,
          `Repository: ${snapshot.remote.exists === false ? 'missing; it can be created from the panel' : snapshot.remote.exists === true ? 'connected' : snapshot.remote.error}`,
          `Credential: ${snapshot.credential.present ? (snapshot.credential.source ?? 'present') : 'missing'}`,
          `GitHub write access: ${snapshot.remote.exists === true ? (snapshot.remote.canPush === true ? 'yes' : snapshot.remote.canPush === false ? 'no (read-only token)' : 'unknown') : 'unavailable'}`,
          snapshot.remote.manifest === null || snapshot.remote.manifest === undefined
            ? 'The repository has no sync manifest yet.'
            : `Last repository push: ${snapshot.remote.manifest.pushedAt} (from ${snapshot.remote.manifest.device?.id ?? 'unknown device'})`,
        ].join('; '),
        status: snapshot,
      }
    }
    if (action === 'plan') {
      const { vault: client, stored } = await vault()
      const plan = await planSync({ vault: client, home: paths.home, profile: paths.profile, workspacePathRules: stored.workspacePathRules })
      return {
        ok: true,
        summary: `Pullable sessions: ${plan.counts.pullNew + plan.counts.pullAhead}; pushable: ${plan.counts.pushNew + plan.counts.pushAhead}; conflicts: ${plan.counts.conflicts}`,
        plan,
      }
    }
    if (action === 'push') {
      const { vault: client, stored } = await vault()
      const passphrase = typeof args?.passphrase === 'string' ? args.passphrase : undefined
      if (stored.sections?.credentials === true && (passphrase === undefined || passphrase === '')) {
        throw new InputError('Credential sync is enabled, but no encryption passphrase was provided. Nothing was uploaded.', 400, 'credentials-passphrase-required')
      }
      const result = await serialize('push', () => pushNow({
        vault: client,
        home: paths.home,
        profile: paths.profile,
        config: { sections: stored.sections },
        deviceLabel: stored.deviceLabel,
        workspacePathRules: stored.workspacePathRules,
        passphrase,
      }))
      await preferences.save({ lastSyncAt: new Date().toISOString(), lastCommit: result.commit ?? null, lastDirection: 'push' })
      const warningNote = (result.warnings?.length ?? 0) > 0
        ? `; ${result.warnings.length} file warning(s): ${result.warnings.slice(0, 3).join(' | ')}`
        : ''
      const chunkNote = (result.chunkedFiles ?? 0) > 0
        ? `; ${result.chunkedFiles} large file(s) stored as ${result.chunkCount} chunks`
        : ''
      const verifiedNote = result.verified === true ? '; remote tree and branch head verified' : ''
      const adaptiveNote = (result.adaptiveChunkRetries ?? 0) > 0
        ? `; transport retried with ${result.adaptiveChunkRetries} smaller-chunk attempt(s)`
        : ''
      return {
        ok: true,
        summary: `Pushed: wrote ${result.writtenLogical?.length ?? result.written?.length ?? 0} files, skipped ${result.skippedLogical?.length ?? result.skipped?.length ?? 0} unchanged files, commit ${result.commit ?? '—'}${chunkNote}${verifiedNote}${adaptiveNote}${warningNote}`,
        result,
      }
    }
    if (action === 'pull') {
      const { vault: client, stored } = await vault()
      const passphrase = typeof args?.passphrase === 'string' ? args.passphrase : undefined
      await assertPullPassphrase(client, stored, passphrase)
      const result = await serialize('pull', () => pullNow({
        vault: client,
        home: paths.home,
        profile: paths.profile,
        config: { sections: stored.sections },
        liveSessionIds: liveSessionIds(ctx),
        passphrase,
        keepBackups: stored.keepBackups,
        workspacePathRules: stored.workspacePathRules,
      }))
      await preferences.save({ lastSyncAt: new Date().toISOString(), lastDirection: 'pull' })
      const unresolved = result.workspaceMapping?.unresolved ?? []
      const mappingNote = unresolved.length === 0
        ? ''
        : `; ${unresolved.length} workspace(s) need a local path mapping (${unresolved.slice(0, 3).map((entry) => entry.title || entry.remotePath).join(', ')})`
      const restartNote = result.restartRequired === true ? '; restart DSH to apply workspace registry changes' : ''
      const failedNote = result.failed.length > 0
        ? `; first failures: ${result.failed.slice(0, 3).map((item) => `${item.path ?? item.id ?? 'file'}: ${item.reason ?? 'failed'}`).join(' | ')}`
        : ''
      return {
        ok: true,
        summary: `Pulled: installed ${result.installed.length} files, staged ${result.staged.length} running sessions, skipped ${result.skipped.length}, failed ${result.failed.length}${mappingNote}${restartNote}${failedNote}`,
        result,
      }
    }
    if (action === 'resolve') {
      const { vault: client, stored } = await vault()
      const choice = args?.choice
      if (choice !== 'local' && choice !== 'remote') throw new InputError('choice must be either local or remote.')
      if (typeof args?.sessionId !== 'string' || args.sessionId === '') throw new InputError('resolve requires a sessionId.')
      const plan = await planSync({ vault: client, home: paths.home, profile: paths.profile, workspacePathRules: stored.workspacePathRules })
      const conflict = plan.conflicts.find((entry) => entry.id === args.sessionId)
      if (conflict === undefined) throw new InputError(`The current plan has no conflict for session ${args.sessionId}.`)
      const result = await serialize('resolve', () => resolveConflict({
        vault: client,
        home: paths.home,
        profile: paths.profile,
        conflict,
        choice,
        workspacePathRules: stored.workspacePathRules,
        deviceLabel: stored.deviceLabel,
      }))
      return { ok: true, summary: `Resolved ${result.id}: kept the ${result.kept === 'local' ? 'local' : 'remote'} copy.`, result }
    }
    if (action === 'schedule') {
      const schedule = {}
      if (typeof args?.enabled === 'boolean') schedule.enabled = args.enabled
      if (args?.kind === 'interval' || args?.kind === 'daily') schedule.kind = args.kind
      if (typeof args?.intervalMinutes === 'number') {
        const minutes = Math.round(args.intervalMinutes)
        if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) {
          throw new InputError('intervalMinutes must be between 1 and 1440.')
        }
        schedule.intervalMinutes = minutes
      }
      if (typeof args?.dailyTime === 'string') {
        if (parseClock(args.dailyTime) === undefined) throw new InputError('dailyTime must use HH:mm, for example 02:00.')
        schedule.dailyTime = args.dailyTime.trim()
      }
      if (typeof args?.timeZone === 'string') schedule.timeZone = args.timeZone.trim() || null
      if (args?.mode === 'push' || args?.mode === 'pull') schedule.mode = args.mode
      const saved = await preferences.save({ schedule })
      return {
        ok: true,
        summary: saved.schedule.enabled === true
          ? `Scheduled sync is on: ${describeSchedule(saved.schedule)}`
          : 'Scheduled sync is off.',
        schedule: saved.schedule,
      }
    }
    throw new InputError(`Unknown action: ${action}`)
  }

  /** Register the agent-facing tool: same operations, same failures. */
  ctx.inject(['tools'], (child) => {
    child.tools.register({
      name: 'sync_station',
      description: [
        'Cross-device sync for DeepSeek Harness through a private GitHub repository: sessions, workspaces, agent presets and the plugin inventory. ',
        'action=status shows local and repository state; action=plan previews session changes and workspace mapping without writing; action=push uploads; action=pull installs; action=resolve resolves one divergent session; action=schedule configures background sync. ',
        'Pushes are idempotent, pulls back up replaced files first, and sessions that are running on this device are staged rather than overwritten. ',
        'Workspace ids are aligned and workspace paths are mapped automatically for each machine; project source files are never transferred. ',
        'The repository is enforced to be private; credentials are never included unless explicitly enabled and encrypted.',
      ].join(''),
      parameters: {
        type: 'object',
        required: ['action'],
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'plan', 'push', 'pull', 'resolve', 'schedule'],
            description: 'The sync operation to perform.',
          },
          choice: {
            type: 'string',
            enum: ['local', 'remote'],
            description: 'For action=resolve: keep the local version or the repository version.',
          },
          sessionId: { type: 'string', description: 'For action=resolve: the id of the conflicting session.' },
          passphrase: { type: 'string', description: 'Passphrase for encrypting or decrypting credentials when credential sync is enabled.' },
          enabled: { type: 'boolean', description: 'For action=schedule: enable or disable background sync.' },
          kind: { type: 'string', enum: ['interval', 'daily'], description: 'For action=schedule: run on an interval or at a fixed time each day.' },
          intervalMinutes: { type: 'integer', description: 'For kind=interval: minutes between runs, at least 1.' },
          dailyTime: { type: 'string', description: 'For kind=daily: local time as HH:mm, for example 02:00.' },
          timeZone: { type: 'string', description: 'For kind=daily: an IANA time zone; leave empty to use this device time zone.' },
          mode: { type: 'string', enum: ['push', 'pull'], description: 'For action=schedule: whether each run pushes or pulls.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          required: ['ok', 'summary'],
          properties: {
            ok: { type: 'boolean' },
            summary: { type: 'string' },
          },
          additionalProperties: true,
        },
        render: (_args, value) => [{ type: 'text', text: String(value.summary ?? JSON.stringify(value)) }],
      },
      async execute(args) {
        return jsonSafe(await handleTool(args))
      },
    })
  })

  // A pull on start makes the second device feel like "logging in": the user
  // opens the app and their sessions are already there.
  ctx.inject(['webServer'], (child) => {
    child.effect(() => {
      let cancelled = false
      void (async () => {
        const stored = await preferences.load()
        if (stored.autoPullOnStart !== true) return
        if (stored.repo === '' && String(config.repo ?? '') === '') return
        if (cancelled) return
        try {
          const { vault: client } = await vault()
          const result = await serialize('auto-pull', () => pullNow({
            vault: client,
            home: paths.home,
            profile: paths.profile,
            config: { sections: stored.sections },
            liveSessionIds: liveSessionIds(ctx),
            keepBackups: stored.keepBackups,
            workspacePathRules: stored.workspacePathRules,
          }))
          await preferences.save({ lastSyncAt: new Date().toISOString(), lastDirection: 'pull' })
          logger(`Startup pull finished: installed ${result.installed.length}, staged ${result.staged.length}, failed ${result.failed.length}`)
        } catch (error) {
          logger(`Startup pull skipped: ${error?.message ?? error}`)
        }
      })()
      return () => {
        cancelled = true
      }
    })
  })

  /**
   * Optional auto-push after a finished turn. It is deliberately not exposed in
   * the panel: unattended pushes can race another device's writes. The engine
   * still honours the preference for profiles that opt in through preferences.
   */
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return
    void (async () => {
      const stored = await preferences.load()
      if (stored.autoPushOnIdle !== true) return
      await backgroundSync(stored, 'idle')
    })()
  })

  /** One background sync pass, shared by the idle hook and the timer. */
  const backgroundSync = async (stored, trigger) => {
    if (stored.repo === '' && String(config.repo ?? '') === '') return undefined
    if (busy !== null) return undefined
    if (stored.schedule?.onlyWhenIdle === true && anyAgentRunning() === true) {
      logger(`${trigger === 'timer' ? 'Scheduled' : 'Turn-end'} sync skipped: a session is running`)
      return undefined
    }
    try {
      const { vault: client } = await vault()
      if (trigger === 'timer' && stored.schedule?.mode === 'pull') {
        const pulled = await serialize('scheduled-pull', () => pullNow({
          vault: client,
          home: paths.home,
          profile: paths.profile,
          config: { sections: stored.sections },
          liveSessionIds: liveSessionIds(ctx),
          keepBackups: stored.keepBackups,
          workspacePathRules: stored.workspacePathRules,
        }))
        await preferences.save({ lastSyncAt: new Date().toISOString(), lastDirection: 'pull' })
        logger(`Scheduled pull finished: installed ${pulled.installed.length}, staged ${pulled.staged.length}, failed ${pulled.failed.length}`)
        return pulled
      }
      const result = await pushNow({
        vault: client,
        home: paths.home,
        profile: paths.profile,
        config: { sections: stored.sections },
        deviceLabel: stored.deviceLabel,
        workspacePathRules: stored.workspacePathRules,
      })
      if (result.noChanges === true) {
        await preferences.save({ lastSyncAt: new Date().toISOString(), lastDirection: 'push' })
        if ((result.warnings?.length ?? 0) > 0) {
          logger(`${trigger === 'timer' ? 'Scheduled' : 'Turn-end'} auto-push warnings: ${result.warnings.slice(0, 5).join(' | ')}`)
        }
        return result
      }
      await preferences.save({ lastSyncAt: new Date().toISOString(), lastCommit: result.commit ?? null, lastDirection: 'push' })
      const warningNote = (result.warnings?.length ?? 0) > 0
        ? `; ${result.warnings.length} file warning(s): ${result.warnings.slice(0, 5).join(' | ')}`
        : ''
      const chunkNote = (result.chunkedFiles ?? 0) > 0
        ? `; ${result.chunkedFiles} large file(s) in ${result.chunkCount} chunks`
        : ''
      logger(`${trigger === 'timer' ? 'Scheduled' : 'Turn-end'} auto-push: wrote ${result.writtenLogical?.length ?? result.written?.length ?? 0} files, ${result.verified === true ? 'remote verified' : 'not verified'}${chunkNote}${warningNote}`)
      return result
    } catch (error) {
      logger(`${trigger === 'timer' ? 'Scheduled' : 'Turn-end'} auto-sync skipped: ${error?.message ?? error}`)
      return undefined
    }
  }

  /** Whether any live Agent is mid-turn right now. */
  const anyAgentRunning = () => {
    try {
      const agents = ctx.get('agents')
      for (const agent of agents?.list?.() ?? []) {
        if (agent?.status === 'running') return true
      }
    } catch {
      // No agent registry: nothing can be running from this plugin's viewpoint.
    }
    return false
  }

  // Scheduled background sync. It deliberately does not use the Host schedule
  // service: that service wakes an Agent, which would spend model tokens on a
  // maintenance task. A plugin timer touches only GitHub.
  // DSH 0.4 moved the official Timer service key from `timer` to `std:timer`.
  // Injecting the old key leaves this block pending and its scheduled sync
  // never arms. The helper methods on `ctx` require the new key as well.
  ctx.inject(['std:timer'], (child) => {
    child.effect(() => {
      let timer = undefined
      let disposed = false

      const clear = () => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
      }

      const arm = async () => {
        clear()
        if (disposed) return
        const stored = await preferences.load()
        if (stored.schedule?.enabled !== true) return
        if (stored.repo === '' && String(config.repo ?? '') === '') return

        const scheduleNext = async () => {
          if (disposed) return
          const current = await preferences.load()
          if (current.schedule?.enabled !== true) return
          const plan = nextRun(current.schedule, new Date())
          if (plan.missed === true) {
            logger(`Catching up a missed scheduled sync (was due ${plan.at?.toISOString() ?? '—'})`)
            await backgroundSync(current, 'timer')
            if (disposed) return
            const follow = nextRun(current.schedule, new Date())
            timer = setTimeout(scheduleNext, follow.delayMs)
            timer?.unref?.()
            return
          }
          timer = setTimeout(async () => {
            if (disposed) return
            const latest = await preferences.load()
            if (latest.schedule?.enabled === true) await backgroundSync(latest, 'timer')
            await scheduleNext()
          }, plan.delayMs)
          timer?.unref?.()
        }

        await scheduleNext()
        logger(`Scheduled sync armed: ${describeSchedule(stored.schedule)}`)
      }

      void arm()
      const stop = preferences.subscribe?.(() => {
        void arm()
      })
      return () => {
        disposed = true
        clear()
        stop?.()
      }
    })
  })

  logger(`Ready; DSH_HOME=${paths.home}, backups ${paths.backupsDir}`)
}

/** One JSON response for every route, with the failure class preserved. */
async function respond(req, res, handler, method) {
  try {
    if (req.method !== method && !(method === 'GET' && req.method === 'POST')) {
      res.writeHead(405, { Allow: method, 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: `Only ${method} is accepted.` }))
      return
    }
    const body = method === 'GET' ? {} : await readJsonBody(req)
    const value = await handler(body)
    json(res, 200, value)
  } catch (error) {
    const candidate = Number.isInteger(error?.status) ? error.status : 500
    const status = candidate >= 400 && candidate <= 599 ? candidate : 500
    const payload = { ok: false, error: error?.message ?? String(error) }
    if (typeof error?.code === 'string' && error.code !== '') payload.code = error.code
    if (Array.isArray(error?.details)) payload.details = error.details
    json(res, status, payload)
  }
}

function json(res, status, value) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(value))
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new InputError('The request body is too large.', 413)
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InputError('The request body must be a JSON object.')
    return body
  } catch (error) {
    if (error instanceof InputError) throw error
    throw new InputError('The request body is not valid JSON.')
  }
}

function createLogger() {
  const prefix = '[dsh-github-sync]'
  return (line) => {
    try {
      console.log(`${prefix} ${line}`)
    } catch {
      // A closed stdout must not break the plugin.
    }
  }
}

/** Exported for tests and for the browser panel. */
export const meta = { name, route: ROUTE }
