import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Puzzle } from "lucide-react";
import { buildImportArchive, type ImportedPage } from "@wikistead/extensions";
import { useWorkspaceExtensions } from "../data/queries";
import { useSession } from "../session/SessionProvider";
import { fetchExtensionCode } from "../extensions/code";
import type { InstalledExtensionDTO } from "../data/extensions";
import { IMPORT_MAX_ARCHIVE_BYTES } from "../data/exportApi";
import { Button } from "../ui/Button";
import { SectionHeader } from "../ui/SectionHeader";
import { frameUrlFor, mountExtensionFrame } from "../extensions/frame-host";

// Importers from installed extensions. The importer runs in its frame and returns pages as validated
// JSON; the host packs them into our archive format and runs the normal import path, with its permission
// checks and limits. Extension text is only rendered as plain text.
type Importer = { ext: InstalledExtensionDTO; imp: InstalledExtensionDTO["importers"][number] };

/** Where the picked file goes once it has been converted: the import screen's own start path. */
export function ExtensionImporters({ disabled, onArchive }: { disabled: boolean; onArchive: (archive: File) => void }) {
  const { t } = useTranslation();
  const { token } = useSession();
  const ws = useWorkspaceExtensions();
  const inputRef = useRef<HTMLInputElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const [chosen, setChosen] = useState<Importer | null>(null);
  const [running, setRunning] = useState<{ importer: Importer; file: { name: string; type: string; bytes: ArrayBuffer } } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const data = ws.data;
  const frameOrigin = data?.frameOrigin ?? null;
  const importers: Importer[] = (data?.installed ?? []).flatMap((ext) => ext.importers.map((imp) => ({ ext, imp })));

  useEffect(() => {
    if (!running || !frameRef.current || !frameOrigin) return;
    const { importer, file } = running;
    const finish = () => { mounted?.destroy(); setRunning(null); };
    const mounted = mountExtensionFrame(
      frameRef.current,
      {
        frameUrl: frameUrlFor(frameOrigin, importer.ext.installId),
        code: () => fetchExtensionCode(token, importer.ext.installId, importer.ext.version),
        mode: "import",
        file,
        importMaxBytes: Math.min(importer.imp.maxBytes, IMPORT_MAX_ARCHIVE_BYTES),
      },
      {
        onImportResult: (pages: ImportedPage[]) => {
          const zip = buildImportArchive(pages);
          finish();
          onArchive(new File([new Uint8Array(zip)], `${importer.ext.id}-import.zip`, { type: "application/zip" }));
        },
        onImportRefused: () => { finish(); setError(t("import.extensionRefused")); },
        onExit: (reason) => { finish(); if (reason) setError(t("import.extensionFailed")); },
      },
    );
    if (!mounted) { setRunning(null); setError(t("import.extensionFailed")); }
    return () => mounted?.destroy();
    // `running` is the one trigger: a new pick mounts a new frame, and only then.
  }, [running]);

  if (!frameOrigin || importers.length === 0) return null;

  const pick = (importer: Importer) => {
    setError(null);
    setChosen(importer);
    // The picker is re-pointed at this importer's own accept list before it opens.
    queueMicrotask(() => inputRef.current?.click());
  };

  const onFile = async (f: File | null) => {
    if (!f || !chosen) return;
    if (f.size > Math.min(chosen.imp.maxBytes, IMPORT_MAX_ARCHIVE_BYTES)) { setError(t("import.tooLarge")); return; }
    setRunning({ importer: chosen, file: { name: f.name, type: f.type, bytes: await f.arrayBuffer() } });
  };

  const accept = chosen ? [...chosen.imp.accepts.extensions.map((e) => `.${e}`), ...chosen.imp.accepts.mimeTypes].join(",") : "";

  return (
    <div className="mt-6" data-testid="extension-importers">
      <SectionHeader heading={t("import.extensionTitle")} description={t("import.extensionHint")} />
      <input ref={inputRef} type="file" accept={accept} hidden data-testid="extension-import-input"
        onChange={(e) => { const f = e.target.files?.[0] ?? null; e.currentTarget.value = ""; void onFile(f); }} />
      <div className="flex flex-wrap gap-2">
        {importers.map((imp) => (
          <Button key={`${imp.ext.id}:${imp.imp.id}`} disabled={disabled || running !== null} data-testid="extension-import-run" onClick={() => pick(imp)}>
            <Puzzle size={14} aria-hidden="true" />
            {t("import.extensionRun", { label: imp.imp.label })}
          </Button>
        ))}
      </div>
      {running && <p className="mt-2 text-sm text-fg-dim" data-testid="extension-import-running">{t("import.extensionRunning")}</p>}
      {/* The importer's own frame: it may show progress or ask a question of the member. */}
      <div ref={frameRef} className="mt-2" data-testid="extension-import-frame" />
      {error && <p className="mb-0 mt-2 text-sm text-destructive" role="alert" data-testid="extension-import-error">{error}</p>}
    </div>
  );
}
