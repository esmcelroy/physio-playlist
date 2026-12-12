<script lang="ts">
  import { previewCue } from '../lib/audio'
  import { db, importBackup, parseDb } from '../lib/db.svelte'
  import { account, accountRequest, accountSignal, lockAccount, resolveAccount, signInAgain } from '../lib/account.svelte'
  import { authClient, externalLogin } from '../lib/auth'
  import { exportLegacyMedia, exportMedia } from '../lib/media'
  import { syncNow, syncState } from '../lib/sync.svelte'
  import type { Cue } from '../lib/timeline'

  const cues: { cue: Cue; label: string }[] = [
    { cue: 'go', label: 'Start holding' },
    { cue: 'release', label: 'Release / switch side' },
    { cue: 'set', label: 'Set finished' },
    { cue: 'stretch', label: 'Next stretch' },
    { cue: 'done', label: 'Routine complete' },
  ]

  let message = $state('')
  let signingOut = $state(false)
  let signOutError = $state('')
  let linking = $state(false)
  let linkMessage = $state('')
  let externalLinked = $state(false)
  let enrollmentPassword = $state('')
  let enrollmentConfirmation = $state('')
  let enrolling = $state(false)
  let enrollmentError = $state('')
  const signal = accountSignal()
  const hasLegacyLibrary = localStorage.getItem('physio-playlist') !== null

  async function enrollPassword(event: SubmitEvent) {
    event.preventDefault()
    if (enrolling) return
    enrollmentError = ''
    if (enrollmentPassword !== enrollmentConfirmation) {
      enrollmentError = 'Passwords do not match.'
      return
    }
    enrolling = true
    try {
      const request = accountRequest()
      const res = await request('/api/account/enroll-password', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: enrollmentPassword }),
      })
      if (!res.ok) {
        const out = res.headers.get('Content-Type')?.includes('application/json') ? await res.json() : null
        throw new Error(out?.error || 'Could not add a password. Reconnect and try again.')
      }
      enrollmentPassword = ''
      enrollmentConfirmation = ''
      if (!signal.aborted) await resolveAccount()
    } catch (error) {
      enrollmentError = error instanceof Error ? error.message : 'Could not add a password. Reconnect and try again.'
    } finally {
      enrolling = false
    }
  }

  $effect(() => {
    const provider = account.oidc?.id
    const userId = account.user?.id
    if (!provider || account.status !== 'online') return
    let active = true
    void authClient.listAccounts().then((out) => {
      if (active && account.user?.id === userId && !out.error) externalLinked = out.data.some((a) => a.providerId === provider)
    }).catch(() => {})
    const params = new URLSearchParams(location.search)
    if (params.get('auth') === 'linked') {
      linkMessage = params.has('error') ? 'Could not link this login. Use a verified external account with the same email, and sign in again before retrying.' : 'External login linked to this account.'
      history.replaceState(null, '', location.pathname)
    }
    return () => { active = false }
  })

  async function linkExternal() {
    if (!account.oidc || account.status !== 'online' || linking) return
    if (!confirm(`Link an external login to ${account.user?.email}? Only continue with your own external account using the same verified email address.`)) return
    linking = true
    linkMessage = ''
    try { await externalLogin(account.oidc.id, true) }
    catch (err) {
      linkMessage = err instanceof Error ? err.message : 'Could not reach the server.'
      linking = false
    }
  }

  async function signOut() {
    signingOut = true
    signOutError = ''
    try {
      const out = await authClient.signOut()
      if (out.error) throw new Error('Could not sign out. Reconnect and try again.')
      lockAccount()
      account.status = 'signed-out'
    } catch (err) {
      signOutError = err instanceof Error ? err.message : 'Could not sign out. Reconnect and try again.'
    } finally {
      signingOut = false
    }
  }

  const syncText = $derived(
    {
      idle: 'Not synced yet.',
      syncing: 'Syncing…',
      synced: `Synced${syncState.lastSynced ? ` at ${new Date(syncState.lastSynced).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''}.`,
      offline: "You're offline. Changes are saved on this device and sync when you're back online.",
      'signed-out': 'Your sign-in has expired. Sign in again to sync; your changes are kept on this device.',
      unavailable: "The sync server isn't reachable. Changes are saved on this device and sync later.",
      error: 'Sync failed. Changes are saved on this device and it will try again.',
    }[syncState.status],
  )

  async function exportDb(legacy = false) {
    try {
      const snapshot = legacy ? parseDb(localStorage.getItem('physio-playlist')!) : $state.snapshot(db)
      const ids = snapshot.stretches.flatMap((s) => (s.mediaId ? [s.mediaId] : []))
      const media = await (legacy ? exportLegacyMedia(ids) : exportMedia(ids))
      if (signal.aborted) return
      const blob = new Blob([JSON.stringify({ ...snapshot, media }, null, 2)], { type: 'application/json' })
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `physio-playlist-${legacy ? 'previous-device-' : ''}${new Date().toISOString().slice(0, 10)}.json`
      a.click()
      URL.revokeObjectURL(a.href)
    } catch (err) {
      message = err instanceof Error ? err.message : 'Could not export that library.'
    }
  }

  async function importDb(e: Event) {
    const input = e.currentTarget as HTMLInputElement
    const file = input.files?.[0]
    input.value = ''
    if (!file) return
    try {
      const data = await importBackup(file, () => confirm('Replace all your stretches and routines with this backup?'), signal)
      if (!data) return
      if (signal.aborted) return
      message = `Restored ${data.stretches.length} stretches and ${data.routines.length} routines.`
    } catch (err) {
      message = err instanceof Error ? err.message : 'Could not read that file.'
    }
  }
</script>

<div class="stack">
  <h1>Settings</h1>

  <div class="card stack">
    <h2>Account</h2>
    <p>{account.user?.email}</p>
    <p class="muted">{account.status === 'offline' ? 'Using a local offline copy. Connect to verify your account before syncing.' : 'Your library syncs only to this account.'}</p>
    <p class="muted">This browser keeps a separate offline copy for each account. Anyone with access to this browser can open its cached copy while offline. Use a trusted device.</p>
    <button onclick={lockAccount}>Lock library on this device</button>
    {#if account.authMode === 'builtin'}
      <button onclick={signOut} disabled={signingOut || account.status !== 'online'}>{signingOut ? 'Signing out…' : 'Sign out'}</button>
      {#if signOutError}<p role="alert">{signOutError}</p>{/if}
      <p class="muted">Signing out ends this session. Your offline copy and unsynced edits stay on this device.</p>
      {#if account.oidc}
        {#if externalLinked}
          <p>Linked to {account.oidc.name}.</p>
        {:else}
          <p class="muted">Add {account.oidc.name} as another way to sign in. The external account must have the same verified email. Accounts are never merged automatically.</p>
          <button onclick={linkExternal} disabled={linking || signingOut || account.status !== 'online'}>{linking ? 'Redirecting…' : `Link ${account.oidc.name}`}</button>
        {/if}
        {#if linkMessage}<p role="status">{linkMessage}</p>{/if}
      {/if}
    {/if}
  </div>

  {#if account.authMode === 'trusted-proxy' && account.passwordEnrollment}
    <section class="card stack">
      <h2>Add a password login</h2>
      {#if account.passwordEnrollment.enrolled}
        <p role="status">A password has been added to this account. Keep using your current sign-in until the operator enables built-in login.</p>
        <p class="muted">Your library and account stay the same. This screen cannot replace an existing password.</p>
      {:else}
        <p class="muted">The operator has enabled account enrollment. Your current proxy sign-in authorizes adding a password to {account.user?.email} only. Your stretches and routines will stay with this account.</p>
        <p class="muted">Adding a password does not switch off your current sign-in. Keep using it until the operator announces the change.</p>
        <form class="stack" onsubmit={enrollPassword}>
          <label>New password <input type="password" autocomplete="new-password" required minlength="12" maxlength="128" bind:value={enrollmentPassword} disabled={enrolling || account.status !== 'online'} /></label>
          <label>Confirm password <input type="password" autocomplete="new-password" required minlength="12" maxlength="128" bind:value={enrollmentConfirmation} disabled={enrolling || account.status !== 'online'} /></label>
          <span class="muted">Use 12–128 characters and a password unique to this app.</span>
          {#if enrollmentError}<p role="alert">{enrollmentError}</p>{/if}
          <button class="primary" disabled={enrolling || account.status !== 'online'}>{enrolling ? 'Adding password…' : 'Add password to this account'}</button>
        </form>
      {/if}
    </section>
  {/if}

  <div class="card stack">
    <label class="row toggle">
      <input type="checkbox" bind:checked={db.settings.announce} />
      <span>
        <strong>Spoken announcements</strong><br />
        <span class="muted">Say the stretch name, set and side after the beep.</span>
      </span>
    </label>
  </div>

  <div class="card stack">
    <h2>Beeps</h2>
    <p class="muted">Tap to hear each cue.</p>
    {#each cues as c (c.cue)}
      <button onclick={() => previewCue(c.cue)}>♪ {c.label}</button>
    {/each}
  </div>

  <div class="card stack">
    <h2>Sync</h2>
    <p class="muted">Stretches and routines sync to your account so every device has them. Common-library photos and videos live on the server and are cached separately for each account for offline playback. Personal uploads stay on this device.</p>
    <p>{syncText}</p>
    {#if syncState.rejected.length}
      <p class="muted">Not synced, check the name and numbers: {syncState.rejected.join(', ')}</p>
    {/if}
    {#if syncState.status === 'signed-out'}
      <button class="primary" onclick={signInAgain}>Sign in again</button>
    {:else}
      <button disabled={syncState.status === 'syncing'} onclick={() => syncNow()}>Sync now</button>
    {/if}
  </div>

  <div class="card stack">
    <h2>Backup</h2>
    <p class="muted">Export your library and personal photos and videos to keep a copy or move personal media to another device. Shared common-library media stays a versioned server reference; it is not included in this file. The operator must back up the server’s media directory and database together.</p>
    <div class="row">
      <button class="grow" onclick={() => exportDb()}>Export</button>
      <label class="grow file-button">
        <input type="file" accept="application/json,.json" onchange={importDb} hidden />
        <span>Import</span>
      </label>
    </div>
    {#if hasLegacyLibrary}
      <p class="muted">A previous device library has no recorded account owner, so it was not uploaded. Download it to recover unsynced edits and media, then import it only into the account it belongs to. The original stays on this device.</p>
      <button onclick={() => exportDb(true)}>Download previous device backup</button>
    {/if}
    {#if message}<p class="muted">{message}</p>{/if}
  </div>

  <p class="muted">
    Tip: start your podcast first, then press play here. Keep this screen open; it stays awake while a routine plays.
  </p>
</div>

<style>
  .toggle {
    align-items: flex-start;
    color: inherit;
    font-size: 1rem;
  }
  .toggle input {
    width: 1.3rem;
    height: 1.3rem;
    margin-top: 0.15rem;
  }
</style>
