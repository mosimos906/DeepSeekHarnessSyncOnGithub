/**
 * Large blob writes can be throttled by GitHub with a misleading 401 or 400
 * while reads with the same token still work. This checks the backoff path
 * without touching the network.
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

function fakeFetch(state) {
  return async (url, init = {}) => {
    const path = new URL(String(url)).pathname
    const method = init.method ?? 'GET'
    const authorization = init.headers?.Authorization ?? ''
    if (authorization !== 'Bearer test-token') return makeResponse(401, { message: 'Bad credentials' })

    if (method === 'GET' && path === '/repos/o/r') {
      return makeResponse(200, { full_name: 'o/r', private: true, permissions: { push: true } })
    }
    if (method === 'GET' && path === '/repos/o/r/git/ref/heads/main') {
      return makeResponse(200, { object: { sha: 'commit-1' } })
    }
    if (method === 'GET' && path === '/repos/o/r/git/commits/commit-1') {
      return makeResponse(200, { tree: { sha: 'tree-1' } })
    }
    if (method === 'GET' && path === '/repos/o/r/git/trees/tree-1') {
      return makeResponse(200, { tree: [], truncated: false })
    }
    if (method === 'POST' && path === '/repos/o/r/git/blobs') {
      state.blobAttempts += 1
      if (state.blobFailures > 0) {
        state.blobFailures -= 1
        return makeResponse(state.blobFailureStatus ?? 401, {
          message: state.blobFailureStatus === 400 ? 'Bad Request' : 'Bad credentials',
        })
      }
      const body = JSON.parse(String(init.body))
      const bytes = Buffer.from(body.content, 'base64')
      return makeResponse(201, { sha: gitBlobId(bytes) })
    }
    if (method === 'POST' && path === '/repos/o/r/git/trees') {
      return makeResponse(201, { sha: 'tree-2' })
    }
    if (method === 'POST' && path === '/repos/o/r/git/commits') {
      return makeResponse(201, { sha: 'commit-2' })
    }
    if (method === 'PATCH' && path === '/repos/o/r/git/refs/heads/main') {
      return makeResponse(200, {})
    }
    return makeResponse(404, { message: `Unhandled fake URL: ${method} ${path}` })
  }
}

try {
  {
    const state = { blobAttempts: 0, blobFailures: 2 }
    globalThis.fetch = fakeFetch(state)
    const vault = new GitHubVault({ token: 'test-token', repo: 'o/r' })
    const result = await vault.pushFiles(new Map([['large.bin', Buffer.from('synthetic')]]), 'test push', {
      blobRetryDelays: [0, 0],
    })
    assert.equal(state.blobAttempts, 3, 'the throttled blob should be retried until accepted')
    assert.deepEqual(result.written, ['large.bin'])
    assert.equal(result.commit, 'commit-2')
  }
  {
    const state = { blobAttempts: 0, blobFailures: 2, blobFailureStatus: 400 }
    globalThis.fetch = fakeFetch(state)
    const vault = new GitHubVault({ token: 'test-token', repo: 'o/r' })
    const result = await vault.pushFiles(new Map([['large.bin', Buffer.from('synthetic')]]), 'test push', {
      blobRetryDelays: [0, 0],
    })
    assert.equal(state.blobAttempts, 3, 'a throttled 400 blob write should be retried until accepted')
    assert.deepEqual(result.written, ['large.bin'])
    assert.equal(result.commit, 'commit-2')
  }
  {
    const state = { blobAttempts: 0, blobFailures: 99 }
    globalThis.fetch = async (url, init = {}) => {
      const path = new URL(String(url)).pathname
      if (init.method === 'POST' && path === '/repos/o/r/git/blobs') {
        state.blobAttempts += 1
        return makeResponse(401, { message: 'Bad credentials' })
      }
      if (path === '/repos/o/r') return makeResponse(401, { message: 'Bad credentials' })
      return fakeFetch(state)(url, init)
    }
    const vault = new GitHubVault({ token: 'test-token', repo: 'o/r' })
    await assert.rejects(
      () => vault.createBlob('o', 'r', Buffer.from('synthetic'), [0, 0]),
      (error) => error.status === 401,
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
