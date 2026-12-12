<script lang="ts">
  import { onMount } from 'svelte'
  import { discardInvalidLibrary, importBackup, libraryAccount, persist, saveLibrary } from './lib/db.svelte'
  import { account, accountSignal, loadAuthConfig, lockAccount, resolveAccount, signInAgain, unlockOffline } from './lib/account.svelte'
  import { exportMedia } from './lib/media'
  import { MAX_STRETCHES } from './lib/limits'
  import AuthView from './views/AuthView.svelte'
  import { startSync, syncNow } from './lib/sync.svelte'
  import RoutineList from './views/RoutineList.svelte'
  import RoutineEditor from './views/RoutineEditor.svelte'
  import StretchLibrary from './views/StretchLibrary.svelte'
  import PlayerView from './views/PlayerView.svelte'
  import SettingsView from './views/SettingsView.svelte'
  import type { View } from './views/nav'

  persist()
  startSync()
  onMount(() => { void loadAuthConfig() })
  let resetPassword = $state(new URLSearchParams(location.search).get('auth') === 'reset')
  let externalError = $state(new URLSearchParams(location.search).get('auth') === 'oidc' && new URLSearchParams(location.search).has('error'))
  let recoveryMessage = $state('')
  let recoveryInput: HTMLInputElement | undefined = $state()

  async function downloadRecovery() {
    const signal = accountSignal()
    try {
      let raw = localStorage.getItem(`physio-playlist:${libraryAccount.id}`)
      if (raw === null) throw new Error('No saved device copy was found.')
      // Preserve malformed JSON verbatim. When readable, include referenced local
      // files without trusting the metadata or requesting any supplied URL.
      let data
      try { data = JSON.parse(raw) } catch { /* The original bytes remain downloadable. */ }
      if (data && typeof data === 'object' && !Array.isArray(data) && Array.isArray(data.stretches)) {
        const ids = data.stretches.slice(0, MAX_STRETCHES).flatMap((s: { mediaId?: unknown } | null) =>
          typeof s?.mediaId === 'string' ? [s.mediaId] : [])
        raw = JSON.stringify({ ...data, media: { ...data.media, ...await exportMedia(ids) } })
      }
      if (signal.aborted) return
      const a = document.createElement('a')
      a.href = URL.createObjectURL(new Blob([raw], { type: 'application/json' }))
      a.download = 'physio-playlist-device-recovery.json'
      a.click()
      URL.revokeObjectURL(a.href)
    } catch (error) {
      recoveryMessage = error instanceof Error ? error.message : 'Could not download the device copy.'
    }
  }

  async function recoverImport(event: Event) {
    const input = event.currentTarget as HTMLInputElement
    const file = input.files?.[0]
    input.value = ''
    if (!file) return
    try {
      await importBackup(file, () => confirm('Replace this device copy with the validated backup? Download the existing copy first if you need it.'), accountSignal())
    } catch (error) {
      recoveryMessage = error instanceof Error ? error.message : 'Could not import that backup.'
    }
  }

  async function recoverFromServer() {
    const id = account.user?.id
    await resolveAccount()
    if (!id || account.user?.id !== id || account.status !== 'online' || !libraryAccount.invalid) return
    if (!confirm('Discard this invalid device copy and reload your account library? Unsynced edits will be lost. Download the device copy first if you need it.')) return
    try {
      discardInvalidLibrary()
      await syncNow()
    } catch (error) {
      recoveryMessage = error instanceof Error ? error.message : 'Could not reload your account library.'
    }
  }
  $effect(() => {
    window.addEventListener('pagehide', saveLibrary)
    return () => window.removeEventListener('pagehide', saveLibrary)
  })

  let view = $state<View>({ name: new URLSearchParams(location.search).get('auth') === 'linked' ? 'settings' : 'routines' })
  const go = (v: View) => {
    view = v
    window.scrollTo(0, 0)
  }

  const tabs = [
    { name: 'routines', label: 'Routines' },
    { name: 'stretches', label: 'Stretches' },
    { name: 'settings', label: 'Settings' },
  ] as const
</script>

{#if resetPassword || externalError}
  <main class="account-gate stack">
    <h1>Physio Playlist</h1>
    <AuthView reset={resetPassword} ondone={() => { resetPassword = false; externalError = false }} />
  </main>
{:else if !account.user}
  <main class="account-gate stack">
    <h1>Physio Playlist</h1>
    {#if account.authMode === 'builtin' && (account.status === 'signed-out' || account.status === 'locked')}
      <AuthView />
    {:else}
    <section class="card stack" aria-live="polite">
      {#if account.status === 'loading'}
        <h2>Checking your account…</h2>
        <p class="muted">Your library stays locked until your account is verified.</p>
      {:else}
        <h2>{account.status === 'signed-out' ? 'Sign in to continue' : account.status === 'locked' ? 'Library locked' : 'Unable to verify your account'}</h2>
        <p class="muted">{account.status === 'signed-out' ? 'Your session expired or the signed-in account changed. Sign in again to open the right library.' : 'Your saved libraries remain on this device. Connect to verify your account.'}</p>
        <button class="primary" onclick={() => account.status === 'signed-out' ? signInAgain() : location.reload()}>Reconnect / sign in</button>
        {#if account.status === 'unavailable' && account.cached}
          <button onclick={unlockOffline}>Use offline copy for {account.cached.email}</button>
          <p class="muted">Only use this on a trusted device. This opens a local copy without verifying a login; it does not enable sync.</p>
        {/if}
      {/if}
    </section>
    {/if}
  </main>
{:else if libraryAccount.invalid}
  <main class="account-gate stack">
    <h1>Recover your device library</h1>
    <section class="card stack" aria-live="polite">
      <p>This device's saved copy could not be validated. It has not been overwritten, and sync is paused.</p>
      <p class="muted">Download it before replacing it. The download may need repair before it can be imported. Your account library on the server is unchanged.</p>
      <button class="primary" onclick={downloadRecovery}>Download device copy</button>
      <button onclick={() => recoveryInput?.click()}>Import validated backup</button>
      <input bind:this={recoveryInput} type="file" accept=".json,application/json" onchange={recoverImport} hidden />
      <button disabled={account.status !== 'online'} onclick={recoverFromServer}>Discard device copy and reload account library</button>
      <button onclick={lockAccount}>Lock library</button>
      {#if recoveryMessage}<p role="alert">{recoveryMessage}</p>{/if}
    </section>
  </main>
{:else}
{#key account.user.id}
{#if view.name === 'play'}
  {@const id = view.id}
  <PlayerView routineId={id} onexit={() => go({ name: 'routine', id })} />
{:else}
  <main>
    {#if libraryAccount.saveError}
      <p class="card save-error" role="alert">{libraryAccount.saveError}</p>
    {/if}
    {#if view.name === 'routines'}
      <RoutineList {go} />
    {:else if view.name === 'routine'}
      <RoutineEditor routineId={view.id} {go} />
    {:else if view.name === 'stretches'}
      <StretchLibrary />
    {:else if view.name === 'settings'}
      <SettingsView />
    {/if}
  </main>
  <nav>
    {#each tabs as t (t.name)}
      <button
        aria-current={view.name === t.name || (t.name === 'routines' && view.name === 'routine') ? 'page' : undefined}
        onclick={() => go({ name: t.name })}>{t.label}</button
      >
    {/each}
  </nav>
{/if}
{/key}
{/if}

<style>
  main {
    max-width: 640px;
    margin: 0 auto;
    padding: 1rem 1rem calc(5rem + env(safe-area-inset-bottom));
  }
  .account-gate {
    padding-top: 3rem;
  }
  .save-error {
    color: var(--danger);
    margin: 0 0 0.75rem;
  }
  nav {
    position: fixed;
    inset: auto 0 0 0;
    display: flex;
    background: var(--card);
    border-top: 1px solid var(--line);
    padding-bottom: env(safe-area-inset-bottom);
  }
  nav button {
    flex: 1;
    border: 0;
    border-radius: 0;
    min-height: 56px;
    background: none;
    color: var(--muted);
  }
  nav button[aria-current='page'] {
    color: var(--accent);
    font-weight: 600;
  }
</style>
