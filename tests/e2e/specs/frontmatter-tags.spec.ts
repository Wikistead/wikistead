import { test, expect, type Page } from "@playwright/test";
import { enterEdit, openScratch, sleep, PAGE_API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// Frontmatter tag chips, /tags, vim dd on the block, and the :::tagged / :::children lists.

const srcText = async (p: Page) => {
  await p.getByTestId("displaymode-source").click();
  await sleep(250);
  return p.locator("[data-pane=preview] .cm-content").innerText();
};

test("frontmatter renders as tag chips and editing them writes the tags line", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "fm-widget");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("---\ntags: [alpha]\n---\n\nbody text\n");
  await sleep(400);
  // A caret inside the frontmatter shows raw YAML, so move to the end.
  await page.keyboard.press("Control+End");
  await sleep(400);
  const widget = page.getByTestId("frontmatter-widget");
  await expect(widget).toBeVisible();
  await expect(page.getByTestId("fm-tag-alpha")).toBeVisible();
  await page.getByTestId("fm-tag-input").click();
  await page.keyboard.type("Beta");
  await page.keyboard.press("Enter");
  await sleep(300);
  await expect(page.getByTestId("fm-tag-beta")).toBeVisible();
  await page.getByTestId("fm-tag-remove-alpha").click();
  await sleep(300);
  await expect(page.getByTestId("fm-tag-alpha")).toHaveCount(0);
  const s = await srcText(page);
  expect(s).toContain("tags: [Beta]");
  expect(s).not.toContain("alpha");
});

test("/tags palette command creates the frontmatter block at doc start", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "fm-palette");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("some body first\n");
  await page.keyboard.type("/tags");
  await expect(page.getByTestId("slash-palette")).toBeVisible();
  await page.click('[data-testid="slash-item-page-tags"]');
  await sleep(300);
  const s = await srcText(page);
  expect(s.startsWith("---")).toBe(true);
  expect(s).toContain("tags: []");
  expect(s).toContain("some body first");
});

test("vim dd on frontmatter deletes the whole block", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openScratch(page, "fm-vim-dd");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("---\ntags: [zap]\n---\n\nline one\nline two\n");
  await sleep(300);
  await page.keyboard.press("Control+Alt+v");
  await sleep(300);
  await page.keyboard.press("Escape");
  await page.keyboard.type("gg"); // doc-line motion lands on the atom
  await sleep(200);
  await page.keyboard.type("dd"); // deletes the whole block
  await sleep(400);
  const s = await srcText(page);
  expect(s).not.toContain("tags: [zap]");
  expect(s).not.toContain("---");
  expect(s).toContain("line one");
});

test(":::tagged lists published pages with the tag", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  // A tagged page, published.
  const tagged = await openScratch(page, "fm-tagged-member");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText("---\ntags: [e2e-frontmatter-tag]\n---\n\ntagged body\n");
  await sleep(300);
  await page.getByTestId("publish-page").click();
  await sleep(800);

  // A hub page with a :::tagged block.
  await openScratch(page, "fm-tagged-hub");
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::tagged\ne2e-frontmatter-tag\n:::\n\ntail\n");
  await page.keyboard.press("Control+End");
  await sleep(800);
  const item = page.locator(`[data-testid="macro-tagged-item-${tagged}"]`);
  await expect(item).toBeVisible({ timeout: 10000 });
  await expect(item).toHaveText("fm-tagged-member");
});

// `:::children` has an empty body and must not be treated as an empty macro, or it never fetches its list.
test(":::children lists published child pages in edit", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const parent = await openScratch(page, "fm-children-parent");
  // Two published children, via the API.
  const childIds = await page.evaluate(async ({ parent, api }) => {
    const H = { Authorization: "Bearer dev-token", "content-type": "application/json" };
    const ids: string[] = [];
    for (const title of ["fm-child-A", "fm-child-B"]) {
      const r = await fetch(`${api}/spaces/demo_space/pages`, { method: "POST", headers: H, body: JSON.stringify({ title, parentId: parent }) });
      const { id } = (await r.json()) as { id: string };
      await fetch(`${api}/pages/${id}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
      ids.push(id);
    }
    return ids;
  }, { parent, api: PAGE_API });

  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::children\n:::\n\ntail\n");
  await page.keyboard.press("Control+End");
  await sleep(800);
  // Not the empty-macro placeholder but the resolved list.
  await expect(page.getByTestId("macro-empty")).toHaveCount(0);
  // …but the host-resolved list with both children
  for (const id of childIds) {
    await expect(page.locator(`[data-testid="macro-children-item-${id}"]`)).toBeVisible({ timeout: 10000 });
  }
});

// `:::children` nests grandchildren and renders as a plain bullet list.
test(":::children nests grandchildren and renders without the box chrome", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const parent = await openScratch(page, "fm-children-tree");
  const { child, grand } = await page.evaluate(async ({ parent, api }) => {
    const H = { Authorization: "Bearer dev-token", "content-type": "application/json" };
    const mk = async (title: string, parentId: string) => {
      const r = await fetch(`${api}/spaces/demo_space/pages`, { method: "POST", headers: H, body: JSON.stringify({ title, parentId }) });
      const { id } = (await r.json()) as { id: string };
      await fetch(`${api}/pages/${id}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
      return id;
    };
    const child = await mk("fm-tree-child", parent);
    const grand = await mk("fm-tree-grand", child);
    return { child, grand };
  }, { parent, api: PAGE_API });

  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::children\n:::\n\ntail\n");
  await page.keyboard.press("Control+End");
  await sleep(800);
  const childItem = page.locator(`[data-testid="macro-children-item-${child}"]`);
  const grandItem = page.locator(`[data-testid="macro-children-item-${grand}"]`);
  await expect(childItem).toBeVisible({ timeout: 10000 });
  await expect(grandItem).toBeVisible();
  // Grandchild is in a nested list under the child.
  const nested = await grandItem.evaluate((el) => !!el.closest("ul.cm-lp-backlinks-sub"));
  expect(nested, "grandchild rendered inside a nested sub-<ul>").toBe(true);
  const cb = (await childItem.boundingBox())!;
  const gb = (await grandItem.boundingBox())!;
  expect(gb.x, "nested item is indented").toBeGreaterThan(cb.x + 8);
  // No box chrome, ordinary bullets.
  const box = page.locator("[data-testid=macro-children]").first();
  const style = await box.evaluate((el) => {
    const s = getComputedStyle(el);
    const ul = getComputedStyle(el.querySelector("ul")!);
    return { bg: s.backgroundColor, borderW: s.borderTopWidth, listStyle: ul.listStyleType };
  });
  expect(style.bg, "no background").toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
  expect(style.borderW, "no border").toBe("0px");
  expect(style.listStyle, "disc bullets").toBe("disc");
});

// `:::children` nested in details or columns also resolves the real list.
test(":::children nested in details and columns resolves the real list", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  const parent = await openScratch(page, "fm-children-in-containers");
  const { child, grand } = await page.evaluate(async ({ parent, api }) => {
    const H = { Authorization: "Bearer dev-token", "content-type": "application/json" };
    const mk = async (title: string, parentId: string) => {
      const r = await fetch(`${api}/spaces/demo_space/pages`, { method: "POST", headers: H, body: JSON.stringify({ title, parentId }) });
      const { id } = (await r.json()) as { id: string };
      await fetch(`${api}/pages/${id}/publish`, { method: "POST", headers: { Authorization: "Bearer dev-token" } });
      return id;
    };
    const child = await mk("fm-container-child", parent);
    const grand = await mk("fm-container-grand", child);
    return { child, grand };
  }, { parent, api: PAGE_API });

  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(":::details[Kids]\n:::children\n:::\n:::\n\n::::columns\n:::column\n:::children\n:::\n:::\n:::column\nplain\n:::\n::::\n\ntail\n");
  await page.keyboard.press("Control+End");
  await sleep(1200); // nested renders and fetches settle

  // The details body holds a resolved list even while collapsed.
  const detailsList = page.locator("[data-testid=macro-details] [data-testid=macro-children]").first();
  await expect(detailsList).toBeAttached({ timeout: 10000 });
  await expect(detailsList.locator(`[data-testid="macro-children-item-${child}"]`)).toBeAttached();
  await expect(detailsList.locator(`[data-testid="macro-children-item-${grand}"]`)).toBeAttached();
  // The column shows it.
  const colList = page.locator(".cm-lp-column [data-testid=macro-children]").first();
  await expect(colList).toBeVisible({ timeout: 10000 });
  await expect(colList.locator(`[data-testid="macro-children-item-${child}"]`)).toBeVisible();
  await expect(page.locator(".cm-lp-query-placeholder")).toHaveCount(0);
});
