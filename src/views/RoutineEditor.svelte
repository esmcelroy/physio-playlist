<script lang="ts">
  import { db, newId, stretchById } from '../lib/db.svelte'
  import Filter, { emptyFilter, matches } from '../lib/Filter.svelte'
  import { MAX_ROUTINE_ITEMS } from '../lib/limits'
  import NumField from '../lib/NumField.svelte'
  import Tags from '../lib/Tags.svelte'
  import { buildTimeline, formatDuration } from '../lib/timeline'
  import type { Stretch } from '../lib/types'
  import type { Go } from './nav'

  let { routineId, go }: { routineId: string; go: Go } = $props()

  const routine = $derived(db.routines.find((r) => r.id === routineId))
  const timeline = $derived(routine ? buildTimeline(routine, db.stretches) : null)
  const total = $derived(timeline?.total ?? 0)

  let picking = $state(false)
  let filter = $state(emptyFilter())

  function add(s: Stretch) {
    if (!routine || routine.items.length >= MAX_ROUTINE_ITEMS) return
    routine.items.push({
      id: newId(),
      stretchId: s.id,
      sets: 1,
      reps: s.defaultReps,
      holdSec: s.defaultHoldSec,
      restSec: 5,
    })
    picking = false
  }

  function move(i: number, by: number) {
    const items = routine!.items
    const [item] = items.splice(i, 1)
    items.splice(i + by, 0, item)
  }

  function remove() {
    if (!confirm(`Delete the routine "${routine!.name}"?`)) return
    db.routines = db.routines.filter((r) => r.id !== routineId)
    go({ name: 'routines' })
  }
</script>

{#if routine}
  <div class="stack">
    <div class="spread">
      <button onclick={() => go({ name: 'routines' })}>‹ Routines</button>
      <button class="primary" disabled={total === 0} onclick={() => go({ name: 'play', id: routine.id })}>
        ▶ Play · {formatDuration(total)}
      </button>
    </div>

    <input type="text" class="title" aria-label="Routine name" maxlength="200" bind:value={routine.name} />
    {#if timeline?.error}<p class="muted" role="alert">{timeline.error}</p>{/if}

    <div class="card stack">
      <h2>Timing</h2>
      <div class="grid3">
        <NumField label="Get ready" max={3600} unit="s" bind:value={routine.leadInSec} />
        <NumField label="Between sets" max={3600} unit="s" bind:value={routine.setRestSec} />
        <NumField label="Between stretches" max={3600} unit="s" bind:value={routine.transitionSec} />
      </div>
    </div>

    {#each routine.items as item, i (item.id)}
      {@const s = stretchById(item.stretchId)}
      <div class="card stack">
        <div class="spread">
          <div class="grow">
            <h2>{s?.name ?? 'Deleted stretch'}</h2>
            {#if s}<Tags positions={[s.position]} bodyAreas={s.bodyAreas} equipment={s.equipment} sided={s.sided} />{/if}
          </div>
          <div class="row" style="gap: 0.25rem">
            <button class="icon" aria-label="Move up" disabled={i === 0} onclick={() => move(i, -1)}>↑</button>
            <button
              class="icon"
              aria-label="Move down"
              disabled={i === routine.items.length - 1}
              onclick={() => move(i, 1)}>↓</button
            >
            <button
              class="icon danger"
              aria-label="Remove"
              onclick={() => routine.items.splice(i, 1)}>✕</button
            >
          </div>
        </div>
        <div class="grid4">
          <NumField label="Sets" min={1} max={100} bind:value={item.sets} />
          <NumField label={s?.sided ? 'Reps / side' : 'Reps'} min={1} max={1000} bind:value={item.reps} />
          <NumField label="Hold" min={1} max={3600} unit="s" bind:value={item.holdSec} />
          <NumField label="Rest" max={3600} unit="s" bind:value={item.restSec} />
        </div>
      </div>
    {/each}

    {#if picking}
      <div class="card stack">
        <div class="spread">
          <h2>Add a stretch</h2>
          <button onclick={() => (picking = false)}>Cancel</button>
        </div>
        <Filter bind:value={filter} />
        {#each db.stretches.filter((s) => matches(filter, s)) as s (s.id)}
          <button class="pick" onclick={() => add(s)}>
            <span>{s.name}</span>
            <Tags positions={[s.position]} bodyAreas={s.bodyAreas} equipment={s.equipment} sided={s.sided} />
          </button>
        {:else}
          <p class="muted">No stretches match. Add them on the Stretches tab.</p>
        {/each}
      </div>
    {:else}
      <button class="primary" disabled={routine.items.length >= MAX_ROUTINE_ITEMS} onclick={() => (picking = true)}>+ Add stretch</button>
    {/if}

    <button class="danger" onclick={remove}>Delete routine</button>
  </div>
{:else}
  <p class="muted">This routine no longer exists.</p>
  <button onclick={() => go({ name: 'routines' })}>‹ Routines</button>
{/if}

<style>
  .title {
    font-size: 1.4rem;
    font-weight: 600;
  }
  .grid3,
  .grid4 {
    display: grid;
    gap: 0.5rem;
    grid-template-columns: repeat(3, 1fr);
    align-items: end;
  }
  .grid4 {
    grid-template-columns: repeat(4, 1fr);
  }
  .pick {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.3rem;
    text-align: left;
  }
</style>
