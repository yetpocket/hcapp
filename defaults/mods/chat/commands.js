// Composer trigger detection, completion, prompt history, timeline search,
// proposed plan formatting, and context-window helpers (t3code parity).

import { estimateContextLimit } from "./providers.js";

export const BUILTIN_COMMANDS = [
  { id: "new", label: "/new", description: "Start a new chat thread" },
  { id: "clear", label: "/clear", description: "Clear messages in the current thread" },
  { id: "model", label: "/model", description: "Open the provider & model picker" },
  { id: "effort", label: "/effort", description: "Cycle reasoning effort (low / medium / high / max)" },
  { id: "mode", label: "/mode", description: "Cycle permission mode (Ask / Auto-edit / Plan / Full access)" },
  { id: "plan", label: "/plan", description: "Switch to Plan mode" },
  { id: "compact", label: "/compact", description: "Compact conversation context in the running agent" },
  { id: "find", label: "/find", description: "Search messages in this thread (Cmd/Ctrl+F)" },
  { id: "stash", label: "/stash", description: "Stash the current draft or open stashed drafts" },
  { id: "fork", label: "/fork", description: "Fork a new thread from the latest response" },
  { id: "terminal", label: "/terminal", description: "Switch right workspace to Terminal view" },
  { id: "help", label: "/help", description: "Show available chat commands and shortcuts" },
];

/**
 * Detects an active `@`, `$`, `#`, or `/` token immediately preceding `cursorOffset`.
 * `/` only triggers at the start of the input (or start of a line); `@`, `$`, and `#`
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
  if (trigger !== "@" && trigger !== "$" && trigger !== "/" && trigger !== "#") return null;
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

/**
 * Steps backward ("up") or forward ("down") through prior sent user prompts,
 * preserving any unsent draft when entering history and restoring it when
 * stepping back past the most recent entry.
 */
export function buildPromptHistoryStep(history, navState, direction, currentDraft = "") {
  const entries = Array.isArray(history) ? history.filter(s => typeof s === "string" && s.trim()) : [];
  if (!entries.length) return null;

  const state = navState && typeof navState === "object"
    ? navState
    : { index: -1, savedDraft: "" };

  if (direction === "up") {
    if (state.index < 0) {
      const nextIdx = entries.length - 1;
      return {
        text: entries[nextIdx],
        navState: { index: nextIdx, savedDraft: String(currentDraft ?? "") },
      };
    }
    if (state.index === 0) return null;
    const nextIdx = state.index - 1;
    return {
      text: entries[nextIdx],
      navState: { index: nextIdx, savedDraft: state.savedDraft },
    };
  }

  if (direction === "down") {
    if (state.index < 0) return null;
    if (state.index >= entries.length - 1) {
      return {
        text: state.savedDraft,
        navState: { index: -1, savedDraft: "" },
      };
    }
    const nextIdx = state.index + 1;
    return {
      text: entries[nextIdx],
      navState: { index: nextIdx, savedDraft: state.savedDraft },
    };
  }

  return null;
}

/**
 * Searches messages (text, work log items, proposed plans, and errors) for
 * `query` (case-insensitive) and returns match descriptors for Find-in-Thread.
 */
export function findTimelineMatches(messages, query) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q || !Array.isArray(messages)) return [];

  const matches = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg) continue;
    const textHit = typeof msg.text === "string" && msg.text.toLowerCase().includes(q);
    const errHit = typeof msg.error === "string" && msg.error.toLowerCase().includes(q);
    const titleHit = typeof msg.title === "string" && msg.title.toLowerCase().includes(q);
    const planHit = Boolean(
      msg.proposedPlan &&
      (String(msg.proposedPlan.title ?? "").toLowerCase().includes(q) ||
        String(msg.proposedPlan.markdown ?? "").toLowerCase().includes(q))
    );
    const workHit = Array.isArray(msg.work) && msg.work.some(w =>
      String(w?.title ?? "").toLowerCase().includes(q) ||
      String(w?.detail ?? "").toLowerCase().includes(q) ||
      String(w?.output ?? "").toLowerCase().includes(q) ||
      String(w?.filePath ?? "").toLowerCase().includes(q)
    );
    if (textHit || errHit || titleHit || planHit || workHit) {
      matches.push({
        messageIndex: i,
        messageId: msg.id,
        inWorkLog: workHit && !textHit && !errHit,
        inPlan: planHit && !textHit,
      });
    }
  }
  return matches;
}

export function proposedPlanTitle(markdown) {
  for (const line of String(markdown ?? "").split(/\r?\n/)) {
    const m = line.trim().match(/^#{1,3}\s+(.+)$/);
    if (m && m[1].trim()) return m[1].trim().slice(0, 80);
  }
  return "Proposed plan";
}

export function collapsedPlanPreview(markdown, maxLines = 10) {
  const lines = String(markdown ?? "").split(/\r?\n/);
  const canCollapse = String(markdown ?? "").length > 900 || lines.length > 20;
  if (!canCollapse) return { canCollapse: false, preview: String(markdown ?? "") };
  const preview = lines.slice(0, maxLines).join("\n").trimEnd();
  return { canCollapse: true, preview: `${preview}\n…` };
}

export function formatTokenCount(n) {
  const num = Number(n ?? 0);
  if (!Number.isFinite(num) || num <= 0) return "0";
  if (num >= 999_500) {
    const m = num / 1_000_000;
    return Math.abs(m - Math.round(m)) < 0.05 ? `${Math.round(m)}M` : `${m.toFixed(1)}M`;
  }
  if (num >= 1_000) return `${Math.round(num / 1_000)}K`;
  return String(Math.round(num));
}

export function computeContextMeter(usage, model, { configuredMaxContext = null } = {}) {
  if (!usage || typeof usage !== "object") return null;
  const used = Number(
    usage.totalContextTokens ??
    ((usage.inputTokens ?? usage.input_tokens ?? 0) +
      (usage.cacheReadTokens ?? usage.cache_read_input_tokens ?? 0) +
      (usage.cacheWriteTokens ?? usage.cache_creation_input_tokens ?? 0))
  );
  if (!Number.isFinite(used) || used <= 0) return null;
  const explicit = Number(usage.explicitMaxContextTokens ?? 0);
  const configured = Number(configuredMaxContext ?? 0);
  const recorded = Number(usage.maxContextTokens ?? 0);
  let max = (Number.isFinite(explicit) && explicit > 0 ? explicit : 0)
    || (Number.isFinite(configured) && configured > 0 ? configured : 0)
    || (Number.isFinite(recorded) && recorded > 0 ? recorded : 0)
    || estimateContextLimit(model);
  // If actual token usage exceeds an inferred default window (e.g. a gateway
  // model running with 1M context), never clamp to a falsely small 128K/200K cap.
  if (used > max && !(Number.isFinite(explicit) && explicit > 0)) {
    max = used <= 1_000_000 ? 1_000_000 : Math.ceil(used / 100_000) * 100_000;
  }
  const ratio = Math.min(1, Math.max(0, used / max));
  const percent = Math.round(ratio * 100);
  const level = percent >= 90 ? "error" : percent >= 80 ? "warning" : "normal";
  return {
    used,
    max,
    ratio,
    percent,
    level,
    label: `${formatTokenCount(used)} / ${formatTokenCount(max)}`,
  };
}

