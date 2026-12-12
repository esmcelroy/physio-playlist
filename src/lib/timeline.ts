import type { Routine, Stretch } from './types'
import { routineWorkError } from './limits'

/**
 * Sound played at the start of a step.
 * go: start holding. release: let go and rest.
 * set: let go, the next set comes after this rest.
 * stretch: let go, get into the next stretch.
 */
export type Cue = 'go' | 'release' | 'set' | 'stretch' | 'done'

export type Side = 'left' | 'right'

export interface Step {
  kind: 'hold' | 'rest'
  duration: number
  cue: Cue
  /** Spoken at the start of the step when announcements are on. */
  say: string
  /** The stretch this step belongs to (for a rest, the stretch coming up). */
  itemIndex: number
  stretchId: string
  stretchName: string
  side?: Side
  set: number
  sets: number
  rep: number
  reps: number
}

export interface Timeline {
  steps: Step[]
  /** starts[i] is the time in seconds at which steps[i] begins. */
  starts: number[]
  total: number
  error?: string
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

export function buildTimeline(routine: Routine, stretches: Stretch[]): Timeline {
  const error = routineWorkError(routine, stretches)
  if (error) return { steps: [], starts: [], total: 0, error }
  const steps: Step[] = []
  // A rest of zero seconds adds no step; its cue and announcement move to the
  // next hold so the "next set" or "next stretch" signal is never lost.
  let pending: { cue: Cue; say: string } | null = null

  const items = routine.items
    .map((item) => ({ item, stretch: stretches.find((s) => s.id === item.stretchId) }))
    .filter((x): x is { item: typeof x.item; stretch: Stretch } => !!x.stretch)
    .filter(({ item }) => item.sets > 0 && item.reps > 0 && item.holdSec > 0)

  items.forEach(({ item, stretch }, itemIndex) => {
    const base = {
      itemIndex,
      stretchId: stretch.id,
      stretchName: stretch.name,
      sets: item.sets,
      reps: item.reps,
    }
    const rest = (duration: number, cue: Cue, say: string, set: number, rep: number) => {
      if (duration > 0) {
        steps.push({ ...base, kind: 'rest', duration, cue, say, set, rep })
        pending = null
      } else {
        pending = { cue, say }
      }
    }

    const sides: (Side | undefined)[] = stretch.sided ? ['left', 'right'] : [undefined]
    const intro = [
      `${itemIndex === 0 ? 'First' : 'Next'}: ${stretch.name}.`,
      item.sets > 1 ? `${plural(item.sets, 'set')} of ${item.reps}.` : `${plural(item.reps, 'rep')}.`,
      stretch.sided ? 'Left side first.' : '',
    ]
      .filter(Boolean)
      .join(' ')
    rest(itemIndex === 0 ? routine.leadInSec : routine.transitionSec, 'stretch', intro, 1, 1)

    for (let set = 1; set <= item.sets; set++) {
      if (set > 1) rest(routine.setRestSec, 'set', `Set ${set} of ${item.sets} next.`, set, 1)
      for (let rep = 1; rep <= item.reps; rep++) {
        sides.forEach((side, sideIndex) => {
          const isFirstOfSet = rep === 1 && sideIndex === 0
          if (!isFirstOfSet) rest(item.restSec, 'release', '', set, rep)
          const p = pending as { cue: Cue; say: string } | null
          const sideWord = side ? side[0].toUpperCase() + side.slice(1) : ''
          steps.push({
            ...base,
            kind: 'hold',
            duration: item.holdSec,
            cue: p?.cue ?? 'go',
            say: [p?.say, sideWord].filter(Boolean).join(' '),
            side,
            set,
            rep,
          })
          pending = null
        })
      }
    }
  })

  const starts: number[] = []
  let t = 0
  for (const step of steps) {
    starts.push(t)
    t += step.duration
  }
  return { steps, starts, total: t }
}

/** Index of the step playing at `position` seconds, or steps.length when finished. */
export function stepAt(timeline: Timeline, position: number): number {
  if (position >= timeline.total) return timeline.steps.length
  let i = 0
  while (i + 1 < timeline.starts.length && timeline.starts[i + 1] <= position) i++
  return i
}

export function formatDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec))
  const m = Math.floor(s / 60)
  return `${m}:${String(s % 60).padStart(2, '0')}`
}
