import { test, expect } from "@playwright/test";
import { openDemo } from "../helpers";

// The pending DNS record reads as three evenly spaced fields with distinct labels and values. The
// endpoint is stubbed, since only the layout is under test.
const DOMAINS = {
  domains: [{
    domain: "docs.example.com",
    status: "pending",
    verifiedAt: null,
    challengeRecord: "_wikistead-challenge.docs.example.com",
    challengeValue: "49Soh4EsmKjQxNWEG4FNIfOYj3xm70Mw",
    passkeysStranded: 0,
  }],
  nextCursor: null,
};

const FIELDS = ["type", "host", "value"] as const;

test("the DNS record reads as three evenly spaced, labelled fields", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.route((url) => url.pathname === "/api/admin/custom-domains", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(DOMAINS) })
      : route.fallback());

  await openDemo(page);
  await page.goto("/admin/domains");
  await expect(page.getByTestId("domain-challenge"), "the pending record is on screen").toBeVisible({ timeout: 30_000 });
  // Wait for the rows. The box appears before them.
  await expect(page.getByTestId("domain-challenge-value")).toHaveText(DOMAINS.domains[0]!.challengeValue, { timeout: 10_000 });

  const measured = await page.evaluate((fields) => {
    const read = (el: Element | null) => {
      if (!el) return null;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return { top: r.top, look: `${cs.fontSize}/${cs.fontWeight}/${cs.color}/${cs.letterSpacing}`, text: (el.textContent ?? "").trim() };
    };
    return fields.map((f) => ({
      field: f,
      label: read(document.querySelector(`[data-testid="domain-challenge-${f}-label"]`)),
      value: read(document.querySelector(`[data-testid="domain-challenge-${f}"]`)),
      copy: document.querySelector(`[data-testid="domain-challenge-${f}-copy"]`)?.getBoundingClientRect() ?? null,
    }));
  }, [...FIELDS]);

  // All three fields are on screen.
  for (const m of measured) {
    expect(m.label, `${m.field} has a label element`).not.toBeNull();
    expect(m.value, `${m.field} has a value element`).not.toBeNull();
    expect(m.label!.text.length, `${m.field}'s label carries text`).toBeGreaterThan(0);
  }

  // Fields are evenly spaced, compared on the labels and rounded to a pixel.
  const gaps = FIELDS.slice(1).map((_, i) => Math.round(measured[i + 1]!.label!.top - measured[i]!.label!.top));
  expect(new Set(gaps).size, `the three fields are unevenly spaced: ${JSON.stringify(gaps)}`).toBe(1);
  expect(gaps[0], "fields are not collapsed into one line").toBeGreaterThan(20);

  // A label must not look like its value.
  for (const m of measured) {
    expect(m.value!.look, `${m.field}: the name and the value are painted identically (${m.look ?? m.value!.look})`)
      .not.toBe(m.label!.look);
  }

  // The copy button sits next to the value it copies.
  for (const m of measured) {
    if (!m.copy) continue; // the record type has no copy button
    const valueEl = await page.getByTestId(`domain-challenge-${m.field}`).boundingBox();
    expect(valueEl, `${m.field}'s value has a box`).not.toBeNull();
    const gap = m.copy.left - (valueEl!.x + valueEl!.width);
    expect(gap, `${m.field}: the copy control is ${Math.round(gap)}px from its value`).toBeLessThan(48);
  }
});
