<script lang="ts">
  import { persist } from './lib/db.svelte'
  import RoutineList from './views/RoutineList.svelte'
  import RoutineEditor from './views/RoutineEditor.svelte'
  import StretchLibrary from './views/StretchLibrary.svelte'
  import PlayerView from './views/PlayerView.svelte'
  import SettingsView from './views/SettingsView.svelte'
  import type { View } from './views/nav'

  persist()

  let view = $state<View>({ name: 'routines' })
  const go = (v: View) => {
    view = v
    window.scrollTo(0, 0)
  }

  const tabs = [
    { name: 'routines', label: 'Routines' },
    { name: 'stretches', label: 'Stretches' },
    { name: 'settings', label: 'Settings' },
  ] as const
</script>

{#if view.name === 'play'}
  {@const id = view.id}
  <PlayerView routineId={id} onexit={() => go({ name: 'routine', id })} />
{:else}
  <main>
    {#if view.name === 'routines'}
      <RoutineList {go} />
    {:else if view.name === 'routine'}
      <RoutineEditor routineId={view.id} {go} />
    {:else if view.name === 'stretches'}
      <StretchLibrary />
    {:else if view.name === 'settings'}
      <SettingsView />
    {/if}
  </main>
  <nav>
    {#each tabs as t (t.name)}
      <button
        aria-current={view.name === t.name || (t.name === 'routines' && view.name === 'routine') ? 'page' : undefined}
        onclick={() => go({ name: t.name })}>{t.label}</button
      >
    {/each}
  </nav>
{/if}

<style>
  main {
    max-width: 640px;
    margin: 0 auto;
    padding: 1rem 1rem calc(5rem + env(safe-area-inset-bottom));
  }
  nav {
    position: fixed;
    inset: auto 0 0 0;
    display: flex;
    background: var(--card);
    border-top: 1px solid var(--line);
    padding-bottom: env(safe-area-inset-bottom);
  }
  nav button {
    flex: 1;
    border: 0;
    border-radius: 0;
    min-height: 56px;
    background: none;
    color: var(--muted);
  }
  nav button[aria-current='page'] {
    color: var(--accent);
    font-weight: 600;
  }
</style>
