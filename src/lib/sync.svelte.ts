import { onMount } from 'svelte'
import { db, isPristineSeed, libraryAccount } from './db.svelte'
import { account, accountRequest, accountSignal, resolveAccount } from './account.svelte'
import { deleteMedia, loadCatalogueMedia } from './media'
import { syncOnce, SyncUnavailable, type Base } from './sync'

const key = () => `physio-playlist-sync:${account.user?.id}`

export type SyncStatus = 'idle' | 'syncing' | 'synced' | 'offline' | 'signed-out' | 'unavailable' | 'error'

interface Saved {
  base: Base
  lastSynced: number
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && Object.values(value).every((v) => typeof v === 'string'))
}

function loadSaved(): Saved | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(key()) ?? 'null') as Partial<Saved> | null
    if (!parsed || typeof parsed !== 'object' || typeof parsed.lastSynced !== 'number') return null
    const b = parsed.base as Partial<Base> | undefined
    if (!b || !isStringRecord(b.stretches) || !isStringRecord(b.routines)) return null
    if (b.library !== undefined && !isStringRecord(b.library)) return null
    return { base: { stretches: b.stretches, routines: b.routines, ...(b.library ? { library: b.library } : {}) }, lastSynced: parsed.lastSynced }
  } catch {
    return null
  }
}

export const syncState = $state({
  status: 'idle' as SyncStatus,
  lastSynced: null as number | null,
  rejected: [] as string[],
})

/**
 * Applies a sync result without losing edits made while it ran: an item that
 * changed on this device since the sync started keeps its current version and
 * goes up on the next sync.
 */
function merged<T extends { id: string }>(current: T[], before: T[], after: T[]): T[] {
  const was = new Map(before.map((x) => [x.id, JSON.stringify(x)]))
  const afterById = new Map(after.map((x) => [x.id, x]))
  const currentIds = new Set(current.map((x) => x.id))
  const edited = (x: T) => was.get(x.id) !== JSON.stringify(x)
  const out: T[] = []
  for (const c of current) {
    if (edited(c)) out.push(c)
    else if (afterById.has(c.id)) out.push(afterById.get(c.id)!)
  }
  for (const a of after) {
    // Skip items deleted on this device during the sync.
    if (!currentIds.has(a.id) && !was.has(a.id)) out.push(a)
  }
  return out
}

function firstSync(): 'merge' | 'replace' {
  if (isPristineSeed()) return 'replace'
  return confirm(
    'Your account already has stretches and routines from another device.\n\n' +
      "OK keeps this device's ones too. Cancel replaces this device's library with your account's.",
  )
    ? 'merge'
    : 'replace'
}

async function runOnce() {
  const status = account.status
  if (status === 'locked' || status === 'signed-out') return
  await resolveAccount()
  if (!account.user || account.status !== 'online') {
    syncState.status = account.status === 'signed-out' ? 'signed-out' : 'offline'
    return
  }
  if (libraryAccount.invalid) {
    syncState.status = 'error'
    return
  }
  const signal = accountSignal()
  const savedKey = key()
  syncState.status = 'syncing'
  const before = $state.snapshot(db)
  try {
    const out = await syncOnce(
      { stretches: before.stretches, routines: before.routines },
      loadSaved()?.base ?? null,
      accountRequest(),
      firstSync,
    )
    if (signal.aborted) return
    const stretches = merged(db.stretches, before.stretches, out.local.stretches)
    const routines = merged(db.routines, before.routines, out.local.routines)
    const keep = new Set(stretches.map((s) => s.id))
    for (const s of db.stretches) if (!keep.has(s.id) && s.mediaId) void deleteMedia(s.mediaId)
    // Assign only on change so a no-op sync does not schedule another.
    if (JSON.stringify(stretches) !== JSON.stringify(db.stretches)) db.stretches = stretches
    if (JSON.stringify(routines) !== JSON.stringify(db.routines)) db.routines = routines
    const lastSynced = Date.now()
    try {
      localStorage.setItem(savedKey, JSON.stringify({ base: out.base, lastSynced } satisfies Saved))
    } catch {
      // Storage full or restricted; keep in-memory sync state instead of failing a completed sync.
    }
    Object.assign(syncState, { status: 'synced', lastSynced, rejected: out.rejected })
    const request = accountRequest()
    for (const stretch of stretches) {
      if (signal.aborted) break
      if (stretch.common && stretch.mediaKey) await loadCatalogueMedia(stretch.mediaKey, request).catch(() => {})
    }
  } catch (err) {
    if (signal.aborted) return
    if (!(err instanceof SyncUnavailable)) console.error('Sync failed', err)
    syncState.status = err instanceof SyncUnavailable ? err.reason : 'error'
  }
}

let running: Promise<void> | null = null
let again = false

/** Syncs now, or once more after the sync already running. */
export function syncNow(): Promise<void> {
  if (running) {
    again = true
    return running
  }
  running = (async () => {
    do {
      again = false
      await runOnce()
    } while (again)
  })().finally(() => (running = null))
  return running
}

/** Call once from the root component: syncs on start, after edits, and when back online or reopened. */
export function startSync() {
  onMount(() => {
    void syncNow()
  })
  $effect(() => {
    // Never carry another account's timestamps or rejected-item names into this view.
    const id = account.user?.id
    Object.assign(syncState, { status: 'idle', lastSynced: id ? loadSaved()?.lastSynced ?? null : null, rejected: [] })
  })
  $effect(() => {
    // Read the library so the effect reruns after every edit.
    JSON.stringify(db.stretches)
    JSON.stringify(db.routines)
    if (account.status !== 'online') return
    const timer = setTimeout(() => void syncNow(), 1500)
    return () => clearTimeout(timer)
  })
  $effect(() => {
    const kick = () => {
      if (account.status !== 'locked' && account.status !== 'signed-out') void syncNow()
    }
    const onVisible = () => document.visibilityState === 'visible' && kick()
    window.addEventListener('online', kick)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('online', kick)
      document.removeEventListener('visibilitychange', onVisible)
    }
  })
}
