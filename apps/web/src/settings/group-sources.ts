// Whether a screen offers groups: only when the workspace can have groups, or they already hold roles.
// Hidden while loading, shown if the query fails (a network error shouldn't remove the control).
// Display only, since the server decides every group grant.
export function groupsOffered(
  answer: { available: boolean } | null | undefined,
  answerFailed: boolean,
  groupsAlreadyListed: boolean,
): boolean {
  return answerFailed || answer?.available === true || groupsAlreadyListed;
}
