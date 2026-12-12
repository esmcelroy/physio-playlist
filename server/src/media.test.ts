import { afterAll, beforeAll, expect, it } from 'vitest'
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from './app.ts'
import { openDb, type Db } from './db.ts'
import { openMediaStore } from './media.ts'
import { MAX_CATALOGUE_MEDIA_BYTES } from '../../src/lib/types.ts'
import { syncOnce } from '../../src/lib/sync.ts'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6V5kAAAAASUVORK5CYII=', 'base64')
const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([20, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(12)])
const editor = 'media-editor@example.test'
const viewer = 'media-viewer@example.test'
let root: string
let app: ReturnType<typeof createApp>
let db: Db
let close: () => Promise<void>

const request = (method: string, path: string, as: string | null = viewer, body?: ArrayBuffer | string, headers: Record<string, string> = {}) =>
  app.request(`/api${path}`, { method, headers: { ...(as ? { 'Remote-Email': as } : {}), ...headers }, body })
const upload = (id: string, bytes = png, as: string | null = editor) =>
  request('PUT', `/stretches/common/${id}/media`, as, Uint8Array.from(bytes).buffer, { 'Content-Type': 'image/png' })
const createStretch = async () => {
  const id = crypto.randomUUID()
  expect((await request('PUT', `/stretches/common/${id}`, editor, JSON.stringify({
    name: 'Shared exercise', position: 'sitting', equipment: [], sided: false, defaultReps: 2, defaultHoldSec: 17, notes: '',
  }), { 'Content-Type': 'application/json' })).status).toBe(200)
  return id
}
const keyOf = async (res: Response) => {
  expect(res.status).toBe(200)
  return (await res.json() as { mediaKey: string }).mediaKey
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'physio-media-'))
  const opened = await openDb({ dataDir: join(root, 'db') })
  db = opened.db
  close = opened.close
  app = createApp(opened.db, { authMode: 'trusted-proxy', catalogueEditors: [editor], media: await openMediaStore(join(root, 'files')) })
}, 20000)
afterAll(async () => { await close(); await rm(root, { recursive: true, force: true }) })

it('allows editor uploads and authenticated viewing but rejects anonymous and non-editor changes', async () => {
  const id = await createStretch()
  expect((await upload(id, png, null)).status).toBe(401)
  expect((await upload(id, png, viewer)).status).toBe(403)
  const key = await keyOf(await upload(id))
  const response = await request('GET', `/media/${key}`)
  expect(response.status).toBe(200)
  expect(Buffer.from(await response.arrayBuffer())).toEqual(png)
  expect(response.headers.get('Content-Type')).toBe('image/png')
  expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff')
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect((await request('GET', `/media/${key}`, null)).status).toBe(401)
  expect((await request('DELETE', `/stretches/common/${id}/media`)).status).toBe(403)
  const catalogue = await (await request('GET', '/stretches/common')).json() as { id: string; mediaKey: string }[]
  expect(catalogue.find((s) => s.id === id)?.mediaKey).toBe(key)
})

it('serves exact ranges, suffixes and HEAD for video seeking and rejects invalid ranges', async () => {
  const key = await keyOf(await upload(await createStretch()))
  const partial = await request('GET', `/media/${key}`, viewer, undefined, { Range: 'bytes=5-12' })
  expect(partial.status).toBe(206)
  expect(partial.headers.get('Content-Range')).toBe(`bytes 5-12/${png.length}`)
  expect(Buffer.from(await partial.arrayBuffer())).toEqual(png.subarray(5, 13))
  const suffix = await request('GET', `/media/${key}`, viewer, undefined, { Range: 'bytes=-7' })
  expect(Buffer.from(await suffix.arrayBuffer())).toEqual(png.subarray(-7))
  const tail = await request('GET', `/media/${key}`, viewer, undefined, { Range: 'bytes=17-' })
  expect(Buffer.from(await tail.arrayBuffer())).toEqual(png.subarray(17))
  const head = await request('HEAD', `/media/${key}`)
  expect(head.headers.get('Content-Length')).toBe(String(png.length))
  expect(await head.text()).toBe('')
  for (const range of [`bytes=${png.length}-`, 'bytes=12-5', 'bytes=0-1,4-5', 'bytes=-0', 'bytes=-', 'nonsense']) {
    const invalid = await request('GET', `/media/${key}`, viewer, undefined, { Range: range })
    expect(invalid.status, range).toBe(416)
    expect(invalid.headers.get('Content-Range')).toBe(`bytes */${png.length}`)
  }
})

it('preserves catalogue metadata when storage is disabled and never attaches catalogue media to a personal stretch', async () => {
  const id = await createStretch()
  const key = await keyOf(await upload(id))
  const disabled = createApp(db, { authMode: 'trusted-proxy', catalogueEditors: [editor] })
  const headers = { 'Remote-Email': editor }
  expect((await disabled.request(`/api/stretches/common/${id}/media`, { method: 'PUT', headers, body: Uint8Array.from(png).buffer })).status).toBe(503)
  expect((await disabled.request(`/api/stretches/common/${id}/media`, { method: 'DELETE', headers })).status).toBe(503)
  expect((await disabled.request(`/api/media/${key}`, { headers })).status).toBe(503)
  expect(await (await disabled.request('/api/me', { headers })).json()).toMatchObject({ mediaStorage: false })
  expect((await request('GET', `/media/${key}`)).status).toBe(200)
  const personal = crypto.randomUUID()
  await request('PUT', `/stretches/${personal}`, viewer, JSON.stringify({
    name: 'Private exercise', position: 'lying', equipment: [], sided: false, defaultReps: 2, defaultHoldSec: 17,
  }), { 'Content-Type': 'application/json' })
  expect((await upload(personal)).status).toBe(404)
})

it('checks bytes rather than filenames or MIME declarations and leaves no files for rejected uploads', async () => {
  const id = await createStretch()
  const before = await readdir(join(root, 'files'))
  expect((await upload(id, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))).status).toBe(415)
  expect((await upload(id, Buffer.alloc(0))).status).toBe(415)
  expect((await upload(id, Buffer.alloc(MAX_CATALOGUE_MEDIA_BYTES + 1))).status).toBe(413)
  expect((await upload(crypto.randomUUID())).status).toBe(404)
  expect(await readdir(join(root, 'files'))).toEqual(before)
  const key = await keyOf(await upload(id, webp))
  expect(key.endsWith('.webp')).toBe(true)
  expect((await request('GET', `/media/${key}`)).headers.get('Content-Type')).toBe('image/webp')
  expect((await request('GET', '/media/%2e%2e%2fsecret')).status).toBe(404)
  const maximum = Buffer.alloc(MAX_CATALOGUE_MEDIA_BYTES)
  png.copy(maximum)
  const maximumKey = await keyOf(await upload(id, maximum))
  expect((await request('HEAD', `/media/${maximumKey}`)).headers.get('Content-Length')).toBe(String(MAX_CATALOGUE_MEDIA_BYTES))
  await request('DELETE', `/stretches/common/${id}/media`, editor)
})

it('keeps only the committed revision after concurrent replacements', async () => {
  const id = await createStretch()
  const original = await keyOf(await upload(id))
  const keys = await Promise.all([upload(id, png), upload(id, webp)]).then((responses) => Promise.all(responses.map(keyOf)))
  const catalogue = await (await request('GET', '/stretches/common')).json() as { id: string; mediaKey: string }[]
  const current = catalogue.find((s) => s.id === id)!.mediaKey
  expect(keys).toContain(current)
  expect((await request('GET', `/media/${current}`)).status).toBe(200)
  const files = await readdir(join(root, 'files'))
  expect(files).not.toContain(original)
  expect(keys.filter((key) => files.includes(key))).toEqual([current])
})

it('retains the live file if the database commits but its acknowledgement is lost', async () => {
  const id = await createStretch()
  const interrupted = Object.create(db) as Db
  interrupted.transaction = async (fn, config) => {
    await db.transaction(fn, config)
    throw new Error('Simulated lost commit acknowledgement')
  }
  const uncertain = createApp(interrupted, { authMode: 'trusted-proxy', catalogueEditors: [editor], media: await openMediaStore(join(root, 'files')) })
  const uploadResponse = await uncertain.request(`/api/stretches/common/${id}/media`, {
    method: 'PUT', headers: { 'Remote-Email': editor }, body: Uint8Array.from(png).buffer,
  })
  expect(uploadResponse.status).toBe(500)
  const catalogue = await (await request('GET', '/stretches/common')).json() as { id: string; mediaKey: string }[]
  const current = catalogue.find((s) => s.id === id)!.mediaKey
  const media = await request('GET', `/media/${current}`)
  expect(media.status).toBe(200)
  expect(Buffer.from(await media.arrayBuffer())).toEqual(png)
})

it('replaces revisions without letting metadata writes erase media, and removes files when detached or deleted', async () => {
  const id = await createStretch()
  const first = await keyOf(await upload(id))
  const second = await keyOf(await upload(id, webp))
  expect(second).not.toBe(first)
  expect((await request('GET', `/media/${first}`)).status).toBe(404)
  expect(await readdir(join(root, 'files'))).not.toContain(first)
  expect((await request('PUT', `/stretches/common/${id}`, editor, JSON.stringify({
    name: 'Renamed exercise', position: 'lying', band: false, sided: true, defaultReps: 3, defaultHoldSec: 23,
  }), { 'Content-Type': 'application/json' })).status).toBe(200)
  expect((await request('GET', `/media/${second}`)).status).toBe(200)
  expect((await request('DELETE', `/stretches/common/${id}/media`, editor)).status).toBe(204)
  expect((await request('GET', `/media/${second}`)).status).toBe(404)
  expect(await readdir(join(root, 'files'))).not.toContain(second)
  const third = await keyOf(await upload(id))
  expect((await request('DELETE', `/stretches/common/${id}`, editor)).status).toBe(204)
  expect((await request('GET', `/media/${third}`)).status).toBe(404)
  expect(await readdir(join(root, 'files'))).not.toContain(third)
})

it('syncs catalogue revisions while preserving personal overrides, and clears a removed shared revision', async () => {
  const id = await createStretch()
  const first = await keyOf(await upload(id))
  await request('PUT', `/library/${id}`, viewer, '{}', { 'Content-Type': 'application/json' })
  const transport = async (path: string, init: RequestInit) => app.request(path, { ...init, headers: { ...init.headers, 'Remote-Email': viewer } })
  const original = await syncOnce({ stretches: [], routines: [] }, null, transport)
  const local = original.local.stretches.find((s) => s.id === id)!
  expect(local.mediaKey).toBe(first)
  local.mediaId = 'personal-device-photo'
  local.defaultHoldSec = 29
  const second = await keyOf(await upload(id, webp))
  const changed = await syncOnce(original.local, original.base, transport)
  expect(changed.local.stretches.find((s) => s.id === id)).toMatchObject({ mediaKey: second, mediaId: 'personal-device-photo', defaultHoldSec: 29 })
  await request('DELETE', `/stretches/common/${id}/media`, editor)
  const removed = await syncOnce(changed.local, changed.base, transport)
  expect(removed.local.stretches.find((s) => s.id === id)?.mediaKey).toBeUndefined()
  expect(removed.local.stretches.find((s) => s.id === id)?.mediaId).toBe('personal-device-photo')
})

it('restores media with its database snapshot and retains uploaded bytes across a service restart', async () => {
  const id = await createStretch()
  const key = await keyOf(await upload(id))
  await close()
  await cp(join(root, 'db'), join(root, 'restored-db'), { recursive: true })
  await cp(join(root, 'files'), join(root, 'restored-files'), { recursive: true })
  const reopened = await openDb({ dataDir: join(root, 'db') })
  db = reopened.db
  close = reopened.close
  app = createApp(reopened.db, { authMode: 'trusted-proxy', catalogueEditors: [editor], media: await openMediaStore(join(root, 'files')) })
  expect(Buffer.from(await (await request('GET', `/media/${key}`)).arrayBuffer())).toEqual(png)
  const restored = await openDb({ dataDir: join(root, 'restored-db') })
  try {
    const recovered = createApp(restored.db, { authMode: 'trusted-proxy', media: await openMediaStore(join(root, 'restored-files')) })
    const bytes = await recovered.request(`/api/media/${key}`, { headers: { 'Remote-Email': viewer } })
    expect(bytes.status).toBe(200)
    expect(Buffer.from(await bytes.arrayBuffer())).toEqual(png)
  } finally { await restored.close() }
}, 20000)

it('rejects uploads to a missing common stretch without writing to the media store', async () => {
  const before = await readdir(join(root, 'files'))
  expect((await upload(crypto.randomUUID())).status).toBe(404)
  expect(await readdir(join(root, 'files'))).toEqual(before)
})
