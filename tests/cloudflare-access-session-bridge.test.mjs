import assert from "node:assert/strict";
import test, { after } from "node:test";
import { loadFixture } from "./helpers/fixtures.mjs";
import { loadComponent } from "./helpers/dom-component.mjs";

const { AccessSessionBridge } = await loadComponent("src/components/auth/access-session-bridge.tsx", {
	"@/hooks/use-current-user": "export async function fetchSessionInfo() { return globalThis.__info; }",
	"@/lib/auth/client": `
export function getClientSessionToken() { return globalThis.__token ?? null; }
export function setClientSessionToken(token) { globalThis.__token = token; globalThis.__sets.push(token); }`,
	"@/lib/auth/access-marker": 'export const ACCESS_SIGN_IN_MARKER = "mf_access_sso";',
});

// React reads the DOM at import time, so it loads after loadComponent has installed the JSDOM window.
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");

async function run(t, { info = { status: 200, accessSignIn: true }, token = null, marker = false, status = 200, body = { token: "cookie-token" } } = {}) {
	globalThis.__info = info;
	globalThis.__token = token;
	globalThis.__sets = [];
	globalThis.__calls = [];
	document.cookie = marker ? "mf_access_sso=1; Path=/" : "mf_access_sso=; Path=/; Max-Age=0";
	globalThis.fetch = async (url, init) => {
		globalThis.__calls.push({ url, init });
		return { ok: status === 200, status, async json() { return body; } };
	};
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => { await act(async () => root.unmount()); container.remove(); });
	await act(async () => { root.render(createElement(AccessSessionBridge)); });
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
}

test("without Access sign-in nothing is requested, with or without a token or marker", async (t) => {
	for (const options of [{}, { marker: true }, { token: "existing" }, { info: { status: 200 }, marker: true }]) {
		await run(t, { ...options, info: options.info ?? { status: 200, accessSignIn: false } });
		assert.equal(globalThis.__calls.length, 0);
		assert.deepEqual(globalThis.__sets, []);
	}
});

test("no session information, or an unauthenticated one: nothing is requested", async (t) => {
	await run(t, { info: null });
	await run(t, { info: { status: 401 } });
	assert.equal(globalThis.__calls.length, 0);
});

test("no local token: the page fetches its copy of the cookie's token, by cookie and not by Bearer", async (t) => {
	await run(t);
	assert.equal(globalThis.__calls.length, 1);
	assert.equal(globalThis.__calls[0].url, "/api/auth/access/token");
	assert.equal(globalThis.__calls[0].init.method, "POST");
	assert.equal(globalThis.__calls[0].init.headers, undefined, "no Authorization header is added");
	assert.deepEqual(globalThis.__sets, ["cookie-token"]);
});

test("a local token and no fresh Access sign-in: nothing is fetched", async (t) => {
	await run(t, { token: "existing" });
	assert.equal(globalThis.__calls.length, 0);
	assert.deepEqual(globalThis.__sets, []);
});

test("right after an Access sign-in a stale local token is replaced and the marker is cleared", async (t) => {
	await run(t, { token: "stale-from-password-login", marker: true });
	assert.equal(globalThis.__calls.length, 1);
	assert.deepEqual(globalThis.__sets, ["cookie-token"]);
	assert.doesNotMatch(document.cookie, /mf_access_sso=1/, "the marker cookie is gone");
});

test("a refused request leaves the local state alone", async (t) => {
	await run(t, { status: 401, body: { error: "Unauthorized" } });
	assert.equal(globalThis.__calls.length, 1);
	assert.deepEqual(globalThis.__sets, []);
	assert.equal(globalThis.__token, null);
});

const routeFixture = await loadFixture({
	name: "access-token-route",
	entryPoint: "src/app/api/auth/access/token/route.ts",
	mocks: {
		"next/server": "export const NextResponse={json:(data,init)=>Response.json(data,init)};",
		"next/headers": "export async function cookies(){return {get:(name)=>globalThis.tokenRoute.cookie&&name==='ep_session'?{value:globalThis.tokenRoute.cookie}:undefined}}",
		"@/lib/cloudflare": "export function getEnv(){return globalThis.tokenRoute.env}",
		"@/lib/auth/cookies": "export async function getCurrentUser(){return globalThis.tokenRoute.user}",
		"@/lib/auth/session": "export const SESSION_COOKIE='ep_session'",
		"@/lib/auth/cf-access": "export const isAccessConfigured=(env)=>!!env.CF_ACCESS_TEAM_DOMAIN&&!!env.CF_ACCESS_AUD",
	},
});
const { POST } = await routeFixture.import();
after(() => { delete globalThis.tokenRoute; routeFixture.dispose(); });

const configured = { CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", CF_ACCESS_AUD: "aud" };
function ask({ env = configured, user = { id: "u1" }, cookie = "cookie-token", headers = {} } = {}) {
	globalThis.tokenRoute = { env, user, cookie };
	return POST(new Request("https://mail.example.com/api/auth/access/token", { method: "POST", headers }));
}

test("the token route answers only when Access is configured", async () => {
	assert.equal((await ask({ env: {} })).status, 404);
});

test("the token route returns the cookie's own token, uncached", async () => {
	const response = await ask();
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("Cache-Control"), "no-store");
	assert.deepEqual(await response.json(), { token: "cookie-token" });
});

test("the token route refuses a Bearer request, an unknown session and a missing cookie", async () => {
	assert.equal((await ask({ headers: { Authorization: "Bearer other-token" } })).status, 401);
	assert.equal((await ask({ user: null })).status, 401);
	assert.equal((await ask({ cookie: "" })).status, 401);
});
