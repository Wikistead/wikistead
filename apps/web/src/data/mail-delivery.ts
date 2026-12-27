import { useEntitlements } from "./queries";
import { mailFor, type Mail } from "./mail-claims";

/**
 * The signed-in screens' view of whether the server sends mail. Only an explicit `false` counts: not
 * loaded yet, or an older server, reads as sending. Screens before sign-in use `mailFor` with the
 * statement from the sign-in options.
 */
export function useMail(): Mail {
  return mailFor(useEntitlements().data?.mailDelivery === false);
}
