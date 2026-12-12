import { createAuthClient } from 'better-auth/client'

export const authClient = createAuthClient()

/** Better Auth 1.7 registers generic OAuth providers on the core social client API. */
export async function externalLogin(provider: string, link = false) {
  const result = link
    ? await authClient.linkSocial({ provider, callbackURL: '/?auth=linked', errorCallbackURL: '/?auth=linked', disableRedirect: true })
    : await authClient.signIn.social({ provider, callbackURL: '/', errorCallbackURL: '/?auth=oidc', disableRedirect: true })
  if (result.error || !result.data?.url) throw new Error(link
    ? 'Could not link this login. Reconnect and sign in again before trying.'
    : 'External sign-in is unavailable. Try again or use your email and password.')
  location.assign(result.data.url)
}
