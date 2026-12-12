import type { Db, Routine, RoutineItem, Stretch } from './types'
import { MAX_BACKUP_BYTES, parseBackup } from './backup'
import { stageBackupMedia } from './media'

export const libraryAccount = $state<{ id: string | null; invalid: boolean; saveError: string }>({ id: null, invalid: false, saveError: '' })
const key = () => `physio-playlist:${libraryAccount.id}`
/** The library as first seeded, so the first sync can tell an untouched example library from real data. */
const seedKey = () => `${key()}:seed`
const fingerprint = (d: Pick<Db, 'stretches' | 'routines'>) => JSON.stringify([d.stretches, d.routines])

export const newId = () => crypto.randomUUID()

function seed(): Db {
  const s = (name: string, over: Partial<Stretch>): Stretch => ({
    id: newId(),
    name,
    position: 'sitting',
    equipment: [],
    bodyAreas: [],
    sided: false,
    defaultReps: 3,
    defaultHoldSec: 30,
    notes: '',
    ...over,
  })
  const stretches = [
    s('Seated hamstring stretch', { sided: true }),
    s('Neck side bend', { sided: true, defaultHoldSec: 20 }),
    s('Seated band row', { equipment: ['band'], defaultReps: 10, defaultHoldSec: 3 }),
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

export const parseDb = parseBackup

function load(): Db {
  const saved = localStorage.getItem(key())
  if (saved) {
    try {
      return parseDb(saved)
    } catch {
      // Preserve older/invalid data until the owner explicitly recovers it.
      libraryAccount.invalid = true
      return empty()
    }
  }
  const fresh = seed()
  try { localStorage.setItem(seedKey(), fingerprint(fresh)) } catch { /* Storage full or unavailable. */ }
  return fresh
}

const empty = (): Db => ({ version: 1, stretches: [], routines: [], settings: { announce: true } })
export const db = $state<Db>(empty())
let generation = 0

/** The same public boundary used by Settings: bind ownership before the asynchronous file read. */
export async function importBackup(file: Pick<File, 'size' | 'text'>, confirmReplace: () => boolean, signal?: AbortSignal) {
  const owner = libraryAccount.id
  const version = generation
  const checkOwner = () => {
    if (!owner || libraryAccount.id !== owner || generation !== version || signal?.aborted) throw new Error('Account changed')
  }
  checkOwner()
  if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_BACKUP_BYTES) throw new Error('Backup must be 160 MiB or smaller.')
  const json = await file.text()
  checkOwner()
  const data = parseDb(json)
  if (!confirmReplace()) return null
  checkOwner()
  // Never overwrite IDs used by the current library, including missing backup blobs.
  const ids = new Map<string, string>()
  const stretches = data.stretches.map((s) => {
    if (!s.mediaId) return s
    if (!ids.has(s.mediaId)) ids.set(s.mediaId, newId())
    return { ...s, mediaId: ids.get(s.mediaId)! }
  })
  const media = Object.fromEntries(Object.entries(data.media ?? {}).map(([id, url]) => [ids.get(id)!, url]))
  const next: Db = { version: 1, stretches, routines: data.routines, settings: data.settings }
  await stageBackupMedia(media, () => {
    checkOwner()
    // A quota failure happens before publishing state or deleting any old blobs.
    localStorage.setItem(key(), JSON.stringify(next))
    libraryAccount.invalid = false
    Object.assign(db, next)
  })
  checkOwner()
  return next
}

export function saveLibrary() {
  if (!libraryAccount.id || libraryAccount.invalid) return
  try {
    localStorage.setItem(key(), JSON.stringify($state.snapshot(db)))
    libraryAccount.saveError = ''
  } catch {
    libraryAccount.saveError = 'Could not save to device storage. Free up browser storage space so changes are not lost.'
  }
}

/** Called only after the owner explicitly discards an invalid device copy. */
export function discardInvalidLibrary() {
  if (!libraryAccount.id || !libraryAccount.invalid) return
  // Reset the merge baseline first so an empty device can never delete account data.
  localStorage.removeItem(`physio-playlist-sync:${libraryAccount.id}`)
  localStorage.removeItem(key())
  Object.assign(db, empty())
  try { localStorage.setItem(seedKey(), fingerprint(db)) } catch { /* Storage full or unavailable. */ }
  libraryAccount.invalid = false
  libraryAccount.saveError = ''
}

/** A locked browser never loads private data, including data saved by older versions. */
export function openLibrary(id: string | null) {
  if (libraryAccount.id === id) return
  saveLibrary()
  generation++
  libraryAccount.id = id
  libraryAccount.invalid = false
  libraryAccount.saveError = ''
  Object.assign(db, id ? load() : empty())
}

export const stretchById = (id: string) => db.stretches.find((s) => s.id === id)

/** The stretches a routine uses, skipping any that were deleted. */
export const routineStretches = (r: Routine) =>
  r.items.map((i) => stretchById(i.stretchId)).filter((s): s is Stretch => !!s)

export const isPristineSeed = () => {
  const saved = localStorage.getItem(seedKey())
  if (!saved) return false
  try {
    const [stretches, routines] = JSON.parse(saved)
    // Schema normalization also canonicalizes object key order; normalize both sides.
    return fingerprint(parseDb(JSON.stringify({ version: 1, stretches, routines }))) === fingerprint(parseDb(JSON.stringify($state.snapshot(db))))
  } catch {
    return false
  }
}

export function persist() {
  $effect(() => {
    saveLibrary()
  })
}
