import { describe, expect, it } from "vitest";
import { parseDocName } from "../authenticate.js";
import { isExpectedRefusal } from "../hook-capture.js";

const id = "11111111-1111-4111-8111-111111111111";

const errorOf = (name: string): string => {
  try {
    parseDocName(name);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("the name was accepted");
};

describe("a document name from somebody who has not signed in", () => {
  it.each([298, 998])("is refused quickly, 200 times with %i characters", (length) => {
    const half = Math.floor((length - 3) / 6);
    const name = `t:a${":p:".repeat(half)}${":x:".repeat(half)}\n`;
    const started = performance.now();
    for (let i = 0; i < 200; i++) expect(() => parseDocName(name)).toThrow("bad document name");
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("is not repeated in the error", () => {
    for (const name of ["secret\nforged log line", `t:${id}:q:secret`, `t:${id}:p:${"secret".repeat(1000)}`]) {
      expect(errorOf(name)).toBe(`bad document name: ${name.length} characters`);
      expect(isExpectedRefusal(new Error(errorOf(name))), "not reported as a failure of the server").toBe(true);
    }
  });

  it("has ids without spaces and colons", () => {
    for (const name of [`t:a b:p:${id}`, `t:${id}:p:a\n`, `t:${id}:p:a:b`, `t:${id}:p:a:x:`, `t:${id}:p:a:x:1\n`, `t:${id}:p:${id}:x:1 2`]) {
      expect(() => parseDocName(name), JSON.stringify(name)).toThrow("bad document name");
    }
  });
});

describe("the names in use", () => {
  it.each(["42", "y4294967295.4294967295", "y4294967295.4294967295:size.width", `y4294967295.4294967295:${"part.".repeat(20)}`])(
    "allow a temporary room for the block %s", (anchor) => {
      expect(parseDocName(`t:${id}:p:${id}:x:${anchor}`)).toEqual({ tenantId: id, pageId: id, ephemeral: true });
    });

  it("allow a page", () => {
    expect(parseDocName(`t:${id}:p:${id}`)).toEqual({ tenantId: id, pageId: id, ephemeral: false });
  });
});
