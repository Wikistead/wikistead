// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";

// Calls the real applyVimMono and setLang triggers, with the font loader mocked.
vi.mock("./vim-mono-fonts", () => ({ loadVimMonoFont: vi.fn() }));

describe("both trigger paths load the regional Sarasa Fixed variant", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.documentElement.removeAttribute("data-vim-mono");
    document.documentElement.lang = "en";
  });

  it("applyVimMono(true) loads the current locale's variant", async () => {
    const { loadVimMonoFont } = await import("./vim-mono-fonts");
    const { applyVimMono } = await import("../app/FontProvider");
    document.documentElement.lang = "zh-Hans";
    applyVimMono(true);
    expect(loadVimMonoFont).toHaveBeenCalledWith("zh-Hans", true);
  });

  it("applyVimMono(false) passes on=false through to the loader", async () => {
    const { loadVimMonoFont } = await import("./vim-mono-fonts");
    const { applyVimMono } = await import("../app/FontProvider");
    document.documentElement.lang = "ko";
    applyVimMono(false);
    expect(loadVimMonoFont).toHaveBeenCalledWith("ko", false);
  });

  it("setLang() loads the new locale's variant when vim-mono is active", async () => {
    const { loadVimMonoFont } = await import("./vim-mono-fonts");
    const { setLang } = await import("./index");
    // Already in vim-mono mode, then switching locale.
    document.documentElement.setAttribute("data-vim-mono", "");
    setLang("ko");
    expect(loadVimMonoFont).toHaveBeenCalledWith("ko", true);
  });

  it("setLang() passes on=false when vim-mono is not active", async () => {
    const { loadVimMonoFont } = await import("./vim-mono-fonts");
    const { setLang } = await import("./index");
    document.documentElement.removeAttribute("data-vim-mono");
    setLang("zh-Hans");
    expect(loadVimMonoFont).toHaveBeenCalledWith("zh-Hans", false);
  });
});
