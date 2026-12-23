import { useEffect, useRef } from "react";
import { useSession } from "../session/SessionProvider";
import { mountPublishedView } from "./editor-livepreview";
import { makeResolverSet } from "./resolver-set";

// Renders a template with the read-only view: checkboxes disabled, no transclusions or embeds, and
// PlantUML through the template-scoped endpoint (there is no pageId).
export function TemplateBodyPreview({ body, templateId, testid }: { body: string; templateId: string; testid: string }) {
  const { token } = useSession();
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const view = mountPublishedView(host, body, makeResolverSet({ kind: "template", token, templateId }));
    return () => {
      view.destroy();
      host.replaceChildren();
    };
  }, [body, templateId, token]);
  return <div ref={hostRef} className="wks-template-preview flex h-full min-h-0 flex-col" data-testid={testid} />;
}
