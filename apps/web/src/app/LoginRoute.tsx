import { Navigate, useLocation } from "react-router-dom";
import { useSession } from "../session/SessionProvider";
import { FullPageLoader } from "../ui/FullPageLoader";
import { LoginScreen } from "./LoginScreen";
import { SetupGate } from "./SetupScreen";

/**
 * The `/login` address. Someone already signed in goes on to the app. With a query (a refused sign-in's
 * `?error=`, and anything added later) the screen stays, because it has something to say.
 */
export function LoginRoute() {
  const { status, devMode } = useSession();
  const { search } = useLocation();
  if (!search) {
    if (status === "loading") return <FullPageLoader />;
    // The dev token is a stand-in, not a session, so the form stays reachable in development.
    if (status === "authed" && !devMode) return <Navigate to="/" replace />;
  }
  return <SetupGate><LoginScreen /></SetupGate>;
}
