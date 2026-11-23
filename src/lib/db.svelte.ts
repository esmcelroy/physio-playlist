import type { Backup, Db, Routine, RoutineItem, Stretch } from './types'

const KEY = 'physio-playlist'

export const newId = () => crypto.randomUUID()

function seed(): Db {
  const s = (name: string, over: Partial<Stretch>): Stretch => ({
    id: newId(),
    name,
    position: 'sitting',
    band: false,
    sided: false,
    defaultReps: 3,
    defaultHoldSec: 30,
    notes: '',
    ...over,
  })
  const stretches = [
    s('Seated hamstring stretch', { sided: true }),
    s('Neck side bend', { sided: true, defaultHoldSec: 20 }),
    s('Seated band row', { band: true, defaultReps: 10, defaultHoldSec: 3 }),
    s('Standing calf stretch', { position: 'standing', sided: true }),
    s('Knee to chest', { position: 'lying', sided: true }),
  ]
  const item = (st: Stretch): RoutineItem => ({
    id: newId(),
    stretchId: st.id,
    sets: 1,
    reps: st.defaultReps,
    holdSec: st.defaultHoldSec,
    restSec: 5,
  })
  return {
    version: 1,
    stretches,
    routines: [
      { ...newRoutine('Desk break'), items: stretches.filter((x) => x.position === 'sitting').map(item) },
    ],
    settings: { announce: true },
  }
}

export function newRoutine(name = 'New routine'): Routine {
  return { id: newId(), name, items: [], leadInSec: 10, setRestSec: 30, transitionSec: 15 }
}

export function parseDb(json: string): Backup {
  const data = JSON.parse(json) as Backup
  if (data?.version !== 1 || !Array.isArray(data.stretches) || !Array.isArray(data.routines)) {
    throw new Error('Not a physio playlist backup')
  }
  return data
}

function load(): Db {
  const saved = localStorage.getItem(KEY)
  if (saved) {
    try {
      return parseDb(saved)
    } catch {
      // Fall through to a fresh library rather than failing to start.
    }
  }
  return seed()
}

export const db = $state<Db>(load())

export const stretchById = (id: string) => db.stretches.find((s) => s.id === id)

/** The stretches a routine uses, skipping any that were deleted. */
export const routineStretches = (r: Routine) =>
  r.items.map((i) => stretchById(i.stretchId)).filter((s): s is Stretch => !!s)

export function persist() {
  $effect(() => {
    localStorage.setItem(KEY, JSON.stringify($state.snapshot(db)))
  })
}
