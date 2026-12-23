// What an empty page body says. A guest opening a never-published page is told it is not published
// yet, because there may be a whole draft and "empty" would be wrong. Editors are invited to start writing.
export function bodyEmptyMessageKey(opts: { canEdit: boolean; neverPublished?: boolean }): string {
  if (opts.canEdit) return "page.emptyEditable";
  return opts.neverPublished ? "page.emptyUnpublished" : "page.empty";
}
