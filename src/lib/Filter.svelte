<script lang="ts" module>
  import type { BodyArea, Equipment, Position, Stretch } from './types'

  export interface FilterValue {
    /** Empty means any position. */
    positions: Position[]
    /** Null means unrestricted; an empty set means no equipment available. */
    equipment: Equipment[] | null
    /** Empty means any; otherwise the stretch works at least one of these. */
    bodyAreas: BodyArea[]
  }

  export const emptyFilter = (): FilterValue => ({ positions: [], equipment: null, bodyAreas: [] })

  export const matches = (f: FilterValue, s: Stretch) =>
    (f.positions.length === 0 || f.positions.includes(s.position)) &&
    (f.equipment === null || s.equipment.every((e) => f.equipment!.includes(e))) &&
    (f.bodyAreas.length === 0 || s.bodyAreas.some((a) => f.bodyAreas.includes(a)))
</script>

<script lang="ts">
  import { BODY_AREAS, EQUIPMENT, POSITIONS } from './types'

  let { value = $bindable() }: { value: FilterValue } = $props()

  function toggle(p: Position) {
    value.positions = value.positions.includes(p)
      ? value.positions.filter((x) => x !== p)
      : [...value.positions, p]
  }
</script>

<div class="stack" style="gap: 0.5rem">
<div class="chips" role="group" aria-label="Filter by position">
  {#each POSITIONS as p (p.value)}
    <button class="chip" aria-pressed={value.positions.includes(p.value)} onclick={() => toggle(p.value)}>
      {p.label}
    </button>
  {/each}
</div>
<details>
  <summary>Body area: {value.bodyAreas.length === 0 ? 'Any' : BODY_AREAS.filter((a) => value.bodyAreas.includes(a.value)).map((a) => a.label).join(', ')}</summary>
  <div class="chips" role="group" aria-label="Filter by body area" style="margin-top: 0.5rem">
    <button class="chip" aria-pressed={value.bodyAreas.length === 0} onclick={() => (value.bodyAreas = [])}>Any area</button>
    {#each BODY_AREAS as a (a.value)}
      <button class="chip" aria-pressed={value.bodyAreas.includes(a.value)} onclick={() => {
        value.bodyAreas = value.bodyAreas.includes(a.value) ? value.bodyAreas.filter((x) => x !== a.value) : [...value.bodyAreas, a.value]
      }}>{a.label}</button>
    {/each}
  </div>
</details>
<details>
  <summary>Equipment available: {value.equipment === null ? 'Any' : value.equipment.length === 0 ? 'None' : `${value.equipment.length} selected`}</summary>
  <div class="stack" style="gap: 0.5rem; margin-top: 0.5rem">
    <p class="muted">Select what you have here. Only stretches needing nothing else will appear.</p>
    <div class="chips" role="group" aria-label="Equipment available">
      <button class="chip" aria-pressed={value.equipment === null} onclick={() => (value.equipment = null)}>Any equipment</button>
      <button class="chip" aria-pressed={value.equipment?.length === 0} onclick={() => (value.equipment = [])}>No equipment</button>
      {#each EQUIPMENT as e (e.value)}
        <button class="chip" aria-pressed={value.equipment?.includes(e.value) ?? false} onclick={() => {
          const selected = value.equipment ?? []
          value.equipment = selected.includes(e.value) ? selected.filter((x) => x !== e.value) : [...selected, e.value]
        }}>{e.label}</button>
      {/each}
    </div>
  </div>
</details>
</div>
