import { SectionHeader } from "../ui/SectionHeader";
import { useMemo, useRef, useState } from "react";
import { Link, useOutletContext, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useSession } from "../session/SessionProvider";
import { useQueryClient } from "@tanstack/react-query";
import { useImportStatus, useSpacePublic } from "../data/queries";
import { importSpaceArchive, importFileKind, importFileLimit, IMPORT_ACCEPT, type ImportDegradation, type ImportReport } from "../data/exportApi";
import { Button } from "../ui/Button";
import { FileArchive, Import } from "lucide-react";
import { SwitchRow } from "../ui/Switch";
import { LoadFailed } from "../ui/LoadFailed";
import { useProductName } from "../app/product-name";
import { SettingsPane } from "./SettingsShell";
import { ExtensionImporters } from "./ExtensionImporters";

interface SpaceCtx { spaceId: string; name: string }

// Space import screen. The import id lives in the URL (`?import=<id>`) so a reload or a second tab
// resumes the same job. A synchronous response is handled as an already-finished job. The report lists
// every degraded node, grouped by kind.

/** Groups degradations by `code` (falling back to `what` for servers that predate codes). */
function groupDegradations(degraded: ImportDegradation[]): { key: string; items: ImportDegradation[] }[] {
  const by = new Map<string, ImportDegradation[]>();
  for (const d of degraded) {
    const key = d.code ?? d.what;
    const list = by.get(key);
    if (list) list.push(d);
    else by.set(key, [d]);
  }
  return [...by.entries()].map(([key, items]) => ({ key, items }));
}

/** Localized heading and detail for a degradation. Unknown codes fall back to the server's English. */
function degradationWords(d: ImportDegradation, t: TFunction): { heading: string; detail: string } {
  const heading = d.code ? String(t(`import.degraded.${d.code}`, { defaultValue: d.what })) : d.what;
  const detail = d.code
    ? String(t(`import.degradedDetail.${d.code}`, { ...(d.params ?? {}), defaultValue: d.detail ?? "" }))
    : (d.detail ?? "");
  return { heading, detail };
}

const GROUP_PREVIEW = 20;

// Refusal codes mapped to localized copy. Unknown codes fall back to a message based on the status.
const IMPORT_ERROR_COPY: Record<string, string> = {
  "unsupported_type": "import.unsupportedType",
  "legacy_doc": "import.legacyDoc",
  "file_too_large": "import.fileTooLarge",
  "docx_unreadable": "import.docxUnreadable",
  "conversion_timed_out": "import.conversionTimedOut",
  "not_utf8": "import.notUtf8",
  "archive_too_large": "import.tooLarge",
};

/** Bytes as whole megabytes ("10 MB"). */
function megabytes(n: number): string {
  return `${Math.round(n / (1024 * 1024))} MB`;
}

function DegradedGroup({ items }: { items: ImportDegradation[] }) {
  const { t } = useTranslation();
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, GROUP_PREVIEW);
  const heading = degradationWords(items[0]!, t).heading;
  return (
    <div className="mt-3" data-testid="import-degraded-group">
      <h4 className="mb-1 text-sm font-semibold">{heading}</h4>
      <ul className="m-0 list-disc pl-5 text-sm">
        {shown.map((d, i) => {
          const detail = degradationWords(d, t).detail;
          return (
            <li key={`${d.node}-${i}`} data-testid="import-degraded-item">
              {d.node}
              {detail ? <span className="text-fg-dim">{` (${detail})`}</span> : null}
            </li>
          );
        })}
      </ul>
      {!all && items.length > GROUP_PREVIEW && (
        <Button variant="ghost" size="sm" data-testid="import-degraded-showall" onClick={() => setAll(true)}>
          {t("import.showAll", { count: items.length })}
        </Button>
      )}
    </div>
  );
}

/** The finished import report. Exported for tests. */
export function ImportReportView({ report, spaceId }: { report: ImportReport; spaceId: string }) {
  const { t } = useTranslation();
  const groups = useMemo(() => groupDegradations(report.degraded ?? []), [report.degraded]);
  return (
    <div data-testid="import-report">
      <SectionHeader heading={t("import.reportTitle")} />
      <p className="text-sm">{t("import.pagesCreated", { count: report.pagesCreated })}</p>

      {/* Unpublished pages look blank to readers and exports, so say so when nothing was published. */}
      {report.published === 0 && report.pagesCreated > 0 && (
        <p className="text-sm font-semibold" data-testid="import-draft-notice">{t("import.draftNotice")}</p>
      )}
      {report.published > 0 && (
        <p className="text-sm" data-testid="import-published-notice">{t("import.publishedNotice", { count: report.published })}</p>
      )}

      {report.attachmentsImported > 0 && (
        <p className="text-sm">{t("import.attachmentsImported", { count: report.attachmentsImported })}</p>
      )}

      {groups.length > 0 && (
        <section className="mt-4" data-testid="import-degraded">
          <SectionHeader heading={t("import.degradedTitle")} description={t("import.degradedHint")} />
          {groups.map((g) => <DegradedGroup key={g.key} items={g.items} />)}
        </section>
      )}

      {report.attachmentsSkipped.length > 0 && (
        <section className="mt-4" data-testid="import-skipped">
          <SectionHeader heading={t("import.skippedTitle")} />
          <ul className="mt-1 list-disc pl-5 text-sm">
            {report.attachmentsSkipped.map((a, i) => (
              <li key={`${a.name}-${i}`} data-testid="import-skipped-item">
                {a.name}
                <span className="text-fg-dim">
                  {` (${a.reason === "storage quota" ? t("import.skippedQuota") : a.reason})`}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {report.deadCrossLinks > 0 && (
        <p className="mt-4 text-sm" data-testid="import-dead-links">{t("import.deadLinks", { count: report.deadCrossLinks })}</p>
      )}

      {/* Informational: set only when our own export arrived without its manifest. */}
      {report.lossyTitles && (
        <p className="mt-4 text-sm text-fg-dim" data-testid="import-lossy-titles">{t("import.lossyTitles")}</p>
      )}

      {/* Always underlined so it reads as a link without hovering. */}
      <p className="mt-5 text-sm">
        <Link to={`/spaces/${spaceId}`} className="text-[var(--link)] underline" data-testid="import-open-space">
          {t("import.openSpace")}
        </Link>
      </p>
    </div>
  );
}

export function SpaceImportTab() {
  const { t } = useTranslation();
  const { spaceId } = useOutletContext<SpaceCtx>();
  const { token } = useSession();
  const qc = useQueryClient();
  const productName = useProductName();
  const fileRef = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useSearchParams();
  const importId = search.get("import");

  const [file, setFile] = useState<File | null>(null);
  // On by default, since an import of drafts only looks empty.
  const [publish, setPublish] = useState(true);
  const [busy, setBusy] = useState(false);
  const [syncReport, setSyncReport] = useState<ImportReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  // In a public space, published imports are readable from outside, so a note says so next to the switch.
  // Fail-quiet by design: if the query does not answer, nothing is claimed.
  const spacePublic = useSpacePublic(spaceId);
  const job = useImportStatus(spaceId, importId);
  const jobRow = job.data ?? null;
  const report = syncReport ?? jobRow?.report ?? null;
  const running = !report && (busy || jobRow?.status === "queued" || jobRow?.status === "running");

  const start = async () => { if (file) await run(file); };

  // Shared by picked files and archives produced by ExtensionImporters.
  const run = async (file: File) => {
    if (busy) return;
    setError(null);
    setSyncReport(null);
    // Early check by file name to avoid a pointless upload. The server validates content and size itself.
    const kind = importFileKind(file.name);
    if (kind === "legacyDoc") { setError(t("import.legacyDoc")); return; }
    const limit = importFileLimit(kind);
    if (limit == null) { setError(t("import.unsupportedType")); return; }
    if (file.size > limit) {
      setError(kind === "zip" ? t("import.tooLarge") : t("import.fileTooLarge", { limit: megabytes(limit) }));
      return;
    }
    setBusy(true);
    const res = await importSpaceArchive(token, spaceId, file, { publish });
    setBusy(false);
    if (res.kind === "report") {
      setSyncReport(res.report);
      void qc.invalidateQueries({ queryKey: ["pages", spaceId] });
      return;
    }
    if (res.kind === "queued") {
      setSearch({ import: res.importId }, { replace: false });
      return;
    }
    // Another import is running: the 409 carries its id, so show its progress instead of an error.
    if (res.kind === "busy") {
      if (res.running) {
        setSearch({ import: res.running.id }, { replace: false });
        return;
      }
      // The other import finished between the refusal and the read.
      setError(t("import.busy"));
      return;
    }
    const coded = res.code ? IMPORT_ERROR_COPY[res.code] : undefined;
    if (coded) {
      setError(t(coded, { limit: res.limitBytes != null ? megabytes(res.limitBytes) : "", product: productName }));
      return;
    }
    setError(
      res.status === 413 ? t("import.tooLarge")
        : res.status === 403 ? t("import.forbidden")
        : res.status === 400 ? t("import.invalid", { product: productName })
        : t("import.failed"),
    );
  };

  return (
    <SettingsPane width="page" testId="space-import-screen" title={t("import.title")} description={t("import.hint")}>

      {report && (
        <>
          <ImportReportView report={report} spaceId={spaceId} />
          <div className="mt-5">
            <Button
              variant="default"
              data-testid="import-again"
              onClick={() => { setSyncReport(null); setFile(null); setSearch({}, { replace: true }); }}
            >
              {t("import.another")}
            </Button>
          </div>
        </>
      )}

      {!report && running && (
        <div data-testid="import-running">
          <p className="text-sm">
            {jobRow
              ? t("import.progress", { done: jobRow.nodesDone, total: jobRow.nodesTotal > 0 ? jobRow.nodesTotal : "…" })
              : t("import.uploading")}
          </p>
          {importId && <p className="text-sm text-fg-dim">{t("import.resumable")}</p>}
        </div>
      )}

      {!report && jobRow?.status === "failed" && (
        <p className="text-sm text-destructive" data-testid="import-job-failed">
          {jobRow.errorCode && IMPORT_ERROR_COPY[jobRow.errorCode]
            ? t(IMPORT_ERROR_COPY[jobRow.errorCode]!, { limit: "", product: productName })
            : t("import.failed")}
        </p>
      )}

      {/* A failed status poll must not fall through to the file picker and invite a second upload. */}
      {!report && importId && job.isError && (
        <div data-testid="import-status-failed">
          <LoadFailed onRetry={() => { void job.refetch(); }} />
        </div>
      )}

      {!report && !running && !(importId && job.isError) && (
        <div className="mt-4">
          <input
            ref={fileRef}
            type="file"
            accept={IMPORT_ACCEPT}
            className="hidden"
            data-testid="space-import-input"
            onChange={(e) => { const f = e.target.files?.[0] ?? null; e.currentTarget.value = ""; setFile(f); setError(null); }}
          />
          <div className="flex items-center gap-2 text-sm">
            <Button variant="default" data-testid="import-choose" onClick={() => fileRef.current?.click()}>
              <FileArchive size={14} aria-hidden="true" />
              {t("import.chooseFile")}
            </Button>
            <span className="text-fg-dim" data-testid="import-filename">{file ? file.name : t("import.noFile")}</span>
          </div>

          <SwitchRow
            className="mt-3"
            checked={publish}
            onChange={setPublish}
            label={t("import.publishLabel")}
            description={t("import.publishHint")}
            testId="import-publish"
          />
          {publish && spacePublic.data === true && (
            <p className="mt-1 text-sm text-fg-dim" data-testid="import-public-space-note">
              {t("import.publicSpaceNote")}
            </p>
          )}

          <div className="mt-4">
            <Button variant="primary" disabled={!file || busy} data-testid="import-start" onClick={() => void start()}>
              <Import size={14} aria-hidden="true" />
              {t("import.start")}
            </Button>
          </div>

          {error && <p className="mb-0 mt-2 text-sm text-destructive" role="alert" data-testid="import-error">{error}</p>}

          <ExtensionImporters disabled={busy} onArchive={(archive) => void run(archive)} />
        </div>
      )}
    </SettingsPane>
  );
}
