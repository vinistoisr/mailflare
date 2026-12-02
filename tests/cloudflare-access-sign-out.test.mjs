import assert from "node:assert/strict";
import test, { after } from "node:test";
import { loadFixture } from "./helpers/fixtures.mjs";

const routeFixture = await loadFixture({
	name: "access-sign-out-route",
	entryPoint: "src/app/api/auth/logout/route.ts",
	mocks: {
		"next/server": `export const NextResponse={json:(data,init)=>{const r=Response.json(data,init);r.cookies={set(){}};return r}};`,
		"next/headers": "export async function cookies(){return {get:()=>undefined}}",
		"@/lib/cloudflare": "export function getEnv(){return globalThis.signOut.env}",
		"@/lib/auth/session": "export const SESSION_COOKIE='ep_session'; export async function getUserFromSession(){return null} export async function deleteSession(){}",
		"@/lib/auth/accounts": "export const ACCOUNTS_COOKIE='ep_accounts'; export const cookieOptions=()=>({}); export const parseAccountTokens=()=>[]; export const serializeAccountTokens=()=>''; export async function resolveAccounts(){return globalThis.signOut.remaining}",
		"@/lib/auth/activity": "export async function recordAuthActivity(){}",
		"@/lib/auth/origin": "export const hasValidSessionMutationOrigin=()=>true",
		"@/lib/auth/cf-access": "export const ACCESS_LOGOUT_PATH='/cdn-cgi/access/logout'; export const isAccessConfigured=(env)=>!!env.CF_ACCESS_TEAM_DOMAIN&&!!env.CF_ACCESS_AUD",
	},
});
const { POST } = await routeFixture.import();

const clientFixture = await loadFixture({
	name: "access-sign-out-client",
	entryPoint: "src/lib/auth/logout.ts",
	mocks: {
		"@/lib/auth/client": `export async function authFetch(){return globalThis.signOutClient.response}
			export function clearClientSessionToken(){globalThis.signOutClient.cleared+=1}
			export function setClientSessionToken(token){globalThis.signOutClient.stored=token}`,
		"@/lib/push/app-badge": "export function setAppBadgeCount(){}",
	},
});
const { logoutClientSession } = await clientFixture.import();

after(() => {
	delete globalThis.signOut;
	delete globalThis.signOutClient;
	delete globalThis.window;
	routeFixture.dispose();
	clientFixture.dispose();
});

const access = { CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", CF_ACCESS_AUD: "aud" };
async function signOut(env, remaining = []) {
	globalThis.signOut = { env, remaining };
	return (await POST(new Request("https://mail.example.com/api/auth/logout", { method: "POST" }))).json();
}

test("without Access the sign-out answer is unchanged", async () => {
	assert.deepEqual(await signOut({}), { ok: true });
	assert.deepEqual(await signOut({ CF_ACCESS_AUD: "aud" }), { ok: true });
});

test("behind Access, the answer names the Access sign-out when no other account takes over", async () => {
	assert.deepEqual(await signOut(access), { ok: true, accessLogout: "/cdn-cgi/access/logout" });
});

test("another signed-in account still takes over, with no Access sign-out", async () => {
	assert.deepEqual(await signOut(access, [{ token: "next-token" }]), { ok: true, token: "next-token", redirect: "/inbox" });
});

function clientSession(body) {
	const navigations = [];
	globalThis.window = { location: { assign: (url) => navigations.push(url) } };
	globalThis.signOutClient = { response: { json: async () => body }, cleared: 0, stored: undefined };
	return navigations;
}

test("the client leaves for the Access sign-out and does not return", async () => {
	const navigations = clientSession({ ok: true, accessLogout: "/cdn-cgi/access/logout" });
	const outcome = await Promise.race([logoutClientSession().then(() => "settled"), new Promise((resolve) => setTimeout(() => resolve("pending"), 50))]);
	assert.equal(outcome, "pending", "the caller's own navigation to /login must not run");
	assert.deepEqual(navigations, ["/cdn-cgi/access/logout"]);
	assert.equal(globalThis.signOutClient.cleared, 1, "the local token is cleared first");
});

test("the client does not navigate when the server names no Access sign-out", async () => {
	const navigations = clientSession({ ok: true });
	assert.equal(await logoutClientSession(), false);
	assert.deepEqual(navigations, []);
});

test("a takeover by another account stays in the app", async () => {
	const navigations = clientSession({ ok: true, token: "next-token", redirect: "/inbox" });
	assert.equal(await logoutClientSession(), true);
	assert.equal(globalThis.signOutClient.stored, "next-token");
	assert.deepEqual(navigations, []);
});

test("an offsite sign-out target is ignored", async () => {
	const navigations = clientSession({ ok: true, accessLogout: "https://evil.example/logout" });
	assert.equal(await logoutClientSession(), false);
	assert.deepEqual(navigations, []);
});
