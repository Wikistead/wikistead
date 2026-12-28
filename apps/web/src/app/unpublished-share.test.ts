// A share link to a never-published page must not show the recipient "This page is empty." The person
// sharing is told beside the link, and the guest is told that nothing has been published yet.
import { describe, it, expect } from "vitest";
import { bodyEmptyMessageKey } from "./body-empty-message";
import { showDraftLinkNotice } from "../ui/DraftLinkNotice";
import ja from "../i18n/locales/ja.json";

describe("the empty body", () => {
  it("a viewer of a never-published page → nothing published yet", () => {
    expect(bodyEmptyMessageKey({ canEdit: false, neverPublished: true })).toBe("page.emptyUnpublished");
    expect(ja.page.emptyUnpublished).toBe("まだ反映された内容がありません。");
  });
  it("shows empty for a published but empty page and start writing to an editor", () => {
    expect(bodyEmptyMessageKey({ canEdit: false, neverPublished: false })).toBe("page.empty");
    expect(bodyEmptyMessageKey({ canEdit: true, neverPublished: false })).toBe("page.emptyEditable");
  });
  it("does not call a draft empty to its editor either", () => {
    expect(bodyEmptyMessageKey({ canEdit: true, neverPublished: true })).toBe("page.emptyUnpublished");
  });
});

describe("the share section warns before the link is sent", () => {
  it("only on a definite never-published answer", () => {
    expect(showDraftLinkNotice({ publishedAt: null }, false)).toBe(true);
    expect(showDraftLinkNotice({ publishedAt: "2026-12-01T00:00:00Z" }, false)).toBe(false);
    expect(showDraftLinkNotice(undefined, false)).toBe(false);
    expect(showDraftLinkNotice({ publishedAt: null }, true)).toBe(false);
  });
});
