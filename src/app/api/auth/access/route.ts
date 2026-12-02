import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { completeLogin } from "@/lib/auth/login-response";
import {
	ACCESS_JWT_HEADER,
	findUserForAccessEmail,
	isAccessConfigured,
	resolveAccessRedirect,
	verifyAccessJwt,
} from "@/lib/auth/cf-access";
import { ACCESS_SIGN_IN_MARKER } from "@/lib/auth/access-marker";

/** Exchanges a verified Cloudflare Access identity for a Mailflare session. Not found unless Access is configured. */
export async function GET(request: Request) {
	const env = getEnv();
	if (!isAccessConfigured(env)) return NextResponse.json({ error: "Not found" }, { status: 404 });
	const url = new URL(request.url);
	const fallback = new URL("/login?sso=failed", url);

	const email = await verifyAccessJwt(env, request.headers.get(ACCESS_JWT_HEADER));
	if (!email) return NextResponse.redirect(fallback);
	const user = await findUserForAccessEmail(env, email);
	if (!user) return NextResponse.redirect(fallback);

	const response = await completeLogin(env, request, user.id, { redirectTo: resolveAccessRedirect(url.searchParams.get("next"), url.origin) });
	// Readable by the page for two minutes: tells it to fetch its own copy of this session's token (AccessSessionBridge).
	response.cookies.set(ACCESS_SIGN_IN_MARKER, "1", {
		httpOnly: false,
		secure: process.env.NODE_ENV === "production",
		sameSite: "lax",
		path: "/",
		maxAge: 120,
	});
	return response;
}
