import { authFetch, clearClientSessionToken, setClientSessionToken } from "@/lib/auth/client";
import { setAppBadgeCount } from "@/lib/push/app-badge";

/**
 * Returns true when another signed-in account on this browser took over. Behind Cloudflare Access with no other
 * account to take over, it leaves for the Access sign-out instead, so the promise never settles: the caller's own
 * navigation to /login must not start a new sign-in before that page loads.
 */
export async function logoutClientSession(): Promise<boolean> {
	let nextToken: string | undefined;
	let accessLogout: string | undefined;
	try {
		const response = await authFetch("/api/auth/logout", {
			method: "POST",
			redirectOnUnauthorized: false,
		});
		const body = (await response.json().catch(() => null)) as { token?: string; accessLogout?: string } | null;
		nextToken = body?.token;
		accessLogout = body?.accessLogout;
	} catch {
		// Local logout must complete even when the server request is unavailable.
	} finally {
		clearClientSessionToken();
		setAppBadgeCount(0);
	}
	if (!nextToken && accessLogout?.startsWith("/")) {
		window.location.assign(accessLogout);
		return new Promise<boolean>(() => {});
	}
	if (!nextToken) return false;
	setClientSessionToken(nextToken);
	return true;
}
