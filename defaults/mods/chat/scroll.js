// Chat's timeline follows the newest message while the reader is at its end.
//
// Two things move the view without the reader scrolling: new content while the
// reader is at the end (they want to stay there), and new content while Chat is
// hidden behind Terminal — the offset doesn't move at all then. So "not at the
// end" alone must not stop following; only a moved offset does.
//
// State: { following, lastOffset }.
//  - following: keep the view at the end as content grows.
//  - lastOffset: the offset read at the last render; null after a requested
//    scroll, whose landing isn't a reader move.
export function timelineScrollStep(state, { force, measurable, offset, contentHeight, viewportHeight }) {
  const following = state.following;
  if (!measurable) {
    // No layout yet, or hidden: the last choice stands, and a request waits.
    return { follow: force || following, following, lastOffset: state.lastOffset };
  }
  const atBottom = contentHeight > 0 && viewportHeight > 0
    && offset + viewportHeight >= contentHeight - 1;
  const moved = state.lastOffset !== null && Math.abs(offset - state.lastOffset) > 0.5;
  // A moved offset is the reader (or the content shrinking under it); otherwise
  // the reader is where they were, and new content doesn't move them.
  let next = moved ? atBottom : following || atBottom;
  if (force) next = true;
  const follow = next && !atBottom;
  return { follow, following: next, lastOffset: follow ? null : offset };
}
