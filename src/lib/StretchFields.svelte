<script lang="ts">
  import NumField from './NumField.svelte'
  import { BODY_AREAS, EQUIPMENT, POSITIONS, type Stretch } from './types'

  /** Edits a stretch's catalogue fields in place. `common` limits it to the user's own reps and hold. */
  let {
    stretch = $bindable(),
    common = false,
  }: { stretch: Omit<Stretch, 'id' | 'mediaId' | 'common'>; common?: boolean } = $props()
</script>

{#if !common}
  <label>Name <input type="text" maxlength="200" bind:value={stretch.name} /></label>
  <div class="stack" style="gap: 0.35rem">
    <span class="muted">Position</span>
    <div class="chips">
      {#each POSITIONS as p (p.value)}
        <button class="chip" aria-pressed={stretch.position === p.value} onclick={() => (stretch.position = p.value)}>
          {p.label}
        </button>
      {/each}
    </div>
  </div>
  <div class="stack" style="gap: 0.35rem">
    <span class="muted">Body area · select all that apply</span>
    <div class="chips" role="group" aria-label="Body area">
      {#each BODY_AREAS as a (a.value)}
        <button class="chip" aria-pressed={stretch.bodyAreas.includes(a.value)} onclick={() => {
          stretch.bodyAreas = stretch.bodyAreas.includes(a.value)
            ? stretch.bodyAreas.filter((x) => x !== a.value)
            : [...stretch.bodyAreas, a.value]
        }}>{a.label}</button>
      {/each}
    </div>
  </div>
  <div class="stack" style="gap: 0.35rem">
    <span class="muted">Equipment needed · select all that apply</span>
    <div class="chips" role="group" aria-label="Equipment needed">
      {#each EQUIPMENT as e (e.value)}
        <button class="chip" aria-pressed={stretch.equipment.includes(e.value)} onclick={() => {
          stretch.equipment = stretch.equipment.includes(e.value)
            ? stretch.equipment.filter((x) => x !== e.value)
            : [...stretch.equipment, e.value]
        }}>{e.label}</button>
      {/each}
    </div>
  </div>
  <div class="chips">
    <button class="chip" aria-pressed={stretch.sided} onclick={() => (stretch.sided = !stretch.sided)}>Left + right</button>
  </div>
{/if}
<div class="grid2">
  <NumField label={stretch.sided ? 'Default reps / side' : 'Default reps'} min={1} max={1000} bind:value={stretch.defaultReps} />
  <NumField label="Default hold" min={1} max={3600} unit="s" bind:value={stretch.defaultHoldSec} />
</div>
{#if !common}<label>Notes <textarea rows="2" maxlength="5000" bind:value={stretch.notes}></textarea></label>{/if}

<style>
  .grid2 {
    display: grid;
    gap: 0.5rem;
    grid-template-columns: 1fr 1fr;
  }
  textarea {
    resize: vertical;
  }
</style>
