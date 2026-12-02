# Sign in with Cloudflare Access

Let [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) handle authentication, so people sign in to Mailflare with Google, GitHub, a one-time code or any other identity provider you have set up in Zero Trust, and never type a Mailflare password. It is optional: nothing changes until both variables below are set.

## How it works

Access sits in front of your Mailflare URL. After someone passes its policy, every request carries a signed token in the `Cf-Access-Jwt-Assertion` header. When that header is present, `/login` sends the browser to `/api/auth/access`, which:

1. checks the token's signature against your team's public keys, plus its audience, issuer and expiry;
2. finds the Mailflare account whose email matches the Access email;
3. starts a normal Mailflare session, the same one a password sign-in creates, and opens the inbox.

Accounts are not created by this. The person needs a Mailflare account first, with the same email as their Access login (or a mapping, below). Disabled and deleted accounts cannot sign in. If the token or the account does not match, `/login?sso=failed` shows the normal password form.

**Signing out** ends the Access login too, by going to `/cdn-cgi/access/logout`. Without that, `/login` would sign the person straight back in. If another account is signed in on the same browser, Mailflare switches to it and stays in the app.

## Set it up

1. In Cloudflare Zero Trust, open **Access > Applications**, choose **Add an application > Self-hosted**, and enter your Mailflare hostname. Add a policy that allows the people who should reach it.
2. Copy the application's **Application Audience (AUD) Tag**, and your **team domain** (`<name>.cloudflareaccess.com`, shown in Zero Trust under **Settings**).
3. Set these on the Worker (or in the environment of a Docker install running behind a Cloudflare Tunnel):

| Variable | Required | Purpose |
| --- | --- | --- |
| `CF_ACCESS_TEAM_DOMAIN` | yes | Team domain, for example `example.cloudflareaccess.com` |
| `CF_ACCESS_AUD` | yes | The application's audience tag. Tokens issued for any other application are refused. |
| `CF_ACCESS_IDENTITIES` | no | JSON object that maps an Access email to a different account email, for example `{"login@example.com":"me@mail.example.com"}`. Set only by whoever runs the install; users cannot edit it. |

For a Workers install, add the first two as plain variables (or secrets) in the dashboard under **Settings > Variables and Secrets**, or with `wrangler secret put`.

## What to know before you rely on it

- **Access is the authentication.** A token Cloudflare signed for your application is treated as proof of identity, and Mailflare does not ask for a password or a second factor on top of it. This matches passkey sign-in, which never asks for one either. Put the second factor in your Access policy if you want one.
- **Use identity providers that verify email addresses.** Mailflare trusts the email in the token. Providers such as Google and one-time PIN verify that the person owns it; a provider that lets people enter any email would let them reach any account.
- **Browser-less clients cannot pass an Access login.** App passwords for calendar and contact sync, API keys and anything else that calls Mailflare without a browser cannot complete an Access login, so give the paths they use a **Bypass** or **Service Auth** policy. Those paths still need their own credentials.
- **The page keeps a copy of its session token, as it does after a password sign-in.** Live updates and the account switcher need it, so after an Access sign-in the page asks `/api/auth/access/token` for the token its session cookie already holds and stores it the way a password sign-in does. Scripts on the page can therefore read it. The route returns only the cookie's own token, refuses requests from other sites and answers 404 unless Access is configured.
- **The password form stays available** at `/login?sso=failed` and when adding a second account to the browser. Existing password and passkey rules apply there unchanged.

## Related

- [Deploying to Cloudflare](deploy-cloudflare.md)
- [Security notes](security.md)
- [Docker](deploy-docker.md)
