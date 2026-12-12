<script lang="ts">
  import { db, newId } from '../lib/db.svelte'
  import { accountSignal } from '../lib/account.svelte'
  import Filter, { emptyFilter, matches } from '../lib/Filter.svelte'
  import CommonLibrary from './CommonLibrary.svelte'
  import Media from '../lib/Media.svelte'
  import { addMedia, deleteMedia } from '../lib/media'
  import { MAX_STRETCHES } from '../lib/limits'
  import StretchFields from '../lib/StretchFields.svelte'
  import Tags from '../lib/Tags.svelte'
  import { CATALOGUE_MEDIA_TYPES, type Stretch } from '../lib/types'

  let filter = $state(emptyFilter())
  let editingId = $state<string | null>(null)
  let showing = $state<'mine' | 'common'>('mine')
  let limitError = $state('')
  const signal = accountSignal()

  const visible = $derived(db.stretches.filter((s) => matches(filter, s)))

  function create() {
    if (db.stretches.length >= MAX_STRETCHES) {
      limitError = `Your library can store at most ${MAX_STRETCHES} stretches.`
      return
    }
    limitError = ''
    const s: Stretch = {
      id: newId(),
      name: 'New stretch',
      position: 'sitting',
      equipment: [],
      bodyAreas: [],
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
    const what = s.common ? `Remove "${s.name}" from your library?` : `Delete "${s.name}"?`
    if (!confirm(`${what}${warning}`)) return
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
      const targetId = s.id
      const added = await addMedia(file)
      const current = db.stretches.find((x) => x.id === targetId)
      if (signal.aborted || !current) {
        if (!signal.aborted) void deleteMedia(added).catch(() => {})
        return
      }
      const old = current.mediaId
      current.mediaId = added
      if (old) await deleteMedia(old).catch(() => {})
    } catch (err) {
      mediaError = err instanceof Error ? err.message : 'Could not save that file.'
    } finally {
      saving = false
    }
  }

  async function detach(s: Stretch) {
    const old = s.mediaId
    s.mediaId = undefined
    if (old) await deleteMedia(old).catch(() => {})
  }
</script>

<div class="stack">
  <div class="spread">
    <h1>Stretches</h1>
    <button class="primary" onclick={create}>New stretch</button>
  </div>
  {#if limitError}<p class="muted" role="alert">{limitError}</p>{/if}

  <div class="chips" role="group" aria-label="Show">
    <button class="chip" aria-pressed={showing === 'mine'} onclick={() => (showing = 'mine')}>My library</button>
    <button class="chip" aria-pressed={showing === 'common'} onclick={() => (showing = 'common')}>Common library</button>
  </div>

  {#if showing === 'common'}
    <CommonLibrary onadded={(id) => { showing = 'mine'; filter = emptyFilter(); editingId = id }} />
  {:else}
  <Filter bind:value={filter} />

  {#each visible as s (s.id)}
    {#if editingId === s.id}
      <div class="card stack">
        {#if s.common}
          <div class="stack" style="gap: 0.3rem">
            <span class="eyebrow">From the common library</span>
            <h2>{s.name}</h2>
            <Tags positions={[s.position]} bodyAreas={s.bodyAreas} equipment={s.equipment} sided={s.sided} />
            {#if s.notes}<span class="muted">{s.notes}</span>{/if}
          </div>
        {/if}
        <!-- The form edits s in place and never replaces it, so the setter has nothing to do. -->
        <StretchFields bind:stretch={() => s, () => {}} common={s.common} />
        <div class="stack" style="gap: 0.35rem">
          <span class="muted">Photo or video</span>
          {#if s.mediaId || s.mediaKey}<Media id={s.mediaId} mediaKey={s.mediaKey} />{/if}
          {#if s.common && s.mediaKey && !s.mediaId}<p class="muted">Shared catalogue media. A personal photo or video overrides it on this device.</p>{/if}
          <div class="row">
            <label class="grow file-button">
              <input type="file" accept={Object.values(CATALOGUE_MEDIA_TYPES).join(',')} hidden disabled={saving} onchange={(e) => attach(s, e)} />
              <span>{saving ? 'Saving…' : s.mediaId ? 'Replace' : 'Add photo or video'}</span>
            </label>
            {#if s.mediaId}<button class="danger" onclick={() => detach(s)}>Remove</button>{/if}
          </div>
          {#if mediaError}<p class="muted">{mediaError}</p>{/if}
        </div>
        <div class="spread">
          <button class="danger" onclick={() => remove(s)}>{s.common ? 'Remove from library' : 'Delete'}</button>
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
            <span class="chips">
              <Tags positions={[s.position]} bodyAreas={s.bodyAreas} equipment={s.equipment} sided={s.sided} />
              {#if s.common}<span class="tag">Common</span>{/if}
            </span>
            {#if s.notes}<span class="muted">{s.notes}</span>{/if}
        </span>
        {#if s.mediaId || s.mediaKey}<Media id={s.mediaId} mediaKey={s.mediaKey} thumb />{/if}
      </button>
    {/if}
  {:else}
    <p class="muted">{db.stretches.length ? 'No stretch fits this filter.' : 'No stretches yet.'}</p>
  {/each}
  {/if}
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
</style>
