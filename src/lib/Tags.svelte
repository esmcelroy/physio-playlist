<script lang="ts">
  import { POSITIONS, type Position } from './types'

  let { positions, band, sided = false }: { positions: Position[]; band: boolean; sided?: boolean } =
    $props()
</script>

<span class="chips">
  {#each POSITIONS.filter((p) => positions.includes(p.value)) as p (p.value)}
    <span class="tag">{p.label}</span>
  {/each}
  {#if band}<span class="tag">Band</span>{/if}
  {#if sided}<span class="tag">Left + right</span>{/if}
</span>
