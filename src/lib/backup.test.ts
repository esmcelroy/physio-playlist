import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { decodeBackupMedia, MAX_BACKUP_BYTES, MAX_BACKUP_MEDIA_BYTES, parseBackup } from './backup'
import { MAX_ROUTINE_ITEMS, MAX_ROUTINES, MAX_STRETCHES } from './limits'
import type { Backup } from './types'

const png = '\x89PNG\r\n\x1a\n\0\0\0\rIHDR'
const webm = '\x1a\x45\xdf\xa3\x87\x42\x82\x84webm'
const dataUrl = (bytes = png, type = 'image/png') => `data:${type};base64,${btoa(bytes)}`
const fixture = (): Backup => {
  const id = crypto.randomUUID()
  return {
    version: 1,
    stretches: [{ id, name: 'Calf', position: 'standing', equipment: ['wall', 'band'], bodyAreas: ['ankle-foot'], sided: true, defaultReps: 2, defaultHoldSec: 20, notes: '', mediaId: crypto.randomUUID(), mediaKey: `${crypto.randomUUID()}.png`, common: true }],
    routines: [{ id: crypto.randomUUID(), name: 'Morning', leadInSec: 10, setRestSec: 30, transitionSec: 15, items: [{ id: crypto.randomUUID(), stretchId: id, sets: 1, reps: 2, holdSec: 20, restSec: 5 }] }],
    settings: { announce: false },
  }
}
const file = (data: unknown) => new File([JSON.stringify(data)], 'backup.json')

describe('backup validation', () => {
  it('round-trips own/shared media references, tags and settings without silently losing them', () => {
    const data = fixture()
    data.media = { [data.stretches[0]!.mediaId!]: dataUrl() }
    const restored = parseBackup(JSON.stringify(data))
    expect(restored).toEqual({ ...data, stretches: [{ ...data.stretches[0], equipment: ['band', 'wall'] }] })
  })

  it('upgrades legacy band and absent equipment/bodyAreas/settings', () => {
    const data: any = fixture()
    delete data.settings
    delete data.stretches[0].equipment
    delete data.stretches[0].bodyAreas
    data.stretches[0].band = true
    expect(parseBackup(JSON.stringify(data))).toMatchObject({ settings: { announce: true }, stretches: [{ equipment: ['band'], bodyAreas: [] }] })
    delete data.stretches[0].band
    expect(parseBackup(JSON.stringify(data)).stretches[0]!.equipment).toEqual([])
  })

  const invalid: [string, (d: any) => void][] = [
    ['version', (d) => { d.version = 2 }],
    ['null stretch', (d) => { d.stretches[0] = null }],
    ['UUID', (d) => { d.stretches[0].id = 'bad' }],
    ['name type', (d) => { d.stretches[0].name = 42 }],
    ['empty name', (d) => { d.stretches[0].name = '  ' }],
    ['long name', (d) => { d.stretches[0].name = 'x'.repeat(201) }],
    ['position', (d) => { d.stretches[0].position = 'running' }],
    ['equipment type', (d) => { d.stretches[0].equipment = 'band' }],
    ['unknown equipment', (d) => { d.stretches[0].equipment = ['machine'] }],
    ['duplicate tags', (d) => { d.stretches[0].bodyAreas = ['neck', 'neck'] }],
    ['unknown body area', (d) => { d.stretches[0].bodyAreas = ['elbow'] }],
    ['legacy band type', (d) => { d.stretches[0].band = 1 }],
    ['sided', (d) => { d.stretches[0].sided = 'true' }],
    ['common', (d) => { d.stretches[0].common = 1 }],
    ['reps minimum', (d) => { d.stretches[0].defaultReps = 0 }],
    ['reps maximum', (d) => { d.stretches[0].defaultReps = 1001 }],
    ['hold fraction', (d) => { d.stretches[0].defaultHoldSec = 1.5 }],
    ['hold maximum', (d) => { d.stretches[0].defaultHoldSec = 3601 }],
    ['non-finite', (d) => { d.stretches[0].defaultReps = Infinity }],
    ['notes', (d) => { d.stretches[0].notes = 'x'.repeat(5001) }],
    ['mediaId', (d) => { d.stretches[0].mediaId = '../private' }],
    ['mediaKey', (d) => { d.stretches[0].mediaKey = 'https://evil.test/image.png' }],
    ['settings', (d) => { d.settings = { announce: 'yes' } }],
    ['null settings', (d) => { d.settings = null }],
    ['duplicate stretches', (d) => { d.stretches.push(d.stretches[0]) }],
    ['duplicate routines', (d) => { d.routines.push(d.routines[0]) }],
    ['duplicate items', (d) => { d.routines[0].items.push(d.routines[0].items[0]) }],
    ['missing stretch reference', (d) => { d.routines[0].items[0].stretchId = crypto.randomUUID() }],
    ['routine timing', (d) => { d.routines[0].leadInSec = -1 }],
    ['sets', (d) => { d.routines[0].items[0].sets = 101 }],
    ['item reps', (d) => { d.routines[0].items[0].reps = 0 }],
    ['item hold', (d) => { d.routines[0].items[0].holdSec = 3601 }],
    ['item rest', (d) => { d.routines[0].items[0].restSec = -1 }],
    ['media type', (d) => { d.media = [] }],
    ['unreferenced media', (d) => { d.media = { [crypto.randomUUID()]: dataUrl() } }],
    ['media value', (d) => { d.media = { [d.stretches[0].mediaId]: 7 } }],
  ]
  it.each(invalid)('rejects invalid %s', (_, mutate) => {
    const data = fixture()
    mutate(data)
    expect(() => parseBackup(JSON.stringify(data))).toThrow()
  })

  it('keeps identifiers in their documented table and per-routine namespaces', () => {
    const data = fixture()
    data.routines[0]!.id = data.stretches[0]!.id
    data.routines.push({ ...data.routines[0]!, id: crypto.randomUUID(), items: [...data.routines[0]!.items] })
    expect(parseBackup(JSON.stringify(data)).routines).toHaveLength(2)
  })

  it('enforces shared entity/item limits', () => {
    for (const [field, max] of [['stretches', MAX_STRETCHES], ['routines', MAX_ROUTINES]] as const) {
      const data = fixture()
      data[field] = Array.from({ length: max + 1 }, () => ({ ...data[field][0]!, id: crypto.randomUUID() })) as never
      expect(() => parseBackup(JSON.stringify(data))).toThrow()
    }
    const data = fixture()
    data.routines[0]!.items = Array.from({ length: MAX_ROUTINE_ITEMS + 1 }, () => ({ ...data.routines[0]!.items[0]!, id: crypto.randomUUID() }))
    expect(() => parseBackup(JSON.stringify(data))).toThrow()
  })

  it('rejects expansion above 10,000 steps or 24h without building a timeline', () => {
    const data = fixture()
    Object.assign(data.routines[0]!.items[0]!, { sets: 100, reps: 1000, holdSec: 1 })
    expect(() => parseBackup(JSON.stringify(data))).toThrow(/10,000/)
    Object.assign(data.routines[0]!.items[0]!, { sets: 1, reps: 25, holdSec: 3600, restSec: 0 })
    expect(() => parseBackup(JSON.stringify(data))).toThrow(/24 hours/)
  })

  it('accepts collection and playback-work boundaries inclusively', () => {
    const data = fixture()
    const stretch = data.stretches[0]!
    data.stretches = Array.from({ length: MAX_STRETCHES }, () => ({ ...stretch, id: crypto.randomUUID(), sided: false }))
    const routine = data.routines[0]!
    data.routines = Array.from({ length: MAX_ROUTINES }, () => ({ ...routine, id: crypto.randomUUID(), items: [] }))
    const item = { ...routine.items[0]!, stretchId: data.stretches[0]!.id, reps: 1, holdSec: 1 }
    data.routines[0]!.items = Array.from({ length: MAX_ROUTINE_ITEMS }, () => ({ ...item, id: crypto.randomUUID() }))
    expect(parseBackup(JSON.stringify(data)).stretches).toHaveLength(MAX_STRETCHES)
    Object.assign(data.routines[0]!, { leadInSec: 0, setRestSec: 0, transitionSec: 0, items: [{ ...item, sets: 10, reps: 1000, holdSec: 1, restSec: 0 }] })
    expect(() => parseBackup(JSON.stringify(data))).not.toThrow()
    Object.assign(data.routines[0]!.items[0]!, { sets: 24, reps: 1, holdSec: 3600 })
    expect(() => parseBackup(JSON.stringify(data))).not.toThrow()
  })

  it('bounds text before parsing', () => {
    expect(() => parseBackup(' '.repeat(MAX_BACKUP_BYTES + 1))).toThrow(/160 MiB/)
    expect(() => parseBackup('€'.repeat(Math.floor(MAX_BACKUP_BYTES / 3) + 1))).toThrow(/160 MiB/)
  })

  it.each([
    ['image/jpeg', '\xff\xd8\xff' + 'jpeg payload'], ['image/png', png],
    ['image/webp', 'RIFF\x04\0\0\0WEBP'], ['video/mp4', '\0\0\0\x18ftypisom'], ['video/webm', webm],
  ])('decodes supported %s locally', async (type, binary) => {
    const fetch = vi.fn(() => { throw new Error('No network') })
    vi.stubGlobal('fetch', fetch)
    try {
      const id = crypto.randomUUID()
      const blobs = decodeBackupMedia({ [id]: dataUrl(binary, type) })
      expect(new Uint8Array(await blobs.get(id)!.arrayBuffer())).toEqual(Uint8Array.from(binary, (c) => c.charCodeAt(0)))
      expect(blobs.get(id)!.type).toBe(type)
      expect(fetch).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })

  it.each([
    'https://evil.test/private', 'http://localhost/private', 'file:///secret', 'blob:private',
    'data:image/svg+xml;base64,PHN2Zy8+', dataUrl('<html>bad</html>'), dataUrl('<svg>bad</svg>'),
    dataUrl(png, 'video/mp4'), 'data:image/png;base64,AAAA!!!!', 'data:image/png,hello',
    dataUrl('\x1a\x45\xdf\xa3not a webm', 'video/webm'),
  ])('rejects unsafe/invalid media %s', (url) => {
    expect(() => decodeBackupMedia({ [crypto.randomUUID()]: url })).toThrow()
  })

  it('rejects decoded per-file and aggregate excess before decoding', () => {
    const size = MAX_BACKUP_MEDIA_BYTES
    const encoded = 'A'.repeat(Math.ceil(size / 3) * 4)
    expect(() => decodeBackupMedia({ [crypto.randomUUID()]: `data:image/png;base64,${encoded}` })).toThrow(/25 MiB/)
    const justUnder = `data:image/png;base64,${encoded.slice(0, -4)}`
    expect(() => decodeBackupMedia(Object.fromEntries(Array.from({ length: 5 }, () => [crypto.randomUUID(), justUnder])))).toThrow(/100 MiB/)
  })
})

describe('Settings import storage/state contract (real IndexedDB)', () => {
  let library: typeof import('./db.svelte')
  let media: typeof import('./media')
  let values: Map<string, string>
  const a = crypto.randomUUID()
  const b = crypto.randomUUID()
  const nativeFetch = globalThis.fetch
  const activate = (id: string | null) => {
    media.setMediaAccount(id)
    library.openLibrary(id)
  }
  const mediaText = async (id: string) => {
    const result = await media.loadMedia(id)
    return result ? String.fromCharCode(...new Uint8Array(await (await nativeFetch(result.url)).arrayBuffer())) : null
  }
  const installOld = async () => {
    const old = parseBackup(JSON.stringify(fixture()))
    const id = old.stretches[0]!.mediaId!
    await media.replaceAllMedia({ [id]: dataUrl(webm, 'video/webm') })
    Object.assign(library.db, old)
    library.saveLibrary()
    return { old: JSON.parse(JSON.stringify(library.db)), id, saved: values.get(`physio-playlist:${a}`) }
  }
  beforeEach(async () => {
    vi.resetModules()
    values = new Map()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    })
    vi.stubGlobal('indexedDB', new IDBFactory())
    library = await import('./db.svelte')
    media = await import('./media')
    activate(a)
  })
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it('restores new library/media durably, deletes old personal media and retains shared offline media', async () => {
    const { id } = await installOld()
    const next = fixture()
    next.media = { [next.stretches[0]!.mediaId!]: dataUrl() }
    const shared = next.stretches[0]!.mediaKey!
    await media.loadCatalogueMedia(shared, async () => new Response(new Blob([png], { type: 'image/png' })))
    vi.stubGlobal('fetch', () => { throw new Error('Import must not fetch') })
    await library.importBackup(file(next), () => true)
    const restoredId = library.db.stretches[0]!.mediaId!
    expect(restoredId).not.toBe(next.stretches[0]!.mediaId)
    expect(await mediaText(restoredId)).toBe(png)
    expect(await mediaText(id)).toBeNull()
    expect(library.db.settings).toEqual({ announce: false })
    expect(library.db.stretches[0]).toMatchObject({ equipment: ['band', 'wall'], bodyAreas: ['ankle-foot'], mediaKey: shared, common: true })
    const saved = JSON.parse(JSON.stringify(library.db))
    activate(null)
    activate(a)
    expect(library.db).toEqual(saved)
    expect(await mediaText(restoredId)).not.toBeNull()
    expect(await media.loadCatalogueMedia(shared, async () => { throw new Error('Offline') })).not.toBeNull()
  })

  it('preserves old library/media on cancellation, validation failure and localStorage quota failure', async () => {
    const { old, id, saved } = await installOld()
    const next = fixture()
    next.media = { [next.stretches[0]!.mediaId!]: dataUrl() }
    expect(await library.importBackup(file(next), () => false)).toBeNull()
    await expect(library.importBackup(file({ ...next, settings: { announce: 'bad' } }), () => true)).rejects.toThrow()
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError') })
    await expect(library.importBackup(file(next), () => true)).rejects.toThrow('Full')
    expect(library.db).toEqual(old)
    expect(values.get(`physio-playlist:${a}`)).toBe(saved)
    expect(await mediaText(id)).toBe(webm)
  })

  it('preserves the durable old library and blobs when valid metadata alone exceeds localStorage quota', async () => {
    const { old, id, saved } = await installOld()
    const next = fixture()
    const stretch = next.stretches[0]!
    next.stretches = Array.from({ length: MAX_STRETCHES }, (_, index) => ({
      ...stretch, id: index === 0 ? stretch.id : crypto.randomUUID(), notes: 'x'.repeat(5000),
    }))
    next.media = { [stretch.mediaId!]: dataUrl() }
    // This backup meets every import limit, but its metadata exceeds a 5 MiB
    // UTF-16 localStorage budget. Small writes (including reopening A) still work.
    const write = localStorage.setItem.bind(localStorage)
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (value.length * 2 > 5 * 1024 * 1024) throw new DOMException('Library quota exceeded', 'QuotaExceededError')
      write(key, value)
    })
    await expect(library.importBackup(file(next), () => true)).rejects.toThrow('Library quota exceeded')
    expect(library.db).toEqual(old)
    expect(values.get(`physio-playlist:${a}`)).toBe(saved)
    expect(await mediaText(id)).toBe(webm)
    activate(null)
    activate(a)
    expect(library.db).toEqual(old)
    expect(await mediaText(id)).toBe(webm)
  })

  it('rolls back an aborted IndexedDB staging transaction without touching old library/media', async () => {
    const { old, id, saved } = await installOld()
    const next = fixture()
    next.media = { [next.stretches[0]!.mediaId!]: dataUrl() }
    const original = IDBObjectStore.prototype.add
    vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<typeof original>) {
      const req = original.apply(this, args)
      req.addEventListener('success', () => this.transaction.abort())
      return req
    })
    await expect(library.importBackup(file(next), () => true)).rejects.toThrow(/aborted/)
    expect(library.db).toEqual(old)
    expect(values.get(`physio-playlist:${a}`)).toBe(saved)
    expect(await mediaText(id)).toBe(webm)
  })

  it('rolls back a synchronous media quota failure even after clear/put requests were queued', async () => {
    const { old, id, saved } = await installOld()
    const incoming = crypto.randomUUID()
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError') })
    await expect(media.replaceAllMedia({ [incoming]: dataUrl() })).rejects.toThrow('Full')
    expect(library.db).toEqual(old)
    expect(values.get(`physio-playlist:${a}`)).toBe(saved)
    expect(await mediaText(id)).toBe(webm)
    expect(await mediaText(incoming)).toBeNull()
  })

  it('aborts a pending direct media replacement when its account locks or changes', async () => {
    const { old, id } = await installOld()
    const incoming = crypto.randomUUID()
    const original = IDBObjectStore.prototype.put
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<typeof original>) {
      const req = original.apply(this, args)
      req.addEventListener('success', () => activate(b))
      return req
    })
    await expect(media.replaceAllMedia({ [incoming]: dataUrl() })).rejects.toThrow('Account changed')
    expect(await mediaText(incoming)).toBeNull()
    activate(a)
    expect(library.db).toEqual(old)
    expect(await mediaText(id)).toBe(webm)
    expect(await mediaText(incoming)).toBeNull()
  })

  it('does not silently attach an old blob when a backup omits its optional media payload', async () => {
    const { id } = await installOld()
    const next = fixture()
    next.stretches[0]!.mediaId = id
    await library.importBackup(file(next), () => true)
    const imported = library.db.stretches[0]!
    expect(imported.mediaId).not.toBe(id)
    expect(imported.mediaKey).toBe(next.stretches[0]!.mediaKey)
    expect(await mediaText(imported.mediaId!)).toBeNull()
    expect(await mediaText(id)).toBeNull()
  })

  it('never restores into an account opened during file reading, even after switching back', async () => {
    const { old, id } = await installOld()
    let release!: (json: string) => void
    const pending = library.importBackup({ size: 100, text: () => new Promise((resolve) => { release = resolve }) }, () => true)
    const rejected = expect(pending).rejects.toThrow('Account changed')
    activate(b)
    const bLibrary = JSON.parse(JSON.stringify(library.db))
    activate(a)
    release(JSON.stringify(fixture()))
    await rejected
    expect(library.db).toEqual(old)
    expect(await mediaText(id)).toBe(webm)
    activate(b)
    expect(library.db).toEqual(bLibrary)
    expect(await mediaText(id)).toBeNull()
  })

  it('checks ownership again after confirmation and during IndexedDB staging', async () => {
    const { old, id } = await installOld()
    await expect(library.importBackup(file(fixture()), () => { activate(b); return true })).rejects.toThrow('Account changed')
    activate(a)
    const next = fixture()
    next.media = { [next.stretches[0]!.mediaId!]: dataUrl() }
    const original = IDBObjectStore.prototype.add
    vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<typeof original>) {
      const req = original.apply(this, args)
      req.addEventListener('success', () => activate(b))
      return req
    })
    await expect(library.importBackup(file(next), () => true)).rejects.toThrow('Account changed')
    expect(await mediaText(id)).toBeNull()
    activate(a)
    expect(library.db).toEqual(old)
    expect(await mediaText(id)).toBe(webm)
  })

  it('rejects oversized files before reading and leaves the library and media intact', async () => {
    const { old, id } = await installOld()
    await expect(library.importBackup({ size: MAX_BACKUP_BYTES + 1, text: () => { throw new Error('Must not read') } }, () => true)).rejects.toThrow(/160 MiB/)
    expect(library.db).toEqual(old)
    expect(await mediaText(id)).toBe(webm)
  })

  it('leaves invalid device data untouched until a valid backup commits', async () => {
    activate(null)
    const raw = '{"version":1,"stretches":["invalid older data"]}'
    values.set(`physio-playlist:${a}`, raw)
    activate(a)
    await expect(library.importBackup(file({ version: 1 }), () => true)).rejects.toThrow()
    library.saveLibrary()
    expect(values.get(`physio-playlist:${a}`)).toBe(raw)
    expect(library.libraryAccount.invalid).toBe(true)
    const valid = fixture()
    await library.importBackup(file(valid), () => true)
    expect(library.libraryAccount.invalid).toBe(false)
    activate(null)
    activate(a)
    expect(library.db.stretches[0]!.id).toBe(valid.stretches[0]!.id)
  })

  it('keeps pristine seed detection and legacy local storage loading working', () => {
    expect(library.isPristineSeed()).toBe(true)
    library.db.stretches[0]!.name = 'Changed'
    expect(library.isPristineSeed()).toBe(false)
    activate(null)
    const legacy: any = fixture()
    delete legacy.settings
    delete legacy.stretches[0].equipment
    delete legacy.stretches[0].bodyAreas
    legacy.stretches[0].band = true
    values.set(`physio-playlist:${a}`, JSON.stringify(legacy))
    activate(a)
    expect(library.db.stretches[0]).toMatchObject({ equipment: ['band'], bodyAreas: [] })
    expect(library.db.settings.announce).toBe(true)
  })

  it('rejects unsupported personal media formats so exported backups always re-import', async () => {
    const pngBytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6V5kAAAAASUVORK5CYII='), (c) => c.charCodeAt(0))
    const ok = await media.addMedia(new File([pngBytes], 'stretch.png', { type: 'image/png' }))
    const loaded = await media.loadMedia(ok)
    expect(loaded).not.toBeNull()
    const base64 = Buffer.from(await (await fetch(loaded!.url)).arrayBuffer()).toString('base64')
    expect(decodeBackupMedia({ [ok]: `data:image/png;base64,${base64}` }).get(ok)?.type).toBe('image/png')

    const svg = new File(['<svg xmlns="http://www.w3.org/2000/svg"></svg>'], 'bad.svg', { type: 'image/svg+xml' })
    await expect(media.addMedia(svg)).rejects.toThrow(/JPEG, PNG, WebP, MP4 or WebM/)

    const gif = new File(['GIF89a0123456789'], 'bad.gif', { type: 'image/gif' })
    await expect(media.addMedia(gif)).rejects.toThrow(/JPEG, PNG, WebP, MP4 or WebM/)
  })

  it('surfaces a saveError instead of throwing when localStorage quota is exceeded', () => {
    const original = localStorage.setItem.bind(localStorage)
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    })
    expect(() => library.saveLibrary()).not.toThrow()
    expect(library.libraryAccount.saveError).toMatch(/device storage/i)
    vi.restoreAllMocks()
    localStorage.setItem = original
    library.saveLibrary()
    expect(library.libraryAccount.saveError).toBe('')
  })
})
