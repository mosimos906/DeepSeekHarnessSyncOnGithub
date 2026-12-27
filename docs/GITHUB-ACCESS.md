# GitHub private-repository access for DSH GitHub Sync

**English** | [فارسی](GITHUB-ACCESS.fa.md)

This guide explains every way to give **DSH GitHub Sync** access to a private GitHub repository. It covers the methods the plugin supports directly, the permissions each method needs, how to create the repository, how to verify access, how to switch methods, and how to fix common failures.

> Short version: use a **fine-grained personal access token** limited to one private repository and grant **Contents: read and write**. Add **Repository creation: read and write** only if the panel should create the repository. Paste the token into **GitHub sync → GitHub account** and save it. For every other method, read the matching section below.

The plugin's Host code and the full guides live in this package. The target API host is `api.github.com` (GitHub.com); GitHub Enterprise Server is not supported.

This guide covers repository access only. Project source files inside a workspace are never uploaded; the plugin syncs DSH session history, the workspace registry and its DSH 0.4 environments, and DSH configuration, and maps workspace paths for each machine. See [the README](../README.md) for that mapping and the two-device workflow.

## 1. What access the plugin needs

The repository itself must be **private**. The panel refuses to preview, push or pull when the configured repository is public.

The plugin uses GitHub's REST and Git Data APIs. For an existing private repository it needs:

| API operation | What it is used for | Fine-grained permission |
| --- | --- | --- |
| Read repository metadata | Check existence, visibility and branch information | Metadata: read (granted automatically with Contents access) |
| Read and write blobs/trees/commits and refs | Push session files, workspace data and the manifest | Contents: read and write |
| Read the authenticated account | Verify a token and show the account name | No extra repository permission |
| Create the repository (optional) | **Create private repository** button in the panel | Repository creation: read and write, or Administration: read and write |

The fine-grained token's **Resource owner** must be the account or organization that owns the repository. A fine-grained token is limited to one resource owner and cannot access multiple organizations at once.

The token requirements for the supported methods are:

| Method | Where it is supplied | Minimum access | Scope behaviour |
| --- | --- | --- | --- |
| Fine-grained personal access token (recommended) | **GitHub sync → GitHub account → Use a personal access token** | Contents: read and write; Repository creation: read and write only when the panel creates the repository | Limited to one owner and the selected repositories |
| Classic personal access token | Same token field in the panel | `repo` scope; `read:user` recommended | Broad: every repository the account can access |
| OAuth App device flow | **Sign in with GitHub** inside the panel | Scopes `repo read:user` requested by the plugin | Broad: the `repo` scope covers all private repositories the account can access |
| GitHub CLI (`gh`) | Existing `gh auth login` on the machine | Whatever the gh login has (normally includes `repo`) | Broad; the plugin runs `gh auth token` |
| Environment variable | `GITHUB_TOKEN` or `GH_TOKEN` in the DSH process | Permissions of that token | Depends on the token type |
| Plugin row configuration (advanced, not recommended) | `config.token` in the profile patch | Permissions of that token | Depends on the token type; also stored in plain text |

## 2. Create the private repository

The repository is a dedicated vault. Do not point the plugin at a source-code repository you use for other purposes.

### Option A: Let the panel create it

1. Grant a fine-grained token **Repository creation: read and write** (or **Administration: read and write**) in addition to **Contents: read and write**, or use a classic token with the `repo` scope.
2. In **GitHub sync → Private repository**, enter `owner/name` and choose **Save**.
3. Choose **Create private repository**.
4. The Host creates the repository with `private: true` and seeds an initial commit containing `README.md`.

If GitHub refuses with 403, the token cannot create repositories for that owner. Create the repository manually with Option B, then use a token that can write its contents.

### Option B: Create it on GitHub

1. On GitHub, open **New repository**.
2. Choose the owner, enter a name, and select **Private**.
3. Do not initialize it with a README if you want the plugin to seed it; an empty repository is fine. If you do initialize it, the plugin still pushes into its own paths.
4. Choose **Create repository**.
5. In the panel enter `owner/name` in **Private repository** and choose **Save**.

### Option C: Create it with GitHub CLI

```bash
gh repo create OWNER/NAME --private
```

Then enter the same `owner/name` in the panel. The plugin's `Create private repository` button is not needed.

### Branch and repository visibility

- The default branch setting is `main`. Change **Device and branch → Branch** if you want a different branch. On the first push to an empty repository, the plugin seeds that branch.
- Keep the repository **Private**. The Host refuses all sync operations against a public repository. If a repository was made public by mistake, make it private immediately, then review who could read it.
- Use one repository per vault. One repository can serve many DSH installations, but do not share a vault between unrelated people.
- Files above 1 MiB are split into 1 MiB chunks (with automatic 512 KiB and 256 KiB fallback after upload failures). Every mapped push writes vault format 4, which adds DSH 0.4 workspace environments and portable session environment ids to format 3's chunk support. Update **every** device to DSH `0.4.0-rc.1` and plugin **1.4.0** or later before syncing; older clients refuse a format-4 vault instead of misreading it.

## 3. Method A: fine-grained personal access token (recommended)

Fine-grained tokens are the least-privilege option: they are limited to one owner, a chosen set of repositories, and named permissions.

### Create the token

1. Verify your GitHub email address if GitHub asks you to.
2. Open **Settings → Developer settings → Personal access tokens → Fine-grained tokens** (or use <https://github.com/settings/personal-access-tokens/new>).
3. Choose **Generate new token**.
4. Enter a token name such as `dsh-github-sync-laptop`.
5. Choose an expiration. Prefer a bounded lifetime and set a reminder to rotate the token. Organization policies may cap the lifetime.
6. Choose the **Resource owner**: your account for a personal repository, or the organization that owns the repository.
7. Under **Repository access**, select **Only select repositories** and choose the private vault. If you want the panel to create the repository, you may need repository access that covers the resource owner, such as **All repositories**; if GitHub does not allow that combination, create the repository manually first and then scope the token to it.
8. Under **Repository permissions**:
   - Set **Contents** to **Read and write**. This is required for pushing and pulling session files.
   - Leave **Metadata** at **Read-only**; GitHub includes it automatically.
   - If the panel should create the repository, set **Repository creation** to **Read and write** (or **Administration** to **Read and write**). Otherwise leave both at **No access**.
   - No Issues, Pull requests, Actions, Secrets or other repository permissions are required by this plugin.
9. Choose **Generate token** and copy the token. A fine-grained token normally starts with `github_pat_`.

If the organization requires approval for fine-grained tokens, the token remains pending until an administrator approves it. The panel cannot use a pending token to read organization repositories.

If the organization uses SAML single sign-on, authorize the token for the organization after creating it.

### Use the token in DSH

1. Open the **GitHub sync** entry in the left sidebar.
2. In **GitHub account**, paste the token into **Use a personal access token** and choose **Save token**. The Host verifies the token with GitHub before storing it in DSH's credential service.
3. Enter the repository as `owner/name` and choose **Save**. The badge changes to **Connected** when the token can read it.
4. Choose **Preview session changes**. If the preview works, choose **Push to GitHub**.

The panel never returns the token to the browser; it shows the account login, the token type and the source. It is not written into synced preferences. If you also enable the optional **API credentials** section, DSH's credentials document (which can include `GITHUB_TOKEN`) is encrypted with your passphrase before upload.

## 4. Method B: classic personal access token

Use a classic token when a fine-grained token cannot do what you need, for example when an organization blocks fine-grained tokens or a specific classic-only endpoint is required. A classic token with `repo` is much broader than this plugin needs.

### Create the token

1. Open **Settings → Developer settings → Personal access tokens → Tokens (classic)**.
2. Choose **Generate new token → Generate new token (classic)**.
3. Enter a descriptive note and choose an expiration.
4. Under **Scopes**, select **repo** (full control of private repositories). Select **read:user** as well if you want the plugin to be able to read your profile details through `GET /user`.
5. Choose **Generate token** and copy it. A classic token normally starts with `ghp_`.

Organization owners can restrict classic tokens. A classic token can access every repository your account can access, including all private repositories. If GitHub returns 403 for an organization that restricts classic tokens, use a fine-grained token, an OAuth App or a GitHub App as permitted by that organization.

If the organization uses SAML SSO, authorize the token for the organization after creating it.

### Use the token

Paste it into the same **Use a personal access token** field described in Method A, choose **Save token**, and enter the repository. The panel displays the token type as `classic personal access token`.

## 5. Method C: OAuth App device flow from the panel

The panel can sign you in through GitHub's OAuth device flow. This requires an OAuth App you own. The plugin does not ship a shared Client ID or a client secret.

### Create and configure your OAuth App

1. Open <https://github.com/settings/applications/new> (or the equivalent page under an organization's settings).
2. Fill in:
   - **Application name**: for example, `DSH GitHub Sync (my laptop)`.
   - **Homepage URL**: any valid URL for your use, for example your GitHub profile URL.
   - **Authorization callback URL**: the form requires a URL. Device flow does not use a redirect, so a loopback URL such as `http://127.0.0.1/` is sufficient.
3. Choose **Register application**.
4. On the app's settings page, select **Enable Device Flow**.
5. Copy the **Client ID**. You do not need the client secret for device flow. Keep the secret private if you created one.

### Sign in from DSH

1. In **GitHub sync → GitHub account**, expand **Sign in with GitHub**.
2. Paste the **OAuth App Client ID** and choose **Start sign-in**. If this is the first time, the Host may save the Client ID in your preferences for next time.
3. The panel shows an eight-character code and a link to the GitHub device page. Open that page, enter the code, and authorize the app.
4. The plugin waits for the authorization, verifies the token, and stores it in DSH's credential service. The requested scopes are `repo read:user`.

The `repo` scope lets the token read and write all private repositories your account can access. If you only want access to one repository, use a fine-grained token instead.

If the OAuth App has expiring user tokens enabled, the access token returned by GitHub may expire after a short period. This plugin does not perform refresh-token rotation. When GitHub reports that the token has expired, sign in again; for unattended scheduled sync, prefer a fine-grained or classic personal access token, or a GitHub CLI login that you maintain outside DSH.

### Revoke the authorization

Open **Settings → Applications → Authorized OAuth Apps**, select the app, and revoke it. Removing the saved token in the panel clears DSH's local credential but does not revoke the OAuth authorization on GitHub.

## 6. Method D: an existing GitHub CLI (`gh`) login

If the machine has the GitHub CLI installed and signed in, the plugin's Host can use that login automatically when no higher-priority token exists. It runs `gh auth token` and uses the returned token.

1. Install GitHub CLI from <https://cli.github.com/>.
2. Run:

```bash
gh auth login
```

Choose GitHub.com, the Git protocol you prefer, and browser or token authentication. To check the result:

```bash
gh auth status
```

3. Restart or reload DSH if it was already running. The panel's account card shows the source as **GitHub CLI (gh)**.

You can also sign in with an existing token:

```bash
gh auth login --with-token < token.txt
```

On Windows PowerShell, pipe the token file into the same command. `gh` itself does not need to be used for git by the plugin; it is only a credential source.

`gh` logins normally use the CLI's own OAuth scopes, which may be broader than the fine-grained token you would create yourself. Run `gh auth logout` to remove this fallback. Removing a saved token in the DSH panel does not log out of GitHub CLI.

## 7. Method E: environment variables

The Host also reads `GITHUB_TOKEN` and `GH_TOKEN` from the environment of the DSH process. This is useful for managed launches, containers or temporary sessions.

- **Windows, current PowerShell session:** set `$env:GITHUB_TOKEN` before launching DSH from that shell.
- **Windows, persistent user variable:** set `GITHUB_TOKEN` in the user environment variables and fully restart DSH. A Desktop app launched from the Start menu may not inherit a shell-only variable.
- **macOS or Linux:** put `export GITHUB_TOKEN=...` in the shell or launch script that starts DSH. A GUI app launched from the Dock or a desktop icon may not inherit variables from an interactive shell.
- Remove the variable when it is no longer needed. Environment variables are visible to child processes and sometimes to other users of the same machine.

Environment tokens use whatever permissions the token itself has. For a fine-grained token, that is normally Contents: read and write (plus Repository creation if the panel must create the repository). For a classic token, it is the `repo` scope.

## 8. Method F: explicit plugin-row token (advanced, strongly discouraged)

The Host checks an explicit `token` value in this plugin row's configuration before all other sources. That allows a profile patch to set the token for a specific profile:

```yaml
- id: dsh-github-sync
  name: dsh-github-sync
  config:
    token: "github_pat_..."
```

This is not exposed in the panel and is not recommended:

- the token is stored in plain text in the profile's `cordis.patch.yml`;
- the profile's `cordis.patch.yml` is one of the files included by the **Plugin inventory** sync section, so the token can be copied into the vault;
- profile files may be backed up or shared.

Use the panel or one of the other methods unless you have a specific isolated test profile and understand those risks.

## 9. Resolution order and switching methods

The Host resolves its token in this exact order:

1. explicit `config.token` on the plugin row;
2. the **DSH credential store** entry `GITHUB_TOKEN` (this is where the panel stores a pasted token and an OAuth sign-in);
3. the environment variable `GITHUB_TOKEN`;
4. the **DSH credential store** entry `GH_TOKEN` (if you configured it yourself; the panel does not write this one);
5. the environment variable `GH_TOKEN`;
6. `gh auth token` from GitHub CLI.

To switch methods:

- To replace a panel-stored token, choose **Use a different token**, paste the new token, and save it. The new value overwrites `GITHUB_TOKEN` in the DSH credential store.
- To remove the panel-stored token, use **Remove saved token**. If an environment variable or a `gh` login is still present, that source becomes active.
- To switch from a `gh` login to a token, save the token in the panel; the stored token has higher priority.
- To switch away from an environment variable, remove the variable from the DSH launch environment and restart DSH.
- To remove a profile-config token, remove `config.token` from the profile patch and restart/recompose the profile.

The panel displays the active source in **GitHub account**.

## 10. Verify access

In the panel:

- **GitHub account** shows the account login and the credential source.
- **Private repository** shows **Connected** for an accessible private repository.
- A public repository shows **Public** and the panel blocks sync operations.
- **Preview session changes** exercises read access; **Push to GitHub** exercises write access. The first push is the real write test.
- If repository creation is intended, **Create private repository** exercises the creation permission.

From a terminal with a working token, you can check the repository privacy and access:

```bash
gh api repos/OWNER/REPO --jq '.private'
```

This prints `true` for a private repository. If you are not using `gh`, make an authenticated REST request to `https://api.github.com/repos/OWNER/REPO` with the token in an `Authorization: Bearer` header. Do not paste a real token into a shared terminal, shell history, issue or chat.

## 11. Troubleshooting

| Symptom or message | Likely cause | What to do |
| --- | --- | --- |
| `No GitHub token was found` | No panel token, environment variable or `gh` login resolved | Paste a token in the panel, or use one of Methods C–E |
| GitHub `401 Bad credentials` / `This token is invalid or has expired` | Token was revoked, expired, copied incorrectly or is the wrong type | Create a new token or sign in again; check expiration and copy the whole value |
| A large blob POST returns `400`/`401 Bad credentials` while the account card still shows the login and the repository still loads | GitHub temporarily throttles large blob writes and can use a misleading 400/401; the token itself is still valid | Files above 1 MiB are chunked into small blobs, and the plugin retries the push with half-size chunks (down to 256 KiB) if a chunk still fails. Replace the token only if the status also reports an invalid or missing credential |
| Repository shows **Missing** even though it exists | Wrong `owner/name`, token cannot see the private repository, wrong resource owner, missing repository selection in a fine-grained token, or SSO/approval pending | Check the name, select the repository in the token, use the owner that owns the repository, authorize SSO, or wait for organization approval |
| `404 Not Found` on repository operations | Same causes as “Missing”; a fine-grained token can also return 404 when it lacks permission | Recheck the token's repository access and contents permission |
| GitHub `403 Resource not accessible by personal access token` | Fine-grained token lacks **Contents: read and write** or creation permission; organization policy blocks the token | Add the required permission; use a token allowed by the organization; for creation use **Repository creation: read and write** or a classic `repo` token |
| `Repository ... is public` / **Public** badge | The target repository is not private | Change the repository visibility to private or use another private repository; the plugin will not sync to a public repository |
| `Create private repository` fails with 403 | Token cannot create repositories for that owner | Create the repository manually, then use a token with Contents write; or use a classic token with `repo` |
| `Create private repository` fails with a name-already-exists error | A repository with that name exists but the token cannot access it | Grant the token access to the existing repository rather than creating it again |
| `This OAuth App does not have Device Flow enabled` | The OAuth App's **Enable Device Flow** box is off | Enable it on the OAuth App settings page and start again |
| `No GitHub OAuth App Client ID` | Client ID was not pasted or not saved yet | Paste the Client ID from your OAuth App into the sign-in field |
| `The device code expired` or authorization timed out | The code was not entered in time, was cancelled, or the app/page was left waiting too long | Start sign-in again and enter the new code promptly |
| OAuth sign-in succeeds but stops working later | The OAuth App issued an expiring user token, or the authorization was revoked | Sign in again, or use a personal access token/`gh` login for long-lived unattended use |
| The Plugins page marks GitHub Sync incompatible, or its sidebar entry disappears after a DSH upgrade | The installed plugin is 1.3.0 or older, whose `engines.dsh` accepts only DSH 0.3.x | Update DSH to `0.4.0-rc.1` or later and install plugin 1.4.0 or later. Do not use a version exemption for this plugin. |
| A device with plugin 1.3.0 or older reports that the vault uses format 4 | Another device already pushed with plugin 1.4.0, which writes the DSH 0.4 environment format | Upgrade that device to DSH `0.4.0-rc.1` and plugin 1.4.0. On DSH 0.3 stay on plugin 1.3.0 and do not pull the format-4 vault. |
| `The credential encryption passphrase must be at least 8 characters` | **API credentials** section is enabled but no valid passphrase was entered | Enter a passphrase of at least 8 characters for that operation; it is not stored and cannot be recovered |
| Push fails with `File is too large` | A payload reached the GitHub blob guard without being chunked, or a custom/third-party client wrote an oversized blob | Update the plugin on the sending device; files above 1 MiB should be split automatically into 1 MiB chunks. A pre-existing oversized blob from an older client must be removed or reduced before the next push. |
| Push stops with “selected item(s) could not be collected” | A selected local item was unreadable or skipped, for example a session, preset or attachment, a missing enabled prompt file, a scan limit, or a malformed workspace registry | Fix or unlock the named items, or disable that section. The plugin intentionally refuses a partial push instead of reporting success; nothing was uploaded. |
| A newer release is listed but there is no Update button | The installed copy is a local `link:`/`file:` checkout, or DSH's plugin manager cannot manage this dependency | Update the local checkout and restart DSH; or install the release tarball once, after which the in-panel updater can replace it. |
| `API rate limit exceeded` | GitHub rate limit reached | Wait and retry, or use an authenticated token and avoid repeated full previews |
| A pulled session is reported as **staged** | The session is still open in this DSH process | Close the session and pull again |
| The sidebar entry or sidebar icon does not appear | The client bundle has not reloaded yet | Reload the DSH window once; then confirm the plugin row is enabled in **Plugins** |

## 12. Revoke, rotate and clean up

- **Personal access token:** GitHub **Settings → Developer settings → Personal access tokens** → select **Fine-grained tokens** or **Tokens (classic)** → delete/revoke the token. Then use **Remove saved token** in the panel if it was stored there.
- **OAuth App sign-in:** GitHub **Settings → Applications → Authorized OAuth Apps** → select your app → revoke. Then use **Remove saved token** in the panel.
- **GitHub CLI:** run `gh auth logout`; optionally delete the stored credential from the OS keychain.
- **Environment variable:** remove it from the user/system environment or the launch script and restart DSH.
- **Profile-config token:** remove `config.token` from the profile patch and recompose the profile.

If a repository was public while it contained session data, treat it as published: make it private, rotate any credentials that appeared in sessions or profile files, and review GitHub's security log. A private repository is still not a secret store; collaborators, CI jobs, tokens and backups can read it.

## 13. Security and privacy notes

- **Use the smallest scope.** A fine-grained token limited to the vault repository with Contents read/write is the recommended default. A classic token with `repo`, or an OAuth token with `repo`, can access every private repository your account can reach.
- **The panel never displays a token after storage.** The Host validates it, stores it in DSH's credential service, and returns only account and source information. A stored token is not written into synced preferences. If the optional **API credentials** section is enabled, DSH's credentials document can contain `GITHUB_TOKEN`; it is encrypted locally with your passphrase before upload, and credential sync is off by default.
- **Private is not enough for secrets.** Session logs can contain API keys, file contents, tool output, URLs and personal data. Keep the repository private, limit collaborators, and consider not syncing credentials or attachments. If you enable credential sync, the credentials document is encrypted locally with AES-256-GCM using a passphrase that is not stored; losing the passphrase is permanent.
- **Use separate tokens per device** when practical, especially for unattended laptops. Revoke one without disrupting the other.
- **Do not edit vault files by hand** unless you understand the manifest. The plugin owns `vault.json` and the session layout.
- **A private repository is not an encrypted backup.** Only the optional credentials section is encrypted by this plugin; sessions, workspaces and plugin settings are stored as plain files.

## 14. Other GitHub methods and why they are not used

| Method | Status in this plugin | Reason |
| --- | --- | --- |
| Fine-grained PAT | Supported | Least privilege; recommended |
| Classic PAT | Supported | Broad but reliable fallback |
| OAuth App device flow | Supported | Requires an OAuth App Client ID and uses `repo read:user` |
| GitHub CLI login | Supported as a token source | Credential lookup by the Host; the plugin does not use `git` |
| Environment variables | Supported | Handy for managed launches; less secure in shared environments |
| Password / basic authentication | Not supported | GitHub does not accept account passwords for API/git authentication |
| SSH keys or deploy keys | Not supported | The plugin uses the HTTPS REST/Git Data API; deploy keys are SSH-based and commonly read-only |
| Git Credential Manager | Not supported | The plugin never runs `git` and does not read a credential manager |
| GitHub App installation/user flow | Not a managed flow | The panel creates no GitHub App and rotates no tokens; an externally supplied token must still meet the API permissions. Short-lived tokens expire. |
| GitHub Enterprise Server | Not supported | API URLs are fixed to `api.github.com` |

## 15. Official GitHub documentation

- [Managing personal access tokens](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)
- [Permissions required for fine-grained personal access tokens](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens)
- [Create a repository for the authenticated user](https://docs.github.com/en/rest/repos/repos#create-a-repository-for-the-authenticated-user)
- [Authorizing OAuth apps — device flow](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow)
- [Scopes for OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps)
- [Activating optional features for OAuth apps](https://docs.github.com/en/apps/oauth-apps/maintaining-oauth-apps/activating-optional-features-for-oauth-apps)
- [Token expiration and revocation](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/token-expiration-and-revocation)
- [GitHub CLI authentication](https://cli.github.com/manual/gh_auth_login)

Return to the [English README](../README.md) or the [Persian guide](GITHUB-ACCESS.fa.md).
