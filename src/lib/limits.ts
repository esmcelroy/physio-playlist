import type { Routine, Stretch } from './types.ts'

export const MAX_STRETCHES = 1000
export const MAX_ROUTINES = 200
export const MAX_ROUTINE_ITEMS = 200
export const MAX_TIMELINE_STEPS = 10_000
export const MAX_ROUTINE_SECONDS = 24 * 60 * 60
export const MAX_API_JSON_BYTES = 256 * 1024

/** Count work without expanding repetitions. Deleted/zero-count items retain the player's skip semantics. */
export function routineWorkError(routine: Pick<Routine, 'items' | 'leadInSec' | 'setRestSec' | 'transitionSec'>, stretches: readonly Pick<Stretch, 'id' | 'sided'>[]): string | null {
  const bounded = (n: number, min: number, max: number) => Number.isSafeInteger(n) && n >= min && n <= max
  if (!Array.isArray(routine.items) || routine.items.length > MAX_ROUTINE_ITEMS) return `Use at most ${MAX_ROUTINE_ITEMS} items per routine.`
  if (![routine.leadInSec, routine.setRestSec, routine.transitionSec].every((n) => bounded(n, 0, 3600))) return 'Routine timing must be whole seconds between 0 and 3600.'
  const sides = new Map(stretches.map((s) => [s.id, s.sided ? 2 : 1]))
  let steps = 0
  let seconds = 0
  let visible = 0
  for (const item of routine.items) {
    const sideCount = sides.get(item.stretchId)
    if (!sideCount || item.sets <= 0 || item.reps <= 0 || item.holdSec <= 0) continue
    if (!bounded(item.sets, 1, 100) || !bounded(item.reps, 1, 1000) || !bounded(item.holdSec, 1, 3600) || !bounded(item.restSec, 0, 3600)) return 'Stretch counts or timing exceed the supported limits.'
    const holds = item.sets * item.reps * sideCount
    const rests = item.sets * (item.reps * sideCount - 1)
    const intro = visible++ === 0 ? routine.leadInSec : routine.transitionSec
    steps += holds + (item.restSec > 0 ? rests : 0) + (routine.setRestSec > 0 ? item.sets - 1 : 0) + (intro > 0 ? 1 : 0)
    seconds += holds * item.holdSec + rests * item.restSec + (item.sets - 1) * routine.setRestSec + intro
    if (steps > MAX_TIMELINE_STEPS) return `A routine may contain at most ${MAX_TIMELINE_STEPS.toLocaleString('en-US')} playback steps. Reduce its sets or reps.`
    if (seconds > MAX_ROUTINE_SECONDS) return 'A routine may last at most 24 hours.'
  }
  return null
}
