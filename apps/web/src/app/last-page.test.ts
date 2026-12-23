// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from "vitest";
import { readLastPage, recordLastPage, forgetLastPage, clearAllLastPages } from "./last-page";

// "/" reopens the last visited page. This covers the store behind it.
describe("last visited page store", () => {
  beforeEach(() => localStorage.clear());

  it("is keyed per tenant and per member", () => {
    recordLastPage("t1", "alice", "page-a");
    expect(readLastPage("t1", "alice")).toBe("page-a");
    expect(readLastPage("t1", "bob")).toBeNull();
    expect(readLastPage("t2", "alice")).toBeNull();
  });

  it("stores nothing without a member identity", () => {
    recordLastPage("t1", null, "page-a");
    expect(readLastPage("t1", null)).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it("rejects a stored value that is not an id", () => {
    localStorage.setItem("wks:last-page:t1:alice", "../../admin");
    expect(readLastPage("t1", "alice")).toBeNull();
  });

  it("forgets only when the entry still points at the given page", () => {
    recordLastPage("t1", "alice", "page-b");
    forgetLastPage("t1", "alice", "page-a");
    expect(readLastPage("t1", "alice")).toBe("page-b");
    forgetLastPage("t1", "alice", "page-b");
    expect(readLastPage("t1", "alice")).toBeNull();
  });

  it("stores the page id alone, never its title", () => {
    recordLastPage("t1", "alice", "page-a");
    expect(localStorage.getItem("wks:last-page:t1:alice")).toBe("page-a");
  });

  it("sign-out clears every member's entry and nothing else", () => {
    recordLastPage("t1", "alice", "page-a");
    recordLastPage("t2", "bob", "page-b");
    localStorage.setItem("wks.theme", "dark");
    clearAllLastPages();
    expect(readLastPage("t1", "alice")).toBeNull();
    expect(readLastPage("t2", "bob")).toBeNull();
    expect(localStorage.getItem("wks.theme")).toBe("dark");
  });
});
