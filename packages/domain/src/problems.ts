/**
 * Machine-readable RFC 9457 problem types the web app reacts to. Values are relative URI references, as RFC 9457
 * allows; everything else uses `about:blank`.
 */
export const PROBLEM_TYPES = {
  /** The route needs an ID token issued after a second factor: set one up, then sign in again. */
  mfaRequired: '/problems/mfa-required',
  /** The sign-in is too old for this action: re-authenticate, then retry. */
  reauthRequired: '/problems/reauth-required',
  /** The admin tools need a sign-in with Google (design §4): sign out, then sign in with Google. */
  googleRequired: '/problems/google-required',
  /**
   * A Site Admin approving their own request has not confirmed the warning yet (design §10.2): show it (the detail), then
   * send the decision again with `confirmOwnRequest: true`.
   */
  ownRequestUnconfirmed: '/problems/own-request-unconfirmed',
} as const;

export type ProblemCode = keyof typeof PROBLEM_TYPES;
