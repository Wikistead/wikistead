// The Hocuspocus onAuthenticate hook.
//
// Hocuspocus merges the hook's return value into `context` only. The Connection takes its read-only
// flag from `payload.connection.readOnly`. Setting that field is what actually refuses writes from
// read-only principals.
import type { onAuthenticatePayload } from "@hocuspocus/server";
import type IORedis from "ioredis";
import { authenticate, type AuthResult } from "./authenticate.js";
import { readConnectCaps, guestConnectRateAllowed } from "./abuse-rate.js";

export function makeOnAuthenticate(rateValkey: IORedis) {
  return async function onAuthenticate(payload: onAuthenticatePayload): Promise<AuthResult> {
    const result = await authenticate({ token: payload.token, documentName: payload.documentName });
    // Guest connect rate limit, applied after authentication. Members are not limited.
    if (result.principal.kind === "guest") {
      const caps = await readConnectCaps(result.principal.tenantId);
      const allowed = await guestConnectRateAllowed(rateValkey, caps, {
        tenantId: result.principal.tenantId,
        shareLinkId: result.principal.shareLinkId,
        anonId: result.principal.anonId,
      });
      if (!allowed) throw new Error("forbidden: connection rate limited"); // does not echo the limit
    }
    // Assigned unconditionally so a writable principal never depends on the library default.
    payload.connection.readOnly = result.readOnly;
    return result;
  };
}
