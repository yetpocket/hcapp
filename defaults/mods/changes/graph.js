// Commit-graph lanes for the Commits section, in the shape GitLens draws:
// each commit sits on a lane, lanes keep their color while they live, and a
// merge sends a line from the commit's lane to each parent's lane below.
//
// `commits` arrive newest first, the order `git log` prints them. A lane is a
// hash still waiting for its commit; a commit opens a lane when it is a tip
// the graph has not seen yet, and its first parent inherits that lane.

/** Distinct lane colors; renderer maps these indexes to the theme. */
export const GRAPH_COLORS = 8;

/**
 * @param {{ hash: string, parents?: string[] }[]} commits newest first
 * @returns {{
 *   lane: number, color: number, fromAbove: boolean,
 *   through: { lane: number, color: number }[],
 *   edges: { lane: number, color: number }[],
 *   width: number, after: { lane: number, color: number }[], afterWidth: number
 * }[]}
 */
export function layoutGraph(commits, colorCount = GRAPH_COLORS) {
  const lanes = []; // { hash, color } for a lane still waiting, else null
  const rows = [];
  const liveColors = () => new Set(lanes.filter(Boolean).map((l) => l.color));
  const acquire = () => {
    const busy = liveColors();
    for (let i = 0; i < colorCount; i++) if (!busy.has(i)) return i;
    return 0;
  };

  for (const commit of commits) {
    let lane = lanes.findIndex((l) => l && l.hash === commit.hash);
    const fromAbove = lane >= 0;
    if (!fromAbove) {
      lane = lanes.findIndex((l) => !l);
      if (lane < 0) lane = lanes.length;
      lanes[lane] = { hash: commit.hash, color: acquire() };
    }
    const color = lanes[lane].color;
    const through = [];
    for (let i = 0; i < lanes.length; i++) {
      if (i !== lane && lanes[i]) through.push({ lane: i, color: lanes[i].color });
    }

    // The commit consumes its lane; place its parents there (the first one)
    // or in an existing/new lane beside it.
    lanes[lane] = null;
    const edges = [];
    const parents = (commit.parents ?? []).filter(Boolean);
    for (let i = 0; i < parents.length; i++) {
      let target = lanes.findIndex((l) => l && l.hash === parents[i]);
      if (target < 0) {
        if (i === 0) {
          target = lane;
        } else {
          target = lanes.findIndex((l, at) => !l && at > lane);
          if (target < 0) target = lanes.length;
        }
        lanes[target] = { hash: parents[i], color: i === 0 ? color : acquire() };
      }
      edges.push({ lane: target, color: i === 0 ? color : lanes[target].color });
    }

    while (lanes.length && !lanes[lanes.length - 1]) lanes.pop();
    const after = [];
    for (let i = 0; i < lanes.length; i++) if (lanes[i]) after.push({ lane: i, color: lanes[i].color });
    rows.push({
      lane,
      color,
      fromAbove,
      through,
      edges,
      width: Math.max(lane + 1, ...through.map((l) => l.lane + 1), ...edges.map((l) => l.lane + 1)),
      after,
      afterWidth: lanes.length,
    });
  }
  return rows;
}

/** Turns layout rows into one { path, color } per lane color, in a column of
 *  `gap` px per lane and `rowHeight` px per row. `offsetY` lets a divider row
 *  carry the lanes of the commit above it. */
export function graphSegments(row, { gap = 10, pad = 4, rowHeight = 26, offsetY = 0 } = {}) {
  const mid = offsetY + rowHeight / 2;
  const x = (lane) => pad + lane * gap;
  const segments = []; // { color, points: [x0,y0,x1,y1, ...] }
  const add = (color, points) => segments.push({ color, points });
  for (const lane of row.through) add(lane.color, [x(lane.lane), offsetY, x(lane.lane), offsetY + rowHeight]);
  const cx = x(row.lane);
  if (row.fromAbove) add(row.color, [cx, offsetY, cx, mid]);
  for (const edge of row.edges) {
    const ex = x(edge.lane);
    // A straight parent keeps the lane; a merge swoops to the parent's lane.
    if (ex === cx) add(edge.color, [cx, mid, cx, offsetY + rowHeight]);
    else add(edge.color, [cx, mid, ex, offsetY + rowHeight]);
  }
  // No parents: the lane ends at the dot.
  return segments;
}
