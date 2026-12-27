import type { ReactNode } from "react";
import { Navigate, Route, Routes, useLocation, useParams } from "react-router-dom";

// An address under a settings area that names no tab goes back to the area's root, where the index route
// picks the first tab this person can open.
function ToAreaRoot() {
  const { pathname } = useLocation();
  const rest = (useParams()["*"] ?? "").replace(/\/+$/, "");
  const path = pathname.replace(/\/+$/, "");
  return <Navigate to={path.slice(0, path.length - rest.length).replace(/\/+$/, "")} replace />;
}

/** The routes of one settings area (workspace, account or space): its layout, its tabs and the fallback. */
export function SettingsRoutes({ layout, index, children }: { layout: ReactNode; index: ReactNode; children: ReactNode }) {
  return (
    <Routes>
      <Route element={layout}>
        <Route index element={index} />
        {children}
        <Route path="*" element={<ToAreaRoot />} />
      </Route>
    </Routes>
  );
}
