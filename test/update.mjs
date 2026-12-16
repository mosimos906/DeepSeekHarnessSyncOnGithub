/**
 * Version comparison and release metadata for the plugin's own update card.
 * These checks are offline and do not need a GitHub token.
 *
 *   node test/update.mjs
 */

import assert from 'node:assert/strict'

import {
  PLUGIN_REPOSITORY,
  comparePluginVersions,
  fetchLatestPluginRelease,
  isNewerPluginVersion,
  normalizePluginRelease,
  parsePluginVersion,
  resolvePluginUpdateMode,
} from '../lib/plugin-update.js'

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

await check('version comparison follows SemVer ordering', async () => {
  assert.deepEqual(parsePluginVersion('v1.2.3-rc.1+build.5'), {
    major: 1,
    minor: 2,
    patch: 3,
    prerelease: ['rc', '1'],
  })
  assert.equal(comparePluginVersions('1.2.0', '1.1.9'), 1)
  assert.equal(comparePluginVersions('1.10.0', '1.9.9'), 1)
  assert.equal(comparePluginVersions('1.2.0', '1.2.0'), 0)
  assert.equal(comparePluginVersions('1.2.0-rc.1', '1.2.0'), -1)
  assert.equal(comparePluginVersions('1.2.0-rc.2', '1.2.0-rc.10'), -1)
  assert.equal(comparePluginVersions('not-a-version', '1.0.0'), undefined)
  assert.equal(isNewerPluginVersion('1.3.0', '1.2.0'), true)
  assert.equal(isNewerPluginVersion('1.2.0', '1.2.0'), false)
  assert.equal(isNewerPluginVersion('garbage', '1.2.0'), false)
})

await check('a release payload yields the version, page and exact tarball asset', async () => {
  const assetUrl = `https://github.com/${PLUGIN_REPOSITORY}/releases/download/v1.3.0/dsh-github-sync-1.3.0.tgz`
  const release = normalizePluginRelease({
    tag_name: 'v1.3.0',
    html_url: `https://github.com/${PLUGIN_REPOSITORY}/releases/tag/v1.3.0`,
    published_at: '2026-12-20T10:00:00Z',
    assets: [
      { name: 'other.tgz', browser_download_url: 'https://example.invalid/other.tgz', size: 1 },
      { name: 'dsh-github-sync-1.3.0.tgz', browser_download_url: assetUrl, size: 128000 },
    ],
  })
  assert.equal(release.version, '1.3.0')
  assert.equal(release.tag, 'v1.3.0')
  assert.equal(release.assetUrl, assetUrl)
  assert.equal(release.assetName, 'dsh-github-sync-1.3.0.tgz')
  assert.equal(release.assetSize, 128000)

  const noAsset = normalizePluginRelease({ tag_name: 'v1.3.1', assets: [] })
  assert.equal(noAsset.version, '1.3.1')
  assert.equal(noAsset.assetUrl, null)
  assert.throws(() => normalizePluginRelease({ tag_name: 'release-latest' }), /recognizable version/)
})

await check('installed source selects the matching update mechanism', async () => {
  assert.deepEqual(resolvePluginUpdateMode(undefined), {
    mode: 'unavailable',
    supported: false,
    reason: 'bundle-not-found',
  })
  assert.equal(resolvePluginUpdateMode({ update: 'registry' }).mode, 'registry')
  assert.equal(resolvePluginUpdateMode({ update: 'git' }).mode, 'git')
  assert.deepEqual(resolvePluginUpdateMode({ source: 'link:E:/plugins/sync' }), {
    mode: 'local',
    supported: false,
    reason: 'local-install',
  })
  assert.deepEqual(resolvePluginUpdateMode({ source: 'file:E:/plugins/sync' }), {
    mode: 'local',
    supported: false,
    reason: 'local-install',
  })
  assert.equal(resolvePluginUpdateMode({ source: 'https://github.com/owner/repo/releases/download/v1.0.0/p.tgz' }).mode, 'tarball')
  assert.equal(resolvePluginUpdateMode({ source: 'github:owner/repo' }).mode, 'tarball')
})

await check('the public release request carries no sync token', async () => {
  let seen
  const payload = normalizePluginRelease({
    tag_name: 'v1.4.0',
    html_url: `https://github.com/${PLUGIN_REPOSITORY}/releases/tag/v1.4.0`,
    assets: [{ name: 'dsh-github-sync-1.4.0.tgz', browser_download_url: 'https://download.invalid/plugin.tgz', size: 1 }],
  })
  const release = await fetchLatestPluginRelease({
    fetchImpl: async (url, init) => {
      seen = { url: String(url), headers: init.headers }
      return new Response(JSON.stringify({
        tag_name: 'v1.4.0',
        html_url: `https://github.com/${PLUGIN_REPOSITORY}/releases/tag/v1.4.0`,
        assets: [{ name: 'dsh-github-sync-1.4.0.tgz', browser_download_url: 'https://download.invalid/plugin.tgz', size: 1 }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  assert.equal(release.version, payload.version)
  assert.equal(release.assetUrl, payload.assetUrl)
  assert.equal(seen.url, `https://api.github.com/repos/${PLUGIN_REPOSITORY}/releases/latest`)
  assert.equal(seen.headers.authorization, undefined)
  assert.equal(seen.headers.Authorization, undefined)
  assert.equal(seen.headers['User-Agent'], 'dsh-github-sync')
})

const failed = results.filter((entry) => entry.ok === false)
console.log(`\n${results.length - failed.length}/${results.length} update checks passed`)
if (failed.length > 0) process.exitCode = 1
