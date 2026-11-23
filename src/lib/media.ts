/**
 * Photos and videos for stretches, stored as Blobs in IndexedDB (localStorage
 * is far too small). A stretch refers to its file by `mediaId`.
 */
const STORE = 'media'
/** Photos are scaled down to this many pixels on the long side. */
const MAX_IMAGE_PX = 1600

let opened: Promise<IDBDatabase> | undefined
function open() {
  return (opened ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('physio-playlist-media', 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  }))
}

async function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
  const db = await open()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode)
    const req = fn(tx.objectStore(STORE))
    tx.oncomplete = () => resolve(req?.result as T)
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

export interface MediaFile {
  url: string
  video: boolean
}

const cache = new Map<string, Promise<MediaFile | null>>()

export function loadMedia(id: string): Promise<MediaFile | null> {
  let file = cache.get(id)
  if (!file) {
    file = run<Blob | undefined>('readonly', (s) => s.get(id)).then((b) =>
      b ? { url: URL.createObjectURL(b), video: b.type.startsWith('video/') } : null,
    )
    cache.set(id, file)
  }
  return file
}

function forget(id: string) {
  void cache.get(id)?.then((f) => f && URL.revokeObjectURL(f.url))
  cache.delete(id)
}

/** Saves a photo or video and returns its id. */
export async function addMedia(file: File): Promise<string> {
  const isImage = file.type.startsWith('image/')
  if (!isImage && !file.type.startsWith('video/')) throw new Error('Choose a photo or video.')
  const blob = isImage ? await shrinkImage(file) : file
  const id = crypto.randomUUID()
  try {
    await run('readwrite', (s) => {
      s.put(blob, id)
    })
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
  await run('readwrite', (s) => {
    s.delete(id)
  })
  forget(id)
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
  const out: Record<string, string> = {}
  for (const id of ids) {
    const b = await run<Blob | undefined>('readonly', (s) => s.get(id))
    if (b) out[id] = await toDataUrl(b)
  }
  return out
}

/** Replaces every stored file with the ones from a backup. */
export async function replaceAllMedia(media: Record<string, string>) {
  const blobs = await Promise.all(
    Object.entries(media).map(async ([id, url]) => [id, await (await fetch(url)).blob()] as const),
  )
  await run('readwrite', (s) => {
    s.clear()
    for (const [id, b] of blobs) s.put(b, id)
  })
  for (const id of [...cache.keys()]) forget(id)
}
