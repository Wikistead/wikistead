import { useEffect, useRef } from "react";
import { useSession } from "../session/SessionProvider";
import { mountPublishedView } from "../editor/editor-livepreview";
import { makeResolverSet } from "../editor/resolver-set";

// A published body in the editor's read-only view, for the picker previews. `body` must come from a
// view-gated fetch. Embeds are not resolved, so the preview never fetches other pages.
export function PublishedBodyPreview({ body, pageId, testid, tokenOverride }: { body: string; pageId: string; testid?: string; tokenOverride?: string }) {
  const { token: sessionToken } = useSession();
  const token = tokenOverride ?? sessionToken;
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const view = mountPublishedView(host, body, makeResolverSet({ kind: "preview", token, pageId }));
    return () => {
      view.destroy();
      host.replaceChildren();
    };
  }, [body, pageId, token]);
  return <div ref={hostRef} className="wks-published-preview flex min-h-0 flex-col" data-testid={testid} />;
}
