import { afterAll, beforeAll, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { createApp, pruneExpiredAuthState } from './app.ts'
import { createAuth, type AuthEmail } from './auth.ts'
import { authConfig } from './config.ts'
import { openDb, type Db } from './db.ts'
import { authAccounts, authRateLimits, authSessions, authVerifications, users } from './schema.ts'

const origin = 'https://physio.example.test'
const password = 'Original-password-239!'
const emails: AuthEmail[] = []
let db: Db
let close: () => Promise<void>
let app: ReturnType<typeof createApp>
const options = {
  origin, secret: 'integration-secret-with-more-than-32-characters', registration: true,
  sendEmail: async (email: AuthEmail) => { emails.push(email) },
  clientIpHeader: 'x-test-ip',
}
let nextIp = 0
const request = (path: string, body?: unknown, cookie?: string, extra: Record<string, string> = {}) => app.request(`${origin}/api${path}`, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { Origin: origin, 'Content-Type': 'application/json', 'x-test-ip': `192.0.2.${++nextIp}`, ...(cookie ? { Cookie: cookie } : {}), ...extra },
  body: body === undefined ? undefined : JSON.stringify(body),
})
const emailLink = (email: string, subject: string) => {
  const mail = emails.findLast((mail) => mail.to === email && mail.subject.includes(subject))
  expect(mail).toBeDefined()
  return mail!.text.match(/https:\/\/\S+/)![0]
}
const signIn = (email: string, value = password) => request('/auth/sign-in/email', { email, password: value })
const meUser = async (res: Response) => (await res.json() as { user: { id: string; email: string; name: string } }).user
const sessionCookie = (res: Response) => {
  const cookie = res.headers.getSetCookie().find((cookie) => cookie.startsWith('__Secure-better-auth.session_token='))
  expect(cookie).toBeDefined()
  expect(cookie).toContain('HttpOnly')
  expect(cookie).toContain('Secure')
  expect(cookie).toContain('SameSite=Lax')
  return cookie!.split(';')[0]!
}
async function register(email: string) {
  expect((await request('/auth/sign-up/email', { email, password, name: 'Test User', callbackURL: '/' })).status).toBe(200)
  const verification = emailLink(email, 'Verify')
  expect((await app.request(verification)).status).toBe(302)
  const login = await signIn(email)
  expect(login.status).toBe(200)
  return sessionCookie(login)
}

beforeAll(async () => {
  ;({ db, close } = await openDb({}))
  app = createApp(db, { authMode: 'builtin', auth: createAuth(db, options), registration: true })
})
afterAll(() => close())

it('requires email verification, uses secure sessions and ignores spoofed proxy identity', async () => {
  const email = 'verified@example.test'
  expect((await request('/me', undefined, undefined, { 'Remote-Email': email })).status).toBe(401)
  expect((await request('/auth/sign-up/email', { email, password, name: 'Verified User', callbackURL: '/' })).status).toBe(200)
  const denied = await signIn(email)
  expect(denied.status).toBe(403)
  expect(denied.headers.getSetCookie().some((c) => c.includes('session_token='))).toBe(false)
  expect((await app.request(emailLink(email, 'Verify'))).status).toBe(302)
  const login = await signIn('Verified@Example.Test')
  expect(login.status).toBe(200)
  const cookie = sessionCookie(login)
  const me = await request('/me', undefined, cookie, { 'Remote-Email': 'intruder@example.test' })
  expect(me.status).toBe(200)
  const user = await meUser(me)
  expect(user.email).toBe(email)
  expect(user.id).toMatch(/^[a-f0-9-]{36}$/)
  expect((await signIn(email, 'Wrong-password-239!')).status).toBe(401)
  expect((await request('/auth/sign-out', {}, cookie)).status).toBe(200)
  expect((await request('/me', undefined, cookie)).status).toBe(401)
  const expiringCookie = sessionCookie(await signIn(email))
  await db.update(authSessions).set({ expiresAt: new Date(0) }).where(eq(authSessions.userId, user.id))
  expect((await request('/me', undefined, expiringCookie)).status).toBe(401)
})

it('recovers a password once, revokes all old sessions and retains the user ID and private library', async () => {
  const email = 'recover@example.test'
  const firstCookie = await register(email)
  const secondCookie = sessionCookie(await signIn(email))
  const userId = (await meUser(await request('/me', undefined, firstCookie))).id
  const id = crypto.randomUUID()
  const saved = await app.request(`${origin}/api/stretches/${id}`, {
    method: 'PUT', headers: { Cookie: firstCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Private recovery stretch', position: 'lying', equipment: [], sided: true, defaultReps: 2, defaultHoldSec: 23, notes: 'Keep me' }),
  })
  expect(saved.status).toBe(200)
  const reset = await request('/auth/request-password-reset', { email, redirectTo: `${origin}/?auth=reset` })
  const missing = await request('/auth/request-password-reset', { email: 'unknown@example.test', redirectTo: `${origin}/?auth=reset` })
  expect(reset.status).toBe(200)
  expect(await reset.json()).toEqual(await missing.json())
  const url = emailLink(email, 'Reset')
  const callback = await app.request(url)
  expect(callback.status).toBe(302)
  const token = new URL(callback.headers.get('location')!).searchParams.get('token')!
  const stored = await db.select().from(authVerifications)
  expect(stored.some((row) => row.identifier.includes(token))).toBe(false)
  expect((await request('/auth/reset-password', { token, newPassword: 'short' })).status).toBe(400)
  const newPassword = 'Replacement-password-941!'
  expect((await request('/auth/reset-password', { token, newPassword })).status).toBe(200)
  expect((await request('/auth/reset-password', { token, newPassword: password })).status).toBe(400)
  expect((await signIn(email)).status).toBe(401)
  expect((await request('/me', undefined, firstCookie)).status).toBe(401)
  expect((await request('/me', undefined, secondCookie)).status).toBe(401)
  const newCookie = sessionCookie(await signIn(email, newPassword))
  expect((await meUser(await request('/me', undefined, newCookie))).id).toBe(userId)
  expect(await (await request('/library', undefined, newCookie)).json()).toEqual([expect.objectContaining({ id, notes: 'Keep me' })])
})

it('rejects expired reset tokens and cannot enroll or take over an existing proxy-only account', async () => {
  const proxy = createApp(db, { authMode: 'trusted-proxy' })
  const oldUser = await meUser(await proxy.request('/api/me', { headers: { 'Remote-Email': 'existing-proxy@example.test' } }))
  const count = emails.length
  expect((await request('/auth/request-password-reset', { email: oldUser.email, redirectTo: `${origin}/?auth=reset` })).status).toBe(200)
  expect(emails).toHaveLength(count)
  expect((await request('/auth/sign-up/email', { email: oldUser.email, name: 'Imposter', password })).status).toBe(200)
  expect(emails).toHaveLength(count)
  expect(await db.select().from(authAccounts).where(eq(authAccounts.userId, oldUser.id))).toEqual([])
  expect((await db.select().from(users).where(eq(users.id, oldUser.id)))[0]?.name).toBe(oldUser.name)
  expect((await signIn(oldUser.email)).status).toBe(401)

  await register('expired@example.test')
  await request('/auth/request-password-reset', { email: 'expired@example.test', redirectTo: `${origin}/?auth=reset` })
  const callback = await app.request(emailLink('expired@example.test', 'Reset'))
  const token = new URL(callback.headers.get('location')!).searchParams.get('token')!
  await db.update(authVerifications).set({ expiresAt: new Date(0) })
  expect((await request('/auth/reset-password', { token, newPassword: 'Replacement-password-941!' })).status).toBe(400)
  expect((await signIn('expired@example.test')).status).toBe(200)
})

it('rejects untrusted origins, off-site recovery redirects, oversized auth requests and repeated attempts', async () => {
  expect((await request('/auth/sign-in/email', { email: 'x@example.test', password }, undefined, { Origin: 'https://evil.example' })).status).toBe(403)
  expect((await request('/auth/sign-in/email', { email: 'x@example.test', password }, 'other-cookie=present', { Origin: 'https://evil.example' })).status).toBe(403)
  expect((await request('/auth/request-password-reset', { email: 'x@example.test', redirectTo: 'https://evil.example/reset' })).status).toBe(403)
  expect((await request('/auth/sign-in/email', { email: 'x@example.test', password, padding: 'x'.repeat(17000) })).status).toBe(413)
  const statuses = []
  for (let n = 0; n < 11; n++) statuses.push((await request('/auth/sign-in/email', { email: 'x@example.test', password }, undefined, { 'x-test-ip': '198.51.100.20' })).status)
  expect(statuses.slice(0, 10)).toEqual(Array(10).fill(401))
  expect(statuses[10]).toBe(429)
})

it('supports explicitly closed registration and proxy mode without exposing built-in endpoints', async () => {
  const closed = createApp(db, { authMode: 'builtin', auth: createAuth(db, { ...options, registration: false }), registration: false })
  const response = await closed.request(`${origin}/api/auth/sign-up/email`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'x-test-ip': '203.0.113.8' },
    body: JSON.stringify({ email: 'closed@example.test', name: 'Closed', password }),
  })
  expect(response.status).toBe(400)
  expect(await (await closed.request('/api/auth-config')).json()).toEqual({ mode: 'builtin', registration: false })
  const proxy = createApp(db, { authMode: 'trusted-proxy' })
  expect((await proxy.request('/api/auth/get-session')).status).toBe(404)
  expect((await proxy.request('/api/me')).status).toBe(401)
  expect((await proxy.request('/api/me', { headers: { 'Remote-Email': 'proxy-mode@example.test' } })).status).toBe(200)
})

it('fails closed for production dev auth, missing mail/secrets and insecure origins', () => {
  expect(authConfig({ AUTH_MODE: 'trusted-proxy', NODE_ENV: 'production' }).mode).toBe('trusted-proxy')
  expect(authConfig({}).mode).toBe('builtin')
  expect(() => authConfig({ NODE_ENV: 'production', AUTH_MODE: 'development', DEV_USER_EMAIL: 'dev@x' })).toThrow('forbidden')
  expect(() => authConfig({ NODE_ENV: 'production', AUTH_MODE: 'trusted-proxy', DEV_USER_EMAIL: 'dev@x' })).toThrow('forbidden')
  const production = { NODE_ENV: 'production', APP_ORIGIN: origin, AUTH_SECRET: options.secret, SMTP_URL: 'smtps://mail.example.test', MAIL_FROM: 'noreply@example.test' }
  expect(authConfig(production).mode).toBe('builtin')
  expect(() => authConfig({ ...production, AUTH_SECRET: '' })).toThrow('AUTH_SECRET')
  expect(() => authConfig({ ...production, SMTP_URL: '' })).toThrow('SMTP_URL')
  expect(() => authConfig({ ...production, APP_ORIGIN: 'http://example.test' })).toThrow('HTTPS')
  expect(() => authConfig({ ...production, ALLOW_REGISTRATION: 'yes' })).toThrow('ALLOW_REGISTRATION')
})

it('prunes expired sessions, verifications and stale rate-limit windows without touching live rows', async () => {
  const now = new Date('2026-12-12T12:00:00Z')
  const [user] = await db.insert(users).values({ email: 'prune@example.test', name: 'Prune' }).returning()
  await db.insert(authSessions).values([
    { userId: user!.id, token: 'expired-session-token', expiresAt: new Date(now.getTime() - 1000) },
    { userId: user!.id, token: 'live-session-token', expiresAt: new Date(now.getTime() + 60_000) },
  ])
  await db.insert(authVerifications).values([
    { identifier: 'expired-verify', value: 'v1', expiresAt: new Date(now.getTime() - 1000) },
    { identifier: 'live-verify', value: 'v2', expiresAt: new Date(now.getTime() + 60_000) },
  ])
  await db.insert(authRateLimits).values([
    { key: 'stale-limit', count: 5, lastRequest: now.getTime() - 25 * 60 * 60 * 1000 },
    { key: 'fresh-limit', count: 2, lastRequest: now.getTime() - 60_000 },
  ])
  await pruneExpiredAuthState(db, now)
  const sessions = await db.select({ token: authSessions.token }).from(authSessions).where(eq(authSessions.userId, user!.id))
  expect(sessions.map((s) => s.token)).toEqual(['live-session-token'])
  expect((await db.select().from(authVerifications).where(eq(authVerifications.identifier, 'expired-verify')))).toHaveLength(0)
  expect((await db.select().from(authVerifications).where(eq(authVerifications.identifier, 'live-verify')))).toHaveLength(1)
  expect((await db.select().from(authRateLimits).where(eq(authRateLimits.key, 'stale-limit')))).toHaveLength(0)
  expect((await db.select().from(authRateLimits).where(eq(authRateLimits.key, 'fresh-limit')))).toHaveLength(1)
})
