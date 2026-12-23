// @vitest-environment happy-dom
//
// Editor.tsx mounts the editable surface only after the connection's first sync. Before that, a
// keystroke would land in the Y.Text the server's content is about to merge into. Covers the
// surfaceIsEditable gate and the full mount sequence with a mocked transport.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { surfaceIsEditable } from "./Editor";
import { mountPublishedView, mountLivePreview } from "./editor-livepreview";
import type { HocuspocusProvider } from "@hocuspocus/provider";

const captured: { opts: Record<string, unknown> | null } = { opts: null };
const providerInstance = { awareness: null, authorizedScope: undefined as string | undefined, on: vi.fn(), off: vi.fn(), destroy: vi.fn() };

vi.mock("@hocuspocus/provider", () => ({
  WebSocketStatus: { Connecting: "connecting", Connected: "connected", Disconnected: "disconnected" },
  HocuspocusProviderWebsocket: class { destroy = vi.fn(); },
  HocuspocusProvider: class {
    constructor(opts: Record<string, unknown>) {
      captured.opts = opts;
      return Object.assign(providerInstance, { configuration: opts }) as unknown as object;
    }
  },
}));

const { connect } = await import("./collab");

type Cb = (arg?: unknown) => void;
const cb = (name: string): Cb => {
  const fn = captured.opts?.[name] as Cb | undefined;
  expect(fn, `connect() does not pass ${name} to the provider`).toBeTypeOf("function");
  return fn!;
};

describe("surfaceIsEditable", () => {
  it("is false for the view surface, synced or not", () => {
    expect(surfaceIsEditable("view", false)).toBe(false);
    expect(surfaceIsEditable("view", true)).toBe(false);
  });

  it("is false for edit until the connection has synced", () => {
    expect(surfaceIsEditable("edit", false)).toBe(false);
  });

  it("is true only when both edit and synced hold", () => {
    expect(surfaceIsEditable("edit", true)).toBe(true);
  });
});

describe("surface mount around the first sync", () => {
  beforeEach(() => {
    captured.opts = null;
    providerInstance.authorizedScope = undefined;
  });

  it("mounts a read-only snapshot before sync and the live surface after", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);

    const c = connect({ url: "ws://x", docName: "d", token: "t" });
    let syncedOnce = false;
    c.onSynced(() => { syncedOnce = true; });

    // Before sync the effect mounts the same read-only surface as "view".
    expect(surfaceIsEditable("edit", syncedOnce)).toBe(false);
    const publishedMd = "# last published title\n\nlast known paragraph.";
    const readOnlyView = mountPublishedView(host, publishedMd);
    // contentEditable is off
    expect(readOnlyView.contentDOM.contentEditable).toBe("false");
    // and the surface is not bound to the collab Y.Text.
    expect(readOnlyView.state.doc.toString()).toBe(publishedMd);
    expect(c.ytext.toString(), "the collab doc is still genuinely empty at this point").toBe("");
    readOnlyView.destroy();

    // The server's content arrives, then the connection reports synced.
    c.ytext.insert(0, "# server content\n\nsynced from the server.");
    cb("onSynced")();
    expect(syncedOnce, "the one-shot latch fired").toBe(true);

    // After sync the effect mounts the interactive surface bound to the synced Y.Text.
    expect(surfaceIsEditable("edit", syncedOnce)).toBe(true);
    const liveView = mountLivePreview(host, c.ytext, c.provider as unknown as HocuspocusProvider);
    expect(liveView.contentDOM.contentEditable).not.toBe("false");
    // The doc is exactly the server's content.
    expect(liveView.state.doc.toString()).toBe("# server content\n\nsynced from the server.");

    // Typing now reaches the shared Y.Text.
    liveView.dispatch({ changes: { from: liveView.state.doc.length, insert: " more." } });
    expect(c.ytext.toString()).toBe("# server content\n\nsynced from the server. more.");

    liveView.destroy();
    c.disconnect();
  });
});
