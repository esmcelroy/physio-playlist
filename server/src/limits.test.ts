import { afterAll, beforeAll, expect, it } from 'vitest'
import { createAdaptorServer } from '@hono/node-server'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from './app.ts'
import { openDb, type Db } from './db.ts'
import { openMediaStore } from './media.ts'
import { routines, stretches } from './schema.ts'
import { MAX_API_JSON_BYTES, MAX_ROUTINES, MAX_STRETCHES } from '../../src/lib/limits.ts'
import { MAX_CATALOGUE_MEDIA_BYTES } from '../../src/lib/types.ts'

let db: Db
let close: () => Promise<void>
let app: ReturnType<typeof createApp>
const fields = { name: 'Bounded stretch', position: 'sitting' as const, equipment: [], bodyAreas: [], sided: false, defaultReps: 2, defaultHoldSec: 17 }
const request = (method: string, path: string, as: string, body?: unknown) => app.request('/api' + path, {
  method, headers: { 'Remote-Email': as, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
})
const owner = async (email: string) => {
  const res = await request('GET', '/me', email)
  return (await res.json() as { user: { id: string } }).user.id
}
beforeAll(async () => {
  ;({ db, close } = await openDb({}))
  app = createApp(db, { authMode: 'trusted-proxy', catalogueEditors: ['quota@example.test'] })
})
afterAll(() => close())

it('rejects oversized JSON before parsing even when excess fields would otherwise be ignored', async () => {
  expect((await request('PUT', `/stretches/${crypto.randomUUID()}`, 'bytes@example.test', { ...fields, padding: 'x'.repeat(MAX_API_JSON_BYTES) })).status).toBe(413)
  const broken = await app.request(`/api/stretches/${crypto.randomUUID()}`, { method: 'PUT', headers: { 'Remote-Email': 'bytes@example.test' }, body: '{' + 'x'.repeat(MAX_API_JSON_BYTES) })
  expect(broken.status).toBe(413)
})

it('keeps pooled HTTP clients usable after JSON, auth and media size rejections', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'physio-http-limits-'))
  const served = createApp(db, { authMode: 'trusted-proxy', catalogueEditors: ['quota@example.test'], media: await openMediaStore(directory) })
  const server = createAdaptorServer({ fetch: served.fetch })
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
    for (const [path, method, size, chunked] of [
      [`/stretches/${crypto.randomUUID()}`, 'PUT', MAX_API_JSON_BYTES + 1, false],
      [`/stretches/${crypto.randomUUID()}`, 'PUT', MAX_API_JSON_BYTES + 1, true],
      ['/auth/sign-up/email', 'POST', 16 * 1024 + 1, false],
      [`/stretches/common/${crypto.randomUUID()}/media`, 'PUT', MAX_CATALOGUE_MEDIA_BYTES + 1, false],
    ] as const) {
      // Exercise two real pooled sockets, including the rejected upload's socket.
      const warm = await Promise.all([fetch(`${base}/health`), fetch(`${base}/health`)])
      await Promise.all(warm.map((response) => response.text()))
      const body = chunked ? new ReadableStream({ start(c) { c.enqueue(new Uint8Array(size)); c.close() } }) : 'x'.repeat(size)
      const rejected = await fetch(base + path, {
        method, headers: { 'Remote-Email': 'quota@example.test' }, body, ...(chunked ? { duplex: 'half' } : {}),
      })
      expect(rejected.status).toBe(413)
      await rejected.text()
      for (let i = 0; i < 4; i++) {
        const health = await fetch(`${base}/health`)
        expect(health.status).toBe(200)
        expect(await health.json()).toEqual({ ok: true })
      }
    }
    const saved = await fetch(`${base}/stretches/${crypto.randomUUID()}`, {
      method: 'PUT', headers: { 'Remote-Email': 'transport@example.test', 'Content-Type': 'application/json' }, body: JSON.stringify(fields),
    })
    expect(saved.status).toBe(200)
    expect(await saved.json()).toMatchObject({ name: fields.name, defaultHoldSec: 17 })
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    await rm(directory, { recursive: true, force: true })
  }
})

it('bounds the combined personal/common library, allows edits at quota and serializes concurrent growth', async () => {
  const email = 'quota@example.test'
  const userId = await owner(email)
  const seeded = Array.from({ length: MAX_STRETCHES - 1 }, () => ({ id: crypto.randomUUID(), ownerId: userId, ...fields }))
  await db.insert(stretches).values(seeded)
  const a = crypto.randomUUID(), b = crypto.randomUUID()
  const responses = await Promise.all([request('PUT', `/stretches/${a}`, email, fields), request('PUT', `/stretches/${b}`, email, fields)])
  expect(responses.map((r) => r.status).sort()).toEqual([200, 422])
  const current = responses[0]!.status === 200 ? a : b
  expect((await request('PUT', `/stretches/${current}`, email, { ...fields, name: 'Edited at quota' })).status).toBe(200)
  const commonId = crypto.randomUUID()
  expect((await request('PUT', `/stretches/common/${commonId}`, email, fields)).status).toBe(200)
  expect((await request('PUT', `/library/${commonId}`, email, {})).status).toBe(422)
  await request('DELETE', `/stretches/${current}`, email)
  expect((await request('PUT', `/library/${commonId}`, email, {})).status).toBe(200)
  expect((await request('PUT', `/stretches/${crypto.randomUUID()}`, email, fields)).status).toBe(422)
  expect((await (await request('GET', '/library', email)).json() as unknown[])).toHaveLength(MAX_STRETCHES)
})

it('bounds routine collections without preventing updates to existing routines', async () => {
  const email = 'routines-quota@example.test'
  const userId = await owner(email)
  const timing = { name: 'Routine', leadInSec: 0, setRestSec: 0, transitionSec: 0 }
  const seeded = Array.from({ length: MAX_ROUTINES }, () => ({ id: crypto.randomUUID(), ownerId: userId, ...timing }))
  await db.insert(routines).values(seeded)
  expect((await request('PUT', `/routines/${crypto.randomUUID()}`, email, { ...timing, items: [] })).status).toBe(422)
  expect((await request('PUT', `/routines/${seeded[0]!.id}`, email, { ...timing, name: 'Updated', items: [] })).status).toBe(200)
})

it('uses actual sidedness to bound aggregate playback work and duration on both sides of the boundary', async () => {
  const email = 'work@example.test'
  const plain = crypto.randomUUID(), sided = crypto.randomUUID()
  await request('PUT', `/stretches/${plain}`, email, fields)
  await request('PUT', `/stretches/${sided}`, email, { ...fields, sided: true })
  const routine = (stretchId: string, holdSec = 1, sets = 10, reps = 1000) => ({
    name: 'Bounded routine', leadInSec: 0, transitionSec: 0, setRestSec: 0,
    items: [{ id: crypto.randomUUID(), stretchId, sets, reps, holdSec, restSec: 0 }],
  })
  expect((await request('PUT', `/routines/${crypto.randomUUID()}`, email, routine(plain))).status).toBe(200)
  expect((await request('PUT', `/routines/${crypto.randomUUID()}`, email, routine(sided))).status).toBe(400)
  expect((await request('PUT', `/routines/${crypto.randomUUID()}`, email, routine(plain, 3600, 1, 24))).status).toBe(200)
  expect((await request('PUT', `/routines/${crypto.randomUUID()}`, email, routine(plain, 3600, 1, 25))).status).toBe(400)
})
