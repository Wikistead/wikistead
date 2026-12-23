import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { API, FGA, sleep, enterEdit, publishAndWait, setPublicSurface } from "../helpers";
import { newContext, closeContexts } from "../contexts";
import { decodePng } from "../paint";

// Scrolling a page with tables:
//   - text passing behind the title does not show through the title and author rows (member, guest,
//     public, in light and dark). The layer is a gradient: see app/BandFade.tsx.
//   - the scroll height stays the same while off-screen tables are drawn.
test.afterEach(closeContexts);

const H = { Authorization: "Bearer dev-token", "content-type": "application/json" };
const TABLES = 10;
const CONTENT = Array.from({ length: TABLES }, (_, i) => [
  `## Section ${i + 1}`, "", "A short paragraph before the table.", "",
  "| Name | Description | Owner |", "| --- | --- | --- |",
  ...Array.from({ length: 5 + (i % 4) * 3 }, (_, r) => `| item ${i}.${r} | what it is for | team ${r} |`), "",
].join("\n")).join("\n") + "\nLast line.";

let pageId = "";
let shareId = "";

async function api(path: string, method: string, body?: unknown): Promise<unknown> {
  const r = await fetch(`${API}${path}`, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
  expect(r.ok, `${method} ${path} → ${r.status}`).toBe(true);
  return r.json();
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  pageId = ((await api(`/spaces/demo_space/pages`, "POST", { title: "Scroll stability" })) as { id: string }).id;
  const desk = await (await newContext(browser)).newPage();
  await desk.goto(`/p/${pageId}`);
  await desk.waitForSelector("[data-pane=preview] .cm-content");
  await sleep(500);
  await enterEdit(desk);
  await desk.click("[data-pane=preview] .cm-content");
  await desk.keyboard.insertText(CONTENT);
  await sleep(2500);
  await publishAndWait(desk, pageId, "Last line.", 30_000);
  shareId = ((await api(`/share-links`, "POST", { resource: { type: "page", id: pageId }, capability: "view" })) as { id: string }).id;
  const env = readFileSync(fileURLToPath(new URL("../../../.env.e2e.local", import.meta.url)), "utf8");
  const store = /OPENFGA_STORE_ID=(.+)/.exec(env)![1]!.trim();
  const model = /OPENFGA_MODEL_ID=(.+)/.exec(env)![1]!.trim();
  const w = await fetch(`${FGA}/stores/${store}/write`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ writes: { tuple_keys: [{ user: "user:*", relation: "view_base", object: `page:${pageId}` }] }, authorization_model_id: model }),
  });
  expect(w.ok).toBe(true);
  await setPublicSurface(desk, true);
});

const SURFACES = {
  member: { url: () => `/p/${pageId}`, band: "page-band" },
  guest: { url: () => `/share/${shareId}`, band: "guest-band" },
  public: { url: () => `/pub/${pageId}`, band: "public-band" },
};

async function open(page: Page, surface: keyof typeof SURFACES) {
  await page.goto(SURFACES[surface].url());
  await page.waitForSelector(".cm-content table", { timeout: 20_000 });
  await sleep(800);
}

// Pixels in the band's text area that are not its plain background, with the band's own text hidden.
async function inkBehindBand(page: Page, band: string): Promise<number> {
  await page.addStyleTag({ content: `[data-testid=${band}] > :not([aria-hidden]), [data-testid=toc] { visibility: hidden !important }` });
  const box = (await page.getByTestId(band).boundingBox())!;
  const fade = 24; // pb-6, the zone where the text is meant to dissolve
  const { data } = decodePng(await page.screenshot({
    clip: { x: Math.ceil(box.x), y: Math.ceil(box.y), width: Math.floor(box.width) - 12, height: Math.floor(box.height - fade) - 1 },
  }));
  let ink = 0;
  for (let i = 4; i < data.length; i += 4) {
    if (Math.max(Math.abs(data[i]! - data[0]!), Math.abs(data[i + 1]! - data[1]!), Math.abs(data[i + 2]! - data[2]!)) > 3) ink++;
  }
  return ink;
}

for (const surface of ["member", "guest", "public"] as const) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`${surface} (${colorScheme}) — text does not show through the title rows`, async ({ browser }) => {
      const page = await (await newContext(browser, { colorScheme })).newPage();
      await open(page, surface);
      const scroller = page.locator(".lp-editor-host > .cm-editor > .cm-scroller");
      await scroller.evaluate((el) => { el.scrollTop = 420; });
      await sleep(400);
      const behind = await page.evaluate((id) => {
        const r = document.querySelector(`[data-testid=${id}]`)!.getBoundingClientRect();
        return [...document.querySelectorAll(".lp-editor-host tr, .lp-editor-host .cm-line")]
          .filter((l) => { const b = l.getBoundingClientRect(); return b.top < r.bottom - 24 && b.bottom > r.top && l.textContent!.trim() !== ""; }).length;
      }, SURFACES[surface].band);
      expect(behind, "there is text behind the band to hide").toBeGreaterThan(0);
      expect(await inkBehindBand(page, SURFACES[surface].band)).toBe(0);
    });
  }
}

for (const width of [1280, 375]) {
  test(`the scroll height stays put from top to bottom at ${width}px`, async ({ browser }) => {
    const page = await (await newContext(browser, { viewport: { width, height: 800 } })).newPage();
    await open(page, "member");
    const heights = await page.locator(".lp-editor-host > .cm-editor > .cm-scroller").evaluate(async (el) => {
      const out = [el.scrollHeight];
      for (;;) {
        const before = el.scrollTop;
        el.scrollTop = before + 300;
        await new Promise((r) => setTimeout(r, 80));
        out.push(el.scrollHeight);
        if (el.scrollTop === before) return out;
      }
    });
    expect(heights.length, "the page is several screens long").toBeGreaterThan(8);
    const drift = (Math.max(...heights) - Math.min(...heights)) / Math.max(...heights);
    console.log(`[scroll] ${width}px heights ${Math.min(...heights)}..${Math.max(...heights)} drift ${(drift * 100).toFixed(1)}%`);
    expect(drift).toBeLessThan(0.12);
  });
}
