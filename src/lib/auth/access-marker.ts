/**
 * Set by /api/auth/access for two minutes after a Cloudflare Access sign-in, readable by the page. It tells the page
 * to replace any session token left over from an earlier sign-in with the one the new session cookie carries.
 */
export const ACCESS_SIGN_IN_MARKER = "mf_access_sso";
