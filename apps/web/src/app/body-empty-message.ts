// What an empty page body says. On a never-published page everyone is told it is not published yet,
// because there may be a whole draft and "empty" would be wrong. Otherwise editors are invited to start writing.
export function bodyEmptyMessageKey(opts: { canEdit: boolean; neverPublished?: boolean }): string {
  if (opts.neverPublished) return "page.emptyUnpublished";
  return opts.canEdit ? "page.emptyEditable" : "page.empty";
}
