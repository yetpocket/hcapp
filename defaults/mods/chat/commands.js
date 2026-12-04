// Composer trigger detection and completion helpers for `@` files, `$` skills, and `/` commands.

export const BUILTIN_COMMANDS = [
  { id: "new", label: "/new", description: "Start a new chat thread" },
  { id: "clear", label: "/clear", description: "Clear messages in the current thread" },
  { id: "model", label: "/model", description: "Open the provider & model picker" },
  { id: "effort", label: "/effort", description: "Cycle reasoning effort (low / medium / high / max)" },
  { id: "mode", label: "/mode", description: "Cycle permission mode (Ask / Auto-edit / Plan / Full access)" },
  { id: "terminal", label: "/terminal", description: "Switch right workspace to Terminal view" },
  { id: "help", label: "/help", description: "Show available chat commands and shortcuts" },
];

/**
 * Detects an active `@`, `$`, or `/` token immediately preceding `cursorOffset`.
 * `/` only triggers at the start of the input (or start of a line); `@` and `$`
 * trigger after whitespace or at position 0.
 */
export function detectTrigger(text, cursorOffset) {
  const s = String(text ?? "");
  const pos = Math.max(0, Math.min(typeof cursorOffset === "number" ? cursorOffset : s.length, s.length));
  const before = s.slice(0, pos);

  // Find the start of the current whitespace-delimited token.
  let start = before.length;
  while (start > 0 && !/\s/.test(before[start - 1])) {
    start--;
  }
  if (start >= before.length) return null;
  const token = before.slice(start);
  const trigger = token[0];
  if (trigger !== "@" && trigger !== "$" && trigger !== "/") return null;
  if (trigger === "/" && start > 0 && before[start - 1] !== "\n") return null;

  return {
    trigger,
    query: token.slice(1),
    start,
    end: pos,
  };
}

/**
 * Replaces the detected trigger token with `replacement` (plus a trailing space)
 * and returns the updated text and cursor offset.
 */
export function applyCompletion(text, match, replacement) {
  const s = String(text ?? "");
  const head = s.slice(0, match.start);
  const tail = s.slice(match.end);
  const needsSpace = !tail || !/^\s/.test(tail);
  const inserted = `${replacement}${needsSpace ? " " : ""}`;
  return {
    text: `${head}${inserted}${tail}`,
    cursor: head.length + inserted.length,
  };
}

/**
 * Ranks and filters completion items (`{ id, label, description? }`) against `query`.
 */
export function filterItems(items, query, limit = 12) {
  const list = Array.isArray(items) ? items : [];
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return list.slice(0, limit);

  const scored = [];
  for (const item of list) {
    const label = String(item.label ?? item.id ?? "").toLowerCase();
    const desc = String(item.description ?? "").toLowerCase();
    const base = label.split("/").pop() ?? label;

    let score = -1;
    if (base === q || label === q) score = 100;
    else if (base.startsWith(q)) score = 90;
    else if (label.startsWith(q)) score = 80;
    else if (base.includes(q)) score = 70;
    else if (label.includes(q)) score = 60;
    else if (desc.includes(q)) score = 40;
    else {
      // Subsequence match for quick path navigation like `@ct` -> `chat/main.js`
      let qi = 0;
      for (let i = 0; i < label.length && qi < q.length; i++) {
        if (label[i] === q[qi]) qi++;
      }
      if (qi === q.length) score = 30;
    }

    if (score >= 0) {
      scored.push({ item, score, len: label.length });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.len - b.len);
  return scored.slice(0, limit).map(s => s.item);
}
