import type { Routine, RoutineItem, Stretch } from './types.ts'
import { bodyAreasOf, equipmentOf } from './types.js'

/**
 * Two-way sync between this device's library and the API, as a three-way
 * merge per stretch and routine: this device's copy, the server's copy, and
 * the base (the content both last agreed on). Whichever side changed since the
 * base wins; when both changed, this device wins. The device stays the source
 * of truth for the UI, so everything keeps working offline.
 */

export type Fetch = (path: string, init: RequestInit) => Promise<Response>

export interface Local {
  stretches: Stretch[]
  routines: Routine[]
}

/** Content key of each item as of the last sync, by id. */
export interface Base {
  stretches: Record<string, string>
  routines: Record<string, string>
  /** Common stretches in the user's library, keyed by their personal defaults. Missing in bases saved before it existed. */
  library?: Record<string, string>
}

export interface SyncResult {
  local: Local
  base: Base
  /** Names of items the server refused (such as an empty name); they stay on this device and are retried. */
  rejected: string[]
}

export class SyncUnavailable extends Error {
  readonly reason: 'offline' | 'signed-out' | 'unavailable'
  constructor(reason: 'offline' | 'signed-out' | 'unavailable') {
    super(reason)
    this.reason = reason
  }
}

type StretchFields = Omit<Stretch, 'id' | 'mediaId' | 'mediaKey' | 'common'>
type ServerStretch = Omit<Stretch, 'mediaId' | 'mediaKey' | 'common'> & { source: 'own' | 'common'; mediaKey?: string | null }
type ServerRoutine = Routine

const stretchBody = (s: StretchFields) => ({
  name: s.name.trim(),
  position: s.position,
  equipment: equipmentOf(s),
  bodyAreas: bodyAreasOf(s),
  sided: s.sided,
  defaultReps: s.defaultReps,
  defaultHoldSec: s.defaultHoldSec,
  notes: s.notes,
})

/** Items whose stretch exists nowhere can never play or be stored, so they are left out. */
const routineBody = (r: Routine, known: Set<string>) => ({
  name: r.name.trim(),
  leadInSec: r.leadInSec,
  setRestSec: r.setRestSec,
  transitionSec: r.transitionSec,
  items: r.items
    .filter((i) => known.has(i.stretchId))
    .map(({ id, stretchId, sets, reps, holdSec, restSec }): RoutineItem => ({ id, stretchId, sets, reps, holdSec, restSec })),
})

async function request(f: Fetch, method: string, path: string, body?: unknown): Promise<Response> {
  let res: Response
  try {
    res = await f(path, {
      method,
      // Behind a login proxy an expired session answers with a redirect to the login page.
      redirect: 'manual',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new SyncUnavailable('offline')
  }
  if (res.type === 'opaqueredirect' || res.status === 401 || (res.status >= 300 && res.status < 400)) {
    throw new SyncUnavailable('signed-out')
  }
  return res
}

async function getJson<T>(f: Fetch, path: string): Promise<T> {
  const res = await request(f, 'GET', path)
  // Without a deployed API the web server answers /api with the app's HTML.
  if (!res.ok || !res.headers.get('content-type')?.includes('application/json')) {
    throw new SyncUnavailable('unavailable')
  }
  return (await res.json()) as T
}

/** True when stored, false when the server refused it (4xx). Other failures abort the sync. */
async function send(f: Fetch, method: 'PUT' | 'DELETE', path: string, body?: unknown): Promise<boolean> {
  const res = await request(f, method, path, body)
  if (res.ok || (method === 'DELETE' && res.status === 404)) return true
  if (res.status >= 400 && res.status < 500) return false
  throw new SyncUnavailable('unavailable')
}

interface Plan<L> {
  result: L[]
  base: Record<string, string>
  puts: L[]
  deletes: string[]
}

function plan<L extends { id: string }, S extends { id: string }>(
  local: L[],
  server: S[],
  base: Record<string, string>,
  localKey: (l: L) => string,
  serverKey: (s: S) => string,
  fromServer: (s: S, l: L | undefined) => L,
): Plan<L> {
  const localById = new Map(local.map((l) => [l.id, l]))
  const serverById = new Map(server.map((s) => [s.id, s]))
  const out: Plan<L> = { result: [], base: {}, puts: [], deletes: [] }
  // Local order first, then items new from the server.
  const ids = new Set([...local.map((l) => l.id), ...server.map((s) => s.id)])
  for (const id of ids) {
    const l = localById.get(id)
    const s = serverById.get(id)
    const lk = l && localKey(l)
    const sk = s && serverKey(s)
    const bk = base[id]
    if (lk === sk) {
      // Same on both sides (or gone from both).
      if (l) {
        out.result.push(l)
        out.base[id] = lk!
      }
    } else if (lk === bk) {
      // Only the server changed: take its version, or drop the item it deleted.
      if (s) {
        out.result.push(fromServer(s, l))
        out.base[id] = sk!
      }
    } else if (l) {
      out.result.push(l)
      out.puts.push(l)
      out.base[id] = lk!
    } else {
      out.deletes.push(id)
    }
  }
  return out
}

/** Keeps this device's order; items new from the server go last. */
function inLocalOrder<T extends { id: string }>(items: T[], local: { id: string }[]): T[] {
  const order = new Map(local.map((l, i) => [l.id, i]))
  return items
    .map((item, i) => ({ item, at: order.get(item.id) ?? local.length + i }))
    .sort((a, b) => a.at - b.at)
    .map((x) => x.item)
}

/**
 * Runs one sync. `base` is null on a device that never synced; then, if both
 * this device and the account have data, `firstSync` decides whether to keep
 * this device's items too ('merge') or replace them with the account's.
 */
export async function syncOnce(
  local: Local,
  base: Base | null,
  f: Fetch,
  firstSync: () => 'merge' | 'replace' | Promise<'merge' | 'replace'> = () => 'merge',
): Promise<SyncResult> {
  const [library, serverRoutines] = await Promise.all([
    getJson<ServerStretch[]>(f, '/api/library'),
    getJson<ServerRoutine[]>(f, '/api/routines'),
  ])
  const serverStretches = library.filter((s) => s.source === 'own')
  const serverCommon = library.filter((s) => s.source === 'common')
  const localOwn = local.stretches.filter((s) => !s.common)
  const localCommon = local.stretches.filter((s) => s.common)
  const known = new Set([...local.stretches.map((s) => s.id), ...library.map((s) => s.id)])
  const sKey = (s: StretchFields) => JSON.stringify(stretchBody(s))
  const rKey = (r: Routine) => JSON.stringify(routineBody(r, known))
  /** Only the personal defaults of a common stretch are the user's to change. */
  const entryBody = (s: StretchFields) => ({ reps: s.defaultReps, holdSec: s.defaultHoldSec })
  const lKey = (s: StretchFields) => JSON.stringify(entryBody(s))

  // Upgrade old content keys too: otherwise an unchanged local copy looks edited
  // and overwrites equipment added on the server since this device last synced.
  if (base) {
    const stretchesMap = base.stretches && typeof base.stretches === 'object' && !Array.isArray(base.stretches) ? base.stretches : null
    const routinesMap = base.routines && typeof base.routines === 'object' && !Array.isArray(base.routines) ? base.routines : null
    const libraryMap = base.library === undefined || (base.library && typeof base.library === 'object' && !Array.isArray(base.library)) ? base.library : null
    if (!stretchesMap || !routinesMap || libraryMap === null) {
      base = null
    } else {
      const upgraded: Record<string, string> = {}
      let valid = true
      for (const [id, key] of Object.entries(stretchesMap)) {
        if (typeof key !== 'string') { valid = false; break }
        try {
          const fields = JSON.parse(key) as Partial<StretchFields> | null
          if (!fields || typeof fields !== 'object' || typeof fields.name !== 'string') { valid = false; break }
          upgraded[id] = sKey(fields as StretchFields)
        } catch {
          valid = false
          break
        }
      }
      base = valid ? { stretches: upgraded, routines: routinesMap, library: libraryMap } : null
    }
  }

  if (!base) {
    base = { stretches: {}, routines: {}, library: {} }
    const serverHasData = library.length > 0 || serverRoutines.length > 0
    const localHasData = local.stretches.length > 0 || local.routines.length > 0
    if (serverHasData && localHasData && (await firstSync()) === 'replace') {
      // Pretend this device was in sync with nothing: its own items look deleted on the server.
      for (const s of localOwn) base.stretches[s.id] = sKey(s)
      for (const s of localCommon) base.library![s.id] = lKey(s)
      for (const r of local.routines) base.routines[r.id] = rKey(r)
    }
  }

  const baseLibrary = base.library ?? {}
  const stretches = plan(localOwn, serverStretches, base.stretches, sKey, sKey, (s, l) => ({
    ...stretchBody(s),
    id: s.id,
    ...(l?.mediaId ? { mediaId: l.mediaId } : {}),
  }))
  const entries = plan(localCommon, serverCommon, baseLibrary, lKey, lKey, (s, l) => ({
    ...stretchBody(s),
    id: s.id,
    common: true,
    ...(l?.mediaId ? { mediaId: l.mediaId } : {}),
  }))
  // The catalogue may have changed (a renamed stretch, new notes); those fields always come from the server.
  const catalogue = new Map(serverCommon.map((s) => [s.id, s]))
  entries.result = entries.result.map((l) => {
    const s = catalogue.get(l.id)
    return s ? { ...l, name: s.name, position: s.position, equipment: equipmentOf(s), bodyAreas: bodyAreasOf(s), sided: s.sided, notes: s.notes, mediaKey: s.mediaKey ?? undefined } : l
  })
  const routines = plan(local.routines, serverRoutines, base.routines, rKey, rKey, (r) => ({
    id: r.id,
    ...routineBody(r, known),
  }))

  const rejected: string[] = []
  const refuse = (p: Plan<{ id: string }>, old: Record<string, string>, id: string, name: string) => {
    rejected.push(name)
    if (old[id] === undefined) delete p.base[id]
    else p.base[id] = old[id]
  }
  // Stretches before the routines that use them; deletes after nothing refers to them.
  for (const s of stretches.puts) {
    if (!(await send(f, 'PUT', `/api/stretches/${s.id}`, stretchBody(s)))) refuse(stretches, base.stretches, s.id, s.name || 'Unnamed stretch')
  }
  for (const s of entries.puts) {
    if (!(await send(f, 'PUT', `/api/library/${s.id}`, entryBody(s)))) refuse(entries, baseLibrary, s.id, s.name)
  }
  for (const r of routines.puts) {
    if (!(await send(f, 'PUT', `/api/routines/${r.id}`, routineBody(r, known)))) refuse(routines, base.routines, r.id, r.name || 'Unnamed routine')
  }
  for (const id of routines.deletes) {
    if (!(await send(f, 'DELETE', `/api/routines/${id}`))) refuse(routines, base.routines, id, 'Deleted routine')
  }
  for (const id of entries.deletes) {
    if (!(await send(f, 'DELETE', `/api/library/${id}`))) refuse(entries, baseLibrary, id, 'Removed library stretch')
  }
  for (const id of stretches.deletes) {
    if (!(await send(f, 'DELETE', `/api/stretches/${id}`))) refuse(stretches, base.stretches, id, 'Deleted stretch')
  }

  return {
    local: { stretches: inLocalOrder([...stretches.result, ...entries.result], local.stretches), routines: routines.result },
    base: { stretches: stretches.base, routines: routines.base, library: entries.base },
    rejected,
  }
}
