import type { Cue } from './timeline'

/** [frequency Hz, offset s, length s] for each tone of a cue. */
const PATTERNS: Record<Cue, [number, number, number][]> = {
  go: [[880, 0, 0.18]],
  release: [[440, 0, 0.3]],
  set: [
    [660, 0, 0.14],
    [660, 0.22, 0.14],
  ],
  stretch: [
    [523, 0, 0.13],
    [659, 0.17, 0.13],
    [784, 0.34, 0.2],
  ],
  done: [
    [784, 0, 0.2],
    [1047, 0.25, 0.5],
  ],
}

export function createAudioContext(): AudioContext {
  // Safari: mix with other audio (a podcast) instead of pausing it.
  const nav = navigator as Navigator & { audioSession?: { type: string } }
  if (nav.audioSession) nav.audioSession.type = 'ambient'
  return new AudioContext()
}

/**
 * Schedules a cue on the audio clock, so it plays on time even when the page's
 * timers are throttled in the background. Returns the nodes so they can be cancelled.
 */
export function scheduleCue(ctx: AudioContext, cue: Cue, at: number): OscillatorNode[] {
  return PATTERNS[cue].map(([freq, offset, length]) => {
    const start = Math.max(at + offset, ctx.currentTime)
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.frequency.value = freq
    gain.gain.setValueAtTime(0, start)
    gain.gain.linearRampToValueAtTime(0.6, start + 0.01)
    gain.gain.setValueAtTime(0.6, start + length - 0.04)
    gain.gain.linearRampToValueAtTime(0, start + length)
    osc.connect(gain).connect(ctx.destination)
    osc.start(start)
    osc.stop(start + length)
    return osc
  })
}

export function speak(text: string) {
  if (!text || !('speechSynthesis' in window)) return
  speechSynthesis.cancel()
  speechSynthesis.speak(new SpeechSynthesisUtterance(text))
}

export function previewCue(cue: Cue) {
  const ctx = createAudioContext()
  void ctx.resume().catch(() => {})
  scheduleCue(ctx, cue, ctx.currentTime + 0.05)
  setTimeout(() => { void ctx.close().catch(() => {}) }, 1500)
}
