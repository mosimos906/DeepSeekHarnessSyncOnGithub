/**
 * GitHub sign-in through the OAuth Device Flow.
 *
 * Chosen over a callback URL deliberately: the Harness serves loopback HTTP and
 * may sit behind a tunnel, so a redirect URI is a configuration problem the user
 * would have to solve before syncing anything. The device flow needs no
 * redirect, no client secret, and no local listening socket — the user reads a
 * short code in the app and approves it in the browser they are already in.
 *
 * The token this yields is a normal OAuth user token; it is stored through the
 * Host credential service under the same reference the transport already reads
 * (`GITHUB_TOKEN`), so signing in from the UI and exporting the variable by hand
 * are the same fact, not two code paths.
 *
 * @module dsh-github-sync/github-login
 */

const DEVICE_CODE_URL = 'https://github.com/login/device/code'
const TOKEN_URL = 'https://github.com/login/oauth/access_token'
const VERIFY_URL = 'https://api.github.com/user'

/**
 * The public OAuth client id of a device-flow app.
 *
 * Device flow requires a registered OAuth app on the user's side; there is no
 * anonymous client id that GitHub will accept for this API. The value is
 * therefore configuration, and the UI states plainly when it is missing instead
 * of failing with an unexplained 404.
 */
export const DEFAULT_CLIENT_ID = process.env.DSH_GITHUB_SYNC_CLIENT_ID ?? process.env.DSH_SYNC_GITHUB_CLIENT_ID ?? ''

/** Scopes needed to read and write one private repository. */
export const DEFAULT_SCOPES = 'repo read:user'

/** A typed failure the UI can show verbatim. */
export class LoginError extends Error {
  constructor(message, code = 'login_failed') {
    super(message)
    this.name = 'LoginError'
    this.code = code
  }
}

/** POST a form body to GitHub and parse the JSON answer. */
async function postForm(url, fields) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'dsh-github-sync',
    },
    body: new URLSearchParams(fields).toString(),
  })
  let parsed
  try {
    parsed = await response.json()
  } catch {
    throw new LoginError(`GitHub returned a non-JSON response (HTTP ${response.status})`, 'bad_response')
  }
  return { status: response.status, body: parsed }
}

/**
 * Start a device authorization.
 * @param {{clientId?: string, scopes?: string}} options
 * @returns {Promise<{deviceCode: string, userCode: string, verificationUri: string, expiresIn: number, interval: number}>}
 */
export async function startDeviceFlow(options = {}) {
  const clientId = String(options.clientId ?? DEFAULT_CLIENT_ID).trim()
  if (clientId === '') {
    throw new LoginError(
      'No GitHub OAuth App Client ID is configured yet. Create an OAuth App at GitHub → Settings → Developer settings → OAuth Apps, enable Device Flow, and paste its Client ID into the field below.',
      'missing_client_id',
    )
  }
  const { status, body } = await postForm(DEVICE_CODE_URL, {
    client_id: clientId,
    scope: String(options.scopes ?? DEFAULT_SCOPES),
  })
  if (status !== 200 || typeof body?.device_code !== 'string') {
    throw new LoginError(body?.error_description ?? `Could not start sign-in (HTTP ${status})`, body?.error ?? 'device_code_failed')
  }
  return {
    deviceCode: body.device_code,
    userCode: body.user_code,
    verificationUri: body.verification_uri ?? 'https://github.com/login/device',
    expiresIn: Number(body.expires_in) || 900,
    interval: Number(body.interval) || 5,
  }
}

/**
 * Poll once for the token.
 *
 * The caller owns the loop so it can stop between attempts: a device-flow poll
 * that outlived the user's patience would keep the process talking to GitHub for
 * a code nobody is going to enter.
 * @param {{clientId?: string, deviceCode: string}} options
 * @returns {Promise<{status: 'pending'|'slow-down'|'authorized', token?: string, error?: string}>}
 */
export async function pollDeviceFlow(options) {
  const clientId = String(options.clientId ?? DEFAULT_CLIENT_ID).trim()
  const { status, body } = await postForm(TOKEN_URL, {
    client_id: clientId,
    device_code: String(options.deviceCode),
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  })
  if (typeof body?.access_token === 'string' && body.access_token !== '') {
    return { status: 'authorized', token: body.access_token }
  }
  switch (body?.error) {
    case 'authorization_pending':
      return { status: 'pending' }
    case 'slow_down':
      return { status: 'slow-down' }
    case 'expired_token':
      throw new LoginError('The device code expired. Start sign-in again.', 'expired')
    case 'access_denied':
      throw new LoginError('The GitHub authorization was cancelled.', 'denied')
    case 'device_flow_disabled':
      throw new LoginError('This OAuth App does not have Device Flow enabled. Enable it in the OAuth App settings.', 'device_flow_disabled')
    default:
      if (status >= 500) return { status: 'pending' }
      throw new LoginError(body?.error_description ?? body?.error ?? `Sign-in failed (HTTP ${status})`, body?.error ?? 'token_failed')
  }
}

/**
 * Who this token belongs to, and whether it can reach the target repository.
 *
 * Worth checking before storing anything: a token that authenticates but cannot
 * see the vault would leave the user with a "signed in" badge and a push that
 * fails with 404 — two separate mysteries instead of one clear answer.
 * @param {string} token
 * @param {string} [repo]
 */
export async function describeToken(token, repo) {
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'dsh-github-sync' }
  const meResponse = await fetch(VERIFY_URL, { headers })
  if (!meResponse.ok) {
    throw new LoginError(meResponse.status === 401 ? 'This token is invalid or has expired.' : `Could not read the GitHub account (HTTP ${meResponse.status})`, 'bad_token')
  }
  const me = await meResponse.json()
  const out = {
    login: typeof me?.login === 'string' ? me.login : null,
    name: typeof me?.name === 'string' ? me.name : null,
    avatarUrl: typeof me?.avatar_url === 'string' ? me.avatar_url : null,
    scopes: String(meResponse.headers.get('x-oauth-scopes') ?? ''),
    tokenKind: tokenKind(token),
  }
  if (typeof repo === 'string' && repo !== '') {
    const repoResponse = await fetch(`https://api.github.com/repos/${repo}`, { headers })
    out.repoAccess = repoResponse.ok
    out.repoStatus = repoResponse.status
    if (!repoResponse.ok && repoResponse.status === 404) {
      // A private repository and a nonexistent one answer identically to an
      // under-scoped token, so say both possibilities rather than assert one.
      out.repoReason = 'This repository is not visible: it does not exist, or this token lacks permission to read it.'
    }
  }
  return out
}

/**
 * Describe a GitHub token from its public prefix, without revealing the token.
 * @param {string} token
 * @returns {'fine-grained-pat'|'classic-pat'|'oauth'|'github-app'|'unknown'}
 */
export function tokenKind(token) {
  const value = String(token ?? '')
  if (value.startsWith('github_pat_')) return 'fine-grained-pat'
  if (value.startsWith('ghp_')) return 'classic-pat'
  if (value.startsWith('gho_')) return 'oauth'
  if (value.startsWith('ghu_') || value.startsWith('ghs_')) return 'github-app'
  return 'unknown'
}
