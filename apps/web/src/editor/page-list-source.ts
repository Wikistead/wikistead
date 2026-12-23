import type { QueryClient } from "@tanstack/react-query";
import { apiFetch, type Bearer } from "../data/apiClient";
import i18n from "../i18n";
import type { ListSource } from "./live-preview/decorations";

// `:::tagged` / `:::children` on member pages via the view-filtered list route, shared by editor,
// export and print. Never for guests or anonymous users.
export function makePageListSource(args: {
  pageId: string;
  token: Bearer;
  queryClient: QueryClient;
  navigate: (pageId: string) => void;
}): ListSource {
  const { pageId, token, queryClient, navigate } = args;
  return {
    fetch: (name: "tagged" | "children", body: string) =>
      queryClient
        .fetchQuery({
          queryKey: ["page-list", pageId, name, body],
          queryFn: () => apiFetch<{ id: string; title: string }[]>(`/pages/${encodeURIComponent(pageId)}/list?name=${name}&body=${encodeURIComponent(body)}`, token).then((r) => r ?? []),
        })
        .catch(() => null),
    navigate,
    emptyLabel: i18n.t("macro.listEmpty"),
    untitledLabel: i18n.t("backlinks.untitled"),
  };
}
