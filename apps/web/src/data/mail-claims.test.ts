// Which sentence and which control a screen gets when the server sends no mail.
import { describe, it, expect } from "vitest";
import { mailFor } from "./mail-claims";

describe("mailFor", () => {
  it("swaps the claim and the control only when the server sends no mail", () => {
    expect([mailFor(false).key("dataExport.hint"), mailFor(true).key("dataExport.hint")]).toEqual(["dataExport.hint", "dataExport.hintNoMail"]);
    expect([mailFor(false).pick("a", "b"), mailFor(true).pick("a", "b")]).toEqual(["a", "b"]);
  });
});
