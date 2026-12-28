import type { OpenFgaClient } from '@openfga/sdk'
import { check } from '@wikistead/authz'
import { renderMarkdownToHtmlWithReport, escapeHtml } from '@wikistead/macro-render'
import { activeExtensions, workspaceHtmlRegistry } from '@wikistead/extensions'
import { loadExtensionState } from '../extensions/state.js'
import type { TenantDb } from '../db/index.js'
import { resolveListSnapshotForViewer, substituteListSnapshots } from '../routes/pages.js'
import { sanitizeExportHtml } from './sanitize.js'

// Single-page HTML export. Like the Markdown export it renders the published version
// and returns null (404) when the page is not viewable. Output goes through the shared macro renderer
// and then the final sanitizer, which is the trust boundary.

export interface HtmlExportResult {
  filename: string
  contentType: string
  body: string
}

interface PageRow {
  title: string | null
  published_md: string | null
}

// Static, self-contained stylesheet so the exported file looks like the page on screen. The body is
// already sanitized and styled by class only. Notes on the rules below (kept out of the template so
// exported files carry no source comments):
// - Always light: the file is shared and printed, so it should not follow the viewer's OS theme.
//   color-scheme:light also keeps form controls and scrollbars light.
// - Tables wrap to the column and scroll in their own box only at minimum column width. 7em keeps a
//   date or word on one line. The 8px bottom padding leaves room for a mobile scrollbar.
// - :::todo gets the same box as a callout, matching the editor.
// - Block alignment (.cm-lp-align-*) is copied from the app's CSS, which is not loaded here. The
//   wrapper is the flex box, not the <table>.
// - The app prints from this document, so @page uses the full sheet width and a compact margin.
const EXPORT_STYLES = `
:root{color-scheme:light;
  --bg:#ffffff;--fg:#1f2328;--fg-dim:#656d76;--border:#d0d7de;--head:#35a77c;
  --callout-info:#0969da;--callout-note:#57606a;--callout-tip:#2ea043;--callout-warning:#d29922;--callout-danger:#cf222e;
  --font-body:"Wikistead Sans JP","IBM Plex Sans JP","Inter","Noto Sans JP",system-ui,sans-serif;--font-code:"Wikistead Code","IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,monospace;}
body{margin:0;background:var(--bg);color:var(--fg);}
.wks-export{max-width:46rem;margin:2rem auto;padding:0 1rem;font-family:var(--font-body);line-height:1.7;-webkit-print-color-adjust:exact;print-color-adjust:exact;}
.wks-export :is(h1,h2,h3,h4,h5,h6){color:var(--head);font-weight:700;line-height:1.3;margin:1.2em 0 .5em;}
.wks-export h1{font-size:1.8em}.wks-export h2{font-size:1.5em}.wks-export h3{font-size:1.3em}
.wks-export h4{font-size:1.15em}.wks-export h5{font-size:1.05em}.wks-export h6{font-size:1em;opacity:.85}
.wks-export-title{color:var(--fg);font-size:2em;margin:0 0 1rem;}
.wks-export img{max-width:100%;height:auto;}
.wks-export a{color:var(--callout-info);}
.wks-export blockquote{margin:.6em 0;border-left:3px solid var(--border);padding-left:.8em;color:var(--fg-dim);}
.wks-export hr{border:none;border-top:2px solid var(--border);margin:1.2em 0;}
.wks-export ul{list-style:disc;padding-left:1.5em;}.wks-export ol{list-style:decimal;padding-left:1.5em;}
.wks-export code{font-family:var(--font-code);background:rgba(127,127,127,.18);border-radius:3px;padding:0 3px;}
.wks-export pre{font-family:var(--font-code);background:rgba(127,127,127,.12);border-radius:6px;padding:.6em .8em;overflow-x:auto;}
.wks-export pre code{background:none;padding:0;}
.wks-export table{border-collapse:collapse;margin:.6em 0 calc(.6em - 8px);padding-bottom:8px;display:block;width:max-content;max-width:100%;overflow-x:auto;}
.wks-export th,.wks-export td{border:1px solid var(--border);padding:.3em .6em;box-sizing:border-box;min-width:7em;overflow-wrap:anywhere;}
.wks-export table:has([style*="width"]) :is(th,td){min-width:2.5em;}
.callout{position:relative;margin:.8em 0;padding:.55em .8em .55em 2.5em;border-radius:6px;border-left:3px solid var(--cb);background:color-mix(in srgb,var(--cb) 8%,transparent);}
.callout::before{content:"";position:absolute;left:.7em;top:.7em;width:1.3em;height:1.3em;background-color:var(--cb);-webkit-mask:var(--cb-icon) center/contain no-repeat;mask:var(--cb-icon) center/contain no-repeat;}
.callout>:first-child{margin-top:0}.callout>:last-child{margin-bottom:0}
.callout-title{font-weight:700;color:var(--cb-title,var(--cb));margin-bottom:.2em;}
.todo{position:relative;margin:.8em 0;padding:.55em .8em .55em 2.5em;border-radius:6px;border-left:3px solid var(--accent);background:color-mix(in srgb,var(--accent) 8%,transparent);}
.todo::before{content:"";position:absolute;left:.7em;top:.7em;width:1.3em;height:1.3em;background-color:var(--accent);-webkit-mask:url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Cpath%20d%3D%22m3%2017%202%202%204-4%22%3E%3C%2Fpath%3E%3Cpath%20d%3D%22m3%207%202%202%204-4%22%3E%3C%2Fpath%3E%3Cpath%20d%3D%22M13%206h8%22%3E%3C%2Fpath%3E%3Cpath%20d%3D%22M13%2012h8%22%3E%3C%2Fpath%3E%3Cpath%20d%3D%22M13%2018h8%22%3E%3C%2Fpath%3E%3C%2Fsvg%3E") center/contain no-repeat;mask:url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Cpath%20d%3D%22m3%2017%202%202%204-4%22%3E%3C%2Fpath%3E%3Cpath%20d%3D%22m3%207%202%202%204-4%22%3E%3C%2Fpath%3E%3Cpath%20d%3D%22M13%206h8%22%3E%3C%2Fpath%3E%3Cpath%20d%3D%22M13%2012h8%22%3E%3C%2Fpath%3E%3Cpath%20d%3D%22M13%2018h8%22%3E%3C%2Fpath%3E%3C%2Fsvg%3E") center/contain no-repeat;}
.todo>:first-child{margin-top:0}.todo>:last-child{margin-bottom:0}
.wks-export li:has(> input[type=checkbox]){list-style:none;margin-left:-1.2em}
.wks-export input[type=checkbox]{margin-right:.4em;vertical-align:middle}
.callout-note{--cb:var(--callout-note);--cb-title:var(--callout-note);--cb-icon:url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Cpath%20d%3D%22M21.174%206.812a1%201%200%200%200-3.986-3.987L3.842%2016.174a2%202%200%200%200-.5.83l-1.321%204.352a.5.5%200%200%200%20.623.622l4.353-1.32a2%202%200%200%200%20.83-.497z%22%3E%3C%2Fpath%3E%3Cpath%20d%3D%22m15%205%204%204%22%3E%3C%2Fpath%3E%3C%2Fsvg%3E")}
.callout-info{--cb:var(--callout-info);--cb-title:var(--callout-info);--cb-icon:url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Ccircle%20cx%3D%2212%22%20cy%3D%2212%22%20r%3D%2210%22%3E%3C%2Fcircle%3E%3Cpath%20d%3D%22M12%2016v-4%22%3E%3C%2Fpath%3E%3Cpath%20d%3D%22M12%208h.01%22%3E%3C%2Fpath%3E%3C%2Fsvg%3E")}
.callout-tip{--cb:var(--callout-tip);--cb-title:#176e30;--cb-icon:url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Cpath%20d%3D%22M15%2014c.2-1%20.7-1.7%201.5-2.5%201-.9%201.5-2.2%201.5-3.5A6%206%200%200%200%206%208c0%201%20.2%202.2%201.5%203.5.7.7%201.3%201.5%201.5%202.5%22%3E%3C%2Fpath%3E%3Cpath%20d%3D%22M9%2018h6%22%3E%3C%2Fpath%3E%3Cpath%20d%3D%22M10%2022h4%22%3E%3C%2Fpath%3E%3C%2Fsvg%3E")}
.callout-warning{--cb:var(--callout-warning);--cb-title:#815700;--cb-icon:url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Cpath%20d%3D%22m21.73%2018-8-14a2%202%200%200%200-3.48%200l-8%2014A2%202%200%200%200%204%2021h16a2%202%200%200%200%201.73-3%22%3E%3C%2Fpath%3E%3Cpath%20d%3D%22M12%209v4%22%3E%3C%2Fpath%3E%3Cpath%20d%3D%22M12%2017h.01%22%3E%3C%2Fpath%3E%3C%2Fsvg%3E")}
.callout-danger{--cb:var(--callout-danger);--cb-title:var(--callout-danger);--cb-icon:url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Cpath%20d%3D%22M12%2016h.01%22%3E%3C%2Fpath%3E%3Cpath%20d%3D%22M12%208v4%22%3E%3C%2Fpath%3E%3Cpath%20d%3D%22M15.312%202a2%202%200%200%201%201.414.586l4.688%204.688A2%202%200%200%201%2022%208.688v6.624a2%202%200%200%201-.586%201.414l-4.688%204.688a2%202%200%200%201-1.414.586H8.688a2%202%200%200%201-1.414-.586l-4.688-4.688A2%202%200%200%201%202%2015.312V8.688a2%202%200%200%201%20.586-1.414l4.688-4.688A2%202%200%200%201%208.688%202z%22%3E%3C%2Fpath%3E%3C%2Fsvg%3E")}
.columns{display:flex;gap:1em;flex-wrap:wrap;}.columns>.column{flex:1;min-width:12em;}
.cm-lp-align-left{display:flex;flex-direction:column;align-items:flex-start;}
.cm-lp-align-right{display:flex;flex-direction:column;align-items:flex-end;}
.cm-lp-align-center{display:flex;flex-direction:column;align-items:center;}
.tabs>.tab{margin:.5em 0;}.tab-label{margin:0 0 .3em;}
.embed-link{word-break:break-all;}
@page{margin:14mm;}
@media print{
  .wks-export{max-width:none;margin:0;}
  .wks-export th,.wks-export td,.wks-export table:has([style*="width"]) :is(th,td){min-width:0;}
}
`

function htmlDocument(title: string, safeBody: string): string {
  const t = escapeHtml(title || 'Untitled')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${t}</title>
<style>${EXPORT_STYLES}</style>
</head>
<body>
<main class="wks-export">
<h1 class="wks-export-title">${t}</h1>
${safeBody}
</main>
</body>
</html>
`
}

export async function buildHtmlExport(
  db: TenantDb,
  fga: OpenFgaClient,
  args: { userId: string; pageId: string },
): Promise<HtmlExportResult | null> {
  if (!(await check(fga, `user:${args.userId}`, 'view', { type: 'page', id: args.pageId }))) return null

  const [row] = await db.sql<PageRow[]>`SELECT title, published_md FROM pages WHERE id = ${args.pageId}`
  if (!row) return null
  // Never published: 404 instead of a title-only document, so print falls back to the draft.
  // A page published with an empty body still exports.
  if (row.published_md == null) return null

  // `:::tagged` / `:::children` are resolved live in the app. Resolve them here for the exporting user
  // (with the same per-item view filter) and substitute a static Markdown list.
  const md = row.published_md
  const subject = `user:${args.userId}`
  const resolved = substituteListSnapshots(md, await resolveListSnapshotForViewer(db, fga, { pageId: args.pageId, md, subject }))

  // The renderer already escapes dynamic values, but the sanitizer re-checks the whole output.
  // Disabled or uninstalled extensions render their source as a code block.
  const rendered = renderMarkdownToHtmlWithReport(resolved, workspaceHtmlRegistry(activeExtensions(await loadExtensionState(db.sql))))
  const safeBody = sanitizeExportHtml(rendered.html.value)

  const title = row.title ?? 'Untitled'
  return {
    filename: `${title}.html`,
    contentType: 'text/html; charset=utf-8',
    body: htmlDocument(title, safeBody),
  }
}
