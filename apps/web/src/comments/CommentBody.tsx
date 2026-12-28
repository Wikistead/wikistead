import { useLayoutEffect, useRef } from "react";
import { renderInlineMarkdownToDom } from "../editor/macros/md-render";
import { withMentionNames } from "./mention-nav";

// A comment's text with inline Markdown (emphasis, code, links) drawn. Each line goes through the page's
// DOM renderer on its own, so block syntax (headings, lists, macros) stays the literal text typed.

// Printable ASCII only, so prose that follows an address without a space is not taken into it.
const BARE_URL = /https?:\/\/[!-;=?-~]+/g;

function linkify(node: Text): void {
  const text = node.data;
  const parts: Node[] = [];
  let at = 0;
  for (const m of text.matchAll(BARE_URL)) {
    const url = m[0].replace(/[.,:;!?)\]}'"]+$/, "");
    const a = document.createElement("a");
    a.href = url;
    a.textContent = url;
    parts.push(document.createTextNode(text.slice(at, m.index)), a);
    at = m.index + url.length;
  }
  if (!parts.length) return;
  parts.push(document.createTextNode(text.slice(at)));
  node.replaceWith(...parts);
}

export function commentBodyDom(body: string, mentionNames?: Record<string, string>): DocumentFragment {
  const out = document.createDocumentFragment();
  body.split("\n").forEach((line, i) => {
    if (i) out.append("\n");
    out.append(renderInlineMarkdownToDom(line));
  });
  const walker = document.createTreeWalker(out, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.parentElement?.closest("a, code")) texts.push(n as Text);
  }
  for (const text of texts) {
    // In the text nodes, after parsing, so a name's own characters are never read as Markdown.
    text.data = withMentionNames(text.data, mentionNames);
    linkify(text);
  }
  // A comment link opens beside the page, which would otherwise be left mid-reading.
  for (const a of Array.from(out.querySelectorAll("a"))) {
    a.target = "_blank";
    a.rel = "noopener noreferrer nofollow";
  }
  return out;
}

export function CommentBody({ body, mentionNames }: { body: string; mentionNames?: Record<string, string> }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => { ref.current?.replaceChildren(commentBodyDom(body, mentionNames)); }, [body, mentionNames]);
  return <span ref={ref} className="whitespace-pre-wrap text-[0.92em] [overflow-wrap:anywhere] [&_a]:text-[var(--link)] [&_a]:underline" data-testid="comment-body" />;
}
