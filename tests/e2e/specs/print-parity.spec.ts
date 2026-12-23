import { test, expect, type Page } from "@playwright/test";
import { openScratch, enterEdit, sleep, PAGE_API } from "../helpers";

// Every rendered element survives printing, on both static surfaces a print sheet comes from (the client
// print portal and the server export.html). Checks that no raw Markdown (`:::`, `[ ]`, `$x$`) reaches
// paper and that each container is present.
const FIXTURE = [
  "# Heading",
  "",
  "Prose with **bold**, `code`, ==mark== and inline math $x^2$.",
  "",
  ":::note[Note]",
  "callout body",
  ":::",
  "",
  ":::todo",
  "- [ ] open task",
  "- [x] done task",
  ":::",
  "",
  "| H1 | H2 |",
  "| --- | --- |",
  "| a | b |",
  "",
  "```js",
  "const x = 1;",
  "```",
  "",
  "$$\\int_0^1 x\\,dx$$",
  "",
  "last line",
  "",
].join("\n");

// Nothing on a printed page may still be Markdown source. KaTeX's MathML keeps the TeX in an inert
// <annotation>, which is stripped before scanning.
function assertNothingRaw(raw: string, where: string) {
  const surface = raw.replace(/<annotation[^>]*>[\s\S]*?<\/annotation>/g, "");
  expect(surface, `${where}: a directive marker leaked`).not.toMatch(/:{3,}\w/);
  expect(surface, `${where}: a task marker leaked`).not.toMatch(/\[[ xX]\]/);
  expect(surface, `${where}: math delimiters leaked`).not.toMatch(/\$\$|\$x\^2\$/);
}

test("the print surface renders every element with no raw Markdown", async ({ page }) => {
  const id = await openScratch(page, `print-parity-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(FIXTURE);
  await sleep(1200);
  await publish(page, id);

  await page.emulateMedia({ media: "print" });
  await sleep(600);
  const portal = page.locator("[data-print-root]");
  await expect(portal).toBeVisible();

  const markup = (await portal.innerHTML()) || "";
  assertNothingRaw(markup, "print portal");

  // The elements are present. The todo container also has a cm-lp-callout class, so count note and todo
  // separately.
  await expect(portal.locator(".callout-note, .cm-lp-callout-note"), "the note callout box").toHaveCount(1);
  await expect(portal.locator(".todo, .cm-lp-todo"), "the todo box").toHaveCount(1);
  await expect(portal.locator("input[type=checkbox]"), "both checklist items").toHaveCount(2);
  await expect(portal.locator("table"), "table").toHaveCount(1);
  await expect(portal.locator("pre"), "code fence").not.toHaveCount(0);
  await expect(portal.locator("math, .katex"), "inline + block math").not.toHaveCount(0);
});

test("the HTML export renders the same elements", async ({ page }) => {
  const id = await openScratch(page, `print-parity-export-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(FIXTURE);
  await sleep(1200);
  await publish(page, id);

  const html = await page.evaluate(async ({ api, pageId }) => {
    const r = await fetch(`${api}/pages/${pageId}/export.html`, { headers: { Authorization: "Bearer dev-token" } });
    return r.ok ? r.text() : `HTTP_${r.status}`;
  }, { api: PAGE_API, pageId: id });
  expect(html.startsWith("HTTP_"), `export.html failed: ${html.slice(0, 40)}`).toBe(false);

  // Scan the body only, because the stylesheet is not content.
  const body = html.slice(html.indexOf("<body"));
  assertNothingRaw(body, "export.html body");
  expect(html, "callout box").toContain('class="callout');
  expect(html, "todo box").toContain('class="todo"');
  expect(html, "checkboxes").toContain('type="checkbox"');
  expect(html, "table").toContain("<table");
  expect(html, "code fence").toContain("<pre");
  expect(html, "math").toContain("<math");
});

// The export uses the published body, so publish the fixture first.
async function publish(page: Page, id: string) {
  const status = await page.evaluate(async ({ api, pageId }) => {
    const r = await fetch(`${api}/pages/${pageId}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
    return r.status;
  }, { api: PAGE_API, pageId: id });
  expect([200, 201, 204]).toContain(status);
  await sleep(600);
}

// The editor's live preview renders the same elements, since authors compare print with the screen.
test("the editor surface renders the same element types", async ({ page }) => {
  await openScratch(page, `print-parity-editor-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(FIXTURE);
  await sleep(1400);
  await page.getByText("last line", { exact: true }).click(); // caret out of every block so all render
  await sleep(700);

  const cm = page.locator("[data-pane=preview] .cm-content");
  await expect(cm.locator(".cm-lp-callout"), "callout").not.toHaveCount(0);
  await expect(cm.locator("input[type=checkbox]"), "checklist").not.toHaveCount(0);
  await expect(cm.locator(".cm-lp-table, table"), "table").not.toHaveCount(0);
  await expect(cm.locator(".cm-lp-math, .katex, math"), "math").not.toHaveCount(0);
  // The fence renders as a code card with no raw ``` lines.
  await expect(cm.locator(".cm-lp-code-line, .cm-lp-fence-card, .cm-lp-code-header"), "code card").not.toHaveCount(0);
});

// The portal serves the browser's own File → Print, which gives no chance to build a document first. It
// renders macros live, so diagrams are drawn.
test("the native-print portal draws diagrams, like every other surface", async ({ page }) => {
  const id = await openScratch(page, `portaldiagram-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("# D\n\n```mermaid\ngraph TD; A-->B;\n```\n");
  await sleep(1200);
  await publish(page, id);
  await page.reload();
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(2500); // the portal renders on mount and the diagram draws asynchronously

  const portal = page.locator("[data-print-root]");
  await expect(portal.locator("svg"), "the portal drew the diagram").not.toHaveCount(0);
  await expect(portal.locator("[data-testid=macro-static-chip]"), "no compact chip is shown").toHaveCount(0);
});
