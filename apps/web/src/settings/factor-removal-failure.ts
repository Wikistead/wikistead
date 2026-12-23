import { ApiError } from "../data/apiClient";

/**
 * Why a factor removal failed. Each case needs different next steps.
 */
export type RemovalFailure =
  /** the user dismissed the browser's prompt, which is not reported as an error */
  | "cancelled"
  /** the last factor of an admin while the admin second-factor policy is on */
  | "lastAdmin"
  /** the server rejected the assertion */
  | "key"
  /** anything else (route, network, no WebAuthn). The key itself is fine */
  | "other";

export function classifyRemovalFailure(e: unknown): RemovalFailure {
  if (e instanceof ApiError) {
    if (e.code === "last_admin_factor") return "lastAdmin";
    // Only `passkey_invalid` means the key itself was rejected.
    return e.code === "passkey_invalid" ? "key" : "other";
  }
  // A dismissed prompt is NotAllowedError, an aborted one AbortError. Match the name, not
  // `instanceof DOMException`: SimpleWebAuthn re-throws a wrapper.
  const name = typeof e === "object" && e !== null && "name" in e ? String((e as { name: unknown }).name) : "";
  if (name === "NotAllowedError" || name === "AbortError") return "cancelled";
  return "other";
}

/**
 * Why a passkey enrolment failed. "Unsupported" is checked before a challenge is issued, so it never uses
 * a slot against the cap.
 */
export type EnrolmentFailure =
  /** the person dismissed the browser's prompt */
  | "cancelled"
  /** this authenticator already holds a credential for this account */
  | "already"
  /** the factor limit was reached */
  | "limit"
  /** anything else */
  | "other";

export function classifyEnrolmentFailure(e: unknown): EnrolmentFailure {
  if (e instanceof ApiError) return e.code === "factor_limit_reached" ? "limit" : "other";
  // SimpleWebAuthn's `excludeCredentials` code, checked first: InvalidStateError alone is ambiguous.
  if (typeof e === "object" && e !== null && "code" in e
    && (e as { code: unknown }).code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED") return "already";
  // Match on the name, as above.
  const name = typeof e === "object" && e !== null && "name" in e ? String((e as { name: unknown }).name) : "";
  return name === "NotAllowedError" || name === "AbortError" ? "cancelled" : "other";
}
