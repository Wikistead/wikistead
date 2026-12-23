import { useEffect, useSyncExternalStore } from "react";
import { useSession } from "../session/SessionProvider";
import { fetchExtensionCode } from "../extensions/code";
import { useBundledSwitches, useWorkspaceExtensions } from "../data/extensions";
import { isExtensionStateSettled, markExtensionStateSettled, setDisabledExtensions, subscribeExtensionState } from "../editor/macros/registry";
import { applyInstalledExtensions } from "../extensions/installed";

// How long guest and public pages wait for the extension switches before rendering with all enabled.
export const EXTENSION_STATE_WAIT_MS = 3_000;

// Passes the workspace's extension state to the macro registry. Mounted once at the app root, and open
// editors pick up changes on remount. Guests and public pages get only the bundled switches, since
// installed extensions never run there.
export function ExtensionsApplier() {
  const { token, status } = useSession();
  const member = useWorkspaceExtensions();
  const reader = useBundledSwitches();
  const data = member.data;
  const source = status === "authed" ? member : reader;
  const disabled = source.data?.disabledBundled;
  const key = disabled ? [...disabled].sort().join("\n") : null;
  useEffect(() => {
    if (key === null) return;
    setDisabledExtensions(key === "" ? [] : key.split("\n"));
  }, [key]);

  // On failure, keep every bundled extension on and stop waiting.
  const failed = source.isError;
  useEffect(() => {
    if (failed) markExtensionStateSettled();
  }, [failed]);
  useEffect(() => {
    const t = setTimeout(markExtensionStateSettled, EXTENSION_STATE_WAIT_MS);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    if (!data) return;
    applyInstalledExtensions(data.installed, {
      frameOrigin: data.frameOrigin,
      fetchCode: (installId, version) => fetchExtensionCode(token, installId, version),
    });
  }, [data, token]);
  return null;
}

/** Whether the switches have arrived (or the wait ended). Guest and public bodies mount after this. */
export function useExtensionStateSettled(): boolean {
  return useSyncExternalStore(subscribeExtensionState, isExtensionStateSettled, isExtensionStateSettled);
}
