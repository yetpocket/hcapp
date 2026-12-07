// t3code-inspired Chat view for Herdr: streams Claude Code and Codex turns
// with @ files, $ skills, / commands, attachments, model/effort picker,
// collapsible work log (thinking + tool calls), and thread persistence.

import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, TextareaState, Textarea, TextView, ScrollHandle, Scrollbar } from "gpui-base";
import {
  spaces, panes, terminals, agents, focused, home, checking, theme, settings, window, run, exec, hc,
  shared, setShared, openOverlay,
  readTextFile, knownAgents, pickFiles, pasteClipboard, stageImage, streamStart, streamNext, streamStop,
  nextCommand, notify,
} from "herdr";
import {
  DEFAULT_EFFORTS, PERMISSION_MODES, formatEffort, stripAnsi, isImagePath,
  parseCodexToml, buildCatalog, findModelInfo, buildTurnInvocation,
  createTurnState, applyStreamLine, finalizeTurnState,
} from "./providers.js";
import {
  isFishShell, detectTerminalProvider, formatPromptForTerminal, terminalLaunchPermissionMode,
  buildInteractiveLaunchCommand, createTranscriptState,
  appendClaudeTranscriptLines, appendCodexTranscriptLines, SESSION_POLL_SCRIPT,
} from "./terminal-sync.js";
import { BUILTIN_COMMANDS, detectTrigger, applyCompletion, filterItems } from "./commands.js";
import { timelineScrollStep } from "./scroll.js";
import {
  makeId, loadPrefs, savePrefs, loadThreads, saveThreads,
  loadActiveMap, saveActiveMap, createThread, deriveThreadTitle, threadScopeKey,
} from "./storage.js";

function formatClock(ms) {
  const d = new Date(ms ?? Date.now());
  let h = d.getHours();
  const m = String(d.getMinutes()).padStart(2, "0");
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  return `${h}:${m} ${ampm}`;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${Math.round(s % 60)}s`;
}

function formatPath(cwd) {
  if (!cwd) return "";
  const h = (home() ?? "").replace(/\/+$/, "");
  if (h && cwd === h) return "~";
  if (h && cwd.startsWith(h + "/")) return "~" + cwd.slice(h.length);
  return cwd;
}

function baseName(path) {
  const norm = String(path ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  return norm.split("/").pop() || norm;
}

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function plainTextHtml(text) {
  return `<span>${escapeHtml(text).replace(/\r?\n/g, "<br/>")}</span>`;
}

function preTextHtml(text) {
  return `<pre>${escapeHtml(text)}</pre>`;
}

const STAGEABLE_IMAGE_RE = /\.(?:png|jpe?g|gif|webp|bmp|tiff?|ico|heic|avif)$/i;

function normalizeAttachment(item) {
  if (typeof item === "string" && item.trim()) {
    const path = item.trim();
    return { path, preview: null, name: baseName(path), isImage: isImagePath(path) || STAGEABLE_IMAGE_RE.test(path) };
  }
  if (item && typeof item === "object" && typeof item.path === "string" && item.path.trim()) {
    const path = item.path.trim();
    return {
      path,
      preview: typeof item.preview === "string" && item.preview ? item.preview : null,
      name: item.name || baseName(path),
      isImage: Boolean(item.isImage ?? (item.preview || isImagePath(path) || STAGEABLE_IMAGE_RE.test(path))),
    };
  }
  return null;
}

function alpha(hex, aa) {
  if (typeof hex !== "string" || !hex.startsWith("#")) return hex;
  if (hex.length === 7) return hex + aa;
  if (hex.length === 9) return hex.slice(0, 7) + aa;
  return hex;
}

function providerIcon(info, size, color) {
  if (!info?.icon) return svg("mods/chat/sparkles.svg").size(size).flex_none().text_color(color);
  return info.tint
    ? svg(info.icon).size(size).flex_none().text_color(color)
    : image(info.icon).size(size).flex_none();
}

export default class Chat extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.timelineScroll = ScrollHandle.new();
    this.pickerScroll = ScrollHandle.new();
    this.menuScroll = ScrollHandle.new();

    this.threads = loadThreads();
    this.activeMap = loadActiveMap();
    this.prefs = loadPrefs() ?? {
      provider: "claude",
      model: "",
      effort: "high",
      permissionMode: "acceptEdits",
    };

    this.catalog = buildCatalog();
    this.catalogLoadedFor = null;
    this.catalogSeq = 0;
    this.remoteHomes = new Map(); // machine -> remote $HOME
    this.activeStreams = new Map(); // threadId -> streamId (fallback when no terminal)
    this.termSync = new Map(); // terminalId -> live transcript & screen sync state
    this.externalSync = new Map(); // externalAgent.key -> live transcript sync state
    this.lastExternalKey = null;
    this.externalScopeAnchor = null;
    this.lastTermSignal = ""; // detects turn/status/terminal changes for immediate refresh
    this.preloadingTranscript = false;
    this.expandedWork = new Set(); // messageId -> expanded
    this.copiedId = null;
    this.selectedText = "";

    this.draft = "";
    this.attachments = [];
    this.queuedByScope = new Map(); // scopeKey -> [{ id, text, attachments, at }]
    this.previewCache = new Map(); // local or remote path -> staged relative preview | null
    this.lastScopeKey = null;
    this.draftsByScope = new Map(); // scopeKey -> { draft, attachments }
    this.inputFocused = false;
    this.pickerOpen = false;
    this.pickerProvider = this.prefs.provider || "claude";
    this.pickerFilter = "";
    this.historyOpen = false;
    this.modeOpen = false;

    this.trigger = null;
    this.menuIndex = 0;
    this.filesCache = new Map(); // cwd -> string[]
    this.skillsCache = new Map(); // cwd -> {id, label, description}[]
    this.commandsCache = new Map(); // cwd -> {id, label, description}[]
    this.loadingWorkspaceFor = null;
    // A request to show the newest message; `timeline` below keeps following it.
    this.shouldScrollBottom = false;
    // Where the reader is in the timeline, and the offset last seen (see scroll.js).
    this.timeline = { following: true, lastOffset: null };

    this.input = TextareaState.new({
      placeholder: "Ask anything. @ files, $ skills, / commands",
      value: "",
      rows: 2,
    });
    this.input.set_auto_grow(2, 8);
    this.input.set_soft_wrap(true);
    this.input.set_submit_on_enter(true);

    this.input.on("change", (_e, cx) => {
      this.draft = this.input.value();
      this.refreshTrigger();
      cx.notify();
    });
    this.input.on("paste_other", (_e, cx) => {
      this.pasteFromClipboard(cx);
    });
    this.input.on("submit", (_e, cx) => {
      const items = this.currentMenuItems();
      if (this.trigger && items.length > 0) {
        const picked = items[Math.min(this.menuIndex, items.length - 1)];
        this.acceptMenuItem(picked, cx);
        return;
      }
      this.sendCurrent(cx);
    });
    this.input.on("focus", (_e, cx) => {
      this.inputFocused = true;
      cx.notify();
    });
    this.input.on("blur", (_e, cx) => {
      this.inputFocused = false;
      cx.notify();
    });

    this.pickerInput = InputState.new({
      placeholder: "Search models or type a model ID…",
      value: "",
    });
    this.pickerInput.on("change", (_e, cx) => {
      this.pickerFilter = this.pickerInput.value();
      cx.notify();
    });

    if (checking()) return;

    // Listen for focus commands from pane.go / keybindings.
    cx.spawn(async cx => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus") {
          this.input.focus();
          cx.notify();
        } else if (cmd === "new") {
          this.startNewThread(cx);
        }
      }
    });

    cx.timer.every(900, cx => {
      if (!window()?.visible) return;
      const ctx = this.currentContext();
      const ext = this.activeExternalAgent(ctx);
      if (ext) {
        this.pollExternalAgent(cx, ext, false);
        return;
      }
      const sync = this.termSync.get(ctx.terminalId);
      this.pollActiveTerminal(cx);
      this.flushQueued(cx, ctx, this.getTerminalInfo(ctx.terminalId));
      if (!ctx.terminalId || sync?.hasLoaded || sync?.loadFailed) {
        this.preloadAgentTranscript(cx, ctx.terminalId);
      }
    });
  }

  async close() {
    for (const streamId of this.activeStreams.values()) {
      streamStop(streamId);
    }
    this.activeStreams.clear();
  }

  currentContext() {
    const allSpaces = spaces();
    const activeSpace = allSpaces.find(s => s.active) ?? allSpaces[0] ?? null;
    const f = focused();
    const allPanes = panes();
    const activeTab = activeSpace?.tabs?.find(t => t.active) ?? activeSpace?.tabs?.[0] ?? null;
    const focusedPane = (f?.pane ? allPanes.find(p => p.pane === f.pane) : null)
      ?? (activeTab ? (allPanes.find(p => p.tab === activeTab.id && p.focused) ?? allPanes.find(p => p.tab === activeTab.id)) : null);
    const tabPane = focusedPane?.cwd
      ? focusedPane
      : (activeTab ? allPanes.find(p => p.tab === activeTab.id && p.cwd) : null);
    const terminalId = f?.terminal || focusedPane?.terminal || tabPane?.terminal || null;
    const spaceId = activeSpace?.id ?? "__global__";
    const scopeKey = terminalId
      ? `terminal:${terminalId}`
      : activeTab?.id
        ? `tab:${activeTab.id}`
        : `space:${spaceId}`;
    const cwd = focusedPane?.cwd || tabPane?.cwd || f?.cwd || activeSpace?.folder || home() || "";
    const machine = activeSpace?.machine ?? null;
    const terminalName = (activeTab?.named && activeTab.name)
      || focusedPane?.labels?.["hctui.goal"]
      || focusedPane?.program?.name
      || (activeTab?.name && !/^\d+$/.test(activeTab.name) ? activeTab.name : null)
      || terminalId
      || null;
    return {
      scopeKey,
      terminalId,
      tabId: activeTab?.id ?? null,
      spaceId,
      spaceName: activeSpace?.name ?? "Workspace",
      terminalName,
      branch: focusedPane?.branch ?? tabPane?.branch ?? activeSpace?.branch ?? null,
      cwd,
      machine,
    };
  }

  findThread(ctx) {
    const id = this.activeMap[ctx.scopeKey];
    return (id ? this.threads.find(t => t.id === id && threadScopeKey(t) === ctx.scopeKey) : null)
      ?? this.scopeThreads(ctx.scopeKey)[0] ?? null;
  }

  scopeThreads(scopeKey) {
    return this.threads
      .filter(t => threadScopeKey(t) === scopeKey)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }

  syncScope(ctx) {
    if (this.lastScopeKey === ctx.scopeKey) return;
    if (this.lastScopeKey !== null) {
      this.draftsByScope.set(this.lastScopeKey, {
        draft: this.draft,
        attachments: [...this.attachments],
      });
      const saved = this.draftsByScope.get(ctx.scopeKey);
      this.draft = saved?.draft ?? "";
      this.attachments = saved?.attachments ? [...saved.attachments] : [];
      this.trigger = null;
      this.menuIndex = 0;
      this.pickerOpen = false;
      this.historyOpen = false;
      this.modeOpen = false;
      // A switched-to thread starts at its newest message; a reader who
      // scrolled up in the previous one keeps that choice for it.
      this.shouldScrollBottom = true;
      this.timeline = { following: true, lastOffset: null };
      try { this.input.set_value(this.draft); } catch {}
    }
    this.lastScopeKey = ctx.scopeKey;
  }

  activeThread(ctx) {
    let thread = this.findThread(ctx);
    if (!thread) {
      thread = createThread({
        scopeKey: ctx.scopeKey,
        terminalId: ctx.terminalId,
        spaceId: ctx.spaceId,
        cwd: ctx.cwd,
        machine: ctx.machine,
        prefs: this.effectivePrefs(),
      });
      const sync = this.termSync.get(ctx.terminalId);
      if (sync?.hasLoaded) this.updateThreadFromTerminal(thread, sync);
      this.threads.unshift(thread);
      this.activeMap[ctx.scopeKey] = thread.id;
      if (!checking()) {
        saveThreads(this.threads);
        saveActiveMap(this.activeMap);
      }
    }
    return thread;
  }

  getTerminalInfo(terminalId) {
    if (!terminalId || typeof terminals !== "function") return null;
    return terminals().find(t => t.address === terminalId) ?? null;
  }

  // Chat knows a turn started before the agent reports `working`, so the
  // sidebar's row can spin from the send instead of from the first report.
  // Keyed by terminal address; cleared when the pending prompt resolves.
  setWorkingHint(terminalId, on) {
    if (!terminalId) return;
    const hints = { ...(shared("chat.working") ?? {}) };
    if (on) hints[terminalId] = Date.now();
    else if (!(terminalId in hints)) return;
    else delete hints[terminalId];
    setShared("chat.working", hints);
  }

  ensureTermSync(terminalId) {
    let sync = this.termSync.get(terminalId);
    if (!sync) {
      sync = {
        inFlight: false,
        pid: null,
        filePath: "",
        byteOffset: 0,
        provider: null,
        sessionId: null,
        transcript: null,
        hasLoaded: false,
        loadFailed: false,
        sawSession: false,
        screenPreview: "",
        pendingPrompt: null,
        lastPollAt: 0,
      };
      this.termSync.set(terminalId, sync);
    }
    return sync;
  }

  updateThreadFromTerminal(thread, sync) {
    thread.sessionId = sync.sessionId;
    thread.bannerError = null;
    const firstUser = sync.transcript?.messages.find(m => m.role === "user" && m.text);
    if (firstUser) thread.title = deriveThreadTitle(firstUser.text);
  }

  bindTerminalSession(ctx, sync, provider, sessionId) {
    const sameSession = sync.provider === provider && sync.sessionId === sessionId;
    if (sameSession) return false;

    sync.provider = provider;
    sync.sessionId = sessionId;
    sync.filePath = "";
    sync.byteOffset = 0;
    sync.transcript = null;
    sync.sawSession ||= Boolean(provider);
    sync.screenPreview = "";
    // An optimistic prompt belongs to the session it was sent to. A prompt
    // that launched an agent has no session yet; keep it for the first poll.
    if (sync.pendingPrompt) {
      if (sync.pendingPrompt.sessionId) {
        sync.pendingPrompt = null;
        this.setWorkingHint(ctx.terminalId, false);
      } else if (sessionId) {
        sync.pendingPrompt.sessionId = sessionId;
      }
    }

    const thread = this.findThread(ctx);
    if (thread) {
      thread.sessionId = sessionId;
      thread.title = "New chat";
      thread.bannerError = null;
    }
    if (this.lastScopeKey === ctx.scopeKey) {
      this.selectedText = "";
      this.shouldScrollBottom = true;
    }
    return true;
  }

  isTerminalBusy(terminalId, termInfo) {
    if (!terminalId) return false;
    const sync = this.termSync.get(terminalId);
    if (sync?.pendingPrompt) return true;
    const status = termInfo?.status;
    return status === "working";
  }

  // Returns the live messages to display for `thread`: synced directly from the
  // linked terminal's Claude/Codex transcript when available, plus any optimistic
  // prompt just sent from Chat before the transcript flushes it.
  displayedMessages(ctx, thread, termInfo) {
    const sync = ctx.terminalId ? this.termSync.get(ctx.terminalId) : null;
    if (!sync) return thread.messages;

    const busy = termInfo?.status === "working";
    let base = sync.transcript
      ? sync.transcript.messages.map((m, idx, arr) => {
          const isLastAssistant = idx === arr.length - 1 && m.role === "assistant";
          const work = Array.isArray(m.work)
            ? m.work.map(w => ({
                ...w,
                status: (!busy && w.status === "running") ? "done" : w.status,
              }))
            : [];
          return {
            ...m,
            work,
            streaming: isLastAssistant && busy,
          };
        })
      : sync.sawSession ? [] : thread.messages;

    if (sync.pendingPrompt) {
      const p = sync.pendingPrompt;
      const alreadySynced = base.some(
        m => m.role === "user" && m.text.trim() === p.text.trim() && (m.at ?? 0) >= p.at - 10000
      );
      if (!alreadySynced) {
        base = [
          ...base,
          {
            id: p.id,
            role: "user",
            text: p.text,
            attachments: p.attachments ?? [],
            at: p.at,
          },
          {
            id: `${p.id}-wait`,
            role: "assistant",
            text: "",
            work: [],
            error: null,
            streaming: true,
            provider: sync.provider || thread.provider,
            model: sync.provider ? (sync.transcript?.model || "") : thread.model,
            at: p.at,
            durationMs: 0,
          },
        ];
      }
    }

    return base;
  }

  pollActiveTerminal(cx, force = false) {
    if (!checking()) this.pollTerminal(cx, this.currentContext(), force);
  }

  preloadAgentTranscript(cx, activeTerminalId) {
    if (checking() || this.preloadingTranscript) return;
    const infos = new Map(terminals().map(term => [term.address, term]));
    // Warm the most recently active agents one at a time. Never fetch every
    // terminal's history on startup, or let preloading block the active poll.
    const recent = agents().filter(agent => {
      const info = infos.get(agent.address);
      return info && ["claude", "codex"].includes(detectTerminalProvider(info));
    }).sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0)).slice(0, 3);
    const agent = recent.find(a => a.address !== activeTerminalId && !this.termSync.has(a.address));
    if (!agent) return;
    const terminalId = agent.address;
    const info = infos.get(terminalId);
    const slash = terminalId.lastIndexOf("/");
    const ctx = {
      terminalId,
      scopeKey: `terminal:${terminalId}`,
      machine: slash === -1 ? null : terminalId.slice(0, slash),
      cwd: info.cwd ?? "",
    };
    this.preloadingTranscript = true;
    this.pollTerminal(cx, ctx, true, info, () => { this.preloadingTranscript = false; });
  }

  pollTerminal(cx, ctx, force, termInfo = this.getTerminalInfo(ctx.terminalId), onComplete) {
    const terminalId = ctx.terminalId;
    if (!terminalId) return;

    const sync = this.ensureTermSync(terminalId);
    if (sync.inFlight) return;

    const now = Date.now();
    const busy = this.isTerminalBusy(terminalId, termInfo);
    const minInterval = busy ? 700 : 2400;
    if (!force && now - sync.lastPollAt < minInterval) return;

    sync.inFlight = true;
    sync.lastPollAt = now;
    const providerHint = detectTerminalProvider(termInfo) || sync.provider || "";
    const machine = ctx.machine ?? null;
    const cwd = ctx.cwd ?? "";

    cx.spawn(async cx => {
      let changed = false;
      let loaded = false;
      try {
        let pid = termInfo?.pid ?? sync.pid ?? null;
        if (!pid) {
          try {
            const r = await hc(["get", terminalId, "--json"]);
            if (r.code === 0 && r.stdout.trim()) {
              const parsed = JSON.parse(r.stdout);
              if (parsed?.pid) pid = parsed.pid;
            }
          } catch {}
        }
        if (pid) sync.pid = pid;

        const r = await exec(
          "sh",
          ["-c", SESSION_POLL_SCRIPT, "chat-sync", String(pid ?? ""), cwd, sync.filePath, String(sync.byteOffset), providerHint],
          { on: machine, timeout: 8000 }
        );
        if (r.code !== 0) return;

        const out = r.stdout ?? "";
        const nl = out.indexOf("\n");
        const header = (nl >= 0 ? out.slice(0, nl) : out).trim();
        const body = nl >= 0 ? out.slice(nl + 1) : "";

        const [kind, provider, sessionId, sizeStr, filePath] = header.split("\t");
        if (kind === "FULL" || kind === "DELTA") {
          changed = this.bindTerminalSession(ctx, sync, provider, sessionId);
          if (kind === "FULL" || !sync.transcript || sync.filePath !== filePath) {
            sync.transcript = createTranscriptState(provider);
          }
          sync.filePath = filePath;
          sync.byteOffset = Number(sizeStr) || 0;
          sync.screenPreview = "";

          // JSONL writes may be observed mid-record. Keep the unfinished tail
          // with this transcript so the next delta completes it instead of losing it.
          const chunk = (sync.transcript.pendingLine ?? "") + body;
          const newline = chunk.lastIndexOf("\n");
          sync.transcript.pendingLine = chunk.slice(newline + 1);
          const complete = chunk.slice(0, newline + 1);
          const parsedChanged = sync.provider === "codex"
            ? appendCodexTranscriptLines(sync.transcript, complete)
            : appendClaudeTranscriptLines(sync.transcript, complete);

          if (parsedChanged || kind === "FULL") {
            changed = true;
            const thread = this.findThread(ctx);
            if (thread) this.updateThreadFromTerminal(thread, sync);
            if (this.lastScopeKey === ctx.scopeKey) this.shouldScrollBottom = true;
          }

          if (sync.pendingPrompt && sync.transcript.messages.length > 0) {
            const p = sync.pendingPrompt;
            const matched = sync.transcript.messages.some(
              m => m.role === "user" && m.text.trim() === p.text.trim() && (m.at ?? 0) >= p.at - 10000
            );
            if (matched) {
              sync.pendingPrompt = null;
              this.setWorkingHint(ctx.terminalId, false);
              changed = true;
            }
          }
        } else if (kind === "WAITING") {
          changed = this.bindTerminalSession(ctx, sync, provider, sessionId);
          // A session without a file must be re-read in full when the file appears.
          if (sync.filePath) {
            sync.filePath = "";
            sync.byteOffset = 0;
            sync.transcript = createTranscriptState(provider);
            changed = true;
          }
        } else if (kind === "NONE" || kind === "UNAVAILABLE") {
          if (kind === "NONE") changed = this.bindTerminalSession(ctx, sync, null, null);
          // Screen/scrollback may still contain the old conversation after exit,
          // or before a fresh Claude process writes its session metadata.
          if (!sync.sawSession && providerHint !== "claude") {
            try {
              const readRes = await hc(["read", terminalId, "--lines", "120"]);
              if (readRes.code === 0) {
                const cleaned = stripAnsi(readRes.stdout ?? "")
                  .replace(/\r/g, "")
                  .replace(/\n+$/, "");
                if (cleaned !== sync.screenPreview) {
                  sync.screenPreview = cleaned;
                  changed = true;
                }
              }
            } catch {}
          } else if (sync.screenPreview) {
            sync.screenPreview = "";
            changed = true;
          }
        }

        loaded = ["FULL", "DELTA", "UNCHANGED", "WAITING", "NONE"].includes(kind);
        if (sync.pendingPrompt && Date.now() - sync.pendingPrompt.at > 25000 && termInfo?.status !== "working") {
          sync.pendingPrompt = null;
          this.setWorkingHint(ctx.terminalId, false);
          changed = true;
        }

      } catch {
      } finally {
        if (loaded && !sync.hasLoaded) changed = true;
        if (sync.loadFailed !== !loaded) changed = true;
        sync.hasLoaded ||= loaded;
        sync.loadFailed = !loaded;
        sync.inFlight = false;
        onComplete?.();
        if (changed && this.lastScopeKey === ctx.scopeKey) cx.notify();
      }
    });
  }

  effectivePrefs() {
    const def = this.catalog.defaultSelection;
    return {
      provider: this.prefs.provider || def.provider,
      model: this.prefs.model || def.model,
      effort: this.prefs.effort || def.effort,
      permissionMode: this.prefs.permissionMode || def.permissionMode,
    };
  }

  persist() {
    if (checking()) return;
    saveThreads(this.threads);
    saveActiveMap(this.activeMap);
    savePrefs(this.prefs);
  }

  async resolveMachineHome(machine) {
    if (!machine) return (home() ?? "").replace(/\/+$/, "");
    if (this.remoteHomes.has(machine)) return this.remoteHomes.get(machine);
    const r = await exec("sh", ["-c", 'printf "%s" "$HOME"'], { on: machine }).catch(() => null);
    const resolved = r?.code === 0 ? (r.stdout ?? "").trim().replace(/\/+$/, "") : "";
    if (resolved) this.remoteHomes.set(machine, resolved);
    return resolved || null;
  }

  loadCatalog(cx, machine, cwd = "", force = false) {
    const cleanCwd = (cwd ?? "").replace(/\/+$/, "");
    const key = `${machine ?? ""}\n${cleanCwd}`;
    if (!force && this.catalogLoadedFor === key) return;
    this.catalogLoadedFor = key;
    const seq = ++this.catalogSeq;
    const readOpts = machine ? { on: machine } : undefined;

    cx.spawn(async cx => {
      const h = await this.resolveMachineHome(machine);
      const projectDiffers = Boolean(cleanCwd && cleanCwd !== h);
      const readOpt = (path) => (path ? readTextFile(path, readOpts).catch(() => null) : Promise.resolve(null));
      const [agentsRes, claudeRaw, claudeLocalRaw, projClaudeRaw, projClaudeLocalRaw, codexTomlRaw] = await Promise.all([
        knownAgents({ on: machine }).catch(() => []),
        h ? readOpt(`${h}/.claude/settings.json`) : Promise.resolve(null),
        h ? readOpt(`${h}/.claude/settings.local.json`) : Promise.resolve(null),
        projectDiffers ? readOpt(`${cleanCwd}/.claude/settings.json`) : Promise.resolve(null),
        projectDiffers ? readOpt(`${cleanCwd}/.claude/settings.local.json`) : Promise.resolve(null),
        h ? readOpt(`${h}/.codex/config.toml`) : Promise.resolve(null),
      ]);
      let codexCatalogRaw = null;
      if (h) {
        const parsedToml = parseCodexToml(codexTomlRaw);
        const rawCatalogPath = parsedToml.catalogPath
          ? (parsedToml.catalogPath.startsWith("~/") ? `${h}/${parsedToml.catalogPath.slice(2)}` : parsedToml.catalogPath)
          : `${h}/.codex/models.json`;
        codexCatalogRaw = await readOpt(rawCatalogPath);
        if (!codexCatalogRaw && parsedToml.catalogPath) {
          codexCatalogRaw = await readOpt(`${h}/.codex/models.json`);
        }
      }
      if (seq !== this.catalogSeq) return;
      // If a remote machine wasn't reachable yet, allow retrying later.
      if (machine && !h) this.catalogLoadedFor = null;

      this.catalog = buildCatalog({
        claudeSettingsRaw: claudeRaw,
        claudeExtraSettingsRaws: [claudeLocalRaw, projClaudeRaw, projClaudeLocalRaw],
        codexConfigRaw: codexTomlRaw,
        codexCatalogRaw,
        knownAgentsList: agentsRes,
      });

      // Fill missing preference fields from discovered defaults.
      const def = this.catalog.defaultSelection;
      if (!this.prefs.provider) this.prefs.provider = def.provider;
      const prov = this.catalog.providers.find(p => p.id === this.prefs.provider);
      if (!this.prefs.model) {
        this.prefs.model = prov?.defaultModel || def.model;
      }
      if (!this.prefs.effort) {
        this.prefs.effort = prov?.defaultEffort || def.effort;
      }
      this.pickerProvider = this.prefs.provider;

      // Update any untouched empty thread so it picks up the discovered default model.
      for (const th of this.threads) {
        if (!th.messages.length && !th.model) {
          th.provider = this.prefs.provider;
          th.model = this.prefs.model;
          th.effort = this.prefs.effort;
          th.permissionMode = this.prefs.permissionMode;
        }
      }
      cx.notify();
    });
  }

  ensureWorkspaceIndex(cx, ctx) {
    const key = `${ctx.machine ?? ""}:${ctx.cwd}`;
    if (!ctx.cwd || this.loadingWorkspaceFor === key || this.filesCache.has(key)) return;
    this.loadingWorkspaceFor = key;

    cx.spawn(async cx => {
      // 1. Workspace files via git ls-files, falling back to shallow find.
      let files = [];
      try {
        const r = await exec("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
          cwd: ctx.cwd,
          on: ctx.machine,
          timeout: 8000,
        });
        if (r.code === 0 && r.stdout.trim()) {
          files = r.stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(0, 1500);
        }
      } catch {}
      if (!files.length) {
        try {
          const r = await exec("find", [".", "-maxdepth", "3", "-not", "-path", "*/.*"], {
            cwd: ctx.cwd,
            on: ctx.machine,
            timeout: 8000,
          });
          if (r.code === 0) {
            files = r.stdout
              .split(/\r?\n/)
              .map(l => l.replace(/^\.\//, "").trim())
              .filter(l => l && l !== ".")
              .slice(0, 800);
          }
        } catch {}
      }
      this.filesCache.set(key, files);

      // 2. Discover skills ($ skills) and slash commands (/ commands) locally.
      const skills = [];
      const cmds = [];
      const seenSkill = new Set();
      const seenCmd = new Set();
      const h = (home() ?? "").replace(/\/+$/, "");

      const scanDirs = async (dirs, kind) => {
        for (const dir of dirs) {
          if (!dir) continue;
          try {
            const r = await exec("ls", ["-1", dir], { on: ctx.machine, timeout: 4000 });
            if (r.code !== 0) continue;
            for (const entry of r.stdout.split(/\r?\n/)) {
              const name = entry.trim().replace(/\.md$/i, "");
              if (!name || name.startsWith(".")) continue;
              if (kind === "skill" && !seenSkill.has(name)) {
                seenSkill.add(name);
                skills.push({ id: name, label: `$${name}`, description: formatPath(dir) });
              } else if (kind === "cmd" && !seenCmd.has(name)) {
                seenCmd.add(name);
                cmds.push({ id: name, label: `/${name}`, description: formatPath(dir) });
              }
            }
          } catch {}
        }
      };

      const skillDirs = [
        `${ctx.cwd}/.claude/skills`,
        `${ctx.cwd}/.codex/skills`,
        ...(!ctx.machine && h ? [`${h}/.claude/skills`, `${h}/.codex/skills`] : []),
      ];
      const cmdDirs = [
        `${ctx.cwd}/.claude/commands`,
        ...(!ctx.machine && h ? [`${h}/.claude/commands`] : []),
      ];
      await Promise.all([scanDirs(skillDirs, "skill"), scanDirs(cmdDirs, "cmd")]);
      this.skillsCache.set(key, skills);
      this.commandsCache.set(key, cmds);
      cx.notify();
    });
  }

  refreshTrigger() {
    let cursor = this.draft.length;
    try {
      const sel = this.input.selected_range();
      if (sel && typeof sel.end === "number") cursor = sel.end;
    } catch {}
    const next = detectTrigger(this.draft, cursor);
    const changed = !next || !this.trigger || next.trigger !== this.trigger.trigger || next.query !== this.trigger.query;
    this.trigger = next;
    if (changed) this.menuIndex = 0;
  }

  currentMenuItems() {
    if (!this.trigger) return [];
    const ctx = this.currentContext();
    const key = `${ctx.machine ?? ""}:${ctx.cwd}`;
    if (this.trigger.trigger === "@") {
      const files = (this.filesCache.get(key) ?? []).map(p => ({
        id: p,
        label: `@${p}`,
        description: "",
      }));
      return filterItems(files, this.trigger.query, 10);
    }
    if (this.trigger.trigger === "$") {
      const skills = this.skillsCache.get(key) ?? [];
      return filterItems(skills, this.trigger.query, 10);
    }
    if (this.trigger.trigger === "/") {
      const extra = this.commandsCache.get(key) ?? [];
      const merged = [...BUILTIN_COMMANDS, ...extra.filter(c => !BUILTIN_COMMANDS.some(b => b.id === c.id))];
      return filterItems(merged, this.trigger.query, 10);
    }
    return [];
  }

  acceptMenuItem(item, cx) {
    if (!item || !this.trigger) return;
    // Built-in slash command executed immediately if the whole input is just `/cmd`.
    if (
      this.trigger.trigger === "/" &&
      this.trigger.start === 0 &&
      BUILTIN_COMMANDS.some(b => b.id === item.id)
    ) {
      this.clearComposer();
      this.trigger = null;
      this.runBuiltinCommand(item.id, cx);
      return;
    }
    const { text, cursor } = applyCompletion(this.draft, this.trigger, item.label);
    this.draft = text;
    this.input.set_value(text);
    this.input.set_selected_range({ start: cursor, end: cursor });
    this.trigger = null;
    this.menuIndex = 0;
    this.input.focus();
    cx.notify();
  }

  runBuiltinCommand(cmdId, cx) {
    const ctx = this.currentContext();
    const thread = this.activeThread(ctx);
    if (cmdId === "new") {
      this.startNewThread(cx);
      return;
    }
    if (cmdId === "clear") {
      this.stopThread(thread.id, cx);
      if (ctx.terminalId) {
        const termInfo = this.getTerminalInfo(ctx.terminalId);
        const sync = this.termSync.get(ctx.terminalId);
        const runningProvider = sync?.provider || detectTerminalProvider(termInfo);
        if (sync) {
          sync.pendingPrompt = null;
          sync.filePath = "";
          sync.byteOffset = 0;
          sync.transcript = null;
          sync.screenPreview = "";
        }
        if (runningProvider === "claude" || runningProvider === "codex") {
          cx.spawn(async cx => {
            try { await hc(["send", "--force", ctx.terminalId, "/clear"]); } catch {}
            this.pollActiveTerminal(cx, true);
          });
        }
      }
      thread.messages = [];
      thread.sessionId = null;
      thread.bannerError = null;
      thread.title = "New chat";
      thread.updatedAt = Date.now();
      this.persist();
      cx.notify();
      return;
    }
    if (cmdId === "model") {
      this.pickerOpen = true;
      this.historyOpen = false;
      this.modeOpen = false;
      this.pickerProvider = thread.provider || this.prefs.provider;
      cx.notify();
      return;
    }
    if (cmdId === "effort") {
      const info = findModelInfo(this.catalog, thread.provider, thread.model);
      const list = info?.model?.efforts?.length ? info.model.efforts : DEFAULT_EFFORTS;
      const idx = list.indexOf(thread.effort);
      const next = list[(idx + 1) % list.length];
      this.selectModel(thread.provider, thread.model, next, cx);
      return;
    }
    if (cmdId === "mode") {
      const idx = PERMISSION_MODES.findIndex(m => m.id === thread.permissionMode);
      const next = PERMISSION_MODES[(idx + 1) % PERMISSION_MODES.length].id;
      this.selectPermissionMode(next, cx);
      return;
    }
    if (cmdId === "terminal") {
      run("layout.select", { stack: "work-mode", child: "main" });
      return;
    }
    if (cmdId === "help") {
      thread.messages.push({
        id: makeId("msg"),
        role: "assistant",
        text: [
          "### Chat commands & shortcuts",
          "",
          "- **`@`** — mention workspace files",
          "- **`$`** — insert Claude/Codex skills",
          "- **`/`** — `/new`, `/clear`, `/model`, `/effort`, `/mode`, `/terminal`, `/help`",
          "- **`Enter`** to send · **`Shift+Enter`** for newline · **`Esc`** to close popups or stop streaming",
          "- Drag & drop files onto the composer or click the paperclip icon to attach files/images.",
        ].join("\n"),
        work: [],
        error: null,
        streaming: false,
        provider: thread.provider,
        model: "System",
        at: Date.now(),
      });
      this.shouldScrollBottom = true;
      this.persist();
      cx.notify();
    }
  }

  clearComposer() {
    this.draft = "";
    this.attachments = [];
    this.trigger = null;
    this.menuIndex = 0;
    this.input.set_value("");
  }

  startNewThread(cx) {
    const ctx = this.currentContext();
    this.historyOpen = false;
    this.pickerOpen = false;
    this.modeOpen = false;
    this.clearComposer();
    if (ctx.terminalId) {
      // Open a fresh terminal tab in this space so the new chat has its own linked terminal.
      run("tab.new", {});
      cx.notify();
      return;
    }
    const thread = createThread({
      scopeKey: ctx.scopeKey,
      terminalId: ctx.terminalId,
      spaceId: ctx.spaceId,
      cwd: ctx.cwd,
      machine: ctx.machine,
      prefs: this.effectivePrefs(),
    });
    this.threads.unshift(thread);
    this.activeMap[ctx.scopeKey] = thread.id;
    this.persist();
    this.input.focus();
    cx.notify();
  }

  switchThread(threadId, cx) {
    const ctx = this.currentContext();
    this.activeMap[ctx.scopeKey] = threadId;
    this.historyOpen = false;
    this.shouldScrollBottom = true;
    this.persist();
    cx.notify();
  }

  deleteThread(threadId, cx) {
    this.stopThread(threadId);
    this.threads = this.threads.filter(t => t.id !== threadId);
    const ctx = this.currentContext();
    if (this.activeMap[ctx.scopeKey] === threadId) {
      const next = this.scopeThreads(ctx.scopeKey)[0];
      if (next) this.activeMap[ctx.scopeKey] = next.id;
      else delete this.activeMap[ctx.scopeKey];
    }
    this.persist();
    cx.notify();
  }

  selectModel(provider, model, effort, cx) {
    const ctx = this.currentContext();
    const thread = this.activeThread(ctx);
    const changedProvider = thread.provider !== provider;
    thread.provider = provider;
    thread.model = model;
    if (effort !== undefined) thread.effort = effort;
    // Switching provider starts a fresh provider session on the next turn.
    if (changedProvider) thread.sessionId = null;

    this.prefs.provider = provider;
    this.prefs.model = model;
    if (effort !== undefined) this.prefs.effort = effort;
    this.pickerProvider = provider;
    this.persist();
    cx.notify();
  }

  selectPermissionMode(mode, cx) {
    const ctx = this.currentContext();
    const thread = this.activeThread(ctx);
    thread.permissionMode = mode;
    this.prefs.permissionMode = mode;
    this.modeOpen = false;
    this.persist();
    cx.notify();
  }

  stopThread(threadId, cx) {
    const thread = this.threads.find(t => t.id === threadId);
    const scopeKey = thread ? threadScopeKey(thread) : null;
    const scoped = this.scopeThreads(scopeKey);
    const activeId = scoped.find(t => t.id === this.activeMap[scopeKey])?.id ?? scoped[0]?.id;
    const terminalId = thread?.terminalId;
    // A history item is not the live terminal's active conversation. Never
    // interrupt whatever happens to be focused when its delete callback runs.
    if (terminalId && activeId === threadId) {
      const sync = this.termSync.get(terminalId);
      const termInfo = this.getTerminalInfo(terminalId);
      if (sync?.pendingPrompt || termInfo?.status === "working") {
        if (sync) {
          sync.pendingPrompt = null;
          this.setWorkingHint(terminalId, false);
        }
        if (cx) {
          cx.spawn(async cx => {
            try { await hc(["interrupt", terminalId]); } catch {}
            this.pollActiveTerminal(cx, true);
          });
          cx.notify();
        } else {
          hc(["interrupt", terminalId]).catch(() => {});
        }
      }
    }
    const sid = this.activeStreams.get(threadId);
    if (!sid) return;
    this.activeStreams.delete(threadId);
    streamStop(sid);
    if (thread) {
      const last = thread.messages[thread.messages.length - 1];
      if (last && last.role === "assistant" && last.streaming) {
        last.streaming = false;
        for (const w of last.work ?? []) {
          if (w.status === "running") w.status = "done";
        }
        if (!last.text && !last.error) {
          last.text = "*Stopped.*";
        }
      }
      this.persist();
    }
    cx?.notify();
  }

  scopeQueue(scopeKey) {
    return this.queuedByScope?.get(scopeKey) ?? [];
  }

  enqueueMessage(ctx, text, files, cx, clearInput = true) {
    if (!this.queuedByScope) this.queuedByScope = new Map();
    const list = this.queuedByScope.get(ctx.scopeKey) ?? [];
    list.push({ id: makeId("q"), text, attachments: files, at: Date.now() });
    this.queuedByScope.set(ctx.scopeKey, list);
    if (clearInput) this.clearComposer();
    this.pickerOpen = false;
    this.historyOpen = false;
    this.modeOpen = false;
    cx?.notify();
  }

  removeQueued(scopeKey, id, cx) {
    const list = this.queuedByScope?.get(scopeKey);
    if (!list) return;
    const next = list.filter(item => item.id !== id);
    if (next.length) this.queuedByScope.set(scopeKey, next);
    else this.queuedByScope.delete(scopeKey);
    cx?.notify();
  }

  sendQueuedNow(scopeKey, id, cx) {
    const list = this.queuedByScope?.get(scopeKey);
    if (!list) return;
    const item = list.find(entry => entry.id === id);
    if (!item) return;
    this.removeQueued(scopeKey, id, cx);
    this.sendCurrent(cx, item.text, { immediate: true, attachments: item.attachments });
  }

  flushQueued(cx, ctx = null, termInfo = null) {
    const current = ctx ?? this.currentContext();
    const list = this.queuedByScope?.get(current.scopeKey);
    if (!list || !list.length) return false;
    const thread = this.activeThread(current);
    if (this.activeStreams.has(thread.id)) return false;
    if (current.terminalId && this.isTerminalBusy(current.terminalId, termInfo ?? this.getTerminalInfo(current.terminalId))) {
      return false;
    }
    const next = list.shift();
    if (!list.length) this.queuedByScope.delete(current.scopeKey);
    this.sendCurrent(cx, next.text, { attachments: next.attachments });
    return true;
  }

  sendCurrent(cx, overridePrompt = null, opts = {}) {
    const ctx = this.currentContext();
    const thread = this.activeThread(ctx);
    const immediate = Boolean(opts?.immediate);

    const rawPrompt = overridePrompt !== null ? overridePrompt : this.draft;
    const text = String(rawPrompt ?? "").trim();
    const files = Array.isArray(opts?.attachments)
      ? opts.attachments.map(normalizeAttachment).filter(Boolean)
      : (overridePrompt !== null ? [] : this.attachments.map(normalizeAttachment).filter(Boolean));
    if (!text && !files.length) return;

    // Handle bare built-in slash command typed directly.
    if (text.startsWith("/") && !text.includes(" ") && !files.length) {
      const cmdId = text.slice(1).toLowerCase();
      if (BUILTIN_COMMANDS.some(b => b.id === cmdId)) {
        this.clearComposer();
        this.runBuiltinCommand(cmdId, cx);
        return;
      }
    }

    const streamBusy = this.activeStreams.has(thread.id);
    const termBusy = Boolean(ctx.terminalId && this.isTerminalBusy(ctx.terminalId, this.getTerminalInfo(ctx.terminalId)));
    if (streamBusy || termBusy) {
      if (!immediate) {
        this.enqueueMessage(ctx, text, files, cx, overridePrompt === null);
        return;
      }
      if (streamBusy && !ctx.terminalId) {
        this.stopThread(thread.id, cx);
      }
    }

    const prefs = this.effectivePrefs();
    const provider = thread.provider || prefs.provider;
    const model = thread.model || prefs.model;
    const effort = thread.effort || prefs.effort;
    const permissionMode = thread.permissionMode || prefs.permissionMode;

    thread.provider = provider;
    thread.model = model;
    thread.effort = effort;
    thread.permissionMode = permissionMode;
    thread.cwd = ctx.cwd || thread.cwd;
    thread.machine = ctx.machine ?? thread.machine ?? null;
    thread.bannerError = null;
    if (!thread.messages.length || thread.title === "New chat") {
      thread.title = deriveThreadTitle(text || files[0]?.name || baseName(files[0]?.path));
    }

    const now = Date.now();
    thread.updatedAt = now;

    // Primary path: linked live terminal — send directly into this terminal via `hc send`
    // so everything entered in Chat is immediately visible in Terminal (and vice versa).
    if (ctx.terminalId) {
      const terminalId = ctx.terminalId;
      const termInfo = this.getTerminalInfo(terminalId);
      const sync = this.ensureTermSync(terminalId);
      const runningProvider = sync.provider || detectTerminalProvider(termInfo);

      const pending = {
        id: makeId("u"),
        text,
        attachments: files,
        at: now,
        sessionId: sync.sessionId,
      };
      const ownsPending = !sync.pendingPrompt;
      if (ownsPending) sync.pendingPrompt = pending;
      this.setWorkingHint(terminalId, true);
      if (overridePrompt === null) this.clearComposer();
      this.pickerOpen = false;
      this.historyOpen = false;
      this.modeOpen = false;
      this.shouldScrollBottom = true;
      this.persist();
      cx.notify();

      cx.spawn(async cx => {
        try {
          const resolvedFiles = terminalId.includes("/") && files.length
            ? await this.uploadRemoteAttachments(terminalId, files)
            : files;
          const toSend = runningProvider
            ? formatPromptForTerminal(text, resolvedFiles)
            : buildInteractiveLaunchCommand({
                provider,
                model,
                effort,
                permissionMode,
                prompt: text,
                attachments: resolvedFiles,
                isFish: isFishShell(termInfo),
              });
          if (ownsPending && sync.pendingPrompt !== pending) return;
          const r = await hc(["send", "--force", terminalId, toSend]);
          if (ownsPending && sync.pendingPrompt !== pending) return;
          if (r.code !== 0) {
            if (ownsPending) sync.pendingPrompt = null;
            this.setWorkingHint(terminalId, false);
            thread.bannerError = (r.stderr || r.stdout || `Failed to send to terminal ${terminalId}`).trim();
            this.persist();
            cx.notify();
            return;
          }
          // Poll quickly so the new user turn and streaming response appear immediately.
          this.pollActiveTerminal(cx, true);
        } catch (err) {
          if (ownsPending && sync.pendingPrompt !== pending) return;
          if (ownsPending) sync.pendingPrompt = null;
          this.setWorkingHint(terminalId, false);
          thread.bannerError = String(err?.message ?? err ?? `Failed to send to terminal ${terminalId}`);
          this.persist();
          cx.notify();
        }
      });
      return;
    }

    thread.messages.push({
      id: makeId("u"),
      role: "user",
      text,
      attachments: files,
      at: now,
    });

    const assistantMsg = {
      id: makeId("a"),
      role: "assistant",
      text: "",
      work: [],
      error: null,
      streaming: true,
      provider,
      model,
      effort,
      at: now,
      durationMs: 0,
    };
    thread.messages.push(assistantMsg);

    if (overridePrompt === null) this.clearComposer();
    this.pickerOpen = false;
    this.historyOpen = false;
    this.modeOpen = false;
    this.shouldScrollBottom = true;
    this.persist();
    cx.notify();

    const inv = buildTurnInvocation({
      provider,
      model,
      effort,
      permissionMode,
      sessionId: thread.sessionId,
      cwd: thread.cwd,
      prompt: text,
      attachments: files,
    });

    let streamId;
    try {
      streamId = streamStart(inv.command, inv.args, {
        cwd: thread.cwd || undefined,
        on: thread.machine || undefined,
        stdin: inv.stdin,
        shell: true,
      });
    } catch (err) {
      assistantMsg.streaming = false;
      assistantMsg.error = String(err?.message ?? err ?? "Failed to start provider process");
      thread.bannerError = assistantMsg.error;
      this.persist();
      cx.notify();
      return;
    }

    this.activeStreams.set(thread.id, streamId);
    const turnState = createTurnState();
    const startedAt = Date.now();
    const stderrLines = [];
    let exitCode = 0;

    cx.spawn(async cx => {
      try {
        for (;;) {
          const ev = await streamNext(streamId);
          if (!ev) break;
          if (this.activeStreams.get(thread.id) !== streamId) break;

          if (ev.kind === "stdout") {
            const changed = applyStreamLine(provider, turnState, ev.line);
            if (changed) {
              if (turnState.sessionId) thread.sessionId = turnState.sessionId;
              if (turnState.model) assistantMsg.model = turnState.model;
              assistantMsg.text = turnState.text;
              assistantMsg.work = [...turnState.work];
              if (turnState.error) {
                assistantMsg.error = turnState.error;
                thread.bannerError = turnState.error;
              }
              this.shouldScrollBottom = true;
              cx.notify();
            }
          } else if (ev.kind === "stderr") {
            if (ev.line) stderrLines.push(ev.line);
          } else if (ev.kind === "error") {
            turnState.error = ev.message || "Provider process failed to start";
            exitCode = -1;
            break;
          } else if (ev.kind === "exit") {
            exitCode = typeof ev.code === "number" ? ev.code : 0;
            break;
          }
        }
      } catch (err) {
        turnState.error = String(err?.message ?? err ?? "Stream interrupted");
        exitCode = -1;
      } finally {
        // Stop/delete already finalized this message. A cancelled reader must
        // not erase its stopped marker or overwrite a newer turn in this thread.
        if (this.activeStreams.get(thread.id) !== streamId) return;
        this.activeStreams.delete(thread.id);
        finalizeTurnState(turnState, exitCode, stderrLines);
        if (turnState.sessionId) thread.sessionId = turnState.sessionId;
        assistantMsg.text = turnState.text;
        assistantMsg.work = [...turnState.work];
        assistantMsg.error = turnState.error;
        assistantMsg.streaming = false;
        assistantMsg.durationMs = turnState.durationMs ?? (Date.now() - startedAt);
        assistantMsg.at = Date.now();
        if (turnState.error) {
          thread.bannerError = turnState.error;
        }
        thread.updatedAt = Date.now();
        this.shouldScrollBottom = true;
        this.persist();
        cx.notify();
        this.flushQueued(cx, ctx);
      }
    });
  }

  resolvePreview(att) {
    if (!att) return null;
    if (att.preview) return att.preview;
    if (this.previewCache.has(att.path)) return this.previewCache.get(att.path);
    if (checking() || !att.isImage || typeof stageImage !== "function") return null;
    try {
      const staged = stageImage(att.path);
      const preview = staged && typeof staged.preview === "string" ? staged.preview : null;
      this.previewCache.set(att.path, preview);
      return preview;
    } catch {
      this.previewCache.set(att.path, null);
      return null;
    }
  }

  addAttachmentPaths(paths, cx) {
    if (!Array.isArray(paths) || !paths.length) return;
    const next = this.attachments.map(normalizeAttachment).filter(Boolean);
    const seen = new Set(next.map(a => a.path));
    let added = false;
    for (const raw of paths) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      const p = raw.trim();
      if (seen.has(p)) continue;
      if (STAGEABLE_IMAGE_RE.test(p) && typeof stageImage === "function" && !checking()) {
        try {
          const res = stageImage(p);
          if (res?.error) {
            notify({ title: "Image not attached", body: res.error, level: "warning" });
            continue;
          }
          if (res && typeof res.path === "string" && typeof res.preview === "string") {
            if (seen.has(res.path)) continue;
            seen.add(res.path);
            seen.add(p);
            this.previewCache.set(res.path, res.preview);
            this.previewCache.set(p, res.preview);
            next.push({ path: res.path, preview: res.preview, name: res.name || baseName(p), isImage: true });
            added = true;
            continue;
          }
        } catch {}
      }
      seen.add(p);
      next.push({ path: p, preview: null, name: baseName(p), isImage: isImagePath(p) });
      added = true;
    }
    if (added) {
      this.attachments = next;
      cx?.notify();
    }
  }

  pasteFromClipboard(cx) {
    if (checking() || typeof pasteClipboard !== "function") return;
    try {
      const clip = pasteClipboard();
      if (!clip) return;
      if (clip.kind === "error") {
        notify({ title: "Image not pasted", body: clip.error, level: "warning" });
        return;
      }
      if (clip.kind === "files" && Array.isArray(clip.paths)) {
        this.addAttachmentPaths(clip.paths, cx);
        return;
      }
      if (clip.kind === "image" && typeof clip.path === "string" && clip.path) {
        const next = this.attachments.map(normalizeAttachment).filter(Boolean);
        if (!next.some(a => a.path === clip.path)) {
          if (clip.preview) this.previewCache.set(clip.path, clip.preview);
          next.push({
            path: clip.path,
            preview: clip.preview || null,
            name: clip.name || baseName(clip.path),
            isImage: true,
          });
          this.attachments = next;
          cx?.notify();
        }
      }
    } catch {}
  }

  async uploadRemoteAttachments(terminalId, files) {
    const out = [];
    for (const att of files) {
      const r = await hc(["put", "--json", terminalId, att.path]);
      let remotePath = "";
      if (r.code === 0) {
        try {
          remotePath = JSON.parse(r.stdout || "{}")?.path || "";
        } catch {}
      }
      if (!remotePath) {
        let why = "";
        try { why = JSON.parse(r.stderr || "{}")?.error?.message || ""; } catch {}
        throw new Error(why || (r.stderr || r.stdout || `Failed to upload ${att.name} to ${terminalId}`).trim());
      }
      const preview = this.resolvePreview(att);
      if (preview) this.previewCache.set(remotePath, preview);
      out.push({ ...att, path: remotePath });
    }
    return out;
  }

  attachFiles(cx) {
    const scopeKey = this.currentContext().scopeKey;
    cx.spawn(async cx => {
      try {
        const picked = await pickFiles({ prompt: "Attach", multiple: true });
        if (!Array.isArray(picked) || !picked.length) return;
        if (this.currentContext().scopeKey !== scopeKey) {
          notify({ title: "Files not attached", body: "The active chat changed while choosing files. Choose them again in the intended chat.", level: "warning" });
          return;
        }
        this.addAttachmentPaths(picked, cx);
      } catch {}
    });
  }

  onKeyDown(e, cx) {
    const items = this.currentMenuItems();
    if (this.trigger && items.length > 0) {
      if (e.key === "down") {
        this.menuIndex = (this.menuIndex + 1) % items.length;
        cx.stop_propagation();
        cx.notify();
        return;
      }
      if (e.key === "up") {
        this.menuIndex = (this.menuIndex - 1 + items.length) % items.length;
        cx.stop_propagation();
        cx.notify();
        return;
      }
      if (e.key === "tab") {
        this.acceptMenuItem(items[Math.min(this.menuIndex, items.length - 1)], cx);
        cx.stop_propagation();
        return;
      }
    }
    if (e.key === "escape") {
      if (this.trigger) {
        this.trigger = null;
        cx.stop_propagation();
        cx.notify();
        return;
      }
      if (this.pickerOpen || this.historyOpen || this.modeOpen) {
        this.pickerOpen = false;
        this.historyOpen = false;
        this.modeOpen = false;
        cx.stop_propagation();
        cx.notify();
        return;
      }
      const ctx = this.currentContext();
      const thread = this.activeThread(ctx);
      const termInfo = this.getTerminalInfo(ctx.terminalId);
      if (this.activeStreams.has(thread.id) || this.isTerminalBusy(ctx.terminalId, termInfo)) {
        this.stopThread(thread.id, cx);
        cx.stop_propagation();
      }
    }
    if (e.key === "enter" && (e.modifiers?.platform || e.modifiers?.control)) {
      this.sendCurrent(cx);
      cx.stop_propagation();
    }
    if (!this.inputFocused && e.key === "v" && (e.modifiers?.platform || e.modifiers?.control)) {
      this.pasteFromClipboard(cx);
      cx.stop_propagation();
    }
    if (!this.inputFocused && e.key === "c" && (e.modifiers?.platform || e.modifiers?.control) && this.selectedText) {
      cx.write_to_clipboard(this.selectedText);
      cx.stop_propagation();
    }
  }

  copyText(id, text, cx) {
    if (!text) return;
    cx.write_to_clipboard(text);
    this.copiedId = id;
    cx.notify();
    cx.timer.after(1500, cx => {
      if (this.copiedId === id) { this.copiedId = null; cx.notify(); }
    });
  }

  copyButton(t, id, text, tooltip = "Copy") {
    const copied = this.copiedId === id;
    return h_flex().id(`copy-${id}`).px(5).h(20).gap(4).flex_none().items_center().rounded(5).cursor_pointer()
      .text_size(11).text_color(copied ? t.done : t.dim)
      .hover(s => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tooltip)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.copyText(id, text, cx);
      })
      .child(svg(copied ? "mods/chat/check.svg" : "mods/chat/copy.svg").size(11))
      .child(copied ? "Copied" : "Copy");
  }

  trackSelection(s) {
    this.selectedText = s?.text || "";
  }

  renderHeader(t, ctx, thread, allSpaceThreads, hasMessages, loading, status, cx) {
    const iconBtn = (id, icon, tip, active, onClick) =>
      div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
        .when(active, el => el.bg(t.selected).text_color(t.foreground))
        .when(!active, el => el.text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
        .tooltip(tip)
        .on_click(onClick)
        .child(svg(icon).size(14));

    return h_flex().id("chat-header").h(36).px(16).gap(8).flex_none().items_center()
      .border_b(1).border_color(t.border)
      // Breadcrumb: space / thread title (matches t3code header)
      .child(h_flex().flex_1().min_w(0).gap(6).items_center().text_size(12.5)
        .child(div().flex_none().font_medium().text_color(t.muted).child(ctx.spaceName))
        .child(div().flex_none().text_color(t.dim).child("/"))
        .child(div().min_w(0).truncate().font_medium().text_color(t.foreground)
          .child(loading ? ctx.terminalName || "Chat" : thread.title || "New chat"))
        .when(Boolean(ctx.branch), el => el.child(
          div().flex_none().ml(4).px(6).h(19).flex().items_center().rounded(5)
            .bg(t.raised).text_size(11).text_color(t.dim).child(ctx.branch)
        )))
      // Right controls: live agent status, thread history, new chat, clear
      .child(h_flex().gap(4).flex_none().items_center()
        .when(status !== null, el => el.child(this.renderStatusPill(t, status)))
        .when(allSpaceThreads.length > 1, el => el.child(
          iconBtn("chat-history-btn", "mods/chat/history.svg", `Threads (${allSpaceThreads.length})`, this.historyOpen, (_e, cx) => {
            this.historyOpen = !this.historyOpen;
            this.pickerOpen = false;
            this.modeOpen = false;
            cx.notify();
          })
        ))
        .child(iconBtn("chat-new-btn", "mods/workspace-chrome/plus.svg", "New chat", false, (_e, cx) => this.startNewThread(cx)))
        .when(hasMessages, el => el.child(
          iconBtn("chat-clear-btn", "mods/chat/trash.svg", "Clear thread", false, (_e, cx) => this.runBuiltinCommand("clear", cx))
        )));
  }

  renderHeaderPopovers(t, ctx, thread, allScopeThreads) {
    if (this.historyOpen) {
      return div().id("chat-history-popover").px(16).pt(6).flex_none()
        .child(h_flex().justify_end()
          .child(v_flex().w(300).max_h(260).p(6).gap(2).rounded(10).bg(t.popover).border(1).border_color(t.border).shadow_md().overflow_y_scrollbar()
            .child(h_flex().px(8).py(4).items_center().justify_between()
              .child(div().text_size(11).font_medium().text_color(t.dim).child(ctx.terminalId ? "Threads in this terminal" : "Threads in this space"))
              .child(div().id("chat-history-new").text_size(11).text_color(t.accent).cursor_pointer()
                .on_click((_e, cx) => this.startNewThread(cx)).child("+ New")))
            .children(allScopeThreads.map(th => {
              const active = th.id === thread.id;
              return h_flex().id(`chat-th-${th.id}`).px(8).py(6).gap(8).rounded(7).items_center().cursor_pointer()
                .when(active, el => el.bg(t.selected))
                .hover(s => s.bg(t.hover))
                .on_click((_e, cx) => this.switchThread(th.id, cx))
                .child(v_flex().flex_1().min_w(0).gap(1)
                  .child(div().truncate().text_size(12.5).font_medium().text_color(t.foreground).child(th.title || "New chat"))
                  .child(div().text_size(11).text_color(t.dim).child(`${th.messages.length} msgs · ${formatClock(th.updatedAt)}`)))
                .child(div().id(`chat-th-del-${th.id}`).p(3).rounded(4).text_color(t.dim)
                  .hover(s => s.bg(t.hover).text_color(t.blocked))
                  .on_click((_e, cx) => { cx.stop_propagation(); this.deleteThread(th.id, cx); })
                  .child(svg("mods/workspace-chrome/x.svg").size(11)));
            }))));
    }
    return null;
  }

  renderBannerLane(t, thread, providerInfo) {
    const missingCli = providerInfo && !providerInfo.installed
      ? `${providerInfo.name} CLI is not installed on this machine.`
      : null;
    const bannerText = thread.bannerError || missingCli;
    if (!bannerText) return null;

    // Centered pill alert matching t3code's ThreadErrorBanner / Image #1.
    return h_flex().id("chat-banner-lane").px(20).pt(10).pb(2).flex_none().justify_center()
      .child(h_flex().max_w(640).px(14).py(8).gap(9).items_center().rounded(12)
        .bg(alpha(t.blocked, "14")).border(1).border_color(alpha(t.blocked, "66"))
        .child(svg("mods/chat/alert-circle.svg").size(15).flex_none().text_color(t.blocked))
        .child(div().flex_1().min_w(0).text_size(12.5).text_color(t.blocked).child(bannerText))
        .when(Boolean(thread.bannerError), el => el.child(
          div().id("chat-banner-dismiss").p(3).rounded(5).flex_none().text_color(t.muted).cursor_pointer()
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => {
              thread.bannerError = null;
              this.persist();
              cx.notify();
            })
            .child(svg("mods/workspace-chrome/x.svg").size(12))
        )));
  }

  renderWorkLog(t, msg) {
    const items = Array.isArray(msg.work) ? msg.work : [];
    if (!items.length) return null;
    const expanded = this.expandedWork.has(msg.id);
    const running = items.find(w => w.status === "running");
    const summary = running
      ? `${running.title}${running.detail ? `: ${running.detail}` : "…"}`
      : `${items.length} ${items.length === 1 ? "step" : "steps"}${msg.durationMs ? ` · ${formatDuration(msg.durationMs)}` : ""}`;

    return v_flex().mb(8).gap(4)
      .child(h_flex().id(`work-toggle-${msg.id}`).h(24).px(8).gap(6).self_start().items_center().rounded(6).cursor_pointer()
        .bg(alpha(t.raised, "88")).hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (expanded) this.expandedWork.delete(msg.id);
          else this.expandedWork.add(msg.id);
          cx.notify();
        })
        .child(running
          ? svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900)
          : svg("mods/chat/wrench.svg").size(12).text_color(t.dim))
        .child(div().max_w(520).truncate().text_size(11.5).text_color(t.muted).child(summary))
        .child(svg(`mods/workspace-chrome/chevron-${expanded ? "down" : "right"}.svg`).size(12).text_color(t.dim)))
      .when(expanded, el => el.child(
        v_flex().id(`work-body-${msg.id}`).pl(10).gap(6).border_l(2).border_color(t.border).cursor_pointer()
          .on_click((_e, cx) => {
            this.expandedWork.delete(msg.id);
            cx.notify();
          })
          .children(items.map((w, idx) => {
            const stepText = [w.title, w.detail, w.output].filter(Boolean).join("\n");
            return v_flex().id(`work-${msg.id}-${idx}`).p(8).gap(4).rounded(8).bg(t.surface).border(1).border_color(t.border)
              .hover(s => s.border_color(t.input))
              .child(h_flex().gap(6).items_center().text_size(11.5)
                .child(w.status === "running"
                  ? svg("mods/workspace-chrome/spinner.svg").size(11).text_color(t.working).spin(900)
                  : w.status === "error"
                    ? svg("mods/chat/alert-circle.svg").size(11).text_color(t.blocked)
                    : svg(w.kind === "thinking" ? "mods/chat/sparkles.svg" : "mods/chat/check.svg").size(11).text_color(t.done))
                .child(div().font_medium().text_color(t.foreground).child(w.title))
                .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(w.detail && w.kind !== "thinking" ? w.detail : ""))
                .when(Boolean(stepText), el => el.child(this.copyButton(t, `work-${msg.id}-${idx}`, stepText, "Copy step"))))
              .when(Boolean(w.detail && w.kind === "thinking"), el => el.child(
                div().text_size(11.5).text_color(t.muted).child(w.detail)
              ))
              .when(Boolean(w.output), el => el.child(
                div().mt(2).p(6).rounded(6).bg(t.background).text_size(11).text_color(t.dim).child(w.output)
              ));
          }))
      ));
  }

  renderMessage(t, msg, thread, messages, idx, running) {
    if (msg.role === "user") {
      // Right-aligned user bubble matching t3code.
      const atts = Array.isArray(msg.attachments) ? msg.attachments.map(normalizeAttachment).filter(Boolean) : [];
      const imgAtts = [];
      const fileAtts = [];
      for (const att of atts) {
        const preview = this.resolvePreview(att);
        if (att.isImage && preview) imgAtts.push({ ...att, preview });
        else fileAtts.push(att);
      }
      return h_flex().id(`chat-msg-${msg.id}`).w_full().justify_end().py(4)
        .child(v_flex().max_w(600).gap(6).items_end()
          .when(imgAtts.length > 0, el => el.child(
            h_flex().gap(8).flex_wrap().justify_end().children(imgAtts.map((att, i) =>
              div().id(`u-img-${msg.id}-${i}`).size(96).rounded(10).overflow_hidden()
                .bg(t.surface).border(1).border_color(t.border)
                .flex().items_center().justify_center()
                .tooltip(att.name)
                .child(image(att.preview).size(96))
            ))
          ))
          .when(fileAtts.length > 0, el => el.child(
            h_flex().gap(6).flex_wrap().justify_end().children(fileAtts.map((att, i) =>
              h_flex().id(`u-att-${msg.id}-${i}`).px(8).py(3).gap(5).items_center().rounded(8)
                .bg(t.surface).border(1).border_color(t.border).text_size(11.5).text_color(t.muted)
                .child(svg("mods/chat/paperclip.svg").size(11).text_color(t.dim))
                .child(att.name)
            ))
          ))
          .when(Boolean(msg.text), el => el.child(
            div().px(14).py(9).rounded(18).bg(t.raised).border(1).border_color(t.border)
              .text_size(13.5).text_color(t.foreground)
              .child(TextView.html(`u-txt-${msg.id}`, plainTextHtml(msg.text)).selectable(true).on_selection_change(s => this.trackSelection(s)))
          ))
          .when(Boolean(msg.text), el => el.child(
            h_flex().gap(6).items_center()
              .child(this.copyButton(t, `u-${msg.id}`, msg.text, "Copy message"))
          )));
    }

    // Provider error row (matches Image #1: `(!) Provider error` + right-aligned clock + message body).
    if (msg.error && !msg.text) {
      const errWork = this.renderWorkLog(t, msg);
      return v_flex().id(`chat-msg-${msg.id}`).w_full().py(8).gap(6)
        .child(h_flex().items_center().justify_between().gap(8)
          .child(h_flex().gap(8).items_center()
            .child(svg("mods/chat/alert-circle.svg").size(15).flex_none().text_color(t.blocked))
            .child(div().text_size(13).font_medium().text_color(t.blocked).child("Provider error")))
          .child(h_flex().gap(8).items_center()
            .child(this.copyButton(t, `err-${msg.id}`, msg.error, "Copy error"))
            .child(div().text_size(11.5).text_color(t.dim).child(formatClock(msg.at)))))
        .child(div().pl(23).text_size(13).text_color(t.foreground)
          .child(TextView.html(`err-txt-${msg.id}`, plainTextHtml(msg.error)).selectable(true).on_selection_change(s => this.trackSelection(s))))
        .when(errWork !== null, el => el.child(div().pl(23).mt(4).child(errWork)));
    }

    // Standard assistant row: work log + markdown body + optional trailing error + action strip.
    const workLog = this.renderWorkLog(t, msg);
    const prevUser = idx > 0 && messages[idx - 1]?.role === "user" ? messages[idx - 1] : null;

    return v_flex().id(`chat-msg-${msg.id}`).w_full().py(8).gap(6)
      .when(workLog !== null, el => el.child(workLog))
      .when(Boolean(msg.text), el => el.child(
        div().w_full().text_size(13.5).text_color(t.foreground)
          .child(TextView.markdown(`md-${msg.id}`, msg.text).selectable(true).on_selection_change(s => this.trackSelection(s)))
      ))
      .when(msg.streaming && !msg.text, el => el.child(
        h_flex().gap(8).items_center().py(2).text_size(12.5).text_color(t.muted)
          .child(svg("mods/workspace-chrome/spinner.svg").size(13).text_color(t.working).spin(900))
          .child("Thinking…")
      ))
      .when(Boolean(msg.error && msg.text), el => el.child(
        v_flex().mt(4).p(10).gap(4).rounded(10).bg(alpha(t.blocked, "14")).border(1).border_color(alpha(t.blocked, "55"))
          .child(h_flex().items_center().justify_between().gap(6)
            .child(h_flex().gap(6).items_center().text_size(12).font_medium().text_color(t.blocked)
              .child(svg("mods/chat/alert-circle.svg").size(13))
              .child("Provider error"))
            .child(this.copyButton(t, `err-${msg.id}`, msg.error, "Copy error")))
          .child(div().text_size(12.5).text_color(t.foreground)
            .child(TextView.html(`err-tail-${msg.id}`, plainTextHtml(msg.error)).selectable(true).on_selection_change(s => this.trackSelection(s))))
      ))
      .when(!msg.streaming, el => el.child(
        h_flex().mt(2).gap(8).items_center().text_size(11).text_color(t.dim)
          .when(Boolean(msg.model), el => el.child(div().child(msg.model)))
          .child(div().child(formatClock(msg.at)))
          .when(Boolean(msg.durationMs), el => el.child(div().child(formatDuration(msg.durationMs))))
          .when(Boolean(msg.text), el => el.child(this.copyButton(t, msg.id, msg.text, "Copy response")))
          .when(Boolean(prevUser && !running), el => el.child(
            h_flex().id(`retry-${msg.id}`).px(5).h(20).gap(4).items_center().rounded(5).cursor_pointer()
              .hover(s => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Retry prompt")
              .on_click((_e, cx) => this.sendCurrent(cx, prevUser.text))
              .child(svg("mods/chat/refresh.svg").size(11))
              .child("Retry")
          ))
      ));
  }

  // What the linked agent is doing right now, shown in Chat because the
  // sidebar can't always tell: a remote shell can sit in front of the agent.
  liveStatus(ctx, termInfo) {
    if (!ctx.terminalId) return null;
    const sync = this.termSync.get(ctx.terminalId);
    const word = termInfo?.status;
    if (word === "blocked" || word === "error") return { kind: "blocked", label: "Needs you" };
    if (sync?.pendingPrompt || word === "working") return { kind: "working", label: "Working" };
    if (sync?.loadFailed) return { kind: "waiting", label: "Connecting" };
    return null;
  }

  renderStatusPill(t, status) {
    const color = status.kind === "blocked" ? t.blocked : status.kind === "waiting" ? t.dim : t.working;
    return h_flex().id("chat-status").h(19).px(7).gap(5).flex_none().items_center().rounded(5)
      .bg(alpha(color, "20")).text_size(11).text_color(color)
      .tooltip(status.kind === "blocked" ? "The agent is waiting for you in Terminal"
        : status.kind === "waiting" ? "Chat could not read the conversation yet; retrying"
        : "The agent is running a turn")
      .when(status.kind === "working", el => el.child(
        svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(color).spin(900)))
      .when(status.kind !== "working", el => el.child(div().size(5).flex_none().rounded_full().bg(color)))
      .child(div().font_medium().child(status.label));
  }

  terminalLoadingState(ctx, termInfo) {
    if (!ctx.terminalId) return null;
    const sync = this.termSync.get(ctx.terminalId);
    if (sync?.hasLoaded || sync?.screenPreview) return null;
    const provider = sync?.provider || detectTerminalProvider(termInfo);
    if (provider !== "claude" && provider !== "codex") return null;
    return sync?.loadFailed ? "retrying" : "loading";
  }

  renderTerminalLoading(t, state) {
    return v_flex().id("chat-terminal-loading").flex_1().w_full().items_center().justify_center().gap(8)
      .child(svg("mods/chat/history.svg").size(18).text_color(t.dim))
      .child(div().text_size(13).text_color(t.muted).child(state === "retrying"
        ? "Couldn’t load the conversation. Retrying…"
        : "Loading conversation…"));
  }

  renderEmptyState(t, ctx, thread, screenPreview) {
    const prompts = [
      "Summarize the structure of this repo",
      "Check git status and recent changes",
      "Find potential bugs in the latest diff",
    ];
    const previewLines = screenPreview
      ? screenPreview.split("\n").filter(l => l.trim().length > 0).slice(-28).join("\n")
      : "";
    return v_flex().flex_1().w_full().max_w(780).items_center().justify_center().py(32).gap(14)
      .when(Boolean(previewLines), el => el.child(
        v_flex().w_full().p(12).gap(6).rounded(12).bg(t.surface).border(1).border_color(t.border)
          .child(h_flex().items_center().justify_between().text_size(11).text_color(t.dim)
            .child(h_flex().gap(6).items_center()
              .child(svg("mods/chat/terminal.svg").size(12))
              .child("Terminal output"))
            .child(h_flex().gap(8).items_center()
              .child(this.copyButton(t, "empty-term", previewLines, "Copy output"))
              .child(div().id("chat-open-term").text_color(t.accent).cursor_pointer()
                .on_click(() => run("layout.select", { stack: "work-mode", child: "main" }))
                .child("Open terminal"))))
          .child(div().w_full().text_size(12).text_color(t.muted)
            .child(TextView.html("empty-term-preview", preTextHtml(previewLines)).selectable(true).on_selection_change(s => this.trackSelection(s))))
      ))
      .child(div().size(38).rounded(12).bg(t.raised).border(1).border_color(t.border).flex().items_center().justify_center()
        .child(svg("mods/chat/chat.svg").size(18).text_color(t.muted)))
      .child(v_flex().items_center().gap(4)
        .child(div().text_size(16).font_semibold().text_color(t.foreground).child(ctx.spaceName))
        .child(div().text_size(12).text_color(t.dim).child(
          [formatPath(ctx.cwd), ctx.branch].filter(Boolean).join(" · ")
        )))
      .child(h_flex().mt(6).gap(8).flex_wrap().justify_center().max_w(640)
        .children(prompts.map((p, i) =>
          div().id(`starter-${i}`).px(12).py(7).rounded(10).cursor_pointer()
            .bg(t.surface).border(1).border_color(t.border)
            .text_size(12).text_color(t.muted)
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => this.sendCurrent(cx, p))
            .child(p)
        )));
  }

  renderAutocompletePopup(t) {
    const items = this.currentMenuItems();
    if (!this.trigger || !items.length) return null;
    const title = this.trigger.trigger === "@"
      ? "Files"
      : this.trigger.trigger === "$"
        ? "Skills"
        : "Commands";

    return v_flex().id("chat-trigger-menu").w_full().max_w(780).mb(6).p(6).gap(2)
      .rounded(12).bg(t.popover).border(1).border_color(t.border).shadow_md()
      .child(div().px(8).py(3).text_size(11).font_medium().text_color(t.dim).child(title))
      .child(v_flex().id("chat-trigger-list").max_h(210).overflow_y_scrollbar().track_scroll(this.menuScroll)
        .children(items.map((item, i) => {
          const selected = i === Math.min(this.menuIndex, items.length - 1);
          return h_flex().id(`trig-${i}`).px(8).py(6).gap(8).rounded(7).items_center().cursor_pointer()
            .when(selected, el => el.bg(t.selected))
            .hover(s => s.bg(t.hover))
            .on_click((_e, cx) => this.acceptMenuItem(item, cx))
            .child(div().flex_none().text_size(12.5).font_medium().text_color(t.foreground).child(item.label))
            .when(Boolean(item.description), el => el.child(
              div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(item.description)
            ));
        })));
  }

  composerModel(ctx, thread, termInfo) {
    const sync = this.termSync.get(ctx.terminalId);
    const provider = sync?.provider || detectTerminalProvider(termInfo);
    if (provider === "claude" || provider === "codex") {
      const model = sync?.transcript?.model;
      const info = findModelInfo(this.catalog, provider, model, { matchBackendId: true });
      return {
        info,
        label: sync?.transcript?.modelSelection || (model ? info?.model?.label || model : "Model not reported"),
        live: true,
      };
    }
    const info = findModelInfo(this.catalog, thread.provider, thread.model);
    return { info, label: info?.model?.label || thread.model || "Select model", live: false };
  }

  renderModelPicker(t, thread, live) {
    if (!this.pickerOpen) return null;
    const activeProv = this.catalog.providers.find(p => p.id === this.pickerProvider) ?? this.catalog.providers[0];
    const query = this.pickerFilter.trim().toLowerCase();
    const models = (activeProv?.models ?? []).filter(m =>
      !query || m.id.toLowerCase().includes(query) || m.label.toLowerCase().includes(query) || m.description.toLowerCase().includes(query)
    );
    const currentModelInfo = findModelInfo(this.catalog, thread.provider, thread.model);
    const efforts = currentModelInfo?.model?.efforts?.length ? currentModelInfo.model.efforts : DEFAULT_EFFORTS;
    const exactTyped = query && !models.some(m => m.id.toLowerCase() === query);

    return v_flex().id("chat-model-picker").w_full().max_w(780).mb(8).p(10).gap(10)
      .rounded(14).bg(t.popover).border(1).border_color(t.border).shadow_md()
      .when(live, el => el.child(div().text_size(11.5).text_color(t.dim)
        .child("For the next launch from Chat. To change the running model, use /model in Terminal.")))
      // Provider tabs + close
      .child(h_flex().gap(6).items_center()
        .children(this.catalog.providers.map(p => {
          const active = p.id === activeProv?.id;
          const count = p.models?.length ?? 0;
          return h_flex().id(`pick-prov-${p.id}`).h(28).px(10).gap(6).items_center().rounded(8).cursor_pointer()
            .text_size(12)
            .when(active, el => el.bg(t.selected).text_color(t.foreground).font_medium())
            .when(!active, el => el.text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
            .on_click((_e, cx) => {
              this.pickerProvider = p.id;
              cx.notify();
            })
            .child(providerIcon(p, 14, active ? t.foreground : t.muted))
            .child(p.name)
            .when(count > 0, el => el.child(div().text_size(10.5).text_color(t.dim).child(String(count))))
            .when(!p.installed, el => el.child(div().text_size(10.5).text_color(t.blocked).child("(not installed)")));
        }))
        .child(div().flex_1())
        .child(div().id("pick-close").p(4).rounded(5).text_color(t.dim).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.pickerOpen = false; cx.notify(); })
          .child(svg("mods/workspace-chrome/x.svg").size(12))))
      // Search input
      .child(div().h(30).px(10).rounded(8).bg(t.surface).border(1).border_color(t.input).flex().items_center().text_size(12.5)
        .child(Input.new(this.pickerInput).w_full()))
      // Two columns: models list (left) + reasoning effort column (right, like t3code's ModelPickerContent)
      .child(h_flex().gap(10).items_start()
        .child(div().relative().flex_1().min_w(0).max_h(280)
          .child(v_flex().id("pick-models-list").w_full().max_h(280).min_h(0).pr(10).gap(2).overflow_y_scroll().track_scroll(this.pickerScroll)
            .when(Boolean(exactTyped), el => el.child(
              h_flex().id("pick-custom-model").flex_none().px(8).py(6).gap(8).rounded(7).items_center().cursor_pointer()
                .hover(s => s.bg(t.hover))
                .on_click((_e, cx) => {
                  this.selectModel(activeProv.id, this.pickerFilter.trim(), thread.effort, cx);
                  this.pickerOpen = false;
                })
                .child(div().text_size(12.5).font_medium().text_color(t.accent).child(`Use "${this.pickerFilter.trim()}"`))
            ))
            .children(models.map(m => {
              const active = thread.provider === activeProv.id && thread.model === m.id;
              return h_flex().id(`pick-m-${activeProv.id}-${m.id}`).flex_none().px(8).py(6).gap(8).rounded(7).items_center().cursor_pointer()
                .when(active, el => el.bg(t.selected))
                .hover(s => s.bg(t.hover))
                .on_click((_e, cx) => {
                  const nextEffort = m.efforts?.includes(thread.effort) ? thread.effort : (m.defaultEffort || "high");
                  this.selectModel(activeProv.id, m.id, nextEffort, cx);
                  this.pickerOpen = false;
                })
                .child(v_flex().flex_1().min_w(0).gap(1)
                  .child(div().truncate().text_size(12.5).font_medium().text_color(t.foreground).child(m.label))
                  .when(Boolean(m.description), el => el.child(
                    div().truncate().text_size(11).text_color(t.dim).child(m.description)
                  )))
                .when(active, el => el.child(svg("mods/chat/check.svg").size(13).text_color(t.accent)));
            })))
          .child(Scrollbar.vertical("pick-models-list").viewport_from_layout().absolute().top(0).bottom(0).right(0).w(6)))
        .child(v_flex().w(124).flex_none().pl(10).border_l(1).border_color(t.border).gap(3)
          .child(div().px(6).pb(3).text_size(11).font_medium().text_color(t.dim).child("Effort"))
          .children(efforts.map(eff => {
            const active = (thread.effort || "high") === eff;
            return h_flex().id(`pick-eff-${eff}`).px(8).py(5).rounded(7).items_center().justify_between().cursor_pointer()
              .text_size(12)
              .when(active, el => el.bg(t.selected).text_color(t.foreground).font_medium())
              .when(!active, el => el.text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
              .on_click((_e, cx) => this.selectModel(thread.provider, thread.model, eff, cx))
              .child(formatEffort(eff))
              .when(active, el => el.child(svg("mods/chat/check.svg").size(12).text_color(t.accent)));
          }))));
  }

  composerPermission(ctx, thread, termInfo) {
    const sync = this.termSync.get(ctx.terminalId);
    const provider = sync?.provider || detectTerminalProvider(termInfo);
    const live = provider === "claude" || provider === "codex";
    const reported = live ? sync?.transcript?.permissionMode : null;
    const launchMode = live && !reported ? terminalLaunchPermissionMode(termInfo, provider) : null;
    const id = live ? (reported || launchMode) : thread.permissionMode;
    const info = PERMISSION_MODES.find(m => m.id === id) ?? (!live ? PERMISSION_MODES[0] : null);
    const otherLabels = { auto: "Auto", dontAsk: "Don't ask", readOnly: "Read-only", custom: "Custom permissions" };
    const label = info?.label || otherLabels[id] || "Permissions not reported";
    const source = reported ? "Terminal permission mode" : launchMode ? "Terminal launch mode" : "Terminal permissions";
    return {
      live,
      label,
      danger: id === "bypassPermissions",
      tooltip: live ? `${source}: ${label} · Configure next Chat launch` : `Permission mode: ${label} — ${info.description}`,
    };
  }

  renderModePicker(t, thread, live) {
    return div().id("chat-mode-popover").w_full().max_w(780).mb(8)
      .child(v_flex().w(310).p(8).gap(2).rounded(12).bg(t.popover).border(1).border_color(t.border).shadow_md()
        .child(div().px(8).py(4).text_size(11).font_medium().text_color(t.dim).child(live ? "Permission mode for next Chat launch" : "Permission mode"))
        .when(live, el => el.child(div().px(8).pb(4).text_size(11).text_color(t.dim)
          .child("To change the running session’s permissions, use Terminal.")))
        .children(PERMISSION_MODES.map(m => {
          const active = thread.permissionMode === m.id;
          const danger = m.id === "bypassPermissions";
          return h_flex().id(`chat-mode-${m.id}`).px(8).py(6).gap(8).rounded(7).items_center().cursor_pointer()
            .when(active, el => el.bg(t.selected))
            .hover(s => s.bg(t.hover))
            .on_click((_e, cx) => this.selectPermissionMode(m.id, cx))
            .child(svg(danger ? "mods/chat/alert-circle.svg" : "mods/chat/sliders.svg").size(13).flex_none()
              .text_color(danger ? t.blocked : active ? t.accent : t.dim))
            .child(v_flex().flex_1().min_w(0).gap(1)
              .child(div().text_size(12.5).font_medium().text_color(danger ? t.blocked : t.foreground).child(m.label))
              .child(div().text_size(11).text_color(t.dim).child(m.description)))
            .when(active, el => el.child(svg("mods/chat/check.svg").size(13).text_color(danger ? t.blocked : t.accent)));
        })));
  }

  renderQueueStrip(t, ctx) {
    const queue = this.scopeQueue(ctx.scopeKey);
    if (!queue.length) return null;
    return v_flex().id("chat-queue-strip").w_full().max_w(780).mb(6).gap(4)
      .children(queue.map(item => {
        const preview = item.text || `${item.attachments.length} attachment(s)`;
        return h_flex().id(`chat-queue-item-${item.id}`).w_full().px(10).py(6).gap(8).items_center()
          .rounded(10).bg(t.surface).border(1).border_color(t.border)
          .child(div().flex_none().px(6).py(1).rounded(4).bg(alpha(t.working, "22"))
            .text_size(10.5).font_medium().text_color(t.working).child("Queued"))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(preview))
          .child(h_flex().id(`chat-queue-now-${item.id}`).h(22).px(8).flex_none().items_center().rounded(6)
            .bg(t.raised).border(1).border_color(t.input).text_size(11).font_medium().text_color(t.foreground)
            .cursor_pointer().hover(s => s.bg(t.selected))
            .tooltip("跳过排队，立即发送给当前 Agent")
            .on_click((_e, cx) => this.sendQueuedNow(ctx.scopeKey, item.id, cx))
            .child("立即发送"))
          .child(div().id(`chat-queue-del-${item.id}`).p(3).rounded(5).flex_none().text_color(t.dim)
            .cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip("移除排队消息")
            .on_click((_e, cx) => this.removeQueued(ctx.scopeKey, item.id, cx))
            .child(svg("mods/workspace-chrome/x.svg").size(11)));
      }));
  }

  renderComposer(t, ctx, thread, model, permission, running) {
    const atts = this.attachments.map(normalizeAttachment).filter(Boolean);
    const canSend = Boolean(this.draft.trim() || atts.length);
    const effortLabel = model.live ? "" : formatEffort(thread.effort);
    const dangerMode = permission.danger;
    const queueStrip = this.renderQueueStrip(t, ctx);

    return v_flex().id("chat-composer-wrap").w_full().px(20).pt(8).pb(16).flex_none().items_center()
      .when(Boolean(this.trigger && this.currentMenuItems().length > 0), el => el.child(this.renderAutocompletePopup(t)))
      .when(this.pickerOpen, el => el.child(this.renderModelPicker(t, thread, model.live)))
      .when(this.modeOpen, el => el.child(this.renderModePicker(t, thread, permission.live)))
      .when(queueStrip !== null, el => el.child(queueStrip))
      // Composer card matching t3code
      .child(v_flex().id("chat-composer-card").w_full().max_w(780).px(14).pt(12).pb(10).gap(8)
        .rounded(16).bg(t.surface).border(1)
        .border_color(this.inputFocused ? t.input : t.border)
        .on_drop((e, cx) => {
          const paths = Array.isArray(e?.paths) ? e.paths : [];
          if (!paths.length) return;
          cx.stop_propagation();
          this.addAttachmentPaths(paths, cx);
        })
        // Attachment preview strip: square image thumbnails with floating top-right X (t3code style) + file chips
        .when(atts.length > 0, el => el.child(
          h_flex().gap(8).flex_wrap().items_center().children(atts.map((att, i) => {
            const preview = this.resolvePreview(att);
            if (att.isImage && preview) {
              return div().id(`att-img-${i}`).relative().size(64).rounded(10).overflow_hidden()
                .bg(t.background).border(1).border_color(t.border)
                .flex().items_center().justify_center()
                .tooltip(att.name)
                .child(image(preview).size(64))
                .child(div().id(`att-x-${i}`).absolute().top(4).right(4).size(20).rounded(6)
                  .bg("#000000b3").border(1).border_color("#ffffff33").text_color("#ffffff")
                  .flex().items_center().justify_center().cursor_pointer()
                  .hover(s => s.bg("#000000e6"))
                  .tooltip("Remove")
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.attachments = this.attachments.filter((_, idx) => idx !== i);
                    cx.notify();
                  })
                  .child(svg("mods/workspace-chrome/x.svg").size(11)));
            }
            return h_flex().id(`att-${i}`).h(26).px(8).gap(6).items_center().rounded(8)
              .bg(t.raised).border(1).border_color(t.border).text_size(11.5).text_color(t.foreground)
              .child(svg("mods/chat/paperclip.svg").size(11).text_color(t.dim))
              .child(div().max_w(180).truncate().child(att.name))
              .child(div().id(`att-x-${i}`).text_color(t.dim).cursor_pointer().hover(s => s.text_color(t.foreground))
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  this.attachments = this.attachments.filter((_, idx) => idx !== i);
                  cx.notify();
                })
                .child(svg("mods/workspace-chrome/x.svg").size(11)));
          }))
        ))
        // Multi-line auto-growing textarea
        .child(div().w_full().text_size(13.5).text_color(t.foreground)
          .child(Textarea.new(this.input).w_full()))
        // Bottom controls strip (paperclip + permission mode left; model + effort pill + send/stop button right)
        .child(h_flex().items_center().justify_between().gap(8).pt(2)
          .child(h_flex().gap(6).items_center()
            .child(div().id("chat-attach-btn").size(28).flex().items_center().justify_center().rounded(7).cursor_pointer()
              .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Attach images or files (or paste / drop)")
              .on_click((_e, cx) => this.attachFiles(cx))
              .child(svg("mods/chat/paperclip.svg").size(15)))
            .child(h_flex().id("chat-mode-pill").h(28).px(9).gap(5).items_center().rounded(8).cursor_pointer()
              .text_size(12)
              .when(this.modeOpen, el => el.bg(t.selected).text_color(dangerMode ? t.blocked : t.foreground))
              .when(!this.modeOpen && dangerMode, el => el.bg(alpha(t.blocked, "18")).text_color(t.blocked).hover(s => s.bg(alpha(t.blocked, "28"))))
              .when(!this.modeOpen && !dangerMode, el => el.text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
              .tooltip(permission.tooltip)
              .on_click((_e, cx) => {
                this.modeOpen = !this.modeOpen;
                this.pickerOpen = false;
                this.historyOpen = false;
                cx.notify();
              })
              .child(svg(dangerMode ? "mods/chat/alert-circle.svg" : "mods/chat/sliders.svg").size(12))
              .child(div().font_medium().child(permission.label))
              .child(svg("mods/workspace-chrome/chevron-down.svg").size(11).text_color(dangerMode ? t.blocked : t.dim))))
          .child(h_flex().gap(8).items_center()
            // Model + Effort selector pill (matches Image #1 `DeepSeek-Flash High`)
            .child(h_flex().id("chat-model-pill").h(28).px(10).gap(6).items_center().rounded(8).cursor_pointer()
              .text_size(12.5)
              .when(this.pickerOpen, el => el.bg(t.selected))
              .hover(s => s.bg(t.hover))
              .tooltip(model.live ? `Terminal model: ${model.label} · Configure next Chat launch` : "Choose provider, model & reasoning effort")
              .on_click((_e, cx) => {
                this.pickerOpen = !this.pickerOpen;
                this.historyOpen = false;
                this.modeOpen = false;
                this.pickerProvider = thread.provider || this.prefs.provider;
                if (this.pickerOpen) {
                  const ctx = this.currentContext();
                  this.loadCatalog(cx, ctx.machine, ctx.cwd, true);
                  this.pickerInput.focus();
                }
                cx.notify();
              })
              .child(providerIcon(model.info?.provider, 15, t.muted))
              .child(div().max_w(220).truncate().font_medium().text_color(t.foreground).child(model.label))
              .when(Boolean(effortLabel), el => el.child(div().text_color(t.muted).child(effortLabel))))
            // While running with input: offer 立即发送 + Queued alongside Stop (Persona parity).
            .when(running && canSend, el => el
              .child(h_flex().id("chat-send-now-btn").h(28).px(10).flex_none().items_center().justify_center().rounded(8)
                .bg(t.raised).border(1).border_color(t.input)
                .text_size(12).font_medium().text_color(t.foreground)
                .cursor_pointer().hover(s => s.bg(t.selected))
                .tooltip("立即发送到当前运行中的 Agent")
                .on_click((_e, cx) => this.sendCurrent(cx, null, { immediate: true }))
                .child("立即发送"))
              .child(h_flex().id("chat-queue-btn").h(28).px(10).flex_none().items_center().justify_center().rounded(8)
                .bg(t.solid).text_size(12).font_medium().text_color(t.solid_foreground)
                .cursor_pointer().hover(s => s.opacity(0.9))
                .tooltip("加入队列，本轮结束后自动发送 (Enter)")
                .on_click((_e, cx) => this.sendCurrent(cx))
                .child("Queued")))
            // Circular send / stop button (matches Image #1)
            .child(div().id("chat-send-btn").size(30).rounded_full().flex().items_center().justify_center()
              .when(running, el => el.bg(canSend ? t.raised : t.solid)
                .when(canSend, b => b.border(1).border_color(t.input).text_color(t.foreground))
                .when(!canSend, b => b.text_color(t.solid_foreground))
                .cursor_pointer()
                .tooltip("Stop response (Esc)")
                .on_click((_e, cx) => this.stopThread(thread.id, cx))
                .child(svg("mods/chat/stop.svg").size(12)))
              .when(!running && canSend, el => el.bg(t.solid).text_color(t.solid_foreground).cursor_pointer()
                .tooltip("Send message (Enter)")
                .on_click((_e, cx) => this.sendCurrent(cx))
                .child(svg("mods/chat/arrow-up.svg").size(15)))
              .when(!running && !canSend, el => el.bg(t.raised).text_color(t.dim)
                .child(svg("mods/chat/arrow-up.svg").size(15)))))));
  }

  activeExternalAgent(ctx = null) {
    const ext = shared("chat.externalAgent");
    if (!ext || typeof ext !== "object" || !ext.key || !ext.sessionId) {
      this.lastExternalKey = null;
      this.externalScopeAnchor = null;
      return null;
    }
    if (this.lastExternalKey !== ext.key) {
      this.lastExternalKey = ext.key;
      this.externalScopeAnchor = ctx?.scopeKey ?? null;
      this.timeline = { following: true, lastOffset: null };
      this.shouldScrollBottom = true;
    } else if (ctx && this.externalScopeAnchor && ctx.scopeKey !== this.externalScopeAnchor) {
      // User switched to a different hc tab/space: exit external preview.
      this.lastExternalKey = null;
      this.externalScopeAnchor = null;
      setShared("chat.externalAgent", null);
      return null;
    }
    return ext;
  }

  pollExternalAgent(cx, ext, force = false) {
    if (!ext?.key || !ext?.pid) return;
    let sync = this.externalSync.get(ext.key);
    if (!sync) {
      sync = {
        provider: ext.provider || "claude",
        filePath: ext.transcriptPath || "",
        byteOffset: 0,
        transcript: null,
        inFlight: false,
        lastPollAt: 0,
        hasLoaded: false,
        loadFailed: false,
      };
      this.externalSync.set(ext.key, sync);
    }
    if (sync.inFlight) return;
    const now = Date.now();
    const minInterval = ext.status === "working" ? 900 : 2000;
    if (!force && sync.hasLoaded && now - sync.lastPollAt < minInterval) return;

    sync.inFlight = true;
    sync.lastPollAt = now;
    const machine = ext.machine ?? null;
    const cwd = ext.cwd ?? "";
    const providerHint = ext.provider || "claude";

    cx.spawn(async cx => {
      let changed = false;
      try {
        const r = await exec(
          "sh",
          ["-c", SESSION_POLL_SCRIPT, "chat-sync", String(ext.pid), cwd, sync.filePath, String(sync.byteOffset), providerHint],
          { on: machine, timeout: 8000 },
        );
        if (r.code !== 0) {
          sync.loadFailed = true;
          changed = true;
          return;
        }
        const out = r.stdout ?? "";
        const nl = out.indexOf("\n");
        const header = (nl >= 0 ? out.slice(0, nl) : out).trim();
        const body = nl >= 0 ? out.slice(nl + 1) : "";
        const [kind, provider, _sid, sizeStr, filePath] = header.split("\t");
        if (kind === "FULL" || kind === "DELTA") {
          const prov = provider || providerHint;
          sync.provider = prov;
          if (kind === "FULL" || !sync.transcript || sync.filePath !== filePath) {
            sync.transcript = createTranscriptState(prov);
          }
          sync.filePath = filePath;
          sync.byteOffset = Number(sizeStr) || 0;
          const chunk = (sync.transcript.pendingLine ?? "") + body;
          const newline = chunk.lastIndexOf("\n");
          sync.transcript.pendingLine = chunk.slice(newline + 1);
          const complete = chunk.slice(0, newline + 1);
          const parsedChanged = prov === "codex"
            ? appendCodexTranscriptLines(sync.transcript, complete)
            : appendClaudeTranscriptLines(sync.transcript, complete);
          if (parsedChanged || kind === "FULL") {
            changed = true;
            if (this.lastExternalKey === ext.key) this.shouldScrollBottom = true;
          }
          sync.hasLoaded = true;
          sync.loadFailed = false;
        } else if (kind === "UNCHANGED" || kind === "WAITING" || kind === "NONE") {
          if (!sync.hasLoaded) {
            sync.hasLoaded = true;
            changed = true;
          }
          sync.loadFailed = false;
        } else {
          sync.loadFailed = true;
          changed = true;
        }
      } catch {
        sync.loadFailed = true;
        changed = true;
      } finally {
        sync.inFlight = false;
        if (changed) cx.notify();
      }
    });
  }

  openExternalTakeover(ext) {
    if (!ext || typeof openOverlay !== "function") return;
    openOverlay({
      mod: "sheet-side",
      kind: "dialog",
      width: 460,
      height: 290,
      props: { dialog: "takeover", agent: ext },
    });
  }

  externalModelLabel(ext, sync) {
    const live = sync?.transcript?.modelSelection || sync?.transcript?.model;
    if (live) return live;
    const flags = Array.isArray(ext?.flags) ? ext.flags : [];
    for (let i = 0; i < flags.length; i++) {
      if ((flags[i] === "--model" || flags[i] === "-m") && flags[i + 1]) return flags[i + 1];
    }
    return ext?.provider === "codex" ? "Codex" : "Claude Code";
  }

  formatExternalPath(cwd, machine) {
    if (!cwd) return "";
    const norm = cwd.replace(/\\/g, "/");
    const baseHome = machine
      ? shared("machines.homes")?.[machine]
      : (typeof home === "function" ? home() : "");
    const h = (baseHome ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (h && norm === h) return "~";
    if (h && norm.startsWith(h + "/")) return "~" + norm.slice(h.length);
    return norm;
  }

  renderExternalHeader(t, ext, sync, cx) {
    const machineLabel = ext.machine ?? "This computer";
    const pathText = this.formatExternalPath(ext.cwd, ext.machine);
    const status = ext.status === "working"
      ? { kind: "working", label: "Working" }
      : ext.status === "blocked"
        ? { kind: "blocked", label: "Needs you" }
        : null;
    return h_flex().id("chat-external-header").h(36).px(16).gap(8).flex_none().items_center()
      .border_b(1).border_color(t.border)
      .child(h_flex().flex_1().min_w(0).gap(6).items_center().text_size(12.5)
        .child(providerIcon(ext.provider, 14, t.muted))
        .child(div().flex_none().font_medium().text_color(t.muted).child(machineLabel))
        .child(div().flex_none().text_color(t.dim).child("/"))
        .child(div().min_w(0).truncate().font_medium().text_color(t.foreground).child(ext.title || "外部终端会话"))
        .when(Boolean(pathText), el => el.child(
          div().flex_none().ml(4).px(6).h(19).flex().items_center().rounded(5)
            .bg(t.raised).text_size(11).text_color(t.dim).child(pathText),
        )))
      .child(h_flex().gap(6).flex_none().items_center()
        .when(status !== null, el => el.child(this.renderStatusPill(t, status)))
        .child(div().id("chat-external-refresh").size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
          .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip("刷新会话内容")
          .on_click((_e, cx) => this.pollExternalAgent(cx, ext, true))
          .child(svg("mods/chat/refresh.svg").size(13))));
  }

  renderExternalTakeoverFooter(t, ext, sync) {
    const providerLabel = ext.provider === "codex" ? "Codex" : "Claude Code";
    const machineLabel = ext.machine ?? "This computer";
    const pathText = this.formatExternalPath(ext.cwd, ext.machine);
    const modelLabel = this.externalModelLabel(ext, sync);
    const inTerminalText = `在外部终端中的 ${providerLabel}`;

    return v_flex().id("chat-external-footer").w_full().px(20).pt(8).pb(16).flex_none().items_center().gap(6)
      // Persona-style takeover action bar directly above the muted composer
      .child(h_flex().id("chat-external-takeover-bar").w_full().max_w(780).px(4).items_center().justify_between().gap(10)
        .child(h_flex().gap(6).items_center().text_size(12.5).text_color(t.muted)
          .child(div().child(inTerminalText))
          .child(div().text_color(t.dim).child(`· ${machineLabel}`)))
        .child(h_flex().id("chat-external-takeover").h(28).px(14).items_center().justify_center().rounded(8)
          .bg(t.raised).border(1).border_color(t.input)
          .text_size(12.5).font_medium().text_color(t.foreground)
          .cursor_pointer().hover(s => s.bg(t.selected))
          .tooltip("安全停止原终端进程并在 Herdr 中继续此会话")
          .on_click(() => this.openExternalTakeover(ext))
          .child("接管")))
      // Muted read-only composer preview matching Persona's bottom box
      .child(v_flex().id("chat-external-composer").w_full().max_w(780).px(14).pt(12).pb(10).gap(10)
        .rounded(14).bg(t.surface).border(1).border_color(t.border).cursor_pointer()
        .hover(s => s.border_color(t.input))
        .on_click(() => this.openExternalTakeover(ext))
        .child(div().text_size(13.5).text_color(t.dim).child("接管后即可在此继续对话…"))
        .child(h_flex().items_center().justify_between().gap(8)
          .child(div().text_size(11.5).text_color(t.dim).truncate().child(`${pathText} · PID ${ext.pid}`))
          .child(h_flex().gap(8).items_center()
            .child(h_flex().gap(6).items_center().text_size(12).text_color(t.muted)
              .child(providerIcon(ext.provider, 14, t.muted))
              .child(div().max_w(220).truncate().child(modelLabel)))
            .child(div().size(28).rounded_full().flex().items_center().justify_center()
              .bg(t.raised).text_color(t.dim)
              .child(svg("mods/chat/arrow-up.svg").size(14))))))
      .child(h_flex().w_full().max_w(780).px(4).gap(8).items_center().text_size(11).text_color(t.dim)
        .child(div().truncate().child(pathText || ext.cwd))
        .child(div().child("·"))
        .child(div().child(inTerminalText)));
  }

  renderExternalView(t, ext, cx) {
    if (!checking()) {
      this.pollExternalAgent(cx, ext, false);
    }
    const sync = this.externalSync.get(ext.key) ?? null;
    const messages = sync?.transcript?.messages ?? [];
    const loading = !sync?.hasLoaded && messages.length === 0
      ? (sync?.loadFailed ? "retrying" : "loading")
      : null;
    const previewThread = {
      id: `ext-${ext.key}`,
      provider: ext.provider || "claude",
      title: ext.title,
    };

    const content = this.timelineScroll.content_size();
    const viewport = this.timelineScroll.viewport_size();
    const step = timelineScrollStep(this.timeline, {
      force: this.shouldScrollBottom,
      measurable: content.height > 0 && viewport.height > 0,
      offset: this.timelineScroll.offset().y,
      contentHeight: content.height,
      viewportHeight: viewport.height,
    });
    this.timeline = { following: step.following, lastOffset: step.lastOffset };
    this.shouldScrollBottom = false;
    if (step.follow && messages.length > 0) {
      this.timelineScroll.scroll_to_item(messages.length - 1);
    }

    const startLabel = `在 ${this.formatExternalPath(ext.cwd, ext.machine) || ext.cwd} 开始`;

    return v_flex().id("chat-root").size_full().bg(t.background).text_color(t.foreground)
      .track_focus(this.handle)
      .child(this.renderExternalHeader(t, ext, sync, cx))
      .child(div().relative().flex_1().min_h(0).w_full()
        .child(v_flex().id("chat-timeline").size_full().px(20).py(12).items_center()
          .overflow_y_scroll().track_scroll(this.timelineScroll)
          .when(Boolean(loading), el => el.child(this.renderTerminalLoading(t, loading)))
          .when(!loading && messages.length === 0, el => el.child(
            v_flex().flex_1().w_full().max_w(780).items_center().justify_center().py(32).gap(8)
              .child(providerIcon(ext.provider, 24, t.muted))
              .child(div().text_size(13).text_color(t.muted).child("该外部终端会话暂无可展示的对话记录"))
              .child(div().text_size(12).text_color(t.dim).child("点击下方「接管」可在 Herdr 中直接打开并继续对话")),
          ))
          .when(messages.length > 0, el => el
            .child(div().w_full().max_w(780).pb(8).text_center().text_size(11.5).text_color(t.dim).child(startLabel))
            .children(
              messages.map((msg, idx) =>
                div().id(`row-${msg.id}`).w_full().max_w(780)
                  .child(this.renderMessage(t, msg, previewThread, messages, idx, true)),
              ),
            )))
        .child(Scrollbar.vertical("chat-timeline").viewport_from_layout().absolute().top(0).bottom(0).right(2).w(8)))
      .child(this.renderExternalTakeoverFooter(t, ext, sync));
  }

  render(cx) {
    const t = theme();
    const ctx = this.currentContext();
    const ext = this.activeExternalAgent(ctx);
    if (ext) {
      return this.renderExternalView(t, ext, cx);
    }
    this.syncScope(ctx);
    const termInfo = this.getTerminalInfo(ctx.terminalId);
    if (!checking()) {
      const signal = `${ctx.terminalId ?? ""}:${termInfo?.status ?? ""}:${termInfo?.turn ?? ""}:${termInfo?.program?.key ?? ""}:${termInfo?.foreground?.pid ?? ""}`;
      if (signal !== this.lastTermSignal) {
        this.lastTermSignal = signal;
        this.pollTerminal(cx, ctx, true, termInfo);
      }
      // Fetch the transcript before starting model and completion discovery.
      if (this.terminalLoadingState(ctx, termInfo) !== "loading") {
        this.loadCatalog(cx, ctx.machine, ctx.cwd);
        this.ensureWorkspaceIndex(cx, ctx);
      }
    }

    const thread = this.activeThread(ctx);
    const allScopeThreads = this.scopeThreads(ctx.scopeKey);
    const sync = ctx.terminalId ? this.termSync.get(ctx.terminalId) : null;
    const messages = this.displayedMessages(ctx, thread, termInfo);
    const loading = messages.length === 0 && this.terminalLoadingState(ctx, termInfo);
    const status = this.liveStatus(ctx, termInfo);
    const running = this.activeStreams.has(thread.id) || this.isTerminalBusy(ctx.terminalId, termInfo);
    if (!checking() && !running && this.scopeQueue(ctx.scopeKey).length > 0) {
      this.flushQueued(cx, ctx, termInfo);
    }
    const model = this.composerModel(ctx, thread, termInfo);
    const permission = this.composerPermission(ctx, thread, termInfo);

    // Follow the newest message while the reader is at the end; keep their
    // place when they scrolled up, including across Terminal and back.
    const content = this.timelineScroll.content_size();
    const viewport = this.timelineScroll.viewport_size();
    const step = timelineScrollStep(this.timeline, {
      force: this.shouldScrollBottom,
      measurable: content.height > 0 && viewport.height > 0,
      offset: this.timelineScroll.offset().y,
      contentHeight: content.height,
      viewportHeight: viewport.height,
    });
    this.timeline = { following: step.following, lastOffset: step.lastOffset };
    this.shouldScrollBottom = false;
    if (step.follow && messages.length > 0) {
      this.timelineScroll.scroll_to_item(messages.length - 1);
    }

    const headerPopover = this.renderHeaderPopovers(t, ctx, thread, allScopeThreads);
    const banner = this.renderBannerLane(t, thread, model.info?.provider);

    return v_flex().id("chat-root").size_full().bg(t.background).text_color(t.foreground)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKeyDown(e, cx))
      .on_drop((e, cx) => {
        const paths = Array.isArray(e?.paths) ? e.paths : [];
        if (paths.length) this.addAttachmentPaths(paths, cx);
      })
      .child(this.renderHeader(t, ctx, thread, allScopeThreads, messages.length > 0, loading, status, cx))
      .when(headerPopover !== null, el => el.child(headerPopover))
      .when(banner !== null, el => el.child(banner))
      // Scrollable timeline
      .child(div().relative().flex_1().min_h(0).w_full()
        .child(v_flex().id("chat-timeline").size_full().px(20).py(12).items_center()
          .overflow_y_scroll().track_scroll(this.timelineScroll)
          .when(Boolean(loading), el => el.child(this.renderTerminalLoading(t, loading)))
          .when(messages.length === 0 && !loading, el => el.child(this.renderEmptyState(t, ctx, thread, sync?.screenPreview || "")))
          .when(messages.length > 0, el => el.children(
            messages.map((msg, idx) =>
              div().id(`row-${msg.id}`).w_full().max_w(780)
                .child(this.renderMessage(t, msg, thread, messages, idx, running))
            )
          )))
        .child(Scrollbar.vertical("chat-timeline").viewport_from_layout().absolute().top(0).bottom(0).right(2).w(8)))
      // Bottom composer
      .child(this.renderComposer(t, ctx, thread, model, permission, running));
  }
}
