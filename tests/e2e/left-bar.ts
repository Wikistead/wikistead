// Detects an element with a coloured left bar, however it is drawn: a `border-left`, an absolutely
// positioned `::before` strip, or a background gradient (the current style). Tests check for the bar,
// not the mechanism, so a styling change does not break them.
export const HAS_LEFT_BAR = `((el) => {
  const cs = getComputedStyle(el);
  const before = getComputedStyle(el, '::before');
  const w = (v) => parseFloat(v) || 0;
    // (1) a left border thicker than the other sides
  const border = w(cs.borderLeftWidth) >= 2 && w(cs.borderLeftWidth) > w(cs.borderRightWidth);
    // (2) a narrow absolutely positioned child at the left edge
  const pseudo = before.content !== 'none' && before.position === 'absolute'
    && w(before.left) === 0 && w(before.width) > 0 && w(before.width) <= 12;
    // (3) a to-right gradient whose first stop ends within a bar's width. Matched by shape so the colour
    //     and token can change.
  const img = cs.backgroundImage || '';
  const grad = /linear-gradient\\(\\s*to right/.test(img) && /\\b(\\d+(?:\\.\\d+)?)px/.test(img)
    && parseFloat((img.match(/\\b(\\d+(?:\\.\\d+)?)px/) || [])[1] || '99') <= 12;
  return border ? 'border' : pseudo ? 'pseudo' : grad ? 'background' : null;
})`;

/** The bar's painted width, whichever way it is drawn (0 when there is no bar). */
export const LEFT_BAR_WIDTH = `((el) => {
  const cs = getComputedStyle(el);
  const before = getComputedStyle(el, '::before');
  const w = (v) => parseFloat(v) || 0;
  if (w(cs.borderLeftWidth) >= 2) return w(cs.borderLeftWidth);
  if (before.content !== 'none' && before.position === 'absolute' && w(before.left) === 0) return w(before.width);
  const m = (cs.backgroundImage || '').match(/\\b(\\d+(?:\\.\\d+)?)px/);
  return m ? parseFloat(m[1]) : 0;
})`;
