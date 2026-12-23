import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { enterEdit, FGA, openScratch, setPublicSurface, sleep } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// A mermaid SVG has `width="100%"` and a viewBox, so no intrinsic width. Inside the flex align wrap the
// browser falls back to 300px. The renderer sets a px width from the viewBox plus max-width:100%. Checked
// on both surfaces: wide → intrinsic width, narrow → clamped without overflow, alignment kept.
const repoEnv = readFileSync(fileURLToPath(new URL("../../../.env.e2e.local", import.meta.url)), "utf8");
const STORE = /OPENFGA_STORE_ID=(.+)/.exec(repoEnv)![1]!.trim();
const MODEL = /OPENFGA_MODEL_ID=(.+)/.exec(repoEnv)![1]!.trim();

// A diagram wider than the 300px default.
const DIAGRAM = [
  "```mermaid",
  "sequenceDiagram",
  "    participant C as Claude",
  "    participant M as MCP",
  "    participant W as Wikistead",
  "    C->>M: create_page",
  "    M->>W: draft creation",
  "    W-->>M: pageId",
  "    C->>M: publish_page",
  "    M->>W: revision recorded",
  "```",
].join("\n");

async function makePublic(pageId: string) {
  const res = await fetch(`${FGA}/stores/${STORE}/write`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      writes: { tuple_keys: [{ user: "user:*", relation: "view_base", object: `page:${pageId}` }] },
      authorization_model_id: MODEL,
    }),
  });
  if (!res.ok) throw new Error(`fga write failed: ${res.status} ${await res.text()}`);
}

// The SVG's viewBox width and its painted width.
async function svgGeom(page: Page) {
  return page.evaluate(() => {
    const svg = document.querySelector("[data-pane=preview] [data-testid=macro-mermaid] svg") as SVGSVGElement | null;
    if (!svg) return null;
    const vb = svg.getAttribute("viewBox")?.split(/[\s,]+/).map(Number);
    const host = svg.closest(".cm-lp-macro-wrap") as HTMLElement | null;
    return {
      intrinsic: vb && vb.length === 4 ? vb[2]! : 0,
      painted: svg.getBoundingClientRect().width,
      hostWidth: host?.getBoundingClientRect().width ?? 0,
      hostOverflow: host ? host.scrollWidth - host.clientWidth : 0,
      hostLeft: host?.getBoundingClientRect().left ?? 0,
      svgLeft: svg.getBoundingClientRect().left,
    };
  });
}

test("a wide mermaid diagram keeps intrinsic width, clamps when narrow, stays centered", async ({ browser }) => {
  const ctx = await newContext(browser, { viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const id = await openScratch(page, `mermaid-width-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`${DIAGRAM}\n\nbelow\n`);
  await sleep(1500); // mermaid renders async
  await page.getByText("below", { exact: true }).click();
  await sleep(800);

  const wide = (await svgGeom(page))!;
  expect(wide.intrinsic, "the diagram is naturally wider than the 300px default").toBeGreaterThan(400);
  // 1. Wide: painted at about its intrinsic width instead of the 300px fallback.
  expect(wide.painted, `painted ${wide.painted} vs intrinsic ${wide.intrinsic}`).toBeGreaterThan(wide.intrinsic * 0.9);
  // 2. Centred inside the align wrap.
  const leftGap = wide.svgLeft - wide.hostLeft;
  const rightGap = wide.hostWidth - wide.painted - leftGap;
  expect(Math.abs(leftGap - rightGap), "centered in the align wrap").toBeLessThan(6);

  // 3. Narrow: publish and reopen at a narrow viewport. The box stays in the column. The drawing shrinks
  // to at most 70% (smaller labels are unreadable) and scrolls inside the box.
  await page.getByTestId("publish-page").click();
  await sleep(900);
  await makePublic(id);
  await setPublicSurface(page, true);

  const narrow = await (await newContext(browser, { viewport: { width: 500, height: 900 } })).newPage();
  await narrow.goto(`/pub/${id}`);
  await narrow.waitForSelector("[data-testid=macro-mermaid] svg", { timeout: 15_000 });
  await sleep(600);
  const pub = await narrow.evaluate(() => {
    const svg = document.querySelector("[data-testid=macro-mermaid] svg") as SVGSVGElement | null;
    const host = svg?.closest(".cm-lp-macro-wrap") as HTMLElement | null;
    return svg && host
      ? { box: svg.parentElement!.getBoundingClientRect().width, scale: svg.getBoundingClientRect().width / svg.viewBox.baseVal.width, hostWidth: host.getBoundingClientRect().width, overflow: host.scrollWidth - host.clientWidth }
      : null;
  });
  expect(pub, "the public reader renders the diagram too").not.toBeNull();
  expect(pub!.box, "the diagram's box is clamped to the column").toBeLessThanOrEqual(pub!.hostWidth + 1);
  expect(pub!.scale, "still readable").toBeGreaterThanOrEqual(0.69);
  expect(pub!.overflow, "no horizontal overflow in a narrow column").toBeLessThanOrEqual(1);
});

test("the public page paints a wide diagram at its intrinsic width too", async ({ browser }) => {
  const ctx = await newContext(browser, { viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const id = await openScratch(page, `mermaid-width-pub-${Date.now()}`);
  await enterEdit(page);
  await page.click("[data-pane=preview] .cm-content");
  await page.keyboard.insertText(`${DIAGRAM}\n\nbelow\n`);
  await sleep(1200);
  await page.getByTestId("publish-page").click();
  await sleep(900);
  await makePublic(id);
  await setPublicSurface(page, true);

  const anon = await (await newContext(browser, { viewport: { width: 1280, height: 900 } })).newPage();
  await anon.goto(`/pub/${id}`);
  await anon.waitForSelector("[data-testid=macro-mermaid] svg", { timeout: 15_000 });
  await sleep(800);
  const geom = await anon.evaluate(() => {
    const svg = document.querySelector("[data-testid=macro-mermaid] svg") as SVGSVGElement | null;
    if (!svg) return null;
    const vb = svg.getAttribute("viewBox")?.split(/[\s,]+/).map(Number);
    return { intrinsic: vb && vb.length === 4 ? vb[2]! : 0, painted: svg.getBoundingClientRect().width };
  });
  expect(geom).not.toBeNull();
  expect(geom!.intrinsic).toBeGreaterThan(400);
  expect(geom!.painted, `public painted ${geom!.painted} vs intrinsic ${geom!.intrinsic}`).toBeGreaterThan(geom!.intrinsic * 0.9);
});
