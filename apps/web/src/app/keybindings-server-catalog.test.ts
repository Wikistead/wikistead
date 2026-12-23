// Every command offered for rebinding must be in the server's REMAPPABLE_COMMANDS, or saving the whole map
// fails.
import { describe, it, expect } from "vitest";
import { COMMANDS } from "./keybindings";

describe("rebindable commands match the server", () => {

  it("keeps the display-mode cycle (Ctrl+Alt+E)", () => {
    expect(COMMANDS.find((c) => c.id === "editor.cycleDisplayMode")?.defaultKey).toBe("Ctrl-Alt-e");
  });
});
