// Task counting and the progress ring for :::todo.

// GFM task item, bulleted or ordered. Nested items count too.
const TASK_RE = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]/;

export function countTasks(md: string): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const line of md.split("\n")) {
    const m = TASK_RE.exec(line);
    if (!m) continue;
    total++;
    if (m[1] !== " ") done++;
  }
  return { done, total };
}

// Ring plus `done/total`, or null without tasks. Orange, green at 100%. No user input reaches the SVG.
export function renderProgressRing(done: number, total: number): HTMLElement | null {
  if (total <= 0) return null;
  const frac = Math.max(0, Math.min(1, done / total));
  const complete = done >= total;
  const size = 15;
  const stroke = 2.5;
  const r = (size - stroke) / 2;
  const circ = 2 * Math.PI * r;
  const NS = "http://www.w3.org/2000/svg";

  const wrap = document.createElement("span");
  wrap.className = "cm-lp-todo-ring";
  wrap.setAttribute("data-testid", "todo-ring");
  wrap.setAttribute("data-done", String(done));
  wrap.setAttribute("data-total", String(total));
  wrap.dataset.tip = `/`;

  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("aria-hidden", "true");
  const mk = (cls: string) => {
    const c = document.createElementNS(NS, "circle");
    c.setAttribute("cx", String(size / 2));
    c.setAttribute("cy", String(size / 2));
    c.setAttribute("r", String(r));
    c.setAttribute("class", cls);
    return c;
  };
  const track = mk("cm-lp-todo-ring-track");
  const arc = mk(`cm-lp-todo-ring-arc${complete ? " cm-lp-todo-ring-complete" : ""}`);
  arc.setAttribute("stroke-dasharray", String(circ));
  arc.setAttribute("stroke-dashoffset", String(circ * (1 - frac))); // clockwise from top
  arc.setAttribute("transform", `rotate(-90 ${size / 2} ${size / 2})`);
  svg.append(track, arc);

  const label = document.createElement("span");
  label.className = "cm-lp-todo-ring-label";
  label.textContent = `${done}/${total}`;

  wrap.append(svg, label);
  return wrap;
}

// Updates in place so the CSS transition animates. Returns false if `wrap` isn't a ring. Geometry must match
// renderProgressRing.
export function updateProgressRing(wrap: HTMLElement, done: number, total: number): boolean {
  if (total <= 0) return false; // caller drops the widget
  const arc = wrap.querySelector<SVGCircleElement>(".cm-lp-todo-ring-arc");
  const label = wrap.querySelector<HTMLElement>(".cm-lp-todo-ring-label");
  if (!arc || !label) return false;
  const frac = Math.max(0, Math.min(1, done / total));
  const complete = done >= total;
  const size = 15;
  const stroke = 2.5;
  const r = (size - stroke) / 2;
  const circ = 2 * Math.PI * r;
  arc.setAttribute("stroke-dashoffset", String(circ * (1 - frac))); // animated
  arc.classList.toggle("cm-lp-todo-ring-complete", complete);
  label.textContent = `${done}/${total}`;
  wrap.setAttribute("data-done", String(done));
  wrap.setAttribute("data-total", String(total));
  wrap.dataset.tip = `/`;
  return true;
}
