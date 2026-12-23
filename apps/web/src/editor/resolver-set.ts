// Picks a read surface's resolvers from its context. Intentional gaps: attachments only on page
// surfaces, no transclude for templates and previews, tokenless resolvers for `public`.
// Client-side selection only. Endpoints check on their own.
import { makeImageResolver, makePublicImageResolver } from "./image-resolver";
import type { Bearer } from "../data/apiClient";
import { makeAttachmentResolver } from "./attachment-resolver";
import { makeDiagramRenderer, makePublicDiagramRenderer, makeTemplateDiagramRenderer } from "./diagram-renderer";
import { makeTranscludeResolver, makePublicTranscludeResolver } from "./transclude-resolver";
import type { ImageResolver, AttachmentResolver, DiagramRenderer, TranscludeResolver } from "./live-preview/decorations";

export type ResolverContext =
  // Member or guest page. A null pageId means no diagram or transclude.
  | { kind: "page"; token: Bearer; pageId: string | null }
  | { kind: "template"; token: string; templateId: string }
  // Search and embed-picker previews: image and diagram only.
  | { kind: "preview"; token: string; pageId: string }
  // Anonymous public page.
  | { kind: "public"; pageId: string };

export interface ResolverSet {
  resolveImageUrl?: ImageResolver;
  resolveAttachment?: AttachmentResolver;
  renderDiagram?: DiagramRenderer;
  resolveTransclude?: TranscludeResolver;
}

export function makeResolverSet(ctx: ResolverContext): ResolverSet {
  switch (ctx.kind) {
    case "page":
      return {
        resolveImageUrl: makeImageResolver(ctx.token),
        resolveAttachment: makeAttachmentResolver(ctx.token),
        ...(ctx.pageId
          ? { renderDiagram: makeDiagramRenderer(ctx.token, ctx.pageId), resolveTransclude: makeTranscludeResolver(ctx.token, ctx.pageId) }
          : {}),
      };
    case "template":
      return {
        resolveImageUrl: makeImageResolver(ctx.token),
        renderDiagram: makeTemplateDiagramRenderer(ctx.token, ctx.templateId),
      };
    case "preview":
      return {
        resolveImageUrl: makeImageResolver(ctx.token),
        renderDiagram: makeDiagramRenderer(ctx.token, ctx.pageId),
      };
    case "public":
      return {
        resolveImageUrl: makePublicImageResolver(),
        renderDiagram: makePublicDiagramRenderer(ctx.pageId),
        resolveTransclude: makePublicTranscludeResolver(ctx.pageId),
      };
  }
}
