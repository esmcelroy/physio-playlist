export type Position = 'sitting' | 'standing' | 'lying'

export const POSITIONS: { value: Position; label: string }[] = [
  { value: 'sitting', label: 'Sitting' },
  { value: 'standing', label: 'Standing' },
  { value: 'lying', label: 'Lying down' },
]

export interface Stretch {
  id: string
  name: string
  position: Position
  band: boolean
  /** Has a left and a right version; reps alternate sides within a set. */
  sided: boolean
  defaultReps: number
  defaultHoldSec: number
  notes: string
  /** Photo or video stored in IndexedDB (see media.ts). */
  mediaId?: string
}

export interface RoutineItem {
  id: string
  stretchId: string
  sets: number
  /** Reps per set. For a sided stretch this is reps per side. */
  reps: number
  holdSec: number
  /** Rest between reps (and between sides). */
  restSec: number
}

export interface Routine {
  id: string
  name: string
  items: RoutineItem[]
  /** Time to get into the first stretch after pressing play. */
  leadInSec: number
  setRestSec: number
  /** Time between one stretch and the next. */
  transitionSec: number
}

export interface Settings {
  announce: boolean
}

export interface Db {
  version: 1
  stretches: Stretch[]
  routines: Routine[]
  settings: Settings
}

/** An exported file: the database plus each stretch's media as a data URL. */
export interface Backup extends Db {
  media?: Record<string, string>
}
