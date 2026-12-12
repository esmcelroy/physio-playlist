import { randomBytes } from 'node:crypto'
import nodemailer from 'nodemailer'
import type { AuthOptions } from './auth.ts'

export type AuthMode = 'builtin' | 'trusted-proxy' | 'development'

export function authConfig(env: NodeJS.ProcessEnv): { mode: AuthMode; devUserEmail?: string; builtin?: AuthOptions; proxyEnrollmentOrigin?: string } {
  const mode = env.AUTH_MODE ?? 'builtin'
  if (mode !== 'builtin' && mode !== 'trusted-proxy' && mode !== 'development') throw new Error('Invalid AUTH_MODE')
  const production = env.NODE_ENV === 'production'
  if (production && (mode === 'development' || env.DEV_USER_EMAIL)) throw new Error('Development authentication is forbidden in production')
  if (env.DEV_USER_EMAIL && mode !== 'development') throw new Error('DEV_USER_EMAIL requires AUTH_MODE=development')
  if (mode === 'development' && !env.DEV_USER_EMAIL) throw new Error('Development authentication requires DEV_USER_EMAIL')
  if (env.ALLOW_PROXY_ENROLLMENT !== undefined && !['true', 'false'].includes(env.ALLOW_PROXY_ENROLLMENT)) throw new Error('ALLOW_PROXY_ENROLLMENT must be true or false')
  const enrollment = env.ALLOW_PROXY_ENROLLMENT === 'true'
  if (enrollment && mode !== 'trusted-proxy') throw new Error('Proxy enrollment requires AUTH_MODE=trusted-proxy')
  if (enrollment && !env.APP_ORIGIN) throw new Error('APP_ORIGIN is required for proxy enrollment')
  const oidcKeys = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_NAME'] as const
  const hasOidc = oidcKeys.some((key) => env[key] !== undefined)
  if (hasOidc && mode !== 'builtin') throw new Error('OIDC requires AUTH_MODE=builtin')
  let oidc: AuthOptions['oidc']
  if (hasOidc) {
    if (!env.OIDC_ISSUER?.trim() || !env.OIDC_CLIENT_ID?.trim() || !env.OIDC_CLIENT_SECRET?.trim()) {
      throw new Error('OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET are all required')
    }
    const issuer = new URL(env.OIDC_ISSUER)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(issuer.hostname)
    if (issuer.username || issuer.password || issuer.search || issuer.hash || env.OIDC_ISSUER !== env.OIDC_ISSUER.trim()
      || (issuer.protocol !== 'https:' && !(issuer.protocol === 'http:' && local && !production))) {
      throw new Error('OIDC_ISSUER must be an HTTPS issuer URL (loopback HTTP is allowed outside production)')
    }
    if (env.OIDC_NAME !== undefined && (!env.OIDC_NAME.trim() || env.OIDC_NAME.length > 100)) throw new Error('OIDC_NAME must contain 1–100 characters')
    oidc = { issuer: env.OIDC_ISSUER, clientId: env.OIDC_CLIENT_ID, clientSecret: env.OIDC_CLIENT_SECRET, name: env.OIDC_NAME?.trim() ?? 'External account' }
  }
  if (mode !== 'builtin' && !enrollment) return { mode, devUserEmail: env.DEV_USER_EMAIL }

  const origin = new URL(env.APP_ORIGIN ?? (production ? '' : 'http://localhost:5173'))
  if (origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) throw new Error('APP_ORIGIN must be an origin without a path')
  if (origin.protocol !== 'https:' && (production || origin.protocol !== 'http:')) throw new Error('APP_ORIGIN must use HTTPS in production')
  if (mode === 'trusted-proxy') return { mode, proxyEnrollmentOrigin: origin.origin }
  const secret = env.AUTH_SECRET ?? (production ? '' : randomBytes(32).toString('base64url'))
  if (secret.length < 32) throw new Error('AUTH_SECRET must contain at least 32 characters')
  if (env.ALLOW_REGISTRATION !== undefined && !['true', 'false'].includes(env.ALLOW_REGISTRATION)) throw new Error('ALLOW_REGISTRATION must be true or false')
  const smtp = env.SMTP_URL ?? (production ? '' : 'smtp://127.0.0.1:1025')
  const from = env.MAIL_FROM ?? (production ? '' : 'Physio Playlist <noreply@localhost>')
  if (!smtp || !from) throw new Error('SMTP_URL and MAIL_FROM are required for account verification and recovery')
  const smtpUrl = new URL(smtp)
  if (!['smtp:', 'smtps:'].includes(smtpUrl.protocol)) throw new Error('SMTP_URL must use smtp:// or smtps://')
  const transport = nodemailer.createTransport({
    url: smtp,
    requireTLS: production,
    disableFileAccess: true,
    disableUrlAccess: true,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  })
  const builtin: AuthOptions = {
    origin: origin.origin, secret, registration: env.ALLOW_REGISTRATION !== 'false',
    oidc,
    clientIpHeader: env.AUTH_CLIENT_IP_HEADER,
    sendEmail: async (email) => { await transport.sendMail({ from, ...email }) },
  }
  return { mode, builtin }
}
