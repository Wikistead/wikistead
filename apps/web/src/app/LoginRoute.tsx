import { useEffect } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { safeReturnTo } from "../data/return-to";
import { useSession } from "../session/SessionProvider";
import { FullPageLoader } from "../ui/FullPageLoader";
import { LoginScreen } from "./LoginScreen";
import { SetupGate } from "./SetupScreen";

/**
 * The `/login` address. Someone already signed in goes on to the app, or to `returnTo`. With another query (a refused sign-in's
 * `?error=`, and anything added later) the screen stays, because it has something to say.
 */
export function LoginRoute() {
  const { status, devMode } = useSession();
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  if (params.has("returnTo") && !params.has("error")) {
    if (status === "loading") return <FullPageLoader />;
    if (status === "authed" && !devMode) return <Leave to={safeReturnTo(params.get("returnTo"))} />;
  }
  if (!search) {
    if (status === "loading") return <FullPageLoader />;
    // The dev token is a stand-in, not a session, so the form stays reachable in development.
    if (status === "authed" && !devMode) return <Navigate to="/" replace />;
  }
  return <SetupGate><LoginScreen /></SetupGate>;
}

// A full navigation: the address may be a page the server draws, which the router does not know.
function Leave({ to }: { to: string }) {
  useEffect(() => { window.location.replace(to); }, [to]);
  return <FullPageLoader />;
}
