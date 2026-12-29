// Where to go after sign-in, taken from the address: only a path on this origin, and "/" for anything else.
// The same rule as apps/server/src/auth/return-to.ts.
export function safeReturnTo(input: unknown): string {
  if (typeof input !== "string" || !input.startsWith("/")) return "/";
  // "//host" and "/\host" lead to another site.
  if (input.startsWith("//") || input.startsWith("/\\")) return "/";
  // A browser drops control characters from an address, so they could hide such a host.
  if (/[\x00-\x1f\x7f]/.test(input)) return "/";
  return input;
}
