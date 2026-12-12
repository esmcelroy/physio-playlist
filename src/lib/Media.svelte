<script lang="ts">
  import { account, accountRequest } from './account.svelte'
  import { loadMedia, loadCatalogueMedia, type MediaFile } from './media'

  let { id, mediaKey, thumb = false }: { id?: string; mediaKey?: string; thumb?: boolean } = $props()

  let file = $state<MediaFile | null>(null)
  let unavailable = $state(false)

  $effect(() => {
    // Retry an unavailable download after this account reconnects.
    void account.status
    const request = accountRequest()
    let live = true
    file = null
    unavailable = false
    const pending = id ? loadMedia(id) : mediaKey ? loadCatalogueMedia(mediaKey, request) : Promise.resolve(null)
    void pending.then((f) => {
      if (live) { file = f; unavailable = !f }
    }).catch(() => {
      if (live) unavailable = true
    })
    return () => {
      live = false
    }
  })
</script>

{#if file}
  {#if file.video && thumb}
    <!-- #t=0.1 makes iOS Safari draw the first frame instead of a blank box. -->
    <video class:thumb src="{file.url}#t=0.1" muted playsinline preload="metadata"></video>
  {:else if file.video}
    <!-- Muted so it never interrupts the podcast. -->
    <video src={file.url} autoplay muted loop playsinline></video>
  {:else}
    <img class:thumb src={file.url} alt="" />
  {/if}
{:else if unavailable && !thumb}
  <p class="muted">Media is unavailable on this device. Connect to download it.</p>
{/if}

<style>
  img,
  video {
    display: block;
    width: 100%;
    max-height: 32dvh;
    object-fit: contain;
    border-radius: 12px;
    background: var(--line);
  }
  .thumb {
    width: 64px;
    height: 64px;
    flex: none;
    object-fit: cover;
    border-radius: 8px;
  }
</style>
