<script lang="ts">
  import { db, newId } from '../lib/db.svelte'
  import { accountRequest, accountSignal } from '../lib/account.svelte'
  import Filter, { emptyFilter, matches } from '../lib/Filter.svelte'
  import { MAX_STRETCHES } from '../lib/limits'
  import { deleteMedia } from '../lib/media'
  import Media from '../lib/Media.svelte'
  import StretchFields from '../lib/StretchFields.svelte'
  import Tags from '../lib/Tags.svelte'
  import { CATALOGUE_MEDIA_TYPES, MAX_CATALOGUE_MEDIA_BYTES, type Stretch } from '../lib/types'

  let { onadded }: { onadded: (id: string) => void } = $props()
  const signal = accountSignal()

  type CommonStretch = Omit<Stretch, 'mediaId' | 'common'>

  let filter = $state(emptyFilter())
  let catalogue = $state<{ status: 'loading' } | { status: 'ready'; stretches: CommonStretch[] } | { status: 'error'; message: string }>(
    { status: 'loading' },
  )
  /** Catalogue editors (CATALOGUE_EDITORS on the API) can add, change and delete common stretches. */
  let canEdit = $state(false)
  let mediaStorage = $state(false)
  let draft = $state<CommonStretch | null>(null)
  let isNew = $state(false)
  let busy = $state(false)
  let editError = $state('')

  const fields = ({ id, name, position, equipment, bodyAreas, sided, defaultReps, defaultHoldSec, notes, mediaKey }: CommonStretch): CommonStretch => ({
    id,
    name,
    position,
    equipment: [...equipment],
    bodyAreas: [...bodyAreas],
    sided,
    defaultReps,
    defaultHoldSec,
    notes,
    mediaKey: mediaKey ?? undefined,
  })

  async function load() {
    catalogue = { status: 'loading' }
    const request = accountRequest()
    try {
      const res = await request('/api/stretches/common')
      if (res.type === 'opaqueredirect' || res.status === 401) {
        catalogue = { status: 'error', message: 'Your sign-in has expired. Reload the page to sign in again.' }
      } else if (!res.ok || !res.headers.get('content-type')?.includes('application/json')) {
        catalogue = { status: 'error', message: "The common library isn't reachable right now." }
      } else {
        catalogue = { status: 'ready', stretches: ((await res.json()) as CommonStretch[]).map(fields) }
        const me = await request('/api/me')
        if (me.ok) {
          const user = await me.json()
          canEdit = user.canEditCatalogue === true
          mediaStorage = user.mediaStorage === true
        }
      }
    } catch {
      if (catalogue.status === 'loading') {
        catalogue = { status: 'error', message: "You're offline. Connect to browse the common library." }
      }
    }
  }
  void load()

  const inLibrary = $derived(new Set(db.stretches.map((s) => s.id)))
  const visible = $derived(catalogue.status === 'ready' ? catalogue.stretches.filter((s) => matches(filter, s)) : [])

  function add(s: CommonStretch) {
    if (signal.aborted) return
    if (db.stretches.length >= MAX_STRETCHES) {
      editError = `Your library can store at most ${MAX_STRETCHES} stretches.`
      return
    }
    db.stretches.push({ ...fields(s), common: true })
    onadded(s.id)
  }

  function startNew() {
    draft = { id: newId(), name: '', position: 'sitting', equipment: [], bodyAreas: [], sided: false, defaultReps: 3, defaultHoldSec: 30, notes: '' }
    isNew = true
    editError = ''
  }

  function startEdit(s: CommonStretch) {
    draft = { ...s }
    isNew = false
    editError = ''
  }

  async function changeMedia(s: CommonStretch, event?: Event) {
    const input = event?.currentTarget as HTMLInputElement | undefined
    const file = input?.files?.[0]
    if (input) input.value = ''
    if (event && !file) return
    if (file && file.size > MAX_CATALOGUE_MEDIA_BYTES) {
      editError = 'Media must be 25 MiB or smaller.'
      return
    }
    if (!file && !confirm('Remove the shared media for everyone using this stretch?')) return
    busy = true
    editError = ''
    try {
      const request = accountRequest()
      const res = await request(`/api/stretches/common/${s.id}/media`, {
        method: file ? 'PUT' : 'DELETE',
        headers: file ? { 'Content-Type': file.type || 'application/octet-stream' } : undefined,
        body: file,
      })
      if (!res.ok) {
        if (res.status === 413) throw new Error('Media must be 25 MiB or smaller.')
        const out = res.headers.get('Content-Type')?.includes('application/json') ? await res.json() : null
        throw new Error(out?.error || 'Could not change the shared media.')
      }
      const key = file ? (await res.json()).mediaKey as string : undefined
      if (signal.aborted) return
      s.mediaKey = key
      const listed = catalogue.status === 'ready' && catalogue.stretches.find((item) => item.id === s.id)
      if (listed) listed.mediaKey = key
      const mine = db.stretches.find((item) => item.id === s.id && item.common)
      if (mine) mine.mediaKey = key
    } catch (error) {
      editError = error instanceof Error ? error.message : 'Could not change shared media. Check your connection.'
    } finally {
      busy = false
    }
  }

  /** Sends a change to the catalogue; returns the response, or null after showing why it failed. */
  async function send(method: 'PUT' | 'DELETE', s: CommonStretch): Promise<Response | null> {
    busy = true
    editError = ''
    try {
      const request = accountRequest()
      const { id, ...body } = s
      const res = await request(`/api/stretches/common/${id}`, {
        method,
        redirect: 'manual',
        headers: method === 'PUT' ? { 'Content-Type': 'application/json' } : undefined,
        body: method === 'PUT' ? JSON.stringify({ ...body, name: body.name.trim() }) : undefined,
      })
      if (res.ok || (method === 'DELETE' && res.status === 404)) return res
      const error = res.headers.get('content-type')?.includes('application/json') ? (await res.json()).error : ''
      editError = error || (res.type === 'opaqueredirect' ? 'Your sign-in has expired. Reload to sign in again.' : 'Could not save.')
    } catch {
      editError = "You're offline. Connect to change the common library."
    } finally {
      busy = false
    }
    return null
  }

  async function save(s: CommonStretch) {
    const res = await send('PUT', s)
    if (!res || catalogue.status !== 'ready') return
    const saved = fields(await res.json())
    if (signal.aborted) return
    catalogue.stretches = [...catalogue.stretches.filter((x) => x.id !== saved.id), saved].sort((a, b) =>
      a.name.localeCompare(b.name),
    )
    // Your own library copy shows the change now; other people get it on their next sync.
    const mine = db.stretches.find((x) => x.id === saved.id && x.common)
    if (mine) Object.assign(mine, { name: saved.name, position: saved.position, equipment: saved.equipment, bodyAreas: saved.bodyAreas, sided: saved.sided, notes: saved.notes, mediaKey: saved.mediaKey })
    draft = null
  }

  async function remove(s: CommonStretch) {
    if (!confirm(`Delete "${s.name}" from the common library? It is also removed from every library and routine that uses it.`)) return
    if (!(await send('DELETE', s)) || catalogue.status !== 'ready' || signal.aborted) return
    catalogue.stretches = catalogue.stretches.filter((x) => x.id !== s.id)
    const mine = db.stretches.find((x) => x.id === s.id)
    if (mine) {
      for (const r of db.routines) r.items = r.items.filter((i) => i.stretchId !== s.id)
      db.stretches = db.stretches.filter((x) => x.id !== s.id)
      if (mine.mediaId) void deleteMedia(mine.mediaId)
    }
    draft = null
  }
</script>

{#snippet editor(s: CommonStretch)}
  <div class="card stack">
    <span class="eyebrow">{isNew ? 'New common stretch' : 'Edit common stretch'}</span>
    <StretchFields bind:stretch={draft!} />
    <div class="stack">
      <h3>Shared photo or video</h3>
      {#if s.mediaKey}<Media mediaKey={s.mediaKey} />{/if}
      {#if isNew}
        <p class="muted">Save this stretch first, then add shared media.</p>
      {:else if mediaStorage}
        <p class="muted">JPEG, PNG, WebP, MP4 or WebM, up to 25 MiB. Uploads and removals apply immediately for everyone; phones cache a copy for offline playback.</p>
        <div class="row">
          <label class="grow file-button">
            <input type="file" accept={Object.values(CATALOGUE_MEDIA_TYPES).join(',')} hidden disabled={busy} onchange={(e) => changeMedia(s, e)} />
            <span>{busy ? 'Please wait…' : s.mediaKey ? 'Replace shared media' : 'Upload shared media'}</span>
          </label>
          {#if s.mediaKey}<button class="danger" disabled={busy} onclick={() => changeMedia(s)}>Remove media</button>{/if}
        </div>
      {:else}
        <p class="muted">The operator must configure server media storage before uploads are available.</p>
      {/if}
    </div>
    {#if editError}<p class="muted">{editError}</p>{/if}
    <div class="spread">
      {#if isNew}<span></span>{:else}<button class="danger" disabled={busy} onclick={() => remove(s)}>Delete</button>{/if}
      <div class="row">
        <button disabled={busy} onclick={() => (draft = null)}>Cancel</button>
        <button class="primary" disabled={busy || !s.name.trim()} onclick={() => save(s)}>{busy ? 'Saving…' : 'Save'}</button>
      </div>
    </div>
  </div>
{/snippet}

<div class="stack">
  <p class="muted">Stretches everyone can use. Add one to your library to put it in routines and set your own reps and hold.</p>
  {#if !draft && editError}<p class="muted" role="alert">{editError}</p>{/if}
  {#if canEdit && !draft}<button onclick={startNew}>+ New common stretch</button>{/if}
  {#if draft && isNew}{@render editor(draft)}{/if}
  <Filter bind:value={filter} />

  {#if catalogue.status === 'loading'}
    <p class="muted">Loading…</p>
  {:else if catalogue.status === 'error'}
    <p class="muted">{catalogue.message}</p>
    <button onclick={load}>Try again</button>
  {:else}
    {#each visible as s (s.id)}
      {#if draft && !isNew && draft.id === s.id}
        {@render editor(draft)}
      {:else}
        <div class="card row">
          {#if s.mediaKey}<Media mediaKey={s.mediaKey} thumb />{/if}
          <div class="grow info">
            <h2>{s.name}</h2>
            <span class="muted">
              {s.defaultReps} rep{s.defaultReps === 1 ? '' : 's'}{s.sided ? ' per side' : ''} · {s.defaultHoldSec}s hold
            </span>
            <Tags positions={[s.position]} bodyAreas={s.bodyAreas} equipment={s.equipment} sided={s.sided} />
            {#if s.notes}<span class="muted">{s.notes}</span>{/if}
          </div>
          <div class="actions">
            {#if inLibrary.has(s.id)}
              <span class="tag">In your library</span>
            {:else}
              <button class="primary" onclick={() => add(s)}>+ Add</button>
            {/if}
            {#if canEdit && !draft}<button onclick={() => startEdit(s)}>Edit</button>{/if}
          </div>
        </div>
      {/if}
    {:else}
      <p class="muted">
        {catalogue.stretches.length ? 'No common stretch fits this filter.' : 'The common library is empty for now.'}
      </p>
    {/each}
  {/if}
</div>

<style>
  .info {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.3rem;
  }
  .actions {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 0.4rem;
  }
</style>
