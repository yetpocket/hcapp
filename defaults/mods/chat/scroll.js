// Chat's timeline follows the newest message while the reader is at its end.
//
// Two things move the view without the reader scrolling: new content while the
// reader is at the end (they want to stay there), and new content while Chat is
// hidden behind Terminal — the offset doesn't move at all then. So "not at the
// end" alone must not stop following; only a moved offset (or leaving the end
// after a synchronous bottom scroll landed) does.
//
// State: { following, lastOffset, expectBottom }.
//  - following: keep the view at the end as content grows.
//  - lastOffset: the offset read at the last render; null after a requested
//    scroll, whose landing isn't a reader move.
//  - expectBottom: true after the previous visible render issued a synchronous
//    scroll_to_bottom(), so a subsequent non-bottom offset means the reader
//    scrolled away even before a second render recorded lastOffset.
export function timelineScrollStep(state, { force, measurable, offset, contentHeight, viewportHeight }) {
  const following = state.following;
  if (!measurable) {
    // No layout yet, or hidden: the last choice stands, and a request waits.
    return {
      follow: force || following,
      following,
      lastOffset: state.lastOffset,
      expectBottom: false,
    };
  }
  const atBottom = contentHeight > 0 && viewportHeight > 0
    && offset + viewportHeight >= contentHeight - 1;
  const moved = state.lastOffset !== null && Math.abs(offset - state.lastOffset) > 0.5;
  // A moved offset (or no longer being at the end after a synchronous
  // scroll_to_bottom landed) is the reader; otherwise new content doesn't move them.
  let next = (state.expectBottom || moved) ? atBottom : following || atBottom;
  if (force) next = true;
  // When `force` is true (e.g. switching tabs or sending a message), the
  // measured geometry still belongs to the previous tab/frame; always request
  // a scroll for the upcoming layout instead of trusting stale `atBottom`.
  const follow = force || (next && !atBottom);
  return {
    follow,
    following: next,
    lastOffset: follow ? null : offset,
    expectBottom: follow,
  };
}
