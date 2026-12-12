<script lang="ts">
  import { BODY_AREAS, EQUIPMENT, POSITIONS, type BodyArea, type Equipment, type Position } from './types'

  let {
    positions,
    equipment,
    bodyAreas = [],
    sided = false,
  }: { positions: Position[]; equipment: Equipment[]; bodyAreas?: BodyArea[]; sided?: boolean } = $props()
</script>

<span class="chips">
  {#each POSITIONS.filter((p) => positions.includes(p.value)) as p (p.value)}
    <span class="tag">{p.label}</span>
  {/each}
  {#each BODY_AREAS.filter((a) => bodyAreas.includes(a.value)) as a (a.value)}
    <span class="tag">{a.label}</span>
  {/each}
  {#each EQUIPMENT.filter((e) => equipment.includes(e.value)) as e (e.value)}
    <span class="tag">{e.label}</span>
  {/each}
  {#if sided}<span class="tag">Left + right</span>{/if}
</span>
