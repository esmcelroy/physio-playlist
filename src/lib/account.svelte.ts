import { openLibrary } from './db.svelte'
import { setMediaAccount } from './media'

export interface Account {
  id: string
  email: string
  name: string
}

const LAST_ACCOUNT = 'physio-playlist-last-account'
function remembered(): Account | null {
  try {
    const user = JSON.parse(localStorage.getItem(LAST_ACCOUNT) ?? 'null')
    return typeof user?.id === 'string' && typeof user?.email === 'string' ? user : null
  } catch {
    return null
  }
}

export const account = $state({
  user: null as Account | null,
  cached: remembered(),
  status: 'loading' as 'loading' | 'online' | 'offline' | 'signed-out' | 'unavailable' | 'locked',
  authMode: null as 'builtin' | 'trusted-proxy' | 'development' | null,
  registration: false,
  oidc: null as { id: string; name: string } | null,
  passwordEnrollment: null as { enrolled: boolean } | null,
})

export async function loadAuthConfig() {
  try {
    const res = await fetch('/api/auth-config', { redirect: 'manual', cache: 'no-store' })
    if (!res.ok || !res.headers.get('content-type')?.includes('application/json')) return
    const config = await res.json()
    if (['builtin', 'trusted-proxy', 'development'].includes(config.mode)) {
      account.authMode = config.mode
      account.registration = config.registration === true
      account.oidc = config.mode === 'builtin' && typeof config.oidc?.id === 'string' && typeof config.oidc?.name === 'string'
        ? { id: config.oidc.id, name: config.oidc.name } : null
    }
  } catch {
    // The existing offline gate remains usable when configuration cannot be loaded.
  }
}

let controller = new AbortController()
let resolution = 0
export const accountSignal = () => controller.signal

/** Invalidate work before replacing the library, even when the next user has the same item IDs. */
export function lockAccount() {
  resolution++
  controller.abort()
  controller = new AbortController()
  openLibrary(null)
  setMediaAccount(null)
  account.user = null
  account.passwordEnrollment = null
  account.status = 'locked'
}

function activate(user: Account, status: 'online' | 'offline') {
  if (account.user?.id !== user.id) {
    lockAccount()
    setMediaAccount(user.id)
    openLibrary(user.id)
  }
  account.user = user
  account.status = status
  account.cached = user
  try { localStorage.setItem(LAST_ACCOUNT, JSON.stringify(user)) } catch { /* Storage full or restricted. */ }
}

/** Check identity before the first render and before each sync. Never infer ownership from a saved library. */
export async function resolveAccount() {
  const version = ++resolution
  try {
    const res = await fetch('/api/me', { redirect: 'manual', cache: 'no-store' })
    if (version !== resolution) return
    if (res.type === 'opaqueredirect' || res.status === 401 || (res.status >= 300 && res.status < 400)) {
      lockAccount()
      account.status = 'signed-out'
      return
    }
    if (!res.ok || !res.headers.get('content-type')?.includes('application/json')) throw new Error('Identity unavailable')
    const { user, passwordEnrollment } = await res.json()
    if (version !== resolution) return
    if (typeof user?.id !== 'string' || typeof user?.email !== 'string') throw new Error('Invalid identity')
    activate(user, 'online')
    account.passwordEnrollment = typeof passwordEnrollment?.enrolled === 'boolean' ? { enrolled: passwordEnrollment.enrolled } : null
  } catch {
    if (version !== resolution) return
    account.status = account.user ? 'offline' : 'unavailable'
  }
}

/** Open built-in login when configured; otherwise hit /signin through the network for a login proxy. */
export function signInAgain() {
  if (account.authMode === 'builtin') {
    lockAccount()
    account.status = 'signed-out'
    return
  }
  location.assign('/signin')
}

/** This is a device-local unlock, not authentication. It never enables network requests. */
export function unlockOffline() {
  if (account.status === 'unavailable' && account.cached) activate(account.cached, 'offline')
}

/** A request belongs to one resolved account for its entire lifetime. The API checks the same ID. */
export function accountRequest(): (path: string, init?: RequestInit) => Promise<Response> {
  const userId = account.user?.id
  const signal = controller.signal
  return async (path, init = {}) => {
    if (!userId || account.status !== 'online' || signal.aborted) throw new Error('Account is not online')
    const headers = new Headers(init.headers)
    headers.set('X-Physio-User', userId)
    const res = await fetch(path, { ...init, headers, signal, redirect: 'manual', cache: 'no-store' })
    if (signal.aborted || account.user?.id !== userId) throw new Error('Account changed')
    if (res.status === 409 || res.status === 401 || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      lockAccount()
      account.status = 'signed-out'
      throw new Error('Sign in again to verify your account')
    }
    return res
  }
}
