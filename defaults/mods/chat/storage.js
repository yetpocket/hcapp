// Persistent chat threads, active thread per terminal/scope, and model/effort preferences.

const THREADS_KEY = "chat.threads.v1";
const ACTIVE_KEY = "chat.active.v1";
const PREFS_KEY = "chat.prefs.v1";
const STASH_KEY = "chat.stash.v1";
const MAX_THREADS_PER_SCOPE = 25;
const MAX_TOTAL_THREADS = 200;
const MAX_MESSAGES_PER_THREAD = 120;
const MAX_STASH_PER_SCOPE = 15;

export function threadScopeKey(thread) {
  if (thread?.scopeKey) return thread.scopeKey;
  if (thread?.terminalId) return `terminal:${thread.terminalId}`;
  return `space:${thread?.spaceId ?? "__global__"}`;
}

export function makeId(prefix = "id") {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function loadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "null");
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  } catch {}
  return null;
}

export function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      provider: prefs.provider ?? "claude",
      model: prefs.model ?? "",
      effort: prefs.effort ?? "high",
      permissionMode: prefs.permissionMode ?? "acceptEdits",
    }));
  } catch {}
}

export function loadThreads() {
  try {
    const raw = JSON.parse(localStorage.getItem(THREADS_KEY) ?? "[]");
    if (Array.isArray(raw)) {
      const record = value => value && typeof value === "object" && !Array.isArray(value);
      return raw.filter(t => record(t) && typeof t.id === "string" && t.id).map(t => ({
        ...t,
        terminalId: t.terminalId ?? null,
        scopeKey: threadScopeKey(t),
        messages: Array.isArray(t.messages)
          ? t.messages.filter(m => record(m) && typeof m.id === "string" && typeof m.text === "string")
            .map(m => ({ ...m, streaming: false }))
          : [],
      }));
    }
  } catch {}
  return [];
}

export function saveThreads(threads) {
  try {
    // Cap per terminal/scope, total threads, and per thread so storage remains fast.
    const byScope = new Map();
    const kept = [];
    const sorted = [...threads].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    for (const thread of sorted) {
      if (kept.length >= MAX_TOTAL_THREADS) break;
      const key = threadScopeKey(thread);
      const count = byScope.get(key) ?? 0;
      if (count >= MAX_THREADS_PER_SCOPE) continue;
      byScope.set(key, count + 1);
      kept.push({
        ...thread,
        scopeKey: key,
        terminalId: thread.terminalId ?? null,
        messages: (thread.messages ?? []).slice(-MAX_MESSAGES_PER_THREAD).map(m => ({
          ...m,
          streaming: false,
          work: Array.isArray(m.work)
            ? m.work.slice(-40).map(w => ({
                id: w.id,
                kind: w.kind,
                title: w.title,
                detail: typeof w.detail === "string" ? w.detail.slice(0, 800) : "",
                output: typeof w.output === "string" ? w.output.slice(0, 800) : "",
                status: w.status === "running" ? "done" : w.status,
                ...(w.toolCategory ? { toolCategory: w.toolCategory } : {}),
                ...(w.filePath ? { filePath: w.filePath } : {}),
                ...(w.command ? { command: String(w.command).slice(0, 400) } : {}),
                ...(w.diff ? { diff: { added: w.diff.added, removed: w.diff.removed, preview: String(w.diff.preview ?? "").slice(0, 800) } } : {}),
              }))
            : undefined,
          ...(m.proposedPlan ? { proposedPlan: { title: String(m.proposedPlan.title ?? "").slice(0, 120), markdown: String(m.proposedPlan.markdown ?? "").slice(0, 12000) } } : {}),
          ...(m.checkpoint && m.checkpoint.head ? { checkpoint: { head: m.checkpoint.head, stashRef: m.checkpoint.stashRef ?? null, cwd: m.checkpoint.cwd ?? "", at: m.checkpoint.at ?? 0 } } : {}),
        })),
      });
    }
    localStorage.setItem(THREADS_KEY, JSON.stringify(kept));
  } catch {}
}

export function loadStash() {
  try {
    const raw = JSON.parse(localStorage.getItem(STASH_KEY) ?? "{}");
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const out = {};
      for (const [k, v] of Object.entries(raw)) {
        if (Array.isArray(v)) {
          out[k] = v.filter(item => item && typeof item === "object" && typeof item.id === "string").slice(0, MAX_STASH_PER_SCOPE);
        }
      }
      return out;
    }
  } catch {}
  return {};
}

export function saveStash(stashMap) {
  try {
    const obj = {};
    if (stashMap instanceof Map) {
      for (const [k, v] of stashMap.entries()) {
        if (Array.isArray(v) && v.length) obj[k] = v.slice(0, MAX_STASH_PER_SCOPE);
      }
    } else if (stashMap && typeof stashMap === "object") {
      for (const [k, v] of Object.entries(stashMap)) {
        if (Array.isArray(v) && v.length) obj[k] = v.slice(0, MAX_STASH_PER_SCOPE);
      }
    }
    localStorage.setItem(STASH_KEY, JSON.stringify(obj));
  } catch {}
}

export function loadActiveMap() {
  try {
    const raw = JSON.parse(localStorage.getItem(ACTIVE_KEY) ?? "{}");
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  } catch {}
  return {};
}

export function saveActiveMap(map) {
  try {
    localStorage.setItem(ACTIVE_KEY, JSON.stringify(map));
  } catch {}
}

export function createThread({ scopeKey, terminalId, spaceId, cwd, machine, prefs }) {
  const now = Date.now();
  const resolvedSpaceId = spaceId ?? "__global__";
  const resolvedTerminalId = terminalId ?? null;
  const resolvedScopeKey = scopeKey ?? (resolvedTerminalId ? `terminal:${resolvedTerminalId}` : `space:${resolvedSpaceId}`);
  return {
    id: makeId("thread"),
    title: "New chat",
    scopeKey: resolvedScopeKey,
    terminalId: resolvedTerminalId,
    spaceId: resolvedSpaceId,
    cwd: cwd ?? "",
    machine: machine ?? null,
    provider: prefs?.provider ?? "claude",
    model: prefs?.model ?? "",
    effort: prefs?.effort ?? "high",
    permissionMode: prefs?.permissionMode ?? "acceptEdits",
    sessionId: null,
    bannerError: null,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
}

export function deriveThreadTitle(text) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "New chat";
  return clean.length > 44 ? `${clean.slice(0, 44)}…` : clean;
}
