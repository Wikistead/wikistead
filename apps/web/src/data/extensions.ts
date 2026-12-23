// The workspace's extension state for the editor (GET /extensions): disabled bundled extensions, the
// frame origin, and installed extensions (without code, which is fetched per frame).
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMutation } from "./mutation";
import type { AssistantText } from "@wikistead/extensions";
import { apiFetch } from "./apiClient";
import { useSession } from "../session/SessionProvider";
import type { Bearer } from "./apiClient";

export interface InstalledExtensionDTO {
  installId: string;
  id: string;
  version: string;
  name: string;
  macros: { kind: "fence" | "directive"; names: string[]; exportFidelity: "preserve" | "degrade"; richEdit: boolean }[];
  importers: { id: string; label: string; accepts: { extensions: string[]; mimeTypes: string[] }; maxBytes: number }[];
}

export interface WorkspaceExtensionsDTO {
  disabledBundled: string[];
  frameOrigin: string | null;
  installed: InstalledExtensionDTO[];
}

export const WORKSPACE_EXTENSIONS_KEY = ["extensions", "workspace"] as const;

export function fetchWorkspaceExtensions(token: Bearer): Promise<WorkspaceExtensionsDTO | null> {
  return apiFetch<WorkspaceExtensionsDTO>("/extensions", token);
}

/** Members only, since the route is member-gated. */
export function useWorkspaceExtensions() {
  const { status, token } = useSession();
  return useQuery({
    queryKey: WORKSPACE_EXTENSIONS_KEY,
    queryFn: () => fetchWorkspaceExtensions(token),
    enabled: status === "authed",
    staleTime: 60_000,
  });
}

/**
 * Disabled bundled extensions for guests and anonymous visitors of public pages
 * (GET /extensions/bundled-switches, no credentials).
 */
export function useBundledSwitches() {
  const { status } = useSession();
  return useQuery({
    queryKey: ["extensions", "bundled-switches"] as const,
    queryFn: () => apiFetch<{ disabledBundled: string[] }>("/extensions/bundled-switches", ""),
    enabled: status !== "authed" && status !== "loading",
    staleTime: 60_000,
    retry: 1,
  });
}

// ── Admin (GET/POST/PUT/DELETE /admin/extensions) ─────────────────────────────────────────────────
export interface ExtensionGrant { capabilities: string[]; domains: string[] }
/** An approval: the full request, and the hash of the AI assistant text that was shown. */
export interface ExtensionApproval extends ExtensionGrant { assistantTextHash: string }

export interface AdminExtensionsDTO {
  bundled: { id: string; name: string; description: string; version: string; enabled: boolean }[];
  installed: {
    id: string; installId: string; name: string; description: string; author: string; license: string; version: string;
    enabled: boolean; revoked: boolean; grantedCapabilities: string[]; grantedDomains: string[];
    macros: string[]; importers: string[]; assistantText: AssistantText | null;
    pending: {
      version: string; addedCapabilities: string[]; addedDomains: string[]; assistantTextChanged: boolean;
      assistantText: AssistantText | null; requested: ExtensionApproval;
    } | null;
  }[];
  limits: { installedCount: number; maxInstalled: number | null; maxPackageBytes: number };
  frameOriginConfigured: boolean;
  signersConfigured: boolean;
}

export interface ExtensionPreviewDTO {
  manifest: { id: string; version: string; name: string; description: string; author: string; license: string };
  requested: ExtensionApproval;
  assistantText: AssistantText | null;
  assistantTextChanged: boolean;
  installedVersion: string | null;
  nameClash: string[];
  codeBytes: number;
}

const ADMIN_KEY = ["extensions", "admin"] as const;

export function useAdminExtensions() {
  const { token } = useSession();
  return useQuery({ queryKey: ADMIN_KEY, queryFn: () => apiFetch<AdminExtensionsDTO>("/admin/extensions", token) });
}

function useInvalidateExtensions() {
  const qc = useQueryClient();
  return () => Promise.all([qc.invalidateQueries({ queryKey: ADMIN_KEY }), qc.invalidateQueries({ queryKey: WORKSPACE_EXTENSIONS_KEY })]);
}

export function usePreviewExtension() {
  const { token } = useSession();
  return useMutation({
    mutationFn: (pkg: unknown) => apiFetch<ExtensionPreviewDTO>("/admin/extensions/preview", token, { method: "POST", body: JSON.stringify({ package: pkg }) }),
  });
}

/** Install a new extension, or upload a new version of an installed one. */
export function useInstallExtension() {
  const { token } = useSession();
  const invalidate = useInvalidateExtensions();
  return useMutation({
    mutationFn: (args: { pkg: unknown; approve: ExtensionApproval; update: string | null }) =>
      apiFetch<unknown>(
        args.update ? `/admin/extensions/${encodeURIComponent(args.update)}/versions` : "/admin/extensions",
        token,
        { method: "POST", body: JSON.stringify({ package: args.pkg, approve: args.approve }) },
      ),
    onSuccess: () => invalidate(),
  });
}

export function useApproveExtensionUpdate() {
  const { token } = useSession();
  const invalidate = useInvalidateExtensions();
  return useMutation({
    mutationFn: (args: { id: string; approve: ExtensionApproval }) =>
      apiFetch<unknown>(`/admin/extensions/${encodeURIComponent(args.id)}/approve-update`, token, { method: "POST", body: JSON.stringify({ approve: args.approve }) }),
    onSuccess: () => invalidate(),
  });
}

export function useSetExtensionEnabled() {
  const { token } = useSession();
  const invalidate = useInvalidateExtensions();
  return useMutation({
    mutationFn: (args: { id: string; enabled: boolean }) =>
      apiFetch<unknown>(`/admin/extensions/${encodeURIComponent(args.id)}/enabled`, token, { method: "PUT", body: JSON.stringify({ enabled: args.enabled }) }),
    onSuccess: () => invalidate(),
  });
}

export function useUninstallExtension() {
  const { token } = useSession();
  const invalidate = useInvalidateExtensions();
  return useMutation({
    mutationFn: (id: string) => apiFetch<null>(`/admin/extensions/${encodeURIComponent(id)}`, token, { method: "DELETE" }),
    onSuccess: () => invalidate(),
  });
}
