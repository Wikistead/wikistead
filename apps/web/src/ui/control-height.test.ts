import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Button, IconButton } from "./Button";
import { Input } from "./Input";
import { FormRow } from "./FormRow";

// A FormRow sets the scale once for the controls inside it. (createElement, with no JSX, keeps this
// a .test.ts file, which the web vitest config picks up.)
const inRow = (child: unknown) => renderToStaticMarkup(createElement(FormRow, null, child as never));

describe("a FormRow puts its controls on one scale", () => {
  it("a Button with no size takes the row's compact scale", () => {
    expect(inRow(createElement(Button, null, "x"))).toContain("h-8");
    expect(inRow(createElement(Button, null, "x"))).not.toContain("h-9");
  });

  it("an Input with no inputSize takes it too", () => {
    expect(inRow(createElement(Input, {}))).toContain("h-8");
  });

  it("an IconButton matches the row rather than staying square at its own size", () => {
    expect(inRow(createElement(IconButton, { "aria-label": "x" }))).toContain("size-8");
    const md = renderToStaticMarkup(createElement(FormRow, { scale: "md" as const }, createElement(IconButton, { "aria-label": "x" })));
    expect(md, "a md row scales it up with everything else").toContain("size-9");
  });

  it("an explicit size still wins over the row", () => {
    const html = renderToStaticMarkup(createElement(FormRow, null, createElement(Button, { size: "md" as const }, "x")));
    expect(html).toContain("h-9");
  });

  it("outside a row the controls keep their own defaults", () => {

    // The row context must have no effect outside a row.
    expect(renderToStaticMarkup(createElement(Button, null, "x")), "Button default is still md").toContain("h-9");
    expect(renderToStaticMarkup(createElement(Input, {})), "Input default is still md").not.toContain("h-8");
    expect(renderToStaticMarkup(createElement(IconButton, { "aria-label": "x" })), "IconButton is still 32px square").toContain("size-8");
  });
});
