// @vitest-environment happy-dom
// Body mentions: typing `@` at a word start opens the host picker and a pick writes
// `[@Name](/members/<id>)`. Emails, pastes and surfaces without the picker do not trigger it. The chip
// is an inline mark that links to the member card only on member surfaces.
import { describe, it, expect, afterEach } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { markdownExtension } from "../markdown-config";
import { memberMentionPicker, type MemberMentionPicker } from "./decorations";
import { mentionTrigger } from "./palette";
import { collectMentions, MEMBER_STATUS_REQUEST_CAP } from "./mention-status";
import { mountPublishedView } from "../editor-livepreview";
import { makeMemberStatusResolver } from "../member-status";
import { eventLabel } from "../../notifications/feedLabels";

const ID = "6f0c2d1e-8b7a-4c3e-9f41-2a5d0e7c9b13";
const OTHER = "11111111-2222-4333-8444-555555555555";
const views: EditorView[] = [];
afterEach(() => { views.splice(0).forEach((v) => v.destroy()); document.body.innerHTML = ""; });

function editor(doc: string, picker: MemberMentionPicker | null) {
  const view = new EditorView({
    state: EditorState.create({ doc, selection: { anchor: doc.length }, extensions: [markdownExtension(), ...(picker ? [memberMentionPicker.of(picker)] : []), mentionTrigger()] }),
    parent: document.body,
  });
  views.push(view);
  return view;
}
const type = (view: EditorView, text: string, userEvent = "input.type") => {
  const at = view.state.selection.main.head;
  view.dispatch({ changes: { from: at, insert: text }, selection: { anchor: at + text.length }, userEvent });
};
function recorder() {
  const calls: ((m: { memberId: string; displayName: string } | null) => void)[] = [];
  const picker: MemberMentionPicker = (onPick) => { calls.push(onPick); };
  return { calls, picker };
}

describe("the @ trigger", () => {
  it("opens the picker at a word start and replaces the typed @ with a mention link on pick", () => {
    const r = recorder();
    const view = editor("Please review, ", r.picker);
    type(view, "@");
    expect(r.calls.length).toBe(1);
    r.calls[0]!({ memberId: ID, displayName: "Alice Tanaka" });
    expect(view.state.doc.toString()).toBe(`Please review, [@Alice Tanaka](/members/${ID})`);
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
  });

  it("at the start of the document and after an opening bracket it fires too", () => {
    for (const doc of ["", "(", "line\n"]) {
      const r = recorder();
      type(editor(doc, r.picker), "@");
      expect(r.calls.length, JSON.stringify(doc)).toBe(1);
    }
  });

  it("does not fire mid-word, as in an email address", () => {
    const r = recorder();
    type(editor("alice", r.picker), "@");
    expect(r.calls.length).toBe(0);
  });

  it("does not fire on paste or without the picker hook", () => {
    const r = recorder();
    type(editor("x ", r.picker), "@", "input.paste");
    expect(r.calls.length).toBe(0);
    const guest = editor("x ", null);
    type(guest, "@");
    expect(guest.state.doc.toString()).toBe("x @");
  });

  it("cancel leaves the typed @ as ordinary text", () => {
    const r = recorder();
    const view = editor("hi ", r.picker);
    type(view, "@");
    r.calls[0]!(null);
    expect(view.state.doc.toString()).toBe("hi @");
  });

  it("a ] in the name is escaped, so the link round-trips", () => {
    const r = recorder();
    const view = editor("", r.picker);
    type(view, "@");
    r.calls[0]!({ memberId: ID, displayName: "A]B" });
    expect(view.state.doc.toString()).toBe(`[@A\\]B](/members/${ID})`);
    expect(collectMentions(view.state).map((m) => m.id)).toEqual([ID]);
  });
});

describe("collectMentions reads the same targets as the server", () => {
  const ids = (doc: string) => collectMentions(EditorState.create({ doc, extensions: [markdownExtension()] })).map((m) => m.id);
  it("counts only exact /members/<uuid> link targets", () => {
    expect(ids(`[@A](/members/${ID}) [@B](https://x.test/members/${ID}) [see /members/${ID}](/p/x) [@C](/members/${ID}/x) [@D](/members/not-a-uuid)`)).toEqual([ID]);
  });
  it("the request cap mirrors the server's", () => { expect(MEMBER_STATUS_REQUEST_CAP).toBe(200); });
});

describe("the chip", () => {
  const host = () => { const h = document.createElement("div"); document.body.appendChild(h); return h; };

  it("links to the member card on member surfaces only", async () => {
    const member = mountPublishedView(host(), `Hi [@Alice](/members/${ID})`, {
      memberStatus: async () => ({ live: new Set([ID]), canView: new Set([ID]) }),
    });
    views.push(member);
    const chip = member.dom.querySelector(".cm-lp-mention") as HTMLElement | null;
    expect(chip?.textContent).toBe("@Alice");
    expect(chip?.getAttribute("data-href")).toBe(`/members/${ID}`);
    // A mark decoration, so the chip's text maps back to doc positions like an ordinary link.
    const textNode = chip!.querySelector("span")!.firstChild!;
    expect(member.posAtDOM(textNode, 0)).toBe("Hi [".length);
    expect(chip!.querySelectorAll("[contenteditable=false]:not(:empty)").length, "no widget content inside the chip").toBe(0);
    expect(chip?.closest(".cm-line")?.textContent).toBe("Hi @Alice");

    const guest = mountPublishedView(host(), `Hi [@Alice](/members/${ID})`);
    views.push(guest);
    const text = guest.dom.querySelector(".cm-lp-mention") as HTMLElement | null;
    expect(text?.textContent).toBe("@Alice");
    expect(text?.hasAttribute("data-href"), "no target on a guest surface").toBe(false);
    expect(text?.classList.contains("cm-lp-link")).toBe(false);
  });

  it("marks unknown ids inert and members without access as not notified", async () => {
    const view = mountPublishedView(host(), `[@Gone](/members/${OTHER}) and [@Bob](/members/${ID})`, {
      memberStatus: async () => ({ live: new Set([ID]), canView: new Set<string>() }),
    });
    views.push(view);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    const chips = Array.from(view.dom.querySelectorAll<HTMLElement>(".cm-lp-mention"));
    const gone = chips.find((c) => c.textContent?.includes("Gone"))!;
    const bob = chips.find((c) => c.textContent?.includes("Bob"))!;
    expect(gone.closest(".cm-lp-mention-inert") ?? gone.querySelector(".cm-lp-mention-inert") ?? (gone.classList.contains("cm-lp-mention-inert") ? gone : null)).not.toBeNull();
    const unseen = bob.closest(".cm-lp-mention-unseen") ?? bob.querySelector(".cm-lp-mention-unseen") ?? (bob.classList.contains("cm-lp-mention-unseen") ? bob : null);
    expect(unseen).not.toBeNull();
    expect((unseen as HTMLElement).getAttribute("title")).toBeTruthy();
  });

  it("leaves chips unchanged when the resolver fails", async () => {
    const view = mountPublishedView(host(), `[@Bob](/members/${ID})`, { memberStatus: async () => null });
    views.push(view);
    await new Promise((r) => setTimeout(r, 0));
    expect(view.dom.querySelector(".cm-lp-mention-inert, .cm-lp-mention-unseen")).toBeNull();
  });
});

describe("the status resolver's request and response mapping", () => {
  it("posts ids and pageId and returns null on any non-200", async () => {
    let sent: unknown = null;
    const ok = makeMemberStatusResolver("tok", "page-1", async (_url, init) => {
      sent = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ live: [ID], canView: [] }), { status: 200 });
    });
    const r = await ok([ID]);
    expect(sent).toEqual({ ids: [ID], pageId: "page-1" });
    expect([...r!.live]).toEqual([ID]);
    expect([...r!.canView!]).toEqual([]);
    const bad = makeMemberStatusResolver("tok", "page-1", async () => new Response("{}", { status: 404 }));
    expect(await bad([ID])).toBeNull();
  });
});

describe("the bell wording", () => {
  const t = ((k: string, o?: Record<string, string>) => `${k}|${o?.who ?? ""}|${o?.title ?? ""}`) as never;
  const item = (mentionSource?: "body" | "comment") => ({ id: "e", eventType: "mention", pageId: "p", spaceId: "s", actor: "user:a", actorName: "Alice", title: "Plan", createdAt: "", mentionSource });
  it("words a body mention as mentioned in the title and keeps the comment wording for comments", () => {
    expect(eventLabel(item("body"), t)).toBe("notifications.mentionedBody|Alice|Plan");
    expect(eventLabel(item("comment"), t)).toBe("notifications.mentionedComment|Alice|Plan");
    expect(eventLabel(item(undefined), t), "an older row without a source reads as a comment").toBe("notifications.mentionedComment|Alice|Plan");
  });
});
