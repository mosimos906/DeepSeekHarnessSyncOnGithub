/**
 * Browser half of DSH GitHub Sync.
 *
 * A left-sidebar panel (with a matching Settings section) for private GitHub
 * sync of sessions, workspaces, agent presets and plugin settings. The page
 * never talks to GitHub directly: a personal access token or OAuth device flow
 * is handed to the Host, which validates and stores it through DSH credentials.
 * The browser only sees the Host route's sanitized answer.
 *
 * Locale copy is registered with the DSH client locale service. The panel adds
 * Persian as a selectable language with English as its fallback, so switching
 * the interface language also localizes the sidebar entry.
 */

window.__ModuleLoader__.load({
  id: 'dsh-github-sync',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const ROUTE = '/plugins/dsh-github-sync'
    const PANEL_ID = 'github-sync'
    const NS = 'githubSync'

    const SECTIONS = [
      ['sessions', 'sessionsLabel', 'sessionsNote'],
      ['workspaces', 'workspacesLabel', 'workspacesNote'],
      ['presets', 'presetsLabel', 'presetsNote'],
      ['plugins', 'pluginsLabel', 'pluginsNote'],
      ['prompt', 'promptLabel', 'promptNote'],
      ['credentials', 'credentialsLabel', 'credentialsNote'],
      ['attachments', 'attachmentsLabel', 'attachmentsNote'],
    ]

    // ── dictionaries ─────────────────────────────────────────────────────────

    const EN = {
      panel: 'GitHub sync',
      settings: 'GitHub sync',
      title: 'GitHub sync',
      subtitle: 'Sync sessions, workspaces and plugin settings through your own private GitHub repository. Project files stay under your normal Git/IDE workflow.',
      language: 'Language',
      english: 'English',
      persian: 'فارسی',
      loading: 'Reading this device’s sync state…',
      retry: 'Retry',
      refresh: 'Refresh',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved.',
      cancel: 'Cancel',
      busyWorking: 'Working…',
      networkError: 'The network request failed.',
      errorHttp: 'HTTP {status}: the response was not JSON.',
      tokenRequired: 'Paste a GitHub token first.',
      credentialsMissing: 'No GitHub token was found.',
      tokenTooLong: 'That token is too long to be a GitHub credential.',
      credentialServiceMissing: 'This profile has no credential service, so the token cannot be stored.',
      authBadToken: 'GitHub rejected this token. Check that it is valid and has not expired.',
      authExpired: 'The GitHub sign-in code expired. Start sign-in again.',
      authDenied: 'The GitHub authorization was cancelled.',
      authDeviceFlow: 'Enable Device Flow in your OAuth App settings, then try again.',
      authBadResponse: 'GitHub returned an unexpected response. Try again.',
      authFailed: 'GitHub sign-in failed. Try again.',
      authMissingClient: 'No OAuth App Client ID is configured. Enter one to sign in.',
      authDeviceCode: 'Could not start GitHub sign-in. Check the Client ID and try again.',
      repoRequired: 'A connected private repository is required first.',
      pluginUpdateTitle: 'Plugin version',
      pluginUpdateHint: 'Shows the running GitHub Sync version and compares it with the latest public release. DSH may briefly stop and reload this plugin while updating.',
      pluginUpdateInstalled: 'Running version',
      pluginUpdateLatest: 'Latest release',
      pluginUpdateCheck: 'Check for updates',
      pluginUpdateChecking: 'Checking…',
      pluginUpdateUpdate: 'Update to {version}',
      pluginUpdateUpdating: 'Updating…',
      pluginUpdateUpToDate: 'You are using the latest release.',
      pluginUpdateAvailable: 'Version {version} is available.',
      pluginUpdateBadge: 'Update available',
      pluginUpdateAhead: 'This development build is newer than the latest release ({version}).',
      pluginUpdateCheckFailed: 'GitHub could not be checked: {reason}',
      pluginUpdateLocal: 'This installation is a local checkout; automatic update is unavailable. Update the checkout and restart DSH.',
      pluginUpdateManagerUnavailable: 'The DSH plugin manager is unavailable in this profile; update manually.',
      pluginUpdateBundleNotFound: 'DSH does not manage this plugin as a profile bundle; update manually.',
      pluginUpdateSourceUnavailable: 'DSH did not report the installation source; update manually.',
      pluginUpdateAssetMissing: 'The latest release does not include the plugin tarball.',
      pluginUpdateRestartNeeded: 'A newer version is already installed; restart DSH to use it.',
      pluginUpdateAlreadyRunning: 'A plugin update is already running.',
      pluginUpdateVersionUnavailable: 'The installed version could not be read.',
      pluginUpdateOpenRelease: 'Open release',
      pluginUpdateRunning: 'Updating the plugin to {version}…',
      pluginUpdateApplied: 'Plugin updated to {version}. Reloading the window…',
      pluginUpdateRestart: 'Plugin updated to {version}. Restart DSH to finish.',
      pluginUpdateFailed: 'Plugin update failed: {reason}',
      pluginUpdateCancelled: 'The plugin update was cancelled.',
      pluginUpdateUnknown: 'The update did not report a result. Check the Plugins page or restart DSH.',

      repo: 'Private repository',
      repoConnected: 'Connected',
      repoMissing: 'Missing',
      repoNotConnected: 'Not connected',
      repoNotConfigured: 'Not configured',
      repoPublicBadge: 'Public',
      repoReadOnlyBadge: 'Read-only',
      repoReadOnlyWarning: 'The connected GitHub token can read this repository but cannot write to it. Push is disabled; use a token with Contents read and write.',
      repoNotWritable: 'The connected token cannot write to this repository.',
      repoPlaceholder: 'owner/private-repo',
      createRepo: 'Create private repository',
      creatingRepo: 'Creating…',
      repoPublicWarning: 'This repository is public. GitHub sync never pushes to a public repository; make it private in GitHub before syncing.',
      repoCreateHelp: 'Create the repository on GitHub, or use the button above. This panel creates it as private and seeds an initial commit.',
      lastPush: 'Last push',
      remoteSessions: 'Repository sessions',
      localSessions: 'Local sessions',
      localData: 'Local data',
      deviceId: 'Device ID',
      githubCredential: 'GitHub credential',
      ready: 'Ready',
      missingCredential: 'Missing',
      notAvailable: '—',

      account: 'GitHub account',
      notSignedIn: 'No credential yet',
      credentialReady: 'Credential ready',
      credentialProblemBadge: 'Token problem',
      credentialProblem: 'The stored token could not be validated with GitHub. It may be expired, revoked, or missing access. Check it or enter a new token.',
      savedTokenNote: 'Saved personal access token',
      savedOAuthNote: 'Signed in with GitHub',
      credentialSource: 'Source',
      sourceCredential: 'DSH credential store ({name})',
      sourceEnv: 'Environment variable {name}',
      sourceGh: 'GitHub CLI (gh)',
      sourceConfig: 'Plugin configuration',
      sourceUnknown: 'Unknown',
      scopesLabel: 'Scopes: {scopes}',
      tokenKindLabel: 'Token type: {kind}',
      tokenKindFine: 'fine-grained personal access token',
      tokenKindClassic: 'classic personal access token',
      tokenKindOAuth: 'OAuth user token',
      tokenKindApp: 'GitHub App token',
      tokenKindUnknown: 'unknown',
      replaceNote: 'The source named above is still active and is not a saved token in this profile, so removing a saved token would not sign it out. Set the variable or sign out of GitHub CLI in its own tool instead.',
      removeToken: 'Remove saved token',
      removingToken: 'Removing…',
      tokenTitle: 'Use a personal access token',
      tokenHelp: 'Paste a token that can access the private repository. Fine-grained tokens need Contents: read and write. Add Repository creation: read and write only if this panel should create the repository; classic tokens need the repo scope.',
      tokenPlaceholder: 'Paste a token (hidden)',
      saveToken: 'Save token',
      savingToken: 'Checking token…',
      tokenSaved: 'Token verified and stored.',
      tokenPrivacyNote: 'The token goes only from this device to GitHub and is stored by DSH’s credential service. It is not written into synced preferences. If API credential sync is enabled, the credentials document is encrypted with your passphrase before upload.',
      useDifferentToken: 'Use a different token',
      oauthTitle: 'Sign in with GitHub',
      oauthHelp: 'Advanced: use an OAuth App you own. Create one at GitHub → Settings → Developer settings → OAuth Apps, enable Device Flow, then paste its Client ID here. This app requests the repo and read:user scopes.',
      oauthClientId: 'OAuth App Client ID',
      oauthClientIdPlaceholder: 'Client ID from your OAuth App',
      oauthClientIdRequired: 'Enter the Client ID of your OAuth App first.',
      startGithubSignIn: 'Start sign-in',
      startingGithubSignIn: 'Starting…',
      deviceCodeInstruction: 'Open the verification page and enter this code:',
      deviceCodeUrl: 'Open the GitHub device page',
      waitingForAuth: 'Waiting for authorization…',
      authorized: 'Signed in.',
      authTimeout: 'Authorization timed out. Start again.',
      oauthWarning: 'An OAuth token with the repo scope can read and write every private repository you can access. Use a fine-grained token when you need least privilege.',
      guideTitle: 'How to give this plugin private repository access',
      guideStep1: 'On GitHub, open Settings → Developer settings → Personal access tokens.',
      guideStep2: 'For a fine-grained token, set Contents to read and write (Metadata is read-only). Add Repository creation read and write only if this panel should create the repository. For a classic token, select the repo scope.',
      guideStep3: 'Paste the token above, save it, and enter the private repository as owner/name.',
      guideFineGrainedLink: 'Create a fine-grained token',
      guideClassicLink: 'Create a classic token',
      guideOAuthLink: 'Create an OAuth App',
      guideDocsHint: 'Full guides: docs/GITHUB-ACCESS.md (English) and docs/GITHUB-ACCESS.fa.md (فارسی).',
      workspacePathsTitle: 'Workspace path mapping',
      workspacePathsHint: 'Workspaces published by the first device are listed below with their original paths. Enter a local folder for any workspace that still needs one. Mappings apply only to this device; the repository keeps the full list in storages/workspace-catalog.json. A pull that changes the workspace registry needs a DSH restart.',
      workspacePrefixRulesTitle: 'Prefix rules (optional)',
      workspacePrefixRulesHint: 'A prefix rule maps a whole remote project root to a local root and is useful when several workspaces share a root. Use a more specific rule to override or repair an automatic mapping. Prefix rules stay on this device.',
      workspaceListRefresh: 'Refresh list',
      workspaceListLoading: 'Reading workspaces from GitHub…',
      workspaceListUnavailable: 'Connect a private repository to load the workspace list.',
      workspaceListNotReady: 'The workspace list is not available right now. Refresh after the repository connection is ready.',
      workspaceListEmpty: 'The repository does not list any workspaces yet. Push from the first device to publish the list.',
      workspaceListError: 'Could not read repository workspaces: {reason}',
      workspaceNeedsLocalPath: 'Needs a local path.',
      workspaceMappedAutomatically: 'Mapped automatically. Add a more specific prefix rule to override it.',
      workspaceMappedLocally: 'Matched to an existing local workspace. Change that DSH workspace to use another folder.',
      workspaceMappedByRule: 'Mapped by a prefix rule.',
      workspaceRuleNeedsEdit: 'A prefix rule matches this workspace, but the mapped path cannot be used. Edit the rule under Prefix rules.',
      workspaceLocalPathLabel: 'Local path',
      workspaceLocalPathPlaceholder: 'D:/Projects/MyProject',
      workspaceSavePaths: 'Save workspace paths',
      workspacePathsSaving: 'Saving…',
      workspacePathsSaved: 'Workspace paths saved.',
      workspacePathsUnchanged: 'No workspace path changes to save.',
      workspacePathsSaveFailed: 'Saving workspace paths failed. See the message at the top for the reason.',
      remotePrefix: 'Remote path prefix',
      localPrefix: 'Local path prefix',
      remotePrefixPlaceholder: 'For example C:/Users/Me/Projects',
      localPrefixPlaceholder: 'For example D:/Work',
      addPathRule: 'Add rule',
      noPathRules: 'No path rules yet.',
      removeRule: 'Remove',
      pathRuleSaved: 'Workspace path rule saved.',
      pathRuleRemoved: 'Workspace path rule removed.',
      pathRuleIncomplete: 'Enter both a remote prefix and a local prefix.',
      mappingNeedsWorkspaces: 'Sessions are on while Workspaces is off. Path mapping needs the workspace registry; turn Workspaces back on, or turn Sessions off.',

      pushSection: 'Push and pull',
      preview: 'Preview session changes',
      previewing: 'Comparing…',
      push: 'Push to GitHub',
      pushing: 'Pushing…',
      pull: 'Pull from GitHub',
      pulling: 'Pulling…',
      passphrase: 'Credential encryption passphrase',
      passphraseNote: 'Only needed when API credentials are enabled. The passphrase is not saved; a credential-bearing push or pull stops before writing anything until it is entered.',
      passphrasePlaceholder: 'At least 8 characters, used only for this run',
      lastSync: 'Last successful sync: {time} ({direction})',
      lastSyncPush: 'push',
      lastSyncPull: 'pull',
      diffTitle: 'Session differences',
      diffSummary: 'Pull: {pull} · Push: {push} · Conflicts: {conflicts}',
      diffScope: 'This preview compares session history and workspace mapping. Presets, plugins and other profile files are compared during push and pull.',
      diffPull: 'Pull',
      diffPush: 'Push',
      planNoChange: 'No session differences between this device and the repository.',
      remoteNew: 'New in repository · {events} events',
      remoteAhead: 'Repository is longer: {local} → {remote} events',
      localNew: 'Local only · {events} events',
      localAhead: 'Local is longer: {remote} → {local} events',
      conflictTitle: 'Divergent histories',
      conflictNote: 'Both sides have events the other lacks: local {local}, repository {remote}.',
      keepLocal: 'Keep local',
      keepRemote: 'Use repository',
      resolving: 'Resolving…',

      syncContent: 'What travels',
      syncContentHint: 'Project files and source code are never synced; update them with your normal Git/IDE flow. Sessions and workspaces are on by default. Credentials are off by default and require a passphrase.',
      sessionsLabel: 'Sessions and message history',
      sessionsNote: 'Session logs are grouped by session id and compared by their append-only history.',
      workspacesLabel: 'Workspaces, environments, order, archive and pins',
      workspacesNote: 'Workspace records and their DSH 0.4 environment directories are merged by workspace id; each device keeps its own environment id and local paths.',
      presetsLabel: 'Agent presets',
      presetsNote: 'Files under ~/.dsh/.agent-presets.',
      pluginsLabel: 'Plugin inventory and enabled settings',
      pluginsNote: 'The profile package.json and cordis.patch.yml. Plugin packages themselves are not transferred.',
      promptLabel: 'Custom prompt layer',
      promptNote: 'The user-level prompt-inject.md file.',
      credentialsLabel: 'API credentials (encrypted)',
      credentialsNote: 'AES-256-GCM only, using a passphrase that is never stored.',
      attachmentsLabel: 'Attachments',
      attachmentsNote: 'Images and file attachments; large, so off by default.',

      autoPullOnStart: 'Pull when DSH starts',
      autoPullNote: 'If this device was offline, align with the repository when DSH next starts.',
      backgroundSync: 'Scheduled sync',
      backgroundSyncOff: 'Run in the background on a fixed interval or at a fixed time each day.',
      scheduleOnNote: 'Runs in the background and skips a run while another session is active.',
      scheduleDaily: 'Daily at a fixed time',
      scheduleInterval: 'Every N minutes',
      scheduleTime: 'Time',
      scheduleMinutes: 'Minutes',
      scheduleMode: 'Action',
      pushOnly: 'Push only',
      pullOnly: 'Pull only',
      catchUp: 'Catch up missed runs',
      catchUpNote: 'If DSH was not running at the scheduled time, run once after the next start.',
      branch: 'Branch',
      branchNote: 'Git branch used for the vault.',
      keepBackups: 'Backups to keep',
      deviceName: 'This device’s name',
      deviceNamePlaceholder: 'For example, Work laptop',
      saveDeviceName: 'Save name',
      automation: 'Automation',
      deviceSection: 'Device and branch',
      backups: 'Local backups',
      pruneBackups: 'Prune old backups',
      viewBackups: 'View',
      noBackups: 'No backups yet. A pull copies replaced files here first.',
      backupsNote: 'Before a pull replaces a file, it is copied here. Restoring puts it back at its original path.',
      restore: 'Restore',

      preferencesSaved: 'Saved.',
      previewDone: 'Session comparison complete.',
      previewUnresolved: 'Some repository workspaces need a local path mapping: {names}. A pull will skip them until you create a matching local workspace or add a path rule.',
      vaultFormatError: 'This repository uses a vault format this build cannot read. Update the GitHub sync plugin on every device; a format-1 repository needs a fresh private repository.',
      mappingNeedsWorkspacesError: 'Workspaces must be enabled while Sessions is on. Enable Workspaces or disable Sessions, then try again.',
      workspaceIdentityError: 'A local workspace looks like the same project as one in the repository. Pull first so the plugin can align their IDs and paths, then push again.',
      conflictPathMismatchError: 'This session is stored at different project paths locally and in the repository. Pull first, then resolve the conflict.',
      conflictLocalizationError: "The session's project path could not be mapped to a local workspace. Create the matching local workspace or add a path rule, then resolve again.",
      invalidManifestError: 'The repository manifest could not be read. Nothing was installed.',
      credentialsPassphraseError: 'Credential sync needs its encryption passphrase. Enter it and try again; nothing was transferred.',
      pushedVerified: 'Push complete and verified: {written} files written, {skipped} unchanged files skipped.',
      pushedAdaptive: 'The connection was interrupted; the push recovered automatically using {size} chunks.',
      pushNotVerified: 'The server did not confirm remote verification, so this push is treated as incomplete. Preview and push again.',
      pushIncompleteError: 'Push stopped before uploading anything because some selected items could not be collected. Fix the items below or disable their section, then push again.',
      pushVerificationError: 'The remote repository did not match the files this push uploaded, so the push was not treated as complete. Check the items below and push again.',
      pushedNoChange: 'Nothing changed; no new commit was created.',
      pushedChunked: 'Large files: {files} stored as {chunks} chunks.',
      pulled: 'Pulled: {installed} installed, {staged} staged.',
      pulledFailed: 'Pulled: {installed} installed, {staged} staged, {failed} failed.',
      pullFailures: '{count} repository file(s) could not be installed:',
      repoCreated: 'Created private repository {repo}.',
      repoExists: 'The repository already exists: {repo}.',
      resolved: 'Resolved session {id}; kept the local copy.',
      resolvedRemote: 'Resolved session {id}; kept the repository copy.',
      restored: 'Restored {path}.',
      tokenRemoved: 'Saved token removed.',
      loginCompleted: 'Signed in as @{login}.',
      pruneDone: 'Removed {removed} old backups.',
      unresolvedWorkspaces: '{count} workspace(s) were skipped because no local path could be mapped: {names}. Create a matching local workspace (same title and folder name), or add a path rule, then pull again.',
      restartToApply: 'Restart DSH to apply the workspace registry changes.',
    }

    const FA = {
      panel: 'همگام‌سازی گیت‌هاب',
      settings: 'همگام‌سازی گیت‌هاب',
      title: 'همگام‌سازی گیت‌هاب',
      subtitle: 'نشست‌ها، فضاهای کاری و تنظیمات افزونه‌ها را از طریق مخزن خصوصی گیت‌هاب خودتان همگام کنید. فایل‌های پروژه در روند معمول Git/IDE شما باقی می‌مانند.',
      language: 'زبان',
      english: 'English',
      persian: 'فارسی',
      loading: 'در حال خواندن وضعیت همگام‌سازی این دستگاه…',
      retry: 'تلاش دوباره',
      refresh: 'به‌روزرسانی',
      save: 'ذخیره',
      saving: 'در حال ذخیره…',
      saved: 'ذخیره شد.',
      cancel: 'انصراف',
      busyWorking: 'در حال انجام…',
      networkError: 'درخواست شبکه ناموفق بود.',
      errorHttp: 'HTTP {status}: پاسخ JSON نبود.',
      tokenRequired: 'ابتدا یک توکن گیت‌هاب جای‌گذاری کنید.',
      credentialsMissing: 'هیچ توکن گیت‌هابی پیدا نشد.',
      tokenTooLong: 'این توکن برای یک اعتبارنامه گیت‌هاب بیش از حد طولانی است.',
      credentialServiceMissing: 'این پروفایل سرویس اعتبارنامه ندارد، بنابراین توکن ذخیره نمی‌شود.',
      authBadToken: 'گیت‌هاب این توکن را رد کرد. بررسی کنید که معتبر باشد و منقضی نشده باشد.',
      authExpired: 'کد ورود گیت‌هاب منقضی شد. ورود را دوباره شروع کنید.',
      authDenied: 'اجازه‌دهی گیت‌هاب لغو شد.',
      authDeviceFlow: 'Device Flow را در تنظیمات OAuth App خود فعال کنید و دوباره تلاش کنید.',
      authBadResponse: 'گیت‌هاب پاسخ غیرمنتظره‌ای برگرداند. دوباره تلاش کنید.',
      authFailed: 'ورود به گیت‌هاب ناموفق بود. دوباره تلاش کنید.',
      authMissingClient: 'هیچ Client ID برای OAuth App پیکربندی نشده است. برای ورود یکی وارد کنید.',
      authDeviceCode: 'شروع ورود گیت‌هاب ممکن نشد. Client ID را بررسی و دوباره تلاش کنید.',
      repoRequired: 'ابتدا یک مخزن خصوصی متصل لازم است.',
      pluginUpdateTitle: 'نسخهٔ افزونه',
      pluginUpdateHint: 'نسخهٔ در حال اجرای همگام‌سازی گیت‌هاب را با آخرین انتشار عمومی مقایسه می‌کند. DSH ممکن است هنگام به‌روزرسانی این افزونه را لحظه‌ای متوقف و دوباره بارگذاری کند.',
      pluginUpdateInstalled: 'نسخهٔ در حال اجرا',
      pluginUpdateLatest: 'آخرین انتشار',
      pluginUpdateCheck: 'بررسی به‌روزرسانی',
      pluginUpdateChecking: 'در حال بررسی…',
      pluginUpdateUpdate: 'به‌روزرسانی به {version}',
      pluginUpdateUpdating: 'در حال به‌روزرسانی…',
      pluginUpdateUpToDate: 'از آخرین نسخه استفاده می‌کنید.',
      pluginUpdateAvailable: 'نسخهٔ {version} موجود است.',
      pluginUpdateBadge: 'به‌روزرسانی موجود است',
      pluginUpdateAhead: 'این نسخهٔ توسعه‌ای از آخرین انتشار ({version}) جدیدتر است.',
      pluginUpdateCheckFailed: 'بررسی گیت‌هاب ممکن نشد: {reason}',
      pluginUpdateLocal: 'این نسخه از یک checkout محلی نصب شده است؛ به‌روزرسانی خودکار ممکن نیست. checkout را به‌روز و DSH را دوباره شروع کنید.',
      pluginUpdateManagerUnavailable: 'مدیر افزونهٔ DSH در این پروفایل در دسترس نیست؛ به‌صورت دستی به‌روز کنید.',
      pluginUpdateBundleNotFound: 'DSH این افزونه را به‌عنوان bundle پروفایل مدیریت نمی‌کند؛ به‌صورت دستی به‌روز کنید.',
      pluginUpdateSourceUnavailable: 'DSH منبع نصب را گزارش نکرد؛ به‌صورت دستی به‌روز کنید.',
      pluginUpdateAssetMissing: 'آخرین انتشار بستهٔ tgz افزونه را ندارد.',
      pluginUpdateRestartNeeded: 'نسخهٔ جدیدتر از قبل نصب شده است؛ برای استفاده DSH را دوباره شروع کنید.',
      pluginUpdateAlreadyRunning: 'یک به‌روزرسانی افزونه در حال اجراست.',
      pluginUpdateVersionUnavailable: 'نسخهٔ نصب‌شده خوانده نشد.',
      pluginUpdateOpenRelease: 'باز کردن انتشار',
      pluginUpdateRunning: 'به‌روزرسانی افزونه به {version}…',
      pluginUpdateApplied: 'افزونه به {version} به‌روز شد. پنجره در حال بارگذاری مجدد است…',
      pluginUpdateRestart: 'افزونه به {version} به‌روز شد. برای اتمام DSH را دوباره شروع کنید.',
      pluginUpdateFailed: 'به‌روزرسانی افزونه ناموفق بود: {reason}',
      pluginUpdateCancelled: 'به‌روزرسانی افزونه لغو شد.',
      pluginUpdateUnknown: 'به‌روزرسانی نتیجه‌ای گزارش نکرد. صفحهٔ Plugins را بررسی یا DSH را دوباره شروع کنید.',

      repo: 'مخزن خصوصی',
      repoConnected: 'متصل',
      repoMissing: 'وجود ندارد',
      repoNotConnected: 'متصل نیست',
      repoNotConfigured: 'پیکربندی نشده',
      repoPublicBadge: 'عمومی',
      repoReadOnlyBadge: 'فقط خواندنی',
      repoReadOnlyWarning: 'توکن گیت‌هاب متصل می‌تواند این مخزن را بخواند اما اجازه نوشتن ندارد. ارسال غیرفعال است؛ از توکنی با دسترسی Contents read and write استفاده کنید.',
      repoNotWritable: 'توکن متصل اجازه نوشتن در این مخزن را ندارد.',
      repoPlaceholder: 'owner/private-repo',
      createRepo: 'ساخت مخزن خصوصی',
      creatingRepo: 'در حال ساخت…',
      repoPublicWarning: 'این مخزن عمومی است. همگام‌سازی گیت‌هاب هرگز در مخزن عمومی چیزی نمی‌نویسد؛ پیش از همگام‌سازی آن را در گیت‌هاب خصوصی کنید.',
      repoCreateHelp: 'مخزن را در گیت‌هاب بسازید یا از دکمه بالا استفاده کنید. این پنل آن را خصوصی می‌سازد و یک commit اولیه اضافه می‌کند.',
      lastPush: 'آخرین ارسال',
      remoteSessions: 'نشست‌های مخزن',
      localSessions: 'نشست‌های محلی',
      localData: 'حجم داده محلی',
      deviceId: 'شناسه دستگاه',
      githubCredential: 'اعتبارنامه گیت‌هاب',
      ready: 'آماده',
      missingCredential: 'موجود نیست',
      notAvailable: '—',

      account: 'حساب گیت‌هاب',
      notSignedIn: 'هنوز اعتبارنامه‌ای ثبت نشده',
      credentialReady: 'اعتبارنامه آماده است',
      credentialProblemBadge: 'مشکل توکن',
      credentialProblem: 'توکن ذخیره‌شده با گیت‌هاب تأیید نشد. ممکن است منقضی، باطل‌شده یا بدون دسترسی لازم باشد. آن را بررسی کنید یا توکن تازه‌ای وارد کنید.',
      savedTokenNote: 'توکن دسترسی شخصی ذخیره‌شده',
      savedOAuthNote: 'ورود با گیت‌هاب',
      credentialSource: 'منبع',
      sourceCredential: 'مخزن اعتبارنامه DSH ({name})',
      sourceEnv: 'متغیر محیطی {name}',
      sourceGh: 'خط فرمان گیت‌هاب (gh)',
      sourceConfig: 'پیکربندی افزونه',
      sourceUnknown: 'نامشخص',
      scopesLabel: 'دامنه‌ها: {scopes}',
      tokenKindLabel: 'نوع توکن: {kind}',
      tokenKindFine: 'توکن دسترسی شخصی ریزدانه',
      tokenKindClassic: 'توکن دسترسی شخصی کلاسیک',
      tokenKindOAuth: 'توکن کاربر OAuth',
      tokenKindApp: 'توکن GitHub App',
      tokenKindUnknown: 'نامشخص',
      replaceNote: 'منبعی که در بالا آمده هنوز فعال است و توکن ذخیره‌شده در این پروفایل نیست؛ بنابراین حذف توکن ذخیره‌شده آن را خارج نمی‌کند. آن متغیر را تغییر دهید یا در ابزار خودش از GitHub CLI خارج شوید.',
      removeToken: 'حذف توکن ذخیره‌شده',
      removingToken: 'در حال حذف…',
      tokenTitle: 'استفاده از توکن دسترسی شخصی',
      tokenHelp: 'توکنی جای‌گذاری کنید که به مخزن خصوصی دسترسی دارد. توکن‌های ریزدانه به Contents: read and write نیاز دارند. فقط اگر می‌خواهید همین پنل مخزن را بسازد، Repository creation: read and write را هم اضافه کنید. توکن‌های کلاسیک به دامنه repo نیاز دارند.',
      tokenPlaceholder: 'توکن را جای‌گذاری کنید (پنهان است)',
      saveToken: 'ذخیره توکن',
      savingToken: 'در حال بررسی توکن…',
      tokenSaved: 'توکن تأیید و ذخیره شد.',
      tokenPrivacyNote: 'توکن فقط از همین دستگاه و مستقیم به گیت‌هاب فرستاده می‌شود و در سرویس اعتبارنامه DSH ذخیره می‌شود. در تنظیمات همگام‌شده نوشته نمی‌شود. اگر همگام‌سازی اعتبارنامه‌های API فعال باشد، سند اعتبارنامه‌ها پیش از بارگذاری با گذرواژه شما رمزگذاری می‌شود.',
      useDifferentToken: 'استفاده از توکن دیگر',
      oauthTitle: 'ورود با گیت‌هاب',
      oauthHelp: 'پیشرفته: از یک OAuth App متعلق به خودتان استفاده کنید. در گیت‌هاب → Settings → Developer settings → OAuth Apps یک برنامه بسازید، Device Flow را فعال کنید و Client ID آن را اینجا جای‌گذاری کنید. این برنامه دامنه‌های repo و read:user را درخواست می‌کند.',
      oauthClientId: 'Client ID برنامه OAuth',
      oauthClientIdPlaceholder: 'Client ID از OAuth App شما',
      oauthClientIdRequired: 'ابتدا Client ID برنامه OAuth خود را وارد کنید.',
      startGithubSignIn: 'شروع ورود',
      startingGithubSignIn: 'در حال شروع…',
      deviceCodeInstruction: 'صفحه تأیید را باز کنید و این کد را وارد کنید:',
      deviceCodeUrl: 'باز کردن صفحه دستگاه گیت‌هاب',
      waitingForAuth: 'در انتظار تأیید…',
      authorized: 'وارد شدید.',
      authTimeout: 'زمان تأیید به پایان رسید. دوباره شروع کنید.',
      oauthWarning: 'توکن OAuth با دامنه repo می‌تواند همه مخازن خصوصی در دسترس شما را بخواند و تغییر دهد. برای حداقل دسترسی، از توکن ریزدانه استفاده کنید.',
      guideTitle: 'چطور دسترسی مخزن خصوصی را به این افزونه بدهیم',
      guideStep1: 'در گیت‌هاب به Settings → Developer settings → Personal access tokens بروید.',
      guideStep2: 'برای توکن ریزدانه، Contents را روی read/write و Metadata را روی read بگذارید. فقط اگر پنل باید مخزن را بسازد، Repository creation را روی read/write بگذارید. برای توکن کلاسیک، دامنه repo را انتخاب کنید.',
      guideStep3: 'توکن را در کادر بالا جای‌گذاری و ذخیره کنید و مخزن خصوصی را به شکل owner/name وارد کنید.',
      guideFineGrainedLink: 'ساخت توکن ریزدانه',
      guideClassicLink: 'ساخت توکن کلاسیک',
      guideOAuthLink: 'ساخت OAuth App',
      guideDocsHint: 'راهنمای کامل: docs/GITHUB-ACCESS.fa.md (فارسی) و docs/GITHUB-ACCESS.md (English).',
      workspacePathsTitle: 'نقشه مسیر فضاهای کاری',
      workspacePathsHint: 'فضاهای کاری منتشرشده توسط دستگاه اول همراه با مسیر اولیه در زیر آمده‌اند. برای هر موردی که هنوز مسیر ندارد، پوشهٔ محلی را وارد کنید. نقشه‌ها فقط مخصوص این دستگاه‌اند؛ مخزن فهرست کامل را در storages/workspace-catalog.json نگه می‌دارد. دریافت تغییری در فهرست فضاهای کاری نیازمند راه‌اندازی مجدد DSH است.',
      workspacePrefixRulesTitle: 'قاعده‌های پیشوند (اختیاری)',
      workspacePrefixRulesHint: 'قاعدهٔ پیشوند یک ریشهٔ پروژهٔ راه دور را به یک ریشهٔ محلی نگاشت می‌کند و وقتی چند فضای کاری یک ریشهٔ مشترک دارند مفید است. برای جایگزینی یا اصلاح نقشه‌برداری خودکار، از یک قاعدهٔ دقیق‌تر استفاده کنید. قاعده‌ها فقط روی این دستگاه می‌مانند.',
      workspaceListRefresh: 'به‌روزرسانی فهرست',
      workspaceListLoading: 'در حال خواندن فضاهای کاری از گیت‌هاب…',
      workspaceListUnavailable: 'برای بارگذاری فهرست فضاهای کاری، یک مخزن خصوصی متصل کنید.',
      workspaceListNotReady: 'فهرست فضاهای کاری اکنون در دسترس نیست. پس از آماده‌شدن اتصال مخزن، دوباره به‌روزرسانی کنید.',
      workspaceListEmpty: 'هنوز هیچ فضای کاری‌ای در مخزن ثبت نشده است. از دستگاه اول ارسال کنید تا فهرست ساخته شود.',
      workspaceListError: 'خواندن فضاهای کاری مخزن ممکن نشد: {reason}',
      workspaceNeedsLocalPath: 'به مسیر محلی نیاز دارد.',
      workspaceMappedAutomatically: 'به‌صورت خودکار نقشه‌برداری شد. برای جایگزینی، یک قاعدهٔ پیشوند دقیق‌تر اضافه کنید.',
      workspaceMappedLocally: 'به یک فضای کاری محلی موجود تطبیق داده شد. برای تغییر پوشه، خود آن فضای کاری DSH را ویرایش کنید.',
      workspaceMappedByRule: 'با یک قاعدهٔ پیشوند نقشه‌برداری شد.',
      workspaceRuleNeedsEdit: 'یک قاعدهٔ پیشوند با این فضای کاری منطبق است، اما مسیر نگاشت‌شده قابل استفاده نیست. قاعده را در بخش «قاعده‌های پیشوند» ویرایش کنید.',
      workspaceLocalPathLabel: 'مسیر محلی',
      workspaceLocalPathPlaceholder: 'D:/Projects/MyProject',
      workspaceSavePaths: 'ذخیرهٔ مسیر فضاهای کاری',
      workspacePathsSaving: 'در حال ذخیره…',
      workspacePathsSaved: 'مسیر فضاهای کاری ذخیره شد.',
      workspacePathsUnchanged: 'تغییری برای ذخیرهٔ مسیر فضاهای کاری نیست.',
      workspacePathsSaveFailed: 'ذخیرهٔ مسیر فضاهای کاری ناموفق بود. دلیل را در پیام بالای صفحه ببینید.',
      remotePrefix: 'پیشوند مسیر راه دور',
      localPrefix: 'پیشوند مسیر محلی',
      remotePrefixPlaceholder: 'مثلاً C:/Users/Me/Projects',
      localPrefixPlaceholder: 'مثلاً D:/Work',
      addPathRule: 'افزودن قاعده',
      noPathRules: 'هنوز قاعده مسیری ثبت نشده.',
      removeRule: 'حذف',
      pathRuleSaved: 'قاعده مسیر فضای کاری ذخیره شد.',
      pathRuleRemoved: 'قاعده مسیر فضای کاری حذف شد.',
      pathRuleIncomplete: 'پیشوند مسیر راه دور و مقصد محلی را هر دو وارد کنید.',
      mappingNeedsWorkspaces: 'نشست‌ها روشن‌اند اما فضاهای کاری خاموش است. نقشه مسیر به فهرست فضاهای کاری نیاز دارد؛ فضاهای کاری را دوباره روشن کنید یا نشست‌ها را خاموش کنید.',

      pushSection: 'ارسال و دریافت',
      preview: 'پیش‌نمایش تغییرات نشست‌ها',
      previewing: 'در حال مقایسه…',
      push: 'ارسال به گیت‌هاب',
      pushing: 'در حال ارسال…',
      pull: 'دریافت از گیت‌هاب',
      pulling: 'در حال دریافت…',
      passphrase: 'گذرواژه رمزگذاری اعتبارنامه‌ها',
      passphraseNote: 'فقط وقتی لازم است که همگام‌سازی اعتبارنامه‌های API فعال باشد. گذرواژه ذخیره نمی‌شود؛ ارسال یا دریافت حاوی اعتبارنامه تا واردکردن آن هیچ چیزی نمی‌نویسد.',
      passphrasePlaceholder: 'حداقل ۸ نویسه، فقط برای همین اجرا',
      lastSync: 'آخرین همگام‌سازی موفق: {time} ({direction})',
      lastSyncPush: 'ارسال',
      lastSyncPull: 'دریافت',
      diffTitle: 'تفاوت‌های نشست‌ها',
      diffSummary: 'دریافت: {pull} · ارسال: {push} · تداخل: {conflicts}',
      diffScope: 'این پیش‌نمایش تاریخچه نشست‌ها و نقشه مسیر فضاهای کاری را مقایسه می‌کند. پیش‌تنظیم‌ها، افزونه‌ها و سایر فایل‌های پروفایل هنگام ارسال و دریافت مقایسه می‌شوند.',
      diffPull: 'دریافت',
      diffPush: 'ارسال',
      planNoChange: 'هیچ تفاوت نشستی میان این دستگاه و مخزن نیست.',
      remoteNew: 'جدید در مخزن · {events} رویداد',
      remoteAhead: 'نسخه مخزن بلندتر است: {local} → {remote} رویداد',
      localNew: 'فقط محلی · {events} رویداد',
      localAhead: 'نسخه محلی بلندتر است: {remote} → {local} رویداد',
      conflictTitle: 'تاریخ‌های واگرا',
      conflictNote: 'هر دو طرف رویدادهایی دارند که طرف دیگر ندارد: محلی {local}، مخزن {remote}.',
      keepLocal: 'نگه‌داشتن نسخه محلی',
      keepRemote: 'استفاده از نسخه مخزن',
      resolving: 'در حال حل تداخل…',

      syncContent: 'چه چیزهایی منتقل می‌شود',
      syncContentHint: 'فایل‌های پروژه و کد منبع هرگز همگام نمی‌شوند؛ آن‌ها را با روند معمول Git/IDE خود به‌روز کنید. نشست‌ها و فضاهای کاری به‌طور پیش‌فرض روشن‌اند. اعتبارنامه‌ها پیش‌فرض خاموش‌اند و به گذرواژه نیاز دارند.',
      sessionsLabel: 'نشست‌ها و تاریخچه پیام‌ها',
      sessionsNote: 'گزارش‌های نشست بر اساس شناسه نشست گروه‌بندی و با تاریخچه فقط-افزودنی مقایسه می‌شوند.',
      workspacesLabel: 'فضاهای کاری، محیط‌ها، ترتیب، بایگانی و سنجاق‌ها',
      workspacesNote: 'رکوردهای فضای کاری و پوشه‌های محیط DSH 0.4 آن‌ها با شناسهٔ فضای کاری ادغام می‌شوند؛ هر دستگاه شناسهٔ محیط و مسیرهای محلی خودش را نگه می‌دارد.',
      presetsLabel: 'پیش‌تنظیم‌های عامل',
      presetsNote: 'فایل‌های زیر ~/.dsh/.agent-presets.',
      pluginsLabel: 'فهرست افزونه‌ها و تنظیمات فعال‌سازی',
      pluginsNote: 'فایل‌های package.json و cordis.patch.yml پروفایل. خود بسته‌های افزونه منتقل نمی‌شوند.',
      promptLabel: 'لایه دستور سفارشی',
      promptNote: 'فایل prompt-inject.md در سطح کاربر.',
      credentialsLabel: 'اعتبارنامه‌های API (رمزگذاری‌شده)',
      credentialsNote: 'فقط با AES-256-GCM و گذرواژه‌ای که هرگز ذخیره نمی‌شود.',
      attachmentsLabel: 'پیوست‌ها',
      attachmentsNote: 'تصاویر و پیوست‌های فایل؛ حجم زیاد، پیش‌فرض خاموش.',

      autoPullOnStart: 'دریافت هنگام شروع DSH',
      autoPullNote: 'اگر دستگاه آفلاین بوده، هنگام شروع بعدی DSH با مخزن همگام شود.',
      backgroundSync: 'همگام‌سازی زمان‌بندی‌شده',
      backgroundSyncOff: 'اجرای پس‌زمینه با فاصله ثابت یا در یک ساعت مشخص هر روز.',
      scheduleOnNote: 'در پس‌زمینه اجرا می‌شود و اگر نشست دیگری در حال اجرا باشد، آن نوبت را رد می‌کند.',
      scheduleDaily: 'هر روز در ساعت مشخص',
      scheduleInterval: 'هر N دقیقه',
      scheduleTime: 'ساعت',
      scheduleMinutes: 'دقیقه',
      scheduleMode: 'کار',
      pushOnly: 'فقط ارسال',
      pullOnly: 'فقط دریافت',
      catchUp: 'جبران اجراهای ازدست‌رفته',
      catchUpNote: 'اگر DSH در زمان مقرر روشن نبود، پس از شروع بعدی یک بار اجرا شود.',
      branch: 'شاخه',
      branchNote: 'شاخه گیت مورد استفاده مخزن.',
      keepBackups: 'تعداد پشتیبان‌های نگه‌داشته‌شده',
      deviceName: 'نام این دستگاه',
      deviceNamePlaceholder: 'مثلاً لپ‌تاپ کار',
      saveDeviceName: 'ذخیره نام',
      automation: 'خودکارسازی',
      deviceSection: 'دستگاه و شاخه',
      backups: 'پشتیبان‌های محلی',
      pruneBackups: 'حذف پشتیبان‌های قدیمی',
      viewBackups: 'نمایش',
      noBackups: 'هنوز پشتیبانی وجود ندارد. دریافت پیش از جایگزینی هر فایل، از آن پشتیبان می‌گیرد.',
      backupsNote: 'پیش از جایگزینی هر فایل در دریافت، نسخه‌ای اینجا ذخیره می‌شود. بازگردانی، فایل را به مسیر اصلی برمی‌گرداند.',
      restore: 'بازگردانی',

      preferencesSaved: 'ذخیره شد.',
      previewDone: 'مقایسه نشست‌ها کامل شد.',
      previewUnresolved: 'برخی فضاهای کاری مخزن به نقشه مسیر محلی نیاز دارند: {names}. دریافت آن‌ها را رد می‌کند تا زمانی که یک فضای کاری محلی منطبق بسازید یا یک قاعده مسیر اضافه کنید.',
      vaultFormatError: 'این مخزن از قالبی استفاده می‌کند که این نسخه نمی‌تواند بخواند. افزونهٔ همگام‌سازی گیت‌هاب را روی همهٔ دستگاه‌ها به‌روز کنید؛ مخزن قالب ۱ باید تازه ساخته شود.',
      mappingNeedsWorkspacesError: 'وقتی نشست‌ها روشن‌اند، بخش فضاهای کاری هم باید روشن باشد. فضاهای کاری را روشن یا نشست‌ها را خاموش کنید و دوباره تلاش کنید.',
      workspaceIdentityError: 'یک فضای کاری محلی شبیه همان پروژه در مخزن به نظر می‌رسد. اول دریافت کنید تا شناسه و مسیرها هم‌تراز شوند، سپس دوباره ارسال کنید.',
      conflictPathMismatchError: 'این نشست به‌صورت محلی و در مخزن در مسیرهای پروژه متفاوتی قرار دارد. اول دریافت کنید، سپس تداخل را حل کنید.',
      conflictLocalizationError: 'مسیر پروژه این نشست به فضای کاری محلی نگاشت نشد. فضای کاری محلی منطبق را بسازید یا یک قاعده مسیر اضافه کنید و دوباره حل کنید.',
      invalidManifestError: 'فایل manifest مخزن خوانده نشد. هیچ چیزی نصب نشد.',
      credentialsPassphraseError: 'همگام‌سازی اعتبارنامه‌ها به گذرواژه رمزگذاری نیاز دارد. آن را وارد کنید و دوباره تلاش کنید؛ چیزی منتقل نشد.',
      pushedVerified: 'ارسال کامل و تأیید شد: {written} فایل نوشته شد، {skipped} فایل بدون تغییر نادیده گرفته شد.',
      pushedAdaptive: 'اتصال قطع شده بود؛ ارسال به‌طور خودکار با قطعه‌های {size} دوباره انجام شد.',
      pushNotVerified: 'سرور تأییدیهٔ تطبیق با مخزن را برنگرداند؛ بنابراین این ارسال ناقص در نظر گرفته می‌شود. پیش‌نمایش را باز و دوباره ارسال کنید.',
      pushIncompleteError: 'ارسال پیش از بارگذاری متوقف شد چون برخی موارد انتخاب‌شده جمع‌آوری نشدند. موارد زیر را رفع کنید یا بخش مربوط را خاموش کنید و دوباره ارسال کنید.',
      pushVerificationError: 'مخزن راه دور با فایل‌هایی که این ارسال بارگذاری کرد تطبیق نداشت؛ بنابراین ارسال کامل در نظر گرفته نشد. موارد زیر را بررسی و دوباره ارسال کنید.',
      pushedNoChange: 'چیزی تغییر نکرده بود؛ commit جدیدی ساخته نشد.',
      pushedChunked: 'فایل‌های بزرگ: {files} فایل در {chunks} قطعه ذخیره شد.',
      pulled: 'دریافت شد: {installed} نصب، {staged} موقت.',
      pulledFailed: 'دریافت شد: {installed} نصب، {staged} موقت، {failed} ناموفق.',
      pullFailures: '{count} فایل مخزن نصب نشدند:',
      repoCreated: 'مخزن خصوصی {repo} ساخته شد.',
      repoExists: 'مخزن از قبل وجود دارد: {repo}.',
      resolved: 'تداخل نشست {id} حل شد؛ نسخه محلی نگه داشته شد.',
      resolvedRemote: 'تداخل نشست {id} حل شد؛ نسخه مخزن نگه داشته شد.',
      restored: '{path} بازگردانی شد.',
      tokenRemoved: 'توکن ذخیره‌شده حذف شد.',
      loginCompleted: 'با حساب @{login} وارد شدید.',
      pruneDone: '{removed} پشتیبان قدیمی حذف شد.',
      unresolvedWorkspaces: '{count} فضای کاری رد شد چون مسیر محلی‌ای برای آن نقشه نشد: {names}. یک فضای کاری محلی با همان عنوان و نام پوشه بسازید یا یک قاعده مسیر اضافه کنید و دوباره دریافت کنید.',
      restartToApply: 'برای اعمال تغییرات فهرست فضاهای کاری، DSH را دوباره شروع کنید.',
    }

    // ── helpers ───────────────────────────────────────────────────────────────

    function call(path, body, t) {
      const request = {
        method: body === undefined ? 'GET' : 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }
      return fetch(`${ROUTE}${path}`, request)
        .catch(() => {
          throw new Error(t('networkError'))
        })
        .then(async (response) => {
          let payload
          try {
            payload = await response.json()
          } catch {
            throw new Error(t('errorHttp', { status: response.status }))
          }
          if (payload === null || payload === undefined || payload.ok === false) {
            const translationKey = ({
              'vault-format': 'vaultFormatError',
              'mapping-needs-workspaces': 'mappingNeedsWorkspacesError',
              'workspace-identity': 'workspaceIdentityError',
              'conflict-path-mismatch': 'conflictPathMismatchError',
              'conflict-localization': 'conflictLocalizationError',
              'invalid-manifest': 'invalidManifestError',
              'credentials-passphrase-required': 'credentialsPassphraseError',
              'token-too-long': 'tokenTooLong',
              'credential-service-missing': 'credentialServiceMissing',
              'token-missing': 'tokenRequired',
              'no-github-token': 'credentialsMissing',
              'bad_token': 'authBadToken',
              'expired': 'authExpired',
              'denied': 'authDenied',
              'device_flow_disabled': 'authDeviceFlow',
              'bad_response': 'authBadResponse',
              'login_failed': 'authFailed',
              'token_failed': 'authFailed',
              'missing_client_id': 'authMissingClient',
              'device_code_failed': 'authDeviceCode',
              'push-incomplete': 'pushIncompleteError',
              'push-verification': 'pushVerificationError',
            })[payload?.code]
            const failure = (message) => {
              const thrown = new Error(message)
              if (typeof payload?.code === 'string') thrown.code = payload.code
              if (Array.isArray(payload?.details)) thrown.details = payload.details
              return thrown
            }
            if (typeof translationKey === 'string') throw failure(t(translationKey))
            throw failure(payload?.error ?? t('errorHttp', { status: response.status }))
          }
          return payload
        })
    }

    function formatBytes(bytes) {
      if (!Number.isFinite(bytes) || bytes < 0) return '—'
      if (bytes < 1024) return `${bytes} B`
      const units = ['KiB', 'MiB', 'GiB']
      let value = bytes / 1024
      let unit = 0
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024
        unit += 1
      }
      return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`
    }

    function formatTime(value) {
      if (value === null || value === undefined) return '—'
      const date = typeof value === 'number' ? new Date(value) : new Date(String(value))
      if (Number.isNaN(date.getTime())) return '—'
      const pad = (number) => String(number).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    function describeSource(source, t) {
      if (typeof source !== 'string' || source === '') return t('sourceUnknown')
      if (source === 'gh-cli') return t('sourceGh')
      if (source === 'config') return t('sourceConfig')
      if (source.startsWith('env:')) return t('sourceEnv', { name: source.slice(4) })
      if (source.startsWith('credential:')) return t('sourceCredential', { name: source.slice(11) })
      return source
    }

    function describeTokenKind(kind, t) {
      switch (kind) {
        case 'fine-grained-pat':
          return t('tokenKindFine')
        case 'classic-pat':
          return t('tokenKindClassic')
        case 'oauth':
          return t('tokenKindOAuth')
        case 'github-app':
          return t('tokenKindApp')
        default:
          return t('tokenKindUnknown')
      }
    }

    // ── styles ────────────────────────────────────────────────────────────────

    const CSS = `
.ghs-main{box-sizing:border-box;width:100%;height:100%;min-width:0;overflow-y:auto;overscroll-behavior:contain;padding:28px clamp(20px,4vw,48px) 48px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.6}
[data-platform="darwin"] .ghs-main{padding-top:calc(28px + var(--dsh-frame-top-clearance, 0px))}
.ghs-main-inner{width:100%;max-width:960px;min-width:0;margin:0 auto}
.ghs-page{display:flex;flex-direction:column;gap:16px;width:100%;min-width:0;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.6;container:ghs-page / inline-size}
.ghs-page *{box-sizing:border-box}
.ghs-head{display:flex;flex-direction:column;gap:6px;min-width:0}
.ghs-head-row{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;min-width:0}
.ghs-heading{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1 1 280px}
.ghs-title{margin:0;font-size:20px;font-weight:600;line-height:28px;letter-spacing:-.01em}
.ghs-subtitle{margin:0;max-width:680px;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}
.ghs-head-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;flex:none}
.ghs-seg{display:inline-flex;align-items:stretch;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;overflow:hidden;background:var(--dsw-alias-bg-layer-1)}
.ghs-seg-btn{appearance:none;border:0;background:transparent;margin:0;height:28px;padding:0 10px;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:28px;cursor:pointer}
.ghs-seg-btn[aria-pressed="true"]{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-brand-primary);font-weight:600}
.ghs-seg-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.ghs-progress{position:relative;height:2px;width:100%;border-radius:999px;overflow:hidden;background:var(--dsw-alias-border-l1)}
.ghs-progress::after{content:"";display:block;width:35%;height:100%;border-radius:inherit;background:var(--dsw-alias-brand-primary);animation:ghs-slide 1.2s ease-in-out infinite}
@keyframes ghs-slide{0%{transform:translateX(-120%)}100%{transform:translateX(330%)}}
@media (prefers-reduced-motion:reduce){.ghs-progress::after{animation:none;width:100%;opacity:.45}}
.ghs-card{display:flex;flex-direction:column;gap:12px;min-width:0;padding:16px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.ghs-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;min-width:0}
.ghs-card-title{margin:0;font-size:13px;font-weight:600;line-height:20px}
.ghs-card-note{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.ghs-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.ghs-row-split{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;min-width:0}
.ghs-grow{flex:1 1 220px;min-width:0}
.ghs-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px 16px;min-width:0}
.ghs-stat{display:flex;flex-direction:column;gap:2px;min-width:0}
.ghs-stat-k{color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px}
.ghs-stat-v{font-size:14px;font-weight:600;line-height:20px;overflow-wrap:anywhere}
.ghs-mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;overflow-wrap:anywhere}
.ghs-muted{color:var(--dsw-alias-label-secondary)}
.ghs-ok{color:var(--dsw-alias-state-success-primary)}
.ghs-warn{color:var(--dsw-alias-state-warn-primary)}
.ghs-bad{color:var(--dsw-alias-state-error-primary)}
.ghs-hint{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.ghs-label{color:var(--dsw-alias-label-primary);font-size:12px;font-weight:500;line-height:18px}
.ghs-input,.ghs-select{appearance:none;min-width:0;height:32px;padding:6px 9px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px}
.ghs-input{flex:1 1 220px;max-width:100%}
.ghs-input.ghs-narrow{flex:0 0 104px}
.ghs-input::placeholder{color:var(--dsw-alias-label-secondary);opacity:.85}
.ghs-select{flex:0 0 auto}
.ghs-input:focus-visible,.ghs-select:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.ghs-code{direction:ltr;text-align:start;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px}
.ghs-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;padding:6px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;font-weight:500;line-height:20px;cursor:pointer;transition:background .15s,border-color .15s,color .15s}
.ghs-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.ghs-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.ghs-btn:disabled{opacity:.5;cursor:not-allowed}
.ghs-btn-primary{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);font-weight:600}
.ghs-btn-danger{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-state-error-primary)}
.ghs-btn-quiet{border-color:transparent;color:var(--dsw-alias-label-secondary);padding-inline:8px}
.ghs-link{color:var(--dsw-alias-brand-primary);text-decoration:underline;text-underline-offset:2px;overflow-wrap:anywhere}
.ghs-link:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;border-radius:2px}
.ghs-badge{display:inline-flex;align-items:center;flex:none;padding:1px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:18px;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}
.ghs-badge-ok{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.ghs-badge-brand{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.ghs-badge-warn{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary)}
.ghs-badge-bad{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.ghs-notice{padding:9px 11px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.ghs-notice-bad{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.ghs-notice-ok{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.ghs-notice-warn{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-label-primary)}
.ghs-issue-list{display:flex;flex-direction:column;gap:2px;margin:6px 0 0;padding-inline-start:18px;max-height:190px;overflow:auto;overscroll-behavior:contain}
.ghs-issue-list li{overflow-wrap:anywhere}
.ghs-toggles{display:flex;flex-direction:column;gap:2px}
.ghs-toggle{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:4px 16px;min-width:0;padding:7px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}
.ghs-toggle:last-child{border-bottom:0}
.ghs-toggle-text{display:flex;flex-direction:column;gap:1px;min-width:0}
.ghs-toggle-label{font-size:13px;line-height:20px;font-weight:500}
.ghs-toggle-note{color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px}
.ghs-switch{position:relative;flex:none;width:36px;height:20px;padding:0;margin:0;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-layer-2);cursor:pointer;transition:background .15s,border-color .15s}
.ghs-switch[aria-checked="true"]{border-color:transparent;background:var(--dsw-alias-brand-primary)}
.ghs-switch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.ghs-switch::after{content:"";position:absolute;top:2px;inset-inline-start:2px;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-label-primary);transition:inset-inline-start .15s}
.ghs-switch[aria-checked="true"]::after{inset-inline-start:18px;background:var(--dsw-alias-bg-base)}
.ghs-switch:disabled{opacity:.5;cursor:not-allowed}
.ghs-list{display:flex;flex-direction:column;min-width:0}
.ghs-item{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:4px 12px;min-width:0;padding:8px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}
.ghs-item:last-child{border-bottom:0}
.ghs-item-main{display:flex;flex-direction:column;gap:1px;min-width:0}
.ghs-item-title{font-size:12px;font-weight:500;line-height:18px;overflow-wrap:anywhere}
.ghs-item-note{color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px;overflow-wrap:anywhere}
.ghs-item-side{display:flex;align-items:center;gap:6px;flex:none;flex-wrap:wrap;justify-content:flex-end}
.ghs-scroll{max-height:260px;overflow:auto;overscroll-behavior:contain}
.ghs-empty{padding:6px 0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.ghs-divider{height:1px;background:var(--dsw-alias-border-l1)}
.ghs-details{min-width:0;border-top:1px solid var(--dsw-alias-border-l1);padding-top:10px}
.ghs-summary{list-style:none;display:flex;align-items:center;gap:6px;cursor:pointer;color:var(--dsw-alias-label-primary);font-size:12px;font-weight:500;line-height:18px}
.ghs-summary::-webkit-details-marker{display:none}
.ghs-summary::before{content:"›";display:inline-block;color:var(--dsw-alias-label-secondary);font-size:16px;line-height:1;transition:transform .15s}
.ghs-details[open]>.ghs-summary::before{transform:rotate(90deg)}
.ghs-summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;border-radius:2px}
.ghs-details-body{display:flex;flex-direction:column;gap:8px;min-width:0;padding-top:8px}
.ghs-steps{display:flex;flex-direction:column;gap:5px;margin:0;padding-inline-start:18px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.ghs-steps li{padding-inline-start:2px}
.ghs-codebox{display:flex;flex-direction:column;gap:6px;min-width:0;padding:10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2)}
.ghs-device-code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:20px;font-weight:600;line-height:26px;letter-spacing:.06em;color:var(--dsw-alias-label-primary);direction:ltr;text-align:start}
.ghs-form{display:flex;flex-direction:column;gap:8px;min-width:0}
.ghs-account-row{display:flex;align-items:flex-start;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;min-width:0}
.ghs-account-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 220px}
.ghs-account-name{font-size:13px;font-weight:600;line-height:20px;overflow-wrap:anywhere}
.ghs-meta{display:flex;align-items:center;gap:4px 8px;flex-wrap:wrap;min-width:0}
@container ghs-page (max-width:620px){
  .ghs-head-actions{width:100%;justify-content:flex-start}
  .ghs-toggle{grid-template-columns:minmax(0,1fr) auto}
  .ghs-grid{grid-template-columns:repeat(auto-fit,minmax(125px,1fr))}
  .ghs-item{grid-template-columns:minmax(0,1fr)}
  .ghs-item-side{justify-content:flex-start}
}
`

    // ── primitives ────────────────────────────────────────────────────────────

    function Switch({ checked, onChange, label, busy }) {
      return h('button', {
        type: 'button',
        className: 'ghs-switch',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': label,
        disabled: busy === true,
        onClick: () => onChange(!checked),
      })
    }

    function Stat({ label, value, tone, mono }) {
      return h(
        'div',
        { className: 'ghs-stat' },
        h('span', { className: 'ghs-stat-k' }, label),
        h(
          'span',
          { className: `ghs-stat-v${tone ? ` ${tone}` : ''}${mono ? ' ghs-mono' : ''}` },
          value,
        ),
      )
    }

    function ListItem({ title, note, side, mono }) {
      return h(
        'div',
        { className: 'ghs-item' },
        h(
          'div',
          { className: 'ghs-item-main' },
          h(
            'span',
            { className: `ghs-item-title${mono ? ' ghs-mono' : ''}`, ...(mono ? { dir: 'ltr' } : {}) },
            title,
          ),
          note === undefined || note === null ? null : h('span', { className: 'ghs-item-note' }, note),
        ),
        h('div', { className: 'ghs-item-side' }, side ?? null),
      )
    }

    function Badge({ tone, children }) {
      return h('span', { className: `ghs-badge${tone ? ` ${tone}` : ''}` }, children)
    }

    function PageHeader({ t, activeLocale, busy, onRefresh, onLocale }) {
      const persianActive = activeLocale === 'fa'
      return h(
        'header',
        { className: 'ghs-head' },
        h(
          'div',
          { className: 'ghs-head-row' },
          h(
            'div',
            { className: 'ghs-heading' },
            h('h2', { className: 'ghs-title' }, t('title')),
            h('p', { className: 'ghs-subtitle' }, t('subtitle')),
          ),
          h(
            'div',
            { className: 'ghs-head-actions' },
            h(
              'div',
              { className: 'ghs-seg', role: 'group', 'aria-label': t('language') },
              h(
                'button',
                {
                  type: 'button',
                  className: 'ghs-seg-btn',
                  'aria-pressed': persianActive ? 'false' : 'true',
                  onClick: () => onLocale('en'),
                },
                'English',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'ghs-seg-btn',
                  'aria-pressed': persianActive ? 'true' : 'false',
                  onClick: () => onLocale('fa'),
                },
                'فارسی',
              ),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'ghs-btn',
                disabled: busy !== null,
                onClick: onRefresh,
              },
              t('refresh'),
            ),
          ),
        ),
      )
    }

    function Progress({ label }) {
      return h('div', { className: 'ghs-progress', role: 'progressbar', 'aria-label': label })
    }

    // ── panel ─────────────────────────────────────────────────────────────────

    function SyncPage(props) {
      const t = props.t
      const [localeState, setLocaleState] = useState(() =>
        typeof props.getLocale === 'function' ? props.getLocale() : { active: 'en', locales: [] },
      )
      const [status, setStatus] = useState(null)
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [issues, setIssues] = useState(null)
      const [pushFailure, setPushFailure] = useState(null)
      const [pluginUpdateInfo, setPluginUpdateInfo] = useState(null)
      const [pluginUpdateCheckBusy, setPluginUpdateCheckBusy] = useState(false)
      const [pluginUpdateState, setPluginUpdateState] = useState(null)
      const [workspaceMapping, setWorkspaceMapping] = useState(null)
      const [workspaceDrafts, setWorkspaceDrafts] = useState({})
      const [workspaceLoading, setWorkspaceLoading] = useState(null)
      const [workspaceSaveError, setWorkspaceSaveError] = useState(null)
      const [busy, setBusy] = useState(null)
      const [plan, setPlan] = useState(null)
      const [backups, setBackups] = useState(null)
      const [repoDraft, setRepoDraft] = useState('')
      const [deviceDraft, setDeviceDraft] = useState('')
      const [tokenDraft, setTokenDraft] = useState('')
      const [clientIdDraft, setClientIdDraft] = useState('')
      const [passphrase, setPassphrase] = useState('')
      const [ruleFrom, setRuleFrom] = useState('')
      const [ruleTo, setRuleTo] = useState('')
      const [login, setLogin] = useState(null)
      const [account, setAccount] = useState(null)
      const [accountProblem, setAccountProblem] = useState(false)
      const [showTokenForm, setShowTokenForm] = useState(false)
      const seeded = useRef(false)
      const mounted = useRef(true)
      const pollRun = useRef(0)
      const updatePoll = useRef(0)
      const workspaceRequest = useRef(0)

      useEffect(() => {
        if (typeof props.subscribeLocale !== 'function') return undefined
        return props.subscribeLocale(() => setLocaleState(props.getLocale()))
      }, [props.subscribeLocale, props.getLocale])

      useEffect(() => {
        mounted.current = true
        return () => {
          mounted.current = false
          pollRun.current += 1
          updatePoll.current += 1
        }
      }, [])

      const activeLocale = localeState?.active ?? 'en'
      const rtl = activeLocale === 'fa'

      const refresh = useCallback(async () => {
        try {
          const value = await call('/status', undefined, t)
          setStatus(value)
          setError(null)
          return value
        } catch (failure) {
          setError(failure?.message ?? String(failure))
          return null
        }
      }, [t])

      useEffect(() => {
        void refresh()
      }, [refresh])

      const checkPluginUpdate = useCallback(
        async (refresh = false) => {
          if (!mounted.current) return null
          setPluginUpdateCheckBusy(true)
          try {
            const value = await call('/plugin/update-check', { refresh }, t)
            if (mounted.current) {
              setPluginUpdateInfo(value)
              setPluginUpdateState(value?.updateRunning === true ? (value.updateState ?? null) : null)
            }
            return value
          } catch (failure) {
            if (mounted.current) {
              setPluginUpdateInfo((previous) => ({
                error: failure?.message ?? String(failure),
                currentVersion: previous?.currentVersion ?? null,
                latest: null,
                updateAvailable: false,
                aheadOfRelease: false,
                canUpdate: false,
                updateReason: 'check-failed',
                updateRunning: false,
                installed: previous?.installed ?? {},
              }))
            }
            return null
          } finally {
            if (mounted.current) setPluginUpdateCheckBusy(false)
          }
        },
        [t],
      )

      useEffect(() => {
        void checkPluginUpdate(false)
      }, [checkPluginUpdate])

      const startPluginUpdate = useCallback(async () => {
        if (busy !== null || pluginUpdateCheckBusy) return
        setError(null)
        setNotice(null)
        setBusy('plugin-update')
        try {
          const value = await call('/plugin/update', {}, t)
          if (value?.started !== true) {
            if (mounted.current) setBusy(null)
            return
          }
          if (mounted.current) {
            setPluginUpdateState(
              value.state ?? { status: 'running', targetVersion: value.targetVersion, mode: value.mode },
            )
          }
          const generation = ++updatePoll.current
          void (async () => {
            for (let attempt = 0; attempt < 300; attempt++) {
              await new Promise((resolve) => setTimeout(resolve, 1000))
              if (!mounted.current || updatePoll.current !== generation) return
              let payload
              try {
                const response = await fetch(`${ROUTE}/plugin/update-status`, {
                  headers: { accept: 'application/json' },
                })
                if (!response.ok) continue
                payload = await response.json()
              } catch {
                // HMR can replace this plugin for a moment while the update installs.
                continue
              }
              const state = payload?.state
              if (payload?.ok !== true || state === null || state === undefined) continue
              setPluginUpdateState(state)
              if (state.status === 'applied') {
                setNotice(
                  t('pluginUpdateApplied', {
                    version: state.targetVersion ?? value.targetVersion ?? '',
                  }),
                )
                setTimeout(() => {
                  if (mounted.current) window.location.reload()
                }, 2000)
                return
              }
              if (state.status === 'restart-required') {
                setBusy(null)
                setNotice(
                  t('pluginUpdateRestart', {
                    version: state.targetVersion ?? value.targetVersion ?? '',
                  }),
                )
                void checkPluginUpdate(false)
                return
              }
              if (state.status === 'failed' || state.status === 'cancelled') {
                setBusy(null)
                setError(
                  state.status === 'cancelled'
                    ? t('pluginUpdateCancelled')
                    : t('pluginUpdateFailed', { reason: state.error ?? '—' }),
                )
                void checkPluginUpdate(false)
                return
              }
            }
            if (mounted.current) {
              setBusy(null)
              setPluginUpdateState(null)
              setError(t('pluginUpdateUnknown'))
              void checkPluginUpdate(false)
            }
          })()
        } catch (failure) {
          if (mounted.current) {
            setBusy(null)
            setError(failure?.message ?? String(failure))
          }
        }
      }, [busy, checkPluginUpdate, pluginUpdateCheckBusy, t])

      // Resume watching an update that was already running when this panel
      // mounted (for example after a tarball update replaced the plugin).
      useEffect(() => {
        if (pluginUpdateState?.status !== 'running' || busy === 'plugin-update') return undefined
        let cancelled = false
        let timer
        let probes = 0
        const schedule = (delay) => {
          timer = setTimeout(() => void tick(), delay)
        }
        const tick = async () => {
          if (cancelled || !mounted.current) return
          let state
          try {
            const response = await fetch(`${ROUTE}/plugin/update-status`, {
              headers: { accept: 'application/json' },
            })
            if (!response.ok) {
              schedule(2000)
              return
            }
            const payload = await response.json()
            if (payload?.ok !== true) {
              schedule(2000)
              return
            }
            state = payload.state
          } catch {
            // HMR can replace this plugin for a moment while the install runs.
            schedule(2000)
            return
          }
          if (cancelled || !mounted.current) return
          if (state === null || state === undefined || state.status === 'running') {
            probes += 1
            if (probes % 15 === 0) void checkPluginUpdate(false)
            schedule(2000)
            return
          }
          setPluginUpdateState(state)
          const version = state.targetVersion ?? pluginUpdateState.targetVersion ?? ''
          if (state.status === 'applied') {
            setNotice(t('pluginUpdateApplied', { version }))
            setTimeout(() => {
              if (mounted.current) window.location.reload()
            }, 2000)
            return
          }
          if (state.status === 'restart-required') {
            setNotice(t('pluginUpdateRestart', { version }))
            void checkPluginUpdate(false)
            return
          }
          if (state.status === 'failed' || state.status === 'cancelled') {
            setError(
              state.status === 'cancelled'
                ? t('pluginUpdateCancelled')
                : t('pluginUpdateFailed', { reason: state.error ?? '—' }),
            )
            void checkPluginUpdate(false)
            return
          }
          schedule(2000)
        }
        schedule(2000)
        return () => {
          cancelled = true
          clearTimeout(timer)
        }
      }, [busy, checkPluginUpdate, pluginUpdateState?.status, pluginUpdateState?.targetVersion, t])

      const loadWorkspaceMapping = useCallback(async () => {
        if (!mounted.current) return
        const request = ++workspaceRequest.current
        setWorkspaceLoading('loading')
        try {
          const value = await call('/workspace-mapping', undefined, t)
          if (!mounted.current || workspaceRequest.current !== request) return
          setWorkspaceMapping(value)
          setWorkspaceSaveError(null)
          setWorkspaceDrafts((previous) => {
            const next = {}
            for (const workspace of value.workspaces ?? []) {
              const key = workspace.id
              next[key] = Object.prototype.hasOwnProperty.call(previous, key)
                ? previous[key]
                : workspace.editable === true
                  ? workspace.localPath ?? ''
                  : ''
            }
            return next
          })
        } catch (failure) {
          if (!mounted.current || workspaceRequest.current !== request) return
          setWorkspaceMapping({ error: failure?.message ?? String(failure), workspaces: [] })
        } finally {
          if (mounted.current && workspaceRequest.current === request) setWorkspaceLoading(null)
        }
      }, [t])

      useEffect(() => {
        if (status === null) return
        if (status.remote?.exists !== true || status.remote?.private !== true) return
        void loadWorkspaceMapping()
      }, [
        loadWorkspaceMapping,
        status?.preferences?.lastSyncAt,
        status?.preferences?.repo,
        status?.remote?.commit,
        status?.remote?.exists,
        status?.remote?.private,
      ])

      useEffect(() => {
        if (!status?.credential?.present) {
          setAccount(null)
          setAccountProblem(false)
          return undefined
        }
        let alive = true
        void (async () => {
          try {
            const value = await call('/login/status', {}, t)
            if (alive) {
              setAccount(value.account ?? null)
              setAccountProblem(value.signedIn === false)
            }
          } catch {
            // The account probe is informational; the working credential is still reported by /status.
          }
        })()
        return () => {
          alive = false
        }
      }, [status, t])

      useEffect(() => {
        if (status === null || seeded.current === true) return
        seeded.current = true
        setRepoDraft(status.preferences?.repo ?? '')
        setDeviceDraft(status.preferences?.deviceLabel ?? '')
        setClientIdDraft(status.preferences?.github?.clientId ?? '')
      }, [status])

      const run = useCallback(
        async (name, operation, success, onFailure) => {
          setBusy(name)
          setNotice(null)
          setError(null)
          setIssues(null)
          try {
            const value = await operation()
            if (typeof success === 'function') setNotice(success(value))
            await refresh()
            return value
          } catch (failure) {
            if (typeof onFailure === 'function') onFailure(failure)
            else setError(failure?.message ?? String(failure))
            return null
          } finally {
            setBusy(null)
          }
        },
        [refresh],
      )

      const savePreferences = useCallback(
        async (patch, success) => {
          const value = await run(
            'save',
            () => call('/preferences', { preferences: patch }, t),
            success ?? (() => t('preferencesSaved')),
          )
          if (value !== null) {
            if ('repo' in patch) setRepoDraft(value.preferences?.repo ?? '')
            if ('deviceLabel' in patch) setDeviceDraft(value.preferences?.deviceLabel ?? '')
          }
          return value
        },
        [run, t],
      )

      const saveRepository = useCallback(() => {
        const repo = repoDraft.trim()
        void savePreferences({ repo })
      }, [repoDraft, savePreferences])

      const saveMappingRule = useCallback(() => {
        const from = ruleFrom.trim()
        const to = ruleTo.trim()
        if (from === '' || to === '') {
          setError(t('pathRuleIncomplete'))
          return
        }
        const existing = (status?.preferences?.workspacePathRules ?? []).filter((rule) => rule.from !== from)
        void savePreferences({ workspacePathRules: [...existing, { from, to }] }, () => t('pathRuleSaved')).then((value) => {
          if (value !== null) {
            setRuleFrom('')
            setRuleTo('')
            void loadWorkspaceMapping()
          }
        })
      }, [loadWorkspaceMapping, ruleFrom, ruleTo, savePreferences, status, t])

      const removeMappingRule = useCallback(
        (removed) => {
          const rules = (status?.preferences?.workspacePathRules ?? []).filter(
            (rule) => !(rule.from === removed.from && rule.to === removed.to),
          )
          void savePreferences({ workspacePathRules: rules }, () => t('pathRuleRemoved')).then((value) => {
            if (value !== null) void loadWorkspaceMapping()
          })
        },
        [loadWorkspaceMapping, savePreferences, status, t],
      )

      const saveWorkspacePaths = useCallback(async () => {
        const workspaces = workspaceMapping?.workspaces ?? []
        const changed = workspaces.filter((workspace) => {
          if (workspace.editable !== true) return false
          return String(workspaceDrafts[workspace.id] ?? '').trim() !== String(workspace.localPath ?? '').trim()
        })
        if (changed.length === 0) {
          setNotice(t('workspacePathsUnchanged'))
          return
        }
        let rules = [...(status?.preferences?.workspacePathRules ?? [])]
        for (const workspace of changed) {
          const value = String(workspaceDrafts[workspace.id] ?? '').trim()
          rules = rules.filter((rule) => rule.from !== workspace.remotePath)
          if (value !== '') rules.push({ from: workspace.remotePath, to: value, manual: true })
        }
        setWorkspaceLoading('saving')
        setWorkspaceSaveError(null)
        try {
          const value = await savePreferences({ workspacePathRules: rules }, () => t('workspacePathsSaved'))
          if (value === null) {
            if (mounted.current) setWorkspaceSaveError(t('workspacePathsSaveFailed'))
          } else {
            await loadWorkspaceMapping()
          }
        } finally {
          if (mounted.current) setWorkspaceLoading(null)
        }
      }, [loadWorkspaceMapping, savePreferences, status, t, workspaceDrafts, workspaceMapping])

      const toggleSection = useCallback(
        (key, next) => {
          const sections = { ...(status?.preferences?.sections ?? {}), [key]: next }
          void savePreferences({ sections })
        },
        [savePreferences, status],
      )

      const doPreview = useCallback(
        () =>
          run(
            'plan',
            async () => {
              const value = await call('/plan', {}, t)
              setPlan(value.plan)
              return value
            },
            (value) => {
              const unresolved = value.plan?.workspaceMapping?.unresolved ?? []
              if (unresolved.length === 0) return t('previewDone')
              return `${t('previewDone')} ${t('previewUnresolved', {
                names: unresolved
                  .slice(0, 3)
                  .map((item) => item.title || item.remotePath)
                  .join(', '),
              })}`
            },
          ),
        [run, t],
      )

      const doPush = useCallback(
        () => {
          setPushFailure(null)
          return run(
            'push',
            async () => {
              const value = await call('/push', passphrase === '' ? {} : { passphrase }, t)
              setPlan(null)
              if (value.result?.noChanges !== true && value.result?.verified !== true) {
                throw new Error(t('pushNotVerified'))
              }
              return value
            },
            (value) => {
              if (value.result?.noChanges === true) return t('pushedNoChange')
              const base = t('pushedVerified', {
                written: value.result?.writtenLogical?.length ?? value.result?.written?.length ?? 0,
                skipped: value.result?.skippedLogical?.length ?? value.result?.skipped?.length ?? 0,
              })
              const parts = [base]
              if ((value.result?.chunkedFiles ?? 0) > 0) {
                parts.push(t('pushedChunked', {
                  files: value.result.chunkedFiles,
                  chunks: value.result.chunkCount ?? 0,
                }))
              }
              if ((value.result?.adaptiveChunkRetries ?? 0) > 0) {
                parts.push(t('pushedAdaptive', {
                  size: formatBytes(value.result.chunkSize ?? 0),
                }))
              }
              return parts.join(' ')
            },
            (failure) => {
              setPushFailure({
                message: failure?.message ?? String(failure),
                details: Array.isArray(failure?.details) ? failure.details : [],
              })
            },
          )
        },
        [passphrase, run, t],
      )

      const doPull = useCallback(
        () =>
          run(
            'pull',
            async () => {
              const value = await call('/pull', passphrase === '' ? {} : { passphrase }, t)
              setPlan(null)
              return value
            },
            (value) => {
              const result = value.result ?? {}
              const failures = result.failed ?? []
              const failed = failures.length
              setIssues(
                failed === 0
                  ? null
                  : {
                      tone: 'bad',
                      title: t('pullFailures', { count: failed }),
                      items: failures.map((item) => {
                        const target = item.path ?? item.id ?? 'file'
                        return `${target}: ${item.reason ?? ''}`.trim()
                      }),
                    },
              )
              const base = failed > 0
                ? t('pulledFailed', {
                    installed: result.installed?.length ?? 0,
                    staged: result.staged?.length ?? 0,
                    failed,
                  })
                : t('pulled', {
                    installed: result.installed?.length ?? 0,
                    staged: result.staged?.length ?? 0,
                  })
              const parts = [base]
              const unresolved = result.workspaceMapping?.unresolved ?? []
              if (unresolved.length > 0) {
                parts.push(
                  t('unresolvedWorkspaces', {
                    count: unresolved.length,
                    names: unresolved
                      .slice(0, 3)
                      .map((item) => item.title || item.remotePath)
                      .join(', '),
                  }),
                )
              }
              if (result.restartRequired === true) parts.push(t('restartToApply'))
              return parts.join(' ')
            },
          ),
        [passphrase, run, t],
      )

      const doCreateRepo = useCallback(
        () =>
          run(
            'create-repo',
            () => call('/create-repo', {}, t),
            (value) => {
              const repo = value.result?.repo?.full_name ?? repoDraft.trim()
              return value.result?.created === true
                ? t('repoCreated', { repo })
                : t('repoExists', { repo })
            },
          ),
        [repoDraft, run, t],
      )

      const doResolve = useCallback(
        (conflict, choice) =>
          run(
            `resolve:${conflict.id}`,
            () => call('/resolve', { conflict, choice }, t),
            (value) => {
              const id = value.result?.id ?? conflict.id
              return value.result?.kept === 'remote'
                ? t('resolvedRemote', { id })
                : t('resolved', { id })
            },
          ).then((value) => {
            if (value !== null) return doPreview()
            return undefined
          }),
        [doPreview, run, t],
      )

      const saveToken = useCallback(async () => {
        const value = tokenDraft.trim()
        if (value === '') {
          setError(t('tokenRequired'))
          return
        }
        setBusy('token')
        setError(null)
        setNotice(null)
        try {
          const saved = await call('/token', { token: value }, t)
          setTokenDraft('')
          setShowTokenForm(false)
          if (saved.account) setAccount(saved.account)
          setAccountProblem(false)
          setNotice(t('tokenSaved'))
          await refresh()
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        } finally {
          setBusy(null)
        }
      }, [refresh, t, tokenDraft])

      const signOut = useCallback(async () => {
        setBusy('signout')
        setError(null)
        setNotice(null)
        try {
          await call('/login/signout', {}, t)
          setAccount(null)
          setAccountProblem(false)
          setLogin(null)
          setShowTokenForm(false)
          setNotice(t('tokenRemoved'))
          await refresh()
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        } finally {
          setBusy(null)
        }
      }, [refresh, t])

      const startLogin = useCallback(async () => {
        const clientId = clientIdDraft.trim()
        if (clientId === '') {
          setError(t('oauthClientIdRequired'))
          return
        }
        setBusy('login')
        setError(null)
        setNotice(null)
        setLogin(null)
        pollRun.current += 1
        const runId = pollRun.current
        try {
          const started = await call('/login/start', { clientId }, t)
          const attempt = started.attempt
          if (!mounted.current || pollRun.current !== runId) return
          setLogin({ ...attempt, status: 'waiting' })
          const deadline = Date.now() + attempt.expiresIn * 1000
          let waitMs = attempt.interval * 1000
          while (Date.now() < deadline) {
            await new Promise((done) => setTimeout(done, waitMs))
            if (!mounted.current || pollRun.current !== runId) return
            let polled
            try {
              polled = await call('/login/poll', { attemptId: attempt.id }, t)
            } catch (failure) {
              if (mounted.current) {
                setError(failure?.message ?? String(failure))
                setLogin(null)
              }
              return
            }
            if (polled.status === 'slow-down') {
              waitMs += 5000
              continue
            }
            if (polled.status === 'authorized') {
              if (mounted.current) {
                if (polled.account) setAccount(polled.account)
                setAccountProblem(false)
                setLogin({ ...attempt, status: 'authorized' })
                setNotice(t('loginCompleted', { login: polled.account?.login ?? 'GitHub' }))
              }
              await refresh()
              return
            }
          }
          if (mounted.current) {
            setError(t('authTimeout'))
            setLogin(null)
          }
        } catch (failure) {
          if (mounted.current) {
            setError(failure?.message ?? String(failure))
            setLogin(null)
          }
        } finally {
          if (mounted.current) setBusy(null)
        }
      }, [clientIdDraft, refresh, t])

      const loadBackups = useCallback(async () => {
        setBusy('backups')
        setError(null)
        try {
          const value = await call('/backups', undefined, t)
          const files = (value.backups ?? []).filter((entry) => !String(entry.name).endsWith('.meta.json'))
          setBackups(files)
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        } finally {
          setBusy(null)
        }
      }, [t])

      const restoreBackup = useCallback(
        (name) =>
          run(
            'restore',
            () => call('/restore-backup', { name }, t),
            (value) => t('restored', { path: value.restored }),
          ).then((value) => {
            if (value !== null) void loadBackups()
            return value
          }),
        [loadBackups, run, t],
      )

      const pruneBackups = useCallback(
        () =>
          run(
            'prune',
            () => call('/prune-backups', {}, t),
            (value) => t('pruneDone', { removed: value.removed }),
          ).then((value) => {
            if (value !== null) return loadBackups()
            return value
          }),
        [loadBackups, run, t],
      )

      const switchLocale = useCallback((id) => {
        try {
          props.setLocale(id)
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        }
      }, [props])

      const header = h(PageHeader, {
        t,
        activeLocale,
        busy,
        onRefresh: () => void refresh(),
        onLocale: switchLocale,
      })

      if (status === null) {
        return h(
          'div',
          { className: 'ghs-page', dir: rtl ? 'rtl' : 'ltr', lang: activeLocale === 'fa' ? 'fa' : 'en' },
          header,
          error === null ? null : h('div', { className: 'ghs-notice ghs-notice-bad', role: 'alert' }, error),
          h(
            'section',
            { className: 'ghs-card', role: 'status' },
            error === null
              ? h('p', { className: 'ghs-hint' }, t('loading'))
              : h(
                  'div',
                  { className: 'ghs-row' },
                  h('p', { className: 'ghs-hint ghs-grow' }, error),
                  h('button', { type: 'button', className: 'ghs-btn', onClick: () => void refresh() }, t('retry')),
                ),
          ),
        )
      }

      const preferences = status.preferences ?? {}
      const sections = preferences.sections ?? {}
      const schedule = preferences.schedule ?? {}
      const github = preferences.github ?? {}
      const local = status.local ?? {}
      const remote = status.remote ?? {}
      const hasCredential = status.credential?.present === true
      const credentialSource = status.credential?.source ?? null
      const canSignOut = credentialSource === 'credential:GITHUB_TOKEN'
      const loginName = account?.login ?? github.login ?? null
      const tokenKind = account?.tokenKind ?? github.tokenKind ?? null
      const scopes = account?.scopes || github.scopes || ''
      const repoSpec = preferences.repo ?? ''
      const remoteExists = remote.exists === true
      const remotePublic = remoteExists && remote.private === false
      const remoteReady = remoteExists && remote.private === true
      const remoteReadOnly = remoteReady && remote.canPush === false
      const remoteWritable = remoteReady && remote.canPush !== false
      const credentialsOn = sections.credentials === true
      const sessionsOn = sections.sessions !== false
      const workspacesOn = sections.workspaces !== false

      const repoBadge =
        remote.exists === false
          ? { text: t('repoMissing'), tone: 'ghs-badge-warn' }
          : remotePublic
            ? { text: t('repoPublicBadge'), tone: 'ghs-badge-bad' }
            : remoteReadOnly
              ? { text: t('repoReadOnlyBadge'), tone: 'ghs-badge-warn' }
              : remoteExists
                ? { text: t('repoConnected'), tone: 'ghs-badge-ok' }
                : repoSpec === ''
                  ? { text: t('repoNotConfigured'), tone: '' }
                  : { text: t('repoNotConnected'), tone: 'ghs-badge-bad' }

      const sectionRows = SECTIONS.map(([key, labelKey, noteKey]) =>
        h(
          'div',
          { className: 'ghs-toggle', key },
          h(
            'div',
            { className: 'ghs-toggle-text' },
            h('span', { className: 'ghs-toggle-label' }, t(labelKey)),
            h('span', { className: 'ghs-toggle-note' }, t(noteKey)),
          ),
          h(Switch, {
            checked: sections[key] === true,
            label: t(labelKey),
            busy: busy !== null,
            onChange: (next) => toggleSection(key, next),
          }),
        ),
      )

      const accountMetaParts = []
      if (hasCredential) {
        accountMetaParts.push(`${t('credentialSource')}: ${describeSource(credentialSource, t)}`)
        if (canSignOut && github.authKind === 'oauth') accountMetaParts.push(t('savedOAuthNote'))
        if (canSignOut && github.authKind === 'token') accountMetaParts.push(t('savedTokenNote'))
        if (tokenKind !== null && tokenKind !== undefined) {
          accountMetaParts.push(t('tokenKindLabel', { kind: describeTokenKind(tokenKind, t) }))
        }
        if (scopes !== '') accountMetaParts.push(t('scopesLabel', { scopes }))
      }

      const tokenForm = h(
        'div',
        { className: 'ghs-form' },
        h('span', { className: 'ghs-label' }, t('tokenTitle')),
        h('p', { className: 'ghs-hint' }, t('tokenHelp')),
        h('input', {
          className: 'ghs-input ghs-code',
          type: 'password',
          value: tokenDraft,
          autoComplete: 'off',
          spellCheck: false,
          placeholder: t('tokenPlaceholder'),
          'aria-label': t('tokenTitle'),
          disabled: busy !== null,
          onChange: (event) => setTokenDraft(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter' && busy === null) void saveToken()
          },
        }),
        h(
          'div',
          { className: 'ghs-row' },
          h(
            'button',
            {
              type: 'button',
              className: 'ghs-btn ghs-btn-primary',
              disabled: busy !== null,
              onClick: () => void saveToken(),
            },
            busy === 'token' ? t('savingToken') : t('saveToken'),
          ),
          hasCredential && showTokenForm
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'ghs-btn',
                  disabled: busy !== null,
                  onClick: () => setShowTokenForm(false),
                },
                t('cancel'),
              )
            : null,
        ),
        h('p', { className: 'ghs-hint' }, t('tokenPrivacyNote')),
      )

      const oauthSection = hasCredential
        ? null
        : h(
            'details',
            { className: 'ghs-details' },
            h('summary', { className: 'ghs-summary' }, t('oauthTitle')),
            h(
              'div',
              { className: 'ghs-details-body' },
              h('p', { className: 'ghs-hint' }, t('oauthHelp')),
              h('input', {
                className: 'ghs-input ghs-code',
                value: clientIdDraft,
                spellCheck: false,
                placeholder: t('oauthClientIdPlaceholder'),
                'aria-label': t('oauthClientId'),
                disabled: busy !== null,
                onChange: (event) => setClientIdDraft(event.target.value),
              }),
              h(
                'div',
                { className: 'ghs-row' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'ghs-btn',
                    disabled: busy !== null,
                    onClick: () => void startLogin(),
                  },
                  busy === 'login' ? t('startingGithubSignIn') : t('startGithubSignIn'),
                ),
              ),
              h('p', { className: 'ghs-hint' }, t('oauthWarning')),
              h(
                'a',
                {
                  className: 'ghs-link',
                  href: 'https://github.com/settings/applications/new',
                  target: '_blank',
                  rel: 'noreferrer',
                },
                t('guideOAuthLink'),
              ),
            ),
          )

      const loginBox =
        login === null
          ? null
          : h(
              'div',
              { className: 'ghs-codebox', role: 'status' },
              h('span', { className: 'ghs-label' }, t('deviceCodeInstruction')),
              h('span', { className: 'ghs-device-code' }, login.userCode),
              h(
                'div',
                { className: 'ghs-row' },
                h(
                  'a',
                  {
                    className: 'ghs-link',
                    href: login.verificationUri,
                    target: '_blank',
                    rel: 'noreferrer',
                  },
                  t('deviceCodeUrl'),
                ),
                h(
                  'span',
                  { className: 'ghs-hint' },
                  login.status === 'authorized' ? t('authorized') : t('waitingForAuth'),
                ),
              ),
            )

      const guideSection = h(
        'details',
        { className: 'ghs-details' },
        h('summary', { className: 'ghs-summary' }, t('guideTitle')),
        h(
          'div',
          { className: 'ghs-details-body' },
          h(
            'ol',
            { className: 'ghs-steps' },
            h('li', null, t('guideStep1')),
            h('li', null, t('guideStep2')),
            h('li', null, t('guideStep3')),
          ),
          h(
            'div',
            { className: 'ghs-row' },
            h(
              'a',
              {
                className: 'ghs-link',
                href: 'https://github.com/settings/personal-access-tokens/new',
                target: '_blank',
                rel: 'noreferrer',
              },
              t('guideFineGrainedLink'),
            ),
            h(
              'a',
              {
                className: 'ghs-link',
                href: 'https://github.com/settings/tokens/new',
                target: '_blank',
                rel: 'noreferrer',
              },
              t('guideClassicLink'),
            ),
          ),
          h('p', { className: 'ghs-hint' }, t('guideDocsHint')),
        ),
      )

      const planCard =
        plan === null
          ? null
          : h(
              'section',
              { className: 'ghs-card' },
              h(
                'div',
                { className: 'ghs-card-head' },
                h('h3', { className: 'ghs-card-title' }, t('diffTitle')),
                h(
                  'span',
                  { className: 'ghs-hint' },
                  t('diffSummary', {
                    pull: (plan.counts?.pullNew ?? 0) + (plan.counts?.pullAhead ?? 0),
                    push: (plan.counts?.pushNew ?? 0) + (plan.counts?.pushAhead ?? 0),
                    conflicts: plan.counts?.conflicts ?? 0,
                  }),
                ),
              ),
              h('p', { className: 'ghs-hint' }, t('diffScope')),
              (plan.conflicts ?? []).length === 0
                ? null
                : h(
                    'div',
                    { className: 'ghs-list ghs-scroll' },
                    ...(plan.conflicts ?? []).map((conflict) =>
                      h(ListItem, {
                        key: `conflict-${conflict.id}`,
                        title: conflict.id,
                        mono: true,
                        note: t('conflictNote', {
                          local: conflict.localEvents ?? 0,
                          remote: conflict.remoteEvents ?? 0,
                        }),
                        side: h(
                          'div',
                          { className: 'ghs-item-side' },
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'ghs-btn ghs-btn-danger',
                              disabled: busy !== null,
                              onClick: () => void doResolve(conflict, 'local'),
                            },
                            t('keepLocal'),
                          ),
                          h(
                            'button',
                            {
                              type: 'button',
                              className: 'ghs-btn',
                              disabled: busy !== null,
                              onClick: () => void doResolve(conflict, 'remote'),
                            },
                            t('keepRemote'),
                          ),
                        ),
                      }),
                    ),
                  ),
              h(
                'div',
                { className: 'ghs-list ghs-scroll' },
                ...((plan.pull ?? []).length === 0 && (plan.push ?? []).length === 0
                  ? [h('div', { key: 'empty', className: 'ghs-empty' }, t('planNoChange'))]
                  : [
                      ...(plan.pull ?? []).slice(0, 60).map((entry) =>
                        h(ListItem, {
                          key: `pull-${entry.id}`,
                          title: entry.id,
                          mono: true,
                          note:
                            entry.kind === 'new'
                              ? t('remoteNew', { events: entry.remote?.events ?? 0 })
                              : t('remoteAhead', {
                                  local: entry.remote?.localEvents ?? 0,
                                  remote: entry.remote?.events ?? 0,
                                }),
                          side: h(Badge, { tone: 'ghs-badge-brand' }, t('diffPull')),
                        }),
                      ),
                      ...(plan.push ?? []).slice(0, 60).map((entry) =>
                        h(ListItem, {
                          key: `push-${entry.id}`,
                          title: entry.id,
                          mono: true,
                          note:
                            entry.kind === 'new'
                              ? t('localNew', { events: entry.localEvents ?? 0 })
                              : t('localAhead', {
                                  remote: entry.remoteEvents ?? 0,
                                  local: entry.localEvents ?? 0,
                                }),
                          side: h(Badge, { tone: 'ghs-badge-warn' }, t('diffPush')),
                        }),
                      ),
                    ]),
              ),
            )

      const backupList =
        backups === null
          ? null
          : backups.length === 0
            ? h('p', { className: 'ghs-empty' }, t('noBackups'))
            : h(
                'div',
                { className: 'ghs-list ghs-scroll' },
                ...backups.map((backup) =>
                  h(ListItem, {
                    key: backup.name,
                    title: backup.name,
                    mono: true,
                    note: `${formatBytes(backup.size)} · ${formatTime(backup.time)}`,
                    side: h(
                      'button',
                      {
                        type: 'button',
                        className: 'ghs-btn',
                        disabled: busy !== null,
                        onClick: () => void restoreBackup(backup.name),
                      },
                      t('restore'),
                    ),
                  }),
                ),
              )

      const currentPluginVersion = pluginUpdateInfo?.currentVersion ?? status.version ?? null
      const latestPluginVersion = pluginUpdateInfo?.latest ?? null
      const updateReasonKeys = {
        'local-install': 'pluginUpdateLocal',
        'bundle-not-found': 'pluginUpdateBundleNotFound',
        'source-unavailable': 'pluginUpdateSourceUnavailable',
        'asset-missing': 'pluginUpdateAssetMissing',
        'restart-required': 'pluginUpdateRestartNeeded',
        'already-running': 'pluginUpdateAlreadyRunning',
        'manager-unavailable': 'pluginUpdateManagerUnavailable',
        'version-unavailable': 'pluginUpdateVersionUnavailable',
      }
      const updateReasonKey = updateReasonKeys[pluginUpdateInfo?.updateReason] ?? null
      const updateReasonText = updateReasonKey === null ? null : t(updateReasonKey)
      let pluginUpdateMessage = null
      if (pluginUpdateCheckBusy) pluginUpdateMessage = t('pluginUpdateChecking')
      else if (pluginUpdateInfo?.error) pluginUpdateMessage = t('pluginUpdateCheckFailed', { reason: pluginUpdateInfo.error })
      else if (latestPluginVersion !== null) {
        pluginUpdateMessage = currentPluginVersion === null
          ? t('pluginUpdateVersionUnavailable')
          : pluginUpdateInfo?.updateAvailable === true
            ? t('pluginUpdateAvailable', { version: latestPluginVersion.version })
            : pluginUpdateInfo?.aheadOfRelease === true
              ? t('pluginUpdateAhead', { version: latestPluginVersion.version })
              : t('pluginUpdateUpToDate')
      }
      const pluginUpdateRunning = pluginUpdateState?.status === 'running' || busy === 'plugin-update'
      const pluginUpdateTargetVersion = pluginUpdateState?.targetVersion ?? latestPluginVersion?.version ?? ''
      const pluginUpdateCard = h(
        'section',
        { className: 'ghs-card' },
        h(
          'div',
          { className: 'ghs-card-head' },
          h('h3', { className: 'ghs-card-title' }, t('pluginUpdateTitle')),
          pluginUpdateInfo?.updateAvailable === true
            ? h(Badge, { tone: 'ghs-badge-warn' }, t('pluginUpdateBadge'))
            : null,
        ),
        h('p', { className: 'ghs-hint' }, t('pluginUpdateHint')),
        h(
          'div',
          { className: 'ghs-grid' },
          h(Stat, {
            label: t('pluginUpdateInstalled'),
            value: currentPluginVersion === null ? t('notAvailable') : `v${currentPluginVersion}`,
          }),
          h(Stat, {
            label: t('pluginUpdateLatest'),
            value: latestPluginVersion === null ? t('notAvailable') : `v${latestPluginVersion.version}`,
          }),
        ),
        pluginUpdateRunning
          ? h(
              'p',
              { className: 'ghs-hint', role: 'status', 'aria-live': 'polite' },
              t('pluginUpdateRunning', { version: pluginUpdateTargetVersion }),
            )
          : pluginUpdateMessage === null
            ? null
            : h(
                'p',
                {
                  className: 'ghs-hint',
                  role: pluginUpdateInfo?.error ? 'alert' : 'status',
                  'aria-live': 'polite',
                },
                pluginUpdateMessage,
              ),
        !pluginUpdateRunning
          && pluginUpdateInfo?.updateAvailable === true
          && pluginUpdateInfo?.canUpdate === false
          && updateReasonText !== null
          ? h('p', { className: 'ghs-hint' }, updateReasonText)
          : null,
        h(
          'div',
          { className: 'ghs-row' },
          h(
            'button',
            {
              type: 'button',
              className: 'ghs-btn',
              disabled: busy !== null || pluginUpdateCheckBusy,
              onClick: () => void checkPluginUpdate(true),
            },
            pluginUpdateCheckBusy ? t('pluginUpdateChecking') : t('pluginUpdateCheck'),
          ),
          pluginUpdateInfo?.canUpdate === true && !pluginUpdateRunning
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'ghs-btn ghs-btn-primary',
                  disabled: busy !== null || pluginUpdateCheckBusy,
                  onClick: () => void startPluginUpdate(),
                },
                t('pluginUpdateUpdate', { version: latestPluginVersion?.version ?? '' }),
              )
            : null,
          latestPluginVersion?.htmlUrl !== undefined && latestPluginVersion?.htmlUrl !== null
            ? h(
                'a',
                {
                  className: 'ghs-link',
                  href: latestPluginVersion.htmlUrl,
                  target: '_blank',
                  rel: 'noreferrer',
                },
                t('pluginUpdateOpenRelease'),
              )
            : null,
        ),
      )

      const workspaceItems = workspaceMapping?.workspaces ?? []
      const prefixRules = preferences.workspacePathRules ?? []
      const editableWorkspaceCount = workspaceItems.filter((workspace) => workspace.editable === true).length
      const hasWorkspaceChanges = workspaceItems.some(
        (workspace) =>
          workspace.editable === true
          && String(workspaceDrafts[workspace.id] ?? '').trim() !== String(workspace.localPath ?? '').trim(),
      )
      const workspaceListBlock = !remoteReady
        ? h(
            'p',
            { className: 'ghs-hint' },
            repoSpec === '' || !hasCredential || remotePublic
              ? t('workspaceListUnavailable')
              : t('workspaceListNotReady'),
          )
        : workspaceMapping === null
          ? h('p', { className: 'ghs-hint' }, t('workspaceListLoading'))
          : workspaceMapping.error !== undefined && workspaceMapping.error !== null
            ? h(
                'div',
                { className: 'ghs-notice ghs-notice-bad', role: 'alert' },
                t('workspaceListError', { reason: workspaceMapping.error }),
              )
            : workspaceItems.length === 0
              ? h('p', { className: 'ghs-hint' }, t('workspaceListEmpty'))
              : h(
                  'div',
                  { className: 'ghs-list ghs-scroll' },
                  ...workspaceItems.map((workspace) => {
                    const editable = workspace.editable === true
                    const draft = workspaceDrafts[workspace.id] ?? ''
                    const localMatch = ['id', 'sessions', 'path', 'title-and-folder'].includes(workspace.how)
                    const mappingNote = workspace.resolved !== true
                      ? workspace.pathRule === true
                        ? t('workspaceRuleNeedsEdit')
                        : t('workspaceNeedsLocalPath')
                      : localMatch
                        ? t('workspaceMappedLocally')
                        : workspace.pathRule === true
                          ? t('workspaceMappedByRule')
                          : t('workspaceMappedAutomatically')
                    return h(
                      'div',
                      { className: 'ghs-item', key: workspace.id },
                      h(
                        'div',
                        { className: 'ghs-item-main' },
                        h('span', { className: 'ghs-item-title' }, workspace.title || workspace.id),
                        h('span', { className: 'ghs-item-note ghs-mono', dir: 'ltr' }, workspace.remotePath),
                        h('span', { className: 'ghs-item-note' }, mappingNote),
                      ),
                      h(
                        'div',
                        { className: 'ghs-item-side' },
                        editable
                          ? h('input', {
                              className: 'ghs-input ghs-code',
                              value: draft,
                              spellCheck: false,
                              placeholder: t('workspaceLocalPathPlaceholder'),
                              'aria-label': `${t('workspaceLocalPathLabel')}: ${workspace.title || workspace.id}`,
                              disabled: busy !== null || workspaceLoading !== null,
                              onChange: (event) => {
                                const next = event.target.value
                                setWorkspaceSaveError(null)
                                setWorkspaceDrafts((previous) => ({ ...previous, [workspace.id]: next }))
                              },
                            })
                          : h(
                              'span',
                              { className: 'ghs-hint ghs-mono', dir: 'ltr' },
                              workspace.localPath ?? t('notAvailable'),
                            ),
                      ),
                    )
                  }),
                )

      const repoError = typeof remote.error === 'string' && remote.error !== '' && repoSpec !== '' ? remote.error : null

      return h(
        'div',
        {
          className: 'ghs-page',
          dir: rtl ? 'rtl' : 'ltr',
          lang: activeLocale === 'fa' ? 'fa' : 'en',
          'aria-busy': busy !== null ? 'true' : 'false',
        },
        header,
        busy === null ? null : h(Progress, { label: t('busyWorking') }),
        error === null ? null : h('div', { className: 'ghs-notice ghs-notice-bad', role: 'alert' }, error),
        notice === null ? null : h('div', { className: 'ghs-notice ghs-notice-ok', role: 'status' }, notice),
        issues === null
          ? null
          : h(
              'div',
              {
                className: `ghs-notice ${issues.tone === 'bad' ? 'ghs-notice-bad' : 'ghs-notice-warn'}`,
                role: issues.tone === 'bad' ? 'alert' : 'status',
              },
              h('div', null, issues.title),
              issues.items.length === 0
                ? null
                : h(
                    'ul',
                    { className: 'ghs-issue-list' },
                    ...issues.items.map((item, index) => h('li', { key: `issue-${index}` }, item)),
              ),
            ),
        pluginUpdateCard,

        h(
          'section',
          { className: 'ghs-card' },
          h(
            'div',
            { className: 'ghs-card-head' },
            h('h3', { className: 'ghs-card-title' }, t('repo')),
            h(Badge, { tone: repoBadge.tone }, repoBadge.text),
          ),
          h(
            'div',
            { className: 'ghs-row' },
            h('input', {
              className: 'ghs-input ghs-code',
              value: repoDraft,
              spellCheck: false,
              placeholder: t('repoPlaceholder'),
              'aria-label': t('repo'),
              disabled: busy !== null,
              onChange: (event) => setRepoDraft(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter' && busy === null) saveRepository()
              },
            }),
            h(
              'button',
              {
                type: 'button',
                className: 'ghs-btn',
                disabled: busy !== null,
                onClick: saveRepository,
              },
              t('save'),
            ),
            remote.exists === false
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'ghs-btn ghs-btn-primary',
                    disabled: busy !== null || repoSpec === '',
                    onClick: () => void doCreateRepo(),
                  },
                  busy === 'create-repo' ? t('creatingRepo') : t('createRepo'),
                )
              : null,
          ),
          remotePublic ? h('div', { className: 'ghs-notice ghs-notice-bad', role: 'alert' }, t('repoPublicWarning')) : null,
          remoteReadOnly ? h('div', { className: 'ghs-notice ghs-notice-warn', role: 'status' }, t('repoReadOnlyWarning')) : null,
          repoError === null ? null : h('p', { className: 'ghs-hint' }, repoError),
          remote.exists === false ? h('p', { className: 'ghs-hint' }, t('repoCreateHelp')) : null,
          h(
            'div',
            { className: 'ghs-grid' },
            h(Stat, {
              label: t('lastPush'),
              value: remoteExists && remote.manifest?.pushedAt ? formatTime(remote.manifest.pushedAt) : t('notAvailable'),
            }),
            h(Stat, {
              label: t('remoteSessions'),
              value: remoteExists && remote.manifest?.counts ? String(remote.manifest.counts.sessions ?? 0) : t('notAvailable'),
            }),
            h(Stat, { label: t('localSessions'), value: String(local.sessions ?? 0) }),
            h(Stat, { label: t('localData'), value: formatBytes(local.bytes ?? 0) }),
            h(Stat, { label: t('deviceId'), value: status.device?.id ?? t('notAvailable'), mono: true }),
            h(Stat, {
              label: t('githubCredential'),
              value: hasCredential ? t('ready') : t('missingCredential'),
              tone: hasCredential ? 'ghs-ok' : 'ghs-bad',
            }),
          ),
        ),

        h(
          'section',
          { className: 'ghs-card' },
          h(
            'div',
            { className: 'ghs-card-head' },
            h('h3', { className: 'ghs-card-title' }, t('account')),
            hasCredential
              ? accountProblem
                ? h(Badge, { tone: 'ghs-badge-bad' }, t('credentialProblemBadge'))
                : h(Badge, { tone: 'ghs-badge-brand' }, loginName ? `@${loginName}` : t('credentialReady'))
              : h(Badge, { tone: 'ghs-badge-bad' }, t('notSignedIn')),
          ),
          hasCredential
            ? h(
                'div',
                { className: 'ghs-account-row' },
                h(
                  'div',
                  { className: 'ghs-account-main' },
                  h(
                    'span',
                    { className: 'ghs-account-name' },
                    accountProblem ? t('credentialProblemBadge') : loginName ? `@${loginName}` : t('credentialReady'),
                  ),
                  h('span', { className: 'ghs-hint' }, accountMetaParts.join(' · ')),
                ),
                h(
                  'div',
                  { className: 'ghs-row' },
                  !showTokenForm
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'ghs-btn ghs-btn-quiet',
                          disabled: busy !== null,
                          onClick: () => setShowTokenForm(true),
                        },
                        t('useDifferentToken'),
                      )
                    : null,
                  canSignOut
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'ghs-btn ghs-btn-danger',
                          disabled: busy !== null,
                          onClick: () => void signOut(),
                        },
                        busy === 'signout' ? t('removingToken') : t('removeToken'),
                      )
                    : null,
                ),
              )
            : null,
          hasCredential && accountProblem
            ? h('div', { className: 'ghs-notice ghs-notice-bad', role: 'alert' }, t('credentialProblem'))
            : null,
          hasCredential && account?.repoReason
            ? h('div', { className: 'ghs-notice ghs-notice-warn' }, account.repoReason)
            : null,
          hasCredential && !canSignOut && !showTokenForm
            ? h('p', { className: 'ghs-hint' }, t('replaceNote'))
            : null,
          !hasCredential || showTokenForm ? tokenForm : null,
          oauthSection,
          hasCredential ? null : loginBox,
          guideSection,
        ),

        h(
          'section',
          { className: 'ghs-card' },
          h(
            'div',
            { className: 'ghs-card-head' },
            h('h3', { className: 'ghs-card-title' }, t('workspacePathsTitle')),
            h(
              'button',
              {
                type: 'button',
                className: 'ghs-btn ghs-btn-quiet',
                disabled: busy !== null || workspaceLoading !== null || !remoteReady,
                onClick: () => void loadWorkspaceMapping(),
              },
              workspaceLoading === 'loading' ? t('workspaceListLoading') : t('workspaceListRefresh'),
            ),
          ),
          h('p', { className: 'ghs-hint' }, t('workspacePathsHint')),
          workspaceListBlock,
          remoteReady && editableWorkspaceCount > 0
            ? h(
                'div',
                { className: 'ghs-row' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'ghs-btn ghs-btn-primary',
                    disabled: busy !== null || workspaceLoading !== null || !hasWorkspaceChanges,
                    onClick: () => void saveWorkspacePaths(),
                  },
                  workspaceLoading === 'saving' ? t('workspacePathsSaving') : t('workspaceSavePaths'),
                ),
              )
            : null,
          workspaceSaveError === null
            ? null
            : h('div', { className: 'ghs-notice ghs-notice-bad', role: 'alert' }, workspaceSaveError),
          h('p', { className: 'ghs-label' }, t('workspacePrefixRulesTitle')),
          h('p', { className: 'ghs-hint' }, t('workspacePrefixRulesHint')),
          prefixRules.length === 0
            ? h('p', { className: 'ghs-empty' }, t('noPathRules'))
            : h(
                'div',
                { className: 'ghs-list ghs-scroll' },
                ...prefixRules.map((rule) =>
                  h(ListItem, {
                    key: `${rule.from}\u0000${rule.to}`,
                    title: `${rule.from} → ${rule.to}`,
                    mono: true,
                    side: h(
                      'button',
                      {
                        type: 'button',
                        className: 'ghs-btn ghs-btn-quiet',
                        disabled: busy !== null,
                        onClick: () => void removeMappingRule(rule),
                      },
                      t('removeRule'),
                    ),
                  }),
                ),
              ),
          h(
            'div',
            { className: 'ghs-row' },
            h('input', {
              className: 'ghs-input ghs-code',
              value: ruleFrom,
              spellCheck: false,
              placeholder: t('remotePrefixPlaceholder'),
              'aria-label': t('remotePrefix'),
              disabled: busy !== null,
              onChange: (event) => setRuleFrom(event.target.value),
            }),
            h('input', {
              className: 'ghs-input ghs-code',
              value: ruleTo,
              spellCheck: false,
              placeholder: t('localPrefixPlaceholder'),
              'aria-label': t('localPrefix'),
              disabled: busy !== null,
              onChange: (event) => setRuleTo(event.target.value),
            }),
            h(
              'button',
              {
                type: 'button',
                className: 'ghs-btn',
                disabled: busy !== null,
                onClick: saveMappingRule,
              },
              t('addPathRule'),
            ),
          ),
        ),

        h(
          'section',
          { className: 'ghs-card' },
          h(
            'div',
            { className: 'ghs-card-head' },
            h('h3', { className: 'ghs-card-title' }, t('pushSection')),
            busy === null ? null : h('span', { className: 'ghs-hint' }, t('busyWorking')),
          ),
          h(
            'div',
            { className: 'ghs-row' },
            h(
              'button',
              {
                type: 'button',
                className: 'ghs-btn',
                disabled: busy !== null || !remoteReady,
                title: !remoteReady ? t('repoRequired') : undefined,
                onClick: () => void doPreview(),
              },
              busy === 'plan' ? t('previewing') : t('preview'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'ghs-btn ghs-btn-primary',
                disabled: busy !== null || !remoteWritable,
                title: !remoteReady ? t('repoRequired') : !remoteWritable ? t('repoNotWritable') : undefined,
                onClick: () => void doPush(),
              },
              busy === 'push' ? t('pushing') : t('push'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'ghs-btn',
                disabled: busy !== null || !remoteReady,
                title: !remoteReady ? t('repoRequired') : undefined,
                onClick: () => void doPull(),
              },
              busy === 'pull' ? t('pulling') : t('pull'),
            ),
          ),
          pushFailure === null
            ? null
            : h(
                'div',
                { className: 'ghs-notice ghs-notice-bad', role: 'alert' },
                h('div', null, pushFailure.message),
                pushFailure.details.length === 0
                  ? null
                  : h(
                      'ul',
                      { className: 'ghs-issue-list' },
                      ...pushFailure.details.map((item, index) =>
                        h('li', { key: `push-failure-${index}` }, item)),
                    ),
              ),
          credentialsOn
            ? h(
                'div',
                { className: 'ghs-form' },
                h('span', { className: 'ghs-label' }, t('passphrase')),
                h('p', { className: 'ghs-hint' }, t('passphraseNote')),
                h('input', {
                  className: 'ghs-input',
                  type: 'password',
                  value: passphrase,
                  autoComplete: 'off',
                  placeholder: t('passphrasePlaceholder'),
                  'aria-label': t('passphrase'),
                  disabled: busy !== null,
                  onChange: (event) => setPassphrase(event.target.value),
                }),
              )
            : null,
          preferences.lastSyncAt
            ? h(
                'span',
                { className: 'ghs-hint' },
                t('lastSync', {
                  time: formatTime(preferences.lastSyncAt),
                  direction:
                    preferences.lastDirection === 'push' ? t('lastSyncPush') : t('lastSyncPull'),
                }),
              )
            : null,
        ),

        planCard,

        h(
          'section',
          { className: 'ghs-card' },
          h(
            'div',
            { className: 'ghs-card-head' },
            h('h3', { className: 'ghs-card-title' }, t('syncContent')),
            h('span', { className: 'ghs-hint' }, t('syncContentHint')),
          ),
          h('div', { className: 'ghs-toggles' }, ...sectionRows),
          sessionsOn && !workspacesOn
            ? h('div', { className: 'ghs-notice ghs-notice-warn' }, t('mappingNeedsWorkspaces'))
            : null,
        ),

        h(
          'section',
          { className: 'ghs-card' },
          h(
            'div',
            { className: 'ghs-card-head' },
            h('h3', { className: 'ghs-card-title' }, t('automation')),
          ),
          h(
            'div',
            { className: 'ghs-toggles' },
            h(
              'div',
              { className: 'ghs-toggle' },
              h(
                'div',
                { className: 'ghs-toggle-text' },
                h('span', { className: 'ghs-toggle-label' }, t('autoPullOnStart')),
                h('span', { className: 'ghs-toggle-note' }, t('autoPullNote')),
              ),
              h(Switch, {
                checked: preferences.autoPullOnStart === true,
                label: t('autoPullOnStart'),
                busy: busy !== null,
                onChange: (next) => void savePreferences({ autoPullOnStart: next }),
              }),
            ),
            h(
              'div',
              { className: 'ghs-toggle' },
              h(
                'div',
                { className: 'ghs-toggle-text' },
                h('span', { className: 'ghs-toggle-label' }, t('backgroundSync')),
                h(
                  'span',
                  { className: 'ghs-toggle-note' },
                  schedule.enabled === true ? t('scheduleOnNote') : t('backgroundSyncOff'),
                ),
              ),
              h(Switch, {
                checked: schedule.enabled === true,
                label: t('backgroundSync'),
                busy: busy !== null,
                onChange: (next) => void savePreferences({ schedule: { enabled: next } }),
              }),
            ),
          ),
          schedule.enabled !== true
            ? null
            : h(
                'div',
                { className: 'ghs-row' },
                h(
                  'select',
                  {
                    className: 'ghs-select',
                    value: schedule.kind === 'daily' ? 'daily' : 'interval',
                    'aria-label': t('backgroundSync'),
                    disabled: busy !== null,
                    onChange: (event) => void savePreferences({ schedule: { kind: event.target.value } }),
                  },
                  h('option', { value: 'daily' }, t('scheduleDaily')),
                  h('option', { value: 'interval' }, t('scheduleInterval')),
                ),
                schedule.kind === 'daily'
                  ? h('input', {
                      className: 'ghs-input ghs-narrow',
                      type: 'time',
                      value: schedule.dailyTime ?? '02:00',
                      'aria-label': t('scheduleTime'),
                      disabled: busy !== null,
                      onChange: (event) => {
                        const value = event.target.value
                        if (/^\d{2}:\d{2}$/.test(value)) void savePreferences({ schedule: { dailyTime: value } })
                      },
                    })
                  : h('input', {
                      className: 'ghs-input ghs-narrow',
                      type: 'number',
                      min: 1,
                      max: 1440,
                      defaultValue: schedule.intervalMinutes ?? 30,
                      'aria-label': t('scheduleMinutes'),
                      disabled: busy !== null,
                      onBlur: (event) => {
                        const value = Math.max(1, Math.min(1440, Number(event.target.value) || 1))
                        if (value !== (schedule.intervalMinutes ?? 30)) {
                          void savePreferences({ schedule: { intervalMinutes: value } })
                        }
                      },
                    }),
                h(
                  'select',
                  {
                    className: 'ghs-select',
                    value: schedule.mode === 'pull' ? 'pull' : 'push',
                    'aria-label': t('scheduleMode'),
                    disabled: busy !== null,
                    onChange: (event) => void savePreferences({ schedule: { mode: event.target.value } }),
                  },
                  h('option', { value: 'push' }, t('pushOnly')),
                  h('option', { value: 'pull' }, t('pullOnly')),
                ),
              ),
          schedule.enabled === true && schedule.kind === 'daily'
            ? h(
                'div',
                { className: 'ghs-toggle' },
                h(
                  'div',
                  { className: 'ghs-toggle-text' },
                  h('span', { className: 'ghs-toggle-label' }, t('catchUp')),
                  h('span', { className: 'ghs-toggle-note' }, t('catchUpNote')),
                ),
                h(Switch, {
                  checked: schedule.catchUp !== false,
                  label: t('catchUp'),
                  busy: busy !== null,
                  onChange: (next) => void savePreferences({ schedule: { catchUp: next } }),
                }),
              )
            : null,
        ),

        h(
          'section',
          { className: 'ghs-card' },
          h('div', { className: 'ghs-card-head' }, h('h3', { className: 'ghs-card-title' }, t('deviceSection'))),
          h(
            'div',
            { className: 'ghs-row' },
            h('input', {
              className: 'ghs-input',
              value: deviceDraft,
              placeholder: t('deviceNamePlaceholder'),
              'aria-label': t('deviceName'),
              disabled: busy !== null,
              onChange: (event) => setDeviceDraft(event.target.value),
            }),
            h(
              'button',
              {
                type: 'button',
                className: 'ghs-btn',
                disabled: busy !== null,
                onClick: () => void savePreferences({ deviceLabel: deviceDraft.trim() }),
              },
              t('saveDeviceName'),
            ),
          ),
          h(
            'div',
            { className: 'ghs-row' },
            h('input', {
              className: 'ghs-input ghs-narrow ghs-code',
              defaultValue: preferences.branch ?? 'main',
              'aria-label': t('branch'),
              disabled: busy !== null,
              onBlur: (event) => {
                const value = event.target.value.trim() || 'main'
                if (value !== (preferences.branch ?? 'main')) void savePreferences({ branch: value })
              },
            }),
            h('span', { className: 'ghs-hint' }, t('branchNote')),
          ),
          h(
            'div',
            { className: 'ghs-row' },
            h('input', {
              className: 'ghs-input ghs-narrow',
              type: 'number',
              min: 1,
              max: 100,
              defaultValue: preferences.keepBackups ?? 10,
              'aria-label': t('keepBackups'),
              disabled: busy !== null,
              onBlur: (event) => {
                const value = Math.max(1, Math.min(100, Number(event.target.value) || 10))
                if (value !== (preferences.keepBackups ?? 10)) void savePreferences({ keepBackups: value })
              },
            }),
            h('span', { className: 'ghs-hint' }, t('keepBackups')),
          ),
        ),

        h(
          'section',
          { className: 'ghs-card' },
          h(
            'div',
            { className: 'ghs-card-head' },
            h('h3', { className: 'ghs-card-title' }, t('backups')),
            h(
              'div',
              { className: 'ghs-row' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'ghs-btn',
                  disabled: busy !== null,
                  onClick: () => void loadBackups(),
                },
                backups === null ? t('viewBackups') : t('refresh'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'ghs-btn',
                  disabled: busy !== null,
                  onClick: () => void pruneBackups(),
                },
                t('pruneBackups'),
              ),
            ),
          ),
          h('p', { className: 'ghs-hint' }, t('backupsNote')),
          backupList,
        ),
      )
    }

    function MainPanel(props) {
      return h('div', { className: 'ghs-main' }, h('div', { className: 'ghs-main-inner' }, h(SyncPage, props)))
    }

    function SettingsPanel(props) {
      return h(SyncPage, props)
    }

    // ── icons ─────────────────────────────────────────────────────────────────

    function SyncIcon({ size = 18 }) {
      return h(
        'svg',
        {
          viewBox: '0 0 20 20',
          width: size,
          height: size,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          style: { display: 'block', flex: 'none' },
        },
        h('path', { d: 'M16.2 7.5A6.5 6.5 0 0 0 4.7 5.7' }),
        h('path', { d: 'M3.8 12.5a6.5 6.5 0 0 0 11.5 1.8' }),
        h('path', { d: 'M16.2 3.8v3.7h-3.7' }),
        h('path', { d: 'M3.8 16.2v-3.7h3.7' }),
        h('path', { d: 'M9.1 9.5V8.3a1.9 1.9 0 0 1 3.8 0v1.2' }),
        h('rect', { x: 8.1, y: 9.3, width: 5.8, height: 4.4, rx: 1.1 }),
      )
    }

    // ── registration ──────────────────────────────────────────────────────────

    const inject = ['slots', 'locale']

    function apply(ctx) {
      const t = ctx.locale.bind(NS)

      if (typeof document !== 'undefined') {
        ctx.effect(() => {
          const cssId = 'dsh-github-sync/client.css'
          const selector = `style[data-plugin-css="${cssId}"]`
          const existing = document.querySelector(selector)
          if (existing !== null) {
            existing.textContent = CSS
          } else {
            const tag = document.createElement('style')
            tag.dataset.plugin = 'dsh-github-sync'
            tag.dataset.pluginCss = cssId
            tag.textContent = CSS
            document.head.appendChild(tag)
          }
          return () => {
            const owned = document.querySelector(selector)
            if (owned !== null) owned.remove()
          }
        }, 'dsh-github-sync: stylesheet')
      }

      ctx.effect(() => {
        const disposers = []
        if (!ctx.locale.getLocale().locales.some((entry) => entry.id === 'fa')) {
          disposers.push(ctx.locale.addLanguage({ id: 'fa', label: 'فارسی', fallback: 'en' }))
        }
        disposers.push(ctx.locale.register(NS, 'en', EN))
        disposers.push(ctx.locale.register(NS, 'fa', FA))
        return () => {
          for (const dispose of disposers.reverse()) {
            try {
              if (typeof dispose === 'function') dispose()
            } catch {
              // The locale service may already have disposed this registration.
            }
          }
        }
      }, 'dsh-github-sync: locale dictionaries')

      const uiInjected = {
        getLocale: () => ctx.locale.getLocale(),
        subscribeLocale: (listener) => ctx.locale.subscribe(listener),
        setLocale: (id) => ctx.locale.setLocale(id),
      }
      const injectUi = () => uiInjected

      ctx.slots.inject('main', () =>
        ctx.slots.register(
          {
            name: 'main',
            key: PANEL_ID,
            locale: NS,
            inject: injectUi,
          },
          MainPanel,
        ),
      )

      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          {
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 15,
            locale: NS,
            label: () => t('panel'),
          },
          SyncIcon,
        ),
      )

      ctx.slots.inject('settings.section', () => {
        const disposers = [
          ctx.slots.register(
            {
              name: 'settings.section',
              id: PANEL_ID,
              order: 38,
              locale: NS,
              label: () => t('settings'),
              inject: injectUi,
            },
            SettingsPanel,
          ),
        ]
        try {
          const stopIcon = ctx.slots.inject('settings.section.icon', () => {
            const disposeIcon = ctx.slots.register({ name: 'settings.section.icon', id: PANEL_ID }, SyncIcon)
            disposers.push(disposeIcon)
            return disposeIcon
          })
          if (typeof stopIcon === 'function') disposers.push(stopIcon)
        } catch (failure) {
          console.error('[dsh-github-sync] settings nav icon failed to register (page unaffected):', failure)
        }
        return () => {
          for (const dispose of disposers) {
            try {
              dispose()
            } catch {
              // Already disposed by the slot service.
            }
          }
        }
      })
    }

    return { inject, apply, name: 'dsh-github-sync-client' }
  },
})
