import { test, expect, type Page } from "@playwright/test";
import { openDemo, createScratchSpace, API } from "../helpers";
import { newContext, closeContexts } from "../contexts";

test.afterEach(closeContexts);

// The import screen (space settings → Import). The fidelity report names what did not survive, page
// by page, so these tests drive the screen itself.
test("import an export ZIP through the import screen (the report names the results)", async ({ browser, request }) => {
  const page = await (await newContext(browser)).newPage();
  await openDemo(page);
  const stamp = Date.now();
  const pageTitle = `Round Trip ${stamp}`;

  // Build and export a source space via Node-side requests (the page's origin differs from the API's,
  // so a browser fetch would be blocked by CORS).
  const H = { Authorization: "Bearer dev-token", "content-type": "application/json" };
  const post = async (path: string, data?: unknown) => (await (await request.post(`${API}${path}`, { headers: H, data })).json()) as { id: string };
  const src = await post("/spaces", { name: `Imp Src ${pageTitle}` });
  const pg = await post(`/spaces/${src.id}/pages`, { title: pageTitle });
  await request.post(`${API}/pages/${pg.id}/publish`, { headers: H });
  const dest = await post("/spaces", { name: `Imp Dest ${pageTitle}` });
  const dpg = await post(`/spaces/${dest.id}/pages`, { title: "Dest Home" });
  const srcId = src.id, destId = dest.id, destPageId = dpg.id;

  const exportRes = await request.get(`${API}/spaces/${srcId}/export`, { headers: { Authorization: "Bearer dev-token" } });
  expect(exportRes.status()).toBe(200);
  const zipBuffer = await exportRes.body();

  // Navigating to a destination page makes it the active space.
  await page.goto(`/p/${destPageId}`);
  await page.waitForSelector("[data-testid=sidebar]");

  // Import is reached from the switcher's settings entry, then the export section's link.
  await page.getByTestId("space-switcher").click();
  await page.getByTestId("space-menu-settings").click();
  await page.getByTestId("space-export-import-link").click();
  await expect(page).toHaveURL(new RegExp(`/spaces/${destId}/settings/import`));
  await expect(page.getByTestId("space-import-screen")).toBeVisible();
  await expect(page.getByTestId("space-import-input")).toBeAttached();

  // Upload through the screen: issue destination, PUT to storage, confirm, then the job runs and the
  // screen polls for the report.
  await page.getByTestId("space-import-input").setInputFiles({ name: "export.zip", mimeType: "application/zip", buffer: zipBuffer });
  await page.getByTestId("import-start").click();

  const report = page.getByTestId("import-report");
  await expect(report).toBeVisible({ timeout: 30000 });
  // Publishing is on by default, but the source page has empty published Markdown and the importer
  // does not publish an empty body, so it reports drafts. The default is covered in the server suite.
  await expect(page.getByTestId("import-draft-notice")).toBeVisible();
  // The imported page exists under the destination space.
  await page.getByTestId("import-open-space").click();
  await expect(page.getByText(pageTitle, { exact: false }).first()).toBeVisible({ timeout: 15000 });
});

// Publishing can be turned off, driven here through the real switch.
const BODY = "# Draft Me" + String.fromCharCode(10) + String.fromCharCode(10) + "Quietly, please." + String.fromCharCode(10);

test("turning publishing off still brings the archive in as drafts", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openDemo(page);
  const spaceId = await createScratchSpace(page, `Imp Draft ${Date.now()}`);

  await page.goto(`/spaces/${spaceId}/settings/import`);
  await expect(page.getByTestId("import-publish")).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("import-publish").click();
  await expect(page.getByTestId("import-publish"), "the switch turns off").toHaveAttribute("aria-checked", "false");

  await page.getByTestId("space-import-input").setInputFiles({
    name: "quiet.zip", mimeType: "application/zip",
    // A stored (uncompressed) zip of one Markdown file.
    buffer: zipOne("Draft Me.md", Buffer.from(BODY, "utf8")),
  });
  await page.getByTestId("import-start").click();

  await expect(page.getByTestId("import-report")).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId("import-draft-notice"), "the line that explains the empty page is here")
    .toBeVisible();
  await expect(page.getByTestId("import-published-notice")).toHaveCount(0);
});

/** A minimal stored-method zip of a single file. */
function zipOne(name: string, data: Buffer): Buffer {
  const nameBuf = Buffer.from(name, "utf8");
  const crcTable = (() => {
    const t: number[] = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  let crc = 0xffffffff;
  for (const b of data) crc = crcTable[(crc ^ b) & 0xff]! ^ (crc >>> 8);
  crc = (crc ^ 0xffffffff) >>> 0;

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6);
  local.writeUInt16LE(0, 8); local.writeUInt16LE(0, 10); local.writeUInt16LE(0, 12);
  local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8); central.writeUInt16LE(0, 10); central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0, 14); central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28); central.writeUInt16LE(0, 30); central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34); central.writeUInt16LE(0, 36); central.writeUInt32LE(0, 38);
  central.writeUInt32LE(0, 42);

  const centralStart = local.length + nameBuf.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(0, 4); end.writeUInt16LE(0, 6);
  end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + nameBuf.length, 12); end.writeUInt32LE(centralStart, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([local, nameBuf, data, central, nameBuf, end]);
}

// Stubs the destination request (`issue`) and the confirm response (`confirm`) so the tests below
// can vary only the answer under test.
async function stubUpload(page: Page, answers: { issue?: { status: number; body: unknown }; confirm?: { status: number; body: unknown } }) {
  const dest = "http://import-stub.invalid/put";
  await page.route("**/spaces/*/imports/uploads", (route) => route.fulfill({
    status: answers.issue?.status ?? 201, contentType: "application/json",
    body: JSON.stringify(answers.issue?.body ?? { importId: "imp_e2e_stub", uploadUrl: dest }),
  }));
  await page.route(dest, (route) => route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, body: "" }));
  await page.route("**/spaces/*/imports/*/confirm", (route) => route.fulfill({
    status: answers.confirm?.status ?? 202, contentType: "application/json",
    body: JSON.stringify(answers.confirm?.body ?? { importId: "imp_e2e_stub", status: "queued" }),
  }));
}

test("a degradation is shown by name on the report, not as a count", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openDemo(page);
  // Stubbed report in the shape of the server's ImportReport DTO, delivered through the polled job row.
  await stubUpload(page, {});
  await page.route("**/spaces/*/imports/imp_e2e_stub", (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({
      id: "imp_e2e_stub", status: "done", nodesTotal: 2, nodesDone: 2, error: null,
      report: {
        degraded: [
          { node: "Weekly Review", what: "Dataview query", detail: "table from #daily" },
          { node: "Sketches", what: "Canvas file" },
        ],
        pagesCreated: 2, emptyPagesCreated: 0, attachmentsImported: 0,
        attachmentsSkipped: [{ name: "big.psd", reason: "storage quota" }],
        deadCrossLinks: 1, published: 0, lossyTitles: true,
      },
    }),
  }));

  const spaceId = await createScratchSpace(page, `Imp Names ${Date.now()}`);

  await page.goto(`/spaces/${spaceId}/settings/import`);
  await page.getByTestId("space-import-input").setInputFiles({ name: "x.zip", mimeType: "application/zip", buffer: Buffer.from("PK\x03\x04rest") });
  await page.getByTestId("import-start").click();

  await expect(page.getByTestId("import-report")).toBeVisible({ timeout: 15000 });
  await expect(page.getByText("Weekly Review", { exact: false })).toBeVisible();
  await expect(page.getByText("Sketches", { exact: false })).toBeVisible();
  await expect(page.getByText("big.psd", { exact: false })).toBeVisible();
});

test("a 403 (not permitted) shows the dedicated forbidden message", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openDemo(page);
  await stubUpload(page, { issue: { status: 403, body: { error: "forbidden" } } });
  const spaceId = await createScratchSpace(page, `Imp 403 ${Date.now()}`);
  await page.goto(`/spaces/${spaceId}/settings/import`);
  await page.getByTestId("space-import-input").setInputFiles({ name: "x.zip", mimeType: "application/zip", buffer: Buffer.from("PK\x03\x04rest") });
  await page.getByTestId("import-start").click();
  await expect(page.getByText("permission to import", { exact: false })).toBeVisible({ timeout: 10000 });
});

// A reload mid-import returns to the same import, because the id is kept in the URL.
test("a queued (202) import survives a reload and resumes on the same import", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openDemo(page);
  const spaceId = await createScratchSpace(page, `Imp 202 ${Date.now()}`);

  await stubUpload(page, { issue: { status: 201, body: { importId: "imp_e2e_1", uploadUrl: "http://import-stub.invalid/put" } }, confirm: { status: 202, body: { importId: "imp_e2e_1", status: "queued" } } });
  // The job row reports running at first, then done. Stubbed so no large archive is needed.
  let polls = 0;
  await page.route("**/spaces/*/imports/imp_e2e_1", (route) => {
    polls += 1;
    const done = polls > 3;
    route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({
        id: "imp_e2e_1", status: done ? "done" : "running", nodesTotal: 900, nodesDone: done ? 900 : 120,
        report: done ? { degraded: [{ node: "Weekly Review", what: "Dataview query" }], pagesCreated: 900, emptyPagesCreated: 0, attachmentsImported: 0, attachmentsSkipped: [], deadCrossLinks: 0, published: 0, lossyTitles: false } : null,
        error: null,
      }),
    });
  });

  await page.goto(`/spaces/${spaceId}/settings/import`);
  await page.getByTestId("space-import-input").setInputFiles({ name: "big.zip", mimeType: "application/zip", buffer: Buffer.from("PK\x03\x04rest") });
  await page.getByTestId("import-start").click();

  await expect(page.getByTestId("import-running")).toBeVisible({ timeout: 15000 });
  // Generous: the first upload on a cold dev server can take tens of seconds.
  await expect(page).toHaveURL(/import=imp_e2e_1/, { timeout: 20000 });

  // After the reload the same import id resumes and its report arrives. Whether it is still running
  // at that moment is a race, so that is not asserted.
  await page.reload();
  await expect(page).toHaveURL(/import=imp_e2e_1/, { timeout: 20000 });
  await expect(page.getByTestId("import-report")).toBeVisible({ timeout: 30000 });
  await expect(page.getByText("Weekly Review", { exact: false })).toBeVisible();
});

// A 409 names the import already running, and the screen navigates to it.
test("a 409 navigates to the import that is already running", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openDemo(page);
  const spaceId = await createScratchSpace(page, `Imp 409 ${Date.now()}`);

  await stubUpload(page, { confirm: { status: 409, body: {
    error: "an import is already running for this space",
    running: { id: "imp_busy_1", status: "running", nodesDone: 120, nodesTotal: 900 },
  } } });
  await page.route("**/spaces/*/imports/imp_busy_1", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ id: "imp_busy_1", status: "running", nodesTotal: 900, nodesDone: 120, report: null, error: null }),
  }));

  await page.goto(`/spaces/${spaceId}/settings/import`);
  await page.getByTestId("space-import-input").setInputFiles({ name: "second.zip", mimeType: "application/zip", buffer: Buffer.from("PK\x03\x04rest") });
  await page.getByTestId("import-start").click();

  // The id must reach the URL so the import can be reloaded and shared.
  await expect(page).toHaveURL(/import=imp_busy_1/, { timeout: 20000 });
  await expect(page.getByTestId("import-running")).toBeVisible({ timeout: 15000 });
});

// The report's link looks like a link (computed colour and underline). An undefined Tailwind token
// would compile to nothing, which a class check cannot see.
test("the link out of the report is visibly a link", async ({ browser }) => {
  const page = await (await newContext(browser)).newPage();
  await openDemo(page);
  await stubUpload(page, {});
  await page.route("**/spaces/*/imports/imp_e2e_stub", (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({
      id: "imp_e2e_stub", status: "done", nodesTotal: 2, nodesDone: 2, error: null,
      report: { degraded: [], pagesCreated: 2, emptyPagesCreated: 0, attachmentsImported: 0, attachmentsSkipped: [], deadCrossLinks: 0, published: 0, lossyTitles: false },
    }),
  }));
  const spaceId = await createScratchSpace(page, `Imp Link ${Date.now()}`);

  await page.goto(`/spaces/${spaceId}/settings/import`);
  await page.getByTestId("space-import-input").setInputFiles({ name: "x.zip", mimeType: "application/zip", buffer: Buffer.from("PK\x03\x04rest") });
  await page.getByTestId("import-start").click();
  await expect(page.getByTestId("import-report")).toBeVisible({ timeout: 20000 });

  const look = await page.getByTestId("import-open-space").evaluate((el) => {
    const s = getComputedStyle(el);
    const body = getComputedStyle(document.body);
    return { colour: s.color, bodyColour: body.color, underline: s.textDecorationLine };
  });
  expect(look.underline, "underlined without waiting for a pointer").toContain("underline");
  expect(look.colour, "not the same colour as ordinary text").not.toBe(look.bodyColour);
});
