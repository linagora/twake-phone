import { LoginRequiredError, clearTokenSet, getAccessToken, signInSilently, type SignInResult } from '@linagora/twake-oidc'

/** A token is renewed this long before its end, while the requests still go with it. */
const RENEW_BEFORE_MS = 60_000

/** The Gateway refuses a token renewed this recently for another reason than its age: one more would be refused too. */
const RENEWED_RECENTLY_MS = 60_000

export interface Session {
  /** Keeps who signed in, and until when their token works. `onRenewed` gets the sign-in of each renewal. */
  adopt: (login: SignInResult, onRenewed?: (login: SignInResult) => void) => void
  /** The bearer for the Gateway. `refused`: the one it answered 401 to, renewed whatever its age. */
  getToken: (refused?: string) => Promise<string>
  /** Whether the person would be signed in again without a word, tried by a renewal: a failure asks nothing of them. */
  renewNow: () => Promise<boolean>
  /** Another window signed out: nothing is renewed any more. */
  end: (onEnded: () => void) => void
  /** While a call goes on, `onLoginRequired` and `onEnded` wait for its end: both stop the softphone. */
  setInCall: (inCall: boolean) => void
}

/**
 * The person's access token, renewed through the session they have at the identity provider: the page stays where it is, so
 * does a call. `onLoginRequired`: that session is over too, only the person can sign in again.
 */
export const createSession = (onLoginRequired: () => void): Session => {
  let sub: string | undefined
  let expiresAt = 0
  let renewedAt = -Infinity
  let refusedToken: string | undefined
  let renewal: Promise<void> | undefined
  let inCall = false
  let over = false
  let afterCall: (() => void) | undefined
  let tellRenewed: ((login: SignInResult) => void) | undefined

  const adopt: Session['adopt'] = ({ tokenSet, userinfo }, onRenewed) => {
    tellRenewed = onRenewed
    sub = userinfo.sub
    over = false
    afterCall = undefined
    expiresAt = tokenSet.expires_in === undefined ? Infinity : Date.now() + tokenSet.expires_in * 1000
  }

  const tellWhenIdle = () => {
    if (inCall) return
    const tell = afterCall
    afterCall = undefined
    tell?.()
  }

  const end = (onEnded: () => void) => {
    over = true
    afterCall = onEnded
    tellWhenIdle()
  }

  const renew = async () => {
    const login = await signInSilently()
    // Signed out meanwhile, or someone else: the softphone on this page is still the first person's.
    if (over || login.userinfo.sub !== sub) {
      clearTokenSet()
      throw new LoginRequiredError(window.location.pathname)
    }
    adopt(login, tellRenewed)
    renewedAt = Date.now()
    tellRenewed?.(login)
  }

  const renewOnce = () =>
    (renewal ??= renew().finally(() => {
      renewal = undefined
    }))

  const renewNow = () =>
    over
      ? Promise.resolve(false)
      : renewOnce().then(
          () => true,
          () => false
        )

  const getToken = async (refused?: string) => {
    const token = getAccessToken()
    if (refused && refused === token && Date.now() - renewedAt < RENEWED_RECENTLY_MS) return token
    if (refused) refusedToken = refused
    const works = token !== undefined && token !== refusedToken && Date.now() < expiresAt
    if (works && Date.now() < expiresAt - RENEW_BEFORE_MS) return token
    if (over) throw new LoginRequiredError(window.location.pathname)
    const renewed = renewOnce()
    if (works) {
      renewed.catch(() => undefined)
      return token
    }
    try {
      await renewed
    } catch (err) {
      // Once: a second sign-in would replace the first one, already on its way.
      if (err instanceof LoginRequiredError && !over) end(onLoginRequired)
      throw err
    }
    return getAccessToken()!
  }

  const setInCall = (value: boolean) => {
    inCall = value
    tellWhenIdle()
  }

  return { adopt, getToken, renewNow, end, setInCall }
}
