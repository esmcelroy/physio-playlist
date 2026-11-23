<script lang="ts">
  import { loadMedia, type MediaFile } from './media'

  let { id, thumb = false }: { id: string; thumb?: boolean } = $props()

  let file = $state<MediaFile | null>(null)

  $effect(() => {
    let live = true
    file = null
    void loadMedia(id).then((f) => {
      if (live) file = f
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
