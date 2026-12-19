/**
 * Transport checks for large/blob writes on an unstable connection:
 * retrying network and throttling failures, validating the commit tree before
 * moving the branch, and refusing to trust a remote tree that omitted a file.
 */

import assert from 'node:assert/strict'
import { GitHubVault } from '../lib/github.js'
import { gitBlobId } from '../lib/util.js'

const originalFetch = globalThis.fetch

function makeResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/**
 * A small stateful Git Data API. `state.trees` maps tree ids to flat path maps;
 * commit/ref updates become visible to the verification reads that follow.
 */
function createServer(overrides = {}) {
  const state = {
    head: 'commit-1',
    commits: new Map([['commit-1', { tree: 'tree-1', parents: [] }]]),
    trees: new Map([['tree-1', new Map()]]),
    blobs: new Map(),
    nextTree: 1,
    nextCommit: 1,
    blobAttempts: 0,
    blobFailures: 0,
    blobFailureStatus: 401,
    networkFailures: 0,
    dropTreePaths: [],
    patches: 0,
    truncateRecursive: false,
    ...overrides,
  }
  const fetch = async (url, init = {}) => {
    const parsed = new URL(String(url))
    const path = parsed.pathname
    const method = init.method ?? 'GET'
    const authorization = init.headers?.Authorization ?? ''
    if (authorization !== 'Bearer test-token') return makeResponse(401, { message: 'Bad credentials' })

    if (method === 'GET' && path === '/repos/o/r') {
      return makeResponse(200, { full_name: 'o/r', private: true, permissions: { push: true } })
    }
    if (method === 'GET' && path === '/repos/o/r/git/ref/heads/main') {
      return makeResponse(200, { object: { sha: state.head } })
    }
    const commitMatch = /^\/repos\/o\/r\/git\/commits\/([^/]+)$/.exec(path)
    if (method === 'GET' && commitMatch !== null) {
      const commit = state.commits.get(commitMatch[1])
      if (commit === undefined) return makeResponse(404, { message: 'No such commit' })
      return makeResponse(200, { sha: commitMatch[1], tree: { sha: commit.tree }, parents: commit.parents })
    }
    const treeMatch = /^\/repos\/o\/r\/git\/trees\/([^/]+)$/.exec(path)
    if (method === 'GET' && treeMatch !== null) {
      const tree = state.trees.get(treeMatch[1])
      if (tree === undefined) return makeResponse(404, { message: 'No such tree' })
      const entries = [...tree.entries()].map(([entryPath, sha]) => ({
        path: entryPath,
        mode: '100644',
        type: 'blob',
        sha,
      }))
      const recursive = parsed.searchParams.get('recursive') === '1'
      return makeResponse(200, {
        sha: treeMatch[1],
        tree: entries,
        truncated: recursive && state.truncateRecursive,
      })
    }
    if (method === 'GET' && /^\/repos\/o\/r\/git\/blobs\/[^/]+$/.test(path)) {
      const sha = path.slice(path.lastIndexOf('/') + 1)
      const bytes = state.blobs.get(sha)
      if (bytes === undefined) return makeResponse(404, { message: 'No such blob' })
      return new Response(bytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
    }
    if (method === 'POST' && path === '/repos/o/r/git/blobs') {
      state.blobAttempts += 1
      if (state.networkFailures > 0) {
        state.networkFailures -= 1
        throw new TypeError('simulated network failure')
      }
      if (state.blobFailures > 0) {
        state.blobFailures -= 1
        return makeResponse(state.blobFailureStatus, {
          message: state.blobFailureStatus === 400 ? 'Bad Request' : 'Bad credentials',
        })
      }
      const body = JSON.parse(String(init.body))
      const bytes = Buffer.from(body.content, 'base64')
      const sha = gitBlobId(bytes)
      state.blobs.set(sha, bytes)
      return makeResponse(201, { sha })
    }
    if (method === 'POST' && path === '/repos/o/r/git/trees') {
      const body = JSON.parse(String(init.body))
      const tree = new Map(body.base_tree === undefined ? [] : state.trees.get(body.base_tree) ?? [])
      for (const entry of body.tree ?? []) {
        if (state.dropTreePaths.includes(entry.path)) continue
        if (entry.sha === null) tree.delete(entry.path)
        else tree.set(entry.path, entry.sha)
      }
      const sha = `tree-${++state.nextTree}`
      state.trees.set(sha, tree)
      return makeResponse(201, { sha })
    }
    if (method === 'POST' && path === '/repos/o/r/git/commits') {
      const body = JSON.parse(String(init.body))
      const sha = `commit-${++state.nextCommit}`
      state.commits.set(sha, { tree: body.tree, parents: body.parents ?? [] })
      return makeResponse(201, { sha, tree: { sha: body.tree }, parents: body.parents ?? [] })
    }
    if (method === 'PATCH' && path === '/repos/o/r/git/refs/heads/main') {
      const body = JSON.parse(String(init.body))
      state.head = body.sha
      state.patches += 1
      return makeResponse(200, {})
    }
    if (method === 'POST' && path === '/repos/o/r/git/refs') {
      const body = JSON.parse(String(init.body))
      state.head = body.sha
      return makeResponse(201, { ref: body.ref, object: { sha: body.sha } })
    }
    return makeResponse(404, { message: `Unhandled fake URL: ${method} ${path}` })
  }
  return { fetch, state }
}

try {
  {
    const { fetch: serverFetch, state } = createServer({ blobFailures: 2 })
    globalThis.fetch = serverFetch
    const vault = new GitHubVault({ token: 'test-token', repo: 'o/r' })
    const result = await vault.pushFiles(new Map([['large.bin', Buffer.from('synthetic')]]), 'test push', {
      blobRetryDelays: [0, 0],
    })
    assert.equal(state.blobAttempts, 3, 'the throttled blob should be retried until accepted')
    assert.deepEqual(result.written, ['large.bin'])
    assert.equal(result.commit, 'commit-2')
    assert.equal(result.verified, true)
    assert.equal(state.patches, 1)
  }
  {
    const { fetch: serverFetch, state } = createServer({ blobFailures: 2, blobFailureStatus: 400 })
    globalThis.fetch = serverFetch
    const vault = new GitHubVault({ token: 'test-token', repo: 'o/r' })
    const result = await vault.pushFiles(new Map([['large.bin', Buffer.from('synthetic')]]), 'test push', {
      blobRetryDelays: [0, 0],
    })
    assert.equal(state.blobAttempts, 3, 'a throttled 400 blob write should be retried until accepted')
    assert.deepEqual(result.written, ['large.bin'])
    assert.equal(result.commit, 'commit-2')
  }
  {
    const { fetch: serverFetch, state } = createServer({ networkFailures: 2 })
    globalThis.fetch = serverFetch
    const vault = new GitHubVault({ token: 'test-token', repo: 'o/r' })
    const result = await vault.pushFiles(new Map([['large.bin', Buffer.from('synthetic')]]), 'test push', {
      blobRetryDelays: [0, 0],
    })
    assert.equal(state.blobAttempts, 3, 'a transport failure should retry the same blob')
    assert.equal(result.verified, true)
  }
  {
    const { fetch: serverFetch, state } = createServer({ dropTreePaths: ['large.bin'] })
    globalThis.fetch = serverFetch
    const vault = new GitHubVault({ token: 'test-token', repo: 'o/r' })
    await assert.rejects(
      () => vault.pushFiles(new Map([['large.bin', Buffer.from('synthetic')]]), 'test push', {
        blobRetryDelays: [0, 0],
      }),
      (error) => error.status === 502 && /Remote verification failed/.test(error.message),
    )
    assert.equal(state.patches, 0, 'the branch must not move to a tree missing the file')
    assert.equal(state.head, 'commit-1')
  }
  {
    const { fetch: serverFetch, state } = createServer({ truncateRecursive: true })
    globalThis.fetch = serverFetch
    const vault = new GitHubVault({ token: 'test-token', repo: 'o/r' })
    const result = await vault.pushFiles(new Map([['large.bin', Buffer.from('synthetic')]]), 'test push', {
      blobRetryDelays: [0, 0],
    })
    assert.equal(result.verified, true, 'a truncated recursive tree should fall back to subtree reads')
    assert.equal(state.head, 'commit-2')
  }
  {
    const { fetch: serverFetch, state } = createServer({ blobFailures: 99 })
    globalThis.fetch = async (url, init = {}) => {
      const path = new URL(String(url)).pathname
      if (init.method !== 'POST' && path === '/repos/o/r') {
        return makeResponse(401, { message: 'Bad credentials' })
      }
      return serverFetch(url, init)
    }
    const vault = new GitHubVault({ token: 'test-token', repo: 'o/r' })
    await assert.rejects(
      () => vault.createBlob('o', 'r', Buffer.from('synthetic'), [0, 0]),
      (error) => error.status === 401 && error.authFailure === true,
    )
    assert.equal(state.blobAttempts, 1, 'a real credential failure should not be retried')
  }
  {
    globalThis.fetch = async () => new Response('plain-text failure', {
      status: 400,
      headers: { 'content-type': 'text/plain' },
    })
    const vault = new GitHubVault({ token: 'test-token', repo: 'o/r' })
    await assert.rejects(
      () => vault.repoInfo(),
      (error) => error.status === 400
        && error.details === 'plain-text failure'
        && error.message.includes('plain-text failure'),
    )
  }
} finally {
  globalThis.fetch = originalFetch
}

console.log('github-retry tests passed')
