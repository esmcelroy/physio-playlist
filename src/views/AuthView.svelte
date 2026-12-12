<script lang="ts">
  import { untrack } from 'svelte'
  import { account, lockAccount, resolveAccount } from '../lib/account.svelte'
  import { authClient, externalLogin } from '../lib/auth'
  import { syncNow } from '../lib/sync.svelte'

  let { reset = false, ondone = () => {} }: { reset?: boolean; ondone?: () => void } = $props()
  const initialReset = untrack(() => reset)
  const params = new URLSearchParams(location.search)
  let token = $state(params.get('token') ?? '')
  let mode = $state<'signin' | 'signup' | 'recover' | 'reset'>(initialReset ? 'reset' : 'signin')
  let email = $state('')
  let name = $state('')
  let password = $state('')
  let confirmation = $state('')
  let busy = $state(false)
  let error = $state(initialReset && (!params.get('token') || params.has('error'))
    ? 'This reset link is invalid or expired. Request a new one.'
    : params.has('error') && params.get('auth') === 'oidc' ? 'External sign-in failed. If this email already has an account, sign in with its existing method, then link your external login in Settings.'
    : params.has('error') && params.get('auth') === 'linked' ? 'External linking failed. Sign in again with your existing method, then retry from Settings.'
    : params.has('error') ? 'This verification link is invalid or expired. Request a new one.' : '')
  let message = $state(!params.has('error') && params.get('auth') === 'verified' ? 'Email verified. You can now sign in.' : '')

  // Keep the recovery token only in memory, out of later navigation, referrers and screenshots.
  if (params.has('token') || params.has('error') || params.has('auth')) history.replaceState(null, '', location.pathname)

  function change(next: typeof mode) {
    mode = next
    password = ''
    confirmation = ''
    error = ''
    message = ''
  }

  async function signInExternal() {
    if (busy || !account.oidc) return
    busy = true
    error = ''
    try { await externalLogin(account.oidc.id) }
    catch (err) {
      error = err instanceof Error ? err.message : 'Could not reach the server.'
      busy = false
    }
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault()
    if (busy) return
    error = ''
    message = ''
    if ((mode === 'signup' || mode === 'reset') && password !== confirmation) {
      error = 'Passwords do not match.'
      return
    }
    busy = true
    try {
      const address = email.trim().toLowerCase()
      if (mode === 'signin') {
        const out = await authClient.signIn.email({ email: address, password })
        if (out.error) {
          error = out.error.code === 'EMAIL_NOT_VERIFIED'
            ? 'Verify your email before signing in. Check your inbox or request a new verification email below.'
            : out.error.status === 429 ? 'Too many attempts. Wait a minute and try again.' : 'Could not sign in. Check your email and password.'
          return
        }
        lockAccount()
        await resolveAccount()
        if (!account.user) throw new Error('Your login could not be verified. Please try again.')
        ondone()
        void syncNow()
      } else if (mode === 'signup') {
        const out = await authClient.signUp.email({ email: address, password, name: name.trim(), callbackURL: '/?auth=verified' })
        if (out.error) throw new Error(out.error.status === 429 ? 'Too many attempts. Wait a minute and try again.' : 'Could not create an account. Please try again or contact the operator.')
        password = ''
        confirmation = ''
        message = 'If this address can be registered, a verification email is on its way. Check your inbox before signing in. If you already have an account, sign in or reset its password.'
      } else if (mode === 'recover') {
        const out = await authClient.requestPasswordReset({ email: address, redirectTo: `${location.origin}/?auth=reset` })
        if (out.error) throw new Error(out.error.status === 429 ? 'Too many requests. Wait a minute and try again.' : 'Could not request a reset. Please try again.')
        message = 'If an eligible account exists for this address, a password reset email is on its way. The link expires in 30 minutes.'
      } else {
        const out = await authClient.resetPassword({ token, newPassword: password })
        if (out.error) throw new Error('This reset link is invalid or expired. Request a new one.')
        token = ''
        lockAccount()
        change('signin')
        message = 'Password updated. All previous sessions have been signed out. Sign in with your new password.'
      }
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not reach the server. Please try again.'
    } finally {
      busy = false
    }
  }

  async function resend() {
    if (busy) return
    busy = true
    error = ''
    message = ''
    try {
      const out = await authClient.sendVerificationEmail({ email: email.trim().toLowerCase(), callbackURL: '/?auth=verified' })
      if (out.error) throw new Error('Could not send verification. Check your email address and try again in a minute.')
      message = 'If this address needs verification, a new email is on its way.'
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not reach the server.'
    } finally {
      busy = false
    }
  }
</script>

<section class="card stack">
  <div class="stack intro">
    <span class="eyebrow">Your account</span>
    <h2>{mode === 'signin' ? 'Welcome back' : mode === 'signup' ? 'Create an account' : mode === 'recover' ? 'Forgot your password?' : 'Set a new password'}</h2>
    <p class="muted">{mode === 'signin' ? 'Sign in to open your library and sync your routines.' : mode === 'signup' ? 'Keep your stretches and routines together across devices. Verify your email before your first sign-in.' : mode === 'recover' ? 'Enter your email and we’ll send a link to reset your password.' : 'Choose a new password with 12–128 characters. This will sign out all previous sessions.'}</p>
  </div>
  <form class="stack" onsubmit={submit}>
    {#if mode === 'signup'}
      <label>Name <input type="text" autocomplete="name" bind:value={name} required maxlength="200" disabled={busy} /></label>
    {/if}
    {#if mode !== 'reset'}
      <label>Email <input type="email" autocomplete="email" bind:value={email} required maxlength="254" disabled={busy} /></label>
    {/if}
    {#if mode !== 'recover'}
      <label>{mode === 'reset' ? 'New password' : 'Password'}
        <input type="password" autocomplete={mode === 'signin' ? 'current-password' : 'new-password'} bind:value={password} required minlength={mode === 'signin' ? 1 : 12} maxlength="128" disabled={busy || (mode === 'reset' && !token)} />
      </label>
      {#if mode === 'signup' || mode === 'reset'}
        <label>Confirm password <input type="password" autocomplete="new-password" bind:value={confirmation} required minlength="12" maxlength="128" disabled={busy || (mode === 'reset' && !token)} /></label>
        <span class="muted">Use 12–128 characters. A unique passphrase works well.</span>
      {/if}
    {/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if message}<p class="notice" role="status">{message}</p>{/if}
    <button class="primary" disabled={busy || (mode === 'reset' && !token)}>{busy ? 'Please wait…' : mode === 'signin' ? 'Sign in' : mode === 'signup' ? 'Create account' : mode === 'recover' ? 'Send reset link' : 'Update password'}</button>
  </form>
  <div class="stack actions">
    {#if mode === 'signin'}
      {#if account.oidc}<button onclick={signInExternal} disabled={busy}>Continue with {account.oidc.name}</button>{/if}
      <button onclick={() => change('recover')} disabled={busy}>Forgot password?</button>
      {#if account.registration}<button onclick={() => change('signup')} disabled={busy}>Create an account</button>{/if}
      <button onclick={resend} disabled={busy || !email.trim()}>Resend verification email</button>
    {:else}
      <button onclick={() => change('signin')} disabled={busy}>Back to sign in</button>
      {#if mode === 'reset'}<button onclick={() => change('recover')} disabled={busy}>Request a new reset link</button>{/if}
    {/if}
  </div>
</section>

<style>
  .intro p { margin: 0 0 0.25rem; }
  .intro h2 { font-size: 1.65rem; }
  .actions { border-top: 1px solid var(--line); padding-top: 0.75rem; }
  .error, .notice { margin: 0; padding: 0.75rem; border-radius: 12px; overflow-wrap: anywhere; }
  .error { color: var(--danger); background: var(--sunken); }
  .notice { background: var(--accent-soft); }
</style>
