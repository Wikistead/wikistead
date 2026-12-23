// A mount function the core calls after building the host, so that a package can add routes of its
// own. By default nothing is registered. The host type is left generic; the caller defines it.
export type CloudMount<Host = unknown> = (host: Host) => Promise<void> | void

let _mount: CloudMount | null = null

export function registerCloudModules<Host = unknown>(mount: CloudMount<Host>): void {
  _mount = mount as CloudMount
}

// Null when nothing is registered.
export function getCloudModules(): CloudMount | null {
  return _mount
}

// Test-only: restore the default (nothing registered).
export function resetCloudModules(): void {
  _mount = null
}
