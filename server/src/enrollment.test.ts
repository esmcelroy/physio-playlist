import { afterAll, beforeAll, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { createApp } from './app.ts'
import { createAuth } from './auth.ts'
import { authConfig } from './config.ts'
import { openDb, type Db } from './db.ts'
import { authAccounts, careLinks, clinicMembers, clinics } from './schema.ts'

const origin = 'https://physio.example.test'
const password = 'Enrollment-passphrase-473!'
let db: Db
let close: () => Promise<void>
let proxy: ReturnType<typeof createApp>
let builtin: ReturnType<typeof createApp>
const mail: { to: string }[] = []
let nextIp = 0
const me = async (email: string, app = proxy) => {
  const res = await app.request('/api/me', { headers: { 'Remote-Email': email } })
  return await res.json() as { user: { id: string; email: string }; passwordEnrollment?: { enrolled: boolean } }
}
const enroll = (email: string | null, id: string, body: unknown = { password }, extra: Record<string, string> = {}, app = proxy) => app.request('/api/account/enroll-password', {
  method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Physio-User': id, ...(email ? { 'Remote-Email': email } : {}), ...extra }, body: JSON.stringify(body),
})
const login = (email: string, value = password) => builtin.request(`${origin}/api/auth/sign-in/email`, {
  method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'x-test-ip': `192.0.2.${++nextIp}` },
  body: JSON.stringify({ email, password: value }),
})

beforeAll(async () => {
  ;({ db, close } = await openDb({}))
  proxy = createApp(db, { authMode: 'trusted-proxy', proxyEnrollmentOrigin: origin, catalogueEditors: ['owner@example.test'] })
  builtin = createApp(db, { authMode: 'builtin', catalogueEditors: ['owner@example.test'], auth: createAuth(db, {
    origin, secret: 'integration-secret-with-more-than-32-characters', registration: false, clientIpHeader: 'x-test-ip',
    sendEmail: async (email) => { mail.push(email) },
  }) })
})
afterAll(() => close())

it('preserves the account, private library, clinic role and care link through enrollment, cutover and rollback', async () => {
  const owner = await me('owner@example.test')
  const patient = await me('patient@example.test')
  const [clinic] = await db.insert(clinics).values({ name: 'Existing clinic' }).returning()
  await db.insert(clinicMembers).values({ clinicId: clinic!.id, userId: owner.user.id, role: 'physio' })
  await db.insert(careLinks).values({ clinicId: clinic!.id, physioId: owner.user.id, patientId: patient.user.id })
  const stretchId = crypto.randomUUID()
  expect((await proxy.request(`/api/stretches/${stretchId}`, { method: 'PUT', headers: { 'Remote-Email': owner.user.email, 'Content-Type': 'application/json' }, body: JSON.stringify({
    name: 'Private migration stretch', position: 'lying', equipment: [], sided: true, defaultReps: 2, defaultHoldSec: 23, notes: 'Retain existing private data',
  }) })).status).toBe(200)
  const routineId = crypto.randomUUID()
  expect((await proxy.request(`/api/routines/${routineId}`, { method: 'PUT', headers: { 'Remote-Email': owner.user.email, 'Content-Type': 'application/json' }, body: JSON.stringify({
    name: 'Existing routine', leadInSec: 7, setRestSec: 11, transitionSec: 13,
    items: [{ id: crypto.randomUUID(), stretchId, sets: 2, reps: 3, holdSec: 23, restSec: 5 }],
  }) })).status).toBe(200)
  const before = await (await proxy.request('/api/me', { headers: { 'Remote-Email': owner.user.email } })).json() as Record<string, unknown>
  delete before.passwordEnrollment
  expect(owner.passwordEnrollment).toEqual({ enrolled: false })
  expect((await enroll(owner.user.email, owner.user.id)).status).toBe(204)
  expect((await me(owner.user.email)).passwordEnrollment).toEqual({ enrolled: true })
  expect((await proxy.request('/api/auth/sign-in/email', { method: 'POST' })).status).toBe(404)
  const signedIn = await login(owner.user.email)
  expect(signedIn.status).toBe(200)
  const cookie = signedIn.headers.getSetCookie().find((c) => c.startsWith('__Secure-better-auth.session_token='))!.split(';')[0]!
  const after = await (await builtin.request('/api/me', { headers: { Cookie: cookie, 'Remote-Email': patient.user.email } })).json()
  expect(after).toEqual(before)
  expect(await (await builtin.request('/api/library', { headers: { Cookie: cookie } })).json()).toEqual([expect.objectContaining({ id: stretchId, notes: 'Retain existing private data' })])
  expect(await (await builtin.request('/api/routines', { headers: { Cookie: cookie } })).json()).toEqual([expect.objectContaining({ id: routineId, name: 'Existing routine' })])
  expect((await me(patient.user.email)).user.id).toBe(patient.user.id)
  expect(await db.select().from(careLinks)).toEqual([expect.objectContaining({ physioId: owner.user.id, patientId: patient.user.id })])
  const rollback = createApp(db, { authMode: 'trusted-proxy', catalogueEditors: ['owner@example.test'] })
  expect((await me(owner.user.email, rollback)).user.id).toBe(owner.user.id)
  expect((await enroll(owner.user.email, owner.user.id, { password }, {}, rollback)).status).toBe(404)
  expect((await login(owner.user.email)).status).toBe(200)
})

it('never selects a target account from request data and rejects forged or missing browser proof', async () => {
  const a = await me('proof-a@example.test')
  const b = await me('proof-b@example.test')
  expect((await enroll(null, a.user.id)).status).toBe(401)
  expect((await enroll(a.user.email, b.user.id)).status).toBe(409)
  expect((await enroll(a.user.email, a.user.id, { password, userId: b.user.id, email: b.user.email })).status).toBe(400)
  expect((await enroll(a.user.email, a.user.id, { password }, { Origin: 'https://evil.example' })).status).toBe(403)
  expect((await enroll(a.user.email, a.user.id, { password }, { Origin: '' })).status).toBe(403)
  expect((await enroll(a.user.email, a.user.id, { password }, { 'X-Physio-User': '' })).status).toBe(403)
  expect((await enroll(a.user.email, a.user.id, { password }, { 'Content-Type': 'text/plain' })).status).toBe(415)
  expect(await db.select().from(authAccounts).where(eq(authAccounts.userId, b.user.id))).toEqual([])
  expect((await enroll(a.user.email, a.user.id)).status).toBe(204)
  expect(await db.select().from(authAccounts).where(eq(authAccounts.userId, b.user.id))).toEqual([])
})

it('does not replace an existing password, including two concurrent enrollment requests', async () => {
  const user = await me('race@example.test')
  const attempts = await Promise.all([enroll(user.user.email, user.user.id), enroll(user.user.email, user.user.id, { password: 'Competing-passphrase-749!' })])
  expect(attempts.map((r) => r.status).sort()).toEqual([204, 400])
  const winning = attempts[0]!.status === 204 ? password : 'Competing-passphrase-749!'
  const losing = winning === password ? 'Competing-passphrase-749!' : password
  expect((await login(user.user.email, winning)).status).toBe(200)
  expect((await enroll(user.user.email, user.user.id, { password: losing })).status).toBe(400)
  expect((await login(user.user.email, losing)).status).toBe(401)
  expect(await db.select().from(authAccounts).where(eq(authAccounts.userId, user.user.id))).toHaveLength(1)
})

it('validates password and body limits, bounds attempts per account, and leaves un-enrolled users unrecoverable', async () => {
  const legacy = await me('legacy@localhost')
  expect((await enroll(legacy.user.email, legacy.user.id)).status).toBe(400)
  expect(await db.select().from(authAccounts).where(eq(authAccounts.userId, legacy.user.id))).toEqual([])
  const user = await me('limits@example.test')
  expect((await enroll(user.user.email, user.user.id, { password: 'short' })).status).toBe(400)
  expect((await enroll(user.user.email, user.user.id, { password: 'x'.repeat(129) })).status).toBe(400)
  expect((await enroll(user.user.email, user.user.id, { password, padding: 'x'.repeat(17_000) })).status).toBe(413)
  for (let n = 0; n < 3; n++) expect((await enroll(user.user.email, user.user.id, { password: 'short' })).status).toBe(400)
  expect((await enroll(user.user.email, user.user.id)).status).toBe(429)
  const count = mail.length
  const recovery = await builtin.request(`${origin}/api/auth/request-password-reset`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: user.user.email }) })
  expect(recovery.status).toBe(200)
  expect(mail).toHaveLength(count)
  expect(await db.select().from(authAccounts).where(eq(authAccounts.userId, user.user.id))).toEqual([])
})

it('requires explicit trusted-proxy enrollment configuration and a production HTTPS origin', () => {
  expect(authConfig({ AUTH_MODE: 'trusted-proxy' }).proxyEnrollmentOrigin).toBeUndefined()
  expect(authConfig({ AUTH_MODE: 'trusted-proxy', ALLOW_PROXY_ENROLLMENT: 'true', APP_ORIGIN: origin }).proxyEnrollmentOrigin).toBe(origin)
  expect(() => authConfig({ ALLOW_PROXY_ENROLLMENT: 'true' })).toThrow('trusted-proxy')
  expect(() => authConfig({ AUTH_MODE: 'trusted-proxy', ALLOW_PROXY_ENROLLMENT: 'true' })).toThrow('APP_ORIGIN')
  expect(() => authConfig({ AUTH_MODE: 'trusted-proxy', ALLOW_PROXY_ENROLLMENT: 'yes' })).toThrow('true or false')
  expect(() => authConfig({ NODE_ENV: 'production', AUTH_MODE: 'trusted-proxy', ALLOW_PROXY_ENROLLMENT: 'true', APP_ORIGIN: 'http://example.test' })).toThrow('HTTPS')
})
