import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { createAuth, publicOidcConfig, type Auth, type AuthEmail, type AuthOptions } from './auth.ts'
import { authConfig } from './config.ts'
import { createApp } from './app.ts'
import { openDb, type Db } from './db.ts'
import { authAccounts, authVerifications, users } from './schema.ts'

const origin = 'https://physio.example.test'
const clientId = 'local-test-client'
const clientSecret = 'local-test-secret'
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const wrongKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture-key', alg: 'RS256', use: 'sig' }
type Fault = 'issuer' | 'audience' | 'signature' | 'expired' | 'nonce' | 'missing-token' | 'unverified' | 'missing-sub'
interface Profile { sub: string; email: string; fault?: Fault }
interface Grant { authorize: URL; profile: Profile }
const grants = new Map<string, Grant>()
let issuer: string
let advertisedIssuer: string | undefined
let omitJwks = false
let issuerServer: Server
let db: Db
let close: () => Promise<void>
let auth: Auth
let options: AuthOptions
let provider: string
let exchanges = 0
let nextIp = 0
const emails: AuthEmail[] = []

function jwt(claims: Record<string, unknown>, badSignature = false) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const unsigned = `${encode({ alg: 'RS256', kid: 'fixture-key' })}.${encode(claims)}`
  return `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), badSignature ? wrongKey : privateKey).toString('base64url')}`
}

beforeAll(async () => {
  issuerServer = createServer(async (req, res) => {
    const url = new URL(req.url!, issuer)
    const json = (value: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (url.pathname === '/.well-known/openid-configuration') return json({
      issuer: advertisedIssuer ?? issuer,
      authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
      ...(omitJwks ? {} : { jwks_uri: `${issuer}/jwks` }),
      id_token_signing_alg_values_supported: ['RS256'], response_types_supported: ['code'],
      subject_types_supported: ['public'], code_challenge_methods_supported: ['S256'],
    })
    if (url.pathname === '/jwks') return json({ keys: [jwk] })
    if (url.pathname === '/authorize') {
      const code = url.searchParams.get('fixture_code')!
      const grant = grants.get(code)
      if (!grant || url.searchParams.get('client_id') !== clientId || url.searchParams.get('response_type') !== 'code'
        || url.searchParams.get('code_challenge_method') !== 'S256' || !url.searchParams.get('nonce')) return json({ error: 'invalid_request' }, 400)
      grant.authorize = url
      const callback = new URL(url.searchParams.get('redirect_uri')!)
      callback.searchParams.set('code', code)
      callback.searchParams.set('state', url.searchParams.get('state')!)
      callback.searchParams.set('iss', issuer)
      res.writeHead(302, { Location: callback.href }); res.end(); return
    }
    if (url.pathname === '/token') {
      exchanges++
      let raw = ''
      for await (const chunk of req) raw += chunk
      const body = new URLSearchParams(raw)
      const code = body.get('code')!
      const grant = grants.get(code)
      grants.delete(code)
      if (!grant || body.get('client_id') !== clientId || body.get('client_secret') !== clientSecret
        || body.get('grant_type') !== 'authorization_code' || body.get('redirect_uri') !== grant.authorize.searchParams.get('redirect_uri')
        || createHash('sha256').update(body.get('code_verifier') ?? '').digest('base64url') !== grant.authorize.searchParams.get('code_challenge')) {
        return json({ error: 'invalid_grant' }, 400)
      }
      const { sub, email, fault } = grant.profile
      const now = Math.floor(Date.now() / 1000)
      return json({ access_token: 'fixture-access-token', token_type: 'Bearer', expires_in: 3600,
        ...(fault === 'missing-token' ? {} : { id_token: jwt({
          iss: fault === 'issuer' ? `${issuer}/imposter` : issuer,
          aud: fault === 'audience' ? 'wrong-client' : clientId,
          ...(fault === 'missing-sub' ? {} : { sub }), email, email_verified: fault !== 'unverified', name: 'OIDC User',
          iat: now, exp: fault === 'expired' ? now - 3600 : now + 3600,
          nonce: fault === 'nonce' ? 'wrong-nonce' : grant.authorize.searchParams.get('nonce'),
        }, fault === 'signature') }),
      })
    }
    return json({ error: 'not_found' }, 404)
  })
  await new Promise<void>((resolve) => issuerServer.listen(0, '127.0.0.1', resolve))
  const address = issuerServer.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture address')
  issuer = `http://127.0.0.1:${address.port}`
  ;({ db, close } = await openDb({}))
  options = {
    origin, secret: 'integration-secret-with-more-than-32-characters', registration: true,
    clientIpHeader: 'x-test-ip',
    sendEmail: async (email) => { emails.push(email) },
    oidc: { issuer, clientId, clientSecret, name: 'Test issuer' },
  }
  provider = publicOidcConfig(options.oidc)!.id
  auth = createAuth(db, options)
  await auth.$context
}, 30000)
afterAll(async () => {
  await close?.()
  if (issuerServer) await new Promise<void>((resolve, reject) => issuerServer.close((err) => err ? reject(err) : resolve()))
})

const cookies = (res: Response) => res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
const sessionCookie = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith('__Secure-better-auth.session_token=') && !c.startsWith('__Secure-better-auth.session_token=;'))?.split(';')[0]
function request(path: string, body?: unknown, cookie = '', instance = auth) {
  return instance.handler(new Request(`${origin}/api/auth${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie, 'x-test-ip': `192.0.2.${++nextIp}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  }))
}
async function begin(profile: Profile, cookie = '', link = false, instance = auth) {
  const response = await request(link ? '/link-social' : '/sign-in/social', {
    provider, callbackURL: '/', errorCallbackURL: '/?auth=oidc', disableRedirect: true,
  }, cookie, instance)
  expect(response.status).toBe(200)
  const { url } = await response.json() as { url: string }
  const authorize = new URL(url)
  expect(authorize.searchParams.get('scope')?.split(' ')).toEqual(expect.arrayContaining(['openid', 'email', 'profile']))
  const code = crypto.randomUUID()
  grants.set(code, { authorize, profile })
  authorize.searchParams.set('fixture_code', code)
  const authorized = await fetch(authorize, { redirect: 'manual' })
  expect(authorized.status).toBe(302)
  return { callback: authorized.headers.get('location')!, cookie: [cookie, cookies(response)].filter(Boolean).join('; ') }
}
const finish = (flow: { callback: string; cookie: string }, instance = auth) => instance.handler(new Request(flow.callback, { headers: { Cookie: flow.cookie, 'x-test-ip': `192.0.2.${++nextIp}` } }))
const identity = async (cookie: string) => (await (await request('/get-session', undefined, cookie)).json()) as { user: { id: string; email: string } } | null
async function builtin(email: string) {
  const password = 'Builtin-password-239!'
  expect((await request('/sign-up/email', { email, password, name: 'Builtin', callbackURL: '/' })).status).toBe(200)
  const url = emails.findLast((e) => e.to === email)!.text.match(/https:\/\/\S+/)![0]
  expect((await auth.handler(new Request(url))).status).toBe(302)
  const login = await request('/sign-in/email', { email, password })
  expect(login.status).toBe(200)
  return sessionCookie(login)!
}

it('creates a secure session via authorization/code/PKCE, and repeat login retains the UUID despite email changes', async () => {
  const flow = await begin({ sub: 'stable-subject', email: 'oidc-first@example.test' })
  const first = await finish(flow)
  expect(first.status).toBe(302)
  expect(first.headers.get('location')).toBe('/')
  const cookie = sessionCookie(first)!
  expect(cookie).toBeDefined()
  const header = first.headers.getSetCookie().find((c) => c.startsWith(cookie))!
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax']) expect(header).toContain(flag)
  const user = (await identity(cookie))!.user
  expect(user.id).toMatch(/^[a-f0-9-]{36}$/)
  const second = await finish(await begin({ sub: 'stable-subject', email: 'changed@example.test' }))
  expect((await identity(sessionCookie(second)!))!.user.id).toBe(user.id)
  expect(await db.select().from(authAccounts).where(eq(authAccounts.userId, user.id))).toEqual([
    expect.objectContaining({ providerId: provider, accountId: 'stable-subject' }),
  ])
  const [stored] = await db.select().from(authAccounts).where(eq(authAccounts.userId, user.id))
  expect(stored!.accessToken).toBeTruthy()
  expect(stored!.accessToken).not.toBe('fixture-access-token')
  expect(stored!.idToken).toBeNull()
  const replay = await finish(flow)
  expect(sessionCookie(replay)).toBeUndefined()
  expect(replay.headers.get('location')).toContain('error=state_mismatch')
})

it('never merges local or proxy email collisions; only explicit authenticated linking succeeds', async () => {
  const localCookie = await builtin('collision-local@example.test')
  const userId = (await identity(localCookie))!.user.id
  // Even an existing session on a normal sign-in must not turn it into account linking.
  const collision = await finish(await begin({ sub: 'collision-subject', email: 'collision-local@example.test' }, localCookie))
  expect(sessionCookie(collision)).toBeUndefined()
  expect(collision.headers.get('location')).toContain('error=account_not_linked')
  expect(await db.select().from(authAccounts).where(eq(authAccounts.userId, userId))).toHaveLength(1)
  await db.insert(users).values({ email: 'collision-proxy@example.test', name: 'Existing proxy user' })
  const proxyCollision = await finish(await begin({ sub: 'proxy-subject', email: 'collision-proxy@example.test' }))
  expect(sessionCookie(proxyCollision)).toBeUndefined()
  expect(proxyCollision.headers.get('location')).toContain('error=account_not_linked')
  expect((await request('/link-social', { provider, callbackURL: '/' })).status).toBe(401)
  const linked = await finish(await begin({ sub: 'collision-subject', email: 'collision-local@example.test' }, localCookie, true))
  expect(linked.headers.get('location')).toBe('/')
  expect(sessionCookie(linked)).toBeUndefined()
  const login = await finish(await begin({ sub: 'collision-subject', email: 'collision-local@example.test' }))
  expect((await identity(sessionCookie(login)!))!.user.id).toBe(userId)
})

it('normal sign-in with a session signs in the external identity, never attaches it to the cookie owner', async () => {
  const cookie = await builtin('cookie-owner@example.test')
  const ownerId = (await identity(cookie))!.user.id
  const login = await finish(await begin({ sub: 'separate-subject', email: 'separate@example.test' }, cookie))
  const signedIn = (await identity(sessionCookie(login)!))!.user
  expect(signedIn.id).not.toBe(ownerId)
  expect(signedIn.email).toBe('separate@example.test')
  expect(await db.select().from(authAccounts).where(eq(authAccounts.userId, ownerId))).toHaveLength(1)
})

it('rejects explicit linking with a different email, an identity owned elsewhere, or a revoked initiating session', async () => {
  const cookie = await builtin('link-policy@example.test')
  const userId = (await identity(cookie))!.user.id
  const different = await finish(await begin({ sub: 'different-email', email: 'not-link-policy@example.test' }, cookie, true))
  expect(different.headers.get('location')).toContain('error=email_does_not_match')
  const owned = await finish(await begin({ sub: 'stable-subject', email: 'link-policy@example.test' }, cookie, true))
  expect(owned.headers.get('location')).toContain('error=account_already_linked_to_different_user')
  const pending = await begin({ sub: 'revoked-link', email: 'link-policy@example.test' }, cookie, true)
  expect((await request('/sign-out', {}, cookie)).status).toBe(200)
  const revoked = await finish(pending)
  expect(revoked.headers.get('location')).toContain('error=unable_to_link_account')
  expect(await db.select().from(authAccounts).where(eq(authAccounts.userId, userId))).toHaveLength(1)
})

it('rejects missing, invalid, expired or unbound state without exchanging the code', async () => {
  for (const fault of ['missing', 'invalid', 'cookie', 'expired'] as const) {
    const flow = await begin({ sub: `state-${fault}`, email: `${fault}@example.test` })
    const url = new URL(flow.callback)
    if (fault === 'missing') url.searchParams.delete('state')
    if (fault === 'invalid') url.searchParams.set('state', 'not-the-state')
    // State carries its own expiry in addition to the database cleanup deadline.
    if (fault === 'expired') await db.update(authVerifications).set({
      expiresAt: new Date(0), value: sql`jsonb_set(${authVerifications.value}::jsonb, '{expiresAt}', '0')::text`,
    })
    const count = exchanges
    const denied = await finish({ callback: url.href, cookie: fault === 'cookie' ? '' : flow.cookie })
    expect(sessionCookie(denied)).toBeUndefined()
    expect(denied.headers.get('location')).toContain('error=state_')
    expect(exchanges).toBe(count)
  }
})

it.each<Fault>(['issuer', 'audience', 'signature', 'expired', 'nonce', 'missing-token', 'unverified', 'missing-sub'])('rejects %s ID token without creating a user/session', async (fault) => {
  const email = `bad-${fault}@example.test`
  const denied = await finish(await begin({ sub: `bad-${fault}`, email, fault }))
  expect(sessionCookie(denied)).toBeUndefined()
  expect(denied.headers.get('location')).toContain('error=')
  expect(await db.select().from(users).where(eq(users.email, email))).toEqual([])
})

it('rejects callback issuer mix-up before token exchange and disallows client-supplied ID tokens', async () => {
  const flow = await begin({ sub: 'mix-up', email: 'mix-up@example.test' })
  const callback = new URL(flow.callback)
  callback.searchParams.set('iss', `${issuer}/wrong`)
  const count = exchanges
  const denied = await finish({ ...flow, callback: callback.href })
  expect(denied.headers.get('location')).toContain('error=issuer_mismatch')
  expect(exchanges).toBe(count)
  expect((await request('/sign-in/social', { provider, idToken: { token: 'untrusted' } })).status).toBe(400)
})

it('rejects invalid codes and failed PKCE exchanges without a session', async () => {
  for (const fault of ['code', 'pkce'] as const) {
    const flow = await begin({ sub: `invalid-${fault}`, email: `invalid-${fault}@example.test` })
    const callback = new URL(flow.callback)
    if (fault === 'code') callback.searchParams.set('code', 'unknown-code')
    else grants.get(callback.searchParams.get('code')!)!.authorize.searchParams.set('code_challenge', 'wrong-challenge')
    const denied = await finish({ ...flow, callback: callback.href })
    expect(sessionCookie(denied)).toBeUndefined()
    expect(denied.headers.get('location')).toContain('error=invalid_code')
  }
})

it('fails closed for mismatched discovery issuer or missing verification metadata', async () => {
  advertisedIssuer = `${issuer}/wrong`
  try {
    const mismatch = createAuth(db, options)
    const denied = await request('/sign-in/social', { provider, callbackURL: '/' }, '', mismatch)
    expect(denied.status).toBe(400)
  } finally { advertisedIssuer = undefined }
  omitJwks = true
  try {
    const incomplete = createAuth(db, options)
    const denied = await request('/sign-in/social', { provider, callbackURL: '/' }, '', incomplete)
    expect(denied.status).toBe(404)
  } finally { omitJwks = false }
})

it('leaves built-in auth working when OIDC is disabled, and closed registration rejects new external users', async () => {
  const disabled = createAuth(db, { ...options, oidc: undefined })
  expect((await request('/sign-in/social', { provider, callbackURL: '/' }, '', disabled)).status).toBe(404)
  expect((await request('/sign-in/email', { email: 'cookie-owner@example.test', password: 'Builtin-password-239!' }, '', disabled)).status).toBe(200)
  const closed = createAuth(db, { ...options, registration: false })
  const flow = await begin({ sub: 'closed-new-user', email: 'closed-new@example.test' }, '', false, closed)
  const denied = await finish(flow, closed)
  expect(denied.headers.get('location')).toContain('error=signup_disabled')
  expect(sessionCookie(denied)).toBeUndefined()
  const existing = await finish(await begin({ sub: 'stable-subject', email: 'oidc-first@example.test' }, '', false, closed), closed)
  expect(sessionCookie(existing)).toBeDefined()
})

it('validates optional environment atomically, forbids unsafe issuers, and exposes only provider ID and label', () => {
  expect(authConfig({}).builtin?.oidc).toBeUndefined()
  for (const env of [{ OIDC_NAME: 'Login' }, { OIDC_ISSUER: issuer }, { OIDC_CLIENT_SECRET: '' }]) expect(() => authConfig(env)).toThrow('all required')
  const configured = { OIDC_ISSUER: issuer, OIDC_CLIENT_ID: clientId, OIDC_CLIENT_SECRET: clientSecret }
  expect(authConfig(configured).builtin?.oidc?.issuer).toBe(issuer)
  for (const value of ['http://idp.example.test', 'https://user:pass@idp.example.test', 'https://idp.example.test?query=x', 'https://idp.example.test#fragment']) {
    expect(() => authConfig({ ...configured, OIDC_ISSUER: value })).toThrow('OIDC_ISSUER')
  }
  expect(() => authConfig({ ...configured, NODE_ENV: 'production' })).toThrow('OIDC_ISSUER')
  expect(() => authConfig({ ...configured, AUTH_MODE: 'trusted-proxy' })).toThrow('OIDC requires')
  expect(publicOidcConfig(options.oidc)).toEqual({ id: provider, name: 'Test issuer' })
  expect(publicOidcConfig({ ...options.oidc!, issuer: `${issuer}/another` })!.id).not.toBe(provider)
})

it('publishes only the configured label/ID and accepts the callback through the real application routes', async () => {
  const app = createApp(db, { authMode: 'builtin', auth, registration: true, oidc: publicOidcConfig(options.oidc) })
  const config = await app.request('/api/auth-config')
  expect(await config.json()).toEqual({ mode: 'builtin', registration: true, oidc: { id: provider, name: 'Test issuer' } })
  const flow = await begin({ sub: 'application-routes', email: 'application-routes@example.test' })
  const callback = await app.request(flow.callback, { headers: { Cookie: flow.cookie, 'x-test-ip': `192.0.2.${++nextIp}` } })
  const cookie = sessionCookie(callback)
  expect(cookie).toBeDefined()
  const me = await app.request('/api/me', { headers: { Cookie: cookie!, 'Remote-Email': 'spoofed@example.test' } })
  expect(me.status).toBe(200)
  expect(await me.json()).toMatchObject({ user: { email: 'application-routes@example.test' } })
})
