import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { createApp } from '../../server/src/app.ts'
import { openDb } from '../../server/src/db.ts'
import type { Db, Stretch } from './types'

let app: ReturnType<typeof createApp>
let close: () => Promise<void>
let identity: string
let client: typeof import('./account.svelte')
let library: typeof import('./db.svelte')
let media: typeof import('./media')
let sync: typeof import('./sync.svelte')

const privateStretch = (): Stretch => ({
  id: crypto.randomUUID(), name: 'Private unsynced exercise', position: 'lying', equipment: [], bodyAreas: [],
  sided: false, defaultReps: 2, defaultHoldSec: 17, notes: 'For account A only',
})
const backup = (stretch: Stretch): Db => ({ version: 1, stretches: [stretch], routines: [], settings: { announce: false } })

const apiFetch = async (path: string, init?: RequestInit) => {
  const headers = new Headers(init?.headers)
  headers.set('Remote-Email', identity)
  return app.request(path, { ...init, headers })
}
const serverLibrary = async () => (await apiFetch('/api/library')).json() as Promise<Stretch[]>

beforeAll(async () => {
  const opened = await openDb({})
  app = createApp(opened.db, { authMode: 'trusted-proxy' })
  close = opened.close
})
afterAll(() => close())
beforeEach(async () => {
  vi.resetModules()
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  })
  localStorage.setItem('physio-playlist', JSON.stringify(backup(privateStretch())))
  localStorage.setItem('physio-playlist-sync', JSON.stringify({ base: { stretches: {}, routines: {} } }))
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('confirm', () => { throw new Error('Unexpected merge prompt') })
  vi.stubGlobal('fetch', vi.fn(apiFetch))
  identity = `${crypto.randomUUID()}@example.test`
  client = await import('./account.svelte')
  library = await import('./db.svelte')
  media = await import('./media')
  sync = await import('./sync.svelte')
})
afterEach(() => {
  client.lockAccount()
  vi.unstubAllGlobals()
})

it('does not load or upload the ownerless legacy library before or after resolving an account', async () => {
  const legacy = localStorage.getItem('physio-playlist')
  expect(library.db.stretches).toEqual([])
  expect(client.account.user).toBeNull()
  await sync.syncNow()
  expect((await serverLibrary()).some((s) => s.name === 'Private unsynced exercise')).toBe(false)
  expect(localStorage.getItem('physio-playlist')).toBe(legacy)
})

it('keeps unsynced edits and sync bases with A when the same browser signs in as B', async () => {
  const a = identity
  await client.resolveAccount()
  const aId = client.account.user!.id
  const stretch = privateStretch()
  Object.assign(library.db, backup(stretch))
  const aBase = JSON.stringify({ base: { stretches: {}, routines: {} }, lastSynced: 123 })
  localStorage.setItem(`physio-playlist-sync:${aId}`, aBase)
  identity = `${crypto.randomUUID()}@example.test`
  await sync.syncNow()
  expect(client.account.user!.id).not.toBe(aId)
  expect(library.db.stretches.some((s) => s.id === stretch.id)).toBe(false)
  expect((await serverLibrary()).some((s) => s.id === stretch.id)).toBe(false)
  expect(localStorage.getItem(`physio-playlist-sync:${aId}`)).toBe(aBase)
  identity = a
  await client.resolveAccount()
  expect(library.db).toEqual(backup(stretch))
  await sync.syncNow()
  expect(await serverLibrary()).toEqual([expect.objectContaining({ id: stretch.id, notes: stretch.notes })])
})

it('preserves an invalid device copy, pauses sync, and reloads server data without propagating deletions', async () => {
  await client.resolveAccount()
  const id = client.account.user!.id
  const stretch = privateStretch()
  Object.assign(library.db, backup(stretch))
  await sync.syncNow()
  client.lockAccount()
  const broken = JSON.stringify({ ...backup(stretch), settings: { announce: 'invalid' } })
  localStorage.setItem(`physio-playlist:${id}`, broken)
  await client.resolveAccount()
  await sync.syncNow()
  library.saveLibrary()
  expect(localStorage.getItem(`physio-playlist:${id}`)).toBe(broken)
  expect(library.libraryAccount.invalid).toBe(true)
  expect((await serverLibrary()).map((s) => s.id)).toEqual([stretch.id])
  library.discardInvalidLibrary()
  await sync.syncNow()
  expect(library.libraryAccount.invalid).toBe(false)
  expect(library.db.stretches.map((s) => s.id)).toEqual([stretch.id])
  expect((await serverLibrary()).map((s) => s.id)).toEqual([stretch.id])
})

it('discards an outstanding sync result when another account opens', async () => {
  await client.resolveAccount()
  Object.assign(library.db, backup(privateStretch()))
  let release!: () => void
  let reached!: () => void
  const blocked = new Promise<void>((resolve) => { reached = resolve })
  const wait = new Promise<void>((resolve) => { release = resolve })
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    const response = await apiFetch(path, init)
    if (path === '/api/library') {
      reached()
      await wait
    }
    return response
  })
  const pending = sync.syncNow()
  await blocked
  identity = `${crypto.randomUUID()}@example.test`
  await client.resolveAccount()
  const bId = client.account.user!.id
  const bLibrary = JSON.stringify(library.db)
  release()
  await pending
  expect(JSON.stringify(library.db)).toBe(bLibrary)
  expect(localStorage.getItem(`physio-playlist-sync:${bId}`)).toBeNull()
  expect(await serverLibrary()).toEqual([])
})

it('rejects a write if the server login changed after identity was resolved', async () => {
  await client.resolveAccount()
  const request = client.accountRequest()
  identity = `${crypto.randomUUID()}@example.test`
  const stretch = privateStretch()
  await expect(request(`/api/stretches/${stretch.id}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(stretch),
  })).rejects.toThrow('Sign in again')
  expect(await serverLibrary()).toEqual([])
  expect(client.account.status).toBe('signed-out')
  expect(library.db.stretches).toEqual([])
})

it('requires an explicit offline unlock and never allows offline requests or unlock after a 401', async () => {
  await client.resolveAccount()
  const stretch = privateStretch()
  Object.assign(library.db, backup(stretch))
  client.lockAccount()
  vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Offline')))
  await client.resolveAccount()
  expect(client.account.status).toBe('unavailable')
  expect(library.db.stretches).toEqual([])
  client.unlockOffline()
  expect(library.db).toEqual(backup(stretch))
  await expect(client.accountRequest()('/api/library')).rejects.toThrow('not online')
  client.lockAccount()
  vi.stubGlobal('fetch', () => Promise.resolve(new Response(null, { status: 401 })))
  await client.resolveAccount()
  client.unlockOffline()
  expect(client.account.user).toBeNull()
  expect(library.db.stretches).toEqual([])
})

it('isolates media and its URL cache even when two accounts use the same media ID', async () => {
  const a = identity
  await client.resolveAccount()
  const aVideo = Uint8Array.from('\x1a\x45\xdf\xa3\x87\x42\x82\x84webmaccount A', (c) => c.charCodeAt(0))
  const id = await media.addMedia(new File([aVideo], 'a.webm', { type: 'video/webm' }))
  const aFile = await media.loadMedia(id)
  expect((await (await originalFetch(aFile!.url)).text()).endsWith('account A')).toBe(true)
  identity = `${crypto.randomUUID()}@example.test`
  await client.resolveAccount()
  expect(await media.loadMedia(id)).toBeNull()
  const bVideo = '\x1a\x45\xdf\xa3\x87\x42\x82\x84webmaccount B'
  await media.replaceAllMedia({ [id]: `data:video/webm;base64,${btoa(bVideo)}` })
  const bFile = await media.loadMedia(id)
  expect((await (await originalFetch(bFile!.url)).text()).endsWith('account B')).toBe(true)
  identity = a
  await client.resolveAccount()
  const restored = await media.loadMedia(id)
  expect((await (await originalFetch(restored!.url)).text()).endsWith('account A')).toBe(true)
})

it('does not unlock a library from an identity response that arrives after locking', async () => {
  let release!: (response: Response) => void
  vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => { release = resolve }))
  const pending = client.resolveAccount()
  client.lockAccount()
  release(Response.json({ user: { id: crypto.randomUUID(), email: identity, name: '' } }))
  await pending
  vi.stubGlobal('fetch', apiFetch)
  await sync.syncNow()
  expect(client.account.status).toBe('locked')
  expect(client.account.user).toBeNull()
  expect(library.db.stretches).toEqual([])
})

it('retains shared media for offline use without sharing its cache across accounts', async () => {
  const a = identity
  await client.resolveAccount()
  const key = `${crypto.randomUUID()}.png`
  const online = async () => new Response(new Blob(['downloaded common image'], { type: 'image/png' }))
  const downloaded = await media.loadCatalogueMedia(key, online)
  expect(await (await originalFetch(downloaded!.url)).text()).toBe('downloaded common image')
  client.lockAccount()
  await client.resolveAccount()
  const offline = async () => { throw new Error('No network') }
  const reopened = await media.loadCatalogueMedia(key, offline)
  expect(await (await originalFetch(reopened!.url)).text()).toBe('downloaded common image')
  identity = `${crypto.randomUUID()}@example.test`
  await client.resolveAccount()
  await expect(media.loadCatalogueMedia(key, offline)).rejects.toThrow('No network')
  identity = a
  await client.resolveAccount()
  expect(await media.loadCatalogueMedia(key, offline)).not.toBeNull()
})

it('invalidates a shared-media download when its account changes before the response arrives', async () => {
  await client.resolveAccount()
  const key = `${crypto.randomUUID()}.png`
  let release!: () => void
  let reached!: () => void
  const blocked = new Promise<void>((resolve) => { reached = resolve })
  const wait = new Promise<void>((resolve) => { release = resolve })
  const pending = media.loadCatalogueMedia(key, async () => {
    reached()
    await wait
    return new Response(new Blob(['old account download'], { type: 'image/png' }))
  })
  await blocked
  identity = `${crypto.randomUUID()}@example.test`
  await client.resolveAccount()
  release()
  expect(await pending).toBeNull()
  await expect(media.loadCatalogueMedia(key, async () => { throw new Error('Not cached here') })).rejects.toThrow('Not cached here')
})

const originalFetch = globalThis.fetch
