<script lang="ts">
  let {
    label,
    value = $bindable(),
    min = 0,
    max,
    unit = '',
  }: { label: string; value: number; min?: number; max?: number; unit?: string } = $props()

  function clamp() {
    let next = Math.max(min, Math.round(Number(value) || 0))
    if (max !== undefined) next = Math.min(max, next)
    value = next
  }
</script>

<label class="num">
  <span>{label}</span>
  <span class="row" style="gap: 0.25rem">
    <input
      type="number"
      inputmode="numeric"
      {min}
      {max}
      bind:value
      onchange={clamp}
    />
    {#if unit}<span class="muted">{unit}</span>{/if}
  </span>
</label>

<style>
  .num {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    min-width: 0;
  }
  input {
    min-width: 3.5rem;
  }
</style>
