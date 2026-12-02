import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getEnv } from "@/lib/cloudflare";
import { getCurrentUser } from "@/lib/auth/cookies";
import { SESSION_COOKIE } from "@/lib/auth/session";
import { isAccessConfigured } from "@/lib/auth/cf-access";

/**
 * Hands the page the session token it already holds as an httpOnly cookie.
 *
 * A password sign-in returns its token in the response and the page keeps a copy in localStorage; the realtime
 * socket and the account switcher only start when that copy exists. Access sign-in is a redirect that sets only the
 * cookie, so the page asks for the copy here. It is the token the cookie carries (no new session), it answers only
 * the cookie's own session, and getCurrentUser checks the origin of a POST, so another site cannot call it.
 */
export async function POST(request: Request) {
	const env = getEnv();
	if (!isAccessConfigured(env)) return NextResponse.json({ error: "Not found" }, { status: 404 });
	// A Bearer header would make getCurrentUser answer for that token; this route is for the cookie's session only.
	if (request.headers.get("Authorization")) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	const user = await getCurrentUser(env, request);
	const token = (await cookies()).get(SESSION_COOKIE)?.value;
	if (!user || !token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	return NextResponse.json({ token }, { headers: { "Cache-Control": "no-store" } });
}
