import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { AuthGuard } from "@/components/auth/auth-guard";
import { hasAdminAccount } from "@/lib/auth/setup";
import { getUserFromSession, SESSION_COOKIE } from "@/lib/auth/session";
import { getEnv } from "@/lib/cloudflare";
import { ACCESS_JWT_HEADER, isAccessConfigured } from "@/lib/auth/cf-access";
import { authPageMetadata } from "../auth-metadata";
import { LoginClient } from "./login-client";

export const dynamic = "force-dynamic";

export const generateMetadata = () => authPageMetadata("auth.signIn");

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ add?: string; sso?: string }> }) {
	const params = await searchParams;
	const adding = params.add === "1";
	const env = getEnv();
	if (!(await hasAdminAccount(env))) redirect("/setup");
	const cookieStore = await cookies();
	const user = await getUserFromSession(env, cookieStore.get(SESSION_COOKIE)?.value);
	if (user && !user.disabled && !adding) redirect("/inbox");
	// Behind Cloudflare Access (docs/cloudflare-access.md): sign in with the Access identity. `?sso=failed` shows the
	// password form instead, so an Access user without a matching account is not redirected in a loop.
	if (!adding && params.sso !== "failed" && isAccessConfigured(env) && (await headers()).get(ACCESS_JWT_HEADER)) {
		redirect("/api/auth/access");
	}

	return (
		<AuthGuard mode="public" allowAuthenticated={adding}>
			<LoginClient adding={adding} />
		</AuthGuard>
	);
}
