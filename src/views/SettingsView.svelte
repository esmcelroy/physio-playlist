<script lang="ts">
  import { previewCue } from '../lib/audio'
  import { db, parseDb } from '../lib/db.svelte'
  import { exportMedia, replaceAllMedia } from '../lib/media'
  import type { Cue } from '../lib/timeline'

  const cues: { cue: Cue; label: string }[] = [
    { cue: 'go', label: 'Start holding' },
    { cue: 'release', label: 'Release / switch side' },
    { cue: 'set', label: 'Set finished' },
    { cue: 'stretch', label: 'Next stretch' },
    { cue: 'done', label: 'Routine complete' },
  ]

  let message = $state('')

  async function exportDb() {
    const snapshot = $state.snapshot(db)
    const media = await exportMedia(snapshot.stretches.flatMap((s) => (s.mediaId ? [s.mediaId] : [])))
    const blob = new Blob([JSON.stringify({ ...snapshot, media }, null, 2)], { type: 'application/json' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `physio-playlist-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(a.href)
  }

  async function importDb(e: Event) {
    const input = e.currentTarget as HTMLInputElement
    const file = input.files?.[0]
    input.value = ''
    if (!file) return
    try {
      const data = parseDb(await file.text())
      if (!confirm('Replace all your stretches and routines with this backup?')) return
      await replaceAllMedia(data.media ?? {})
      db.stretches = data.stretches
      db.routines = data.routines
      db.settings = data.settings ?? { announce: true }
      message = `Restored ${data.stretches.length} stretches and ${data.routines.length} routines.`
    } catch (err) {
      message = err instanceof Error ? err.message : 'Could not read that file.'
    }
  }
</script>

<div class="stack">
  <h1>Settings</h1>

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
    <h2>Backup</h2>
    <p class="muted">Your data stays in this browser. Export a backup (including photos and videos) to move it to another device.</p>
    <div class="row">
      <button class="grow" onclick={exportDb}>Export</button>
      <label class="grow file-button">
        <input type="file" accept="application/json,.json" onchange={importDb} hidden />
        <span>Import</span>
      </label>
    </div>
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
