import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildTimeline } from './timeline'
import { Player } from './player.svelte'
import type { Routine, Stretch } from './types'

const stretch = (id: string): Stretch => ({
  id, name: `Stretch ${id}`, position: 'sitting', equipment: [], bodyAreas: [],
  sided: false, defaultReps: 1, defaultHoldSec: 10, notes: '',
})

const routine: Routine = {
  id: 'r1', name: 'Test', leadInSec: 5, setRestSec: 0, transitionSec: 0,
  items: [{ id: 'i1', stretchId: 'a', sets: 1, reps: 1, holdSec: 10, restSec: 0 }],
}

describe('Player', () => {
  let spoken: string[]
  let ctxState: AudioContextState
  let currentTime: number
  let resumeCalls: number
  let suspendCalls: number
  let closeCalls: number

  beforeEach(() => {
    vi.useFakeTimers()
    spoken = []
    ctxState = 'suspended'
    currentTime = 0
    resumeCalls = 0
    suspendCalls = 0
    closeCalls = 0

    class FakeAudioContext {
      get state() { return ctxState }
      get currentTime() { return currentTime }
      async resume() { resumeCalls++; ctxState = 'running' }
      async suspend() { suspendCalls++; ctxState = 'suspended' }
      async close() { closeCalls++; ctxState = 'closed' }
      destination = {}
      createOscillator() {
        return {
          frequency: { value: 0 },
          connect: (target: unknown) => target,
          start: () => {},
          stop: () => {},
        }
      }
      createGain() {
        return {
          gain: { setValueAtTime: () => {}, linearRampToValueAtTime: () => {} },
          connect: (target: unknown) => target,
        }
      }
    }

    vi.stubGlobal('AudioContext', FakeAudioContext)
    vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(public text: string) {} })
    vi.stubGlobal('speechSynthesis', {
      cancel: () => {},
      speak: (u: { text: string }) => { spoken.push(u.text) },
    })
    vi.stubGlobal('window', { speechSynthesis: globalThis.speechSynthesis })
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('resumes a suspended AudioContext on first play and cancels pending speech on pause and stop', async () => {
    const timeline = buildTimeline(routine, [stretch('a')])
    const player = new Player(timeline, () => true)

    await player.play()
    expect(resumeCalls).toBe(1)
    expect(player.status).toBe('playing')

    // Pause before the 450ms speech delay fires: queued speech must not fire while paused.
    vi.advanceTimersByTime(200)
    await player.pause()
    expect(suspendCalls).toBe(1)
    expect(player.status).toBe('paused')
    vi.advanceTimersByTime(1000)
    expect(spoken).toEqual([])

    // Resume and let the cue speak once, then stop before a subsequent cue fires.
    await player.play()
    vi.advanceTimersByTime(500)
    expect(spoken).toEqual([timeline.steps[0]!.say])

    currentTime = 5.1
    vi.advanceTimersByTime(200)
    await player.stop()
    expect(closeCalls).toBe(1)
    expect(player.status).toBe('ready')
    vi.advanceTimersByTime(1000)
    expect(spoken).toHaveLength(1)
  })

  it('ignores play, next, and prev safely on an empty timeline', async () => {
    const empty = buildTimeline({ ...routine, items: [] }, [])
    const player = new Player(empty, () => true)
    await player.play()
    expect(player.status).toBe('ready')
    expect(() => player.next()).not.toThrow()
    expect(() => player.prev()).not.toThrow()
  })
})
