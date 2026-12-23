import { describe, expect, it } from "vitest";
import { viewTaskRevertChange } from "./view-task-revert";

// The optimistic tick is restored from the server's text.
describe("viewTaskRevertChange", () => {
  it("puts a tick the server never stored back to unchecked", () => {
    const view = "- [x] ship it"; // the optimistic flip
    const server = "- [ ] ship it";
    expect(viewTaskRevertChange(view, server, 0)).toEqual({ from: 3, to: 4, insert: " " });
  });

  it("puts an untick back to checked", () => {
    expect(viewTaskRevertChange("a\n- [ ] one\n- [ ] two", "a\n- [ ] one\n- [x] two", 1))
      .toEqual({ from: 15, to: 16, insert: "x" });
  });

  it("does nothing when the view already agrees with the server", () => {
    expect(viewTaskRevertChange("- [ ] ship it", "- [ ] ship it", 0)).toBeNull();
  });

  it("does nothing when the server text has no such task", () => {
    expect(viewTaskRevertChange("- [x] ship it", "no tasks here", 0)).toBeNull();
  });

  it("does nothing when the view has no such task", () => {
    expect(viewTaskRevertChange("no tasks", "- [ ] ship it", 0)).toBeNull();
  });
});
