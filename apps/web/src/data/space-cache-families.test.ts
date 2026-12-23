import { describe, it, expect } from "vitest";
import { SPACE_QUERY_FAMILIES, invalidateSpaces } from "./queries";

describe("every cache that holds a Space is invalidated together", () => {

  it("invalidateSpaces invalidates every family", () => {
    const asked: unknown[] = [];
    invalidateSpaces({ invalidateQueries: (arg: { queryKey: unknown[] }) => asked.push(arg.queryKey[0]) } as never);
    expect(asked.sort()).toEqual([...SPACE_QUERY_FAMILIES].sort());
  });
});
