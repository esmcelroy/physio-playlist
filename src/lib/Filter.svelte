<script lang="ts" module>
  import type { Position, Stretch } from './types'

  export interface FilterValue {
    /** Empty means any position. */
    positions: Position[]
    noBand: boolean
  }

  export const emptyFilter = (): FilterValue => ({ positions: [], noBand: false })

  export const matches = (f: FilterValue, s: Stretch) =>
    (f.positions.length === 0 || f.positions.includes(s.position)) && !(f.noBand && s.band)
</script>

<script lang="ts">
  import { POSITIONS } from './types'

  let { value = $bindable() }: { value: FilterValue } = $props()

  function toggle(p: Position) {
    value.positions = value.positions.includes(p)
      ? value.positions.filter((x) => x !== p)
      : [...value.positions, p]
  }
</script>

<div class="chips filter" role="group" aria-label="Filter">
  {#each POSITIONS as p (p.value)}
    <button class="chip" aria-pressed={value.positions.includes(p.value)} onclick={() => toggle(p.value)}>
      {p.label}
    </button>
  {/each}
  <button class="chip" aria-pressed={value.noBand} onclick={() => (value.noBand = !value.noBand)}>
    No band
  </button>
</div>

<style>
  /* One swipeable row, so the list starts higher on a phone. */
  .filter {
    flex-wrap: nowrap;
    overflow-x: auto;
    scrollbar-width: none;
    margin: 0 -1rem;
    padding: 0 1rem;
  }
  .filter button {
    flex: none;
  }
</style>
