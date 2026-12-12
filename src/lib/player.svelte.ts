import { createAudioContext, scheduleCue, speak } from './audio'
import { stepAt, type Timeline } from './timeline'

/**
 * Plays a timeline. The AudioContext clock is the source of truth: beeps for
 * the rest of the routine are scheduled on it up front, and pausing suspends
 * the clock, so scheduled beeps shift with it.
 */
export class Player {
  status = $state<'ready' | 'playing' | 'paused' | 'done'>('ready')
  position = $state(0)
  index: number

  private ctx: AudioContext | null = null
  private t0 = 0
  private nodes: OscillatorNode[] = []
  private timer: ReturnType<typeof setInterval> | undefined
  private speechTimer: ReturnType<typeof setTimeout> | undefined
  private spokenIndex = -1
  private wakeLock: WakeLockSentinel | null = null
  private transitioning = false

  constructor(
    readonly timeline: Timeline,
    private announce: () => boolean,
  ) {
    this.index = $derived(stepAt(this.timeline, this.position))
  }

  /** Must be called from a user gesture the first time (browser autoplay rules). */
  async play() {
    if (this.status === 'playing' || this.transitioning || this.timeline.steps.length === 0) return
    this.transitioning = true
    try {
      if (!this.ctx) {
        this.ctx = createAudioContext()
        if (this.ctx.state === 'suspended') await this.ctx.resume()
        this.seek(0)
      } else if (this.status === 'done') {
        await this.ctx.resume()
        this.seek(0)
      } else {
        await this.ctx.resume()
      }
      if (!this.ctx) return
      this.status = 'playing'
      clearInterval(this.timer)
      this.timer = setInterval(() => this.tick(), 200)
      this.tick()
      void this.lockScreen()
      document.addEventListener('visibilitychange', this.onVisible)
    } finally {
      this.transitioning = false
    }
  }

  async pause() {
    if (this.status !== 'playing' || !this.ctx || this.transitioning) return
    this.transitioning = true
    try {
      this.cancelSpeech()
      clearInterval(this.timer)
      this.timer = undefined
      document.removeEventListener('visibilitychange', this.onVisible)
      await this.ctx.suspend()
      this.status = 'paused'
      void this.releaseScreen()
    } finally {
      this.transitioning = false
    }
  }

  next() {
    if (!this.timeline.steps.length) return
    const i = this.index
    if (i < this.timeline.steps.length - 1) void this.jump(this.timeline.starts[i + 1])
  }

  /** Back to the start of this step, or the previous step if this one just began. */
  prev() {
    if (!this.timeline.steps.length) return
    const i = Math.min(this.index, this.timeline.steps.length - 1)
    const intoStep = this.position - this.timeline.starts[i]
    void this.jump(this.timeline.starts[intoStep < 2 && i > 0 ? i - 1 : i])
  }

  async stop() {
    this.cancelSpeech()
    clearInterval(this.timer)
    this.timer = undefined
    document.removeEventListener('visibilitychange', this.onVisible)
    void this.releaseScreen()
    const ctx = this.ctx
    this.ctx = null
    for (const n of this.nodes) {
      try { n.stop() } catch { /* Already stopped. */ }
    }
    this.nodes = []
    this.status = 'ready'
    await ctx?.close().catch(() => {})
  }

  private cancelSpeech() {
    if (this.speechTimer !== undefined) {
      clearTimeout(this.speechTimer)
      this.speechTimer = undefined
      this.spokenIndex = -1
    }
    if ('speechSynthesis' in window) speechSynthesis.cancel()
  }

  private async jump(pos: number) {
    if (!this.ctx || this.transitioning) return
    this.transitioning = true
    try {
      if (this.status === 'done') {
        await this.ctx.suspend()
        if (!this.ctx) return
        this.status = 'paused'
      }
      this.seek(pos)
      this.tick()
    } finally {
      this.transitioning = false
    }
  }

  private seek(pos: number) {
    const ctx = this.ctx!
    this.cancelSpeech()
    for (const n of this.nodes) {
      try { n.stop() } catch { /* Already stopped. */ }
    }
    this.nodes = []
    this.t0 = ctx.currentTime - pos
    this.position = pos
    this.spokenIndex = -1
    const { steps, starts, total } = this.timeline
    steps.forEach((step, i) => {
      if (starts[i] >= pos - 0.01) this.nodes.push(...scheduleCue(ctx, step.cue, this.t0 + starts[i]))
    })
    this.nodes.push(...scheduleCue(ctx, 'done', this.t0 + total))
  }

  private tick() {
    if (!this.ctx) return
    this.position = Math.min(this.ctx.currentTime - this.t0, this.timeline.total)
    const i = this.index
    if (i !== this.spokenIndex && this.status === 'playing') {
      this.spokenIndex = i
      const say = i < this.timeline.steps.length ? this.timeline.steps[i].say : 'Routine complete.'
      // Let the beep finish before speaking over it.
      clearTimeout(this.speechTimer)
      this.speechTimer = undefined
      if (this.announce() && say) {
        this.speechTimer = setTimeout(() => {
          this.speechTimer = undefined
          if (this.status === 'playing' || (this.status === 'done' && i === this.timeline.steps.length)) speak(say)
        }, 450)
      }
    }
    if (this.position >= this.timeline.total && this.status === 'playing') {
      clearInterval(this.timer)
      this.timer = undefined
      document.removeEventListener('visibilitychange', this.onVisible)
      this.status = 'done'
      void this.releaseScreen()
    }
  }

  private onVisible = () => {
    if (document.visibilityState === 'visible' && this.status === 'playing') void this.lockScreen()
  }

  private async lockScreen() {
    try {
      this.wakeLock = (await navigator.wakeLock?.request('screen')) ?? null
    } catch {
      // Not supported or denied; the routine still plays while the screen is on.
    }
  }

  private async releaseScreen() {
    await this.wakeLock?.release().catch(() => {})
    this.wakeLock = null
  }
}
