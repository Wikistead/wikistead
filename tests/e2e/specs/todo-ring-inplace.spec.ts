import { test, expect } from "@playwright/test";
import { openScratch, enterEdit, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Toggling a task updates the checkbox and progress ring in place (no rebuild), in the editor, the
// reading view and the sidebar, and survives fast clicking without flicker or leftover draft changes.
test("a toggle in the reading view keeps the same ring and checkbox", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `todo-view-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::todo[Sprint]\n- [x] alpha\n- [ ] beta\n- [ ] gamma\n:::\n\nbelow\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(600);
  // Publishing leaves edit mode, so this is already the view surface.
  await expect(page.getByTestId("edit-toggle")).toBeVisible({ timeout: 8000 });
  await sleep(500);

  const ring = page.locator("[data-pane=preview] [data-testid=todo-ring]");
  await expect(ring).toHaveAttribute("data-done", "1", { timeout: 6000 });
  const boxes = page.getByTestId("task-checkbox");
  await expect(boxes).toHaveCount(3);

  const arc = (await ring.locator(".cm-lp-todo-ring-arc").elementHandle())!;
  const betaBox = (await boxes.nth(1).elementHandle())!;
  const offsetBefore = await arc.getAttribute("stroke-dashoffset");

  await boxes.nth(1).click();
  await expect(ring).toHaveAttribute("data-done", "2", { timeout: 8000 });

  // Same nodes still attached: the reading view applied a minimal diff, so the ring can transition.
  expect(await arc.evaluate((el) => el.isConnected), "the ring arc was not replaced").toBe(true);
  expect(await betaBox.evaluate((el) => el.isConnected), "the checkbox was not replaced").toBe(true);
  expect(await betaBox.evaluate((el) => (el as HTMLInputElement).checked)).toBe(true);
  expect(await arc.getAttribute("stroke-dashoffset")).not.toBe(offsetBefore);
});

// A rebuild would flicker the checkbox and replace the ring's <circle>, so its stroke-dashoffset
// transition would never fire.
test("toggling a task updates the checkbox and ring in place", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "todo-inplace-ring");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::todo[Sprint]\n- [x] alpha\n- [ ] beta\n- [ ] gamma\n:::\n\nbelow\n");
  await sleep(400);
  await page.getByText("below").click();
  await sleep(200);

  const boxes = page.getByTestId("task-checkbox");
  await expect(boxes).toHaveCount(3);
  const ring = page.locator("[data-pane=preview] [data-testid=todo-ring]");
  await expect(ring).toHaveAttribute("data-done", "1");

  const betaBox = (await boxes.nth(1).elementHandle())!;
  const arc = (await ring.locator(".cm-lp-todo-ring-arc").elementHandle())!;
  const offsetBefore = await arc.getAttribute("stroke-dashoffset");

  await boxes.nth(1).click();
  await sleep(300);

  expect(await betaBox.evaluate((el) => el.isConnected), "the toggled checkbox was not rebuilt").toBe(true);
  expect(await betaBox.evaluate((el) => (el as HTMLInputElement).checked)).toBe(true);

  expect(await arc.evaluate((el) => el.isConnected), "the ring arc was not rebuilt").toBe(true);
  const offsetAfter = await arc.getAttribute("stroke-dashoffset");
  expect(offsetAfter).not.toBe(offsetBefore);
  await expect(ring).toHaveAttribute("data-done", "2");
});

// The sidebar row is virtualized and remounts after the pages refetch, so element identity cannot
// survive. The new ring replays its old-to-new offset on mount so it still animates.
test("the sidebar ring animates across the refetch remount", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const title = `todo-side-${Date.now()}`;
  await openScratch(page, title);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::todo[Sprint]\n- [x] alpha\n- [ ] beta\n- [ ] gamma\n:::\n\nbelow\n");
  await sleep(300);
  await page.getByTestId("publish-page").click(); // publishing fills the task counts, so the sidebar ring appears
  await sleep(600);
  await expect(page.getByTestId("edit-toggle")).toBeVisible({ timeout: 8000 });
  await sleep(500);

  // This first mount records the animation baseline.
  const row = page.locator("[data-testid=tree-page]", { hasText: title }).first();
  await row.scrollIntoViewIfNeeded();
  const sideRing = row.locator("[data-testid=page-task-ring]");
  await expect(sideRing).toHaveAttribute("data-done", "1", { timeout: 8000 });

  // Capture phase on document, so a brand-new arc element is counted too.
  await page.evaluate(() => {
    (window as unknown as { __sideRingRuns?: number }).__sideRingRuns = 0;
    document.addEventListener("transitionrun", (e) => {
      const t = e.target as HTMLElement;
      if (t?.classList?.contains("cm-lp-todo-ring-arc") && t.closest?.("[data-testid=tree-todo-ring]")) {
        (window as unknown as { __sideRingRuns?: number }).__sideRingRuns!++;
      }
    }, true);
  });

  await page.getByTestId("task-checkbox").nth(1).click();
  await expect(sideRing).toHaveAttribute("data-done", "2", { timeout: 8000 });
  await sleep(400); // let the replayed transition start
  const runs = await page.evaluate(() => (window as unknown as { __sideRingRuns?: number }).__sideRingRuns ?? 0);
  expect(runs, "the sidebar ring arc played a stroke-dashoffset transition").toBeGreaterThanOrEqual(1);
});

// Two quick clicks cancel out before the server folds either, so with the POST held both requests
// 409. A naive revert would leave the draft different from published, and independent refetches
// would blink the box.
async function doubleClickPin(browser: any, boxIndex: number, startChecked: boolean) {
  const page = await (await newContext(browser)).newPage();
  await page.route("**/tasks/toggle", async (route) => { await new Promise((r) => setTimeout(r, 800)); await route.continue(); });
  await openScratch(page, `todo-dbl-${boxIndex}-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::todo[Sprint]\n- [ ] alpha\n- [x] bravo\n:::\n\nbelow\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(600);
  await expect(page.getByTestId("edit-toggle")).toBeVisible({ timeout: 8000 });
  await sleep(500);

  const box = page.getByTestId("task-checkbox").nth(boxIndex);
  expect(await box.evaluate((el) => (el as HTMLInputElement).checked)).toBe(startChecked);
  await box.evaluate((el) => {
    const w = window as unknown as { __tl?: [number, boolean][] };
    w.__tl = [];
    const t0 = performance.now();
    const step = () => {
      w.__tl!.push([Math.round(performance.now() - t0), (el as HTMLInputElement).checked]);
      if (performance.now() - t0 < 6000) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
  await box.click();
  await sleep(120);
  await box.click();
  await sleep(6200); // both held POSTs settle + any refetch/dirty-poll lands inside the sampling window

  // Only the two optimistic transitions, ending on the start value.
  const tl = await page.evaluate(() => (window as unknown as { __tl?: [number, boolean][] }).__tl!);
  const transitions: [number, boolean][] = [];
  let cur: boolean | null = null;
  for (const [t, v] of tl) { if (v !== cur) { transitions.push([t, v]); cur = v; } }
  expect(transitions.length, `only the two clicks changed the box (timeline: ${transitions.map(([t, v]) => `${t}ms:${v}`).join(" -> ")})`).toBeLessThanOrEqual(3);
  expect(cur, "settled on the optimistic final value").toBe(startChecked);
  expect(await box.evaluate((el) => (el as HTMLInputElement).checked)).toBe(startChecked);

  // Failed round-trips must leave the draft equal to published (no "unpublished changes" badge).
  await expect(page.getByTestId("unpublished-badge")).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("edit-toggle")).toBeVisible({ timeout: 8000 });
  await sleep(1200); // let the dirty poll arrive
  await expect(page.getByTestId("unpublished-badge"), "no dirty residue after a reload").toHaveCount(0);
}

test("a rapid double-click (starting unchecked) shows no extra blink and leaves no dirty residue", async ({ browser }) => {
  await doubleClickPin(browser, 0, false);
});

test("a rapid double-click (starting checked) shows no extra blink and leaves no dirty residue", async ({ browser }) => {
  await doubleClickPin(browser, 1, true);
});

// A native checkbox can revert an optimistic mousedown flip on mouseup, showing the old state for
// the whole round-trip. Only a real click reproduces this (element.click() has no mousedown).
test("a real fast click never shows the reverted state while the toggle is in flight", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  // Hold the toggle POST to widen the window.
  await page.route("**/tasks/toggle", async (route) => {
    await new Promise((r) => setTimeout(r, 1200));
    await route.continue();
  });
  await openScratch(page, `todo-fastclick-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::todo[Sprint]\n- [ ] alpha\n- [x] bravo\n:::\n\nbelow\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(600);
  await expect(page.getByTestId("edit-toggle")).toBeVisible({ timeout: 8000 });
  await sleep(500);
  const boxes = page.getByTestId("task-checkbox");
  await expect(boxes).toHaveCount(2);

  await boxes.nth(0).click();
  const onSamples: boolean[] = [];
  for (let t = 0; t < 10; t++) { await sleep(100); onSamples.push(await boxes.nth(0).evaluate((el) => (el as HTMLInputElement).checked)); }
  expect(onSamples.every(Boolean), `alpha stayed checked while the toggle was in flight (samples: ${onSamples.join(",")})`).toBe(true);
  await sleep(800); // let the held POST finish and the refetch settle
  expect(await boxes.nth(0).evaluate((el) => (el as HTMLInputElement).checked), "alpha confirmed on").toBe(true);

  await boxes.nth(1).click();
  const offSamples: boolean[] = [];
  for (let t = 0; t < 10; t++) { await sleep(100); offSamples.push(await boxes.nth(1).evaluate((el) => (el as HTMLInputElement).checked)); }
  expect(offSamples.every((v) => !v), `bravo stayed unchecked while the toggle was in flight (samples: ${offSamples.join(",")})`).toBe(true);
  await sleep(800);
  expect(await boxes.nth(1).evaluate((el) => (el as HTMLInputElement).checked), "bravo confirmed off").toBe(false);
});

// The 1500ms published poll must not fire between rapid toggles, or it would repaint the box with
// the intermediate committed state. Hold both POSTs and serve that state to any poll in the window.
test("the published poll never repaints an intermediate state during a toggle burst", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  let holdToggles = false;
  let serveIntermediate = false;
  const INTERMEDIATE = ":::todo[Sprint]\n- [x] alpha\n- [x] bravo\n:::\n\nbelow\n";
  await page.route("**/tasks/toggle", async (route) => {
    if (holdToggles) await new Promise((r) => setTimeout(r, 2500));
    await route.continue();
  });
  await page.route("**/published", async (route) => {
    if (serveIntermediate && route.request().method() === "GET") {
      await route.fulfill({ contentType: "application/json", body: JSON.stringify({ publishedMd: INTERMEDIATE, publishedAt: new Date().toISOString(), hasUnpublishedChanges: false }) });
      return;
    }
    await route.continue();
  });
  await openScratch(page, `todo-poll-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::todo[Sprint]\n- [ ] alpha\n- [x] bravo\n:::\n\nbelow\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(600);
  await expect(page.getByTestId("edit-toggle")).toBeVisible({ timeout: 8000 });
  await sleep(500);
  const box = page.getByTestId("task-checkbox").nth(0);
  expect(await box.evaluate((el) => (el as HTMLInputElement).checked)).toBe(false);

  await box.evaluate((el) => {
    const w = window as unknown as { __tl?: [number, boolean][] };
    w.__tl = [];
    const t0 = performance.now();
    const step = () => {
      w.__tl!.push([Math.round(performance.now() - t0), (el as HTMLInputElement).checked]);
      if (performance.now() - t0 < 6000) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
  holdToggles = true;
  serveIntermediate = true; // any poll during the burst sees the state after the first click
  await box.click(); // checked, POST 1 held
  await sleep(120);
  await box.click(); // unchecked (final), POST 2 held
  // Stop serving the intermediate state just before the held POSTs complete, so the refetch after the
  // burst gets real data. An ungated poll tick (≤1500ms) falls inside this window.
  await sleep(2200);
  serveIntermediate = false;
  holdToggles = false;
  await sleep(3400); // held POSTs complete and the refetch applies the real state

  const tl = await page.evaluate(() => (window as unknown as { __tl?: [number, boolean][] }).__tl!);
  const transitions: [number, boolean][] = [];
  let cur: boolean | null = null;
  for (const [t, v] of tl) { if (v !== cur) { transitions.push([t, v]); cur = v; } }
  expect(
    transitions.length,
    `only the two optimistic flips moved the box (timeline: ${transitions.map(([t, v]) => `${t}ms:${v}`).join(" -> ")})`,
  ).toBeLessThanOrEqual(3); // initial sample, on, off. A 4th would be the poll repaint
  expect(cur, "settled on the optimistic final value (unchecked)").toBe(false);
});

// The server folds pending flips under a per-page lock and a losing request answers a silent
// `task_burst` 409, so only 200/409 are expected and nothing may surface to the user.
async function burstPin(browser: any, clicks: { boxIndex: number }[], expectFinal: boolean[], tag: string) {
  const page = await (await newContext(browser)).newPage();
  const toggleStatuses: number[] = [];
  const toggleCodes: string[] = [];
  page.on("response", (r: { url: () => string; status: () => number; request: () => { method: () => string }; json: () => Promise<unknown> }) => {
    if (!r.url().includes("/tasks/toggle") || r.request().method() !== "POST") return;
    toggleStatuses.push(r.status());
    if (r.status() !== 200) void r.json().then((b) => toggleCodes.push(String((b as { code?: string })?.code ?? "?"))).catch(() => {});
  });
  // Each fold takes 600ms, so a 3-click burst outruns the first one.
  await page.route("**/tasks/toggle", async (route: { continue: () => Promise<void> }) => {
    await new Promise((r) => setTimeout(r, 600));
    await route.continue();
  });
  await openScratch(page, `todo-burst-${tag}-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::todo[Sprint]\n- [ ] alpha\n- [ ] beta\n- [x] gamma\n:::\n\nbelow\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(600);
  await expect(page.getByTestId("edit-toggle")).toBeVisible({ timeout: 8000 });
  await sleep(500);
  const boxes = page.getByTestId("task-checkbox");
  await expect(boxes).toHaveCount(3);

  // Real clicks ~120ms apart.
  for (const c of clicks) {
    await boxes.nth(c.boxIndex).click();
    await sleep(120);
  }
  await sleep(600 * clicks.length + 2500); // serialized folds and the refetch settle

  // Every click reached the server, and any rejection is the harmless burst one.
  expect(toggleStatuses.length).toBe(clicks.length);
  expect(toggleStatuses.every((s) => s === 200 || s === 409), `only 200/409 in the burst (statuses: ${toggleStatuses.join(",")})`).toBe(true);
  expect(toggleCodes.every((c) => c !== "task_draft_dirty"), `no dirty-draft rejection on a clean page (codes: ${toggleCodes.join(",")})`).toBe(true);
  await expect(page.locator("[data-sonner-toast]"), "a burst never raises an error toast").toHaveCount(0);

  // Final states match the click parity.
  for (let i = 0; i < expectFinal.length; i++) {
    expect(await boxes.nth(i).evaluate((el) => (el as HTMLInputElement).checked), `box ${i} final state`).toBe(expectFinal[i]!);
  }

  // The draft equals published, also after a reload.
  await expect(page.getByTestId("unpublished-badge")).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("edit-toggle")).toBeVisible({ timeout: 8000 });
  await sleep(1200);
  await expect(page.getByTestId("unpublished-badge"), "no dirty residue after a reload").toHaveCount(0);
  for (let i = 0; i < expectFinal.length; i++) {
    expect(await boxes.nth(i).evaluate((el) => (el as HTMLInputElement).checked), `box ${i} state after reload`).toBe(expectFinal[i]!);
  }
}

test("a fast burst across different boxes applies every flip", async ({ browser }) => {
  // Without server-side folding, flips 2 and 3 would hit a dirty draft and 409.
  await burstPin(browser, [{ boxIndex: 0 }, { boxIndex: 1 }, { boxIndex: 2 }], [true, true, false], "diff");
});

test("a fast triple click on one box applies every flip in order", async ({ browser }) => {
  // Without server-side folding, flips 1 and 2 would cancel out in the draft.
  await burstPin(browser, [{ boxIndex: 0 }, { boxIndex: 0 }, { boxIndex: 0 }], [true, false, true], "same");
});

// All rings (body, title band, sidebar) update optimistically on click, before the round-trip finishes.
test("with the toggle stalled 2s, a click updates the box and all three rings at once", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const title = `todo-stalled-${Date.now()}`;
  await openScratch(page, title);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::todo[Sprint]\n- [x] alpha\n- [ ] beta\n- [ ] gamma\n:::\n\nbelow\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(600);
  await expect(page.getByTestId("edit-toggle")).toBeVisible({ timeout: 8000 });
  await sleep(600);

  const bodyRing = page.locator("[data-pane=preview] [data-testid=todo-ring]");
  // The band ring and the tree rings share a component, so address the band by its wrapper.
  const bandRing = page.getByTestId("band-task-ring").getByTestId("page-task-ring");
  // Scope to this page's row: the shared scratch space holds rows from other specs.
  const treeRing = page.locator("[data-testid=sidebar] [data-testid=tree-page]", { hasText: title }).getByTestId("page-task-ring");
  await expect(bodyRing).toHaveAttribute("data-done", "1", { timeout: 8000 });
  await expect(bandRing).toHaveAttribute("data-done", "1", { timeout: 8000 });
  await expect(treeRing).toHaveAttribute("data-done", "1", { timeout: 8000 });

  // Stall the server well past every assertion timeout below.
  await page.route("**/tasks/toggle", async (route) => {
    await new Promise((r) => setTimeout(r, 2000));
    await route.continue();
  });

  const boxes = page.getByTestId("task-checkbox");
  await boxes.nth(1).click();

  // Short timeouts: only the local optimistic update can satisfy these.
  await expect(boxes.nth(1), "the box flips on the click frame").toBeChecked({ timeout: 700 });
  await expect(bodyRing, "body :::todo ring moves without the round-trip").toHaveAttribute("data-done", "2", { timeout: 700 });
  await expect(bandRing, "title-band ring moves without the round-trip").toHaveAttribute("data-done", "2", { timeout: 700 });
  await expect(treeRing, "sidebar ring moves without the round-trip").toHaveAttribute("data-done", "2", { timeout: 700 });

  // The committed numbers agree once the stalled request completes.
  await sleep(2600);
  await expect(bodyRing).toHaveAttribute("data-done", "2");
  await expect(bandRing).toHaveAttribute("data-done", "2");
  await expect(boxes.nth(1)).toBeChecked();
});

// The final state matches the click count. A transient `task_burst` 409 must not raise a toast or
// undo a visible flip.
test("a 4-click burst applies every flip with no error toast or rollback", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, `todo-burst4-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::todo[Sprint]\n- [ ] a\n- [ ] b\n- [ ] c\n- [ ] d\n:::\n\nbelow\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(600);
  await expect(page.getByTestId("edit-toggle")).toBeVisible({ timeout: 8000 });
  await sleep(600);

  const bodyRing = page.locator("[data-pane=preview] [data-testid=todo-ring]");
  await expect(bodyRing).toHaveAttribute("data-done", "0", { timeout: 8000 });
  const boxes = page.getByTestId("task-checkbox");
  for (let i = 0; i < 4; i++) {
    await boxes.nth(i).click();
    await sleep(90); // faster than a round-trip
  }
  await expect(bodyRing, "all four flips are visible without waiting").toHaveAttribute("data-done", "4", { timeout: 1500 });
  await expect(page.locator("[data-sonner-toast]"), "a burst 409 is silent").toHaveCount(0);
  await sleep(2500);
  await expect(bodyRing, "the committed state matches the click count").toHaveAttribute("data-done", "4");
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
});
