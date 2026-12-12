export type Position = 'sitting' | 'standing' | 'lying'

export const MAX_CATALOGUE_MEDIA_BYTES = 25 * 1024 * 1024
export const CATALOGUE_MEDIA_TYPES = {
  jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', mp4: 'video/mp4', webm: 'video/webm',
} as const

export const POSITIONS: { value: Position; label: string }[] = [
  { value: 'sitting', label: 'Sitting' },
  { value: 'standing', label: 'Standing' },
  { value: 'lying', label: 'Lying down' },
]

export const EQUIPMENT = [
  { value: 'band', label: 'Resistance band' },
  { value: 'band-anchor', label: 'Band anchor / post' },
  { value: 'towel', label: 'Towel' },
  { value: 'pillow', label: 'Pillow' },
  { value: 'wall', label: 'Wall' },
  { value: 'doorway', label: 'Doorway' },
  { value: 'bed-chair', label: 'Bed or chair' },
  { value: 'mirror', label: 'Mirror' },
  { value: 'cable-machine', label: 'Cable machine' },
  { value: 'weights', label: 'Weights' },
  { value: 'block-roller', label: 'Yoga block / foam roller' },
  { value: 'lacrosse-ball', label: 'Lacrosse ball' },
] as const
export type Equipment = (typeof EQUIPMENT)[number]['value']

/** Canonical set order, also used to upgrade pre-equipment backups and API data. */
export function equipmentOf(s: { equipment?: readonly string[] | null; band?: boolean }): Equipment[] {
  const values = s.equipment ?? (s.band ? ['band'] : [])
  return EQUIPMENT.filter((e) => values.includes(e.value)).map((e) => e.value)
}

export const BODY_AREAS = [
  { value: 'neck', label: 'Neck' },
  { value: 'shoulder', label: 'Shoulder' },
  { value: 'upper-back', label: 'Upper back' },
  { value: 'chest', label: 'Chest' },
  { value: 'arm-wrist', label: 'Arm & wrist' },
  { value: 'core', label: 'Core' },
  { value: 'lower-back', label: 'Lower back' },
  { value: 'hip', label: 'Hip & glutes' },
  { value: 'thigh', label: 'Thigh & hamstring' },
  { value: 'knee', label: 'Knee' },
  { value: 'ankle-foot', label: 'Ankle & foot' },
] as const
export type BodyArea = (typeof BODY_AREAS)[number]['value']

/** Canonical set order; stretches saved before body areas existed have none. */
export function bodyAreasOf(s: { bodyAreas?: readonly string[] | null }): BodyArea[] {
  const values = s.bodyAreas ?? []
  return BODY_AREAS.filter((a) => values.includes(a.value)).map((a) => a.value)
}

export interface Stretch {
  id: string
  name: string
  position: Position
  equipment: Equipment[]
  /** What the stretch works on, for filtering and grouping. */
  bodyAreas: BodyArea[]
  /** Has a left and a right version; reps alternate sides within a set. */
  sided: boolean
  defaultReps: number
  defaultHoldSec: number
  notes: string
  /** Photo or video stored in IndexedDB (see media.ts). */
  mediaId?: string
  /** Versioned, server-owned common-library media; a personal mediaId takes precedence. */
  mediaKey?: string
  /**
   * Added from the common library: name, position, equipment, body areas, sides and notes come
   * from the catalogue; only the default reps and hold (and media) are the user's.
   */
  common?: boolean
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
