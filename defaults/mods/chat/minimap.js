// Left-gutter Timeline Minimap helpers modeled on t3code's TimelineMinimap:
// extracts user/assistant turn pairs, groups ticks when conversations grow long,
// computes fisheye hover widths, and estimates the currently visible turn.

export const TIMELINE_MINIMAP_MIN_ITEMS = 2;
export const TIMELINE_MINIMAP_MAX_MARKS = 28;
export const TIMELINE_MINIMAP_MARK_STEP_PX = 8;

/**
 * Strips markdown markup into a compact plain-text snippet for the minimap hover card.
 */
export function markdownToPlainSnippet(markdown, maxLen = 120) {
  if (typeof markdown !== "string") return "";
  let s = markdown.slice(0, 1500);
  // Collapse fenced code blocks to their first non-empty line or a short tag.
  s = s.replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, body) => {
    const first = String(body ?? "").split(/\r?\n/).find(l => l.trim())?.trim() ?? "";
    return first ? ` ${first} ` : " [code] ";
  });
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  s = s.replace(/^#{1,6}\s+/gm, "");
  s = s.replace(/^>\s?/gm, "");
  s = s.replace(/[`*_~]+/g, "");
  s = s.replace(/<[^>]+>/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  if (!s) return "";
  return s.length > maxLen ? `${s.slice(0, maxLen - 1).trimEnd()}…` : s;
}

/**
 * Derives one minimap item per user turn, paired with the turn's final assistant reply.
 */
export function deriveMinimapItems(messages) {
  if (!Array.isArray(messages) || !messages.length) return [];
  const items = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || msg.role !== "user") continue;

    let assistantText = null;
    for (let j = i + 1; j < messages.length; j++) {
      const next = messages[j];
      if (!next) continue;
      if (next.role === "user") break;
      if (next.role === "assistant") {
        const body = next.text || next.proposedPlan?.title || next.error || "";
        const snippet = markdownToPlainSnippet(body, 120);
        if (snippet) assistantText = snippet;
      }
    }

    const rawUser = String(msg.text ?? "").replace(/\s+/g, " ").trim();
    const userText = rawUser
      ? (rawUser.length > 80 ? `${rawUser.slice(0, 79).trimEnd()}…` : rawUser)
      : (Array.isArray(msg.attachments) && msg.attachments.length ? `[${msg.attachments.length} attachment(s)]` : "User message");

    items.push({
      id: msg.id || `turn-${i}`,
      turnIndex: items.length,
      rowIndex: i,
      userText,
      assistantText,
    });
  }
  return items;
}

/**
 * Maps `items` onto at most `maxMarks` horizontal tick marks so the minimap rail
 * stays compact even in very long conversations.
 */
export function buildMinimapMarks(items, maxMarks = TIMELINE_MINIMAP_MAX_MARKS) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const count = Math.min(items.length, Math.max(2, maxMarks));
  const groups = Array.from({ length: count }, (_, markIndex) => ({
    markIndex,
    items: [],
    primaryItem: null,
  }));

  for (let i = 0; i < items.length; i++) {
    const markIdx = count >= items.length
      ? i
      : Math.round((i / (items.length - 1)) * (count - 1));
    groups[markIdx].items.push(items[i]);
  }

  return groups
    .filter(g => g.items.length > 0)
    .map((g, idx) => ({
      markIndex: idx,
      items: g.items,
      primaryItem: g.items[g.items.length - 1],
    }));
}

/**
 * Exact t3code fisheye hover width curve (max 24px):
 * distance 0 -> 24px (1.0), 1 -> 16px (0.667), 2 -> 10px (0.417), 3+ -> 8px (0.333).
 */
export function minimapBarWidth(markIndex, hoveredMarkIndex, isCurrent = false) {
  if (hoveredMarkIndex !== null && hoveredMarkIndex !== undefined) {
    const dist = Math.abs(markIndex - hoveredMarkIndex);
    if (dist === 0) return 24;
    if (dist === 1) return 16;
    if (dist === 2) return 10;
    return 8;
  }
  return isCurrent ? 12 : 8;
}

/**
 * Estimates which turn index is currently in view from the timeline scroll state.
 */
export function estimateCurrentMinimapIndex(items, totalMessages, {
  following = true,
  offsetY = 0,
  contentHeight = 0,
  viewportHeight = 0,
  pinnedIndex = null,
} = {}) {
  if (!Array.isArray(items) || !items.length) return null;
  if (following) return items.length - 1;
  if (Number.isInteger(pinnedIndex) && pinnedIndex >= 0 && pinnedIndex < items.length) {
    return pinnedIndex;
  }
  const scrollable = contentHeight - viewportHeight;
  if (scrollable <= 0 || totalMessages <= 1) return items.length - 1;
  // ScrollHandle.offset() is a positive distance from the top, not GPUI's raw negative offset.
  const progress = Math.max(0, Math.min(1, offsetY / scrollable));
  const targetRow = Math.round(progress * (totalMessages - 1));
  let best = 0;
  for (let i = 0; i < items.length; i++) {
    if (items[i].rowIndex <= targetRow) best = i;
    else break;
  }
  return best;
}

/**
 * Computes the vertical alignment offset (in px) for the hover preview card
 * relative to the vertically-centered minimap rail.
 */
export function minimapPreviewOffsetPx(hoveredMarkIndex, markCount, stepPx = TIMELINE_MINIMAP_MARK_STEP_PX) {
  if (hoveredMarkIndex === null || hoveredMarkIndex === undefined || markCount <= 1) return 0;
  const center = (markCount - 1) / 2;
  const raw = Math.round((hoveredMarkIndex - center) * stepPx);
  return Math.max(-160, Math.min(160, raw));
}
