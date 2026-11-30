// OMP 19.3.0 removed the `google-antigravity` OAuth registration (its account
// flow became the `agy`-subprocess-based `antigravity-cli` provider, which
// expects a different credential format). zproxy's official hop keeps using
// the stored `google-antigravity` OAuth rows, so re-register the provider
// here with a refresh that reuses the new module's implementation (same
// Google OAuth client as the removed one). No login support: re-login stays
// an `agy` concern; the rows in the store were minted by it.

export async function registerGoogleAntigravityOAuth() {
	let refreshAgyCredentials;
	try {
		({ refreshAgyCredentials } = await import("@oh-my-pi/pi-ai/providers/antigravity-cli/credentials"));
	} catch (error) {
		if (error?.code === "ERR_MODULE_NOT_FOUND") return;
		throw error;
	}
	const { registerOAuthProvider } = await import("@oh-my-pi/pi-ai/oauth");
	registerOAuthProvider({
		id: "google-antigravity",
		name: "Antigravity",
		login: async () => {
			throw new Error("google-antigravity login is not available in zproxy; use /login antigravity-cli locally and upload the credentials");
		},
		refreshToken: (credentials, signal) => refreshAgyCredentials(credentials, signal),
	});
}
