import { eq, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { users } from "@/db/schema";

/**
 * Cloudflare Access sign-in.
 *
 * Access sits in front of the app and adds a signed JWT (`Cf-Access-Jwt-Assertion`) to every request it lets
 * through. When `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` are both set, a verified token signs the matching
 * account in without a password. Nothing here runs when either variable is unset.
 */
export const ACCESS_JWT_HEADER = "Cf-Access-Jwt-Assertion";
/** Ends the Access login for this hostname; Access serves it at every protected origin. */
export const ACCESS_LOGOUT_PATH = "/cdn-cgi/access/logout";

type AccessEnv = Pick<CloudflareEnv, "CF_ACCESS_TEAM_DOMAIN" | "CF_ACCESS_AUD">;
type Jwk = JsonWebKey & { kid?: string };

let cachedKeys: { teamDomain: string; keys: Jwk[]; fetchedAt: number } | undefined;
const KEY_TTL_MS = 60 * 60 * 1000;
/** Access rotates its keys rarely; an unknown key id may force a refetch at most this often. */
const KEY_REFRESH_MIN_MS = 60 * 1000;

export function isAccessConfigured(env: AccessEnv): boolean {
	return !!env.CF_ACCESS_TEAM_DOMAIN?.trim() && !!env.CF_ACCESS_AUD?.trim();
}

function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
	const base64 = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
	return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

async function getSigningKeys(teamDomain: string, refresh = false): Promise<Jwk[]> {
	const fresh = cachedKeys?.teamDomain === teamDomain ? cachedKeys : undefined;
	if (fresh && !refresh && Date.now() - fresh.fetchedAt < KEY_TTL_MS) return fresh.keys;
	// A forged token with a made-up key id must not turn into one request to Cloudflare per attempt.
	if (fresh && refresh && Date.now() - fresh.fetchedAt < KEY_REFRESH_MIN_MS) return fresh.keys;
	const response = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`);
	if (!response.ok) throw new Error(`Access certs request failed: ${response.status}`);
	const { keys } = (await response.json()) as { keys: Jwk[] };
	cachedKeys = { teamDomain, keys, fetchedAt: Date.now() };
	return keys;
}

/** Returns the verified Access email, or null when the token is missing, invalid or carries no email. */
export async function verifyAccessJwt(env: AccessEnv, token: string | null | undefined): Promise<string | null> {
	if (!token || !isAccessConfigured(env)) return null;
	const teamDomain = env.CF_ACCESS_TEAM_DOMAIN!.trim();
	const audience = env.CF_ACCESS_AUD!.trim();
	const parts = token.split(".");
	if (parts.length !== 3) return null;
	try {
		const header = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[0]))) as { alg?: string; kid?: string };
		if (header.alg !== "RS256" || !header.kid) return null;
		let jwk = (await getSigningKeys(teamDomain)).find((key) => key.kid === header.kid);
		if (!jwk) jwk = (await getSigningKeys(teamDomain, true)).find((key) => key.kid === header.kid);
		if (!jwk) return null;
		const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
		const valid = await crypto.subtle.verify(
			"RSASSA-PKCS1-v1_5",
			key,
			base64UrlDecode(parts[2]),
			new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
		);
		if (!valid) return null;
		const claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[1]))) as {
			aud?: string | string[];
			iss?: string;
			exp?: number;
			nbf?: number;
			email?: string;
		};
		const now = Math.floor(Date.now() / 1000);
		const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
		if (!audiences.includes(audience)) return null;
		if (claims.iss !== `https://${teamDomain}`) return null;
		if (!claims.exp || claims.exp < now) return null;
		if (claims.nbf && claims.nbf > now + 60) return null;
		return claims.email?.trim().toLowerCase() || null;
	} catch {
		return null;
	}
}

/**
 * Maps an Access identity to an account. `CF_ACCESS_IDENTITIES` is an optional, admin-managed JSON object of
 * Access email to account email, for people whose Access login differs from their Mailflare address. User-editable
 * fields such as the recovery email are never used. Without a mapping, the Access email must equal an account
 * email. Disabled and deleted accounts never match.
 */
export async function findUserForAccessEmail(env: CloudflareEnv, email: string) {
	let mapped: string | undefined;
	try {
		const identities = JSON.parse(env.CF_ACCESS_IDENTITIES || "{}") as Record<string, string>;
		mapped = Object.entries(identities).find(([accessEmail]) => accessEmail.trim().toLowerCase() === email)?.[1];
	} catch {
		return null;
	}
	const accountEmail = (mapped ?? email).trim().toLowerCase();
	const [user] = await getDb(env)
		.select()
		.from(users)
		.where(eq(sql`lower(${users.email})`, accountEmail))
		.limit(1);
	if (!user || user.disabled || user.deletedAt) return null;
	return user;
}

/** A same-origin target for `?next=`; anything else, including `//host` forms, falls back to the inbox. */
export function resolveAccessRedirect(next: string | null, origin: string): URL {
	const fallback = new URL("/inbox", origin);
	if (!next || !next.startsWith("/") || next.startsWith("//") || next.includes("\\")) return fallback;
	try {
		const resolved = new URL(next, origin);
		return resolved.origin === origin ? resolved : fallback;
	} catch {
		return fallback;
	}
}
