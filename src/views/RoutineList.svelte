<script lang="ts">
  import { db, newRoutine, routineStretches } from '../lib/db.svelte'
  import Filter, { emptyFilter, matches } from '../lib/Filter.svelte'
  import Tags from '../lib/Tags.svelte'
  import { buildTimeline, formatDuration } from '../lib/timeline'
  import type { Go } from './nav'

  let { go }: { go: Go } = $props()

  let filter = $state(emptyFilter())

  const rows = $derived(
    db.routines.map((r) => {
      const stretches = routineStretches(r)
      return {
        routine: r,
        positions: [...new Set(stretches.map((s) => s.position))],
        band: stretches.some((s) => s.band),
        total: buildTimeline(r, db.stretches).total,
        fits: stretches.every((s) => matches(filter, s)),
      }
    }),
  )
  const visible = $derived(rows.filter((r) => r.fits))

  function create() {
    const r = newRoutine()
    db.routines.push(r)
    go({ name: 'routine', id: r.id })
  }
</script>

<div class="stack">
  <div class="spread">
    <h1>Routines</h1>
    <button class="primary" onclick={create}>+ New routine</button>
  </div>

  <div class="stack" style="gap: 0.6rem; margin-top: 0.5rem">
    <h2 class="question">What can you do right now?</h2>
    <Filter bind:value={filter} />
  </div>

  {#each visible as row, i (row.routine.id)}
    <div class="card routine">
      <div class="top">
        <button class="grow item" onclick={() => go({ name: 'routine', id: row.routine.id })}>
          <span class="mono index">{String(i + 1).padStart(2, '0')}</span>
          <h2>{row.routine.name}</h2>
          <span class="muted">
            {row.routine.items.length} stretch{row.routine.items.length === 1 ? '' : 'es'} ·
            <span class="mono">{formatDuration(row.total)}</span>
          </span>
        </button>
        <button
          class="primary play"
          aria-label="Play {row.routine.name}"
          disabled={row.total === 0}
          onclick={() => go({ name: 'play', id: row.routine.id })}
          ><svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor" /></svg></button
        >
      </div>
      {#if row.positions.length || row.band}
        <div class="tags"><Tags positions={row.positions} band={row.band} /></div>
      {/if}
    </div>
  {:else}
    <p class="muted">
      {db.routines.length ? 'No routine fits this filter.' : 'No routines yet. Make one from your stretches.'}
    </p>
  {/each}

  {#if visible.length && visible.length < rows.length}
    <p class="muted">{rows.length - visible.length} hidden by the filter.</p>
  {/if}
</div>

<style>
  .question {
    font-size: 1.35rem;
  }
  .routine {
    padding: 0;
    overflow: hidden;
  }
  .top {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 1.25rem;
  }
  .item {
    border: 0;
    background: none;
    padding: 0;
    text-align: left;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-weight: inherit;
  }
  .item h2 {
    font-size: 1.5rem;
    font-weight: 700;
  }
  .index {
    color: var(--muted);
    font-size: 0.85rem;
  }
  .play {
    width: 64px;
    height: 64px;
    padding: 0;
    flex: none;
    display: grid;
    place-items: center;
    box-shadow: var(--shadow-float);
  }
  .tags {
    padding: 0.75rem 1.25rem;
    background: var(--sunken);
    border-top: 1px solid var(--line);
  }
  .tags :global(.tag) {
    background: var(--card);
  }
</style>
