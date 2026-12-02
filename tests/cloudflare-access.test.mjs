import assert from "node:assert/strict";
import test, { after } from "node:test";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { installSqlite, loadFixture } from "./helpers/fixtures.mjs";

// The module under test only reads these columns, so the mock schema is this small table.
globalThis.accessUsers = sqliteTable("users", { id: text("id"), email: text("email"), disabled: integer("disabled", { mode: "boolean" }), deletedAt: integer("deleted_at", { mode: "timestamp" }) });

const fixture = await loadFixture({
	name: "cloudflare-access",
	entryPoint: "src/lib/auth/cf-access.ts",
	mocks: {
		"@/db": "export function getDb(){return globalThis.accessTest.db}",
		"@/db/schema": "export const users=globalThis.accessUsers",
	},
});
const { ACCESS_JWT_HEADER, findUserForAccessEmail, isAccessConfigured, resolveAccessRedirect, verifyAccessJwt } = await fixture.import();

const realFetch = globalThis.fetch;
const realNow = Date.now;
let sqlite;
after(() => {
	sqlite?.close();
	globalThis.fetch = realFetch;
	Date.now = realNow;
	delete globalThis.accessTest;
	delete globalThis.accessUsers;
	fixture.dispose();
});

const encode = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const generateKey = () => crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
async function publicJwk(pair, kid) {
	return { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid, alg: "RS256", use: "sig" };
}

let team = 0;
// A fresh team domain per test: the module caches signing keys per domain.
function newTeam() {
	team += 1;
	return { CF_ACCESS_TEAM_DOMAIN: `team${team}.cloudflareaccess.com`, CF_ACCESS_AUD: "app-aud" };
}

function serveCerts(keys) {
	const served = { keys, calls: 0 };
	globalThis.fetch = async (url) => {
		assert.match(String(url), /^https:\/\/team\d+\.cloudflareaccess\.com\/cdn-cgi\/access\/certs$/);
		served.calls += 1;
		return Response.json({ keys: served.keys });
	};
	return served;
}

async function sign(pair, { kid = "k1", alg = "RS256", claims = {}, header = {} } = {}, env) {
	const now = Math.floor(Date.now() / 1000);
	const payload = { aud: [env.CF_ACCESS_AUD], iss: `https://${env.CF_ACCESS_TEAM_DOMAIN}`, exp: now + 600, email: "Person@Example.com", ...claims };
	const unsigned = `${encode({ alg, kid, typ: "JWT", ...header })}.${encode(payload)}`;
	const signature = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, Buffer.from(unsigned))).toString("base64url");
	return { unsigned, token: `${unsigned}.${signature}`, signature };
}

async function setup() {
	const env = newTeam();
	const pair = await generateKey();
	const served = serveCerts([await publicJwk(pair, "k1")]);
	return { env, pair, served };
}

test("a valid token returns the lower-cased Access email", async () => {
	const { env, pair } = await setup();
	assert.equal(await verifyAccessJwt(env, (await sign(pair, {}, env)).token), "person@example.com");
});

test("a single-string audience is accepted", async () => {
	const { env, pair } = await setup();
	assert.equal(await verifyAccessJwt(env, (await sign(pair, { claims: { aud: env.CF_ACCESS_AUD } }, env)).token), "person@example.com");
});

test("nothing is verified, and Cloudflare is not contacted, unless both variables are set", async () => {
	const { env, pair, served } = await setup();
	const { token } = await sign(pair, {}, env);
	assert.equal(isAccessConfigured({}), false);
	assert.equal(isAccessConfigured({ CF_ACCESS_TEAM_DOMAIN: env.CF_ACCESS_TEAM_DOMAIN }), false);
	assert.equal(isAccessConfigured({ CF_ACCESS_AUD: "x", CF_ACCESS_TEAM_DOMAIN: "  " }), false);
	assert.equal(await verifyAccessJwt({ CF_ACCESS_TEAM_DOMAIN: env.CF_ACCESS_TEAM_DOMAIN }, token), null);
	assert.equal(await verifyAccessJwt({}, token), null);
	assert.equal(served.calls, 0);
});

test("missing, malformed and unsigned tokens are refused", async () => {
	const { env, pair } = await setup();
	for (const token of [null, undefined, "", "a.b", "a.b.c.d", "not-base64.@@@.@@@"]) {
		assert.equal(await verifyAccessJwt(env, token), null);
	}
	const { unsigned } = await sign(pair, { alg: "none" }, env);
	assert.equal(await verifyAccessJwt(env, `${unsigned}.`), null);
});

test("claims are checked: audience, issuer, expiry, not-before and email", async () => {
	const { env, pair } = await setup();
	const now = Math.floor(Date.now() / 1000);
	const refused = {
		"another application's audience": { aud: ["other-aud"] },
		"another team's issuer": { iss: "https://other.cloudflareaccess.com" },
		expired: { exp: now - 5 },
		"no expiry": { exp: undefined },
		"not yet valid": { nbf: now + 3600 },
		"no email (service token)": { email: undefined },
	};
	for (const [name, claims] of Object.entries(refused)) {
		assert.equal(await verifyAccessJwt(env, (await sign(pair, { claims }, env)).token), null, name);
	}
});

test("only RS256 is accepted, and a header without a key id is refused", async () => {
	const { env, pair } = await setup();
	assert.equal(await verifyAccessJwt(env, (await sign(pair, { alg: "HS256" }, env)).token), null);
	assert.equal(await verifyAccessJwt(env, (await sign(pair, { header: { kid: undefined } }, env)).token), null);
});

test("a tampered payload or a token signed by another key is refused", async () => {
	const { env, pair } = await setup();
	const { unsigned, signature } = await sign(pair, {}, env);
	const [header, payload] = unsigned.split(".");
	const forgedPayload = encode({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), email: "admin@example.com" });
	assert.equal(await verifyAccessJwt(env, `${header}.${forgedPayload}.${signature}`), null);
	const attacker = await generateKey();
	assert.equal(await verifyAccessJwt(env, (await sign(attacker, {}, env)).token), null);
});

test("an unknown key id refetches the keys once, and not more than once a minute", async () => {
	const { env, pair, served } = await setup();
	const rotated = await generateKey();
	const base = realNow();
	let offset = 0;
	Date.now = () => base + offset;
	try {
		assert.equal(await verifyAccessJwt(env, (await sign(pair, {}, env)).token), "person@example.com");
		assert.equal(served.calls, 1);

		// Access publishes a new key; a token signed with it arrives right away. The refetch is held back.
		served.keys = [await publicJwk(pair, "k1"), await publicJwk(rotated, "k2")];
		const newToken = (await sign(rotated, { kid: "k2" }, env)).token;
		assert.equal(await verifyAccessJwt(env, newToken), null);
		assert.equal(served.calls, 1, "a made-up key id cannot trigger a request per attempt");

		offset = 61_000;
		assert.equal(await verifyAccessJwt(env, newToken), "person@example.com");
		assert.equal(served.calls, 2);
		assert.equal(await verifyAccessJwt(env, newToken), "person@example.com");
		assert.equal(served.calls, 2, "known keys come from the cache");
	} finally {
		Date.now = realNow;
	}
});

test("an unreachable certificate endpoint refuses the token instead of throwing", async () => {
	const env = newTeam();
	const pair = await generateKey();
	globalThis.fetch = async () => new Response("down", { status: 503 });
	assert.equal(await verifyAccessJwt(env, (await sign(pair, {}, env)).token), null);
});

test("the redirect target stays on this origin", () => {
	const origin = "https://mail.example.com";
	const inbox = `${origin}/inbox`;
	assert.equal(resolveAccessRedirect(null, origin).href, inbox);
	assert.equal(resolveAccessRedirect("/calendar?view=month", origin).href, `${origin}/calendar?view=month`);
	for (const hostile of ["https://evil.example", "//evil.example", "///evil.example/x", "/\\evil.example", "\\\\evil.example", "javascript:alert(1)", "evil.example"]) {
		assert.equal(resolveAccessRedirect(hostile, origin).href, inbox, hostile);
	}
	// A path that merely looks like a host is still a path on this origin.
	assert.equal(resolveAccessRedirect("/.//evil.example", origin).origin, origin);
});

test("an Access identity maps to an enabled account", async () => {
	sqlite = installSqlite("accessTest", {
		schema: `CREATE TABLE users (id TEXT, email TEXT, disabled INTEGER, deleted_at INTEGER);
			INSERT INTO users VALUES ('u1','Person@Example.com',0,NULL), ('u2','off@example.com',1,NULL), ('u3','gone@example.com',0,1700000000), ('u4','mapped@example.com',0,NULL)`,
	});
	const env = { CF_ACCESS_IDENTITIES: JSON.stringify({ "Login@Corp.test": "mapped@example.com" }) };
	assert.equal((await findUserForAccessEmail(env, "person@example.com"))?.id, "u1", "account email, any case");
	assert.equal((await findUserForAccessEmail(env, "login@corp.test"))?.id, "u4", "admin-managed mapping");
	assert.equal(await findUserForAccessEmail(env, "off@example.com"), null, "disabled");
	assert.equal(await findUserForAccessEmail(env, "gone@example.com"), null, "deleted");
	assert.equal(await findUserForAccessEmail(env, "nobody@example.com"), null, "unknown");
	assert.equal(await findUserForAccessEmail({ CF_ACCESS_IDENTITIES: "{not json" }, "person@example.com"), null, "a broken mapping fails closed");
	assert.equal(ACCESS_JWT_HEADER, "Cf-Access-Jwt-Assertion");
});

const routeFixture = await loadFixture({
	name: "cloudflare-access-route",
	entryPoint: "src/app/api/auth/access/route.ts",
	mocks: {
		"next/server": "export const NextResponse={json:(data,init)=>Response.json(data,init),redirect:(url)=>new Response(null,{status:307,headers:{Location:String(url)}})};",
		"@/lib/cloudflare": "export function getEnv(){return globalThis.accessRoute.env}",
		"@/lib/auth/login-response": "export async function completeLogin(env,request,userId,options){globalThis.accessRoute.logins.push({userId,options});const r=new Response(null,{status:307,headers:{Location:String(options.redirectTo)}});r.cookies={set(name,value,opts){globalThis.accessRoute.cookies.push({name,value,opts})}};return r}",
		"@/lib/auth/access-marker": "export const ACCESS_SIGN_IN_MARKER='mf_access_sso'",
		"@/lib/auth/cf-access": `export const ACCESS_JWT_HEADER="Cf-Access-Jwt-Assertion";
			export const isAccessConfigured=(env)=>!!env.CF_ACCESS_TEAM_DOMAIN&&!!env.CF_ACCESS_AUD;
			export const verifyAccessJwt=async(env,token)=>token==="good"?"person@example.com":null;
			export const findUserForAccessEmail=async(env,email)=>email==="person@example.com"?{id:"u1"}:null;
			export const resolveAccessRedirect=(next,origin)=>new URL(next??"/inbox",origin);`,
	},
});
const { GET } = await routeFixture.import();
after(() => { delete globalThis.accessRoute; routeFixture.dispose(); });

function visit(env, token, query = "") {
	globalThis.accessRoute = { env, logins: [], cookies: [] };
	return GET(new Request(`https://mail.example.com/api/auth/access${query}`, { headers: token ? { "Cf-Access-Jwt-Assertion": token } : {} }));
}
const configured = { CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", CF_ACCESS_AUD: "aud" };

test("the sign-in route does not exist unless Access is configured", async () => {
	assert.equal((await visit({}, "good")).status, 404);
	assert.equal(globalThis.accessRoute.logins.length, 0);
});

test("without a valid token or a matching account, the password form is shown and no session starts", async () => {
	for (const token of [undefined, "forged"]) {
		const response = await visit(configured, token);
		assert.equal(response.headers.get("Location"), "https://mail.example.com/login?sso=failed");
		assert.equal(globalThis.accessRoute.logins.length, 0);
	}
});

test("a verified identity starts a session and goes to the requested page", async () => {
	const response = await visit(configured, "good", "?next=/calendar");
	assert.equal(response.headers.get("Location"), "https://mail.example.com/calendar");
	assert.deepEqual(globalThis.accessRoute.logins.map((login) => login.userId), ["u1"]);
});

test("a sign-in leaves a short-lived marker the page can read", async () => {
	await visit(configured, "good");
	const [marker, ...others] = globalThis.accessRoute.cookies;
	assert.equal(others.length, 0);
	assert.equal(marker.name, "mf_access_sso");
	assert.equal(marker.opts.httpOnly, false);
	assert.equal(marker.opts.maxAge, 120);
	assert.equal(marker.opts.sameSite, "lax");
});
