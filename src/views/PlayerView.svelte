<script lang="ts">
  import { onDestroy } from 'svelte'
  import { db, stretchById } from '../lib/db.svelte'
  import Media from '../lib/Media.svelte'
  import { Player } from '../lib/player.svelte'
  import { buildTimeline, formatDuration } from '../lib/timeline'

  let { routineId, onexit }: { routineId: string; onexit: () => void } = $props()

  // The timeline is fixed when the player opens; edits apply next time.
  const routine = db.routines.find((r) => r.id === routineId)
  const timeline = buildTimeline(routine ?? { id: '', name: '', items: [], leadInSec: 0, setRestSec: 0, transitionSec: 0 }, db.stretches)
  const player = new Player(timeline, () => db.settings.announce)

  onDestroy(() => void player.stop())

  const step = $derived(timeline.steps[player.index])
  // Looked up live so a photo added while the player is open shows up.
  const mediaId = $derived(step && stretchById(step.stretchId)?.mediaId)
  const mediaKey = $derived(step && stretchById(step.stretchId)?.mediaKey)
  // The next stretch, not the next rep, so it is worth glancing at.
  const next = $derived(
    step && timeline.steps.slice(player.index + 1).find((s) => s.kind === 'hold' && s.itemIndex !== step.itemIndex),
  )
  const remaining = $derived(
    step ? timeline.starts[player.index] + step.duration - player.position : 0,
  )
  const progress = $derived(step ? 1 - remaining / step.duration : 1)
  // One entry per routine item, in play order, for the stretch counter and the summary.
  const stretchNames = [...new Map(timeline.steps.map((s) => [s.itemIndex, s.stretchName])).values()]
  const stretchCount = stretchNames.length
  const holdCount = timeline.steps.filter((s) => s.kind === 'hold').length
  const done = $derived(player.status === 'done')

  function label(s: typeof step) {
    if (!s) return ''
    if (s.kind === 'hold') return s.side ? `Hold · ${s.side}` : 'Hold'
    if (s.cue === 'set') return 'Rest before next set'
    if (s.cue === 'stretch') return 'Get into position'
    return 'Rest'
  }
</script>

<div class="player" class:rest={step?.kind === 'rest'}>
  <header>
    <button class="back" onclick={onexit}>‹ Back</button>
    <span class="title"><span class="dot"></span>{routine?.name}</span>
  </header>

  {#if timeline.error}
    <section class="now">
      <h1>Routine cannot play yet</h1>
      <p role="alert">{timeline.error}</p>
    </section>
  {:else if done || !step}
    <section class="now complete">
      <span class="chip-phase"><span class="dot"></span>Done</span>
      <h1>Routine complete</h1>
      <p class="muted">Nice work. That's everything for today.</p>
      <dl class="stats">
        <div><dt>Total</dt><dd class="mono">{formatDuration(timeline.total)}</dd></div>
        <div><dt>Stretches</dt><dd class="mono">{stretchCount}</dd></div>
        <div><dt>Holds</dt><dd class="mono">{holdCount}</dd></div>
      </dl>
      <ul class="done-list">
        {#each stretchNames as name, i (i)}
          <li>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 16.2 5.3 12l-1.4 1.4 5.6 5.6 11-11-1.4-1.4z" fill="currentColor" /></svg>
            {name}
          </li>
        {/each}
      </ul>
    </section>
  {:else}
    <section class="now">
      {#if mediaId || mediaKey}<div class="media"><Media id={mediaId} {mediaKey} /></div>{/if}
      <span class="chip-phase"><span class="dot"></span>{label(step)}</span>
      <!-- A rest step belongs to the stretch that comes after it. -->
      {#if step.kind === 'rest'}<span class="eyebrow">Coming up</span>{/if}
      <h1>{step.stretchName}</h1>
      <div class="clock mono" aria-live="off">{formatDuration(Math.ceil(remaining))}</div>
      <div class="bar"><div style="width: {progress * 100}%"></div></div>
      <p class="meta mono">
        <span>Stretch <b>{step.itemIndex + 1}</b> of {stretchCount}</span>
        {#if step.sets > 1}<span>Set <b>{step.set}</b> of {step.sets}</span>{/if}
        <span>Rep <b>{step.rep}</b> of {step.reps}</span>
      </p>
      {#if next}
        <p class="next"><span class="eyebrow">Up next</span> {next.stretchName}</p>
      {/if}
    </section>
  {/if}

  {#if done}
  <div class="finish">
    <button class="primary" onclick={() => player.play()}>Play again</button>
    <button onclick={onexit}>Back to routine</button>
  </div>
  {:else}
  <div class="controls">
    <button class="side" aria-label="Previous" onclick={() => player.prev()} disabled={player.status === 'ready'}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h2v14H6zM19 5v14L9 12z" fill="currentColor" /></svg>
    </button>
    {#if player.status === 'playing'}
      <button class="main" aria-label="Pause" onclick={() => player.pause()}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h4v14H7zM13 5h4v14h-4z" fill="currentColor" /></svg>
      </button>
    {:else}
      <button class="main" aria-label="Play" disabled={Boolean(timeline.error)} onclick={() => player.play()}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor" /></svg>
      </button>
    {/if}
    <button class="side" aria-label="Next" onclick={() => player.next()} disabled={player.status === 'ready'}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 5h2v14h-2zM5 5v14l10-7z" fill="currentColor" /></svg>
    </button>
  </div>
  {/if}

  <footer>
    <label class="announce">
      <span>Spoken announcements</span>
      <input type="checkbox" bind:checked={db.settings.announce} />
    </label>
    <div class="spread mono times">
      <span>{formatDuration(player.position)}</span>
      <span class="eyebrow">Whole routine</span>
      <span>−{formatDuration(timeline.total - player.position)}</span>
    </div>
    <div class="bar total"><div style="width: {(player.position / (timeline.total || 1)) * 100}%"></div></div>
  </footer>
</div>

<style>
  .player {
    --phase: var(--accent);
    --phase-soft: var(--accent-soft);
    min-height: 100dvh;
    max-width: 640px;
    margin: 0 auto;
    padding: 0.5rem 1.25rem calc(1rem + env(safe-area-inset-bottom));
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }
  .player.rest {
    --phase: var(--rest);
    --phase-soft: var(--rest-soft);
  }
  header {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .back {
    border: 0;
    background: none;
    padding-left: 0;
  }
  .title {
    flex: 1;
    text-align: right;
    font-weight: 600;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 0.5rem;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--phase);
    flex: none;
  }
  .now {
    flex: 1;
    display: flex;
    flex-direction: column;
    justify-content: center;
    align-items: center;
    text-align: center;
    gap: 0.6rem;
  }
  .media {
    width: 100%;
    margin-bottom: 0.25rem;
  }
  .media :global(img),
  .media :global(video) {
    max-height: 25dvh;
    border-radius: 24px;
    box-shadow: var(--shadow-float);
  }
  .chip-phase {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    min-height: 36px;
    padding: 0 1rem;
    border-radius: 999px;
    background: var(--phase-soft);
    color: var(--phase);
    font-family: var(--mono);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    font-size: 0.85rem;
  }
  h1 {
    font-size: 1.6rem;
    font-weight: 700;
    letter-spacing: -0.02em;
  }
  .clock {
    font-size: clamp(4.5rem, 22vw, 7.5rem);
    font-weight: 600;
    letter-spacing: -0.04em;
    color: var(--phase);
    line-height: 1;
  }
  .bar {
    width: 100%;
    height: 12px;
    border-radius: 999px;
    background: var(--line);
    overflow: hidden;
  }
  .bar > div {
    height: 100%;
    border-radius: 999px;
    background: var(--phase);
  }
  .meta {
    margin: 0.25rem 0 0;
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0.4rem 1rem;
    padding: 0.45rem 1rem;
    border-radius: 12px;
    background: var(--sunken);
    color: var(--muted);
    font-size: 0.9rem;
  }
  .meta b {
    color: var(--text);
  }
  .next {
    margin: 0;
    display: flex;
    align-items: baseline;
    gap: 0.6rem;
    font-size: 1.05rem;
    font-weight: 600;
  }
  .complete p {
    margin: 0;
  }
  .stats {
    width: 100%;
    margin: 0.5rem 0 0;
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    padding: 1rem 0.5rem;
    border: 1px solid var(--line);
    border-radius: 16px;
    background: var(--card);
    box-shadow: var(--shadow-float);
  }
  .stats div + div {
    border-left: 1px solid var(--line);
  }
  .stats dt {
    color: var(--muted);
    font-size: 0.75rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.08em;
  }
  .stats dd {
    margin: 0.2rem 0 0;
    font-size: 1.6rem;
    font-weight: 600;
  }
  .done-list {
    width: 100%;
    margin: 0;
    padding: 0;
    list-style: none;
    text-align: left;
  }
  .done-list li {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.6rem 0.25rem;
    border-bottom: 1px solid var(--line);
  }
  .done-list svg {
    width: 20px;
    height: 20px;
    flex: none;
    color: var(--accent);
  }
  .finish {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
  }
  .finish button {
    min-height: 56px;
    font-size: 1.05rem;
  }
  .controls {
    display: flex;
    justify-content: center;
    align-items: center;
    gap: 1.75rem;
  }
  .controls button {
    padding: 0;
    border-radius: 50%;
    display: grid;
    place-items: center;
    box-shadow: var(--shadow-float);
  }
  .side {
    width: 64px;
    height: 64px;
  }
  .side svg {
    width: 26px;
    height: 26px;
  }
  .main {
    width: 84px;
    height: 84px;
    background: var(--phase);
    border-color: var(--phase);
    color: var(--accent-text);
  }
  .main svg {
    width: 38px;
    height: 38px;
  }
  footer {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
  }
  .announce {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.4rem 1rem;
    border-radius: 12px;
    background: var(--sunken);
    color: var(--text);
    font-size: 0.95rem;
    font-weight: 500;
    cursor: pointer;
  }
  .announce input {
    appearance: none;
    width: 48px;
    height: 28px;
    border-radius: 999px;
    background: var(--line);
    position: relative;
    cursor: pointer;
    transition: background 0.15s;
    margin: 0;
  }
  .announce input::after {
    content: '';
    position: absolute;
    top: 3px;
    left: 3px;
    width: 22px;
    height: 22px;
    border-radius: 50%;
    background: #fff;
    transition: transform 0.15s;
  }
  .announce input:checked {
    background: var(--accent);
  }
  .announce input:checked::after {
    transform: translateX(20px);
  }
  .times {
    font-size: 0.9rem;
    color: var(--muted);
  }
  .bar.total {
    height: 6px;
  }
  .bar.total > div {
    background: var(--muted);
  }
</style>
