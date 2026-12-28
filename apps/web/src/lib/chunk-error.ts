// A part of the app's own code that did not download. Browsers throw plain errors with their own
// wording, and they remember a failed import, so only reloading the page fetches it again.
export function isChunkLoadError(error: unknown): boolean {
  // raw-error-ok: matched against the browsers' chunk-failure wording, never shown to the user
  const text = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /dynamically imported module|failed to fetch dynamically|loading chunk|importing a module script failed|chunkloaderror|unable to preload css/i.test(text);
}
