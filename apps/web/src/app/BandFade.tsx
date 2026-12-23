// The title band's background: solid behind the title and meta rows, fading out over the bottom
// padding (pb-6) so the body dissolves under the title.
//
// A plain gradient, never backdrop-filter. One visible backdrop-filter anywhere on the page makes
// Firefox give up its separate scrolling layer and repaint the whole window, sidebar included, on every
// scroll frame. Stops 10px short of the right edge (--wks-sbw) so it never covers the scrollbar.
export function BandFade() {
  return <div aria-hidden="true" data-testid="band-fade" className="wks-band-fade absolute inset-y-0 left-0 right-2.5" />;
}
