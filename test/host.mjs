/**
 * Host-route and tool harness for DSH GitHub Sync.
 *
 * Runs the real Host plugin against a throwaway DSH home, fake DSH services and
 * a fake GitHub REST API. No network, no real credential, and no write outside
 * the temporary directory.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PACKAGE_VERSION = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version

const home = await mkdtemp(join(tmpdir(), 'dsh-github-sync-host-'))
await mkdir(join(home, 'storages'), { recursive: true })
await mkdir(join(home, 'sessions'), { recursive: true })
await mkdir(join(home, 'empty-bin'), { recursive: true })

const savedEnv = {}
for (const key of ['DSH_HOME', 'DSH_PROFILE', 'PATH', 'GITHUB_TOKEN', 'GH_TOKEN']) {
  savedEnv[key] = process.env[key]
}
process.env.DSH_HOME = home
process.env.DSH_PROFILE = 'desktop'
// Keep the optional `gh auth token` fallback from reaching a real CLI login.
process.env.PATH = join(home, 'empty-bin')
delete process.env.GITHUB_TOKEN
delete process.env.GH_TOKEN

const state = { privateRepository: true, releaseVersion: PACKAGE_VERSION }

/** A tiny real Response-based fake for the GitHub endpoints the test exercises. */
globalThis.fetch = async (url, init = {}) => {
  const parsed = new URL(String(url))
  const headers = init.headers ?? {}
  const authorization = headers.Authorization ?? headers.authorization ?? ''
  const json = (status, body, extra = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...extra },
    })
  if (parsed.hostname === 'api.github.com' && parsed.pathname === '/repos/mosimos906/DeepSeekHarnessSyncOnGithub/releases/latest') {
    const version = state.releaseVersion
    return json(200, {
      tag_name: `v${version}`,
      html_url: `https://github.com/mosimos906/DeepSeekHarnessSyncOnGithub/releases/tag/v${version}`,
      published_at: '2026-12-20T10:00:00Z',
      assets: [
        {
          name: `dsh-github-sync-${version}.tgz`,
          browser_download_url: `https://github.com/mosimos906/DeepSeekHarnessSyncOnGithub/releases/download/v${version}/dsh-github-sync-${version}.tgz`,
          size: 128000,
        },
      ],
    })
  }
  if (!String(authorization).startsWith('Bearer ')) return json(401, { message: 'Requires authentication' })
  if (parsed.pathname === '/user') return json(200, { login: 'alice', name: 'Alice Example' })
  if (parsed.pathname === '/repos/alice/vault') {
    return json(200, {
      full_name: 'alice/vault',
      private: state.privateRepository,
      default_branch: 'main',
      permissions: { push: true },
      html_url: 'https://github.com/alice/vault',
    })
  }
  if (parsed.pathname === '/repos/alice/vault/git/ref/heads/main') {
    return json(404, { message: 'Not Found' })
  }
  return json(404, { message: `Unhandled fake URL: ${parsed.pathname}` })
}

const { apply } = await import('../index.js')

const routes = new Map()
const credentials = new Map()
const cleanups = []
const injectDeps = []
let tool

const pluginManagerState = {
  bundle: {
    name: 'dsh-github-sync',
    version: PACKAGE_VERSION,
    source: 'link:E:/plugins/dsh-github-sync',
    update: undefined,
    enabled: true,
    installed: true,
  },
  installs: [],
  removals: [],
  installed: true,
  hmrAlreadyInstalled: false,
  failTargetInstall: false,
}

const pluginManagerService = {
  async listBundles(options) {
    if (Array.isArray(options?.names) && !options.names.includes('dsh-github-sync')) return []
    return [{ ...pluginManagerState.bundle }]
  },
  async installBundle(spec, options) {
    pluginManagerState.installs.push({ spec, options })
    if (pluginManagerState.hmrAlreadyInstalled && pluginManagerState.installed) {
      return {
        changed: false,
        application: 'failed',
        stage: 'install',
        target: 'dsh-github-sync',
        error: { code: 'already-installed', diagnostic: 'dsh-github-sync is already installed.' },
      }
    }
    if (pluginManagerState.failTargetInstall && pluginManagerState.installed === false) {
      pluginManagerState.failTargetInstall = false
      return {
        changed: false,
        application: 'failed',
        stage: 'install',
        target: 'dsh-github-sync',
        error: { code: 'operation-error', diagnostic: 'simulated target installation failure' },
      }
    }
    pluginManagerState.installed = true
    return {
      changed: true,
      application: 'applied',
      stage: 'enable',
      target: 'dsh-github-sync',
      bundle: 'dsh-github-sync',
      version: options?.expected?.version,
      warnings: [],
    }
  },
  async removeBundle(name) {
    pluginManagerState.removals.push(name)
    pluginManagerState.installed = false
    return {
      changed: true,
      application: 'applied',
      stage: 'remove',
      target: name,
      warnings: [],
    }
  },
}

const credentialsService = {
  async resolve(ref) {
    const value = credentials.get(ref)
    return value === undefined ? undefined : { value, source: 'credentials' }
  },
  async set(ref, value) {
    credentials.set(ref, value)
  },
  async unset(ref) {
    credentials.delete(ref)
  },
}

const ctx = {
  get(service) {
    switch (service) {
      case 'credentials':
        return credentialsService
      case 'agents':
        return { list: () => [] }
      case 'sessions':
        return { list: () => [] }
      case 'pluginManager':
        return pluginManagerService
      default:
        return undefined
    }
  },
  inject(deps, callback) {
    injectDeps.push([...deps])
    callback(ctx)
  },
  effect(fn) {
    const dispose = fn()
    if (typeof dispose === 'function') cleanups.push(dispose)
    return () => {}
  },
  on() {
    return () => {}
  },
  tools: {
    register(definition) {
      tool = definition
    },
  },
  webServer: {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  },
}

apply(ctx, {})

function makeRequest(method, body, headers = {}) {
  const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  return {
    method,
    headers: {
      host: '127.0.0.1:6799',
      origin: 'http://127.0.0.1:6799',
      'sec-fetch-site': 'same-origin',
      ...headers,
    },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      for (const chunk of payload) yield chunk
    },
  }
}

function invoke(suffix, options = {}) {
  const { method, body, headers } = options
  const route = routes.get(`/plugins/dsh-github-sync${suffix}`)
  assert.ok(route, `route ${suffix} exists`)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${suffix}`)), 5000)
    const chunks = []
    let status = 500
    let responseHeaders = {}
    const res = {
      writeHead(code, values) {
        status = code
        responseHeaders = values ?? {}
      },
      end(chunk) {
        clearTimeout(timer)
        if (chunk !== undefined) chunks.push(Buffer.from(String(chunk)))
        const text = Buffer.concat(chunks).toString('utf8')
        let json = undefined
        if (text !== '') {
          try {
            json = JSON.parse(text)
          } catch {
            // Keep the raw text for assertions.
          }
        }
        resolve({ status, headers: responseHeaders, text, json })
      },
    }
    route.handler(makeRequest(method ?? 'POST', body, headers), res)
  })
}

async function waitForPluginUpdate(timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const response = await invoke('/plugin/update-status', { method: 'GET' })
    const value = response.json?.state
    if (response.status === 200 && value !== null && value !== undefined && value.status !== 'running') return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('The plugin update did not settle.')
}

const results = []
async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`  ✓ ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`  ✗ ${name}\n      ${error?.stack ?? error}`)
  }
}

await check('registers the complete route table and the sync_station tool', async () => {
  assert.equal(routes.size, 19)
  assert.ok(routes.has('/plugins/dsh-github-sync/status'))
  assert.ok(routes.has('/plugins/dsh-github-sync/token'))
  assert.ok(routes.has('/plugins/dsh-github-sync/create-repo'))
  assert.ok(routes.has('/plugins/dsh-github-sync/workspace-mapping'))
  assert.ok(routes.has('/plugins/dsh-github-sync/plugin/update-check'))
  assert.ok(routes.has('/plugins/dsh-github-sync/plugin/update'))
  assert.ok(routes.has('/plugins/dsh-github-sync/plugin/update-status'))
  assert.equal(tool.name, 'sync_station')
  assert.deepEqual(tool.parameters.required, ['action'])
})

await check('injects the DSH 0.4 std:timer service key', async () => {
  assert.ok(injectDeps.some((deps) => deps.includes('std:timer')), JSON.stringify(injectDeps))
  assert.equal(injectDeps.some((deps) => deps.includes('timer')), false, 'the pre-0.4 timer key is never injected')
})

await check('starts without a repository or a credential', async () => {
  const response = await invoke('/status', { method: 'GET' })
  assert.equal(response.status, 200)
  assert.equal(response.json.ok, true)
  assert.equal(response.json.remote.exists, null)
  assert.equal(response.json.credential.present, false)
  assert.equal(response.json.preferences.repo, '')
  assert.equal(response.json.preferences.schedule.timeZone, null)
  assert.equal(response.json.version, PACKAGE_VERSION)
})

await check('normalizes a copied GitHub URL and persists switches', async () => {
  const response = await invoke('/preferences', {
    body: {
      preferences: {
        repo: 'https://github.com/alice/vault.git/',
        branch: 'main',
        sections: { sessions: true, workspaces: true },
        schedule: { enabled: false, kind: 'daily', dailyTime: '02:00', timeZone: '' },
      },
    },
  })
  assert.equal(response.status, 200)
  assert.equal(response.json.preferences.repo, 'alice/vault')
  assert.equal(response.json.preferences.sections.sessions, true)
  assert.equal(response.json.preferences.sections.credentials, false)
  assert.equal(response.json.preferences.schedule.timeZone, null)
})

await check('rejects invalid schedule values and unknown sections', async () => {
  const badTime = await invoke('/preferences', {
    body: { preferences: { schedule: { dailyTime: '25:00' } } },
  })
  assert.equal(badTime.status, 400)
  assert.match(badTime.json.error, /HH:mm/)
  const badSection = await invoke('/preferences', {
    body: { preferences: { sections: { notASection: true } } },
  })
  assert.equal(badSection.status, 400)
  assert.match(badSection.json.error, /Unknown sync section/)
})

await check('refuses remote operations before any token exists', async () => {
  const plan = await invoke('/plan', { body: {} })
  assert.equal(plan.status, 400)
  assert.match(plan.json.error, /No GitHub token was found/)
  assert.equal(plan.json.code, 'no-github-token')
})

await check('accepts and stores a pasted PAT after validating it with GitHub', async () => {
  const token = 'github_pat_test_only_value'
  const response = await invoke('/token', { body: { token } })
  assert.equal(response.status, 200)
  assert.equal(response.json.ok, true)
  assert.equal(response.json.account.login, 'alice')
  assert.equal(response.json.account.tokenKind, 'fine-grained-pat')
  assert.equal(response.json.github.authKind, 'token')
  assert.equal(credentials.get('GITHUB_TOKEN'), token)
  assert.ok(!response.text.includes(token), 'the token is never echoed back')
})

await check('reports the repository as connected once a token can read it', async () => {
  const response = await invoke('/status', { method: 'GET' })
  assert.equal(response.status, 200)
  assert.equal(response.json.remote.exists, true)
  assert.equal(response.json.remote.private, true)
  assert.equal(response.json.remote.manifest, null)
  assert.equal(response.json.credential.present, true)
  assert.equal(response.json.credential.source, 'credential:GITHUB_TOKEN')
})

await check('an incomplete push returns structured details and does not advance lastSyncAt', async () => {
  const before = await invoke('/status', { method: 'GET' })
  const originalSections = before.json.preferences.sections
  try {
    const configured = await invoke('/preferences', {
      body: {
        preferences: {
          sections: {
            sessions: false,
            workspaces: false,
            presets: false,
            plugins: false,
            prompt: true,
            credentials: false,
            attachments: false,
          },
        },
      },
    })
    assert.equal(configured.status, 200)
    const pushed = await invoke('/push', { body: {} })
    assert.equal(pushed.status, 422)
    assert.equal(pushed.json.code, 'push-incomplete')
    assert.match(pushed.json.error, /selected item/)
    assert.ok(Array.isArray(pushed.json.details))
    assert.ok(pushed.json.details.some((item) => item.includes('prompt-inject.md was not found')))
    const after = await invoke('/status', { method: 'GET' })
    assert.equal(after.json.preferences.lastSyncAt, before.json.preferences.lastSyncAt)
  } finally {
    await invoke('/preferences', { body: { preferences: { sections: originalSections } } })
  }
})

await check('shows the plugin version and serves the workspace mapping feed', async () => {
  const status = await invoke('/status', { method: 'GET' })
  assert.equal(status.json.version, PACKAGE_VERSION)
  const mapping = await invoke('/workspace-mapping', { method: 'GET' })
  assert.equal(mapping.status, 200)
  assert.equal(mapping.json.ok, true)
  assert.deepEqual(mapping.json.workspaces, [])
  assert.equal(mapping.json.catalogPath, 'storages/workspace-catalog.json')
})

await check('checks the public release and refuses local self-update', async () => {
  const fresh = await invoke('/plugin/update-check', { body: { refresh: true } })
  assert.equal(fresh.status, 200)
  assert.equal(fresh.json.currentVersion, PACKAGE_VERSION)
  assert.equal(fresh.json.latest.version, PACKAGE_VERSION)
  assert.equal(fresh.json.updateAvailable, false)
  assert.equal(fresh.json.updateMode, 'local')
  assert.equal(fresh.json.canUpdate, false)

  state.releaseVersion = '9.9.9'
  const available = await invoke('/plugin/update-check', { body: { refresh: true } })
  assert.equal(available.json.updateAvailable, true)
  assert.equal(available.json.canUpdate, false)
  assert.equal(available.json.updateReason, 'local-install')
  assert.equal(available.json.latest.assetUrl.endsWith('dsh-github-sync-9.9.9.tgz'), true)

  const refused = await invoke('/plugin/update', { body: {} })
  assert.equal(refused.status, 400)
  assert.equal(refused.json.code, 'plugin-update-unavailable')
  assert.equal(pluginManagerState.installs.length, 0)
})

await check('updates a release-tarball installation through the plugin manager', async () => {
  pluginManagerState.bundle.source = 'https://github.com/mosimos906/DeepSeekHarnessSyncOnGithub/releases/download/v1.2.0/dsh-github-sync-1.2.0.tgz'
  const available = await invoke('/plugin/update-check', { body: { refresh: true } })
  assert.equal(available.json.canUpdate, true)
  assert.equal(available.json.updateMode, 'tarball')

  const started = await invoke('/plugin/update', { body: {} })
  assert.equal(started.status, 200)
  assert.equal(started.json.started, true)
  const final = await waitForPluginUpdate()
  assert.equal(final.status, 'applied')
  assert.equal(final.targetVersion, '9.9.9')
  assert.equal(pluginManagerState.installs.length, 1)
  assert.equal(pluginManagerState.installs[0].spec.endsWith('dsh-github-sync-9.9.9.tgz'), true)
  assert.deepEqual(pluginManagerState.installs[0].options.expected, {
    name: 'dsh-github-sync',
    version: '9.9.9',
  })

  state.releaseVersion = PACKAGE_VERSION
  pluginManagerState.bundle.source = 'link:E:/plugins/dsh-github-sync'
})

await check('updates a tarball installation when HMR refuses an in-place install', async () => {
  const previousSource = 'https://github.com/mosimos906/DeepSeekHarnessSyncOnGithub/releases/download/v1.2.0/dsh-github-sync-1.2.0.tgz'
  state.releaseVersion = '9.9.9'
  pluginManagerState.bundle.source = previousSource
  pluginManagerState.installed = true
  pluginManagerState.hmrAlreadyInstalled = true
  pluginManagerState.failTargetInstall = false
  pluginManagerState.installs.length = 0
  pluginManagerState.removals.length = 0

  const started = await invoke('/plugin/update', { body: {} })
  assert.equal(started.status, 200)
  const final = await waitForPluginUpdate()
  assert.equal(final.status, 'applied')
  assert.deepEqual(pluginManagerState.removals, ['dsh-github-sync'])
  assert.equal(pluginManagerState.installs.length, 2)
  assert.equal(pluginManagerState.installs.every((entry) => entry.spec.endsWith('dsh-github-sync-9.9.9.tgz')), true)
  assert.equal(pluginManagerState.installed, true)

  state.releaseVersion = PACKAGE_VERSION
  pluginManagerState.bundle.source = 'link:E:/plugins/dsh-github-sync'
  pluginManagerState.hmrAlreadyInstalled = false
})

await check('restores the previous tarball when the replacement fails', async () => {
  const previousSource = 'https://github.com/mosimos906/DeepSeekHarnessSyncOnGithub/releases/download/v1.2.0/dsh-github-sync-1.2.0.tgz'
  state.releaseVersion = '9.9.9'
  pluginManagerState.bundle.source = previousSource
  pluginManagerState.installed = true
  pluginManagerState.hmrAlreadyInstalled = true
  pluginManagerState.failTargetInstall = true
  pluginManagerState.installs.length = 0
  pluginManagerState.removals.length = 0

  const started = await invoke('/plugin/update', { body: {} })
  assert.equal(started.status, 200)
  const final = await waitForPluginUpdate()
  assert.equal(final.status, 'failed')
  assert.match(final.error, /simulated target installation failure/)
  assert.deepEqual(pluginManagerState.removals, ['dsh-github-sync'])
  assert.equal(pluginManagerState.installs.length, 3)
  assert.equal(pluginManagerState.installs[2].spec, previousSource)
  assert.equal(pluginManagerState.installed, true)

  state.releaseVersion = PACKAGE_VERSION
  pluginManagerState.bundle.source = 'link:E:/plugins/dsh-github-sync'
  pluginManagerState.hmrAlreadyInstalled = false
  pluginManagerState.failTargetInstall = false
})

await check('tool status returns lossless JSON and a readable summary', async () => {
  const value = await tool.execute({ action: 'status' })
  assert.equal(value.ok, true)
  assert.match(value.summary, /Local sessions:/)
  assert.match(value.summary, /Repository: connected/)
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value)
})

await check('a private repository can be previewed even when the branch is empty', async () => {
  const response = await invoke('/plan', { body: {} })
  assert.equal(response.status, 200)
  assert.equal(response.json.ok, true)
  assert.equal(response.json.plan.counts.conflicts, 0)
})

await check('public repositories are reported but never written to', async () => {
  state.privateRepository = false
  const plan = await invoke('/plan', { body: {} })
  assert.equal(plan.status, 400)
  assert.match(plan.json.error, /only writes to private repositories/)
  await assert.rejects(
    tool.execute({ action: 'plan' }),
    /only writes to private repositories/,
  )
  const status = await invoke('/status', { method: 'GET' })
  assert.equal(status.status, 200)
  assert.equal(status.json.remote.private, false)
  state.privateRepository = true
})

await check('creating an existing private repository does not write anything', async () => {
  const response = await invoke('/create-repo', { body: {} })
  assert.equal(response.status, 200)
  assert.equal(response.json.result.created, false)
  assert.equal(response.json.result.seeded, false)
})

await check('schedule changes made through the tool stay JSON-safe', async () => {
  const value = await tool.execute({
    action: 'schedule',
    enabled: true,
    kind: 'daily',
    dailyTime: '03:30',
    timeZone: 'Asia/Tehran',
    mode: 'push',
  })
  assert.equal(value.ok, true)
  assert.equal(value.schedule.enabled, true)
  assert.equal(value.schedule.dailyTime, '03:30')
  assert.equal(value.schedule.timeZone, 'Asia/Tehran')
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value)
})

await check('workspace path rules are validated and persisted', async () => {
  const saved = await invoke('/preferences', {
    body: { preferences: { workspacePathRules: [{ from: 'C:/Users/Alice/Projects', to: 'D:/Work' }] } },
  })
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.json.preferences.workspacePathRules, [
    { from: 'C:/Users/Alice/Projects', to: 'D:/Work', manual: true },
  ])
  const rejected = await invoke('/preferences', {
    body: { preferences: { workspacePathRules: [{ from: '', to: 'D:/Work' }] } },
  })
  assert.equal(rejected.status, 400)
  assert.match(rejected.json.error, /non-empty from and to/)
})

await check('every browser route delegates admission to the WebServer required policy', async () => {
  assert.ok(routes.size > 0)
  for (const [routePath, route] of routes) {
    assert.equal(route.auth, 'required', `${routePath} must require an admitted Peer`)
  }
})

await check('removing the saved token clears the DSH credential', async () => {
  const response = await invoke('/login/signout', { body: {} })
  assert.equal(response.status, 200)
  assert.equal(credentials.has('GITHUB_TOKEN'), false)
  const status = await invoke('/status', { method: 'GET' })
  assert.equal(status.json.credential.present, false)
})

await check('backups are listed without their metadata sidecars', async () => {
  const response = await invoke('/backups', { method: 'GET' })
  assert.equal(response.status, 200)
  assert.equal(response.json.ok, true)
  assert.ok(Array.isArray(response.json.backups))
})

for (const cleanup of cleanups.reverse()) {
  try {
    cleanup()
  } catch {
    // Best-effort cleanup for a throwaway test home.
  }
}

await check('route registrations are disposed for a clean plugin reload', async () => {
  assert.deepEqual([...routes.keys()], [], 'the plugin leaves no route behind after unload')
})

await rm(home, { recursive: true, force: true })
for (const [key, value] of Object.entries(savedEnv)) {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

const failed = results.filter((entry) => entry.ok === false)
console.log(`\n${results.length - failed.length}/${results.length} host checks passed`)
if (failed.length > 0) process.exitCode = 1
