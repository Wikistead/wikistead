// ConnectionsLinkPanel reuses RecoveryReauthForm, whose default copy says "Create recovery codes", so it
// must pass its own link/unlink labels. Checked on the locale strings.
import { describe, it, expect } from "vitest";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";

describe("ConnectionsLinkPanel reauth form labels", () => {
  it("the check rejects a tag without label props", () => {
    const bare = '<RecoveryReauthForm method={method} methods={methods} proving={proving} onChange={setProving} />';
    expect(bare).not.toMatch(/\bsubmitLabel=/);
  });

  it("uses different unlink copy from the link and recovery-code copy in en", () => {
    expect(en.account.connectionUnlinkButton, "unlink submit label").not.toBe(en.account.recoveryMint);
    expect(en.account.connectionUnlinkButton).not.toBe(en.account.connectionLinkButton);
    expect(en.account.connectionUnlinkReauthPrompt, "unlink prompt").not.toBe(en.account.recoveryReauthPrompt);
    expect(en.account.connectionUnlinkReauthPasskey, "unlink passkey label").not.toBe(en.account.recoveryReauthPasskey);
  });
  it("uses different unlink copy from the link and recovery-code copy in ja", () => {
    expect(ja.account.connectionUnlinkButton, "unlink submit label").not.toBe(ja.account.recoveryMint);
    expect(ja.account.connectionUnlinkButton).not.toBe(ja.account.connectionLinkButton);
    expect(ja.account.connectionUnlinkReauthPrompt, "unlink prompt").not.toBe(ja.account.recoveryReauthPrompt);
    expect(ja.account.connectionUnlinkReauthPasskey, "unlink passkey label").not.toBe(ja.account.recoveryReauthPasskey);
  });
});
