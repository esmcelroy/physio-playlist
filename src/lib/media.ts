/**
 * Photos and videos for stretches, stored as Blobs in IndexedDB (localStorage
 * is far too small). A stretch refers to its file by `mediaId`.
 */
import { MAX_CATALOGUE_MEDIA_BYTES } from './types'
import { decodeBackupMedia, detectMediaType } from './backup'

const STORE = 'media'
/** Photos are scaled down to this many pixels on the long side. */
const MAX_IMAGE_PX = 1600

let scope: { id: string } | null = null
const opened = new Map<string, Promise<IDBDatabase>>()
const pendingWrites = new Set<IDBTransaction>()
function open(name: string) {
  let result = opened.get(name)
  if (result) return result
  result = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(name, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  opened.set(name, result)
  return result
}

async function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void, owner = scope): Promise<T> {
  if (!owner) throw new Error('Unlock an account before accessing media')
  const db = await open(`physio-playlist-media:${owner.id}`)
  if (scope !== owner) throw new Error('Account changed')
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode)
    if (mode === 'readwrite') pendingWrites.add(tx)
    let req: IDBRequest<T> | void
    tx.oncomplete = () => {
      pendingWrites.delete(tx)
      resolve(req?.result as T)
    }
    tx.onerror = tx.onabort = () => {
      pendingWrites.delete(tx)
      reject(scope !== owner ? new Error('Account changed') : tx.error ?? new Error('Media transaction aborted'))
    }
    try {
      req = fn(tx.objectStore(STORE))
    } catch (error) {
      tx.abort()
      reject(error)
    }
  })
}

export interface MediaFile {
  url: string
  video: boolean
}

const cache = new Map<string, Promise<MediaFile | null>>()

export function setMediaAccount(id: string | null) {
  for (const tx of pendingWrites) {
    try { tx.abort() } catch { /* Already committed; its continuation still checks ownership. */ }
  }
  for (const key of [...cache.keys()]) forget(key)
  scope = id ? { id } : null
}

export function loadMedia(id: string): Promise<MediaFile | null> {
  const owner = scope
  let file = cache.get(id)
  if (!file) {
    file = run<Blob | undefined>('readonly', (s) => s.get(id)).then((b) =>
      b && scope === owner ? { url: URL.createObjectURL(b), video: b.type.startsWith('video/') } : null,
    ).catch((err) => {
      if (scope !== owner) return null
      throw err
    })
    cache.set(id, file)
  }
  return file
}

/** Cache only this account's downloaded common media; network requests retain their resolved identity. */
export function loadCatalogueMedia(key: string, request: (path: string) => Promise<Response>): Promise<MediaFile | null> {
  const owner = scope
  const id = `catalogue:${key}`
  let file = cache.get(id)
  if (!file) {
    file = (async () => {
      let blob = await run<Blob | undefined>('readonly', (s) => s.get(id), owner)
      if (!blob) {
        const res = await request(`/api/media/${encodeURIComponent(key)}`)
        if (!res.ok) throw new Error('Catalogue media is unavailable')
        blob = await res.blob()
        if (scope !== owner) throw new Error('Account changed')
        if (blob.size > MAX_CATALOGUE_MEDIA_BYTES || !/^(image|video)\//.test(blob.type)) throw new Error('Invalid catalogue media')
        try {
          await run('readwrite', (s) => { s.put(blob, id) }, owner)
        } catch (error) {
          // A full browser store must not prevent online playback. Keep this revision in memory instead.
          if (!(error instanceof DOMException && error.name === 'QuotaExceededError')) throw error
        }
      }
      if (scope !== owner) throw new Error('Account changed')
      return { url: URL.createObjectURL(blob), video: blob.type.startsWith('video/') }
    })().catch((error) => {
      if (scope !== owner) return null
      cache.delete(id)
      throw error
    })
    cache.set(id, file)
  }
  return file
}

function forget(id: string) {
  void cache.get(id)?.then((f) => f && URL.revokeObjectURL(f.url)).catch(() => {})
  cache.delete(id)
}

/** Saves a photo or video and returns its id. Validates format and size so backups always round-trip. */
export async function addMedia(file: File): Promise<string> {
  const owner = scope
  const isImage = file.type.startsWith('image/')
  if (!isImage && !file.type.startsWith('video/')) throw new Error('Choose a JPEG, PNG, WebP, MP4 or WebM file.')
  if (!isImage && file.size > MAX_CATALOGUE_MEDIA_BYTES) throw new Error('Media must be 25 MiB or smaller.')
  const candidate = isImage ? await shrinkImage(file) : file
  if (candidate.size > MAX_CATALOGUE_MEDIA_BYTES) throw new Error('Media must be 25 MiB or smaller.')
  const header = new Uint8Array(await candidate.slice(0, 4096).arrayBuffer())
  const detected = detectMediaType(header)
  if (!detected) throw new Error('Choose a JPEG, PNG, WebP, MP4 or WebM file.')
  const blob = candidate.type === detected ? candidate : new Blob([candidate], { type: detected })
  if (scope !== owner) throw new Error('Account changed')
  const id = crypto.randomUUID()
  try {
    await run('readwrite', (s) => {
      s.put(blob, id)
    }, owner)
    if (scope !== owner) throw new Error('Account changed')
  } catch (err) {
    if (err instanceof DOMException && err.name === 'QuotaExceededError') {
      throw new Error('There is not enough storage space on this device for that file.')
    }
    throw err
  }
  // Ask the browser not to clear the files when the device runs low on space.
  void navigator.storage?.persist?.()
  return id
}

export async function deleteMedia(id: string) {
  const owner = scope
  await run('readwrite', (s) => {
    s.delete(id)
  })
  if (scope === owner) forget(id)
}

async function shrinkImage(file: File): Promise<Blob> {
  try {
    const img = await createImageBitmap(file)
    const scale = Math.min(1, MAX_IMAGE_PX / Math.max(img.width, img.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(img.width * scale)
    canvas.height = Math.round(img.height * scale)
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height)
    img.close()
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.85))
    return blob && blob.size < file.size ? blob : file
  } catch {
    // A format the browser can show but not decode here; keep the original.
    return file
  }
}

const toDataUrl = (b: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(r.result as string)
    r.onerror = () => reject(r.error)
    r.readAsDataURL(b)
  })

/** The given files as data URLs, for a backup. */
export async function exportMedia(ids: string[]): Promise<Record<string, string>> {
  const owner = scope
  const out: Record<string, string> = {}
  for (const id of ids) {
    const b = await run<Blob | undefined>('readonly', (s) => s.get(id), owner)
    if (b) out[id] = await toDataUrl(b)
  }
  if (owner !== scope) throw new Error('Account changed')
  return out
}

/** Older versions did not record an owner. Offer a download, never silently attach these files to an account. */
export async function exportLegacyMedia(ids: string[]): Promise<Record<string, string>> {
  const db = await open('physio-playlist-media')
  const out: Record<string, string> = {}
  for (const id of ids) {
    const blob = await new Promise<Blob | undefined>((resolve, reject) => {
      const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(id)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    if (blob) out[id] = await toDataUrl(blob)
  }
  return out
}

/** Replaces every stored file with the ones from a backup. */
export async function replaceAllMedia(media: Record<string, string>) {
  const owner = scope
  const blobs = decodeBackupMedia(media)
  await run('readwrite', (s) => {
    s.clear()
    for (const [id, b] of blobs) s.put(b, id)
  }, owner)
  if (scope !== owner) throw new Error('Account changed')
  for (const id of [...cache.keys()]) forget(id)
}

/**
 * Stage under fresh IDs, then synchronously commit the library. Existing blobs and
 * catalogue caches are untouched until the library has been durably saved. A failed
 * localStorage write can therefore never strand the old library without its media.
 */
export async function stageBackupMedia(media: Record<string, string>, commit: () => void) {
  const owner = scope
  if (!owner) throw new Error('Unlock an account before importing a backup')
  const blobs = decodeBackupMedia(media)
  const database = await open(`physio-playlist-media:${owner.id}`)
  if (scope !== owner) throw new Error('Account changed')
  const oldKeys = await run<IDBValidKey[]>('readonly', (s) => s.getAllKeys(), owner)
  // Callers supply new UUIDs. Refuse collisions even if a future caller forgets.
  if (oldKeys.some((id) => typeof id === 'string' && blobs.has(id))) throw new Error('Media identifier already exists')
  const remove = (ids: IDBValidKey[]) => new Promise<void>((resolve, reject) => {
    const tx = database.transaction(STORE, 'readwrite')
    for (const id of ids) tx.objectStore(STORE).delete(id)
    tx.oncomplete = () => resolve()
    tx.onabort = tx.onerror = () => reject(tx.error)
  })
  try {
    await run('readwrite', (s) => {
      for (const [id, blob] of blobs) s.add(blob, id)
    }, owner)
    if (scope !== owner) throw new Error('Account changed')
    commit()
  } catch (error) {
    // These are exclusively this operation's fresh IDs, even if its owner locked.
    await remove([...blobs.keys()]).catch(() => {})
    throw error
  }
  const obsolete = oldKeys.filter((id) => typeof id === 'string' && !id.startsWith('catalogue:'))
  for (const id of obsolete) if (scope === owner) forget(id as string)
  // Garbage collection is not part of commit. A cleanup failure only leaves orphan blobs.
  await remove(obsolete).catch(() => {})
}
