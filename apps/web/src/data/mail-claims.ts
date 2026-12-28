// Every sentence or control that says mail is sent, and what stands in its place on a server that sends
// none. Screens do not choose for themselves: they ask `key()` for the sentence and `pick()` for the
// control. mail-claims.test.ts goes red when a string about mail is in none of the lists here or there.

/** Claim → replacement. A claim key may only be written as an argument of `key()`. */
export const MAIL_CLAIMS = {
  "accountDeletionSettings.emailOffer": "accountDeletionSettings.emailUnavailable",
  "accountDeletionSettings.emailSend": "accountDeletionSettings.emailUnavailable",
  "accountDeletionSettings.emailSent": "accountDeletionSettings.emailUnavailable",
  "adminWorkspace.pointMail": "adminWorkspace.pointNoMail",
  "auth.inviteLinkRequested": "auth.inviteLinkRequestedNoMail",
  "auth.resetRequestBody": "auth.resetNoMail",
  "auth.resetRequestSubmit": "auth.resetNoMail",
  "auth.resetSent": "auth.resetNoMail",
  "dataExport.hint": "dataExport.hintNoMail",
  "dataExport.pending": "dataExport.preparingNoMail",
  "dataExport.requested": "dataExport.preparingNoMail",
  "inviteLink.denyBody": "inviteLink.denyBodyNoMail",
  "members.inviteDialogBody": "members.inviteDialogBodyNoMail",
  "members.inviteEmailRequired": "members.inviteEmailWhyNoMail",
  "members.inviteEmailWhy": "members.inviteEmailWhyNoMail",
  "members.inviteLinkMintMail": "members.inviteLinkMint",
  "members.sendInvite": "members.createInvite",
  "members.sendInvites": "members.createInvite",
  "tenantBranding.defaultLangHint": "account.notifications.noMail",
} as const;

export type MailClaim = keyof typeof MAIL_CLAIMS;

/** What one send actually did, as the server reported it. */
export function inviteOutcomeKey(emailed: boolean): string {
  return emailed ? "members.emailed" : "members.notEmailed";
}

export interface Mail {
  /** The locale key to show for a claim. */
  key: (claim: MailClaim) => string;
  /** The first value where mail works, the second where the server sends none. */
  pick: <A, B>(withMail: A, without: B) => A | B;
}

/** `off` is the server's statement that it sends no mail. */
export function mailFor(off: boolean): Mail {
  return {
    key: (claim) => (off ? MAIL_CLAIMS[claim] : claim),
    pick: (withMail, without) => (off ? without : withMail),
  };
}
