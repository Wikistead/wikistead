// The running release for the account menu, read from the server (GET /healthz), never baked into the
// web bundle. Workspace admins also get the commit (GET /admin/version).
import { useQuery } from "@tanstack/react-query";
import { apiFetch, assetUrl } from "../data/apiClient";
import { useSession } from "../session/SessionProvider";

export interface AppVersion { version: string | null; commit: string | null }

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const COMMIT = /^[0-9a-f]{7,40}$/;
const clean = (v: unknown, re: RegExp) => (typeof v === "string" && re.test(v) ? v : null);

export async function fetchAppVersion(token: string, asAdmin: boolean): Promise<AppVersion> {
  if (asAdmin) {
    try {
      const r = await apiFetch<{ version?: unknown; commit?: unknown }>("/admin/version", token);
      if (r && clean(r.version, VERSION)) return { version: clean(r.version, VERSION), commit: clean(r.commit, COMMIT) };
    } catch { /* not an admin after all, or the read failed: the public version below */ }
  }
  const res = await fetch(assetUrl("/healthz"));
  if (!res.ok) throw new Error(`healthz: ${res.status}`);
  const body = (await res.json()) as { version?: unknown };
  return { version: clean(body.version, VERSION), commit: null };
}

export function useAppVersion(asAdmin: boolean) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["app-version", asAdmin],
    queryFn: () => fetchAppVersion(token, asAdmin),
    staleTime: 10 * 60_000,
    retry: false,
  });
}
