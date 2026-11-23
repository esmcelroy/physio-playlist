<script lang="ts">
  let {
    label,
    value = $bindable(),
    min = 0,
    unit = '',
  }: { label: string; value: number; min?: number; unit?: string } = $props()
</script>

<label class="num">
  <span>{label}</span>
  <span class="row" style="gap: 0.25rem">
    <input
      type="number"
      inputmode="numeric"
      {min}
      bind:value
      onchange={() => (value = Math.max(min, Math.round(Number(value) || 0)))}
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
