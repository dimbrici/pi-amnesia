/** Pi's SDK can invalidate an extension context without emitting session_shutdown. */
export function isSessionContextActive(ctx: { readonly cwd: string }): boolean {
	try {
		// Pi guards this accessor with the lifetime of the extension runner.
		return typeof ctx.cwd === "string";
	} catch {
		return false;
	}
}
