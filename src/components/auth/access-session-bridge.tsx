"use client";

import { useEffect } from "react";
import { fetchSessionInfo } from "@/hooks/use-current-user";
import { getClientSessionToken, setClientSessionToken } from "@/lib/auth/client";
import { ACCESS_SIGN_IN_MARKER } from "@/lib/auth/access-marker";

function hasMarker(): boolean {
	return document.cookie.split("; ").some((part) => part === `${ACCESS_SIGN_IN_MARKER}=1`);
}

/**
 * Cloudflare Access sign-in sets only the httpOnly session cookie, and the realtime socket and the account switcher
 * need the page's own copy of the token. When Access sign-in is on, fetch that copy if it is missing, and again right
 * after an Access sign-in so a token left over from an earlier password sign-in cannot act as another account than
 * the cookie. Does nothing on installs without Access.
 */
export function AccessSessionBridge() {
	useEffect(() => {
		let cancelled = false;
		void (async () => {
			try {
				const info = await fetchSessionInfo();
				if (cancelled || !info?.accessSignIn) return;
				const fresh = hasMarker();
				if (!fresh && getClientSessionToken()) return;
				// Plain fetch: authFetch would add the stale Bearer token, and this call must authenticate by the cookie.
				const response = await fetch("/api/auth/access/token", { method: "POST" });
				if (!response.ok || cancelled) return;
				const { token } = (await response.json()) as { token?: string };
				if (token) setClientSessionToken(token);
				if (fresh) document.cookie = `${ACCESS_SIGN_IN_MARKER}=; Path=/; Max-Age=0; SameSite=Lax`;
			} catch {
				// Realtime is a convenience; the page still works on cookie authentication and polling.
			}
		})();
		return () => {
			cancelled = true;
		};
	}, []);
	return null;
}
