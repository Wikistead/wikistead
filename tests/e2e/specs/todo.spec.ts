import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

const content = (p: import("@playwright/test").Page) => p.locator("[data-pane=preview] .cm-content").innerText();

// :::todo, the promoted form of a GFM task list, renders as a tinted box on the line path, so its body
// stays a real task list with interactive checkboxes.
test(":::todo renders a container box whose body checkboxes stay interactive", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "todo-box");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::todo[Sprint]\n- [x] alpha\n- [ ] beta\n- [ ] gamma\n:::\n\nbelow\n");
  await sleep(400);
  await page.getByText("below").click();
  await sleep(200);

  await expect(page.locator("[data-pane=preview] .cm-lp-todo").first()).toBeVisible();
  expect(await content(page)).not.toContain(":::todo");
  await expect(page.locator("[data-pane=preview] .cm-lp-todo.cm-lp-directive-label[data-label='Sprint']")).toHaveCount(1);
  // The ring counts this block's checkboxes.
  const ring = page.locator("[data-pane=preview] [data-testid=todo-ring]");
  await expect(ring).toHaveCount(1);
  await expect(ring).toHaveAttribute("data-done", "1");
  await expect(ring).toHaveAttribute("data-total", "3");
  await expect(ring.locator(".cm-lp-todo-ring-label")).toHaveText("1/3");

  const boxes = page.getByTestId("task-checkbox");
  await expect(boxes).toHaveCount(3);
  await expect(boxes.nth(0)).toBeChecked();
  await expect(boxes.nth(1)).not.toBeChecked();

  await boxes.nth(1).click();
  await sleep(200);
  await expect(boxes.nth(1)).toBeChecked();
  await expect(page.locator("[data-pane=preview] [data-testid=todo-ring]")).toHaveAttribute("data-done", "2");
});

// Ctrl+Enter on a plain task list wraps it in :::todo.
test("Ctrl+Enter promotes a plain task list to :::todo", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "todo-promote");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("- [ ] alpha\n- [ ] beta\nbelow"); // insertText avoids list continuation
  await sleep(200);
  await page.keyboard.press("ArrowUp");
  await sleep(100);
  await page.keyboard.press("Control+Enter");
  await sleep(200);
  await page.keyboard.type("Mine"); // the caret is in the title

  await page.getByTestId("displaymode-source").click();
  await sleep(200);
  const src = await content(page);
  expect(src).toContain(":::todo[Mine]");
  expect(src).toContain("- [ ] alpha");
  expect(src).toContain("- [ ] beta");
  expect(src).toContain("below");

  await page.getByTestId("displaymode-live").click();
  await sleep(200);
  await page.getByText("below").click();
  await sleep(150);
  await expect(page.locator("[data-pane=preview] .cm-lp-todo").first()).toBeVisible();
  const ring = page.locator("[data-pane=preview] [data-testid=todo-ring]");
  await expect(ring).toHaveAttribute("data-total", "2");
  await expect(ring).toHaveAttribute("data-done", "0");
});

// The header ✕ button unwraps a :::todo back to a plain task list.
test("the header ✕ demotes a :::todo back to a plain task list", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "todo-demote-btn");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::todo[Sprint]\n- [x] alpha\n- [ ] beta\n:::\n\nbelow\n");
  await sleep(400);
  await page.getByText("below").click();
  await sleep(200);

  const todo = page.locator("[data-pane=preview] .cm-lp-todo").first();
  await todo.hover();
  await sleep(120);
  await page.getByTestId("todo-demote").first().click({ force: true });
  await sleep(250);

  await page.getByTestId("displaymode-source").click();
  await sleep(200);
  const src = await content(page);
  expect(src).not.toContain(":::todo");
  expect(src).toContain("- [x] alpha");
  expect(src).toContain("- [ ] beta");
});

// The title band ring counts all of the page's checkboxes and updates live.
test("the title band shows a live page-progress ring from the page's checkboxes", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "page-ring");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("- [x] done one\n- [ ] todo two\n- [ ] todo three\n");
  await sleep(400);

  const ring = page.getByTestId("page-task-ring");
  await expect(ring).toHaveCount(1);
  await expect(ring).toHaveAttribute("data-total", "3");
  await expect(ring).toHaveAttribute("data-done", "1");
  await expect(ring.locator(".cm-lp-todo-ring-label")).toHaveText("1/3");

  await page.keyboard.insertText("- [x] done four\n");
  await sleep(300);
  await expect(page.getByTestId("page-task-ring")).toHaveAttribute("data-total", "4");
  await expect(page.getByTestId("page-task-ring")).toHaveAttribute("data-done", "2");
});

test("no page ring when the page has no checkboxes", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "page-ring-none");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("# Just a heading\n\nsome prose, no tasks\n");
  await sleep(400);
  expect(await page.getByTestId("page-task-ring").count()).toBe(0);
});

// The sidebar tree shows a ring on pages with a :::todo. Counts are persisted on publish.
test("the sidebar shows a :::todo progress ring on a published page (persisted aggregate)", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1280, height: 800 } })).newPage();
  const name = `todo-sidebar-${Date.now()}`;
  await openScratch(page, name);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::todo[Sprint]\n- [x] a\n- [ ] b\n:::\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(800);

  const row = page.getByTestId("tree-page-name").filter({ hasText: name }).locator("..");
  const ring = row.getByTestId("tree-todo-ring").locator("[data-testid=page-task-ring]");
  await expect(ring).toHaveAttribute("data-done", "1", { timeout: 6000 });
  await expect(ring).toHaveAttribute("data-total", "2");
});

test(":::todo round-trips as :::todo plus a GFM task list", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "todo-roundtrip");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::todo[Plan]\n- [ ] one\n- [ ] two\n:::\n");
  await sleep(300);
  await page.getByTestId("displaymode-source").click();
  await sleep(200);
  const src = await content(page);
  expect(src).toContain(":::todo[Plan]");
  expect(src).toContain("- [ ] one");
  expect(src).toContain("- [ ] two");
});


test("the :::todo header ring is vertically centered on its line", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "todo-ring-center");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::todo[Sprint]\n- [x] a\n- [ ] b\n:::\n\nbelow\n");
  await sleep(300);
  const ring = page.locator("[data-pane=preview] [data-testid=todo-ring]");
  await expect(ring).toBeVisible();
  const dy = await ring.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const line = el.closest(".cm-line")!.getBoundingClientRect();
    return Math.abs((r.top + r.height / 2) - (line.top + line.height / 2));
  });
  expect(dy).toBeLessThanOrEqual(1.5);
});

test("the sidebar :::todo ring is vertically centered in its tree row", async ({ browser }) => {
  const page = await (await newContext(browser, { viewport: { width: 1280, height: 800 } })).newPage();
  const name = `todo-ring-side-${Date.now()}`;
  await openScratch(page, name);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::todo[Sprint]\n- [x] a\n- [ ] b\n:::\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(800);
  const row = page.getByTestId("tree-page-name").filter({ hasText: name }).locator("..");
  const ring = row.getByTestId("tree-todo-ring");
  await expect(ring.locator("[data-testid=page-task-ring]")).toHaveAttribute("data-done", "1", { timeout: 6000 });
  const dy = await ring.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const nameEl = el.parentElement!.querySelector('[data-testid="tree-page-name"]')!.getBoundingClientRect();
    return Math.abs((r.top + r.height / 2) - (nameEl.top + nameEl.height / 2));
  });
  expect(dy).toBeLessThanOrEqual(1.5);
});

test("the palette 'Todo (ring)' entry inserts a rich :::todo directly, caret in the title", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "todo-palette");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.type("/todo");
  await expect(page.getByTestId("slash-palette")).toBeVisible();
  await page.locator('[data-testid="slash-item-todo-ring"]').click();
  await sleep(200);
  await page.keyboard.type("Sprint"); // the caret is in the title
  await sleep(150);
  await page.getByTestId("displaymode-source").click();
  await sleep(200);
  const src = await content(page);
  expect(src).toContain(":::todo[Sprint]");
  expect(src).toContain("- [ ] ");
});

test("multiple :::todo blocks — independent header rings, summed page ring", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "todo-multi");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  // Block One 1/2, block Two 2/3, outside 0/1, so the page is 3/6.
  await page.keyboard.insertText(":::todo[One]\n- [x] a\n- [ ] b\n:::\n\n:::todo[Two]\n- [x] c\n- [x] d\n- [ ] e\n:::\n\n- [ ] outside\n\nend\n");
  await sleep(400);
  const rings = page.locator("[data-pane=preview] [data-testid=todo-ring]");
  await expect(rings).toHaveCount(2);
  await expect(rings.nth(0)).toHaveAttribute("data-done", "1");
  await expect(rings.nth(0)).toHaveAttribute("data-total", "2");
  await expect(rings.nth(1)).toHaveAttribute("data-done", "2");
  await expect(rings.nth(1)).toHaveAttribute("data-total", "3");
  // The testid is shared with sidebar rings of other pages, so select by this page's total.
  const pageRing = page.locator('[data-testid=page-task-ring][data-total="6"]');
  await expect(pageRing).toHaveCount(1);
  await expect(pageRing).toHaveAttribute("data-done", "3");
});


// display:block keeps the inline svg from sinking to the baseline.
test("the title-band page ring is vertically centered on the meta row", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "page-ring-center");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("- [x] done one\n- [ ] todo two\n");
  await sleep(400);
  // The band ring is the one not inside a tree-todo-ring.
  const dy = await page.evaluate(() => {
    const band = Array.from(document.querySelectorAll("[data-testid=page-task-ring]")).find((e) => !e.closest("[data-testid=tree-todo-ring]"));
    if (!band) return null;
    const r = band.getBoundingClientRect();
    const row = band.parentElement!.getBoundingClientRect();
    return Math.abs((r.top + r.height / 2) - (row.top + row.height / 2));
  });
  expect(dy, "no band page-ring found").not.toBeNull();
  expect(dy!).toBeLessThanOrEqual(1.5);
});

// Completion is shown by colour only: warning below 100%, tip at 100%.
test("the ring arc is orange below 100% and turns green at 100%", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "ring-complete-color");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::todo[Done soon]\n- [x] a\n- [ ] b\n:::\n\nbelow\n");
  await sleep(400);

  const ring = page.locator("[data-pane=preview] [data-testid=todo-ring]");
  await expect(ring).toHaveAttribute("data-total", "2");
  await expect(ring).toHaveAttribute("data-done", "1");
  const arc = ring.locator(".cm-lp-todo-ring-arc");
  await expect(arc).not.toHaveClass(/cm-lp-todo-ring-complete/);
  const strokes = await arc.evaluate((el) => {
    const cs = getComputedStyle(el);
    const root = getComputedStyle(document.documentElement);
    return { arc: cs.stroke, warning: root.getPropertyValue("--callout-warning").trim(), tip: root.getPropertyValue("--callout-tip").trim() };
  });
  expect(strokes.warning).not.toBe("");
  expect(strokes.tip).not.toBe("");
  expect(strokes.warning).not.toBe(strokes.tip);

  expect(await ring.locator(".cm-lp-todo-ring-check").count()).toBe(0);

  await page.getByTestId("task-checkbox").nth(1).click();
  await sleep(300);
  await expect(page.locator("[data-pane=preview] [data-testid=todo-ring]")).toHaveAttribute("data-done", "2");
  const fullArc = page.locator("[data-pane=preview] [data-testid=todo-ring] .cm-lp-todo-ring-arc");
  await expect(fullArc).toHaveClass(/cm-lp-todo-ring-complete/);
  expect(await page.locator("[data-pane=preview] [data-testid=todo-ring] .cm-lp-todo-ring-check").count()).toBe(0);
  const painted = await fullArc.evaluate((el) => getComputedStyle(el).stroke);
  expect(painted).not.toBe(strokes.arc);
  // The title-band ring gets the same class. Data attributes distinguish it from sidebar rings.
  await expect(page.locator("[data-testid=page-task-ring][data-done='2'][data-total='2'] .cm-lp-todo-ring-arc").first()).toHaveClass(/cm-lp-todo-ring-complete/);
});

test("no checkbox animation fires on toggle or reveal", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "cb-no-pop");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("- [x] alpha\n\nbeta\n");
  await sleep(300);
  await page.evaluate(() => {
    (window as unknown as { __cbAnims: number }).__cbAnims = 0;
    document.querySelector("[data-pane=preview] .cm-content")!.addEventListener("animationstart", (e) => {
      const t = e.target as HTMLElement;
      if (t?.classList?.contains("cm-lp-checkbox")) (window as unknown as { __cbAnims: number }).__cbAnims++;
    }, true);
  });
  await page.getByText("alpha").click();
  await sleep(150);
  await page.getByText("beta", { exact: true }).click();
  await sleep(200);
  await page.getByTestId("task-checkbox").first().click();
  await sleep(150);
  await page.getByTestId("task-checkbox").first().click();
  await sleep(250);
  expect(await page.evaluate(() => (window as unknown as { __cbAnims: number }).__cbAnims)).toBe(0);
});

test("todo icon centres on the block and the box radius equals the callout panel's", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "todo-icon-geom");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::todo[Sprint]\n- [ ] a\n- [ ] b\n- [ ] c\n- [ ] d\n:::\n\n:::info[Ref]\nbody text\n:::\n\nbelow\n");
  await sleep(500);

  await sleep(200); // the icon is positioned after a measure frame
  const geom = await page.evaluate(() => {
    const lines = Array.from(document.querySelectorAll("[data-pane=preview] .cm-line.cm-lp-todo"));
    if (lines.length === 0) return null;
    const boxes = lines.map((l) => l.getBoundingClientRect());
    const blockTop = Math.min(...boxes.map((b) => b.top));
    const blockBottom = Math.max(...boxes.map((b) => b.bottom));
    const icon = document.querySelector("[data-pane=preview] [data-testid=todo-block-icon]");
    if (!icon) return { missingIcon: true } as const;
    const r = icon.getBoundingClientRect();
    return { blockCenter: (blockTop + blockBottom) / 2, iconCenter: r.top + r.height / 2, w: r.width };
  });
  expect(geom, "todo block lines not found").not.toBeNull();
  expect((geom as { missingIcon?: boolean }).missingIcon, "block icon missing").toBeFalsy();
  const g = geom as { blockCenter: number; iconCenter: number; w: number };
  expect(g.w, "icon has zero size").toBeGreaterThan(8);
  expect(Math.abs(g.iconCenter - g.blockCenter), `icon centre ${g.iconCenter} vs block centre ${g.blockCenter}`).toBeLessThanOrEqual(2);

  // The icon lives in the gutter, so the header's own icon is hidden.
  const headerIconDisplay = await page.evaluate(() => {
    const open = document.querySelector("[data-pane=preview] .cm-line.cm-lp-todo.cm-lp-directive-label");
    return open ? getComputedStyle(open, "::before").display : null;
  });
  expect(headerIconDisplay).toBe("none");

  const radii = await page.evaluate(() => {
    const first = document.querySelector("[data-pane=preview] .cm-line.cm-lp-todo-first");
    const panel = document.querySelector("[data-pane=preview] [data-testid=callout-panel]");
    return {
      todo: first ? getComputedStyle(first).borderTopLeftRadius : null,
      panel: panel ? getComputedStyle(panel).borderRadius : null,
    };
  });
  expect(radii.todo, "todo first-line radius missing").not.toBeNull();
  expect(radii.panel, "callout panel not rendered").not.toBeNull();
  expect(radii.todo).toBe(radii.panel);
});
