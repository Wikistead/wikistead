import { test, expect } from "@playwright/test";
import { enterEdit, openScratch, sleep } from "../helpers";
import { TORTURE_PAGE as TORTURE } from "../fixtures/torture-page";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The geometry tests use the large torture page: its min-content width is what can burst the dialog.

// Creating a page from a template through the sidebar picker.
test("the template picker creates a page seeded from the template", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const src = await openScratch(page, `pick-src-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("# Retro template\n\n- went well\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(700);

  await page.goto(`/p/${src}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("save-template-open").click();
  await page.getByTestId("template-name").fill("Retro Template");
  await page.getByTestId("save-template-submit").click();
  await sleep(500);

  await page.getByTestId("new-page-from-template").click();
  await page.waitForSelector("[data-testid=template-picker]");
  const item = page.getByTestId("template-picker-item").filter({ hasText: "Retro Template" }).first();
  await expect(item).toBeVisible({ timeout: 8000 });
  await item.click();
  await expect(page.getByTestId("template-picker-preview-body").locator(".cm-content")).toContainText("Retro template", { timeout: 8000 });
  await page.getByTestId("template-picker-use").click();

  await page.waitForURL(/\/p\/.*edit=1/, { timeout: 8000 });
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(500);
  await expect(page.locator("[data-pane=preview] .cm-content")).toContainText("Retro template");
  await expect(page.locator("[data-pane=preview] .cm-content")).toContainText("went well");
});

// The first candidate is auto-highlighted so Enter confirms it, as in the other pickers.
test("the template picker auto-selects the first item and Enter confirms it", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const src = await openScratch(page, `pick-kbd-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("# Keyboard template\n\n- first item\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(700);

  await page.goto(`/p/${src}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("save-template-open").click();
  await page.getByTestId("template-name").fill("Keyboard Template");
  await page.getByTestId("save-template-submit").click();
  await sleep(500);

  await page.getByTestId("new-page-from-template").click();
  await page.waitForSelector("[data-testid=template-picker]");
  const first = page.getByTestId("template-picker-item").first();
  await expect(first).toBeVisible({ timeout: 8000 });
  await expect(first).toHaveAttribute("data-selected", "true");
  await expect(page.getByTestId("template-picker-preview-body").locator(".cm-content")).toContainText("Keyboard template", { timeout: 8000 });
  await page.keyboard.press("Enter");
  await page.waitForURL(/\/p\/.*edit=1/, { timeout: 8000 });
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(500);
  await expect(page.locator("[data-pane=preview] .cm-content")).toContainText("Keyboard template");
});

// The preview is the editor's read-only surface, so it renders like a real page and keeps XSS inert.
// The view is virtualised, so the test scrolls through it.
test("template preview renders with the editor engine and stays XSS-safe", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1100, height: 720 } })).newPage();
  const src = await openScratch(page, `tmpl-preview-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  const long = Array.from({ length: 40 }, (_, i) => `Paragraph line ${i} lorem ipsum dolor sit amet.`).join("\n\n");
  const wideCols = Array.from({ length: 12 }, (_, i) => `Col ${i}`).join(" | ");
  const wideSep = Array.from({ length: 12 }, () => "---").join(" | ");
  const wideRow = Array.from({ length: 12 }, (_, i) => `v${i}`).join(" | ");
  const wide = `| ${wideCols} |\n| ${wideSep} |\n| ${wideRow} |`;
  const wrapProbe = `WRAPPROBE ${Array.from({ length: 60 }, () => "wrapword").join(" ")}`;
  await page.keyboard.insertText(
    `# Macro template\n\n$$a^2 + b^2 = c^2$$\n\n- [ ] preview task\n\n\`\`\`js\nconst answer = 42;\n\`\`\`\n\n${wrapProbe}\n\n:::note\nHello **bold** callout\n:::\n\n\`\`\`mermaid\nflowchart TD\n  A --> B\n\`\`\`\n\n::::tabs\n:::tab[One]\nAlpha\n:::\n:::tab[Two]\nBravo\n:::\n::::\n\n:::table\n<table><tr><td><img src=x onerror="window.__xssPreview=1"></td></tr></table>\n:::\n\n${wide}\n\n<script>window.__xssPreview=1</script>\n\n${long}\n`,
  );
  await sleep(500);
  await page.getByTestId("publish-page").click();
  await sleep(700);

  await page.goto(`/p/${src}`);
  await page.waitForSelector("[data-pane=preview] .cm-content");
  await page.getByTestId("page-overflow-trigger").click();
  await page.getByTestId("save-template-open").click();
  await page.getByTestId("template-name").fill("Macro Template");
  await page.getByTestId("save-template-submit").click();
  await sleep(500);

  await page.getByTestId("new-page-from-template").click();
  await page.waitForSelector("[data-testid=template-picker]");
  await page.getByTestId("template-picker-item").filter({ hasText: "Macro Template" }).first().click();
  const preview = page.getByTestId("template-picker-preview-body");
  await expect(preview.locator(".cm-content")).toContainText("Macro template", { timeout: 8000 });
  await sleep(400); // async widgets (katex/mermaid) settle

  // Scroll until `sel` is rendered, collecting text for the raw-marker check.
  const seenText: string[] = [];
  const seek = async (sel: string) => {
    for (let i = 0; i <= 14; i++) {
      seenText.push(await preview.innerText());
      if ((await preview.locator(sel).count()) > 0) return;
      const atEnd = await preview.locator(".cm-scroller").evaluate((sc) => {
        const before = sc.scrollTop;
        sc.scrollTop = Math.min(sc.scrollTop + sc.clientHeight * 0.8, sc.scrollHeight);
        return sc.scrollTop === before;
      });
      await sleep(300);
      if (atEnd) return;
    }
  };

  // Math, a disabled checkbox, syntax highlighting and line wrapping.
  await expect(preview.locator(".katex").first()).toBeVisible({ timeout: 8000 });
  const box = preview.getByTestId("task-checkbox").first();
  await expect(box).toBeVisible();
  await expect(box).toBeDisabled();
  const colors = await preview.evaluate((root) => {
    const spans = Array.from(root.querySelectorAll(".cm-line span"));
    const constSpan = spans.find((s) => s.textContent === "const");
    const base = root.querySelector(".cm-content");
    return { c: constSpan ? getComputedStyle(constSpan).color : null, base: base ? getComputedStyle(base).color : null };
  });
  expect(colors.c, "the `const` keyword has no highlight span").not.toBeNull();
  expect(colors.c, "code is not syntax-highlighted (keyword = base colour)").not.toBe(colors.base);
  const wrapGeom = await preview.evaluate((root) => {
    const line = Array.from(root.querySelectorAll(".cm-line")).find((l) => l.textContent?.includes("WRAPPROBE"));
    if (!line) return null;
    const lh = parseFloat(getComputedStyle(line).lineHeight) || 24;
    return { h: line.getBoundingClientRect().height, lh, right: line.getBoundingClientRect().right, paneRight: root.getBoundingClientRect().right };
  });
  expect(wrapGeom, "wrap probe line not rendered").not.toBeNull();
  expect(wrapGeom!.h, "long text does not wrap (single row)").toBeGreaterThan(wrapGeom!.lh * 1.8);
  expect(wrapGeom!.right, "wrapped text overflows the pane").toBeLessThanOrEqual(wrapGeom!.paneRight + 1);

  // Macros render through the same engine.
  await seek("[data-testid=callout-panel]");
  await expect(preview.locator("[data-testid=callout-panel]")).toHaveCount(1);
  await expect(preview.locator("[data-testid=callout-panel] strong")).toHaveText("bold");
  const calloutBg = await preview.locator("[data-testid=callout-panel]").evaluate((el) => {
    const cs = getComputedStyle(el);
    return { bg: cs.backgroundColor, bar: cs.backgroundImage };
  });
  expect(calloutBg.bg, "callout panel has no background tint").not.toBe("rgba(0, 0, 0, 0)");
  expect(calloutBg.bg).not.toBe("transparent");
  // The bar is a background gradient: a `border-left` would follow the rounded corner.
  expect(calloutBg.bar, "callout panel has no left colour bar").toMatch(/linear-gradient\(.*rgb/);

  await seek(".cm-lp-macro-wrap");
  await expect(preview.locator(".cm-lp-macro-wrap").first()).toHaveClass(/cm-lp-align-center/);

  await seek("[data-testid=macro-tabs]");
  const tabs = preview.locator("[data-testid=macro-tabs]");
  await expect(tabs.first()).toBeVisible();
  await expect(tabs.locator(".cm-lp-tab")).toHaveText(["One", "Two"]);

  await seek("table.cm-lp-table");
  await expect(preview.locator("table.cm-lp-table").first()).toBeVisible();

  // Scroll to the bottom so the <script> range renders, then check nothing was injected or run.
  await seek("__never-matches__");
  await expect(preview.locator("script")).toHaveCount(0);
  await expect(preview.locator("img[onerror]")).toHaveCount(0);
  await sleep(150);
  expect(await page.evaluate(() => (window as unknown as { __xssPreview?: number }).__xssPreview)).toBeUndefined();
  for (const t of seenText) {
    expect(t).not.toContain(":::note");
    expect(t).not.toContain("::::tabs");
    expect(t).not.toContain(":::tab[");
  }

  // The pane clips, the CM scroller scrolls, and the dialog stays in the viewport.
  const previewPane = page.getByTestId("template-picker-preview");
  const scroll = await previewPane.locator(".cm-scroller").evaluate((sc) => ({ sh: sc.scrollHeight, ch: sc.clientHeight }));
  expect(scroll.sh, "the tall content does not scroll inside the CM scroller").toBeGreaterThan(scroll.ch + 4);
  const dlg = (await page.getByTestId("template-picker").boundingBox())!;
  expect(dlg.y).toBeGreaterThanOrEqual(-1);
  expect(dlg.y + dlg.height).toBeLessThanOrEqual(page.viewportSize()!.height + 1);
  const pane = await previewPane.evaluate((el) => ({ cw: el.clientWidth, ch: el.clientHeight }));
  const dlgClient = await page.getByTestId("template-picker").evaluate((el) => ({ cw: el.clientWidth, ch: el.clientHeight }));
  expect(pane.cw, "preview pane is wider than the dialog (horizontal burst)").toBeLessThanOrEqual(dlgClient.cw);
  expect(pane.ch, "preview pane is taller than the dialog (vertical burst)").toBeLessThanOrEqual(dlgClient.ch);
});

// DialogContent's grid item has min-width:auto, which would let the body's min-content push the preview
// out of the dialog. The row uses min-w-0/w-full/max-w-full.
for (const vp of [{ width: 1310, height: 940 }, { width: 1280, height: 720 }]) {
  test(`the real torture-page preview stays inside the dialog at ${vp.width}×${vp.height}`, async ({ browser }) => {
    const page = await (await newContext(browser, { viewport: vp })).newPage();
    const src = await openScratch(page, `tmpl-torture-${vp.width}-${Date.now()}`);
    await enterEdit(page);
    await page.click("[data-pane=preview] .cm-content");
    await page.keyboard.insertText(TORTURE);
    await sleep(600);
    await page.getByTestId("publish-page").click();
    await sleep(700);

    await page.goto(`/p/${src}`);
    await page.waitForSelector("[data-pane=preview] .cm-content");
    await page.getByTestId("page-overflow-trigger").click();
    await page.getByTestId("save-template-open").click();
    await page.getByTestId("template-name").fill(`Torture ${vp.width}`);
    await page.getByTestId("save-template-submit").click();
    await sleep(500);

    await page.getByTestId("new-page-from-template").click();
    await page.waitForSelector("[data-testid=template-picker]");
    await page.getByTestId("template-picker-item").filter({ hasText: `Torture ${vp.width}` }).first().click();
    const preview = page.getByTestId("template-picker-preview-body");
    await expect(preview.locator(".cm-content")).toContainText("拷問ページ", { timeout: 8000 });
    await sleep(1200); // let mermaid and math settle

    // Both panes sit inside the dialog horizontally.
    const dlg = (await page.getByTestId("template-picker").boundingBox())!;
    const pane = (await page.getByTestId("template-picker-preview").boundingBox())!;
    // The body renders its own lists, so take the first one.
    const list = (await page.locator("[data-testid=template-picker] ul").first().boundingBox())!;
    expect(pane.x, "preview pane starts inside the dialog").toBeGreaterThanOrEqual(dlg.x - 1);
    expect(pane.x + pane.width, "preview pane ends inside the dialog").toBeLessThanOrEqual(dlg.x + dlg.width + 1);
    expect(list.x + list.width, "list pane ends inside the dialog").toBeLessThanOrEqual(dlg.x + dlg.width + 1);
    expect(pane.width, "preview pane is visibly wide (not crushed/clipped away)").toBeGreaterThan(200);
    expect(dlg.x).toBeGreaterThanOrEqual(-1);
    expect(dlg.x + dlg.width).toBeLessThanOrEqual(vp.width + 1);
    expect(dlg.y + dlg.height).toBeLessThanOrEqual(vp.height + 1);

    const m = await page.getByTestId("template-picker-preview").locator(".cm-scroller").evaluate((sc) => ({ ch: sc.clientHeight, sh: sc.scrollHeight }));
    expect(m.sh, "tall torture body scrolls inside the CM scroller").toBeGreaterThan(m.ch + 4);

    // The body contains a `:::` code span, so check only the marker forms.
    await expect(preview.locator("[data-testid=macro-tabs]").first()).toBeVisible({ timeout: 8000 });
    const text = await preview.innerText();
    expect(text).not.toContain("::::tabs");
    expect(text).not.toContain(":::tab[");
  });
}
