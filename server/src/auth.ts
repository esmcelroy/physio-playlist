import { createHash } from 'node:crypto'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import { genericOAuth } from 'better-auth/plugins/generic-oauth'
import { and, eq } from 'drizzle-orm'
import type { Db } from './db.ts'
import { authAccounts, authRateLimits, authSessions, authVerifications, users } from './schema.ts'

export interface AuthEmail {
  to: string
  subject: string
  text: string
}

export interface OidcOptions {
  issuer: string
  clientId: string
  clientSecret: string
  name: string
}

/** Changing the issuer must never rebind an old issuer's subjects. No secret is public. */
export function publicOidcConfig(oidc?: OidcOptions) {
  return oidc ? { id: `oidc-${createHash('sha256').update(oidc.issuer).digest('hex')}`, name: oidc.name } : undefined
}

export interface AuthOptions {
  origin: string
  secret: string
  registration: boolean
  oidc?: OidcOptions
  sendEmail: (email: AuthEmail) => Promise<void>
  /** Only set when the ingress overwrites this header and the API is unreachable directly. */
  clientIpHeader?: string
}

export function createAuth(db: Db, opts: AuthOptions) {
  const oidc = opts.oidc
  const provider = publicOidcConfig(oidc)
  return betterAuth({
    appName: 'Physio Playlist',
    telemetry: { enabled: false },
    baseURL: opts.origin,
    secret: opts.secret,
    trustedOrigins: [opts.origin],
    plugins: oidc && provider ? [genericOAuth({ config: [{
      providerId: provider.id,
      name: provider.name,
      discoveryUrl: `${oidc.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`,
      clientId: oidc.clientId,
      clientSecret: oidc.clientSecret,
      scopes: ['openid', 'email', 'profile'],
      pkce: true,
      requireIdTokenVerification: true,
      disableSignUp: !opts.registration,
      disableProviderLogout: true,
      // The plugin verifies the JWT signature, expiry, audience and nonce BEFORE calling this.
      // Require a token (no OAuth-only/userinfo fallback), pin the operator's issuer rather
      // than merely trusting discovery's issuer, and only accept verified contact emails.
      getUserInfo: async (tokens) => {
        if (!tokens.idToken) return null
        try {
          const claims = JSON.parse(Buffer.from(tokens.idToken.split('.')[1]!, 'base64url').toString())
          if (claims.iss !== oidc.issuer || typeof claims.sub !== 'string' || !claims.sub.trim()
            || typeof claims.email !== 'string' || !claims.email.trim() || claims.email_verified !== true) return null
          return { sub: claims.sub, email: claims.email, emailVerified: true, name: typeof claims.name === 'string' ? claims.name : '' }
        } catch { return null }
      },
      accountSubject: ({ profile }) => String(profile.sub),
    }] })] : [],
    hooks: { before: createAuthMiddleware(async (ctx) => {
      if (!provider) return
      if ((ctx.path === '/sign-in/social' || ctx.path === '/link-social') && ctx.body?.provider === provider.id) {
        // Only server-initiated redirect flows have a server-bound nonce and state.
        if (ctx.body.idToken) throw new APIError('BAD_REQUEST', { message: 'Use the OIDC authorization redirect' })
        const discovered = ctx.context.socialProviders.find((p) => p.id === provider.id)
        if (discovered && discovered.issuer !== oidc!.issuer) throw new APIError('BAD_REQUEST', { message: 'OIDC discovery issuer mismatch' })
      }
    }) },
    database: drizzleAdapter(db, {
      provider: 'pg', transaction: true,
      schema: { user: users, session: authSessions, account: authAccounts, verification: authVerifications, rateLimit: authRateLimits },
    }),
    advanced: {
      disableOriginCheck: false,
      disableCSRFCheck: false,
      database: { generateId: () => crypto.randomUUID() },
      ipAddress: { ipAddressHeaders: opts.clientIpHeader ? [opts.clientIpHeader] : [] },
      backgroundTasks: { handler: (task) => { void task.catch(() => console.error('Authentication email delivery failed')) } },
    },
    emailAndPassword: {
      enabled: true,
      disableSignUp: !opts.registration,
      autoSignIn: false,
      requireEmailVerification: true,
      minPasswordLength: 12,
      maxPasswordLength: 128,
      resetPasswordTokenExpiresIn: 30 * 60,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: ({ user, url }) => opts.sendEmail({
        to: user.email, subject: 'Reset your Physio Playlist password',
        text: `Reset your password using this single-use link (valid for 30 minutes):\n\n${url}\n\nIf you did not request this, ignore this email.`,
      }),
    },
    emailVerification: {
      sendOnSignUp: true,
      sendOnSignIn: true,
      expiresIn: 60 * 60,
      sendVerificationEmail: ({ user, url }) => opts.sendEmail({
        to: user.email, subject: 'Verify your Physio Playlist email',
        text: `Verify your email address before signing in (valid for one hour):\n\n${url}\n\nIf you did not create this account, ignore this email.`,
      }),
    },
    account: {
      storeStateStrategy: 'database',
      encryptOAuthTokens: true,
      accountLinking: { enabled: !!oidc, disableImplicitLinking: true, allowDifferentEmails: false },
    },
    verification: { storeIdentifier: 'hashed' },
    session: { expiresIn: 7 * 24 * 60 * 60, updateAge: 24 * 60 * 60 },
    rateLimit: {
      enabled: true, storage: 'database', window: 60, max: 100,
      customRules: {
        '/sign-in/email': { window: 60, max: 10 },
        '/sign-up/email': { window: 60, max: 5 },
        '/request-password-reset': { window: 60, max: 5 },
        '/send-verification-email': { window: 60, max: 5 },
      },
    },
    databaseHooks: {
      // The app signs out locally, so it never needs to retain an ID token after verification.
      // Better Auth 1.7 encrypts access/refresh tokens, but still writes ID tokens verbatim.
      account: {
        create: { before: async (data) => ({ data: { ...data, idToken: null } }) },
        update: { before: async (data) => ({ data: { ...data, idToken: null } }) },
      },
      verification: { create: { before: async (data, ctx) => {
        if (ctx?.path === '/request-password-reset') {
          // Better Auth can create a credential during reset. Never enroll an existing proxy-only user this way.
          const [credential] = await db.select({ id: authAccounts.id }).from(authAccounts)
            .where(and(eq(authAccounts.userId, data.value), eq(authAccounts.providerId, 'credential')))
          if (!credential) return false
        }
        return { data }
      } } },
    },
  })
}

export type Auth = ReturnType<typeof createAuth>
