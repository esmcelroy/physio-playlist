<script lang="ts">
  import { db, newId } from '../lib/db.svelte'
  import Filter, { emptyFilter, matches } from '../lib/Filter.svelte'
  import Media from '../lib/Media.svelte'
  import { addMedia, deleteMedia } from '../lib/media'
  import NumField from '../lib/NumField.svelte'
  import Tags from '../lib/Tags.svelte'
  import { POSITIONS, type Stretch } from '../lib/types'

  let filter = $state(emptyFilter())
  let editingId = $state<string | null>(null)

  const visible = $derived(db.stretches.filter((s) => matches(filter, s)))

  function create() {
    const s: Stretch = {
      id: newId(),
      name: 'New stretch',
      position: 'sitting',
      band: false,
      sided: false,
      defaultReps: 3,
      defaultHoldSec: 30,
      notes: '',
    }
    db.stretches.unshift(s)
    filter = emptyFilter()
    editingId = s.id
  }

  function remove(s: Stretch) {
    const used = db.routines.filter((r) => r.items.some((i) => i.stretchId === s.id))
    const warning = used.length
      ? ` It will also be removed from ${used.map((r) => `"${r.name}"`).join(', ')}.`
      : ''
    if (!confirm(`Delete "${s.name}"?${warning}`)) return
    for (const r of used) r.items = r.items.filter((i) => i.stretchId !== s.id)
    db.stretches = db.stretches.filter((x) => x.id !== s.id)
    if (s.mediaId) void deleteMedia(s.mediaId)
    editingId = null
  }

  let saving = $state(false)
  let mediaError = $state('')

  async function attach(s: Stretch, e: Event) {
    const input = e.currentTarget as HTMLInputElement
    const file = input.files?.[0]
    input.value = ''
    if (!file) return
    saving = true
    mediaError = ''
    try {
      const old = s.mediaId
      s.mediaId = await addMedia(file)
      if (old) await deleteMedia(old)
    } catch (err) {
      mediaError = err instanceof Error ? err.message : 'Could not save that file.'
    } finally {
      saving = false
    }
  }

  async function detach(s: Stretch) {
    const old = s.mediaId
    s.mediaId = undefined
    if (old) await deleteMedia(old)
  }
</script>

<div class="stack">
  <div class="spread">
    <h1>Stretches</h1>
    <button class="primary" onclick={create}>New stretch</button>
  </div>

  <Filter bind:value={filter} />

  {#each visible as s (s.id)}
    {#if editingId === s.id}
      <div class="card stack">
        <label>Name <input type="text" bind:value={s.name} /></label>
        <div class="stack" style="gap: 0.35rem">
          <span class="muted">Position</span>
          <div class="chips">
            {#each POSITIONS as p (p.value)}
              <button class="chip" aria-pressed={s.position === p.value} onclick={() => (s.position = p.value)}>
                {p.label}
              </button>
            {/each}
          </div>
        </div>
        <div class="chips">
          <button class="chip" aria-pressed={s.band} onclick={() => (s.band = !s.band)}>Needs band</button>
          <button class="chip" aria-pressed={s.sided} onclick={() => (s.sided = !s.sided)}>Left + right</button>
        </div>
        <div class="grid2">
          <NumField label={s.sided ? 'Default reps / side' : 'Default reps'} min={1} bind:value={s.defaultReps} />
          <NumField label="Default hold" min={1} unit="s" bind:value={s.defaultHoldSec} />
        </div>
        <label>Notes <textarea rows="2" bind:value={s.notes}></textarea></label>
        <div class="stack" style="gap: 0.35rem">
          <span class="muted">Photo or video</span>
          {#if s.mediaId}<Media id={s.mediaId} />{/if}
          <div class="row">
            <label class="grow file-button">
              <input type="file" accept="image/*,video/*" hidden disabled={saving} onchange={(e) => attach(s, e)} />
              <span>{saving ? 'Saving…' : s.mediaId ? 'Replace' : 'Add photo or video'}</span>
            </label>
            {#if s.mediaId}<button class="danger" onclick={() => detach(s)}>Remove</button>{/if}
          </div>
          {#if mediaError}<p class="muted">{mediaError}</p>{/if}
        </div>
        <div class="spread">
          <button class="danger" onclick={() => remove(s)}>Delete</button>
          <button class="primary" onclick={() => (editingId = null)}>Done</button>
        </div>
      </div>
    {:else}
      <button class="card item" onclick={() => (editingId = s.id)}>
        <span class="grow info">
            <h2>{s.name}</h2>
            <span class="muted">
              {s.defaultReps} rep{s.defaultReps === 1 ? '' : 's'}{s.sided ? ' per side' : ''} · {s.defaultHoldSec}s hold
            </span>
            <Tags positions={[s.position]} band={s.band} sided={s.sided} />
            {#if s.notes}<span class="muted">{s.notes}</span>{/if}
        </span>
        {#if s.mediaId}<Media id={s.mediaId} thumb />{/if}
      </button>
    {/if}
  {:else}
    <p class="muted">{db.stretches.length ? 'No stretch fits this filter.' : 'No stretches yet.'}</p>
  {/each}
</div>

<style>
  .item {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    text-align: left;
    width: 100%;
  }
  .info {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.3rem;
  }
  .grid2 {
    display: grid;
    gap: 0.5rem;
    grid-template-columns: 1fr 1fr;
  }
  textarea {
    resize: vertical;
  }
</style>
