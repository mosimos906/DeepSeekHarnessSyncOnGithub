# GitHub Sync for DeepSeek Harness

**English** | [فارسی](README.fa.md)

GitHub Sync is a DeepSeek Harness (DSH) plugin that adds a **GitHub sync** entry to the left sidebar. It pushes your sessions, workspaces (including DSH 0.4 environment directories), agent presets and plugin inventory to a private GitHub repository, and pulls them on another DSH installation while mapping workspace paths to that machine. Project source files are never synced.

The full private-repository access guides are available in both languages:

- [English guide](docs/GITHUB-ACCESS.md)
- [راهنمای فارسی](docs/GITHUB-ACCESS.fa.md)

This package is derived from the MIT-licensed `dsh-sync-station` project and adds a left-sidebar panel, an in-app personal-access-token flow, a Persian language pack, private-repository enforcement, automatic cross-device workspace path mapping and fixes for Windows backup paths and GitHub option merging. See [Credits and license](#credits-and-license).

## Features

- **Left sidebar entry** — open **GitHub sync** from the left sidebar, or from **Settings → GitHub sync**. The sidebar label follows the selected language.
- **Two installations** — one plugin and one private repository connect two DSH installations on one PC or on two separate devices.
- **Automatic workspace path mapping** — workspace ids are aligned and paths are mapped from existing local workspaces, matching title and folder name, learned path prefixes or your home directory. A path that cannot be inferred is skipped, never pointed at the other PC.
- **Workspace list with local path fields** — the first device publishes every workspace's name and original path in `storages/workspace-catalog.json`; the other device lists them and asks only for the local folder of each workspace that still needs one.
- **DSH 0.4 workspace environments** — reads both workspace domain version 2 and version 3, preserves each device's real environment id, and uses deterministic portable environment ids only inside the vault. Session `environment/change` events and directory resources, including secondary directories, follow the same cross-device path mapping.
- **Project files stay outside the sync** — source files, `.git`, builds and IDE metadata never travel. Keep using your normal Git/IDE workflow (for example Visual Studio with an internal GitHub server).
- **Private repository only** — the Host checks that the target repository is private and refuses plan, push and pull operations on a public repository.
- **Two ways to grant access in the panel** — paste a fine-grained or classic personal access token, or sign in through an OAuth App device flow. The panel also discovers `GITHUB_TOKEN`/`GH_TOKEN` and a `gh auth login` on the machine.
- **Create the repository** — when the configured repository does not exist, the panel can create it as private and seed the first commit.
- **Safe pulls** — replaced files are backed up first, and a session that is currently running on this device is staged instead of overwritten.
- **Session history is append-only aware** — a longer log wins automatically; genuinely divergent logs require an explicit local/repository choice.
- **Large files are chunked for an unstable connection** — files above 1 MiB are split into 1 MiB blobs under `.dsh-sync/chunks/` and reassembled with SHA-256 verification on pull. A failed upload retries with longer backoff; if it still fails, the push restarts with half-size chunks (down to 256 KiB) instead of giving up.
- **Pushes are verified end to end** — the plugin refuses to upload if any selected local item could not be collected, and after the commit it re-reads the remote tree and branch head before reporting success. A missing file, chunk, or stale chunk is never reported as a completed push.
- **Version check and in-panel update** — the panel shows the running plugin version, compares it with the latest public GitHub release, and installs the matching release through DSH's plugin manager on supported installations.
- **Background sync** — pull on start, a daily or interval schedule, and an optional (advanced) push at turn end. Scheduled runs skip while a session is running.
- **English and Persian interface** — the panel and the guides are available in both languages.

## Requirements

- DeepSeek Harness `0.4.0-rc.1` or a later `0.4.x` release (declared through `engines.dsh`). DSH 0.3 is not supported by plugin 1.4.0, because its workspace registry cannot read the version-3 registry that DSH 0.4 requires.
- A GitHub.com account and a private repository. GitHub Enterprise Server is not supported; the API host is fixed to `api.github.com`.
- A private repository for this build. The plugin reads vault formats 2, 3 and 4. Every mapped push writes format 4, which carries DSH 0.4 workspace environments and portable environment ids. Update **every** device to DSH `0.4.0-rc.1` and plugin **1.4.0** or later before syncing; older plugins refuse a format-4 vault instead of misreading it. A format-1 repository written by the previous `dsh-sync-station` layout is refused rather than misread.
- Network access from the machine running DSH to GitHub.
- Git on the PATH of the environment that runs DSH when installing from the Git repository (Option B). The release tarball (Option A) does not need Git.
- A personal access token, an OAuth App, the GitHub CLI, or a DSH-stored token. The plugin itself ships no embedded token or OAuth App.

## Install from GitHub

The plugin source lives in [mosimos906/DeepSeekHarnessSyncOnGithub](https://github.com/mosimos906/DeepSeekHarnessSyncOnGithub). There are two ways to install it. The release tarball is the simplest if Git is not installed.

### Option A — Release tarball (no Git required)

1. Open **Plugins** in DSH.
2. Choose **Add plugin**.
3. Enter this release asset URL and choose **Install**:
   - `https://github.com/mosimos906/DeepSeekHarnessSyncOnGithub/releases/download/v1.4.0/dsh-github-sync-1.4.0.tgz`
4. Make sure the **GitHub sync** bundle and row are enabled.
5. Open **GitHub sync** in the left sidebar. If it is not visible yet, reload the window once after installation.

The release tarball is a packaged snapshot of version 1.4.0. DSH downloads it over HTTPS and does not invoke Git. To pick up later changes, use the Git option, the in-panel update button, or install a newer release tarball.

### Option B — Git repository (requires Git)

The **Add plugin** dialog passes a Git address to DSH's package manager, which runs `git ls-remote` before downloading. Git must be installed and on the PATH of the environment that launches DSH.

1. Open **Plugins** in DSH.
2. Choose **Add plugin**.
3. Enter one of these Git addresses and choose **Install**:
   - `github:mosimos906/DeepSeekHarnessSyncOnGithub`
   - `https://github.com/mosimos906/DeepSeekHarnessSyncOnGithub`
4. Make sure the **GitHub sync** bundle and row are enabled.
5. Open **GitHub sync** in the left sidebar. If it is not visible yet, reload the window once after installation.

Both installation methods use the normal DSH bundle manifest (`dsh.bundle.patch`). DSH reads it from the package root, checks `engines.dsh`, and adds it to the current profile; no build step is involved. On a second device, install using either the release tarball or the same Git address.

If **Add plugin** reports `[ERR_PNPM_GIT_RESOLVE_FAILED]` with `'git' is not recognized as an internal or external command`, Git is missing from the environment that runs DSH. On Windows, install Git for Windows, make sure `git --version` works in a new terminal, then restart DSH completely and retry. The `git config ... insteadOf ...` SSH hint at the end of that pnpm error does not fix a missing `git` command; use Option A if you cannot install Git.

### Command line

If the `dsh` command is on PATH, install the bundle into a profile with one of these commands. Use the profile that runs DSH; the examples use the placeholder `<profile>` (for the Desktop profile the name is `desktop`).

```sh
# Git install (Git must be on PATH)
dsh plugin --profile <profile> add github:mosimos906/DeepSeekHarnessSyncOnGithub

# Release tarball install (no Git required)
dsh plugin --profile <profile> add https://github.com/mosimos906/DeepSeekHarnessSyncOnGithub/releases/download/v1.4.0/dsh-github-sync-1.4.0.tgz

# Remove the plugin and its bundle layer
dsh plugin --profile <profile> remove dsh-github-sync
```

`dsh plugin add` records the bundle in that profile. `dsh plugin remove` removes both the dependency and the bundle layer. If `dsh` is not on PATH, use the Plugins page; the app menu can install the `dsh` command.

### Install from a local checkout

For development, install this directory as a local plugin bundle:

1. Open **Plugins** in DSH.
2. Choose **Add plugin** and select this package directory, or install the directory with your DSH plugin installation command.
3. Make sure the **GitHub sync** plugin row is enabled.
4. Open **GitHub sync** in the left sidebar. If the entry is not visible yet, reload the window once after installation.

## Updating the plugin

The **Plugin version** card at the top of the GitHub sync panel shows the version running in this profile and compares it with the latest public release in [mosimos906/DeepSeekHarnessSyncOnGithub](https://github.com/mosimos906/DeepSeekHarnessSyncOnGithub/releases/latest). When a newer release exists and this installation can be replaced, the card offers **Update to …**. That action uses DSH's own plugin manager, asks it to install the exact package name and version, and lets DSH stop and reload the plugin rows (or ask for a restart when HMR is off).

The update path depends on how this profile installed the plugin:

- a **release tarball** install installs the latest `dsh-github-sync-<version>.tgz` release asset;
- a **Git** install pinned to a full commit updates to the release commit;
- a registry installation uses the plugin manager's registry update path when DSH marks it updatable;
- a local `link:`/`file:` checkout is never replaced automatically; update the checkout and restart DSH;
- a Git install that is not pinned to a full commit updates from the release tarball.

The release check uses GitHub's public API without sending the sync token. A failed check leaves the plugin unchanged. A failed install is reported in the panel; when the updater had to remove the previous copy first, it attempts to restore that dependency. A plugin older than 1.2.0 has no update card and needs one manual update.

On a profile with HMR, DSH cannot replace an installed release tarball in a single plugin-manager call. The update first removes this bundle and then installs the new release, so the GitHub sync panel can briefly disappear; reopen it if DSH does not restore it. If the new installation fails, the updater attempts to install the previous dependency spec again. On a profile without HMR, the new version is installed over the running copy and DSH asks for a restart.

## Uninstall

### From DSH

Open **Plugins**, find the **GitHub sync** bundle, and use its remove/uninstall action. From the command line:

```sh
dsh plugin --profile <profile> remove dsh-github-sync
```

This removes both the dependency and the bundle layer. Use the profile that holds the plugin (for example `desktop`).

Uninstalling the plugin leaves your data in place. DSH sessions, the workspace registry, agent presets, the private sync repository and its synced files on other devices are not deleted. The local plugin checkout and the public plugin repository are also kept.

If you saved a GitHub token in the plugin, removing the plugin does not delete it from DSH's credential store. Before removing the plugin, use **GitHub sync → Remove saved token** if you want to remove that token. To delete the sync repository itself, remove it on GitHub.

## First sync

1. Open **GitHub sync** in the left sidebar.
2. Under **GitHub account**, grant access to a private repository. The recommended way is a fine-grained personal access token with **Contents: read and write**; add **Repository creation: read and write** only if you want the panel to create the repository for you. Paste it and choose **Save token**. The token is validated with GitHub before it is stored.
3. Enter the repository as `owner/name` under **Private repository** and choose **Save**. If the repository does not exist and the token is allowed to create it, choose **Create private repository**.
4. Choose **Preview session changes**, then **Push to GitHub**.
5. On the second installation, install the plugin the same way (release tarball or Git address), grant access to the same repository, and enter the same `owner/name`. In **Workspace path mapping**, review the repository workspaces with their original paths and enter a local folder for each workspace that still needs one (or add prefix rules). Then choose **Pull from GitHub**.

If you need the complete list of access methods, permission details, organization rules and troubleshooting, read the [English access guide](docs/GITHUB-ACCESS.md) or the [Persian access guide](docs/GITHUB-ACCESS.fa.md).

## Two installations on one PC, or two separate devices

The plugin reads the DSH home from `DSH_HOME` and the profile name from `DSH_PROFILE`. Sessions and the workspace registry are global to one DSH home.

- **Two separate devices:** install the plugin on both, give each its own token (recommended), point both at the same private repository, and pull on the second device. The default **Pull when DSH starts** option makes later starts align automatically.
- **Two instances on one PC:** each instance must use its own DSH home (`DSH_HOME`) or a separate OS user if it is meant to have its own data. If two instances share one DSH home, they already read the same session and workspace files; syncing between them is redundant and a second instance writing those files concurrently is not a supported sync pattern.
- Use one branch per vault. Do not run a push on two devices at the same instant. The engine handles append-only session drift; workspaces are merged by id, and other non-session files are compared as whole documents.
- A second device's copy must pull before it pushes for the first time. Pull installs missing sessions, aligns workspace ids and writes the mapped workspace registry. A push that would create a duplicate workspace is refused with a request to pull first.
- On a device that already has DSH workspaces for the same projects but under different paths, the pull maps them by shared sessions, path, or title and folder name. Read [How workspace paths map across machines](#how-workspace-paths-map-across-machines) before the first pull.

## How workspace paths map across machines

The plugin treats **workspace ids as the stable identity** and maps the absolute directories of each workspace's DSH environment for each machine. In DSH 0.4 a workspace names a default environment whose first directory is its main directory; later directories are additional resources. It never copies source files, `.git`, build output or IDE metadata. Cloning, checking out and updating projects (Visual Studio, an internal Git server, and so on) stays your normal workflow. The sync covers only DSH state: session logs, the workspace registry and environments, presets and the plugin inventory.

DSH creates an environment id independently on each device when it upgrades a version-2 registry. The vault therefore addresses each workspace's environment by a deterministic UUID derived from the workspace id, while each device keeps its real DSH environment id locally. Session `environment/change` events are translated at the vault boundary, so the same logical environment can have different local ids on two machines.

When a workspace is pulled on the second device, its local main directory is chosen in this order:

1. **Same workspace id** — if this device already has a workspace with that id, its current local environment and directories are kept. If the repository environment has a newer `updatedAt`, its directory list is mapped to local paths and replaces the local resource list; the local DSH environment id stays.
2. **Likely local counterpart** — a local workspace with a different id is matched by overlapping session ids, an identical path, or the same title and folder name. A title-only or folder-only coincidence is left unpaired, so the workspace falls through to the prefix, home-directory and existing-path rules below. The local id is renamed to the repository's id so both devices converge; the local path is kept.
3. **Prefix rule** — a remote-to-local path-prefix rule is used. Manual rules added in the panel take priority. A rule is also learned from every matched pair: one match between `C:/Work/AI/Project` and `D:/Projects/AI/Project` lets other workspaces under the first root map into the second. The longest matching prefix wins.
4. **Home directory** — if the remote path is under a known home prefix (`C:\Users\<name>`, `/home/<name>` or `/Users/<name>`) and the same relative folder exists under this device's home directory, that folder is used.
5. **Same path** — if the remote path itself exists on this device, it is used.
6. **Unresolved** — the workspace and its sessions are skipped for this pull, and the panel names the workspace. Create a local DSH workspace for the project (same title and folder name), or add a prefix rule, then pull again. The plugin never points a pulled workspace at the other machine's path.

The same mapping rules apply to a secondary environment directory. A secondary directory that only names a folder on the origin machine and cannot be mapped is omitted from this device's environment; the workspace is still installed when its main directory is resolved. Environment directory lists merge by `updatedAt`, so adding or reordering directories on one device travels on the next sync, while two concurrent edits resolve to the later timestamp.

Manual prefix rules are edited under **Workspace path mapping** in the panel. They are stored only in this device's profile and are never uploaded. Mapping requires **Workspaces** to be enabled whenever **Sessions** are being synced; the panel shows a warning for the unsupported combination, and the Host refuses it.

The first device also writes `storages/workspace-catalog.json` beside `storages/workspace.json`. It lists each workspace's id, title and environment main directory in workspace order and is rebuilt on every push, so a newly added workspace appears after the next push. On another device the **Workspace path mapping** card presents those entries with their original paths. A workspace already matched to a local workspace or a path rule is shown with its mapped path; only a workspace with no local mapping yet gets a local-path field. Saving a path stores an exact device-local mapping rule for that original path and is not uploaded. The catalog is a convenience view; `storages/workspace.json` remains the DSH registry that pull applies.

Only sessions whose `cwd` is inside a directory of a synchronized workspace environment get a portable vault cwd. The main directory uses `dsh-workspace://<workspace-id>[/relative]`; a secondary environment directory uses `dsh-workspace://<workspace-id>//<resource-index>[/relative]`. On pull the plugin resolves that against the local environment and installs the session under the directory key for that local path. Sessions outside every environment directory travel with their original path.

The `environment/change` event in a DSH 0.4 session log names the DSH environment id, so the plugin rewrites that id on upload to the portable vault id and back to the local environment id on pull. It rewrites only affected Zstandard frames; unrelated session frames keep their exact bytes. A saved working-directory change event inside a session (for example `workspace-root/change`) is still not path-rewritten; when that old directory is missing on the new device, DSH falls back to the session's original project, which is mapped.

The workspace registry is a DSH domain file loaded at startup. A workspace id alignment or addition written by a pull becomes visible after DSH restarts; the panel appends a restart reminder when it updates the registry. A device with a local workspace that looks like a repository workspace but has a different id is refused on push and told to pull first.

The vault writes format version 4 for every mapped push: it adds portable DSH 0.4 environment ids and the version-3 workspace/environment document on top of chunk support. This build reads formats 2, 3 and 4 and refuses repositories written in the older format 1 rather than misread their paths. Use a fresh private repository if the repository is still format 1. Format 4 requires plugin 1.4.0 or later, and DSH 0.4 requires a version-3 local workspace registry, so update **every** device before the next push or pull.

## What travels

| Section | Default | What is transferred |
| --- | --- | --- |
| Sessions and message history | On | DSH session logs, grouped by session id; sessions inside a workspace environment carry a portable cwd and are stored under the canonical workspace project key; DSH 0.4 `environment/change` ids are stored in portable form |
| Workspaces, environments, order, archive and pins | On | Version-3 workspace records with their default environments and ordered directory resources, merged by workspace id; local environment ids and paths are kept, remote-only paths/resources are mapped, source files are not included; a readable `storages/workspace-catalog.json` lists workspace names and main-directory paths |
| Agent presets | On | Files under `~/.dsh/.agent-presets` |
| Plugin inventory | On | The profile `package.json` and `cordis.patch.yml`; plugin packages and project source files are not transferred |
| Custom prompt | Off | User-level `prompt-inject.md` |
| API credentials | Off | `.credentials.yaml`, AES-256-GCM encrypted before upload; a passphrase is required and never stored |
| Attachments | Off | Files under `attachments/`; usually large |

The plugin inventory is a list of dependencies and bundle choices, not plugin code. After a pull that introduces a plugin package on another device, install that package there with DSH's normal plugin installation flow. Machine-specific `link:` and `file:` dependencies are deliberately omitted from the portable manifest, and a pull merges the profile manifest instead of replacing local entries.

## How sync behaves

- **Push is idempotent.** Files whose content matches the repository's Git blobs are skipped; a second push with no changes does not create a commit.
- **The repository chooses the chunk ceiling.** A file no larger than 1 MiB is one Git blob. Larger files become a small descriptor at the original vault path plus chunks below `.dsh-sync/chunks/`. An existing repository that records a smaller chunk layout keeps that size, so two devices do not re-chunk the same files back and forth. Pull reassembles and verifies the whole file before installing it.
- **Unstable connections get multiple recovery layers.** Each request has a bounded timeout. Transport errors, GitHub's misleading `400`/`401` throttling, `429` and `5xx` responses retry with increasing bounded backoff; a token revalidation read distinguishes throttling from a real credential failure. If a blob still cannot be uploaded, the entire push is rebuilt with half-size chunks (1024 KiB → 512 KiB → 256 KiB) and retried. A failed attempt never moves the branch.
- **A push is complete only after verification.** Every selected local file must be collected before upload; any warning (an unreadable session, preset or attachment, a scan limit, a missing enabled prompt, or a malformed workspace registry) stops the push and names the items. After the commit, the plugin re-reads the remote tree and confirms every expected file and chunk with its exact Git blob id, that obsolete chunks are gone, and that the branch head is the new commit. The branch ref moves only if the uploaded tree is complete and the head did not change during upload.
- **Pull backs up before replacing.** The previous file is copied under `~/.dsh/storages/sync-station/backups/` with a sidecar recording its original absolute path. The panel can list backups and restore them.
- **A running session is staged.** If a pull would replace a session that this DSH process still has open, the incoming log is written to `~/.dsh/storages/sync-station/incoming/<session-id>/` and reported as staged. Close the session and pull again to install it.
- **Divergent sessions pause the flow.** Append-only logs are compared by lines. The longer prefix wins automatically; when both sides have events the other lacks, the panel shows both copies and offers **Keep local** or **Use repository**. A plain pull skips a divergent session rather than overwriting it.
- **Workspace records merge by id.** A known workspace keeps this device's local environment id and directories; its environment directory list takes the newer `updatedAt`, while the vault stores paths as hints and the next pull maps them. New workspace ids are added, session membership and archive/pin state are merged, and a non-session push keeps another device's workspace records instead of deleting them. A local workspace that likely duplicates a repository workspace is refused on push until the device pulls.
- **Workspace path mapping is automatic where it can be inferred.** Shared sessions, matching title and folder, a path prefix learned from a matched pair, or a matching home-directory relative path map a workspace. Manual prefix rules in the panel cover the rest. An unmappable workspace and its sessions are skipped with a warning, not given the other machine's path.
- **Portable session paths and environment ids.** Sessions inside an environment use a workspace-relative cwd in the vault and a canonical vault directory; `environment/change` events use the deterministic vault environment id. Local environment ids stay unchanged on each device. This keeps the payload identical across machines, so pushing an unchanged vault after a pull creates no new commit even when the two devices generated different DSH environment ids.
- **Workspace registry changes need a DSH restart.** The pulled registry file is merged, but DSH loads the workspace domain at startup. The panel reports when a restart is needed.
- **Private repositories are enforced.** A public repository is shown as **Public** and no preview, push or pull is allowed against it. Change its visibility on GitHub first.
- **Preview is session-focused.** **Preview session changes** compares session history and workspace mapping. Presets, plugins and other profile files are verified by the push or pull itself.
- **Read-only tokens are visible.** A token that can read the repository but not write to it is shown as **Read-only** and Push is disabled. Use a token with Contents read and write.
- **Credentials are off by default.** Enabling API-credential sync requires a passphrase of at least eight characters. It must be entered for each credential-bearing push or pull. Losing the passphrase makes that encrypted document unrecoverable.

## Access methods

The panel accepts a personal access token directly and stores it through DSH's credential service. It can also begin an OAuth device-flow sign-in with an OAuth App you created. Independently, the Host resolves a token from, in order:

1. an explicit `token` value in this plugin's row configuration (advanced; not exposed by the panel),
2. the DSH credential store entry `GITHUB_TOKEN` (the panel stores here),
3. the environment variable `GITHUB_TOKEN`,
4. the DSH credential store entry `GH_TOKEN` (only if you configured it yourself),
5. the environment variable `GH_TOKEN`,
6. `gh auth token` from a GitHub CLI login.

See the access guide for all supported ways to obtain each kind of credential and for the permissions each method needs. Do not put a token in the plugin's row configuration unless you understand that the plugin inventory section would copy that plaintext configuration to the repository.

## Security notes

- The browser panel's HTTP routes are registered with WebServer `auth: 'required'`. DSH Connection/Token admits the page's Peer and applies the Host/Origin checks; no route is anonymous.
- Use a private repository with the smallest possible access. Anyone who can read the repository can read your sessions and workspace data.
- Prefer a fine-grained personal access token limited to the vault repository. A classic `repo` token and an OAuth token with `repo` scope can access every private repository your account can reach.
- The pasted token is validated with GitHub, stored through DSH's credential service, and never returned to the browser or written into the synced preferences. If you enable the optional **API credentials** section, the credentials document (which can include `GITHUB_TOKEN`) is encrypted with your passphrase before upload; ordinary session and workspace files never contain the token.
- Sessions can contain secrets you typed, tool output, file paths and other sensitive material. A private repository is not a secret store: collaborators, CI, compromised tokens and a misconfigured visibility setting can expose it.
- Credentials are encrypted locally only when you explicitly enable that section. The passphrase is used for the operation and is not persisted. The passphrase cannot be recovered.
- The panel has **Remove saved token** for a token stored in this profile. Removing it does not revoke any `GITHUB_TOKEN`/`GH_TOKEN` variable, GitHub CLI login or OAuth App authorization; revoke those in their own settings.
- If a token or repository is exposed, remove/rotate the token, make the repository private, and review GitHub's audit and security logs.

## Agent tool

The same operations are exposed to the agent as the `sync_station` tool:

```text
sync_station { action: "status" | "plan" | "push" | "pull" | "resolve" | "schedule",
               choice?: "local" | "remote", sessionId?, passphrase?,
               enabled?, kind?: "interval" | "daily",
               intervalMinutes?, dailyTime?: "HH:mm", timeZone?, mode?: "push" | "pull" }
```

The tool uses the same Host service as the panel, including the private-repository guard and workspace path mapping. It cannot set or replace credentials; granting access is a user action in the panel. `action=status` shows local and repository state, `action=plan` previews session changes and workspace mapping without writing, `action=push`/`pull` perform the transfer, `action=resolve` resolves one divergent session, and `action=schedule` configures background sync. Local path rules are read from the same preferences document the panel writes.

## Language

English is the fallback language. The panel registers Persian (`فارسی`) as a selectable DSH language with English as its fallback, and its own copy is translated into both languages. Pick **English** or **فارسی** in the panel, or choose Persian in **Settings → General → Language**. Switching the DSH language to Persian from this plugin translates this plugin's UI; DSH's built-in UI falls back to English because this package does not ship translations for built-in DSH namespaces.

## Repository layout

```text
dsh-github-sync/
├── index.js              Host: routes, sync tool, startup pull and timer
├── client.js             Browser: left-sidebar panel and Settings section
├── lib/
│   ├── paths.js          DSH home/profile layout and session directory encoding
│   ├── session-log.js    multi-frame Zstandard session log reader
│   ├── session-map.js    portable session cwd and environment-id rewriting
│   ├── workspace-map.js  workspace/environment matching, id alignment and path rules
│   ├── vault.js          vault layout, collection and credential encryption
│   ├── chunks.js         chunk descriptors, packing and verified reassembly
│   ├── github.js         Git Data API client and private-repository creation
│   ├── github-login.js   OAuth device flow and token verification
│   ├── schedule-next.js  local wall-clock scheduling and DST handling
│   ├── plugin-update.js  version comparison, latest release and update-mode selection
│   ├── engine.js         plan, push, pull, resolve, backups and preferences
│   └── util.js           hashing, atomic writes and directory walking
├── cordis.patch.yml
├── locale/{en,fa}.json
├── icon.svg
├── docs/GITHUB-ACCESS.md
├── docs/GITHUB-ACCESS.fa.md
├── README.md
├── README.fa.md
└── test/{chunking,drive,host,mapping,update,workspace-v3}.mjs
```

## Development and tests

The test suite is offline. It uses a throwaway DSH home, an in-process fake Git Data API, and a fake GitHub REST API; it never contacts GitHub and never uses a real token.

```bash
node test/drive.mjs
node test/chunking.mjs
node test/github-retry.mjs
node test/host.mjs
node test/mapping.mjs
node test/update.mjs
node test/workspace-v3.mjs
```

`drive.mjs` exercises the original engine: multi-frame session logs, prefix classification, push/pull, staging, backups, conflict resolution (including a vault index update that makes the chosen copy visible to another device), a plain pull that leaves divergent history untouched, rejection of traversal paths from the repository, profile merging, credential encryption, preferences, scheduling and lossless JSON. `chunking.mjs` covers large files above the old 24 MiB cap, descriptor/chunk packing, pull reassembly and integrity checks, no-op reruns, old-chunk cleanup on replace/shrink, a missing-chunk failure that is reported instead of skipped, and chunked session comparison through plan and pull. It also covers strict collection-warning rejection before upload, the half-size transport fallback, keeping a repository's smaller recorded chunk layout, and rejection of a push whose remote tree is missing a file. `github-retry.mjs` covers GitHub's misleading 400/401 throttling of a large blob write, network retries, tree verification before the branch ref moves, recursive-tree truncation fallback, and a real credential failure not being retried. `host.mjs` exercises the real Host plugin and its route/tool surface, including PAT storage, private-repository refusal, an incomplete push returning structured details without advancing the sync timestamp, version reporting, public release checks, simulated self-update through the plugin manager, the HMR remove/install fallback and restore of the previous tarball after a failed replacement, workspace-mapping feed and the WebServer required-auth policy on every browser route. `mapping.mjs` runs two homes with different project roots through the real host-path mapping: workspace id alignment, learned prefix rules, home-directory mapping, portable session cwds, an ungrouped session that keeps its original relative path, a mapped conflict resolution, a byte-identical no-op push after pull, an append that travels back, the workspace catalog being updated when a workspace is added, per-workspace mapping by original path, and the refusal of an old vault format. `update.mjs` covers version ordering, release metadata, update-mode selection and the public release request carrying no sync token.

`workspace-v3.mjs` covers DSH 0.4's version-3 workspace storage: deterministic portable environment ids, environment/change event rewriting that leaves unrelated Zstandard frames byte-identical, secondary-directory cwd tokens, a pull that keeps a device's own environment id, a no-op push when the two devices use different local environment ids, propagation of a newer environment directory list, and migration from a format-3 vault with a version-2 workspace registry.

## Known limits

- Only `session.v3` and `session.v4` log names are recognized. The current DSH release writes `session.v4.jsonl.zstd`.
- Files above 1 MiB are split into 1 MiB chunks, falling back to 512 KiB and then 256 KiB after repeated upload failures. GitHub's repository size limits still apply: chunking does not bypass the repository quota or move data to Git LFS. Smaller chunks use more API requests, so a very large push can reach GitHub's API rate limit; the plugin honors `Retry-After` and rate-limit reset headers and backs off, but the wait is not unlimited. Very large files are also read into memory while collecting or reassembling. A repository that used the earlier 8 MiB layout is re-chunked once on the next full push, after which every updated device follows the smaller recorded layout.
- Workspace records merge by id and session membership, not field by field inside a workspace record. A workspace's local environment id is preserved; environment directory lists use last-writer-wins by `updatedAt`, and each remote path is mapped to this device. A manual path rule applies only to a directory that does not already map through a local workspace. Remapping an already-imported workspace after changing its local path is not automatic.
- Workspace order follows this device's existing order. A changed workspace id is renamed locally on pull, but a device with matching local ids must pull before it pushes.
- A session log that diverged on two devices is not three-way merged; choose one copy.
- Sessions outside every directory of a synchronized workspace environment keep their original absolute cwd. Their project history still travels, but no workspace path mapping applies to them.
- Changing a session's working directory inside a session is not remapped by this version; when the old directory is missing on another device, DSH falls back to the mapped original project.
- A workspace registry update, including an id alignment or an added workspace, becomes visible only after DSH restarts. Pulled session logs are installed on disk immediately.
- The vault format is 4 for every mapped push. It adds DSH 0.4 workspace environments and portable session environment ids to format 3's chunk support. The plugin still reads formats 2 and 3. Repositories written by the upstream format-1 layout are refused rather than migrated. Format 4 requires plugin 1.4.0 or later on every device; older plugins refuse it instead of damaging their local workspace registry.
- Plugin 1.4.0 requires DSH `0.4.0-rc.1` or a later `0.4.x`. A device kept on DSH 0.3 must be upgraded before installing this plugin. Do not pull a format-4 vault into an older DSH installation.
- The in-panel updater does not replace a local `link:`/`file:` checkout. A release-tarball install or an unpinned Git install is updated by installing the latest release tarball; a Git install remains on Git only when it is pinned to a full commit. An older plugin without the update card must be updated once manually.
- The built-in OAuth device-flow sign-in does not implement refresh-token rotation. If an OAuth App issues expiring user tokens, sign in again when GitHub reports the token as expired; for unattended scheduled sync, prefer a personal access token or `gh` login.
- Automatic startup, scheduled and turn-end runs cannot prompt for the credential passphrase, so API-credential sync is an interactive panel operation.
- The plugin does not install pulled plugin packages. It only syncs the profile's inventory and configuration.
- GitHub Enterprise Server, SSH deploy keys and Git Credential Manager are not used by this plugin.

## Credits and license

This project is a modified fork of [`chenlie84/dsh-sync-station`](https://github.com/chenlie84/dsh-sync-station), which is MIT licensed. The original copyright and license text are retained in [LICENSE](LICENSE). The fork adds the left-sidebar and Settings surfaces, direct personal-access-token entry, private-repository enforcement, Persian UI, automatic cross-device workspace path mapping, a workspace catalog and per-workspace local-path fields, portable session cwds, DSH 0.4 workspace environment mapping with portable environment ids, resilient chunked large-file transport with verified pushes, an in-panel version check and updater, Windows-safe backup file names, correct GitHub preference merging, the `backups` GET route fix, conflict-safe pull behavior and additional tests and documentation.

MIT — see [LICENSE](LICENSE).
