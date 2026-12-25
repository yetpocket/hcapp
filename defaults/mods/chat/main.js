// t3code-inspired Chat view for Herdr: streams Claude Code and Codex turns
// with @ files, $ skills, / commands, attachments, model/effort picker,
// collapsible work log (thinking + tool calls), and thread persistence.

import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, TextareaState, Textarea, TextView, ScrollHandle, Scrollbar } from "gpui-base";
import {
  spaces, panes, agents, terminals, focused, home, appHome, checking, theme, settings, window, layout, run, exec,
  shared, setShared, openOverlay,
  readTextFile, writeTextFile, knownAgents, pickFiles, pasteClipboard, stageImage,
  streamStart, streamNext, streamStop, hc,
  nextCommand, notify,
} from "herdr";
import {
  DEFAULT_EFFORTS, PERMISSION_MODES, formatEffort, stripAnsi, isImagePath,
  parseCodexToml, buildCatalog, findModelInfo, usageContextTokens,
  createTurnState, applyStreamLine, applyCodexAppServerNotification, classifyProviderError, cleanProviderError,
  formatRetryStatus,
} from "./providers.js";
import {
  BRIDGE_SCRIPT, bridgeArgv, bridgeArgs, loginShellArgv, encodeUtf8Hex, TAIL_SCRIPT, RUNNER_SYNC_SCRIPT,
  REMOTE_APPEND_SCRIPT, REMOTE_RUNNER_SCRIPT, REMOTE_WAIT_SCRIPT, REMOTE_WRITE_CHARS,
  remotePaths, remoteLaunchCommand, shellQuote, utf8ByteLength,
} from "./bridge.js";
import {
  buildPromptFromBridge, buildTrustPrompt, writeFifoCommand, isFolderTrusted,
  recordFolderTrusted, promptDecision, answersForPrompt,
} from "./session.js";
import {
  BUILTIN_COMMANDS, detectTrigger, applyCompletion, filterItems,
  buildPromptHistoryStep, findTimelineMatches, proposedPlanTitle, collapsedPlanPreview,
  formatTokenCount, computeContextMeter,
} from "./commands.js";
import { timelineScrollStep } from "./scroll.js";
import {
  TIMELINE_MINIMAP_MIN_ITEMS, deriveMinimapItems, buildMinimapMarks,
  minimapBarWidth, estimateCurrentMinimapIndex, minimapPreviewOffsetPx,
} from "./minimap.js";
import {
  nextTtsRate, buildTtsInvocation, buildDictationInvocation,
  parseDictationEvent, appendTranscriptToDraft, formatVoiceElapsed,
} from "./voice.js";
import {
  extractMarkdownArtifacts, tableToCsv, tableToSvg, EXPORT_SVG_TO_PNG_SCRIPT,
} from "./artifacts.js";
import {
  makeId, loadPrefs, savePrefs, loadThreads, saveThreads,
  loadActiveMap, saveActiveMap, loadStash, saveStash,
  createThread, deriveThreadTitle, threadScopeKey,
} from "./storage.js";

function formatClock(ms) {
  const safe = typeof ms === "number" && Number.isFinite(ms) ? ms : Date.now();
  const d = new Date(safe);
  let h = d.getHours();
  const m = String(d.getMinutes()).padStart(2, "0");
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  return `${h}:${m} ${ampm}`;
}

const SESSION_ENDED_MESSAGE = "Chat session ended unexpectedly.";

function formatDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec >= 3600) {
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    return `${h}h ${m}m`;
  }
  const m = Math.floor(totalSec / 60);
  return `${m}m ${totalSec % 60}s`;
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

function findLayoutNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  if (Array.isArray(node.children)) {
    for (const c of node.children) {
      const hit = findLayoutNode(c, id);
      if (hit) return hit;
    }
  }
  return null;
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
    this.sessions = new Map(); // threadId -> structured provider bridge session
    this.transports = new Map(); // runner terminal address -> shared log transport
    this.freshRunnerThreads = new Set(); // threads whose runner was launched this app run
    this.reattachedRunners = new Set(); // `${threadId}:${addr}` -> already synced after restart/reload
    this.tabRunnerMeta = new Map(); // tabId -> runner terminal metadata (reused by new threads in the tab)
    for (const t of this.threads) {
      if (t && t.chatTerminal && (t.tabId || String(t.scopeKey || "").startsWith("tab:"))) {
        const tabId = t.tabId || String(t.scopeKey).slice(4);
        if (tabId && !this.tabRunnerMeta.has(tabId)) this.tabRunnerMeta.set(tabId, this.runnerMetaOf(t));
      }
    }
    this.remoteTmux = new Map(); // machine -> tmux available (cached)
    this.trustChecks = new Map(); // `${provider}:${machine}:${cwd}` -> { loading, trusted, path }
    this.lastLaunchId = null;
    this.lastFinishedThreadId = null;
    this.chatAgentsSig = "";
    this.carriedThreadId = null;
    this.trustPrompts = new Map(); // threadId -> trust folder prompt
    this.pendingTrustSends = new Map(); // threadId -> pending send waiting for trust
    this.trustSeq = 0;
    this.expandedWork = new Set(); // messageId -> expanded
    this.expandedSteps = new Set(); // `${messageId}:${idx}` -> expanded
    this.expandedPlans = new Set(); // messageId -> expanded
    this.copiedId = null;
    this.selectedText = "";

    this.draft = "";
    this.attachments = [];
    this.citations = []; // [{ id, label, text, kind: "quote" | "terminal" }]
    this.stashByScope = new Map(Object.entries(loadStash())); // scopeKey -> [{ id, text, attachments, at }]
    this.promptHistoryNav = { index: -1, savedDraft: "" };
    this.workingSinceByScope = new Map();
    this.previewCache = new Map(); // local or remote path -> staged relative preview | null
    this.lastScopeKey = null;
    this.draftsByScope = new Map(); // scopeKey -> { draft, attachments, citations }
    this.inputFocused = false;
    this.pickerOpen = false;
    this.pickerProvider = this.prefs.provider || "claude";
    this.pickerFilter = "";
    this.historyOpen = false;
    this.historyFilter = "";
    this.modeOpen = false;
    this.detailsOpen = false;
    this.stashOpen = false;
    this.renamingThread = false;

    // Find in thread
    this.findOpen = false;
    this.findQuery = "";
    this.findActiveIdx = 0;

    // Interactive agent prompt state (approvals, AskUserQuestion, ExitPlanMode, trust)
    this.promptCollapsed = false;
    this.promptSending = false;
    this.promptQuestionIndex = 0;
    this.promptAnswers = {}; // { [questionId]: { selectedIndices: number[], customText: string } }
    this.promptLastId = null;
    this.dismissedScreenError = null;
    this.secretValue = "";

    // Proposed plan save bar & image lightbox
    this.savingPlanFor = null; // messageId
    this.savePlanPath = "plan.md";
    this.lightboxImage = null; // { preview, name, path }

    this.trigger = null;
    this.menuIndex = 0;
    this.filesCache = new Map(); // cwd -> string[]
    this.skillsCache = new Map(); // cwd -> {id, label, description}[]
    this.commandsCache = new Map(); // cwd -> {id, label, description}[]
    this.gitRefsCache = new Map(); // key -> {id, label, description}[]
    this.gitStatusCache = new Map(); // key -> { loading, branch, files: string[] }
    this.loadingWorkspaceFor = null;
    // A request to show the newest message; `timeline` below keeps following it.
    this.shouldScrollBottom = false;
    this.pendingItemJump = false;
    this.pendingScrollOffset = null;
    this.restoringOffset = null;
    this.activeScrollKey = null;
    this.scrollByScope = new Map(); // scrollKey -> { following: boolean, offset: number }
    // Where the reader is in the timeline, and the offset last seen (see scroll.js).
    this.timeline = { following: true, lastOffset: null, expectBottom: false };
    // Right-gutter timeline minimap state (t3code TimelineMinimap parity).
    this.minimapHovered = false;
    this.minimapHoverIndex = null;
    this.minimapPinnedIndex = null;
    this.minimapPinnedOffset = null;

    // Voice dictation & Read Aloud (TTS) state.
    this.voiceActive = false;
    this.voiceReady = false;
    this.voiceStreamId = null;
    this.voiceStartedAt = 0;
    this.voicePartial = "";
    this.voiceLevels = [0.15, 0.22, 0.3, 0.24, 0.18, 0.28, 0.22, 0.16];
    this.voiceError = null;
    this.ttsStreamId = null;
    this.ttsMsgId = null;
    this.ttsText = "";
    this.ttsRate = 1;

    // Rich markdown artifact source views.
    this.artifactSourceView = new Set(); // key -> show raw source
    this.mermaidPngCache = new Map(); // key -> staged preview path

    this.input = TextareaState.new({
      placeholder: "Ask anything. @ files, $ skills, / commands, # git",
      value: "",
      rows: 2,
    });
    this.input.set_auto_grow(2, 8);
    this.input.set_soft_wrap(true);
    this.input.set_submit_on_enter(true);

    this.input.on("change", (_e, cx) => {
      this.draft = this.input.value();
      this.promptHistoryNav = { index: -1, savedDraft: "" };
      this.refreshTrigger();
      cx.notify();
    });
    this.input.on("paste_other", (_e, cx) => {
      this.pasteFromClipboard(cx);
    });
    this.input.on("submit", (e, cx) => {
      // Shift+Enter inserts a newline; the multi-line input still reports it as
      // a submit, so don't send the draft (or accept a menu item) for it.
      if (e?.shift) return;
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

    this.findInput = InputState.new({
      placeholder: "Find in thread…",
      value: "",
    });
    this.findInput.on("change", (_e, cx) => {
      this.findQuery = this.findInput.value();
      this.findActiveIdx = 0;
      this.focusActiveFindMatch(cx);
      cx.notify();
    });
    this.findInput.on("submit", (_e, cx) => {
      this.stepFindMatch(1, cx);
    });

    this.renameInput = InputState.new({
      placeholder: "Thread title…",
      value: "",
    });
    this.renameInput.on("submit", (_e, cx) => {
      this.commitThreadRename(cx);
    });
    this.renameInput.on("blur", (_e, cx) => {
      if (this.renamingThread) this.commitThreadRename(cx);
    });

    this.historyInput = InputState.new({
      placeholder: "Search threads…",
      value: "",
    });
    this.historyInput.on("change", (_e, cx) => {
      this.historyFilter = this.historyInput.value();
      cx.notify();
    });

    this.savePlanInput = InputState.new({
      placeholder: "plan.md",
      value: "plan.md",
    });
    this.savePlanInput.on("change", (_e, cx) => {
      this.savePlanPath = this.savePlanInput.value();
      cx.notify();
    });
    this.savePlanInput.on("submit", (_e, cx) => {
      this.commitSavePlan(cx);
    });

    this.secretInput = InputState.new({
      placeholder: "Enter password / secret…",
      value: "",
    });
    this.secretInput.set_masked?.(true);
    this.secretInput.on("change", (_e, cx) => {
      this.secretValue = this.secretInput.value();
      cx.notify();
    });
    this.secretInput.on("submit", (_e, cx) => {
      this.submitSecretPrompt(cx);
    });

    if (checking()) return;

    if (shared("chat.launch")) this.consumeChatLaunch(cx);
    if (shared("chat.focusAgent")) this.focusChatAgent(cx);
    if (shared("chat.closeAgent")) this.closeChatAgent(cx);
    if (shared("chat.pinAgent")) this.pinChatAgent(cx);
    this.reattachLiveRunners(cx);
    this.publishChatAgents(cx);

    // Listen for focus commands from pane.go / keybindings.
    cx.spawn(async cx => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "focus") {
          this.input.focus();
          cx.notify();
        } else if (cmd === "new") {
          this.startNewThread(cx);
        } else if (cmd === "find") {
          this.openFindBar(cx);
        } else if (cmd === "launch") {
          this.consumeChatLaunch(cx);
        } else if (cmd === "focusAgent") {
          this.focusChatAgent(cx);
        } else if (cmd === "closeAgent") {
          this.closeChatAgent(cx);
        } else if (cmd === "pinAgent") {
          this.pinChatAgent(cx);
        }
      }
    });

    // Shared-state bus poll so background close/pin/focus requests from the
    // sidebar, menu or picker apply promptly even when Chat is hidden behind Terminal.
    cx.timer.every(250, cx => {
      if (!window()?.visible) return;
      if (shared("chat.launch")) this.consumeChatLaunch(cx);
      if (shared("chat.focusAgent")) this.focusChatAgent(cx);
      if (shared("chat.closeAgent")) this.closeChatAgent(cx);
      if (shared("chat.pinAgent")) this.pinChatAgent(cx);
    });

    cx.timer.every(900, cx => {
      if (!window()?.visible) return;
      if (shared("chat.launch")) this.consumeChatLaunch(cx);
      if (shared("chat.focusAgent")) this.focusChatAgent(cx);
      if (shared("chat.closeAgent")) this.closeChatAgent(cx);
      if (shared("chat.pinAgent")) this.pinChatAgent(cx);
      this.checkTransports(cx);
      this.reattachLiveRunners(cx);
      this.publishChatAgents(cx);
      const ctx = this.currentContext();
      const thread = this.activeThread(ctx);
      // Keep the live elapsed working timer and voice recording clock ticking smoothly.
      if (this.isThreadRunning(thread) || this.voiceActive) {
        cx.notify();
      }
    });
  }

  async close() {
    for (const session of this.sessions.values()) {
      if (session.transport) continue;
      this.cleanupRemote(session.remote);
      if (session.streamId) {
        try { streamStop(session.streamId); } catch {}
      }
    }
    this.sessions.clear();
    for (const transport of [...this.transports.values()]) this.stopTransport(transport);
    this.transports.clear();
    if (this.voiceStreamId) {
      streamStop(this.voiceStreamId);
      this.voiceStreamId = null;
    }
    if (this.ttsStreamId) {
      streamStop(this.ttsStreamId);
      this.ttsStreamId = null;
    }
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
    const spaceId = activeSpace?.id ?? "__global__";
    const scopeKey = activeTab?.id ? `tab:${activeTab.id}` : `space:${spaceId}`;
    const cwd = focusedPane?.cwd || tabPane?.cwd || f?.cwd || activeSpace?.folder || home() || "";
    const machine = activeSpace?.machine ?? null;
    const terminalName = (activeTab?.named && activeTab.name)
      || (activeTab?.name && !/^\d+$/.test(activeTab.name) ? activeTab.name : null)
      || null;
    return {
      scopeKey,
      terminalId: null,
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
    if (this.lastScopeKey === ctx.scopeKey) {
      if (this.activeScrollKey === null) this.activeScrollKey = ctx.scopeKey;
      return;
    }
    if (this.lastScopeKey !== null) {
      this.saveScrollState();
      this.draftsByScope.set(this.lastScopeKey, {
        draft: this.draft,
        attachments: [...this.attachments],
        citations: [...(this.citations ?? [])],
      });
      const saved = this.draftsByScope.get(ctx.scopeKey);
      this.draft = saved?.draft ?? "";
      this.attachments = saved?.attachments ? [...saved.attachments] : [];
      this.citations = saved?.citations ? [...saved.citations] : [];
      this.promptHistoryNav = { index: -1, savedDraft: "" };
      this.trigger = null;
      this.menuIndex = 0;
      this.pickerOpen = false;
      this.historyOpen = false;
      this.modeOpen = false;
      this.detailsOpen = false;
      this.stashOpen = false;
      this.findOpen = false;
      this.renamingThread = false;
      this.savingPlanFor = null;
      this.lightboxImage = null;
      this.promptCollapsed = false;
      this.promptQuestionIndex = 0;
      this.promptAnswers = {};
      this.promptLastId = null;
      this.dismissedScreenError = null;
      this.restoreScrollState(ctx.scopeKey);
      this.minimapHovered = false;
      this.minimapHoverIndex = null;
      this.minimapPinnedIndex = null;
      this.minimapPinnedOffset = null;
      this.selectedText = "";
      try { this.input.set_value(this.draft); } catch {}
    }
    this.lastScopeKey = ctx.scopeKey;
    this.activeScrollKey = ctx.scopeKey;
  }

  activeThread(ctx) {
    let thread = this.findThread(ctx);
    if (!thread) {
      thread = createThread({
        scopeKey: ctx.scopeKey,
        terminalId: null,
        spaceId: ctx.spaceId,
        tabId: ctx.tabId,
        cwd: ctx.cwd,
        machine: ctx.machine,
        prefs: this.rawPrefs(),
      });
      this.applyTabRunnerMeta(thread);
      if (!thread.chatTerminal) this.discoverTabRunner(thread);
      this.threads.unshift(thread);
      this.activeMap[ctx.scopeKey] = thread.id;
      if (!checking()) {
        saveThreads(this.threads);
        saveActiveMap(this.activeMap);
      }
    }
    return thread;
  }

  // ---- Structured chat sessions ----

  sessionFor(thread) {
    return thread ? (this.sessions.get(thread.id) ?? null) : null;
  }

  activePrompt(thread) {
    if (!thread) return null;
    const session = this.sessionFor(thread);
    if (session?.prompt) return session.prompt;
    return this.trustPrompts.get(thread.id) ?? null;
  }

  isThreadRunning(thread) {
    if (!thread) return false;
    const session = this.sessionFor(thread);
    if (session?.running || session?.starting) return true;
    const last = thread.messages?.[thread.messages.length - 1];
    return Boolean(last && last.role === "assistant" && last.streaming);
  }

  ensureSession(thread, cx) {
    const existing = this.sessionFor(thread);
    if (existing) return existing;
    const prefs = this.effectivePrefs();
    const provider = thread.provider || prefs.provider;
    const session = {
      threadId: thread.id,
      provider: provider === "codex" ? "codex" : "claude",
      streamId: null,
      fifoPath: "",
      ready: false,
      running: false,
      starting: true,
      stopping: false,
      sessionId: thread.sessionId || null,
      model: thread.model || "",
      effort: thread.effort || prefs.effort || "",
      permissionMode: thread.permissionMode ?? prefs.permissionMode ?? "",
      pendingCommands: [],
      prompt: null,
      turnState: null,
      assistantMsg: null,
      turnId: null,
      turnStartedAt: 0,
      lastError: null,
      lastStderr: "",
      exitInfo: null,
      staleTurnIds: new Set(),
      restartOnIdle: false,
      transport: null,
      machine: thread.machine ?? null,
      cwd: thread.cwd || this.currentContext().cwd || "",
    };
    if (!thread.chatTerminal) {
      this.discoverTabRunner(thread);
    }
    if (thread.chatTerminal) {
      const transport = this.ensureTransport(thread, cx);
      if (transport) {
        this.sessions.set(thread.id, session);
        this.attachRunnerSession(session, thread, transport, cx);
        return session;
      }
      // The old runner terminal is gone (core restarted, terminal exited): clear stale metadata and launch a fresh hc runner.
      thread.chatTerminal = null;
      thread.chatTerminalDetached = false;
      thread.chatFifo = null;
      thread.chatLog = null;
      thread.chatRunDir = null;
      thread.chatScript = null;
    }
    this.sessions.set(thread.id, session);
    this.launchHcRunnerForSession(session, thread, cx);
    return session;
  }

  // ---- Terminal-resident runner transport (hc-managed chat terminals) ----

  runnerMetaOf(thread) {
    if (!thread || !thread.chatTerminal) return null;
    return {
      chatTerminal: thread.chatTerminal,
      chatTerminalDetached: Boolean(thread.chatTerminalDetached),
      chatFifo: thread.chatFifo || "",
      chatLog: thread.chatLog || "",
      chatRunDir: thread.chatRunDir || "",
      chatScript: thread.chatScript || "",
      machine: thread.machine ?? null,
      cwd: thread.cwd || "",
    };
  }

  applyTabRunnerMeta(thread) {
    const tabId = thread?.tabId || (typeof thread?.scopeKey === "string" && thread.scopeKey.startsWith("tab:") ? thread.scopeKey.slice(4) : null);
    const meta = tabId ? this.tabRunnerMeta.get(tabId) : null;
    if (!meta || thread.chatTerminal) return;
    thread.chatTerminal = meta.chatTerminal;
    thread.chatTerminalDetached = Boolean(meta.chatTerminalDetached);
    thread.chatFifo = meta.chatFifo;
    thread.chatLog = meta.chatLog;
    thread.chatRunDir = meta.chatRunDir;
    thread.chatScript = meta.chatScript;
  }

  addressMatchesMachine(address, machine) {
    const addr = String(address || "");
    if (!addr) return false;
    return machine ? addr.startsWith(`${machine}/`) : !addr.includes("/");
  }

  discoverTabRunner(thread) {
    if (!thread || thread.chatTerminal) return false;
    const tabId = thread.tabId || (typeof thread.scopeKey === "string" && thread.scopeKey.startsWith("tab:") ? thread.scopeKey.slice(4) : null);
    if (!tabId) return false;
    const machine = thread.machine ?? null;
    const localTab = this.stripMachineId(tabId, machine);
    const localSpace = thread.spaceId ? this.stripMachineId(thread.spaceId, machine) : "";
    const recs = (terminals() ?? []).filter(t => t && t.state === "live" && this.addressMatchesMachine(t.address, machine));
    const found = recs.find(t => {
      const labels = t.labels ?? {};
      if (labels["herdr.chat"] !== "1" || !labels["herdr.chat.run"]) return false;
      if (labels["herdr.chat.tab"] === tabId || labels["herdr.chat.tab"] === localTab) return true;
      return labels["herdr.tab"] === localTab && (!localSpace || !labels["herdr.space"] || labels["herdr.space"] === localSpace);
    }) ?? null;
    if (!found) return false;
    const runDir = String(found.labels["herdr.chat.run"] || "").replace(/\/+$/, "");
    if (!runDir) return false;
    thread.chatTerminal = found.address;
    thread.chatTerminalDetached = !found.labels?.["herdr.tab"];
    thread.chatRunDir = runDir;
    thread.chatScript = `${runDir}/runner.py`;
    thread.chatFifo = `${runDir}/in.fifo`;
    thread.chatLog = `${runDir}/events.log`;
    const meta = this.runnerMetaOf(thread);
    if (meta) this.tabRunnerMeta.set(tabId, meta);
    return true;
  }

  parseHcRunAddress(result) {
    const out = String(result?.stdout ?? "").trim();
    if (!out) return null;
    try {
      const parsed = JSON.parse(out);
      const addr = parsed?.address ?? parsed?.terminal?.address ?? null;
      if (typeof addr === "string" && addr.trim()) return addr.trim();
    } catch {}
    const match = out.match(/"address"\s*:\s*"([^"]+)"/);
    return match ? match[1] : null;
  }

  async prepareRunnerFiles(machine, rawId) {
    const safe = String(rawId || makeId("run")).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 36) || makeId("run");
    const id = `${safe}-${Math.random().toString(36).slice(2, 6)}`;
    const runDir = machine ? `/tmp/herdr-chat-${id}` : `${appHome()}/data/chat/runs/${id}`;
    const script = `${runDir}/runner.py`;
    const fifo = `${runDir}/in.fifo`;
    const log = `${runDir}/events.log`;
    if (machine) {
      const mk = await exec("sh", ["-c", `mkdir -p ${shellQuote(runDir)} && : > ${shellQuote(log)}`], { on: machine, timeout: 10000 });
      if (!mk || mk.code !== 0) throw new Error((mk?.stderr || mk?.stdout || "cannot prepare chat runner folder").trim());
      await this.writeRunnerFile(machine, script, BRIDGE_SCRIPT);
    } else {
      await this.writeRunnerFile(null, script, BRIDGE_SCRIPT);
      const existingLog = await readTextFile(log).catch(() => null);
      await writeTextFile(log, "", existingLog);
    }
    return { id, runDir, script, fifo, log };
  }

  launchHcRunnerForSession(session, thread, cx) {
    cx.spawn(async cx => {
      try {
        if (typeof hc !== "function") throw new Error("herdr-core (hc) is unavailable");
        const machine = session.machine ?? null;
        const cwd = session.cwd || "";
        const { runDir, script, fifo, log } = await this.prepareRunnerFiles(machine, thread.id);
        if (this.sessions.get(thread.id) !== session) return;
        const runnerArgv = ["python3", "-u", script, ...bridgeArgs({
          provider: session.provider,
          cwd,
          model: session.model,
          effort: session.effort,
          permissionMode: session.permissionMode,
          resumeId: session.sessionId || "",
          fifoPath: fifo,
          logPath: log,
        })];
        const tabId = thread.tabId || (typeof thread.scopeKey === "string" && thread.scopeKey.startsWith("tab:") ? thread.scopeKey.slice(4) : null);
        const args = ["run", "--json", "--bg", "--keep", "--no-parent"];
        if (machine) args.push("--on", machine);
        if (cwd) args.push("--cwd", cwd);
        args.push("--label", "herdr.chat=1");
        args.push("--label", `herdr.chat.thread=${thread.id}`);
        args.push("--label", `herdr.chat.run=${runDir}`);
        if (tabId) args.push("--label", `herdr.chat.tab=${tabId}`);
        args.push("--", ...loginShellArgv(runnerArgv));
        const r = await hc(args);
        const address = r && r.code === 0 ? this.parseHcRunAddress(r) : null;
        if (!address) {
          const detail = String(r?.stderr || r?.stdout || "").trim();
          throw new Error(detail || "hc run did not return a terminal address");
        }
        if (this.sessions.get(thread.id) !== session) {
          hc(["kill", address]).catch(() => {});
          return;
        }
        thread.chatTerminal = address;
        thread.chatTerminalDetached = true;
        thread.chatFifo = fifo;
        thread.chatLog = log;
        thread.chatRunDir = runDir;
        thread.chatScript = script;
        this.freshRunnerThreads.add(thread.id);
        const meta = this.runnerMetaOf(thread);
        if (tabId && meta) this.tabRunnerMeta.set(tabId, meta);
        const transport = this.ensureTransport(thread, cx, { assumeLive: true });
        if (!transport) throw new Error("Could not attach to chat runner transport");
        this.attachRunnerSession(session, thread, transport, cx);
        this.persist();
        this.publishChatAgents();
        cx.notify();
      } catch (err) {
        if (this.sessions.get(thread.id) !== session) return;
        session.lastError = String(err?.message ?? err ?? "Failed to start chat session in hc");
        thread.bannerError = session.lastError;
        this.handleSessionExit(session, thread, cx);
      }
    });
  }

  stripMachineId(id, machine) {
    const text = String(id || "");
    if (machine && text.startsWith(machine + "/")) return text.slice(machine.length + 1);
    return text;
  }

  runnerTerminalLive(address) {
    if (!address) return false;
    return (terminals() ?? []).some(t => t && t.address === address && t.state === "live");
  }

  runnerTerminalBusy(address) {
    if (!address) return false;
    const rec = (terminals() ?? []).find(t => t && t.address === address && t.state === "live");
    return Boolean(rec && (rec.status === "working" || rec.status === "blocked"));
  }

  // After an app restart or mod reload, reattach to any live `hc` chat runner
  // that is still running a turn (or finished one while the app was closed) and
  // replay its active turn from `events.log` before resuming live tailing.
  reattachLiveRunners(cx) {
    if (checking() || !cx) return;
    const liveList = (terminals() ?? []).filter(t => t && t.state === "live" && t.address);
    if (!liveList.length) return;
    const liveByAddr = new Map(liveList.map(t => [t.address, t]));
    const prefs = this.effectivePrefs();
    let attached = false;
    for (const thread of this.threads) {
      if (!thread || this.sessions.has(thread.id)) continue;
      if (!thread.chatTerminal) this.discoverTabRunner(thread);
      const addr = thread.chatTerminal;
      if (!addr || !thread.chatLog || !thread.chatFifo) continue;
      const termRec = liveByAddr.get(addr);
      if (!termRec) continue;
      const key = `${thread.id}:${addr}`;
      if (this.reattachedRunners.has(key)) continue;
      const termBusy = termRec.status === "working" || termRec.status === "blocked";
      const lastMsg = thread.messages?.[thread.messages.length - 1] ?? null;
      const unfinishedMsg = Boolean(
        lastMsg && lastMsg.role === "assistant" && (
          lastMsg.inProgress
          || (!lastMsg.text && !lastMsg.error && !lastMsg.proposedPlan && !lastMsg.durationMs)
        )
      );
      if (!termBusy && !unfinishedMsg) continue;
      this.reattachedRunners.add(key);
      const provider = thread.provider || prefs.provider;
      const assistantMsg = lastMsg?.role === "assistant" ? lastMsg : null;
      if (assistantMsg && termBusy) {
        assistantMsg.streaming = true;
        assistantMsg.inProgress = true;
      }
      const session = {
        threadId: thread.id,
        provider: provider === "codex" ? "codex" : "claude",
        streamId: null,
        fifoPath: "",
        ready: false,
        running: Boolean(termBusy || unfinishedMsg),
        starting: false,
        stopping: false,
        sessionId: thread.sessionId || null,
        model: thread.model || "",
        effort: thread.effort || prefs.effort || "",
        permissionMode: thread.permissionMode ?? prefs.permissionMode ?? "",
        pendingCommands: [],
        prompt: null,
        turnState: createTurnState(),
        assistantMsg,
        turnId: assistantMsg?.id ?? null,
        turnStartedAt: assistantMsg?.at || Date.now(),
        lastError: null,
        lastStderr: "",
        exitInfo: null,
        staleTurnIds: new Set(),
        restartOnIdle: false,
        transport: null,
        machine: thread.machine ?? null,
        cwd: thread.cwd || "",
      };
      this.sessions.set(thread.id, session);
      const transport = this.ensureTransport(thread, cx, {
        replayThreadId: thread.id,
        replayTurnId: session.turnId || "",
      });
      if (transport) {
        this.attachRunnerSession(session, thread, transport, cx);
        attached = true;
      } else {
        this.sessions.delete(thread.id);
      }
    }
    if (attached) {
      this.publishChatAgents(cx);
      cx.notify?.();
    }
  }

  ensureTransport(thread, cx, { assumeLive = false, replayThreadId = "", replayTurnId = "" } = {}) {
    const addr = thread?.chatTerminal;
    if (!addr || !thread.chatLog || !thread.chatFifo) return null;
    const existing = this.transports.get(addr);
    if (existing && !existing.done) return existing;
    if (!assumeLive && !this.runnerTerminalLive(addr)) return null;
    const fresh = this.freshRunnerThreads.has(thread.id);
    const transport = {
      addr,
      terminal: addr,
      machine: thread.machine ?? null,
      fifoPath: thread.chatFifo,
      logPath: thread.chatLog,
      // Both fresh and reattached transports stay unready until ready/offset resolves,
      // preventing reattached sends from racing ahead of log sync.
      ready: false,
      fresh,
      replayThreadId: fresh ? "" : String(replayThreadId || ""),
      replayTurnId: fresh ? "" : String(replayTurnId || ""),
      started: false,
      done: false,
      startedAt: Date.now(),
      byteOffset: 0,
      streamId: null,
      pendingCommands: [],
      sessions: new Map(),
    };
    this.transports.set(addr, transport);
    this.startTransportTail(transport, cx);
    return transport;
  }

  attachRunnerSession(session, thread, transport, cx) {
    session.transport = transport;
    session.threadId = thread.id;
    transport.sessions.set(thread.id, session);
    if (transport.ready) {
      session.fifoPath = transport.fifoPath;
      session.ready = true;
      session.starting = false;
      this.flushSessionCommands(session, thread, cx);
    }
  }

  enrichRunnerCommand(session, thread, command) {
    const out = { ...command, threadId: thread.id };
    if (out.cmd === "user" || out.cmd === "steer" || out.cmd === "start") {
      if (!("resumeId" in out)) out.resumeId = thread.sessionId || "";
      if (!("provider" in out)) out.provider = thread.provider || session.provider;
    }
    return out;
  }

  flushSessionCommands(session, thread, cx) {
    const queued = session.pendingCommands.splice(0);
    const transport = session.transport;
    const localQueued = transport?.pendingCommands?.splice(0) ?? [];
    const all = [...localQueued, ...queued];
    if (!all.length) return;
    cx.spawn(async cx => {
      for (const rawCmd of all) {
        if (this.sessions.get(thread.id) !== session || !session.ready || !session.fifoPath) break;
        const cmd = transport ? this.enrichRunnerCommand(session, thread, rawCmd) : rawCmd;
        try {
          await writeFifoCommand(session.fifoPath, cmd, { machine: session.machine });
        } catch (err) {
          this.handleCommandWriteError(session, thread, cmd, err, cx);
          break;
        }
      }
    });
  }

  markTransportReady(transport, cx) {
    transport.ready = true;
    for (const [threadId, session] of [...transport.sessions]) {
      const thread = this.threads.find(t => t.id === threadId);
      if (!thread) continue;
      if (!session.ready) {
        session.fifoPath = transport.fifoPath;
        session.ready = true;
        session.starting = false;
        this.flushSessionCommands(session, thread, cx);
      }
    }
    if (transport.pendingCommands?.length) {
      const pending = transport.pendingCommands.splice(0);
      cx.spawn(async () => {
        for (const cmd of pending) {
          try { await writeFifoCommand(transport.fifoPath, cmd, { machine: transport.machine }); } catch {}
        }
      });
    }
    cx?.notify?.();
  }

  startTransportTail(transport, cx) {
    if (transport.started || transport.done) return;
    transport.started = true;
    cx.spawn(async cx => {
      if (!transport.fresh) {
        if (transport.replayThreadId) {
          // Reattached to an in-flight (or just-finished) turn after restart:
          // replay the turn's events from events.log and pick up from its exact EOF offset.
          let sawTurnEvent = false;
          try {
            const r = await exec(
              "python3",
              ["-c", RUNNER_SYNC_SCRIPT, transport.logPath, transport.replayThreadId, transport.replayTurnId || ""],
              { on: transport.machine || undefined, timeout: 15000 },
            );
            if (r && r.code === 0 && r.stdout) {
              for (const raw of String(r.stdout).split(/\r?\n/)) {
                const line = raw.trim();
                if (!line || !line.startsWith("{")) continue;
                let parsed;
                try { parsed = JSON.parse(line); } catch { continue; }
                if (parsed.t === "__sync_offset__") {
                  transport.byteOffset = Number(parsed.offset) || 0;
                  continue;
                }
                if (parsed.t === "ready") {
                  if (parsed.fifo) transport.fifoPath = String(parsed.fifo);
                  continue;
                }
                if (parsed.t === "turn" || parsed.t === "agent" || parsed.t === "notify" || parsed.t === "prompt") {
                  sawTurnEvent = true;
                }
                this.handleRunnerLogLine(transport, line, cx);
              }
            }
          } catch {}
          if (this.transports.get(transport.addr) !== transport || transport.done) return;
          const reattached = transport.sessions.get(transport.replayThreadId);
          if (reattached && reattached.running && !reattached.prompt && !this.runnerTerminalBusy(transport.terminal)) {
            // The runner is idle and no completion event was in the log: clear the spinner.
            reattached.running = false;
            if (reattached.assistantMsg) {
              reattached.assistantMsg.streaming = false;
              reattached.assistantMsg.inProgress = false;
              if (!sawTurnEvent && !reattached.assistantMsg.text && !reattached.assistantMsg.error) {
                reattached.assistantMsg.error = "Chat turn ended while the window was closed.";
              }
            }
            reattached.assistantMsg = null;
            reattached.turnState = null;
            this.persist();
            this.publishChatAgents(cx);
          }
          this.markTransportReady(transport, cx);
        } else {
          // Reattached to an idle runner after restart: read the current log length BEFORE
          // flushing any queued commands so new events are never skipped.
          try {
            const r = await exec("python3", ["-c", "import os,sys\nprint(os.path.getsize(sys.argv[1]))", transport.logPath], { on: transport.machine || undefined, timeout: 5000 });
            if (r && r.code === 0) transport.byteOffset = Number(String(r.stdout || "").trim()) || 0;
          } catch {}
          if (this.transports.get(transport.addr) !== transport || transport.done) return;
          this.markTransportReady(transport, cx);
        }
      }
      if (this.transports.get(transport.addr) !== transport || transport.done) return;
      if (transport.machine) await this.followRemoteTransport(transport, cx);
      else await this.followLocalTransport(transport, cx);
      if (this.transports.get(transport.addr) === transport) this.finishTransport(transport, cx);
    });
  }

  async followLocalTransport(transport, cx) {
    let restarts = 0;
    while (!transport.done && this.transports.get(transport.addr) === transport) {
      let sid;
      try {
        sid = streamStart("python3", ["-u", "-c", TAIL_SCRIPT, transport.logPath, String(transport.byteOffset)]);
      } catch (err) {
        transport.lastError = String(err?.message ?? err ?? "Chat log tail failed");
        await cx.sleep(400);
        continue;
      }
      transport.streamId = sid;
      try {
        for (;;) {
          const ev = await streamNext(sid);
          if (!ev) break;
          if (transport.done || this.transports.get(transport.addr) !== transport) break;
          if (ev.kind === "stdout") {
            const line = String(ev.line ?? "");
            transport.byteOffset += utf8ByteLength(line) + 1;
            if (!line) continue;
            this.handleRunnerLogLine(transport, line, cx);
          } else if (ev.kind === "error") {
            transport.lastError = ev.message || "Chat log tail error";
            break;
          } else if (ev.kind === "exit") {
            break;
          }
        }
      } finally {
        try { streamStop(sid); } catch {}
        if (transport.streamId === sid) transport.streamId = null;
      }
      if (transport.done || this.transports.get(transport.addr) !== transport) break;
      if (!this.runnerTerminalLive(transport.terminal)) break;
      restarts += 1;
      if (restarts > 10) break;
      await cx.sleep(150);
    }
  }

  async followRemoteTransport(transport, cx) {
    let failures = 0;
    let lastDataAt = Date.now();
    while (!transport.done && this.transports.get(transport.addr) === transport) {
      let r = null;
      try {
        r = await exec(
          "python3",
          ["-c", REMOTE_WAIT_SCRIPT, transport.logPath, String(transport.byteOffset), "10"],
          { on: transport.machine, timeout: 15000 },
        );
      } catch (err) {
        transport.lastError = String(err?.message ?? err ?? "Chat stream error");
        failures += 1;
        if (failures >= 6) break;
        await cx.sleep(500);
        continue;
      }
      if (transport.done || this.transports.get(transport.addr) !== transport) break;
      if (!r || r.code !== 0) {
        failures += 1;
        if (failures >= 20) break;
        await cx.sleep(500);
        continue;
      }
      failures = 0;
      const chunk = String(r.stdout ?? "");
      if (chunk) {
        lastDataAt = Date.now();
        transport.byteOffset += utf8ByteLength(chunk);
        for (const piece of chunk.split(/\r?\n/)) {
          const line = piece.trim();
          if (!line) continue;
          this.handleRunnerLogLine(transport, line, cx);
        }
      } else {
        await cx.sleep(100);
        if (Date.now() - lastDataAt >= 5000) {
          if (!this.runnerTerminalLive(transport.terminal)) break;
          lastDataAt = Date.now();
        }
      }
    }
  }

  handleRunnerLogLine(transport, line, cx) {
    if (!line || !line.startsWith("{")) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    const tid = msg.threadId ? String(msg.threadId) : "";
    if (msg.t === "ready") {
      if (msg.fifo) transport.fifoPath = String(msg.fifo);
      this.markTransportReady(transport, cx);
      return;
    }
    if (msg.t === "session" && msg.sessionId && tid) {
      const target = this.threads.find(t => t.id === tid);
      if (target && target.sessionId !== String(msg.sessionId)) {
        target.sessionId = String(msg.sessionId);
        this.persist();
      }
    }
    let session = tid ? transport.sessions.get(tid) : null;
    if (!session && !tid && transport.sessions.size === 1) session = transport.sessions.values().next().value;
    if (!session) return;
    const thread = this.threads.find(t => t.id === (session.threadId || tid));
    if (!thread) return;
    if (msg.t === "exit") {
      // A client-initiated stop already detached the stopped session; do not let
      // its late `exit` line tear down a replacement session on the same thread.
      if (msg.stopped) return;
      session.exitInfo = msg;
      this.handleTransportSessionExit(session, thread, cx);
      return;
    }
    this.handleBridgeMessage(session, thread, msg, cx);
  }

  handleTransportSessionExit(session, thread, cx) {
    if (this.sessions.get(thread.id) !== session) return;
    const transport = session.transport;
    if (transport) transport.sessions.delete(thread.id);
    this.finalizeSessionExit(session, thread, cx);
  }

  stopTransport(transport) {
    if (!transport || transport.done) return;
    transport.done = true;
    if (transport.streamId) {
      try { streamStop(transport.streamId); } catch {}
      transport.streamId = null;
    }
    if (this.transports.get(transport.addr) === transport) this.transports.delete(transport.addr);
  }

  finishTransport(transport, cx) {
    if (!transport) return;
    if (this.transports.get(transport.addr) === transport) this.transports.delete(transport.addr);
    if (transport.done) return;
    transport.done = true;
    if (transport.streamId) {
      try { streamStop(transport.streamId); } catch {}
      transport.streamId = null;
    }
    for (const [tid, session] of [...transport.sessions]) {
      transport.sessions.delete(tid);
      const thread = this.threads.find(t => t.id === tid);
      if (thread) this.handleTransportSessionExit(session, thread, cx);
    }
  }

  checkTransports(cx) {
    if (checking() || !this.transports.size) return;
    for (const transport of [...this.transports.values()]) {
      if (transport.done) continue;
      if (this.runnerTerminalLive(transport.terminal)) continue;
      const grace = transport.machine ? 10000 : 5000;
      if (transport.fresh && Date.now() - transport.startedAt < grace) continue;
      this.finishTransport(transport, cx);
    }
  }

  cleanupOrphanTransports() {
    for (const transport of [...this.transports.values()]) {
      if (!transport.done) {
        const used = this.threads.some(t => t.chatTerminal === transport.terminal);
        if (!used) this.stopTransport(transport);
      }
    }
  }

  attachStream(session, thread, cx) {
    const argv = bridgeArgv({
      provider: session.provider,
      cwd: session.cwd,
      model: session.model,
      effort: session.effort,
      permissionMode: session.permissionMode,
      resumeId: session.sessionId || "",
    });
    let streamId;
    try {
      streamId = streamStart(argv[0], argv.slice(1), {
        cwd: session.cwd || undefined,
        on: session.machine || undefined,
      });
    } catch (err) {
      session.lastError = String(err?.message ?? err ?? "Failed to start chat session");
      thread.bannerError = session.lastError;
      this.sessions.delete(thread.id);
      return;
    }
    session.streamId = streamId;
    cx.spawn(async cx => {
      try {
        for (;;) {
          const ev = await streamNext(streamId);
          if (!ev) break;
          if (this.sessions.get(thread.id) !== session) break;
          this.handleStreamEvent(session, thread, ev, cx);
        }
      } finally {
        this.handleSessionExit(session, thread, cx);
      }
    });
  }

  async remoteTmuxAvailable(machine) {
    if (this.remoteTmux.has(machine)) return this.remoteTmux.get(machine);
    let ok = false;
    try {
      const r = await exec("sh", ["-c", "command -v tmux >/dev/null 2>&1"], { on: machine, timeout: 5000 });
      ok = Boolean(r && r.code === 0);
    } catch {}
    this.remoteTmux.set(machine, ok);
    return ok;
  }

  async writeRemoteFile(machine, path, text) {
    const hex = encodeUtf8Hex(text);
    for (let i = 0; i < hex.length; i += REMOTE_WRITE_CHARS) {
      const r = await exec("python3", ["-c", REMOTE_APPEND_SCRIPT, path, hex.slice(i, i + REMOTE_WRITE_CHARS)], { on: machine, timeout: 30000 });
      if (!r || r.code !== 0) throw new Error((r?.stderr || r?.stdout || `cannot write ${path} on ${machine}`).trim());
    }
  }

  async startRemoteSession(session, thread, cx) {
    const machine = session.machine;
    if (!(await this.remoteTmuxAvailable(machine))) return false;
    const paths = remotePaths(makeId("r").replace(/[^a-zA-Z0-9_-]/g, ""));
    const setup = `mkdir -p ${shellQuote(paths.dir)} && rm -f ${shellQuote(paths.script)} ${shellQuote(paths.runner)} && : > ${shellQuote(paths.log)}`;
    const prepared = await exec("sh", ["-c", setup], { on: machine, timeout: 10000 });
    if (!prepared || prepared.code !== 0) throw new Error((prepared?.stderr || prepared?.stdout || `cannot prepare ${paths.dir}`).trim());
    await this.writeRemoteFile(machine, paths.script, BRIDGE_SCRIPT);
    await this.writeRemoteFile(machine, paths.runner, REMOTE_RUNNER_SCRIPT);
    const chmod = await exec("sh", ["-c", `chmod 700 ${shellQuote(paths.runner)}`], { on: machine, timeout: 5000 });
    if (!chmod || chmod.code !== 0) throw new Error((chmod?.stderr || chmod?.stdout || "cannot chmod remote chat runner").trim());
    await exec("tmux", ["kill-session", "-t", paths.tmux], { on: machine, timeout: 5000 }).catch(() => null);
    const args = [
      "python3", "-u", paths.script,
      ...bridgeArgs({
        provider: session.provider,
        cwd: session.cwd,
        model: session.model,
        effort: session.effort,
        permissionMode: session.permissionMode,
        resumeId: session.sessionId || "",
      }),
    ];
    const launch = remoteLaunchCommand(paths, args);
    const r = await exec("tmux", ["new-session", "-d", "-s", paths.tmux, launch], { on: machine, cwd: paths.dir, timeout: 15000 });
    if (!r || r.code !== 0) throw new Error((r?.stderr || r?.stdout || "cannot start tmux chat session").trim());
    const remote = { paths, machine, byteOffset: 0, lastDataAt: Date.now(), done: false };
    session.remote = remote;
    if (this.sessions.get(thread.id) !== session) {
      this.cleanupRemote(remote);
      return true;
    }
    this.followRemoteSession(session, thread, remote, cx);
    return true;
  }

  async remoteTmuxSessionAlive(machine, name) {
    try {
      const r = await exec("tmux", ["has-session", "-t", name], { on: machine, timeout: 5000 });
      if (!r) return null;
      return r.code === 0;
    } catch {
      return null;
    }
  }

  followRemoteSession(session, thread, remote, cx) {
    cx.spawn(async cx => {
      let failures = 0;
      while (this.sessions.get(thread.id) === session && !remote.done) {
        let r = null;
        try {
          r = await exec(
            "python3",
            ["-c", REMOTE_WAIT_SCRIPT, remote.paths.log, String(remote.byteOffset), "10"],
            { on: remote.machine, timeout: 15000 },
          );
        } catch (err) {
          session.lastError = String(err?.message ?? err ?? "Chat stream error");
          failures += 1;
          if (failures >= 6) break;
          await cx.sleep(500);
          continue;
        }
        if (this.sessions.get(thread.id) !== session || remote.done) break;
        if (!r || r.code !== 0) {
          const text = String(r?.stderr || r?.stdout || "").trim();
          if (text) session.lastStderr = text;
          failures += 1;
          if (failures >= 20) {
            session.lastError = session.lastError || session.lastStderr || "Remote chat log is unavailable";
            break;
          }
          await cx.sleep(500);
          continue;
        }
        failures = 0;
        const chunk = String(r.stdout ?? "");
        if (chunk) {
          remote.lastDataAt = Date.now();
          remote.byteOffset += utf8ByteLength(chunk);
          let bridgeEnded = false;
          for (const piece of chunk.split(/\r?\n/)) {
            const line = piece.trim();
            if (!line) continue;
            if (!line.startsWith("{")) {
              session.lastStderr = line;
              continue;
            }
            let msg;
            try { msg = JSON.parse(line); } catch { session.lastStderr = line; continue; }
            if (msg.t === "runner_exit") {
              if (!session.exitInfo) {
                session.exitInfo = { code: typeof msg.code === "number" ? msg.code : 1, stderr: session.lastStderr || "" };
              }
              bridgeEnded = true;
              break;
            }
            this.handleBridgeMessage(session, thread, msg, cx);
            if (msg.t === "exit") {
              bridgeEnded = true;
              break;
            }
          }
          if (bridgeEnded) break;
        } else {
          await cx.sleep(100);
          if (Date.now() - remote.lastDataAt >= 30000) {
            const alive = await this.remoteTmuxSessionAlive(remote.machine, remote.paths.tmux);
            if (this.sessions.get(thread.id) !== session || remote.done) break;
            if (alive === false) {
              if (!session.exitInfo) session.lastError = session.lastError || "Chat session ended unexpectedly.";
              break;
            }
            remote.lastDataAt = Date.now();
          }
        }
      }
      this.cleanupRemote(remote);
      if (this.sessions.get(thread.id) === session) this.handleSessionExit(session, thread, cx);
    });
  }

  cleanupRemote(remote) {
    if (!remote || remote.done) return;
    remote.done = true;
    if (!remote.machine) return;
    exec("tmux", ["kill-session", "-t", remote.paths.tmux], { on: remote.machine, timeout: 5000 }).catch(() => {});
    exec("sh", ["-c", `rm -rf ${shellQuote(remote.paths.dir)}`], { on: remote.machine, timeout: 5000 }).catch(() => {});
  }

  handleStreamEvent(session, thread, ev, cx) {
    if (!ev) return;
    if (ev.kind === "stdout") {
      const line = String(ev.line ?? "").trim();
      if (!line.startsWith("{")) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      this.handleBridgeMessage(session, thread, msg, cx);
      return;
    }
    if (ev.kind === "stderr") {
      if (ev.line) session.lastStderr = ev.line;
      return;
    }
    if (ev.kind === "error") {
      session.lastError = ev.message || "Chat session error";
      return;
    }
    if (ev.kind === "exit") {
      session.exitCode = typeof ev.code === "number" ? ev.code : 0;
    }
  }

  handleBridgeMessage(session, thread, msg, cx) {
    if (!msg || typeof msg !== "object") return;
    const kind = msg.t;
    const turnId = msg.turnId == null ? "" : String(msg.turnId);
    const staleTurn = Boolean(turnId && ((session.staleTurnIds && session.staleTurnIds.has(turnId)) || (session.turnId && turnId !== session.turnId)));
    if (kind === "ready") {
      session.fifoPath = String(msg.fifo || "") || session.fifoPath;
      session.ready = true;
      session.starting = false;
      this.flushSessionCommands(session, thread, cx);
      cx.notify();
      return;
    }
    if (kind === "session") {
      if (msg.sessionId) {
        thread.sessionId = String(msg.sessionId);
        session.sessionId = String(msg.sessionId);
        this.persist();
      }
      return;
    }
    if (kind === "agent") {
      if (staleTurn) return;
      if (session.provider === "claude" && msg.msg) {
        if (!session.turnState) session.turnState = createTurnState();
        applyStreamLine("claude", session.turnState, JSON.stringify(msg.msg));
        const m = msg.msg;
        const terminalError = (m.type === "result" || m.is_api_error_message || m.isApiErrorMessage)
          && session.turnState.error && !session.turnState.retry;
        if (terminalError) {
          // Show the failure as soon as the terminal error arrives even if the
          // following `turn` event is delayed or lost in the log stream.
          session.running = false;
        }
        this.syncAssistantFromTurn(session, thread);
        cx.notify();
      }
      return;
    }
    if (kind === "notify") {
      if (staleTurn) return;
      if (session.provider === "codex") {
        if (!session.turnState) session.turnState = createTurnState();
        applyCodexAppServerNotification(session.turnState, msg.method, msg.params);
        this.syncAssistantFromTurn(session, thread);
        cx.notify();
      }
      return;
    }
    if (kind === "turn") {
      if (staleTurn) return;
      const status = String(msg.status || "");
      if (status === "started") {
        session.running = true;
        session.starting = false;
        session.stopping = false;
        cx.notify();
      } else if (status === "completed" || status === "interrupted" || status === "failed") {
        this.finalizeTurn(session, thread, status, msg.error, cx);
      }
      return;
    }
    if (kind === "prompt") {
      if (staleTurn) return;
      const prompt = buildPromptFromBridge(msg);
      session.prompt = prompt;
      this.syncPromptUiState(prompt);
      this.publishChatAgents();
      cx.notify();
      return;
    }
    if (kind === "resolved") {
      if (staleTurn) return;
      if (session.prompt && session.prompt.id === msg.id) {
        session.prompt = null;
        this.promptLastId = null;
        this.publishChatAgents();
        cx.notify();
      }
      return;
    }
    if (kind === "error") {
      if (staleTurn) return;
      const text = cleanProviderError(String(msg.message || "Provider error"));
      if (text) {
        thread.bannerError = text;
        cx.notify();
      }
      return;
    }
    if (kind === "fatal") {
      const text = cleanProviderError(String(msg.message || "Chat session failed to start"));
      session.lastError = text;
      thread.bannerError = text;
      if (session.assistantMsg) this.finalizeTurn(session, thread, "failed", text, cx);
      else this.replaceSessionEndedError(thread, text);
      if (session.transport) {
        // The runner terminal stays: the next message starts a fresh provider turn.
        const transport = session.transport;
        transport.sessions.delete(thread.id);
        this.sessions.delete(thread.id);
        session.ready = false;
        session.starting = false;
        this.persist();
        this.publishChatAgents();
        cx.notify();
        return;
      }
      this.stopSessionProcess(thread.id, cx, { stopped: false });
      cx.notify();
      return;
    }
    if (kind === "exit") {
      session.exitInfo = msg;
    }
  }

  mergeThreadUsage(thread, st) {
    if (!thread || !st) return;
    if (st.usage && usageContextTokens(st.usage) > 0) {
      const prevMax = thread.usage?.maxContextTokens ?? null;
      const prevExplicit = thread.usage?.explicitMaxContextTokens ?? null;
      const nextMax = st.usage.maxContextTokens ?? st.maxContextTokens ?? prevMax;
      const nextExplicit = st.usage.explicitMaxContextTokens ?? st.maxContextTokens ?? prevExplicit;
      thread.usage = {
        ...st.usage,
        ...(nextMax ? { maxContextTokens: nextMax } : {}),
        ...(nextExplicit ? { explicitMaxContextTokens: nextExplicit } : {}),
      };
    } else if (st.maxContextTokens && thread.usage) {
      thread.usage = {
        ...thread.usage,
        maxContextTokens: st.maxContextTokens,
        explicitMaxContextTokens: st.maxContextTokens,
      };
    }
  }

  syncAssistantFromTurn(session, thread) {
    const st = session.turnState;
    const am = session.assistantMsg;
    if (!st) return;
    if (st.sessionId) {
      thread.sessionId = st.sessionId;
      session.sessionId = st.sessionId;
    }
    if (!am) return;
    if (st.model || st.configuredModel) {
      am.model = st.model || st.configuredModel;
      if (!thread.model) thread.model = st.configuredModel || st.model;
    }
    am.text = st.text;
    am.work = [...st.work];
    if (st.proposedPlan) {
      am.proposedPlan = {
        title: proposedPlanTitle(st.proposedPlan.markdown),
        markdown: st.proposedPlan.markdown,
      };
    }
    if (st.todos?.length) thread.todos = st.todos;
    this.mergeThreadUsage(thread, st);
    am.retry = st.retry ?? null;
    if (st.retry) {
      // A new retry supersedes any transient failure from the previous attempt.
      am.error = null;
      if (thread.bannerError) thread.bannerError = null;
    }
    if (st.error) {
      am.error = st.error;
      if (!st.retry) am.streaming = false;
      thread.bannerError = st.error;
    }
  }

  finalizeTurn(session, thread, status, error, cx) {
    session.running = false;
    session.starting = false;
    session.stopping = false;
    const am = session.assistantMsg;
    const st = session.turnState;
    if (st) {
      if (status !== "completed") {
        for (const w of st.work ?? []) {
          if (w.status === "running") w.status = status === "interrupted" ? "done" : "error";
        }
      }
      this.syncAssistantFromTurn(session, thread);
    }
    if (am) {
      if (st) {
        am.text = st.text;
        am.work = [...st.work];
        if (st.proposedPlan) {
          am.proposedPlan = {
            title: proposedPlanTitle(st.proposedPlan.markdown),
            markdown: st.proposedPlan.markdown,
          };
        }
        if (st.todos?.length) thread.todos = st.todos;
        this.mergeThreadUsage(thread, st);
      }
      am.streaming = false;
      am.inProgress = false;
      am.retry = null;
      am.durationMs = st?.durationMs ?? (Date.now() - (session.turnStartedAt || Date.now()));
      am.at = Date.now();
      if (status === "interrupted") {
        if (!am.text && !am.error) am.text = "*Stopped.*";
      } else if (status === "failed") {
        const text = cleanProviderError(String(error || st?.error || "Turn failed"));
        am.error = text;
        thread.bannerError = text;
      } else if (st?.error) {
        am.error = st.error;
        thread.bannerError = st.error;
      }
      if (status === "completed" && !am.text && !am.error && !am.proposedPlan) {
        am.error = "The agent finished its turn without a reply.";
        thread.bannerError = am.error;
      }
    }
    session.assistantMsg = null;
    session.turnState = null;
    session.prompt = null;
    session.turnId = null;
    if (this.promptLastId) this.promptLastId = null;
    thread.updatedAt = Date.now();
    thread.finishedAt = thread.updatedAt;
    const ctx = this.currentContext();
    if (this.isChatViewShown() && this.findThread(ctx)?.id === thread.id) {
      thread.seenAt = thread.finishedAt;
    }
    if (status === "completed" || status === "failed") {
      this.lastFinishedThreadId = thread.id;
    }
    this.persist();
    this.publishChatAgents();
    cx?.notify();
    if (session.restartOnIdle && this.sessions.get(thread.id) === session && !session.running) {
      session.restartOnIdle = false;
      const sid = session.sessionId || thread.sessionId;
      this.stopSessionProcess(thread.id, cx, { stopped: false });
      thread.sessionId = sid;
    }
  }

  beginTurn(session, thread, assistantMsg, text, files, model, effort, permissionMode, cx) {
    session.running = true;
    session.starting = !session.ready;
    session.stopping = false;
    session.assistantMsg = assistantMsg;
    session.turnState = createTurnState();
    session.turnId = assistantMsg.id;
    session.turnStartedAt = Date.now();
    session.lastError = null;
    this.sendSessionCommand(session, thread, {
      cmd: "user",
      turnId: assistantMsg.id,
      text,
      attachments: files,
      model,
      effort,
      permissionMode,
    }, cx);
  }

  handleSessionExit(session, thread, cx) {
    if (this.sessions.get(thread.id) !== session) return;
    this.finalizeSessionExit(session, thread, cx);
  }

  finalizeSessionExit(session, thread, cx) {
    this.sessions.delete(thread.id);
    session.ready = false;
    session.fifoPath = "";
    session.starting = false;
    const wasRunning = session.running || Boolean(session.assistantMsg?.streaming);
    if (wasRunning) {
      const exitInfo = session.exitInfo || {};
      const stderr = typeof exitInfo.stderr === "string" ? exitInfo.stderr.trim() : "";
      let err = session.lastError
        || (stderr ? cleanProviderError(stderr.split(/\r?\n/).slice(-3).join("\n")) : "")
        || (session.lastStderr ? cleanProviderError(String(session.lastStderr).split(/\r?\n/).slice(-3).join("\n")) : "")
        || SESSION_ENDED_MESSAGE;
      if (/timed out after/i.test(err) && session.machine && !session.remote) {
        err = `Remote chat session timed out on ${session.machine}: the core ends remote commands after 10 minutes. Install tmux there (or run the agent in a terminal) to keep long sessions alive.`;
      }
      this.finalizeTurn(session, thread, "failed", err, cx);
    } else {
      session.running = false;
      if (session.assistantMsg) {
        session.assistantMsg.streaming = false;
        session.assistantMsg = null;
        session.turnState = null;
      }
      this.persist();
      cx?.notify();
    }
  }

  replaceSessionEndedError(thread, text) {
    const last = thread?.messages?.[thread.messages.length - 1];
    if (last?.role === "assistant" && last.error === SESSION_ENDED_MESSAGE) last.error = text;
  }

  handleCommandWriteError(session, thread, command, err, cx) {
    if (err?.sessionEnded) {
      // The bridge cleaned up its FIFO after we got its "ready" line. Let the
      // stream's exit handler report the provider's own error (or stderr tail);
      // only fall back to a generic error if the stream never closes.
      if (cx?.timer?.after) {
        cx.timer.after(500, cx => {
          if (this.sessions.get(thread.id) === session) this.finalizeSessionExit(session, thread, cx);
        });
      }
      return;
    }
    if (this.sessions.get(thread.id) !== session) return;
    const text = String(err?.message ?? err ?? "Failed to send to chat session");
    thread.bannerError = text;
    if ((command?.cmd === "user" || command?.cmd === "steer") && session.assistantMsg) {
      this.finalizeTurn(session, thread, "failed", text, cx);
    } else {
      this.persist();
      cx?.notify();
    }
  }

  sendSessionCommand(session, thread, command, cx) {
    if (!session) return;
    const outbound = this.enrichRunnerCommand(session, thread, command);
    if (!session.ready) {
      session.pendingCommands.push(outbound);
      return;
    }
    cx.spawn(async cx => {
      if (this.sessions.get(thread.id) !== session || !session.ready) return;
      try {
        await writeFifoCommand(session.fifoPath, outbound, { machine: session.machine });
      } catch (err) {
        this.handleCommandWriteError(session, thread, outbound, err, cx);
      }
    });
  }

  stopSessionProcess(threadId, cx, { stopped = false } = {}) {
    const thread = this.threads.find(t => t.id === threadId) ?? null;
    const session = this.sessions.get(threadId);
    if (session) {
      this.sessions.delete(threadId);
      if (session.transport) {
        const transport = session.transport;
        transport.sessions.delete(threadId);
        const stopCmd = { cmd: "stop", threadId };
        if (transport.ready) {
          writeFifoCommand(transport.fifoPath, stopCmd, { machine: session.machine }).catch(() => {});
        } else {
          transport.pendingCommands.push(stopCmd);
        }
      } else {
        this.cleanupRemote(session.remote);
        if (session.streamId) {
          try { streamStop(session.streamId); } catch {}
        }
      }
      if (thread && session.assistantMsg) {
        const am = session.assistantMsg;
        const st = session.turnState;
        if (st) {
          am.text = st.text;
          am.work = [...st.work];
          for (const w of am.work ?? []) {
            if (w.status === "running") w.status = "done";
          }
        }
        am.streaming = false;
        am.inProgress = false;
        am.at = Date.now();
        if (stopped && !am.text && !am.error) am.text = "*Stopped.*";
        session.assistantMsg = null;
        session.turnState = null;
      }
      if (thread) {
        thread.updatedAt = Date.now();
        this.persist();
        this.publishChatAgents();
      }
    } else if (thread) {
      const last = thread.messages[thread.messages.length - 1];
      if (last && last.role === "assistant" && last.streaming) {
        last.streaming = false;
        for (const w of last.work ?? []) {
          if (w.status === "running") w.status = "done";
        }
        if (stopped && !last.text && !last.error) last.text = "*Stopped.*";
        this.persist();
      }
    }
    cx?.notify();
  }

  // ---- Workspace trust (replaces the terminal's trust folder dialog) ----

  async ensureTrustCheck(provider, thread, ctx) {
    const cwd = thread.cwd || ctx.cwd || "";
    const machine = thread.machine ?? ctx.machine ?? null;
    const key = `${provider}:${machine ?? ""}:${cwd}`;
    const cached = this.trustChecks.get(key);
    if (cached && !cached.loading) return cached;
    this.trustChecks.set(key, { loading: true, trusted: false, path: cwd });
    const homeDir = await this.resolveMachineHome(machine);
    let res = { trusted: true, path: cwd };
    try {
      res = await isFolderTrusted({ provider, cwd, machine, homeDir });
    } catch {}
    const next = { loading: false, trusted: Boolean(res.trusted), path: res.path || cwd };
    this.trustChecks.set(key, next);
    return next;
  }

  restorePendingDraft(pending, ctx) {
    const saved = pending?.savedDraft;
    if (!saved) return;
    const cur = this.currentContext();
    if (cur.scopeKey === saved.scopeKey && !this.draft.trim() && !this.attachments.length && !(this.citations?.length)) {
      this.draft = saved.draft;
      this.attachments = saved.attachments;
      this.citations = saved.citations;
      try { this.input.set_value(this.draft); } catch {}
    }
  }

  acceptTrust(thread, prompt, cx) {
    const ctx = this.currentContext();
    const provider = thread.provider || this.effectivePrefs().provider;
    const pending = this.pendingTrustSends.get(thread.id) || null;
    this.trustPrompts.delete(thread.id);
    this.promptLastId = null;
    this.promptSending = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const machine = thread.machine ?? ctx.machine ?? null;
        const homeDir = await this.resolveMachineHome(machine);
        const res = await recordFolderTrusted({
          provider,
          cwd: thread.cwd || ctx.cwd || "",
          machine,
          homeDir,
        });
        if (!res.ok) {
          thread.bannerError = res.error || "Could not record folder trust";
          this.pendingTrustSends.delete(thread.id);
          if (pending) this.restorePendingDraft(pending, ctx);
          this.persist();
          cx.notify();
          return;
        }
        thread.trusted = true;
        const key = `${provider}:${machine ?? ""}:${thread.cwd || ctx.cwd || ""}`;
        this.trustChecks.set(key, { loading: false, trusted: true, path: res.path || thread.cwd || ctx.cwd });
        this.pendingTrustSends.delete(thread.id);
        if (pending) {
          this.dispatchUserMessage(thread, ctx, pending.text, pending.files, { overridePrompt: pending.overridePrompt }, cx);
        }
        this.publishChatAgents();
      } finally {
        this.promptSending = false;
        cx.notify();
      }
    });
  }

  // ---- Interactive prompts from structured providers ----

  syncPromptUiState(prompt) {
    const nextId = prompt?.id ?? null;
    if (nextId !== this.promptLastId) {
      this.promptLastId = nextId;
      this.promptCollapsed = false;
      this.promptQuestionIndex = 0;
      this.promptAnswers = {};
      this.promptSending = false;
      this.secretValue = "";
      try { this.secretInput?.set_value(""); } catch {}
    }
  }

  respondToPrompt(cx, prompt, response) {
    if (!prompt) return;
    const ctx = this.currentContext();
    const thread = this.activeThread(ctx);
    if (prompt.kind === "trust") {
      const decision = response?.type === "option" ? promptDecision(prompt, response.optionIndex) : "cancel";
      if (decision === "trust") {
        this.acceptTrust(thread, prompt, cx);
        return;
      }
      const pending = this.pendingTrustSends.get(thread.id);
      this.pendingTrustSends.delete(thread.id);
      this.trustPrompts.delete(thread.id);
      this.promptLastId = null;
      if (pending) this.restorePendingDraft(pending, ctx);
      this.publishChatAgents();
      cx.notify();
      return;
    }
    const session = this.sessionFor(thread);
    if (!session) return;
    let commandResponse = null;
    if (response?.type === "question-answers") {
      const answerMap = response.answers ?? this.promptAnswers ?? {};
      const answers = {};
      const questions = Array.isArray(prompt.questions) ? prompt.questions : [];
      for (let i = 0; i < questions.length; i++) {
        const q = questions[i];
        const qId = q.id || `q-${i}`;
        const ans = answerMap[qId] ?? {};
        const labels = [];
        for (const idx of Array.isArray(ans.selectedIndices) ? ans.selectedIndices : []) {
          const label = q.options?.[idx]?.label;
          if (label) labels.push(label);
        }
        const custom = String(ans.customText ?? "").trim();
        if (custom) labels.push(custom);
        if (labels.length) answers[qId] = labels.join(", ");
      }
      commandResponse = { answers };
    } else if (response?.type === "option") {
      commandResponse = { decision: promptDecision(prompt, response.optionIndex) };
    } else if (response?.type === "feedback") {
      commandResponse = { decision: "decline", feedback: String(response.text ?? "").trim() };
    } else if (response?.type === "cancel") {
      commandResponse = { decision: "cancel" };
    } else {
      return;
    }
    session.prompt = null;
    this.promptLastId = null;
    this.promptSending = false;
    this.promptAnswers = {};
    this.promptQuestionIndex = 0;
    this.sendSessionCommand(session, thread, { cmd: "respond", id: prompt.id, response: commandResponse }, cx);
    this.publishChatAgents(cx);
    cx.notify();
  }

  submitSecretPrompt(cx) {
    const ctx = this.currentContext();
    const thread = this.activeThread(ctx);
    const prompt = this.activePrompt(thread);
    if (!prompt || !prompt.secret) return;
    const val = this.secretValue;
    this.secretValue = "";
    try { this.secretInput?.set_value(""); } catch {}
    this.respondToPrompt(cx, prompt, { type: "feedback", text: val });
  }

  toggleQuestionOption(prompt, qIdx, optIdx, cx) {
    const questions = Array.isArray(prompt?.questions) ? prompt.questions : [];
    const q = questions[qIdx];
    if (!q) return;
    if (!this.promptAnswers || typeof this.promptAnswers !== "object") this.promptAnswers = {};
    const qId = q.id || `q-${qIdx}`;
    const prev = this.promptAnswers[qId] ?? { selectedIndices: [], customText: "" };
    if (q.multiSelect) {
      const set = new Set(prev.selectedIndices);
      if (set.has(optIdx)) set.delete(optIdx);
      else set.add(optIdx);
      this.promptAnswers = {
        ...this.promptAnswers,
        [qId]: { selectedIndices: [...set].sort((a, b) => a - b), customText: "" },
      };
      cx.notify();
      return;
    }
    this.promptAnswers = {
      ...this.promptAnswers,
      [qId]: { selectedIndices: [optIdx], customText: "" },
    };
    if (qIdx + 1 < questions.length) {
      this.promptQuestionIndex = qIdx + 1;
      cx.notify();
      return;
    }
    this.respondToPrompt(cx, prompt, {
      type: "question-answers",
      answers: this.promptAnswers,
    });
  }

  submitQuestionAnswers(prompt, cx) {
    if (!prompt) return;
    const questions = Array.isArray(prompt.questions) ? prompt.questions : [];
    const q = questions[this.promptQuestionIndex];
    if (q && this.draft.trim()) {
      const qId = q.id || `q-${this.promptQuestionIndex}`;
      this.promptAnswers = {
        ...this.promptAnswers,
        [qId]: { selectedIndices: [], customText: this.draft.trim() },
      };
      this.clearComposer();
    }
    if (this.promptQuestionIndex + 1 < questions.length) {
      this.promptQuestionIndex += 1;
      cx.notify();
      return;
    }
    this.respondToPrompt(cx, prompt, {
      type: "question-answers",
      answers: this.promptAnswers,
    });
  }

  consumeChatLaunch(cx) {
    const launch = shared("chat.launch");
    if (!launch || typeof launch !== "object" || !launch.id) return;
    if (this.lastLaunchId === launch.id) return;
    this.lastLaunchId = launch.id;
    try { setShared("chat.launch", null); } catch {}
    const ctx = this.currentContext();
    const prefs = this.effectivePrefs();
    const provider = launch.provider === "codex" ? "codex" : "claude";
    const provInfo = this.catalog?.providers?.find(p => p.id === provider);
    const permissionMode = typeof launch.permissionMode === "string"
      ? (launch.permissionMode || provInfo?.defaultMode || "")
      : (prefs.permissionMode || provInfo?.defaultMode || "acceptEdits");
    const model = launch.model || "";
    const effort = launch.effort || prefs.effort || "high";
    const cwd = launch.cwd || ctx.cwd || "";
    const machine = launch.machine ?? ctx.machine ?? null;
    const prompt = String(launch.prompt ?? "").trim();
    const files = Array.isArray(launch.attachments)
      ? launch.attachments.map(normalizeAttachment).filter(Boolean)
      : [];
    const title = deriveThreadTitle(prompt || baseName(cwd) || "New chat");
    if (launch.createTab) {
      this.consumeRunnerLaunch(launch, { ctx, provider, permissionMode, model, effort, cwd, machine, prompt, files, title }, cx);
      return;
    }
    // Reuse the empty thread a scope auto-creates on first render.
    const existing = this.findThread(ctx);
    let thread;
    if (existing && (existing.messages?.length ?? 0) === 0) {
      thread = existing;
      thread.title = title;
      thread.cwd = cwd;
      thread.machine = machine;
      thread.provider = provider;
      thread.model = model;
      thread.effort = effort;
      thread.permissionMode = permissionMode;
      thread.sessionId = null;
      thread.bannerError = null;
      thread.trusted = false;
      thread.tabId = ctx.tabId;
      thread.updatedAt = Date.now();
    } else {
      thread = createThread({
        scopeKey: ctx.scopeKey,
        terminalId: null,
        spaceId: ctx.spaceId,
        tabId: ctx.tabId,
        cwd,
        machine,
        prefs: { provider, model, effort, permissionMode },
      });
      thread.title = title;
      this.threads.unshift(thread);
    }
    thread.agentVisible = true;
    thread.finishedAt = null;
    thread.seenAt = null;
    this.activeMap[ctx.scopeKey] = thread.id;
    if (ctx.tabId) run("tab.rename", { id: ctx.tabId, name: title });
    this.persist();
    if (prompt || files.length) {
      this.sendCurrent(cx, prompt, { attachments: files });
    } else {
      try { this.input.focus(); } catch {}
    }
    this.publishChatAgents();
    cx.notify();
  }

  async writeRunnerFile(machine, path, text) {
    if (!machine) {
      const existing = await readTextFile(path).catch(() => null);
      await writeTextFile(path, text, existing);
      return;
    }
    await this.writeRemoteFile(machine, path, text);
  }

  consumeRunnerLaunch(launch, args, cx) {
    const { provider, permissionMode, model, effort, cwd, machine, prompt, files, title } = args;
    const existingSpaceId = launch.existingSpaceId || "";
    cx.spawn(async cx => {
      try {
        const { runDir, script, fifo, log } = await this.prepareRunnerFiles(machine, launch.id || makeId("run"));
        const runnerArgv = ["python3", "-u", script, ...bridgeArgs({
          provider, cwd, model, effort, permissionMode, resumeId: "", fifoPath: fifo, logPath: log,
        })];
        const beforeTabIds = new Set();
        for (const sp of spaces() ?? []) for (const tb of sp.tabs ?? []) beforeTabIds.add(tb.id);
        const beforeTerminals = new Set((terminals() ?? []).map(t => t?.address).filter(Boolean));
        if (existingSpaceId) {
          run("tab.new", { space: existingSpaceId, folder: cwd, argv: runnerArgv, focus: true });
        } else {
          run("space.new", { machine: machine ?? "", folder: cwd, argv: runnerArgv, focus: true });
        }
        let tab = null;
        let space = null;
        const maxWait = machine ? 300 : 120;
        for (let i = 0; i < maxWait && !tab; i++) {
          const all = spaces() ?? [];
          if (existingSpaceId) {
            const sp = all.find(s => s.id === existingSpaceId);
            const found = (sp?.tabs ?? []).find(tb => !beforeTabIds.has(tb.id));
            if (found) { tab = found; space = sp; }
          } else {
            for (const sp of all) {
              const found = (sp.tabs ?? []).find(tb => !beforeTabIds.has(tb.id));
              if (found) { tab = found; space = sp; break; }
            }
          }
          if (!tab) await cx.sleep(50);
        }
        if (!tab || !space) throw new Error("The chat tab did not appear");
        const localTab = this.stripMachineId(tab.id, machine);
        const localSpace = this.stripMachineId(space.id, machine);
        let term = null;
        for (let i = 0; i < maxWait && !term; i++) {
          const recs = (terminals() ?? []).filter(t => t && t.state === "live" && this.addressMatchesMachine(t.address, machine));
          term = recs.find(t =>
            t.labels?.["herdr.tab"] === localTab
            && (!t.labels?.["herdr.space"] || t.labels?.["herdr.space"] === localSpace)
          ) ?? null;
          if (!term) {
            const fresh = recs.filter(t => !beforeTerminals.has(t.address));
            if (fresh.length === 1) term = fresh[0];
          }
          if (!term) await cx.sleep(50);
        }
        const scopeKey = `tab:${tab.id}`;
        // Reuse any empty "New chat" thread auto-created by render() while tab.new settled.
        const autoEmpty = this.threads.find(t =>
          threadScopeKey(t) === scopeKey && (t.messages?.length ?? 0) === 0 && !t.agentVisible && !t.chatTerminal
        ) ?? null;
        let thread;
        if (autoEmpty) {
          thread = autoEmpty;
          thread.spaceId = space.id;
          thread.tabId = tab.id;
          thread.cwd = cwd;
          thread.machine = machine;
          thread.sessionId = null;
          thread.bannerError = null;
          thread.trusted = false;
          thread.updatedAt = Date.now();
        } else {
          thread = createThread({
            scopeKey,
            terminalId: null,
            spaceId: space.id,
            tabId: tab.id,
            cwd,
            machine,
            prefs: { provider, model, effort, permissionMode },
          });
          this.threads.unshift(thread);
        }
        thread.title = title;
        thread.agentVisible = true;
        thread.finishedAt = null;
        thread.seenAt = null;
        thread.provider = provider;
        thread.model = model;
        thread.effort = effort;
        thread.permissionMode = permissionMode;
        if (term?.address) {
          thread.chatTerminal = term.address;
          thread.chatTerminalDetached = false;
          thread.chatFifo = fifo;
          thread.chatLog = log;
          thread.chatRunDir = runDir;
          thread.chatScript = script;
          this.freshRunnerThreads.add(thread.id);
          const meta = this.runnerMetaOf(thread);
          if (meta) this.tabRunnerMeta.set(tab.id, meta);
        }
        this.activeMap[scopeKey] = thread.id;
        if (!existingSpaceId) run("space.select", { id: space.id });
        run("tab.select", { id: tab.id });
        run("tab.rename", { id: tab.id, name: title });
        run("layout.select", { stack: "work-mode", child: "chat" });
        setShared("work.mode", "chat");
        this.persist();
        this.publishChatAgents();
        cx.notify();
        if (term?.address && typeof hc === "function") {
          cx.spawn(async () => {
            try {
              await hc(["label", term.address, "herdr.chat=1", `herdr.chat.thread=${thread.id}`, `herdr.chat.run=${runDir}`]);
            } catch {}
          });
        }
        const launchCtx = {
          scopeKey,
          terminalId: null,
          tabId: tab.id,
          spaceId: space.id,
          spaceName: space.name ?? "Workspace",
          terminalName: title,
          branch: space.branch ?? null,
          cwd,
          machine,
        };
        if (prompt || files.length) {
          this.sendCurrent(cx, prompt, { attachments: files, thread, ctx: launchCtx });
        } else {
          try { this.input.focus(); } catch {}
          // Pre-warm the provider inside the hc terminal if the folder is already trusted,
          // so `claude` / `codex` is running immediately under hc just like Terminal mode.
          if (thread.chatTerminal) {
            const check = await this.ensureTrustCheck(provider, thread, launchCtx);
            if (check.trusted && this.threads.includes(thread) && !this.sessionFor(thread)) {
              thread.trusted = true;
              const session = this.ensureSession(thread, cx);
              if (session) {
                this.sendSessionCommand(session, thread, {
                  cmd: "start",
                  model,
                  effort,
                  permissionMode,
                }, cx);
              }
            }
          }
        }
        this.publishChatAgents();
        cx.notify();
      } catch (err) {
        notify({ title: "Could not start chat", body: String(err?.message ?? err), level: "error" });
      }
    });
  }

  chatLayoutRoot() {
    try {
      const l = layout();
      return l?.root ?? l ?? null;
    } catch {
      return null;
    }
  }

  isChatViewShown() {
    const node = findLayoutNode(this.chatLayoutRoot(), "work-mode");
    return Boolean(node && node.active === "chat");
  }

  threadStatus(thread) {
    if (!thread) return "idle";
    const session = this.sessionFor(thread);
    if (session?.prompt || this.trustPrompts.get(thread.id)) return "blocked";
    if (session?.running || session?.starting) return "working";
    const last = thread.messages?.[thread.messages.length - 1];
    if (last && last.role === "assistant" && last.streaming) return "working";
    if (thread.finishedAt && thread.finishedAt > (thread.seenAt ?? 0)) return "done";
    return "idle";
  }

  chatAgentRecords() {
    const allSpaces = spaces();
    const spaceById = new Map(allSpaces.map(s => [s.id, s]));
    const tabById = new Map();
    const tabSpace = new Map();
    for (const space of allSpaces) {
      for (const tab of space.tabs ?? []) {
        tabById.set(tab.id, tab);
        tabSpace.set(tab.id, space);
      }
    }
    const termByAddr = new Map((terminals() ?? []).filter(t => t && t.address).map(t => [t.address, t]));
    const ctx = this.currentContext();
    const chatVisible = this.isChatViewShown();
    const activeThread = this.findThread(ctx);
    const out = [];
    for (const thread of this.threads) {
      if (!thread.agentVisible) continue;
      const tabId = thread.tabId || (typeof thread.scopeKey === "string" && thread.scopeKey.startsWith("tab:") ? thread.scopeKey.slice(4) : null);
      if (!tabId) continue;
      const tab = tabById.get(tabId);
      if (!tab) continue;
      const space = tabSpace.get(tabId);
      const status = this.threadStatus(thread);
      if (thread._agentStatus !== status) {
        thread._agentStatus = status;
        thread.statusSince = Date.now();
      }
      const provider = thread.provider === "codex" ? "codex" : "claude";
      const termRec = thread.chatTerminal ? termByAddr.get(thread.chatTerminal) : null;
      const pinned = thread.pinned !== undefined
        ? Boolean(thread.pinned)
        : Boolean(termRec?.labels?.["herdr.pinned"]);
      out.push({
        address: `chat:${thread.id}`,
        chat: true,
        threadId: thread.id,
        scopeKey: thread.scopeKey,
        tab: tabId,
        space: space?.id ?? thread.spaceId ?? "__global__",
        space_name: space?.name ?? "Workspace",
        tab_name: tab.name ?? thread.title,
        title: thread.title || "New chat",
        cwd: thread.cwd || "",
        machine: thread.machine ?? space?.machine ?? null,
        provider,
        app: provider === "codex" ? "codex" : "claude-code",
        program: {
          key: provider,
          name: provider === "codex" ? "Codex" : "Claude Code",
          icon: provider === "codex" ? "icons/codex.svg" : "icons/claude.svg",
          tint: false,
        },
        status,
        since: thread.statusSince ?? thread.updatedAt ?? Date.now(),
        seq: thread.updatedAt ?? 0,
        pinned,
        focused: chatVisible && tabId === ctx.tabId && activeThread?.id === thread.id,
        labels: termRec?.labels ?? {},
        pane: null,
        terminal: thread.chatTerminal || null,
      });
    }
    return out;
  }

  publishChatAgents(cx = null) {
    if (checking()) return;
    this.pruneClosedChatTabs(cx);
    const list = this.chatAgentRecords();
    const sig = JSON.stringify(list.map(a => [a.address, a.title, a.status, a.tab, a.space, a.focused, a.cwd, a.provider, a.pinned, a.terminal]));
    if (sig === this.chatAgentsSig) return;
    this.chatAgentsSig = sig;
    try { setShared("chat.agents", list); } catch {}
  }

  // Closing a tab (its ×, the tab menu, a space, the picker) must end that
  // tab's chat threads the same way the sidebar × does; otherwise their bridge
  // processes would keep running with no tab or row to reach them.
  pruneClosedChatTabs(cx = null) {
    if (checking() || this.pruningChatTabs) return;
    this.pruningChatTabs = true;
    try {
      const tabIds = new Set();
      for (const space of spaces() ?? []) for (const tab of space.tabs ?? []) tabIds.add(tab.id);
      const gone = this.threads.filter(thread => {
        if (!thread.agentVisible) return false;
        const tabId = thread.tabId || (typeof thread.scopeKey === "string" && thread.scopeKey.startsWith("tab:") ? thread.scopeKey.slice(4) : null);
        return Boolean(tabId) && !tabIds.has(tabId);
      });
      if (!gone.length) return;
      // Deleting the last tab closes the space. In Chat mode keep the newest
      // conversation open in the global workspace instead of wiping it, then
      // attach it to the next tab that opens.
      const keep = !tabIds.size && this.isChatViewShown()
        ? [...gone].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0] ?? null
        : null;
      for (const thread of gone) {
        if (thread === keep) continue;
        this.stopSessionProcess(thread.id, cx, { stopped: true });
        this.trustPrompts.delete(thread.id);
        this.pendingTrustSends.delete(thread.id);
        this.threads = this.threads.filter(t => t.id !== thread.id);
        if (thread.chatTerminalDetached && thread.chatTerminal) {
          this.killDetachedRunnerIfUnused(thread.chatTerminal);
        }
        const scope = threadScopeKey(thread);
        if (this.activeMap[scope] === thread.id) {
          const next = this.scopeThreads(scope)[0];
          if (next) this.activeMap[scope] = next.id;
          else delete this.activeMap[scope];
        }
      }
      if (keep) {
        const oldScope = threadScopeKey(keep);
        if (this.activeMap[oldScope] === keep.id) delete this.activeMap[oldScope];
        keep.scopeKey = "space:__global__";
        keep.spaceId = "__global__";
        keep.tabId = null;
        keep.agentVisible = false;
        keep.carried = true;
        keep.chatTerminal = null;
        keep.chatFifo = null;
        keep.chatLog = null;
        keep.chatRunDir = null;
        keep.chatScript = null;
        this.activeMap["space:__global__"] = keep.id;
        this.carriedThreadId = keep.id;
      }
      for (const thread of gone) {
        const tabId = thread.tabId || (typeof thread.scopeKey === "string" && thread.scopeKey.startsWith("tab:") ? thread.scopeKey.slice(4) : null);
        if (tabId) this.tabRunnerMeta.delete(tabId);
      }
      this.cleanupOrphanTransports();
      this.chatAgentsSig = "";
      this.persist();
    } finally {
      this.pruningChatTabs = false;
    }
  }

  reattachCarriedThread(ctx) {
    if (!ctx?.tabId || (!this.carriedThreadId && !this.threads.some(t => t.carried))) return;
    const id = this.carriedThreadId || this.threads.find(t => t.carried)?.id;
    const thread = this.threads.find(t => t.id === id);
    this.carriedThreadId = null;
    if (!thread) return;
    const oldScope = threadScopeKey(thread);
    if (oldScope === ctx.scopeKey) return;
    thread.scopeKey = ctx.scopeKey;
    thread.tabId = ctx.tabId;
    thread.spaceId = ctx.spaceId;
    thread.agentVisible = true;
    thread.carried = false;
    if (this.activeMap[oldScope] === thread.id) delete this.activeMap[oldScope];
    this.activeMap[ctx.scopeKey] = thread.id;
    this.chatAgentsSig = "";
    this.persist();
  }

  killDetachedRunnerIfUnused(address) {
    if (!address || typeof hc !== "function") return;
    const stillUsed = this.threads.some(t => t.chatTerminal === address);
    if (stillUsed) return;
    const hasPane = (panes() ?? []).some(p => p && p.terminal === address);
    if (hasPane) return;
    hc(["kill", address]).catch(() => {});
  }

  pinChatAgent(cx) {
    const req = shared("chat.pinAgent");
    if (!req || typeof req !== "object" || !req.threadId) return;
    try { setShared("chat.pinAgent", null); } catch {}
    const thread = this.threads.find(t => t.id === req.threadId);
    if (!thread) return;
    thread.pinned = Boolean(req.pinned);
    if (thread.chatTerminal && typeof hc === "function") {
      hc(["label", thread.chatTerminal, `herdr.pinned=${thread.pinned ? "1" : ""}`]).catch(() => {});
    }
    this.persist();
    this.publishChatAgents(cx);
    cx?.notify();
  }

  focusChatAgent(cx) {
    const req = shared("chat.focusAgent");
    if (req) {
      if (typeof req !== "object" || !req.threadId) return;
      try { setShared("chat.focusAgent", null); } catch {}
    }
    // A notification's action runs the command with no request: it opens the
    // latest finished chat.
    const id = (req && req.threadId) || this.lastFinishedThreadId;
    const thread = id ? this.threads.find(t => t.id === id) : null;
    if (!thread) return;
    const scope = threadScopeKey(thread);
    this.activeMap[scope] = thread.id;
    // Show the conversation too, as a sidebar click does.
    const tabId = thread.tabId || (typeof thread.scopeKey === "string" && thread.scopeKey.startsWith("tab:") ? thread.scopeKey.slice(4) : null);
    const spaceId = thread.spaceId;
    if (spaceId && spaceId !== "__global__" && spaces().some(s => s.id === spaceId)) run("space.select", { id: spaceId });
    if (tabId) run("tab.select", { id: tabId });
    run("layout.select", { stack: "work-mode", child: "chat" });
    if (typeof setShared === "function") setShared("work.mode", "chat");
    thread.seenAt = Date.now();
    if (thread.finishedAt && thread.seenAt < thread.finishedAt) thread.seenAt = thread.finishedAt;
    this.persist();
    this.publishChatAgents();
    try { this.input.focus(); } catch {}
    cx?.notify();
  }

  closeChatAgent(cx) {
    const req = shared("chat.closeAgent");
    if (!req || typeof req !== "object" || !req.threadId) return;
    try { setShared("chat.closeAgent", null); } catch {}
    const thread = this.threads.find(t => t.id === req.threadId);
    if (!thread) return;
    const scope = threadScopeKey(thread);
    const tabId = thread.tabId || (typeof thread.scopeKey === "string" && thread.scopeKey.startsWith("tab:") ? thread.scopeKey.slice(4) : null);
    this.stopSessionProcess(thread.id, cx, { stopped: true });
    this.trustPrompts.delete(thread.id);
    this.pendingTrustSends.delete(thread.id);
    this.threads = this.threads.filter(t => t.id !== thread.id);
    if (this.activeMap[scope] === thread.id) {
      const next = this.scopeThreads(scope)[0];
      if (next) this.activeMap[scope] = next.id;
      else delete this.activeMap[scope];
    }
    if (tabId) {
      const otherThreads = this.threads.some(t => t.agentVisible && (t.tabId || (typeof t.scopeKey === "string" && t.scopeKey.startsWith("tab:") ? t.scopeKey.slice(4) : null)) === tabId);
      const chatTerminals = new Set(this.threads.map(t => t.chatTerminal).filter(Boolean));
      if (thread.chatTerminal) chatTerminals.add(thread.chatTerminal);
      const terminalAgentInTab = (agents() ?? []).some(a => a && a.tab === tabId && !chatTerminals.has(a.address));
      const tabStillExists = spaces().some(s => (s.tabs ?? []).some(tab => tab.id === tabId));
      if (tabStillExists && !otherThreads && !terminalAgentInTab) {
        run("tab.close", { id: tabId });
        this.tabRunnerMeta.delete(tabId);
      }
    }
    if (thread.chatTerminalDetached && thread.chatTerminal) {
      this.killDetachedRunnerIfUnused(thread.chatTerminal);
    }
    this.cleanupOrphanTransports();
    this.persist();
    this.publishChatAgents();
    cx?.notify();
  }

  displayedMessages(ctx, thread, termInfo) {
    return thread?.messages ?? [];
  }

  openFullTerminal() {
    const ctx = this.currentContext();
    const thread = this.findThread(ctx);
    run("layout.select", { stack: "work-mode", child: "main" });
    if (typeof setShared === "function") setShared("work.mode", "main");
    if (thread?.chatTerminalDetached && thread.chatTerminal) {
      const hasPane = (panes() ?? []).some(p => p && p.terminal === thread.chatTerminal);
      if (!hasPane) run("terminal.peek", { terminal: thread.chatTerminal });
    }
  }

  dispatchUserMessage(thread, ctx, text, files, opts, cx) {
    const prefs = this.effectivePrefs();
    const provider = thread.provider || prefs.provider;
    const model = thread.model || "";
    const effort = thread.effort || prefs.effort;
    const permissionMode = thread.permissionMode || prefs.permissionMode;

    thread.provider = provider;
    thread.model = model;
    thread.effort = effort;
    thread.permissionMode = permissionMode;
    thread.cwd = thread.cwd || ctx.cwd || "";
    thread.machine = thread.machine ?? ctx.machine ?? null;
    thread.bannerError = null;
    const previousTitle = thread.title;
    if (!thread.messages.length || thread.title === "New chat") {
      thread.title = deriveThreadTitle(text || files[0]?.name || baseName(files[0]?.path));
      const tabId = thread.tabId || (typeof thread.scopeKey === "string" && thread.scopeKey.startsWith("tab:") ? thread.scopeKey.slice(4) : null);
      if (tabId && thread.title !== previousTitle) {
        const tab = (spaces() ?? []).flatMap(s => s.tabs ?? []).find(t => t.id === tabId);
        if (tab && (!tab.named || tab.name === previousTitle || /^\d+$/.test(tab.name))) run("tab.rename", { id: tabId, name: thread.title });
      }
    }
    const now = Date.now();
    thread.updatedAt = now;

    thread.agentVisible = true;
    const existing = this.sessionFor(thread);
    if (existing && existing.running) {
      // Submit immediately into the running turn (steer) instead of holding a
      // client-side queue; the bridge interrupts/stears the provider and emits
      // events for the new turn under a fresh turn id.
      this.steerRunningTurn(existing, thread, text, files, model, effort, permissionMode, opts, cx);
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
      retry: null,
      streaming: true,
      provider,
      model,
      effort,
      at: now,
      durationMs: 0,
    };
    thread.messages.push(assistantMsg);

    if (opts?.overridePrompt === null) this.clearComposer();
    this.pickerOpen = false;
    this.historyOpen = false;
    this.modeOpen = false;
    this.requestScrollBottom(false);
    this.persist();
    cx.notify();

    const session = this.ensureSession(thread, cx);
    if (!session) {
      assistantMsg.streaming = false;
      assistantMsg.error = thread.bannerError || "Failed to start chat session";
      thread.bannerError = assistantMsg.error;
      this.persist();
      cx.notify();
      return;
    }
    this.beginTurn(session, thread, assistantMsg, text, files, model, effort, permissionMode, cx);
    this.publishChatAgents();
  }

  steerRunningTurn(session, thread, text, files, model, effort, permissionMode, opts, cx) {
    const now = Date.now();
    const prev = session.assistantMsg;
    if (session.turnState) this.syncAssistantFromTurn(session, thread);
    if (prev) {
      prev.streaming = false;
      prev.retry = null;
      for (const w of prev.work ?? []) {
        if (w.status === "running") w.status = "done";
      }
      if (!prev.text && !(prev.work?.length) && !prev.proposedPlan && !prev.error) prev.text = "*Stopped.*";
      prev.durationMs = Math.max(0, now - (session.turnStartedAt || prev.at || now));
      prev.at = now;
    }
    if (session.turnId) {
      if (!session.staleTurnIds) session.staleTurnIds = new Set();
      session.staleTurnIds.add(session.turnId);
    }
    session.assistantMsg = null;
    session.turnState = null;
    session.prompt = null;
    if (this.promptLastId) this.promptLastId = null;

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
      retry: null,
      streaming: true,
      provider: thread.provider,
      model,
      effort,
      at: now,
      durationMs: 0,
    };
    thread.messages.push(assistantMsg);
    thread.updatedAt = now;

    if (opts?.overridePrompt === null) this.clearComposer();
    this.pickerOpen = false;
    this.historyOpen = false;
    this.modeOpen = false;
    this.requestScrollBottom(false);

    session.assistantMsg = assistantMsg;
    session.turnState = createTurnState();
    session.turnId = assistantMsg.id;
    session.turnStartedAt = now;
    session.running = true;
    session.starting = !session.ready;
    session.stopping = false;
    session.lastError = null;
    this.persist();
    cx.notify();
    this.sendSessionCommand(session, thread, {
      cmd: "steer",
      turnId: assistantMsg.id,
      text,
      attachments: files,
      model,
      effort,
      permissionMode,
    }, cx);
    this.publishChatAgents();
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

  rawPrefs() {
    return {
      provider: this.prefs.provider || "claude",
      model: this.prefs.model || "",
      effort: this.prefs.effort || "high",
      permissionMode: this.prefs.permissionMode || "acceptEdits",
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
    const r = await exec("sh", ["-c", 'printf "%s" "$HOME"'], { on: machine, timeout: 5000 }).catch(() => null);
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

      // Fill missing model choices from the discovered provider defaults.
      for (const th of this.threads) {
        const provDefault = this.catalog.providers.find(p => p.id === th.provider)?.defaultModel || this.prefs.model;
        if (!th.model) th.model = provDefault;
        if (!th.messages.length && !th.effort) th.effort = this.prefs.effort;
        if (!th.messages.length && !th.permissionMode) th.permissionMode = this.prefs.permissionMode;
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

  ensureGitRefs(cx, ctx) {
    if (checking() || !ctx?.cwd) return;
    const key = `${ctx.machine ?? ""}:${ctx.cwd}`;
    if (this.gitRefsCache.has(key)) return;
    this.gitRefsCache.set(key, []);
    cx.spawn(async cx => {
      const refs = [];
      try {
        const logRes = await exec("git", ["log", "-n", "12", "--pretty=format:%h\t%s"], {
          cwd: ctx.cwd,
          on: ctx.machine,
          timeout: 5000,
        });
        if (logRes.code === 0 && logRes.stdout.trim()) {
          for (const line of logRes.stdout.split(/\r?\n/)) {
            const [hash, subject] = line.split("\t");
            if (hash) refs.push({ id: hash, label: `#${hash}`, description: subject || "commit", kind: "commit" });
          }
        }
      } catch {}
      try {
        const brRes = await exec("git", ["branch", "--format=%(refname:short)"], {
          cwd: ctx.cwd,
          on: ctx.machine,
          timeout: 5000,
        });
        if (brRes.code === 0 && brRes.stdout.trim()) {
          for (const br of brRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, 12)) {
            refs.push({ id: `branch:${br}`, label: `#${br}`, description: "branch", kind: "branch" });
          }
        }
      } catch {}
      this.gitRefsCache.set(key, refs);
      cx.notify();
    });
  }

  ensureGitStatus(cx, ctx, force = false) {
    if (checking() || !ctx?.cwd) return;
    const key = `${ctx.machine ?? ""}:${ctx.cwd}`;
    if (!force && this.gitStatusCache.has(key)) return;
    this.gitStatusCache.set(key, { loading: true, files: [] });
    cx.spawn(async cx => {
      let files = [];
      try {
        const r = await exec("git", ["status", "--porcelain"], {
          cwd: ctx.cwd,
          on: ctx.machine,
          timeout: 5000,
        });
        if (r.code === 0 && r.stdout.trim()) {
          files = r.stdout
            .split(/\r?\n/)
            .map(l => l.trimEnd())
            .filter(Boolean)
            .slice(0, 30);
        }
      } catch {}
      this.gitStatusCache.set(key, { loading: false, files });
      cx.notify();
    });
  }

  currentMenuItems() {
    if (!this.trigger) return [];
    const ctx = this.currentContext();
    const key = `${ctx.machine ?? ""}:${ctx.cwd}`;
    if (this.trigger.trigger === "@") {
      const files = (this.filesCache.get(key) ?? []).map(p => ({
        id: p,
        label: `@${p}`,
        description: "file",
        kind: "file",
      }));
      const threadItems = this.scopeThreads(ctx.scopeKey)
        .filter(th => th.title && th.title !== "New chat")
        .slice(0, 5)
        .map(th => ({
          id: `thread:${th.id}`,
          label: `@${th.title}`,
          description: "thread",
          kind: "thread",
          threadId: th.id,
        }));
      const modelItems = (this.catalog?.providers ?? []).flatMap(p =>
        (p.models ?? []).slice(0, 6).map(m => ({
          id: `model:${p.id}:${m.id}`,
          label: `@${m.id}`,
          description: `${p.name} model`,
          kind: "model",
          provider: p.id,
          modelId: m.id,
        }))
      );
      return filterItems([...files, ...threadItems, ...modelItems], this.trigger.query, 12);
    }
    if (this.trigger.trigger === "$") {
      const skills = this.skillsCache.get(key) ?? [];
      return filterItems(skills, this.trigger.query, 10);
    }
    if (this.trigger.trigger === "#") {
      const refs = this.gitRefsCache.get(key) ?? [];
      return filterItems(refs, this.trigger.query, 10);
    }
    if (this.trigger.trigger === "/") {
      const extra = this.commandsCache.get(key) ?? [];
      const merged = [...BUILTIN_COMMANDS, ...extra.filter(c => !BUILTIN_COMMANDS.some(b => b.id === c.id))];
      return filterItems(merged, this.trigger.query, 12);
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

  openFindBar(cx) {
    this.findOpen = true;
    this.pickerOpen = false;
    this.historyOpen = false;
    this.modeOpen = false;
    this.detailsOpen = false;
    this.stashOpen = false;
    try { this.findInput?.focus(); } catch {}
    cx.notify();
  }

  closeFindBar(cx) {
    this.findOpen = false;
    this.findQuery = "";
    this.findActiveIdx = 0;
    try { this.findInput?.set_value(""); } catch {}
    cx.notify();
  }

  currentFindMatches(ctx = null, thread = null) {
    if (!this.findOpen || !this.findQuery.trim()) return [];
    const c = ctx ?? this.currentContext();
    const th = thread ?? this.activeThread(c);
    return findTimelineMatches(th.messages ?? [], this.findQuery);
  }

  focusActiveFindMatch(cx) {
    const matches = this.currentFindMatches();
    if (!matches.length) return;
    const base = Number.isFinite(this.findActiveIdx) ? this.findActiveIdx : 0;
    const idx = ((base % matches.length) + matches.length) % matches.length;
    this.findActiveIdx = idx;
    const hit = matches[idx];
    if (!hit) return;
    if (hit.inWorkLog) this.expandedWork.add(hit.messageId);
    if (hit.inPlan) this.expandedPlans.add(hit.messageId);
    this.shouldScrollBottom = false;
    this.pendingScrollOffset = null;
    this.restoringOffset = null;
    this.pendingItemJump = true;
    this.timeline = { following: false, lastOffset: null, expectBottom: false };
    try { this.timelineScroll?.scroll_to_item(hit.messageIndex); } catch {}
    cx?.notify();
  }

  stepFindMatch(delta, cx) {
    const matches = this.currentFindMatches();
    if (!matches.length) return;
    const base = Number.isFinite(this.findActiveIdx) ? this.findActiveIdx : 0;
    this.findActiveIdx = (base + delta + matches.length) % matches.length;
    this.focusActiveFindMatch(cx);
  }

  startThreadRename(thread, cx) {
    this.renamingThread = true;
    try {
      this.renameInput?.set_value(thread?.title || "");
      this.renameInput?.focus();
    } catch {}
    cx.notify();
  }

  commitThreadRename(cx) {
    if (!this.renamingThread) return;
    this.renamingThread = false;
    const ctx = this.currentContext();
    const thread = this.activeThread(ctx);
    const next = String(this.renameInput?.value() ?? "").trim();
    if (next && thread) {
      thread.title = next.slice(0, 80);
      thread.updatedAt = Date.now();
      const tabId = thread.tabId || (typeof thread.scopeKey === "string" && thread.scopeKey.startsWith("tab:") ? thread.scopeKey.slice(4) : null);
      if (tabId) run("tab.rename", { id: tabId, name: thread.title });
      this.persist();
    }
    cx.notify();
  }

  scopeStash(scopeKey) {
    return this.stashByScope?.get(scopeKey) ?? [];
  }

  stashCurrentDraft(cx) {
    const ctx = this.currentContext();
    const text = this.draft.trim();
    const files = this.attachments.map(normalizeAttachment).filter(Boolean);
    const cites = [...(this.citations ?? [])];
    if (!text && !files.length && !cites.length) {
      this.stashOpen = !this.stashOpen;
      cx.notify();
      return;
    }
    if (!this.stashByScope) this.stashByScope = new Map();
    const list = this.stashByScope.get(ctx.scopeKey) ?? [];
    list.unshift({ id: makeId("stash"), text, attachments: files, citations: cites, at: Date.now() });
    this.stashByScope.set(ctx.scopeKey, list.slice(0, 15));
    saveStash(this.stashByScope);
    this.clearComposer();
    this.stashOpen = false;
    notify({ title: "Draft stashed", body: "Restore it anytime from the bookmark button.", level: "info" });
    cx.notify();
  }

  popStashedDraft(scopeKey, id, cx, removeAfter = true) {
    const list = this.stashByScope?.get(scopeKey) ?? [];
    const item = list.find(s => s.id === id);
    if (!item) return;
    this.draft = item.text || "";
    this.attachments = Array.isArray(item.attachments) ? [...item.attachments] : [];
    this.citations = Array.isArray(item.citations) ? [...item.citations] : [];
    try { this.input.set_value(this.draft); } catch {}
    if (removeAfter) {
      const next = list.filter(s => s.id !== id);
      if (next.length) this.stashByScope.set(scopeKey, next);
      else this.stashByScope.delete(scopeKey);
      saveStash(this.stashByScope);
    }
    this.stashOpen = false;
    try { this.input.focus(); } catch {}
    cx.notify();
  }

  deleteStashedDraft(scopeKey, id, cx) {
    const list = this.stashByScope?.get(scopeKey) ?? [];
    const next = list.filter(s => s.id !== id);
    if (next.length) this.stashByScope.set(scopeKey, next);
    else this.stashByScope.delete(scopeKey);
    saveStash(this.stashByScope);
    cx.notify();
  }

  addCitation(label, text, kind = "quote", cx) {
    const clean = String(text ?? "").trim();
    if (!clean) return;
    if (!this.citations) this.citations = [];
    this.citations = [
      ...this.citations,
      { id: makeId("cite"), label: label || "Quote", text: clean.slice(0, 1500), kind },
    ];
    try { this.input.focus(); } catch {}
    cx?.notify();
  }

  forkFromMessage(msgIndex, cx) {
    const ctx = this.currentContext();
    const thread = this.activeThread(ctx);
    const messages = thread.messages ?? [];
    const slice = messages.slice(0, msgIndex + 1).map(m => ({ ...m, streaming: false }));
    const forked = createThread({
      scopeKey: ctx.scopeKey,
      terminalId: null, // forked thread starts as an independent branch
      spaceId: ctx.spaceId,
      tabId: ctx.tabId,
      cwd: ctx.cwd,
      machine: ctx.machine,
      prefs: {
        provider: thread.provider,
        model: thread.model,
        effort: thread.effort,
        permissionMode: thread.permissionMode,
      },
    });
    forked.title = `${thread.title || "Chat"} (fork)`;
    this.applyTabRunnerMeta(forked);
    forked.messages = [
      ...slice,
      {
        id: makeId("sys"),
        role: "system",
        kind: "fork",
        title: `Forked from "${thread.title || "Chat"}"`,
        detail: `${slice.length} messages`,
        at: Date.now(),
      },
    ];
    forked.agentVisible = true;
    this.threads.unshift(forked);
    this.activeMap[ctx.scopeKey] = forked.id;
    this.requestScrollBottom(true);
    this.persist();
    this.publishChatAgents(cx);
    try { this.input.focus(); } catch {}
    cx.notify();
  }

  // ---- Voice Input (Dictation) & Read Aloud (TTS) ----

  toggleVoiceDictation(cx) {
    if (this.voiceActive) {
      this.stopVoiceDictation(cx, true);
    } else {
      this.startVoiceDictation(cx);
    }
  }

  startVoiceDictation(cx) {
    if (checking() || this.voiceActive || typeof streamStart !== "function") return;
    const platform = (typeof window === "function" ? window()?.platform : null) || "macos";
    const baseHome = typeof appHome === "function" ? appHome() : (typeof home === "function" ? `${home()}/.config/herdr-app` : "/tmp");
    const inv = buildDictationInvocation(baseHome, platform);

    this.voiceError = null;
    this.voicePartial = "";
    this.voiceReady = false;
    this.voiceStartedAt = Date.now();

    let sid;
    try {
      sid = streamStart(inv.command, inv.args, { stdin: inv.stdin, shell: inv.shell });
    } catch (err) {
      this.voiceError = String(err?.message ?? err ?? "Failed to start voice dictation");
      cx?.notify();
      return;
    }

    this.voiceStreamId = sid;
    this.voiceActive = true;
    cx?.notify();

    cx.spawn(async cx => {
      try {
        for (;;) {
          const ev = await streamNext(sid);
          if (!ev) break;
          if (this.voiceStreamId !== sid) break;

          if (ev.kind === "stdout") {
            const parsed = parseDictationEvent(ev.line);
            if (!parsed) continue;
            if (parsed.kind === "ready") {
              this.voiceReady = true;
              cx.notify();
            } else if (parsed.kind === "level") {
              const prev = Array.isArray(this.voiceLevels) ? this.voiceLevels : [];
              this.voiceLevels = [...prev.slice(1), Math.max(0.12, parsed.rms)];
              cx.notify();
            } else if (parsed.kind === "partial") {
              this.voicePartial = parsed.text;
              cx.notify();
            } else if (parsed.kind === "final") {
              if (parsed.text) {
                this.draft = appendTranscriptToDraft(this.draft, parsed.text);
                try { this.input.set_value(this.draft); } catch {}
              }
              this.voicePartial = "";
              cx.notify();
            } else if (parsed.kind === "error") {
              this.voiceError = parsed.message;
              cx.notify();
            }
          } else if (ev.kind === "error") {
            this.voiceError = ev.message || "Voice dictation process error";
            break;
          } else if (ev.kind === "exit") {
            break;
          }
        }
      } finally {
        if (this.voiceStreamId === sid) {
          this.voiceStreamId = null;
          this.voiceActive = false;
          this.voiceReady = false;
          if (this.voicePartial.trim()) {
            this.draft = appendTranscriptToDraft(this.draft, this.voicePartial);
            this.voicePartial = "";
            try { this.input.set_value(this.draft); } catch {}
          }
          cx.notify();
        }
      }
    });
  }

  stopVoiceDictation(cx, commit = true) {
    const sid = this.voiceStreamId;
    this.voiceStreamId = null;
    this.voiceActive = false;
    this.voiceReady = false;
    if (sid) {
      try { streamStop(sid); } catch {}
    }
    if (commit && this.voicePartial.trim()) {
      this.draft = appendTranscriptToDraft(this.draft, this.voicePartial);
      try {
        this.input.set_value(this.draft);
        this.input.focus();
      } catch {}
    }
    this.voicePartial = "";
    cx?.notify();
  }

  startReadAloud(id, text, cx) {
    if (checking() || typeof streamStart !== "function") return;
    if (this.ttsStreamId && this.ttsMsgId === id) {
      this.stopReadAloud(cx);
      return;
    }
    this.stopReadAloud(null);

    const platform = (typeof window === "function" ? window()?.platform : null) || "macos";
    const inv = buildTtsInvocation(text, platform, this.ttsRate || 1);
    if (!inv) return;

    let sid;
    try {
      sid = streamStart(inv.command, inv.args, { stdin: inv.stdin, shell: inv.shell });
    } catch (err) {
      notify({ title: "Read aloud failed", body: String(err?.message ?? err), level: "warning" });
      return;
    }

    this.ttsStreamId = sid;
    this.ttsMsgId = id;
    this.ttsText = String(text ?? "").trim();
    cx?.notify();

    cx.spawn(async cx => {
      try {
        for (;;) {
          const ev = await streamNext(sid);
          if (!ev) break;
          if (this.ttsStreamId !== sid) break;
          if (ev.kind === "exit" || ev.kind === "error") break;
        }
      } finally {
        if (this.ttsStreamId === sid) {
          this.ttsStreamId = null;
          this.ttsMsgId = null;
          this.ttsText = "";
          cx.notify();
        }
      }
    });
  }

  stopReadAloud(cx) {
    const sid = this.ttsStreamId;
    this.ttsStreamId = null;
    this.ttsMsgId = null;
    this.ttsText = "";
    if (sid) {
      try { streamStop(sid); } catch {}
    }
    cx?.notify();
  }

  cycleTtsRate(cx) {
    this.ttsRate = nextTtsRate(this.ttsRate || 1);
    if (this.ttsStreamId && this.ttsMsgId && this.ttsText) {
      const id = this.ttsMsgId;
      const text = this.ttsText;
      this.stopReadAloud(null);
      this.startReadAloud(id, text, cx);
      return;
    }
    cx?.notify();
  }

  // ---- Rich Markdown Artifact Actions (Table PNG, Mermaid PNG, HTML Browser) ----

  exportTablePng(table, palette, cx) {
    if (checking() || typeof writeTextFile !== "function" || typeof exec !== "function") return;
    const baseHome = typeof appHome === "function" ? appHome() : "/tmp";
    const stamp = Date.now();
    const dir = `${baseHome.replace(/\/+$/, "")}/data/attachments`;
    const svgPath = `${dir}/table-${stamp}.svg`;
    const pngPath = `${dir}/table-${stamp}.png`;
    const svgText = tableToSvg(table, palette);

    cx.spawn(async cx => {
      try {
        await exec("mkdir", ["-p", dir], { timeout: 4000 });
        await writeTextFile(svgPath, svgText, null);
        const r = await exec("sh", ["-c", EXPORT_SVG_TO_PNG_SCRIPT, "table-png", svgPath, pngPath], { timeout: 10000 });
        const line = (r.stdout || "").trim().split(/\r?\n/).pop() || "";
        const [kind, outPath] = line.split("\t");
        if (kind === "PNG" && outPath) {
          const staged = typeof stageImage === "function" ? stageImage(outPath) : null;
          if (staged?.preview) {
            this.lightboxImage = { preview: staged.preview, name: `table-${stamp}.png`, path: outPath };
          }
          notify({ title: "Table exported as PNG", body: outPath, level: "info" });
        } else {
          notify({ title: "Table exported as SVG", body: outPath || svgPath, level: "info" });
        }
      } catch (err) {
        notify({ title: "Table export failed", body: String(err?.message ?? err), level: "warning" });
      }
      cx.notify();
    });
  }

  renderMermaidPng(key, source, cx) {
    if (checking() || typeof writeTextFile !== "function" || typeof exec !== "function") return;
    const baseHome = typeof appHome === "function" ? appHome() : "/tmp";
    const dir = `${baseHome.replace(/\/+$/, "")}/data/attachments`;
    const stamp = Date.now();
    const mmdPath = `${dir}/mermaid-${stamp}.mmd`;
    const pngPath = `${dir}/mermaid-${stamp}.png`;

    cx.spawn(async cx => {
      try {
        await exec("mkdir", ["-p", dir], { timeout: 4000 });
        await writeTextFile(mmdPath, source + "\n", null);
        const r = await exec("mmdc", ["-i", mmdPath, "-o", pngPath, "-b", "transparent"], { timeout: 15000 });
        if (r.code !== 0) {
          notify({ title: "Mermaid CLI (mmdc) unavailable", body: "Showing built-in diagram view. Install @mermaid-js/mermaid-cli for PNG export.", level: "info" });
          return;
        }
        const staged = typeof stageImage === "function" ? stageImage(pngPath) : null;
        if (staged?.preview) {
          this.mermaidPngCache.set(key, staged.preview);
          this.lightboxImage = { preview: staged.preview, name: `mermaid-${stamp}.png`, path: pngPath };
        }
      } catch {
        notify({ title: "Mermaid CLI (mmdc) unavailable", body: "Install @mermaid-js/mermaid-cli for PNG rendering.", level: "info" });
      }
      cx.notify();
    });
  }

  openHtmlArtifactInBrowser(artifact, cx) {
    if (checking() || typeof writeTextFile !== "function" || typeof exec !== "function") return;
    const baseHome = typeof appHome === "function" ? appHome() : "/tmp";
    const dir = `${baseHome.replace(/\/+$/, "")}/data/attachments`;
    const ext = artifact.lang === "svg" ? "svg" : "html";
    const outPath = `${dir}/preview-${Date.now()}.${ext}`;
    const platform = (typeof window === "function" ? window()?.platform : null) || "macos";
    const opener = platform === "macos" ? "open" : platform === "windows" ? "cmd" : "xdg-open";
    const openArgs = platform === "windows" ? ["/c", "start", "", outPath] : [outPath];

    cx.spawn(async cx => {
      try {
        await exec("mkdir", ["-p", dir], { timeout: 4000 });
        await writeTextFile(outPath, artifact.source, null);
        await exec(opener, openArgs, { timeout: 5000 });
      } catch (err) {
        notify({ title: "Could not open preview", body: String(err?.message ?? err), level: "warning" });
      }
      cx.notify();
    });
  }

  commitSavePlan(cx) {
    const msgId = this.savingPlanFor;
    if (!msgId) return;
    const ctx = this.currentContext();
    const thread = this.activeThread(ctx);
    const messages = thread.messages ?? [];
    const msg = messages.find(m => m.id === msgId);
    const planMd = msg?.proposedPlan?.markdown;
    const rel = String(this.savePlanPath ?? "").trim();
    if (!planMd || !rel || !ctx.cwd) {
      this.savingPlanFor = null;
      cx.notify();
      return;
    }
    this.savingPlanFor = null;
    cx.notify();
    if (ctx.machine) {
      if (typeof cx?.write_to_clipboard === "function") cx.write_to_clipboard(planMd + "\n");
      notify({ title: "Plan copied", body: `Remote session (${ctx.machine}): copied to clipboard instead of writing locally`, level: "info" });
      return;
    }
    const targetPath = rel.startsWith("/") ? rel : `${ctx.cwd.replace(/\/+$/, "")}/${rel}`;
    if (typeof writeTextFile !== "function") return;
    cx.spawn(async cx => {
      try {
        const existing = await readTextFile(targetPath).catch(() => null);
        await writeTextFile(targetPath, planMd + "\n", existing);
        notify({ title: "Plan saved", body: rel, level: "info" });
      } catch (err) {
        notify({ title: "Could not save plan", body: String(err?.message ?? err), level: "warning" });
      }
      cx.notify();
    });
  }

  applyLiveSessionModel(provider, model, cx) {
    if (!model) return;
    const ctx = this.currentContext();
    const thread = this.activeThread(ctx);
    const session = this.sessionFor(thread);
    if (session) {
      this.sendSessionCommand(session, thread, { cmd: "set_model", model }, cx);
    }
    this.pickerOpen = false;
    cx?.notify();
  }

  stepPromptHistory(direction, cx) {
    const ctx = this.currentContext();
    const thread = this.activeThread(ctx);
    const messages = thread.messages ?? [];
    const userHistory = messages
      .filter(m => m.role === "user" && typeof m.text === "string" && m.text.trim())
      .map(m => m.text);
    const step = buildPromptHistoryStep(userHistory, this.promptHistoryNav, direction, this.draft);
    if (!step) return false;
    this.promptHistoryNav = step.navState;
    this.draft = step.text;
    try { this.input.set_value(step.text); } catch {}
    this.refreshTrigger();
    cx.notify();
    return true;
  }

  runBuiltinCommand(cmdId, cx) {
    const ctx = this.currentContext();
    const thread = this.activeThread(ctx);
    if (cmdId === "new") {
      this.startNewThread(cx);
      return;
    }
    if (cmdId === "clear") {
      this.stopSessionProcess(thread.id, cx, { stopped: false });
      this.trustPrompts.delete(thread.id);
      this.pendingTrustSends.delete(thread.id);
      thread.messages = [];
      thread.sessionId = null;
      thread.usage = null;
      thread.todos = [];
      thread.bannerError = null;
      thread.title = "New chat";
      thread.agentVisible = false;
      thread.finishedAt = null;
      thread.seenAt = null;
      thread.updatedAt = Date.now();
      this.persist();
      this.publishChatAgents();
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
    if (cmdId === "plan") {
      this.selectPermissionMode("plan", cx);
      return;
    }
    if (cmdId === "compact") {
      const session = this.sessionFor(thread);
      if (session) {
        this.sendSessionCommand(session, thread, { cmd: "compact" }, cx);
        return;
      }
      notify({ title: "No chat session to compact", body: "Send a message first to start this chat session.", level: "info" });
      return;
    }
    if (cmdId === "find") {
      this.openFindBar(cx);
      return;
    }
    if (cmdId === "stash") {
      this.stashCurrentDraft(cx);
      return;
    }
    if (cmdId === "fork") {
      const messages = thread.messages ?? [];
      let at = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role === "assistant" && !messages[i].streaming) { at = i; break; }
      }
      if (at < 0) {
        notify({ title: "Nothing to fork", body: "Complete a response first, then fork it.", level: "info" });
        return;
      }
      this.forkFromMessage(at, cx);
      return;
    }
    if (cmdId === "terminal") {
      this.openFullTerminal();
      return;
    }
    if (cmdId === "help") {
      thread.messages.push({
        id: makeId("msg"),
        role: "assistant",
        text: [
          "### Chat commands & shortcuts",
          "",
          "- **`@`** — mention workspace files, threads, or models",
          "- **`$`** — insert Claude/Codex skills",
          "- **`#`** — mention recent git commits or branches",
          "- **`/`** — `/new`, `/clear`, `/model`, `/effort`, `/mode`, `/plan`, `/compact`, `/find`, `/stash`, `/fork`, `/terminal`, `/help`",
          "- **`Enter`** to send · **`Shift+Enter`** for newline",
          "- **`Cmd/Ctrl+F`** find in thread · **`Cmd/Ctrl+K`** model picker · **`Cmd/Ctrl+Shift+M`** cycle mode · **`Cmd/Ctrl+Shift+E`** cycle effort · **`Cmd/Ctrl+Shift+S`** stash draft",
          "- **`↑`/`↓`** recall prompt history when input is empty · **`1`–`9`** answer active terminal approval/question prompts · **`Esc`** close popups / cancel prompt / stop",
        ].join("\n"),
        work: [],
        error: null,
        streaming: false,
        provider: thread.provider,
        model: "System",
        at: Date.now(),
      });
      this.requestScrollBottom(false);
      this.persist();
      cx.notify();
    }
  }

  clearComposer() {
    this.draft = "";
    this.attachments = [];
    this.citations = [];
    this.promptHistoryNav = { index: -1, savedDraft: "" };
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
    const thread = createThread({
      scopeKey: ctx.scopeKey,
      terminalId: null,
      spaceId: ctx.spaceId,
      tabId: ctx.tabId,
      cwd: ctx.cwd,
      machine: ctx.machine,
      prefs: this.rawPrefs(),
    });
    this.applyTabRunnerMeta(thread);
    this.threads.unshift(thread);
    this.activeMap[ctx.scopeKey] = thread.id;
    this.persist();
    this.input.focus();
    cx.notify();
  }

  switchThread(threadId, cx) {
    const ctx = this.currentContext();
    const thread = this.threads.find(t => t.id === threadId);
    this.activeMap[ctx.scopeKey] = threadId;
    if (thread) {
      thread.seenAt = Date.now();
      if (thread.finishedAt && thread.seenAt < thread.finishedAt) thread.seenAt = thread.finishedAt;
    }
    this.historyOpen = false;
    this.requestScrollBottom(true);
    this.persist();
    this.publishChatAgents();
    cx.notify();
  }

  deleteThread(threadId, cx) {
    this.stopSessionProcess(threadId, cx, { stopped: false });
    this.trustPrompts.delete(threadId);
    this.pendingTrustSends.delete(threadId);
    const removed = this.threads.find(t => t.id === threadId);
    this.threads = this.threads.filter(t => t.id !== threadId);
    const ctx = this.currentContext();
    if (this.activeMap[ctx.scopeKey] === threadId) {
      const next = this.scopeThreads(ctx.scopeKey)[0];
      if (next) this.activeMap[ctx.scopeKey] = next.id;
      else delete this.activeMap[ctx.scopeKey];
    }
    if (removed?.chatTerminal) {
      const tabId = removed.tabId || (typeof removed.scopeKey === "string" && removed.scopeKey.startsWith("tab:") ? removed.scopeKey.slice(4) : null);
      const sameTab = this.threads.some(t => t.agentVisible && tabId && (t.tabId || (typeof t.scopeKey === "string" && t.scopeKey.startsWith("tab:") ? t.scopeKey.slice(4) : null)) === tabId);
      if (!sameTab) {
        if (tabId) this.tabRunnerMeta.set(tabId, this.runnerMetaOf(removed));
        this.cleanupOrphanTransports();
      }
    }
    this.persist();
    this.publishChatAgents();
    cx.notify();
  }

  selectModel(provider, model, effort, cx) {
    const ctx = this.currentContext();
    const thread = this.activeThread(ctx);
    const changedProvider = (thread.provider || "") !== provider;
    const changedEffort = effort !== undefined && effort !== thread.effort;
    thread.provider = provider;
    thread.model = model;
    if (effort !== undefined) thread.effort = effort;

    const session = this.sessionFor(thread);
    if (session) {
      const nextProvider = provider === "codex" ? "codex" : "claude";
      if (changedProvider || session.provider !== nextProvider) {
        this.stopSessionProcess(thread.id, cx, { stopped: true });
        thread.sessionId = null;
      } else if (session.provider === "claude" && changedEffort && !session.running) {
        // Claude takes effort at launch; restart the bridge and resume the session on the next send.
        const sid = session.sessionId || thread.sessionId;
        this.stopSessionProcess(thread.id, cx, { stopped: false });
        thread.sessionId = sid;
      } else if (session.provider === "claude" && changedEffort) {
        session.model = model;
        session.effort = effort;
        session.restartOnIdle = true;
        this.sendSessionCommand(session, thread, { cmd: "set_model", model }, cx);
      } else {
        session.model = model;
        if (effort !== undefined) session.effort = effort;
        this.sendSessionCommand(session, thread, { cmd: "set_model", model }, cx);
      }
    } else if (changedProvider) {
      thread.sessionId = null;
    }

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
    const changed = thread.permissionMode !== mode;
    thread.permissionMode = mode;
    this.prefs.permissionMode = mode;
    this.modeOpen = false;
    const session = this.sessionFor(thread);
    if (session && changed) {
      const nextProvider = (thread.provider || this.effectivePrefs().provider) === "codex" ? "codex" : "claude";
      if (session.provider === "claude" && !session.running) {
        const sid = session.sessionId || thread.sessionId;
        this.stopSessionProcess(thread.id, cx, { stopped: false });
        thread.sessionId = sid;
      } else {
        session.permissionMode = mode;
        if (session.provider === "claude") session.restartOnIdle = true;
        this.sendSessionCommand(session, thread, { cmd: "set_permission_mode", mode }, cx);
      }
      void nextProvider;
    }
    this.persist();
    cx.notify();
  }

  stopThread(threadId, cx) {
    const thread = this.threads.find(t => t.id === threadId) ?? null;
    const session = this.sessions.get(threadId);
    if (!session) {
      if (thread) {
        const last = thread.messages[thread.messages.length - 1];
        if (last && last.role === "assistant" && last.streaming) {
          last.streaming = false;
          for (const w of last.work ?? []) {
            if (w.status === "running") w.status = "done";
          }
          if (!last.text && !last.error) last.text = "*Stopped.*";
          this.persist();
        }
      }
      cx?.notify();
      return;
    }
    if (!session.ready || !session.running) {
      this.stopSessionProcess(threadId, cx, { stopped: true });
      return;
    }
    if (session.stopping) return;
    session.stopping = true;
    const stopTurnId = session.turnId;
    if (thread) this.sendSessionCommand(session, thread, { cmd: "interrupt" }, cx);
    if (cx?.timer?.after) {
      cx.timer.after(2000, cx => {
        const still = this.sessions.get(threadId);
        if (still === session && still.running && still.turnId === stopTurnId) {
          this.stopSessionProcess(threadId, cx, { stopped: true });
        }
      });
    }
    cx?.notify();
  }

  formatCitationsPrefix(citations) {
    if (!Array.isArray(citations) || !citations.length) return "";
    return citations
      .map(c => {
        if (c.kind === "terminal") {
          return `[${c.label}]\n\`\`\`\n${c.text}\n\`\`\``;
        }
        const quoted = String(c.text ?? "")
          .split(/\r?\n/)
          .map(line => `> ${line}`)
          .join("\n");
        return `${quoted}`;
      })
      .join("\n\n");
  }

  sendCurrent(cx, overridePrompt = null, opts = {}) {
    const ctx = opts?.ctx ?? this.currentContext();
    const thread = opts?.thread ?? this.activeThread(ctx);

    const rawPrompt = overridePrompt !== null ? overridePrompt : this.draft;
    const rawText = String(rawPrompt ?? "").trim();
    const citePrefix = overridePrompt === null ? this.formatCitationsPrefix(this.citations) : "";
    const text = citePrefix ? (rawText ? `${citePrefix}\n\n${rawText}` : citePrefix) : rawText;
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

    // Route the composer's submitted text as the answer/feedback for an active structured prompt.
    const activePrompt = this.activePrompt(thread);
    if (activePrompt && overridePrompt === null && !files.length) {
      if (activePrompt.kind === "question" && Array.isArray(activePrompt.questions) && activePrompt.questions.length) {
        this.submitQuestionAnswers(activePrompt, cx);
        return;
      }
      if (activePrompt.kind === "approval" || activePrompt.kind === "plan-approval") {
        this.clearComposer();
        this.respondToPrompt(cx, activePrompt, { type: "feedback", text });
        return;
      }
      if (activePrompt.kind === "trust") return;
    }

    const provider = thread.provider || this.effectivePrefs().provider;
    const session = this.sessionFor(thread);
    if (session) {
      this.dispatchUserMessage(thread, ctx, text, files, { overridePrompt }, cx);
      return;
    }
    if (thread.trusted) {
      this.dispatchUserMessage(thread, ctx, text, files, { overridePrompt }, cx);
      return;
    }

    // Chat replaces the terminal's trust folder dialog: check once, then ask in chat.
    const pending = {
      threadId: thread.id,
      text,
      files,
      overridePrompt,
      savedDraft: overridePrompt === null ? {
        scopeKey: ctx.scopeKey,
        draft: String(this.draft ?? ""),
        attachments: [...this.attachments],
        citations: [...(this.citations ?? [])],
      } : null,
    };
    if (overridePrompt === null) this.clearComposer();
    cx.spawn(async cx => {
      const check = await this.ensureTrustCheck(provider, thread, ctx);
      if (check.trusted) {
        thread.trusted = true;
        const current = this.pendingTrustSends.get(thread.id);
        if (current === pending) this.pendingTrustSends.delete(thread.id);
        this.dispatchUserMessage(thread, ctx, text, files, { overridePrompt }, cx);
        return;
      }
      this.pendingTrustSends.set(thread.id, pending);
      const prompt = buildTrustPrompt({
        id: makeId("trust"),
        provider,
        path: check.path,
        cwd: thread.cwd || ctx.cwd || "",
      });
      this.trustPrompts.set(thread.id, prompt);
      this.syncPromptUiState(prompt);
      this.persist();
      this.publishChatAgents();
      cx.notify();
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
    const mod = Boolean(e.modifiers?.platform || e.modifiers?.control);
    const shift = Boolean(e.modifiers?.shift);

    // 1. Autocomplete trigger navigation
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

    // 2. Prompt history recall (ArrowUp/ArrowDown when composer is empty or actively cycling history)
    if (this.inputFocused && !this.trigger && !mod && (e.key === "up" || e.key === "down")) {
      const canCycle = !this.draft.trim() || this.promptHistoryNav.index >= 0;
      if (canCycle && this.stepPromptHistory(e.key, cx)) {
        cx.stop_propagation();
        return;
      }
    }

    // 3. Global Chat shortcuts (matching t3code)
    if (mod && !shift && e.key === "f") {
      this.openFindBar(cx);
      cx.stop_propagation();
      return;
    }
    if (mod && !shift && e.key === "k") {
      const ctx = this.currentContext();
      const thread = this.activeThread(ctx);
      this.pickerOpen = !this.pickerOpen;
      this.historyOpen = false;
      this.modeOpen = false;
      this.detailsOpen = false;
      this.stashOpen = false;
      if (this.pickerOpen) {
        this.pickerProvider = thread.provider || this.prefs.provider;
        try { this.pickerInput.focus(); } catch {}
      }
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (mod && shift && e.key === "m") {
      this.runBuiltinCommand("mode", cx);
      cx.stop_propagation();
      return;
    }
    if (mod && shift && e.key === "e") {
      this.runBuiltinCommand("effort", cx);
      cx.stop_propagation();
      return;
    }
    if (mod && shift && e.key === "s") {
      this.stashCurrentDraft(cx);
      cx.stop_propagation();
      return;
    }

    // 3b. Alt+Up / Alt+Down jump between conversation turns via Timeline Minimap
    if (Boolean(e.modifiers?.alt) && !mod && (e.key === "up" || e.key === "down")) {
      const ctx = this.currentContext();
      const thread = this.activeThread(ctx);
      const messages = thread.messages ?? [];
      const items = deriveMinimapItems(messages);
      if (items.length >= TIMELINE_MINIMAP_MIN_ITEMS) {
        const cur = this.minimapPinnedIndex ?? (items.length - 1);
        const nextIdx = Math.max(0, Math.min(items.length - 1, cur + (e.key === "up" ? -1 : 1)));
        this.jumpToMinimapItem(items[nextIdx], cx, 0);
        cx.stop_propagation();
        return;
      }
    }

    // 4. Number shortcuts 1-9 for active terminal prompt / AskUserQuestion when not typing in an input
    if (!this.inputFocused && !this.findOpen && !this.pickerOpen && !this.renamingThread && !mod && /^[1-9]$/.test(e.key)) {
      const ctx = this.currentContext();
      const thread = this.activeThread(ctx);
      const prompt = this.activePrompt(thread);
      if (prompt && !this.promptCollapsed && !this.promptSending) {
        const optIdx = Number.parseInt(e.key, 10) - 1;
        if (prompt.kind === "question" && Array.isArray(prompt.questions) && prompt.questions.length) {
          const qIdx = Number.isFinite(this.promptQuestionIndex) ? this.promptQuestionIndex : 0;
          const q = prompt.questions[qIdx];
          if (q && optIdx < (q.options?.length ?? 0)) {
            this.toggleQuestionOption(prompt, qIdx, optIdx, cx);
            cx.stop_propagation();
            return;
          }
        } else if (Array.isArray(prompt.options) && optIdx < prompt.options.length) {
          this.respondToPrompt(cx, prompt, { type: "option", optionIndex: optIdx });
          cx.stop_propagation();
          return;
        }
      }
    }

    // 5. Layered Escape dismissal
    if (e.key === "escape") {
      if (this.voiceActive) {
        this.stopVoiceDictation(cx, false);
        cx.stop_propagation();
        return;
      }
      if (this.minimapHoverIndex !== null) {
        this.minimapHoverIndex = null;
        cx.stop_propagation();
        cx.notify();
        return;
      }
      if (this.lightboxImage) {
        this.lightboxImage = null;
        cx.stop_propagation();
        cx.notify();
        return;
      }
      if (this.renamingThread) {
        this.renamingThread = false;
        cx.stop_propagation();
        cx.notify();
        return;
      }
      if (this.savingPlanFor) {
        this.savingPlanFor = null;
        cx.stop_propagation();
        cx.notify();
        return;
      }
      if (this.trigger) {
        this.trigger = null;
        cx.stop_propagation();
        cx.notify();
        return;
      }
      if (this.findOpen) {
        this.closeFindBar(cx);
        cx.stop_propagation();
        return;
      }
      if (this.pickerOpen || this.historyOpen || this.modeOpen || this.detailsOpen || this.stashOpen) {
        this.pickerOpen = false;
        this.historyOpen = false;
        this.modeOpen = false;
        this.detailsOpen = false;
        this.stashOpen = false;
        cx.stop_propagation();
        cx.notify();
        return;
      }
      const ctx = this.currentContext();
      const thread = this.activeThread(ctx);
      const prompt = this.activePrompt(thread);
      if (prompt && prompt.allowCancel) {
        this.respondToPrompt(cx, prompt, { type: "cancel" });
        cx.stop_propagation();
        return;
      }
      if (this.isThreadRunning(thread)) {
        this.stopThread(thread.id, cx);
        cx.stop_propagation();
      }
    }

    // 6. Cmd/Ctrl+Enter still sends (every send goes out immediately now).
    if (e.key === "enter" && mod) {
      this.sendCurrent(cx);
      cx.stop_propagation();
    }
    if (!this.inputFocused && e.key === "v" && mod) {
      this.pasteFromClipboard(cx);
      cx.stop_propagation();
    }
    if (!this.inputFocused && e.key === "c" && mod && this.selectedText) {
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

  activeUsage(ctx, thread) {
    return thread?.usage ?? null;
  }

  activeTodos(ctx, thread) {
    const list = thread?.todos ?? [];
    return Array.isArray(list) ? list : [];
  }

  renderHeader(t, ctx, thread, allSpaceThreads, hasMessages, loading, status, contextMeter, todos, activePrompt, cx) {
    const iconBtn = (id, icon, tip, active, onClick) =>
      div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
        .when(active, el => el.bg(t.selected).text_color(t.foreground))
        .when(!active, el => el.text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
        .tooltip(tip)
        .on_click(onClick)
        .child(svg(icon).size(14));

    const ctxColor = contextMeter?.level === "error"
      ? t.blocked
      : contextMeter?.level === "warning"
        ? t.working
        : t.dim;

    const doneTodos = todos.filter(item => item.status === "completed" || item.status === "done").length;

    return h_flex().id("chat-header").h(36).px(16).gap(8).flex_none().items_center()
      .border_b(1).border_color(t.border)
      // Breadcrumb: space / thread title (click title to inline-rename, matching t3code)
      .child(h_flex().flex_1().min_w(0).gap(6).items_center().text_size(12.5)
        .child(div().flex_none().font_medium().text_color(t.muted).child(ctx.spaceName))
        .child(div().flex_none().text_color(t.dim).child("/"))
        .when(this.renamingThread, el => el.child(
          div().id("chat-title-rename").w(220).h(24).px(6).rounded(6).bg(t.surface).border(1).border_color(t.input)
            .flex().items_center().text_size(12.5)
            .child(Input.new(this.renameInput).w_full())
        ))
        .when(!this.renamingThread, el => el.child(
          div().id("chat-thread-title").min_w(0).truncate().font_medium().text_color(t.foreground)
            .cursor_pointer().rounded(4).px(3).hover(s => s.bg(t.hover))
            .tooltip("Click to rename thread")
            .on_click((_e, cx) => {
              if (!loading) this.startThreadRename(thread, cx);
            })
            .child(thread.title || "New chat")
        ))
        .when(Boolean(ctx.branch), el => el.child(
          div().flex_none().ml(4).px(6).h(19).flex().items_center().rounded(5)
            .bg(t.raised).text_size(11).text_color(t.dim).child(ctx.branch)
        )))
      // Right controls: context meter, tasks badge, live agent status, find, details, history, new, clear
      .child(h_flex().gap(4).flex_none().items_center()
        .when(contextMeter !== null, el => el.child(
          h_flex().id("chat-context-pill").h(19).px(6).gap(4).flex_none().items_center().rounded(5).cursor_pointer()
            .bg(contextMeter.level === "normal" ? t.raised : alpha(ctxColor, "20"))
            .text_size(10.5).text_color(ctxColor)
            .tooltip(`Context window: ${contextMeter.label} (${contextMeter.percent}%)`)
            .on_click((_e, cx) => {
              this.detailsOpen = !this.detailsOpen;
              this.historyOpen = false;
              this.pickerOpen = false;
              this.modeOpen = false;
              this.stashOpen = false;
              if (this.detailsOpen) this.ensureGitStatus(cx, ctx, true);
              cx.notify();
            })
            .child(`${contextMeter.percent}%`)
        ))
        .when(todos.length > 0, el => el.child(
          h_flex().id("chat-tasks-pill").h(19).px(6).gap(4).flex_none().items_center().rounded(5).cursor_pointer()
            .bg(t.raised).text_size(10.5).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip(`Tasks: ${doneTodos}/${todos.length} completed`)
            .on_click((_e, cx) => {
              this.detailsOpen = !this.detailsOpen;
              this.historyOpen = false;
              this.pickerOpen = false;
              this.modeOpen = false;
              this.stashOpen = false;
              if (this.detailsOpen) this.ensureGitStatus(cx, ctx, true);
              cx.notify();
            })
            .child(svg("mods/chat/list-checks.svg").size(11))
            .child(`${doneTodos}/${todos.length}`)
        ))
        .when(status !== null, el => el.child(this.renderStatusPill(t, status)))
        .when(hasMessages, el => el.child(
          iconBtn("chat-find-btn", "mods/workspace-chrome/search.svg", "Find in thread (Cmd/Ctrl+F)", this.findOpen, (_e, cx) => {
            if (this.findOpen) this.closeFindBar(cx);
            else this.openFindBar(cx);
          })
        ))
        .child(iconBtn("chat-details-btn", "mods/workspace-chrome/layers.svg", "Thread details (context, tasks, git)", this.detailsOpen, (_e, cx) => {
          this.detailsOpen = !this.detailsOpen;
          this.historyOpen = false;
          this.pickerOpen = false;
          this.modeOpen = false;
          this.stashOpen = false;
          if (this.detailsOpen) this.ensureGitStatus(cx, ctx, true);
          cx.notify();
        }))
        .when(allSpaceThreads.length > 1, el => el.child(
          iconBtn("chat-history-btn", "mods/chat/history.svg", `Threads (${allSpaceThreads.length})`, this.historyOpen, (_e, cx) => {
            this.historyOpen = !this.historyOpen;
            this.detailsOpen = false;
            this.pickerOpen = false;
            this.modeOpen = false;
            this.stashOpen = false;
            if (this.historyOpen) {
              this.historyFilter = "";
              try { this.historyInput.set_value(""); this.historyInput.focus(); } catch {}
            }
            cx.notify();
          })
        ))
        .child(iconBtn("chat-new-btn", "mods/workspace-chrome/plus.svg", "New chat", false, (_e, cx) => this.startNewThread(cx)))
        .when(hasMessages, el => el.child(
          iconBtn("chat-clear-btn", "mods/chat/trash.svg", "Clear thread", false, (_e, cx) => this.runBuiltinCommand("clear", cx))
        )));
  }

  renderHeaderPopovers(t, ctx, thread, allScopeThreads, contextMeter, todos) {
    if (this.historyOpen) {
      const q = this.historyFilter.trim().toLowerCase();
      const filtered = q
        ? allScopeThreads.filter(th => (th.title || "").toLowerCase().includes(q))
        : allScopeThreads;
      return div().id("chat-history-popover").px(16).pt(6).flex_none()
        .child(h_flex().justify_end()
          .child(v_flex().id("chat-history-scroll").w(320).max_h(300).overflow_hidden().p(8).gap(4).rounded(12).bg(t.popover).border(1).border_color(t.border).shadow_md()
            .on_scroll_wheel((_e, cx) => { cx.stop_propagation(); })
            .overflow_y_scrollbar()
            .child(h_flex().px(6).py(2).items_center().justify_between()
              .child(div().text_size(11).font_medium().text_color(t.dim).child("Threads in this tab"))
              .child(div().id("chat-history-new").text_size(11).text_color(t.accent).cursor_pointer()
                .on_click((_e, cx) => this.startNewThread(cx)).child("+ New")))
            .when(allScopeThreads.length > 3, el => el.child(
              div().h(26).px(8).rounded(7).bg(t.surface).border(1).border_color(t.input).flex().items_center().text_size(12)
                .child(Input.new(this.historyInput).w_full())
            ))
            .children(filtered.map(th => {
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

    if (this.detailsOpen) {
      const key = `${ctx.machine ?? ""}:${ctx.cwd}`;
      const gitState = this.gitStatusCache.get(key) ?? { loading: false, files: [] };
      const sid = thread.sessionId || "";
      const ctxColor = contextMeter?.level === "error"
        ? t.blocked
        : contextMeter?.level === "warning"
          ? t.working
          : t.accent;

      return div().id("chat-details-popover").px(16).pt(6).flex_none()
        .child(h_flex().justify_end()
          .child(v_flex().id("chat-details-scroll").w(340).max_h(380).overflow_hidden().p(10).gap(10).rounded(12).bg(t.popover).border(1).border_color(t.border).shadow_md()
            .on_scroll_wheel((_e, cx) => { cx.stop_propagation(); })
            .overflow_y_scrollbar()
            .child(h_flex().items_center().justify_between()
              .child(div().text_size(12).font_semibold().text_color(t.foreground).child("Thread details"))
              .child(div().id("chat-details-close").p(3).rounded(5).text_color(t.dim).cursor_pointer()
                .hover(s => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => { this.detailsOpen = false; cx.notify(); })
                .child(svg("mods/workspace-chrome/x.svg").size(11))))
            // Context window progress bar (t3code ThreadDetailsContext)
            .when(contextMeter !== null, el => el.child(
              v_flex().p(8).gap(5).rounded(8).bg(t.surface).border(1).border_color(t.border)
                .child(h_flex().items_center().justify_between().text_size(11.5)
                  .child(div().font_medium().text_color(t.foreground).child("Context window"))
                  .child(div().text_color(ctxColor).child(`${contextMeter.label} (${contextMeter.percent}%)`)))
                .child(div().w_full().h(5).rounded_full().bg(t.raised).overflow_hidden()
                  .child(div().h(5).rounded_full().bg(ctxColor).w(Math.max(4, Math.round(contextMeter.ratio * 300)))))
            ))
            // Task list / Todo progress (t3code ThreadDetailsTasks)
            .when(todos.length > 0, el => el.child(
              v_flex().p(8).gap(4).rounded(8).bg(t.surface).border(1).border_color(t.border)
                .child(h_flex().items_center().justify_between().text_size(11.5)
                  .child(div().font_medium().text_color(t.foreground).child("Tasks"))
                  .child(div().text_color(t.dim).child(`${todos.filter(x => x.status === "completed" || x.status === "done").length}/${todos.length}`)))
                .children(todos.slice(0, 12).map((item, idx) => {
                  const done = item.status === "completed" || item.status === "done";
                  const inProg = item.status === "in_progress";
                  return h_flex().id(`detail-todo-${idx}`).gap(6).items_center().text_size(11.5)
                    .child(done
                      ? svg("mods/chat/check.svg").size(11).flex_none().text_color(t.done)
                      : inProg
                        ? svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900)
                        : div().size(6).ml(2).mr(3).flex_none().rounded_full().bg(t.dim))
                    .child(div().flex_1().min_w(0).truncate().text_color(done ? t.dim : t.foreground).child(item.content));
                }))
            ))
            // Workspace & Git status
            .child(v_flex().p(8).gap(4).rounded(8).bg(t.surface).border(1).border_color(t.border)
              .child(h_flex().items_center().justify_between().text_size(11.5)
                .child(div().font_medium().text_color(t.foreground).child("Workspace"))
                .when(Boolean(ctx.branch), el => el.child(div().text_color(t.dim).child(ctx.branch))))
              .child(div().truncate().text_size(11).text_color(t.dim).child(formatPath(ctx.cwd) || ctx.cwd || "—"))
              .when(gitState.files.length > 0, el => el.child(
                v_flex().mt(4).gap(2)
                  .child(div().text_size(10.5).font_medium().text_color(t.muted).child(`Changes (${gitState.files.length})`))
                  .children(gitState.files.slice(0, 8).map((line, i) =>
                    div().id(`detail-git-${i}`).truncate().text_size(11).text_color(t.dim).child(line)
                  ))
              )))
            // Session metadata & quick actions
            .child(h_flex().gap(6).items_center().justify_between()
              .when(Boolean(sid), el => el.child(
                h_flex().gap(4).items_center().min_w(0)
                  .child(div().truncate().text_size(10.5).text_color(t.dim).child(`Session: ${sid.slice(0, 12)}…`))
                  .child(this.copyButton(t, "session-id", sid, "Copy session ID"))
              ))
)));
    }

    return null;
  }

  renderFindBar(t, matches) {
    if (!this.findOpen) return null;
    const hasQuery = this.findQuery.trim().length > 0;
    const countLabel = !hasQuery
      ? ""
      : matches.length === 0
        ? "0/0"
        : `${Math.min(this.findActiveIdx + 1, matches.length)}/${matches.length}`;

    return h_flex().id("chat-find-bar").px(16).py(6).gap(6).flex_none().items_center().justify_end()
      .border_b(1).border_color(t.border).bg(t.surface)
      .child(h_flex().w(340).h(28).px(8).gap(6).items_center().rounded(8).bg(t.background).border(1).border_color(t.input)
        .child(svg("mods/workspace-chrome/search.svg").size(12).flex_none().text_color(t.dim))
        .child(div().flex_1().min_w(0).text_size(12).child(Input.new(this.findInput).w_full()))
        .when(Boolean(countLabel), el => el.child(
          div().id("chat-find-count").flex_none().text_size(11)
            .text_color(matches.length === 0 ? t.blocked : t.dim)
            .child(countLabel)
        )))
      .child(div().id("chat-find-prev").size(24).flex().items_center().justify_center().rounded(5).cursor_pointer()
        .text_color(matches.length ? t.muted : t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Previous match")
        .on_click((_e, cx) => this.stepFindMatch(-1, cx))
        .child(svg("mods/workspace-chrome/chevron-left.svg").size(12)))
      .child(div().id("chat-find-next").size(24).flex().items_center().justify_center().rounded(5).cursor_pointer()
        .text_color(matches.length ? t.muted : t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Next match (Enter)")
        .on_click((_e, cx) => this.stepFindMatch(1, cx))
        .child(svg("mods/workspace-chrome/chevron-right.svg").size(12)))
      .child(div().id("chat-find-close").size(24).flex().items_center().justify_center().rounded(5).cursor_pointer()
        .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Close search (Esc)")
        .on_click((_e, cx) => this.closeFindBar(cx))
        .child(svg("mods/workspace-chrome/x.svg").size(12)));
  }

  renderBannerLane(t, ctx, thread, providerInfo) {
    const missingCli = providerInfo && !providerInfo.installed
      ? `${providerInfo.name} CLI is not installed on this machine.`
      : null;
    const bannerText = thread.bannerError || missingCli;
    if (!bannerText) return null;

    const errClass = classifyProviderError(bannerText);
    const toneColor = errClass === "usage_limit" ? t.working : t.blocked;
    const canDismiss = Boolean(thread.bannerError);

    return h_flex().id("chat-banner-lane").px(20).pt(10).pb(2).flex_none().justify_center()
      .child(h_flex().max_w(640).px(14).py(8).gap(9).items_center().rounded(12)
        .bg(alpha(toneColor, "14")).border(1).border_color(alpha(toneColor, "66"))
        .child(svg("mods/chat/alert-circle.svg").size(15).flex_none().text_color(toneColor))
        .child(div().flex_1().min_w(0).text_size(12.5).text_color(toneColor).child(bannerText))
        .when(canDismiss, el => el.child(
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

  workItemIcon(w, t) {
    if (w.status === "running") {
      return svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900);
    }
    if (w.status === "error") {
      return svg("mods/chat/alert-circle.svg").size(11).flex_none().text_color(t.blocked);
    }
    const cat = w.toolCategory || w.kind;
    if (cat === "thinking") return svg("mods/chat/sparkles.svg").size(11).flex_none().text_color(t.muted);
    if (cat === "command") return svg("mods/chat/terminal.svg").size(11).flex_none().text_color(t.done);
    if (cat === "file-change") return svg("mods/workspace-chrome/square-pen.svg").size(11).flex_none().text_color(t.done);
    if (cat === "file-read") return svg("mods/workspace-chrome/file-text.svg").size(11).flex_none().text_color(t.done);
    if (cat === "search") return svg("mods/workspace-chrome/search.svg").size(11).flex_none().text_color(t.done);
    if (cat === "plan") return svg("mods/chat/list-checks.svg").size(11).flex_none().text_color(t.done);
    return svg("mods/chat/check.svg").size(11).flex_none().text_color(t.done);
  }

  renderWorkLog(t, msg) {
    const items = Array.isArray(msg.work) ? msg.work : [];
    if (!items.length) return null;
    const expanded = this.expandedWork.has(msg.id);
    const running = items.find(w => w.status === "running");
    const totalAdded = items.reduce((acc, w) => acc + (w.diff?.added ?? 0), 0);
    const totalRemoved = items.reduce((acc, w) => acc + (w.diff?.removed ?? 0), 0);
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
        .child(div().max_w(460).truncate().text_size(11.5).text_color(t.muted).child(summary))
        .when(totalAdded > 0 || totalRemoved > 0, el => el.child(
          h_flex().gap(4).items_center().text_size(10.5).font_medium()
            .when(totalAdded > 0, b => b.child(div().text_color(t.done).child(`+${totalAdded}`)))
            .when(totalRemoved > 0, b => b.child(div().text_color(t.blocked).child(`-${totalRemoved}`)))
        ))
        .child(svg(`mods/workspace-chrome/chevron-${expanded ? "down" : "right"}.svg`).size(12).text_color(t.dim)))
      .when(expanded, el => el.child(
        v_flex().id(`work-body-${msg.id}`).pl(10).gap(6).border_l(2).border_color(t.border)
          .children(items.map((w, idx) => {
            const stepKey = `${msg.id}:${idx}`;
            const hasExpandable = Boolean(w.output || w.diff?.preview || (w.kind === "thinking" && w.detail));
            const stepOpen = this.expandedSteps.has(stepKey) || items.length <= 3;
            const stepText = [w.title, w.command || w.filePath || w.detail, w.diff?.preview, w.output].filter(Boolean).join("\n");
            return v_flex().id(`work-${msg.id}-${idx}`).p(8).gap(4).rounded(8).bg(t.surface).border(1).border_color(t.border)
              .hover(s => s.border_color(t.input))
              .child(h_flex().gap(6).items_center().text_size(11.5)
                .when(hasExpandable, b => b.cursor_pointer().on_click((_e, cx) => {
                  cx.stop_propagation();
                  if (this.expandedSteps.has(stepKey)) this.expandedSteps.delete(stepKey);
                  else this.expandedSteps.add(stepKey);
                  cx.notify();
                }))
                .child(this.workItemIcon(w, t))
                .child(div().font_medium().text_color(t.foreground).child(w.title))
                .child(div().flex_1().min_w(0).truncate().text_color(t.muted)
                  .child(w.kind !== "thinking" ? (w.filePath || w.command || w.detail || "") : ""))
                .when(Boolean(w.diff && (w.diff.added || w.diff.removed)), b => b.child(
                  h_flex().gap(4).flex_none().items_center().text_size(10.5).font_medium()
                    .when(w.diff.added > 0, d => d.child(div().text_color(t.done).child(`+${w.diff.added}`)))
                    .when(w.diff.removed > 0, d => d.child(div().text_color(t.blocked).child(`-${w.diff.removed}`)))
                ))
                .when(typeof w.exitCode === "number" && w.exitCode !== 0, b => b.child(
                  div().px(4).rounded(4).bg(alpha(t.blocked, "20")).text_size(10).text_color(t.blocked).child(`exit ${w.exitCode}`)
                ))
                .when(Boolean(stepText), b => b.child(this.copyButton(t, `work-${msg.id}-${idx}`, stepText, "Copy step"))))
              .when(stepOpen && Boolean(w.detail && w.kind === "thinking"), el => el.child(
                div().text_size(11.5).text_color(t.muted).child(w.detail)
              ))
              .when(stepOpen && Boolean(w.diff?.preview), el => el.child(
                v_flex().mt(2).p(6).gap(1).rounded(6).bg(t.background).border(1).border_color(t.border).text_size(11)
                  .children(String(w.diff.preview).split("\n").map((line, li) => {
                    const isAdd = line.startsWith("+");
                    const isDel = line.startsWith("-");
                    return div().id(`diff-${msg.id}-${idx}-${li}`).px(4).rounded(3)
                      .when(isAdd, d => d.bg(alpha(t.done, "18")).text_color(t.done))
                      .when(isDel, d => d.bg(alpha(t.blocked, "18")).text_color(t.blocked))
                      .when(!isAdd && !isDel, d => d.text_color(t.dim))
                      .child(line);
                  }))
              ))
              .when(stepOpen && Boolean(w.output), el => el.child(
                div().mt(2).p(6).rounded(6).bg(t.background).text_size(11).text_color(t.dim)
                  .child(TextView.html(`work-out-${msg.id}-${idx}`, preTextHtml(w.output)).selectable(true).on_selection_change(s => this.trackSelection(s)))
              ));
          }))
      ));
  }

  renderProposedPlanCard(t, msg, running) {
    const plan = msg?.proposedPlan;
    if (!plan || !plan.markdown) return null;
    const title = plan.title || proposedPlanTitle(plan.markdown);
    const { canCollapse, preview } = collapsedPlanPreview(plan.markdown, 10);
    const expanded = this.expandedPlans.has(msg.id);
    const shownMarkdown = canCollapse && !expanded ? preview : plan.markdown;
    const isSaving = this.savingPlanFor === msg.id;

    return v_flex().id(`plan-card-${msg.id}`).w_full().my(4).p(12).gap(8)
      .rounded(12).bg(t.surface).border(1).border_color(alpha(t.accent, "55"))
      .child(h_flex().items_center().justify_between().gap(8)
        .child(h_flex().gap(7).items_center().min_w(0)
          .child(h_flex().px(6).h(19).gap(4).flex_none().items_center().rounded(5)
            .bg(alpha(t.accent, "20")).text_size(10.5).font_medium().text_color(t.accent)
            .child(svg("mods/chat/list-checks.svg").size(11))
            .child("Plan"))
          .child(div().min_w(0).truncate().text_size(13).font_semibold().text_color(t.foreground).child(title)))
        .child(h_flex().gap(4).flex_none().items_center()
          .child(this.copyButton(t, `plan-${msg.id}`, plan.markdown, "Copy plan markdown"))
          .when(!this.currentContext().machine, el => el.child(h_flex().id(`plan-save-${msg.id}`).px(6).h(22).gap(4).items_center().rounded(5).cursor_pointer()
            .text_size(11).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip("Save plan to workspace file")
            .on_click((_e, cx) => {
              this.savingPlanFor = isSaving ? null : msg.id;
              this.savePlanPath = "plan.md";
              try {
                this.savePlanInput.set_value("plan.md");
                if (!isSaving) this.savePlanInput.focus();
              } catch {}
              cx.notify();
            })
            .child(svg("mods/workspace-chrome/file-text.svg").size(11))
            .child("Save")))
          .when(!running, el => el.child(
            h_flex().id(`plan-impl-${msg.id}`).px(8).h(22).gap(4).items_center().rounded(6).cursor_pointer()
              .bg(t.solid).text_size(11).font_medium().text_color(t.solid_foreground).hover(s => s.opacity(0.9))
              .tooltip("Ask the agent to implement this plan")
              .on_click((_e, cx) => this.sendCurrent(cx, "Please implement this plan."))
              .child("Implement")
          ))))
      .when(isSaving, el => el.child(
        h_flex().id(`plan-save-bar-${msg.id}`).gap(6).items_center().p(6).rounded(8).bg(t.background).border(1).border_color(t.input)
          .child(div().flex_1().min_w(0).text_size(12).child(Input.new(this.savePlanInput).w_full()))
          .child(h_flex().id(`plan-save-ok-${msg.id}`).h(24).px(8).items_center().rounded(6).cursor_pointer()
            .bg(t.solid).text_size(11).font_medium().text_color(t.solid_foreground)
            .on_click((_e, cx) => this.commitSavePlan(cx))
            .child("Write"))
          .child(div().id(`plan-save-cancel-${msg.id}`).p(4).rounded(5).cursor_pointer().text_color(t.dim)
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { this.savingPlanFor = null; cx.notify(); })
            .child(svg("mods/workspace-chrome/x.svg").size(11)))
      ))
      .child(div().w_full().text_size(13).text_color(t.foreground)
        .child(TextView.markdown(`plan-md-${msg.id}`, shownMarkdown).selectable(true).on_selection_change(s => this.trackSelection(s))))
      .when(canCollapse, el => el.child(
        h_flex().id(`plan-toggle-${msg.id}`).pt(2).gap(4).self_start().items_center().cursor_pointer()
          .text_size(11.5).font_medium().text_color(t.accent).hover(s => s.opacity(0.8))
          .on_click((_e, cx) => {
            if (expanded) this.expandedPlans.delete(msg.id);
            else this.expandedPlans.add(msg.id);
            cx.notify();
          })
          .child(expanded ? "Collapse plan" : "Expand full plan")
          .child(svg(`mods/workspace-chrome/chevron-${expanded ? "down" : "right"}.svg`).size(11))
      ));
  }

  renderSystemRow(t, msg) {
    return h_flex().id(`chat-msg-${msg.id}`).w_full().py(8).gap(10).items_center()
      .child(div().flex_1().h(1).bg(t.border))
      .child(h_flex().px(8).py(2).gap(6).flex_none().items_center().rounded_full().bg(t.surface).border(1).border_color(t.border)
        .text_size(11).text_color(t.dim)
        .child(div().font_medium().text_color(t.muted).child(msg.title || "Event"))
        .when(Boolean(msg.detail), el => el.child(div().child(`· ${msg.detail}`))))
      .child(div().flex_1().h(1).bg(t.border));
  }

  // Actions drawn under each table the message's Markdown renders, so a table
  // keeps its native selection, alignment and horizontal scrolling instead of
  // being repeated as a static card below the message.
  tableActions(t, msg) {
    return (table, cx) => {
      const tbl = { headers: table.headers || [], rows: table.rows || [] };
      const key = `${msg.id}-${table.span?.start ?? 0}`;
      return h_flex().w_full().justify_end().gap(4)
        .child(this.copyButton(t, `tbl-csv-${key}`, tableToCsv(tbl), "Copy table as CSV"))
        .child(h_flex().id(`tbl-png-${key}`).px(7).h(20).gap(4).items_center().rounded(5).cursor_pointer()
          .bg(t.raised).text_size(11).text_color(t.foreground).hover(s => s.bg(t.selected))
          .tooltip("Export table as PNG image")
          .on_click((_e, cx) => this.exportTablePng(tbl, t, cx))
          .child("Export PNG"));
    };
  }

  renderMessageArtifacts(t, msg) {
    if (!msg?.text) return null;
    const { mermaid, html } = extractMarkdownArtifacts(msg.text);
    if (!mermaid.length && !html.length) return null;

    return v_flex().id(`artifacts-${msg.id}`).w_full().mt(4).gap(8)
      // 1. Mermaid Diagram Cards
      .children(mermaid.map((m, i) => {
        const key = `${msg.id}:mmd:${i}`;
        const showSource = this.artifactSourceView.has(key);
        const pngPreview = this.mermaidPngCache.get(key) ?? null;
        return v_flex().id(`artifact-mermaid-${msg.id}-${i}`).w_full().p(10).gap(8)
          .rounded(12).bg(t.surface).border(1).border_color(t.border)
          .child(h_flex().items_center().justify_between().gap(8)
            .child(h_flex().gap(6).items_center()
              .child(div().px(6).py(1).rounded(5).bg(alpha(t.accent, "20")).text_size(10.5).font_medium().text_color(t.accent)
                .child(`Mermaid · ${m.diagramType}`))
              .when(m.nodes.length > 0, el => el.child(
                div().text_size(11).text_color(t.dim).child(`${m.nodes.length} nodes · ${m.edges.length} edges`)
              )))
            .child(h_flex().gap(4).items_center()
              .child(h_flex().id(`mmd-toggle-${msg.id}-${i}`).px(6).h(20).items_center().rounded(5).cursor_pointer()
                .text_size(11).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => {
                  if (showSource) this.artifactSourceView.delete(key);
                  else this.artifactSourceView.add(key);
                  cx.notify();
                })
                .child(showSource ? "Diagram" : "Source"))
              .child(this.copyButton(t, `mmd-${msg.id}-${i}`, m.source, "Copy Mermaid source"))
              .child(h_flex().id(`mmd-png-${msg.id}-${i}`).px(6).h(20).items_center().rounded(5).cursor_pointer()
                .bg(t.raised).text_size(11).text_color(t.foreground).hover(s => s.bg(t.selected))
                .tooltip("Render PNG via Mermaid CLI (mmdc)")
                .on_click((_e, cx) => this.renderMermaidPng(key, m.source, cx))
                .child("PNG"))))
          .when(Boolean(pngPreview && !showSource), el => el.child(
            div().rounded(8).overflow_hidden().bg(t.background).p(8).cursor_pointer()
              .on_click((_e, cx) => {
                this.lightboxImage = { preview: pngPreview, name: `mermaid-${i + 1}.png`, path: "" };
                cx.notify();
              })
              .child(image(pngPreview).max_w(680).max_h(360))
          ))
          .when(!pngPreview && !showSource && m.edges.length > 0, el => el.child(
            v_flex().p(8).gap(6).rounded(8).bg(t.background).border(1).border_color(t.border)
              .children(m.edges.slice(0, 18).map((edge, ei) =>
                h_flex().id(`mmd-edge-${msg.id}-${i}-${ei}`).gap(6).items_center().flex_wrap().text_size(11.5)
                  .child(div().px(8).py(3).rounded(6).bg(t.raised).border(1).border_color(t.border)
                    .font_medium().text_color(t.foreground).child(edge.fromLabel))
                  .child(h_flex().gap(4).items_center().text_color(t.dim)
                    .child(div().child("──"))
                    .when(Boolean(edge.label), l => l.child(
                      div().px(5).py(1).rounded(4).bg(alpha(t.accent, "18")).text_size(10.5).text_color(t.accent).child(edge.label)
                    ))
                    .child(div().child("▶")))
                  .child(div().px(8).py(3).rounded(6).bg(t.raised).border(1).border_color(t.border)
                    .font_medium().text_color(t.foreground).child(edge.toLabel))
              ))
          ))
          .when(!pngPreview && !showSource && m.edges.length === 0 && m.nodes.length > 0, el => el.child(
            h_flex().p(8).gap(6).flex_wrap().rounded(8).bg(t.background).border(1).border_color(t.border)
              .children(m.nodes.slice(0, 18).map((n, ni) =>
                div().id(`mmd-node-${msg.id}-${i}-${ni}`).px(8).py(4).rounded(6).bg(t.raised).border(1).border_color(t.border)
                  .text_size(11.5).text_color(t.foreground).child(n.label)
              ))
          ))
          .when(showSource || (!pngPreview && m.edges.length === 0 && m.nodes.length === 0), el => el.child(
            div().p(8).rounded(8).bg(t.background).text_size(11.5).text_color(t.muted)
              .child(TextView.html(`mmd-src-${msg.id}-${i}`, preTextHtml(m.source)).selectable(true).on_selection_change(s => this.trackSelection(s)))
          ));
      }))
      // 2. HTML / SVG Preview Cards
      .children(html.map((item, i) => {
        const key = `${msg.id}:html:${i}`;
        const showSource = this.artifactSourceView.has(key);
        return v_flex().id(`artifact-html-${msg.id}-${i}`).w_full().p(10).gap(8)
          .rounded(12).bg(t.surface).border(1).border_color(t.border)
          .child(h_flex().items_center().justify_between().gap(8)
            .child(h_flex().gap(6).items_center().min_w(0)
              .child(div().px(6).py(1).rounded(5).bg(alpha(t.accent, "20")).text_size(10.5).font_medium().text_color(t.accent)
                .child(item.lang.toUpperCase()))
              .child(div().truncate().text_size(12).font_medium().text_color(t.foreground).child(item.title)))
            .child(h_flex().gap(4).flex_none().items_center()
              .child(h_flex().id(`html-toggle-${msg.id}-${i}`).px(6).h(20).items_center().rounded(5).cursor_pointer()
                .text_size(11).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => {
                  if (showSource) this.artifactSourceView.delete(key);
                  else this.artifactSourceView.add(key);
                  cx.notify();
                })
                .child(showSource ? "Preview" : "Source"))
              .child(this.copyButton(t, `html-${msg.id}-${i}`, item.source, "Copy HTML"))
              .child(h_flex().id(`html-open-${msg.id}-${i}`).px(7).h(20).items_center().rounded(5).cursor_pointer()
                .bg(t.raised).text_size(11).text_color(t.foreground).hover(s => s.bg(t.selected))
                .tooltip("Open interactive HTML preview in browser")
                .on_click((_e, cx) => this.openHtmlArtifactInBrowser(item, cx))
                .child("Open in Browser"))))
          .child(div().w_full().p(10).rounded(8).bg(t.background).border(1).border_color(t.border).text_size(12.5).text_color(t.foreground)
            .child(showSource
              ? TextView.html(`html-src-${msg.id}-${i}`, preTextHtml(item.source)).selectable(true).on_selection_change(s => this.trackSelection(s))
              : TextView.html(`html-prev-${msg.id}-${i}`, item.source).selectable(true).on_selection_change(s => this.trackSelection(s))));
      }));
  }

  renderMessage(t, msg, thread, messages, idx, running, findHighlight = false, workingElapsed = "") {
    if (msg.role === "system") {
      return this.renderSystemRow(t, msg);
    }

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
        .when(findHighlight, el => el.px(6).rounded(12).bg(alpha(t.accent, "12")))
        .child(v_flex().max_w(600).gap(6).items_end()
          .when(imgAtts.length > 0, el => el.child(
            h_flex().gap(8).flex_wrap().justify_end().children(imgAtts.map((att, i) =>
              div().id(`u-img-${msg.id}-${i}`).size(96).rounded(10).overflow_hidden().cursor_pointer()
                .bg(t.surface).border(1).border_color(t.border).hover(s => s.border_color(t.accent))
                .flex().items_center().justify_center()
                .tooltip(`${att.name} · Click to zoom`)
                .on_click((_e, cx) => {
                  this.lightboxImage = { preview: att.preview, name: att.name, path: att.path };
                  cx.notify();
                })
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
            div().px(14).py(9).rounded(18).bg(t.raised).border(1).border_color(findHighlight ? t.accent : t.border)
              .text_size(13.5).text_color(t.foreground)
              .child(TextView.html(`u-txt-${msg.id}`, plainTextHtml(msg.text)).selectable(true).on_selection_change(s => this.trackSelection(s)))
          ))
          .when(Boolean(msg.text), el => el.child(
            h_flex().gap(4).items_center()
              .child(this.copyButton(t, `u-${msg.id}`, msg.text, "Copy message"))
          )));
    }

    // Provider error row (matches Image #1: `(!) Provider error` + right-aligned clock + message body).
    if (msg.error && !msg.text) {
      const errWork = this.renderWorkLog(t, msg);
      const errClass = classifyProviderError(msg.error);
      const tone = errClass === "usage_limit" ? t.working : t.blocked;
      const errTitle = errClass === "usage_limit" ? "Usage limit" : "Provider error";
      return v_flex().id(`chat-msg-${msg.id}`).w_full().py(8).gap(6)
        .when(findHighlight, el => el.px(6).rounded(10).bg(alpha(t.accent, "12")))
        .child(h_flex().items_center().justify_between().gap(8)
          .child(h_flex().gap(8).items_center()
            .child(svg("mods/chat/alert-circle.svg").size(15).flex_none().text_color(tone))
            .child(div().text_size(13).font_medium().text_color(tone).child(errTitle)))
          .child(h_flex().gap(8).items_center()
            .child(this.copyButton(t, `err-${msg.id}`, msg.error, "Copy error"))
            .child(div().text_size(11.5).text_color(t.dim).child(formatClock(msg.at)))))
        .child(div().pl(23).text_size(13).text_color(t.foreground)
          .child(TextView.html(`err-txt-${msg.id}`, plainTextHtml(msg.error)).selectable(true).on_selection_change(s => this.trackSelection(s))))
        .when(errWork !== null, el => el.child(div().pl(23).mt(4).child(errWork)));
    }

    // Standard assistant row: work log + proposed plan + markdown body + rich artifacts + trailing error + action strip.
    const workLog = this.renderWorkLog(t, msg);
    const planCard = this.renderProposedPlanCard(t, msg, running);
    const artifacts = !msg.streaming ? this.renderMessageArtifacts(t, msg) : null;
    const prevUser = idx > 0 && messages[idx - 1]?.role === "user" ? messages[idx - 1] : null;
    const isLast = idx === messages.length - 1;
    const speakingThis = this.ttsStreamId !== null && this.ttsMsgId === msg.id;

    return v_flex().id(`chat-msg-${msg.id}`).w_full().py(8).gap(6)
      .when(findHighlight, el => el.px(8).rounded(10).bg(alpha(t.accent, "12")).border(1).border_color(alpha(t.accent, "55")))
      .when(workLog !== null, el => el.child(workLog))
      .when(planCard !== null, el => el.child(planCard))
      .when(Boolean(msg.text), el => el.child(
        div().w_full().text_size(13.5).text_color(t.foreground)
          .child(TextView.markdown(`md-${msg.id}`, msg.text)
            .selectable(true)
            .table_actions(this.tableActions(t, msg))
            .on_selection_change(s => this.trackSelection(s)))
      ))
      .when(artifacts !== null, el => el.child(artifacts))
      .when(msg.streaming && !msg.text, el => el.child(
        h_flex().gap(8).items_center().py(2).text_size(12.5)
          .text_color(msg.retry ? t.working : t.muted)
          .child(svg("mods/workspace-chrome/spinner.svg").size(13).text_color(msg.retry ? t.working : t.muted).spin(900))
          .child(msg.retry
            ? formatRetryStatus(msg.retry)
            : (isLast && workingElapsed ? `Thinking… · ${workingElapsed}` : "Thinking…"))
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
          .when(Boolean(msg.text), el => el.child(
            h_flex().id(`tts-${msg.id}`).px(5).h(20).gap(4).items_center().rounded(5).cursor_pointer()
              .when(speakingThis, b => b.bg(alpha(t.accent, "20")).text_color(t.accent))
              .when(!speakingThis, b => b.hover(s => s.bg(t.hover).text_color(t.foreground)))
              .tooltip(speakingThis ? "Stop reading aloud" : "Read response aloud")
              .on_click((_e, cx) => this.startReadAloud(msg.id, msg.text, cx))
              .child(svg(speakingThis ? "mods/chat/stop.svg" : "mods/chat/volume-2.svg").size(11))
              .child(speakingThis ? "Stop" : "Read")
          ))
          .when(Boolean(msg.text), el => el.child(
            h_flex().id(`cite-${msg.id}`).px(5).h(20).gap(4).items_center().rounded(5).cursor_pointer()
              .hover(s => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Quote this response in composer")
              .on_click((_e, cx) => {
                const snippet = this.selectedText && msg.text.includes(this.selectedText)
                  ? this.selectedText
                  : msg.text.slice(0, 280);
                this.addCitation("Quote", snippet, "quote", cx);
              })
              .child(svg("mods/chat/chat.svg").size(11))
              .child("Cite")
          ))
          .when(!running, el => el.child(
            h_flex().id(`fork-${msg.id}`).px(5).h(20).gap(4).items_center().rounded(5).cursor_pointer()
              .hover(s => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Fork a new thread from this response")
              .on_click((_e, cx) => this.forkFromMessage(idx, cx))
              .child(svg("mods/workspace-chrome/git-branch.svg").size(11))
              .child("Fork")
          ))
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

  liveStatus(ctx, thread, activePrompt = null, workingElapsed = "") {
    const session = this.sessionFor(thread);
    if (activePrompt) return { kind: "blocked", label: "Needs you" };
    if (session?.running) {
      const retry = session.turnState?.retry;
      if (retry) {
        return { kind: "working", label: formatRetryStatus(retry, true) + (workingElapsed ? ` · ${workingElapsed}` : "") };
      }
      return { kind: "working", label: workingElapsed ? `Working · ${workingElapsed}` : "Working" };
    }
    if (session?.starting) return { kind: "working", label: "Starting" };
    return null;
  }

  renderStatusPill(t, status) {
    const color = status.kind === "blocked" ? t.blocked : status.kind === "waiting" ? t.dim : t.working;
    return h_flex().id("chat-status").h(19).px(7).gap(5).flex_none().items_center().rounded(5)
      .bg(alpha(color, "20")).text_size(11).text_color(color)
      .when(status.kind === "blocked", el => el.cursor_pointer().on_click((_e, cx) => {
        this.promptCollapsed = false;
        this.requestScrollBottom(false);
        cx.notify();
      }))
      .tooltip(status.kind === "blocked" ? "Waiting for your reply — click to expand prompt"
        : "The agent is running a turn")
      .when(status.kind === "working", el => el.child(
        svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(color).spin(900)))
      .when(status.kind !== "working", el => el.child(div().size(5).flex_none().rounded_full().bg(color)))
      .child(div().font_medium().child(status.label));
  }

  renderEmptyState(t, ctx, thread, screenPreview) {
    const prompts = [
      "Summarize the structure of this repo",
      "Check git status and recent changes",
      "Find potential bugs in the latest diff",
    ];
    return v_flex().flex_1().w_full().max_w(780).items_center().justify_center().py(32).gap(14)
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
      ? "Files, Threads & Models"
      : this.trigger.trigger === "$"
        ? "Skills"
        : this.trigger.trigger === "#"
          ? "Git Commits & Branches"
          : "Commands";

    return v_flex().id("chat-trigger-menu").w_full().max_w(780).mb(6).p(6).gap(2)
      .rounded(12).bg(t.popover).border(1).border_color(t.border).shadow_md().overflow_hidden()
      .on_scroll_wheel((_e, cx) => { cx.stop_propagation(); })
      .child(div().px(8).py(3).text_size(11).font_medium().text_color(t.dim).child(title))
      .child(v_flex().id("chat-trigger-list").max_h(210).overflow_hidden().overflow_y_scrollbar().track_scroll(this.menuScroll)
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
    const provider = thread.provider || this.effectivePrefs().provider;
    const info = findModelInfo(this.catalog, provider, thread.model, { matchBackendId: true });
    return { info, provider, label: info?.model?.label || thread.model || "Select model", live: false };
  }

  renderModelPicker(t, thread, live, liveProvider) {
    if (!this.pickerOpen) return null;
    const activeProv = this.catalog.providers.find(p => p.id === this.pickerProvider) ?? this.catalog.providers[0];
    const query = this.pickerFilter.trim().toLowerCase();
    const models = (activeProv?.models ?? []).filter(m =>
      !query || m.id.toLowerCase().includes(query) || m.label.toLowerCase().includes(query) || m.description.toLowerCase().includes(query)
    );
    const currentModelInfo = findModelInfo(this.catalog, thread.provider, thread.model);
    const efforts = currentModelInfo?.model?.efforts?.length ? currentModelInfo.model.efforts : DEFAULT_EFFORTS;
    const exactTyped = query && !models.some(m => m.id.toLowerCase() === query);
    const canSwitchLive = live && liveProvider === activeProv?.id;

    return v_flex().id("chat-model-picker").w_full().max_w(780).mb(8).p(10).gap(10)
      .rounded(14).bg(t.popover).border(1).border_color(t.border).shadow_md()
      .when(live, el => el.child(div().text_size(11.5).text_color(t.dim)
        .child(canSwitchLive
          ? "Click a model to set next launch, or click \"Apply now\" to send /model to this session."
          : "For the next launch from Chat. To switch providers on a live terminal, start a new tab.")))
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
        .child(div().relative().flex_1().min_w(0).max_h(280).overflow_hidden()
          .on_scroll_wheel((_e, cx) => { cx.stop_propagation(); })
          .child(v_flex().id("pick-models-list").w_full().max_h(280).min_h(0).pr(10).gap(2).overflow_y_scroll().track_scroll(this.pickerScroll)
            .when(Boolean(exactTyped), el => el.child(
              h_flex().id("pick-custom-model").flex_none().px(8).py(6).gap(8).rounded(7).items_center().cursor_pointer()
                .hover(s => s.bg(t.hover))
                .on_click((_e, cx) => {
                  const custom = this.pickerFilter.trim();
                  this.selectModel(activeProv.id, custom, thread.effort, cx);
                  if (canSwitchLive) this.applyLiveSessionModel(activeProv.id, custom, cx);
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
                .when(canSwitchLive, el => el.child(
                  div().id(`pick-live-${activeProv.id}-${m.id}`).px(6).py(2).rounded(5).flex_none()
                    .bg(t.raised).border(1).border_color(t.input).text_size(10.5).text_color(t.foreground)
                    .hover(s => s.bg(t.selected))
                    .tooltip(`Send /model ${m.id} to running session`)
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      const nextEffort = m.efforts?.includes(thread.effort) ? thread.effort : (m.defaultEffort || "high");
                      this.selectModel(activeProv.id, m.id, nextEffort, cx);
                      this.applyLiveSessionModel(activeProv.id, m.id, cx);
                    })
                    .child("Apply now")
                ))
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
    const id = thread.permissionMode || this.effectivePrefs().permissionMode;
    const info = PERMISSION_MODES.find(m => m.id === id) ?? PERMISSION_MODES[0];
    const otherLabels = { auto: "Auto", dontAsk: "Don't ask", readOnly: "Read-only", custom: "Custom permissions" };
    const label = info?.label || otherLabels[id] || id;
    return {
      live: false,
      label,
      danger: id === "bypassPermissions",
      tooltip: `Permission mode: ${label} — ${info?.description || ""}`,
    };
  }

  renderModePicker(t, thread, live) {
    return div().id("chat-mode-popover").w_full().max_w(780).mb(8)
      .child(v_flex().w(310).p(8).gap(2).rounded(12).bg(t.popover).border(1).border_color(t.border).shadow_md()
        .child(div().px(8).py(4).text_size(11).font_medium().text_color(t.dim).child("Permission mode"))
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

  renderStashPopover(t, ctx) {
    if (!this.stashOpen) return null;
    const list = this.scopeStash(ctx.scopeKey);
    return div().id("chat-stash-popover").w_full().max_w(780).mb(8)
      .child(v_flex().id("chat-stash-scroll").w(360).max_h(260).overflow_hidden().p(8).gap(4).rounded(12).bg(t.popover).border(1).border_color(t.border).shadow_md()
        .on_scroll_wheel((_e, cx) => { cx.stop_propagation(); })
        .overflow_y_scrollbar()
        .child(h_flex().px(6).py(2).items_center().justify_between()
          .child(div().text_size(11).font_medium().text_color(t.dim).child(`Stashed drafts (${list.length})`))
          .when(Boolean(this.draft.trim() || this.attachments.length), el => el.child(
            div().id("chat-stash-save-now").text_size(11).text_color(t.accent).cursor_pointer()
              .on_click((_e, cx) => this.stashCurrentDraft(cx))
              .child("+ Stash current")
          )))
        .when(list.length === 0, el => el.child(
          div().px(8).py(10).text_size(12).text_color(t.dim).child("No stashed drafts yet. Use Cmd/Ctrl+Shift+S to save your draft.")
        ))
        .children(list.map(item => {
          const preview = item.text || `${item.attachments?.length ?? 0} attachment(s)`;
          return h_flex().id(`stash-${item.id}`).px(8).py(6).gap(8).rounded(7).items_center().cursor_pointer()
            .hover(s => s.bg(t.hover))
            .on_click((_e, cx) => this.popStashedDraft(ctx.scopeKey, item.id, cx, true))
            .child(v_flex().flex_1().min_w(0).gap(1)
              .child(div().truncate().text_size(12).text_color(t.foreground).child(preview))
              .child(div().text_size(10.5).text_color(t.dim).child(formatClock(item.at))))
            .child(div().id(`stash-del-${item.id}`).p(3).rounded(4).text_color(t.dim)
              .hover(s => s.bg(t.hover).text_color(t.blocked))
              .on_click((_e, cx) => { cx.stop_propagation(); this.deleteStashedDraft(ctx.scopeKey, item.id, cx); })
              .child(svg("mods/workspace-chrome/x.svg").size(11)));
        })));
  }

  renderChildAgentAlerts(t, ctx) {
    return null;
  }

  renderTerminalPromptDock(t, ctx, prompt) {
    if (!prompt) return null;
    const isQuestion = prompt.kind === "question" && Array.isArray(prompt.questions) && prompt.questions.length > 0;
    const isPlan = prompt.kind === "plan-approval";
    const isSecret = prompt.kind === "input" && Boolean(prompt.secret);
    const isTrust = prompt.kind === "trust";
    const accentColor = isQuestion || isPlan || isTrust ? t.accent : t.blocked;

    const kindLabel = isQuestion
      ? "Question from agent"
      : isPlan
        ? "Plan approval"
        : isTrust
          ? "Trust folder?"
          : prompt.requestKind === "command"
            ? "Command approval"
            : prompt.requestKind === "file-change"
              ? "File change approval"
              : prompt.requestKind === "file-read"
                ? "File read approval"
                : prompt.requestKind === "permissions"
                  ? "Permissions approval"
                  : isSecret
                    ? "Secret input required"
                    : prompt.title || "Approval required";

    const questions = isQuestion ? prompt.questions : [];
    const activeQIdx = isQuestion ? Math.min(this.promptQuestionIndex, questions.length - 1) : 0;
    const activeQ = isQuestion ? questions[activeQIdx] : null;
    const activeQId = activeQ ? (activeQ.id || `q-${activeQIdx}`) : "";
    const activeQAnswer = activeQ ? (this.promptAnswers[activeQId] ?? { selectedIndices: [], customText: "" }) : null;

    const iconPath = isQuestion
      ? "mods/chat/chat.svg"
      : isPlan
        ? "mods/chat/list-checks.svg"
        : "mods/chat/shield.svg";

    return v_flex().id("chat-terminal-prompt").w_full().max_w(780).mb(8).rounded(14)
      .bg(t.surface).border(1).border_color(alpha(accentColor, "77")).overflow_hidden()
      .child(h_flex().id("chat-prompt-header").px(12).py(8).gap(8).items_center()
        .bg(alpha(accentColor, "14")).border_b(this.promptCollapsed ? 0 : 1).border_color(alpha(accentColor, "33"))
        .cursor_pointer()
        .on_click((_e, cx) => {
          this.promptCollapsed = !this.promptCollapsed;
          cx.notify();
        })
        .child(svg(iconPath).size(14).flex_none().text_color(accentColor))
        .child(div().flex_none().text_size(12).font_semibold().text_color(accentColor).child(kindLabel))
        .when(Boolean(activeQ?.header), el => el.child(
          div().px(6).py(1).rounded(4).bg(t.raised).text_size(10.5).text_color(t.muted).child(activeQ.header)
        ))
        .when(isQuestion && questions.length > 1, el => el.child(
          div().text_size(11).text_color(t.dim).child(`${activeQIdx + 1}/${questions.length}`)
        ))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted)
          .child(this.promptCollapsed ? (activeQ?.question || prompt.title || "") : ""))
        .when(this.promptSending, el => el.child(
          svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(accentColor).spin(900)
        ))
        .when(prompt.allowCancel, el => el.child(
          div().id("chat-prompt-cancel").p(4).rounded(5).flex_none().text_color(t.muted)
            .hover(s => s.bg(t.hover).text_color(t.blocked))
            .tooltip("Cancel")
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.respondToPrompt(cx, prompt, { type: "cancel" });
            })
            .child(svg("mods/workspace-chrome/x.svg").size(12))
        ))
        .child(svg(`mods/workspace-chrome/chevron-${this.promptCollapsed ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim)))
      .when(!this.promptCollapsed, el => el.child(
        v_flex().id("chat-prompt-body").p(12).gap(8)
          .when(Boolean(activeQ?.question || prompt.question), el => el.child(
            div().text_size(13).font_medium().text_color(t.foreground)
              .child(activeQ?.question || prompt.question)
          ))
          .when(Boolean(prompt.detail && !isQuestion), el => el.child(
            div().w_full().max_h(160).overflow_hidden().rounded(8).bg(t.background).border(1).border_color(t.border)
              .child(div().id("prompt-detail-scroll").w_full().max_h(160).p(8).overflow_y_scrollbar()
                .on_scroll_wheel((_e, cx) => { cx.stop_propagation(); })
                .text_size(12).text_color(t.muted)
                .child(TextView.html(`prompt-detail-${prompt.id}`, preTextHtml(prompt.detail)).selectable(true).on_selection_change(s => this.trackSelection(s))))
          ))
          .when(Boolean(prompt.reason && prompt.reason !== prompt.detail), el => el.child(
            div().text_size(11.5).text_color(t.dim).child(prompt.reason)
          ))
          .when(Boolean(prompt.diff?.preview), el => el.child(
            v_flex().p(6).gap(1).rounded(8).bg(t.background).border(1).border_color(t.border).text_size(11)
              .children(String(prompt.diff.preview).split("\n").slice(0, 12).map((line, li) => {
                const isAdd = line.startsWith("+");
                const isDel = line.startsWith("-");
                return div().id(`prompt-diff-${li}`).px(4).rounded(3)
                  .when(isAdd, d => d.bg(alpha(t.done, "18")).text_color(t.done))
                  .when(isDel, d => d.bg(alpha(t.blocked, "18")).text_color(t.blocked))
                  .when(!isAdd && !isDel, d => d.text_color(t.dim))
                  .child(line);
              }))
          ))
          .when(isQuestion && activeQ, el => el.child(
            v_flex().gap(4)
              .children((activeQ.options ?? []).map((opt, idx) => {
                const picked = activeQAnswer?.selectedIndices?.includes(idx);
                return h_flex().id(`prompt-q-opt-${idx}`).w_full().px(10).py(7).gap(8).items_start().rounded(9)
                  .border(1).border_color(picked ? t.accent : t.border)
                  .bg(picked ? alpha(t.accent, "18") : t.background)
                  .cursor_pointer().hover(s => s.bg(t.hover).border_color(t.input))
                  .on_click((_e, cx) => {
                    if (!this.promptSending) this.toggleQuestionOption(prompt, activeQIdx, idx, cx);
                  })
                  .child(div().mt(1).size(18).flex_none().rounded(5).bg(picked ? t.accent : t.raised)
                    .flex().items_center().justify_center()
                    .text_size(10.5).font_medium().text_color(picked ? t.accent_foreground : t.dim)
                    .child(activeQ.multiSelect ? (picked ? "✓" : String(idx + 1)) : String(idx + 1)))
                  .child(v_flex().flex_1().min_w(0).gap(2)
                    .child(div().text_size(12.5).font_medium().text_color(t.foreground).child(opt.label))
                    .when(Boolean(opt.description), d => d.child(
                      div().text_size(11.5).text_color(t.muted).child(opt.description)
                    ))
                    .when(Boolean(opt.preview), d => d.child(
                      div().mt(2).p(6).rounded(6).bg(t.surface).text_size(11).text_color(t.dim).child(opt.preview)
                    )));
              }))
              .when(activeQ.multiSelect || questions.length > 1, nav => nav.child(
                h_flex().pt(4).items_center().justify_between().gap(8)
                  .child(h_flex().gap(6).items_center()
                    .when(activeQIdx > 0, b => b.child(
                      h_flex().id("prompt-q-prev").h(26).px(10).items_center().rounded(7).cursor_pointer()
                        .bg(t.raised).text_size(11.5).text_color(t.foreground).hover(s => s.bg(t.selected))
                        .on_click((_e, cx) => { this.promptQuestionIndex = Math.max(0, activeQIdx - 1); cx.notify(); })
                        .child("Previous")
                    )))
                  .child(h_flex().id("prompt-q-submit").h(26).px(12).items_center().rounded(7).cursor_pointer()
                    .bg(t.solid).text_size(11.5).font_medium().text_color(t.solid_foreground).hover(s => s.opacity(0.9))
                    .on_click((_e, cx) => this.submitQuestionAnswers(prompt, cx))
                    .child(activeQIdx + 1 < questions.length ? "Next question" : "Submit answers"))
              ))
          ))
          .when(!isQuestion && !isSecret && Array.isArray(prompt.options) && prompt.options.length > 0, el => el.child(
            v_flex().gap(4).children(prompt.options.map((opt, idx) => {
              const tone = opt.isDecline
                ? t.blocked
                : opt.isApprove
                  ? t.done
                  : t.foreground;
              return h_flex().id(`prompt-opt-${idx}`).w_full().px(10).py(7).gap(8).items_center().rounded(9)
                .border(1).border_color(opt.selected ? alpha(accentColor, "88") : t.border)
                .bg(opt.selected ? alpha(accentColor, "14") : t.background)
                .cursor_pointer().hover(s => s.bg(t.hover).border_color(t.input))
                .on_click((_e, cx) => {
                  if (this.promptSending) return;
                  this.respondToPrompt(cx, prompt, { type: "option", optionIndex: idx });
                })
                .child(div().size(18).flex_none().rounded(5).bg(t.raised)
                  .flex().items_center().justify_center()
                  .text_size(10.5).font_medium().text_color(t.dim)
                  .child(opt.key ? opt.key.toUpperCase() : String(idx + 1)))
                .child(v_flex().flex_1().min_w(0).gap(1)
                  .child(div().text_size(12.5).font_medium().text_color(tone).child(opt.label))
                  .when(Boolean(opt.description), d => d.child(
                    div().text_size(11.5).text_color(t.muted).child(opt.description)
                  )))
                .when(opt.isApprove, d => d.child(
                  div().px(6).py(1).rounded(4).bg(alpha(t.done, "18")).text_size(10.5).text_color(t.done).child("Approve")
                ))
                .when(opt.isDecline, d => d.child(
                  div().px(6).py(1).rounded(4).bg(alpha(t.blocked, "18")).text_size(10.5).text_color(t.blocked).child("Decline")
                ));
            }))
          ))
          .when(isSecret, el => el.child(
            h_flex().id("chat-prompt-secret").gap(8).items_center()
              .child(div().flex_1().h(32).px(10).rounded(8).bg(t.background).border(1).border_color(t.input)
                .flex().items_center().text_size(12.5)
                .child(Input.new(this.secretInput).w_full()))
              .child(h_flex().id("chat-prompt-secret-send").h(32).px(12).items_center().rounded(8).cursor_pointer()
                .bg(t.solid).text_size(12).font_medium().text_color(t.solid_foreground)
                .on_click((_e, cx) => this.submitSecretPrompt(cx))
                .child("Send"))
          ))
          .when(Boolean(prompt.footerHint), el => el.child(
            div().text_size(11).text_color(t.dim).child(prompt.footerHint)
          ))
      ));
  }

  requestScrollBottom(resetFollowing = false) {
    this.pendingItemJump = false;
    this.pendingScrollOffset = null;
    this.restoringOffset = null;
    this.shouldScrollBottom = true;
    if (resetFollowing) {
      this.timeline = { following: true, lastOffset: null, expectBottom: false };
    }
  }

  requestScrollOffset(offset) {
    this.pendingItemJump = false;
    this.shouldScrollBottom = false;
    this.restoringOffset = null;
    this.pendingScrollOffset = Math.max(0, Number(offset) || 0);
    this.timeline = { following: false, lastOffset: null, expectBottom: false };
  }

  saveScrollState(key = this.activeScrollKey) {
    if (!key) return;
    if (!this.scrollByScope) this.scrollByScope = new Map();
    if (this.pendingScrollOffset !== null && this.pendingScrollOffset !== undefined) {
      this.scrollByScope.set(key, { following: false, offset: this.pendingScrollOffset });
      return;
    }
    if (this.shouldScrollBottom) {
      this.scrollByScope.set(key, { following: true, offset: 0 });
      return;
    }
    const content = this.timelineScroll?.content_size?.() ?? { width: 0, height: 0 };
    const viewport = this.timelineScroll?.viewport_size?.() ?? { width: 0, height: 0 };
    const offsetY = this.timelineScroll?.offset?.().y ?? 0;
    const measurable = content.height > 0 && viewport.height > 0;
    if (this.restoringOffset !== null && this.restoringOffset !== undefined) {
      const maxOffset = Math.max(0, content.height - viewport.height);
      if (!measurable || (maxOffset < this.restoringOffset - 0.5 && Math.abs(offsetY - maxOffset) <= 1)) {
        this.scrollByScope.set(key, { following: false, offset: this.restoringOffset });
        return;
      }
    }
    if (!measurable) {
      const prev = this.scrollByScope.get(key);
      this.scrollByScope.set(key, {
        following: Boolean(this.timeline?.following ?? true),
        offset: prev?.offset ?? 0,
      });
      return;
    }
    const step = timelineScrollStep(this.timeline, {
      force: false,
      measurable: true,
      offset: offsetY,
      contentHeight: content.height,
      viewportHeight: viewport.height,
    });
    this.scrollByScope.set(key, {
      following: step.following,
      offset: offsetY,
    });
  }

  restoreScrollState(key) {
    const saved = key && this.scrollByScope ? this.scrollByScope.get(key) : null;
    if (saved && !saved.following) {
      this.requestScrollOffset(saved.offset);
    } else {
      this.requestScrollBottom(true);
    }
  }

  syncTimelineScroll(messagesLength) {
    const content = this.timelineScroll.content_size();
    const viewport = this.timelineScroll.viewport_size();
    const offsetY = this.timelineScroll.offset().y;
    if (this.pendingScrollOffset !== null && this.pendingScrollOffset !== undefined && !this.shouldScrollBottom) {
      const targetY = this.pendingScrollOffset;
      this.pendingItemJump = false;
      if (messagesLength > 0) {
        this.pendingScrollOffset = null;
        this.restoringOffset = targetY;
        this.timeline = { following: false, lastOffset: targetY, expectBottom: false };
        this.timelineScroll.set_offset(0, targetY);
      } else {
        this.timeline = { following: false, lastOffset: null, expectBottom: false };
      }
      return { content, viewport, offsetY, restored: true };
    }
    if (this.pendingItemJump && !this.shouldScrollBottom) {
      this.pendingItemJump = false;
      this.restoringOffset = null;
      this.timeline = { following: false, lastOffset: null, expectBottom: false };
      return { content, viewport, offsetY, restored: false };
    }
    this.pendingItemJump = false;
    this.pendingScrollOffset = null;
    const measurable = content.height > 0 && viewport.height > 0;
    if (this.restoringOffset !== null && this.restoringOffset !== undefined && !this.shouldScrollBottom) {
      const targetY = this.restoringOffset;
      const maxOffset = Math.max(0, content.height - viewport.height);
      // Keep re-applying targetY if a render arrived while async children
      // (>4 KiB TextViews) were still expanding and clamping the previous frame.
      if (!measurable || (maxOffset < targetY - 0.5 && Math.abs(offsetY - maxOffset) <= 1)) {
        this.timeline = { following: false, lastOffset: targetY, expectBottom: false };
        if (messagesLength > 0) {
          this.timelineScroll.set_offset(0, targetY);
        }
        return { content, viewport, offsetY, restored: true };
      }
      this.restoringOffset = null;
    } else if (this.shouldScrollBottom) {
      this.restoringOffset = null;
    }
    const step = timelineScrollStep(this.timeline, {
      force: this.shouldScrollBottom,
      measurable,
      offset: offsetY,
      contentHeight: content.height,
      viewportHeight: viewport.height,
    });
    const pinBottom = step.following && messagesLength > 0;
    this.timeline = {
      following: step.following,
      lastOffset: pinBottom ? null : step.lastOffset,
      expectBottom: pinBottom,
    };
    this.shouldScrollBottom = false;
    if (pinBottom) {
      this.timelineScroll.scroll_to_bottom();
    } else if (measurable && messagesLength > 0) {
      // Hold the reader's current offset across transient layout shrinks
      // (e.g. Chat -> Terminal -> Chat while >4 KiB TextViews re-parse).
      this.timelineScroll.set_offset(0, offsetY);
    }
    return { content, viewport, offsetY, restored: false };
  }

  jumpToMinimapItem(item, cx, rowOffset = 0) {
    if (!item) return;
    this.shouldScrollBottom = false;
    this.pendingScrollOffset = null;
    this.restoringOffset = null;
    this.pendingItemJump = true;
    this.timeline = { following: false, lastOffset: null, expectBottom: false };
    this.minimapPinnedIndex = item.turnIndex;
    this.minimapPinnedOffset = null;
    try { this.timelineScroll?.scroll_to_item(item.rowIndex + rowOffset); } catch {}
    cx?.notify();
  }

  renderTimelineMinimap(t, messages, currentIndex, rowOffset = 0) {
    const items = deriveMinimapItems(messages);
    if (items.length < TIMELINE_MINIMAP_MIN_ITEMS) return null;
    const marks = buildMinimapMarks(items);
    if (marks.length < TIMELINE_MINIMAP_MIN_ITEMS) return null;

    const hoveredMarkIdx = this.minimapHoverIndex !== null && this.minimapHoverIndex < marks.length
      ? this.minimapHoverIndex
      : null;
    const hoveredItem = hoveredMarkIdx !== null ? marks[hoveredMarkIdx]?.primaryItem ?? null : null;
    const previewDy = minimapPreviewOffsetPx(hoveredMarkIdx, marks.length);

    const resolvedCurrent = currentIndex !== null && currentIndex >= 0 && currentIndex < items.length
      ? currentIndex
      : items.length - 1;
    const prevItem = resolvedCurrent > 0 ? items[resolvedCurrent - 1] : null;
    const nextItem = resolvedCurrent < items.length - 1 ? items[resolvedCurrent + 1] : null;

    // Docked on the RIGHT edge of the timeline: hover preview card pops out to the LEFT,
    // and right-aligned fisheye tick bars grow leftward from the right margin.
    return h_flex().id("chat-minimap").absolute().top(0).bottom(0).right(14).items_center().gap(10)
      .when(hoveredItem !== null, el => el.child(
        v_flex().id("chat-minimap-preview").w(300).p(12).gap(4).rounded(12)
          .bg(t.popover).border(1).border_color(t.border).shadow_md()
          .when(previewDy > 0, c => c.mt(previewDy * 2))
          .when(previewDy < 0, c => c.mb((-previewDy) * 2))
          .child(div().w_full().truncate().text_size(13).font_medium().text_color(t.foreground)
            .child(hoveredItem.userText))
          .when(Boolean(hoveredItem.assistantText), c => c.child(
            div().w_full().text_size(12.5).text_color(t.muted).child(hoveredItem.assistantText)
          ))
      ))
      .child(v_flex().id("chat-minimap-rail").w(28).py(6).items_end().gap(0)
        .on_hover((over, cx) => {
          this.minimapHovered = over;
          if (!over) this.minimapHoverIndex = null;
          cx.notify();
        })
        .child(div().id("chat-minimap-prev").w(24).h(20).mb(2).rounded(6).flex().items_center().justify_center()
          .when(this.minimapHovered && prevItem !== null, el => el.cursor_pointer().text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
          .when(!this.minimapHovered || prevItem === null, el => el.text_color(alpha(t.dim, this.minimapHovered ? "44" : "00")))
          .tooltip("Previous turn (Alt+↑)")
          .on_click((_e, cx) => { if (prevItem) this.jumpToMinimapItem(prevItem, cx, rowOffset); })
          .child(svg("mods/chat/chevron-up.svg").size(12)))
        .children(marks.map((mark, markIdx) => {
          const isCurrent = mark.items.some(it => it.turnIndex === resolvedCurrent);
          const isHovered = hoveredMarkIdx === markIdx;
          const nearHover = hoveredMarkIdx !== null && Math.abs(markIdx - hoveredMarkIdx) <= 1;
          const width = minimapBarWidth(markIdx, hoveredMarkIdx, isCurrent);
          const barColor = isHovered
            ? t.foreground
            : isCurrent
              ? alpha(t.foreground, "aa")
              : nearHover
                ? alpha(t.foreground, "80")
                : alpha(t.muted, "48");
          return div().id(`minimap-mark-${markIdx}`).w(28).h(8).flex().items_center().justify_end().cursor_pointer()
            .on_hover((over, cx) => {
              if (over) {
                this.minimapHovered = true;
                this.minimapHoverIndex = markIdx;
                cx.notify();
              } else if (this.minimapHoverIndex === markIdx) {
                this.minimapHoverIndex = null;
                cx.notify();
              }
            })
            .on_click((_e, cx) => this.jumpToMinimapItem(mark.primaryItem, cx, rowOffset))
            .child(div().h(2).w(width).rounded_full().bg(barColor));
        }))
        .child(div().id("chat-minimap-next").w(24).h(20).mt(2).rounded(6).flex().items_center().justify_center()
          .when(this.minimapHovered && nextItem !== null, el => el.cursor_pointer().text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
          .when(!this.minimapHovered || nextItem === null, el => el.text_color(alpha(t.dim, this.minimapHovered ? "44" : "00")))
          .tooltip("Next turn (Alt+↓)")
          .on_click((_e, cx) => { if (nextItem) this.jumpToMinimapItem(nextItem, cx, rowOffset); })
          .child(svg("mods/workspace-chrome/chevron-down.svg").size(12))));
  }

  renderScrollToEndPill(t, hasMessages, activePrompt, running, hasMinimap = false) {
    if (!hasMessages || this.timeline.following) return null;
    const label = activePrompt
      ? "Waiting for reply"
      : running
        ? "Follow live output"
        : "Jump to latest";
    return h_flex().id("chat-scroll-to-end").absolute().bottom(12).right(hasMinimap ? 52 : 24)
      .h(28).px(10).gap(5).items_center().rounded_full().cursor_pointer()
      .bg(t.popover).border(1).border_color(activePrompt ? alpha(t.blocked, "88") : t.border).shadow_md()
      .text_size(11.5).font_medium().text_color(activePrompt ? t.blocked : t.foreground)
      .hover(s => s.bg(t.hover))
      .on_click((_e, cx) => {
        this.requestScrollBottom(true);
        cx.notify();
      })
      .child(svg("mods/chat/arrow-down.svg").size(12))
      .child(label);
  }

  renderSelectionBar(t) {
    const sel = String(this.selectedText ?? "").trim();
    if (!sel) return null;
    const preview = sel.replace(/\s+/g, " ").slice(0, 72);
    return h_flex().id("chat-selection-bar").w_full().max_w(780).mb(6).px(10).py(6).gap(8).items_center()
      .rounded(10).bg(t.popover).border(1).border_color(alpha(t.accent, "66")).shadow_md()
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(`“${preview}”`))
      .child(h_flex().id("sel-cite-btn").h(22).px(8).gap(4).flex_none().items_center().rounded(6).cursor_pointer()
        .bg(t.solid).text_size(11).font_medium().text_color(t.solid_foreground).hover(s => s.opacity(0.9))
        .on_click((_e, cx) => {
          this.addCitation("Selection", sel, "quote", cx);
          this.selectedText = "";
          cx.notify();
        })
        .child(svg("mods/chat/chat.svg").size(11))
        .child("Cite"))
      .child(h_flex().id("sel-tts-btn").h(22).px(8).gap(4).flex_none().items_center().rounded(6).cursor_pointer()
        .bg(t.raised).text_size(11).text_color(t.foreground).hover(s => s.bg(t.selected))
        .on_click((_e, cx) => this.startReadAloud("selection", sel, cx))
        .child(svg("mods/chat/volume-2.svg").size(11))
        .child("Read"))
      .child(h_flex().id("sel-copy-btn").h(22).px(8).gap(4).flex_none().items_center().rounded(6).cursor_pointer()
        .bg(t.raised).text_size(11).text_color(t.foreground).hover(s => s.bg(t.selected))
        .on_click((_e, cx) => {
          this.copyText("selection", sel, cx);
          this.selectedText = "";
          cx.notify();
        })
        .child(svg("mods/chat/copy.svg").size(11))
        .child("Copy"))
      .child(div().id("sel-clear-btn").p(3).rounded(5).text_color(t.dim).cursor_pointer()
        .hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { this.selectedText = ""; cx.notify(); })
        .child(svg("mods/workspace-chrome/x.svg").size(11)));
  }

  renderReadAloudBar(t) {
    if (!this.ttsStreamId) return null;
    const snippet = this.ttsText.replace(/\s+/g, " ").slice(0, 96);
    return h_flex().id("chat-read-aloud-bar").w_full().max_w(780).mb(6).px(12).py(7).gap(8).items_center()
      .rounded(10).bg(t.surface).border(1).border_color(alpha(t.accent, "66"))
      .child(svg("mods/chat/volume-2.svg").size(14).flex_none().text_color(t.accent))
      .child(div().flex_none().text_size(11.5).font_medium().text_color(t.accent).child("Reading aloud"))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(snippet))
      .child(h_flex().id("chat-tts-rate").h(22).px(7).flex_none().items_center().rounded(6).cursor_pointer()
        .bg(t.raised).border(1).border_color(t.border).text_size(11).font_medium().text_color(t.foreground)
        .hover(s => s.bg(t.selected))
        .tooltip("Change playback speed")
        .on_click((_e, cx) => this.cycleTtsRate(cx))
        .child(`${this.ttsRate || 1}x`))
      .child(h_flex().id("chat-tts-stop").h(22).px(8).gap(4).flex_none().items_center().rounded(6).cursor_pointer()
        .bg(alpha(t.blocked, "18")).text_size(11).font_medium().text_color(t.blocked).hover(s => s.bg(alpha(t.blocked, "28")))
        .on_click((_e, cx) => this.stopReadAloud(cx))
        .child(svg("mods/chat/stop.svg").size(10))
        .child("Stop"));
  }

  renderVoiceBar(t) {
    if (this.voiceError && !this.voiceActive) {
      return h_flex().id("chat-voice-error").w_full().max_w(780).mb(6).px(12).py(7).gap(8).items_center()
        .rounded(10).bg(alpha(t.blocked, "14")).border(1).border_color(alpha(t.blocked, "55"))
        .child(svg("mods/chat/mic.svg").size(13).flex_none().text_color(t.blocked))
        .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.blocked).child(this.voiceError))
        .child(div().id("chat-voice-err-close").p(3).rounded(5).text_color(t.dim).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.voiceError = null; cx.notify(); })
          .child(svg("mods/workspace-chrome/x.svg").size(11)));
    }
    if (!this.voiceActive) return null;

    const elapsed = formatVoiceElapsed(Date.now() - (this.voiceStartedAt || Date.now()));
    const levels = Array.isArray(this.voiceLevels) ? this.voiceLevels : [0.2, 0.3, 0.25, 0.2];
    return v_flex().id("chat-voice-bar").w_full().max_w(780).mb(6).p(10).gap(6)
      .rounded(12).bg(t.surface).border(1).border_color(alpha(t.blocked, "77"))
      .child(h_flex().items_center().justify_between().gap(8)
        .child(h_flex().gap(8).items_center()
          .child(div().size(8).rounded_full().bg(t.blocked))
          .child(div().text_size(12).font_medium().text_color(t.foreground)
            .child(this.voiceReady ? "Listening…" : "Starting microphone…"))
          // Live audio waveform bars
          .child(h_flex().h(16).gap(2).items_center()
            .children(levels.map((lvl, idx) =>
              div().id(`voice-bar-${idx}`).w(3).h(Math.max(4, Math.round(lvl * 16))).rounded_full().bg(t.blocked)
            )))
          .child(div().text_size(11.5).text_color(t.dim).child(elapsed)))
        .child(h_flex().gap(6).items_center()
          .child(h_flex().id("chat-voice-cancel").h(24).px(8).items_center().rounded(6).cursor_pointer()
            .text_size(11.5).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => this.stopVoiceDictation(cx, false))
            .child("Cancel"))
          .child(h_flex().id("chat-voice-done").h(24).px(10).items_center().rounded(6).cursor_pointer()
            .bg(t.solid).text_size(11.5).font_medium().text_color(t.solid_foreground).hover(s => s.opacity(0.9))
            .on_click((_e, cx) => this.stopVoiceDictation(cx, true))
            .child("Insert"))))
      .when(Boolean(this.voicePartial), el => el.child(
        div().px(8).py(6).rounded(8).bg(t.background).border(1).border_color(t.border)
          .text_size(12.5).text_color(t.foreground).child(this.voicePartial)
      ));
  }

  renderImageLightbox(t) {
    const img = this.lightboxImage;
    if (!img) return null;
    return v_flex().id("chat-image-lightbox").absolute().top(0).bottom(0).left(0).right(0)
      .bg("#000000cc").p(24).gap(12).items_center().justify_center()
      .on_click((_e, cx) => { this.lightboxImage = null; cx.notify(); })
      .child(h_flex().w_full().max_w(720).items_center().justify_between().px(8)
        .child(div().truncate().text_size(13).font_medium().text_color("#ffffff").child(img.name || "Image preview"))
        .child(div().id("chat-lightbox-close").p(6).rounded(8).bg("#ffffff22").text_color("#ffffff").cursor_pointer()
          .hover(s => s.bg("#ffffff33"))
          .on_click((_e, cx) => { cx.stop_propagation(); this.lightboxImage = null; cx.notify(); })
          .child(svg("mods/workspace-chrome/x.svg").size(14))))
      .child(div().rounded(12).overflow_hidden().border(1).border_color("#ffffff33").bg(t.background)
        .on_click((_e, cx) => cx.stop_propagation())
        .child(image(img.preview).max_w(720).max_h(520)));
  }

  renderComposer(t, ctx, thread, model, permission, running, activePrompt) {
    const atts = this.attachments.map(normalizeAttachment).filter(Boolean);
    const cites = Array.isArray(this.citations) ? this.citations : [];
    const canSend = Boolean(this.draft.trim() || atts.length || cites.length);
    const effortLabel = model.live ? "" : formatEffort(thread.effort);
    const dangerMode = permission.danger;
    const childAlerts = this.renderChildAgentAlerts(t, ctx);
    const promptDock = this.renderTerminalPromptDock(t, ctx, activePrompt);
    const selectionBar = this.renderSelectionBar(t);
    const readAloudBar = this.renderReadAloudBar(t);
    const voiceBar = this.renderVoiceBar(t);
    const stashCount = this.scopeStash(ctx.scopeKey).length;

    const promptHint = activePrompt
      ? activePrompt.kind === "question"
        ? "Or type a custom answer and press Enter…"
        : activePrompt.kind === "trust"
          ? "Choose Trust this folder or Cancel above."
          : activePrompt.kind === "approval" || activePrompt.kind === "plan-approval"
            ? "Type feedback to decline / redirect this request…"
            : null
      : null;

    return v_flex().id("chat-composer-wrap").w_full().px(20).pt(8).pb(16).flex_none().items_center()
      .when(childAlerts !== null, el => el.child(childAlerts))
      .when(selectionBar !== null, el => el.child(selectionBar))
      .when(readAloudBar !== null, el => el.child(readAloudBar))
      .when(voiceBar !== null, el => el.child(voiceBar))
      .when(promptDock !== null, el => el.child(promptDock))
      .when(Boolean(this.trigger && this.currentMenuItems().length > 0), el => el.child(this.renderAutocompletePopup(t)))
      .when(this.pickerOpen, el => el.child(this.renderModelPicker(t, thread, model.live, model.provider)))
      .when(this.modeOpen, el => el.child(this.renderModePicker(t, thread, permission.live)))
      .when(this.stashOpen, el => el.child(this.renderStashPopover(t, ctx)))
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
        // Context prompt hint banner when answering an interactive prompt
        .when(Boolean(promptHint), el => el.child(
          h_flex().items_center().justify_between().gap(8).text_size(11).text_color(t.muted)
            .child(div().child(promptHint))
        ))
        // Citation / terminal context chips
        .when(cites.length > 0, el => el.child(
          h_flex().gap(6).flex_wrap().items_center().children(cites.map(c =>
            h_flex().id(`cite-chip-${c.id}`).h(24).px(8).gap(6).items_center().rounded(8)
              .bg(alpha(t.accent, "16")).border(1).border_color(alpha(t.accent, "44"))
              .text_size(11.5).text_color(t.foreground)
              .child(svg(c.kind === "terminal" ? "mods/chat/terminal.svg" : "mods/chat/chat.svg").size(11).text_color(t.accent))
              .child(div().max_w(220).truncate().child(`${c.label}: ${c.text.replace(/\s+/g, " ").slice(0, 60)}`))
              .child(div().id(`cite-x-${c.id}`).text_color(t.dim).cursor_pointer().hover(s => s.text_color(t.foreground))
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  this.citations = this.citations.filter(item => item.id !== c.id);
                  cx.notify();
                })
                .child(svg("mods/workspace-chrome/x.svg").size(11)))
          ))
        ))
        // Attachment preview strip: square image thumbnails with floating top-right X (t3code style) + file chips
        .when(atts.length > 0, el => el.child(
          h_flex().gap(8).flex_wrap().items_center().children(atts.map((att, i) => {
            const preview = this.resolvePreview(att);
            if (att.isImage && preview) {
              return div().id(`att-img-${i}`).relative().size(64).rounded(10).overflow_hidden().cursor_pointer()
                .bg(t.background).border(1).border_color(t.border).hover(s => s.border_color(t.accent))
                .flex().items_center().justify_center()
                .tooltip(`${att.name} · Click to zoom`)
                .on_click((_e, cx) => {
                  this.lightboxImage = { preview, name: att.name, path: att.path };
                  cx.notify();
                })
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
        // Bottom controls strip (paperclip + terminal snapshot + stash + permission mode left; model + effort pill + send/stop right)
        .child(h_flex().items_center().justify_between().gap(8).pt(2)
          .child(h_flex().gap(4).items_center()
            .child(div().id("chat-attach-btn").size(28).flex().items_center().justify_center().rounded(7).cursor_pointer()
              .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Attach images or files (or paste / drop)")
              .on_click((_e, cx) => this.attachFiles(cx))
              .child(svg("mods/chat/paperclip.svg").size(15)))
            .child(h_flex().id("chat-stash-btn").h(28)
              .when(stashCount > 0, el => el.px(7))
              .when(stashCount === 0, el => el.w(28))
              .gap(4).items_center().justify_center().rounded(7).cursor_pointer()
              .when(this.stashOpen, el => el.bg(t.selected).text_color(t.foreground))
              .when(!this.stashOpen, el => el.text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
              .tooltip(stashCount > 0 ? `Stashed drafts (${stashCount}) · Cmd/Ctrl+Shift+S to stash` : "Stash current draft (Cmd/Ctrl+Shift+S)")
              .on_click((_e, cx) => {
                if (this.draft.trim() || this.attachments.length) {
                  this.stashCurrentDraft(cx);
                } else {
                  this.stashOpen = !this.stashOpen;
                  this.pickerOpen = false;
                  this.modeOpen = false;
                  this.historyOpen = false;
                  this.detailsOpen = false;
                  cx.notify();
                }
              })
              .child(svg("mods/chat/bookmark.svg").size(14))
              .when(stashCount > 0, el => el.child(div().text_size(11).font_medium().child(String(stashCount)))))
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
                this.detailsOpen = false;
                this.stashOpen = false;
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
              .tooltip(model.live ? `Terminal model: ${model.label} · Click to configure or /model` : "Choose provider, model & reasoning effort (Cmd/Ctrl+K)")
              .on_click((_e, cx) => {
                this.pickerOpen = !this.pickerOpen;
                this.historyOpen = false;
                this.modeOpen = false;
                this.detailsOpen = false;
                this.stashOpen = false;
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
            // Voice dictation microphone button (matches Image #1 right beside Send)
            .child(div().id("chat-voice-btn").size(28).rounded_full().flex().items_center().justify_center().cursor_pointer()
              .when(this.voiceActive, el => el.bg(alpha(t.blocked, "22")).text_color(t.blocked).hover(s => s.bg(alpha(t.blocked, "33"))))
              .when(!this.voiceActive, el => el.text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
              .tooltip(this.voiceActive ? "Stop dictation & insert text" : "Voice dictation")
              .on_click((_e, cx) => this.toggleVoiceDictation(cx))
              .child(svg("mods/chat/mic.svg").size(15)))
            // Separate Send/Steer + Stop buttons when running with draft text so mouse matches Enter.
            .when(running && canSend, el => el.child(
              div().id("chat-steer-btn").size(30).rounded_full().flex().items_center().justify_center()
                .bg(t.solid).text_color(t.solid_foreground).cursor_pointer()
                .tooltip("Send immediately / steer running turn (Enter)")
                .on_click((_e, cx) => this.sendCurrent(cx))
                .child(svg("mods/chat/arrow-up.svg").size(15)),
            ))
            .child(div().id("chat-send-btn").size(30).rounded_full().flex().items_center().justify_center()
              .when(running, el => el.bg(canSend ? t.raised : t.solid)
                .when(canSend, b => b.border(1).border_color(t.input).text_color(t.foreground))
                .when(!canSend, b => b.text_color(t.solid_foreground))
                .cursor_pointer()
                .tooltip("Stop response (Esc)")
                .on_click((_e, cx) => this.stopThread(thread.id, cx))
                .child(svg("mods/chat/stop.svg").size(12)))
              .when(!running && canSend, el => el.bg(t.solid).text_color(t.solid_foreground).cursor_pointer()
                .tooltip(activePrompt ? "Reply to terminal prompt (Enter)" : "Send message (Enter)")
                .on_click((_e, cx) => this.sendCurrent(cx))
                .child(svg("mods/chat/arrow-up.svg").size(15)))
              .when(!running && !canSend, el => el.bg(t.raised).text_color(t.dim)
                .child(svg("mods/chat/arrow-up.svg").size(15)))))));
  }

  render(cx) {
    const t = theme();
    const ctx = this.currentContext();
    this.syncScope(ctx);
    this.reattachCarriedThread(ctx);
    if (!checking()) {
      this.loadCatalog(cx, ctx.machine, ctx.cwd);
      this.ensureWorkspaceIndex(cx, ctx);
    }

    this.reattachLiveRunners(cx);
    this.publishChatAgents(cx);
    const thread = this.activeThread(ctx);
    if (!checking() && this.isChatViewShown() && thread.finishedAt && (thread.seenAt ?? 0) < thread.finishedAt) {
      thread.seenAt = thread.finishedAt;
      this.persist();
    }
    const allScopeThreads = this.scopeThreads(ctx.scopeKey);
    const messages = thread.messages ?? [];
    const loading = null;
    const activePrompt = this.activePrompt(thread);
    this.syncPromptUiState(activePrompt);
    const running = this.isThreadRunning(thread);
    const liveSession = this.sessionFor(thread);

    if (running) {
      // Anchor the elapsed timer to the prompt that started the turn, not to
      // the first render that noticed the running state.
      const anchor = Number.isFinite(liveSession?.turnStartedAt) && liveSession.turnStartedAt > 0
        ? liveSession.turnStartedAt
        : Date.now();
      const prev = this.workingSinceByScope.get(ctx.scopeKey);
      if (!Number.isFinite(prev) || anchor > prev) this.workingSinceByScope.set(ctx.scopeKey, anchor);
    } else {
      this.workingSinceByScope.delete(ctx.scopeKey);
    }
    const workingSince = this.workingSinceByScope.get(ctx.scopeKey);
    const workingElapsed = workingSince ? formatDuration(Math.max(1000, Date.now() - workingSince)) : "";

    const status = this.liveStatus(ctx, thread, activePrompt, workingElapsed);
    if (!checking() && this.trigger?.trigger === "#") {
      this.ensureGitRefs(cx, ctx);
    }

    const model = this.composerModel(ctx, thread, null);
    const permission = this.composerPermission(ctx, thread, null);
    const usage = this.activeUsage(ctx, thread);
    const configuredMaxContext = model.info?.model?.contextWindow || model.info?.provider?.maxContextTokens || null;
    const contextMeter = computeContextMeter(usage, model.info?.model?.id || thread.model, { configuredMaxContext });
    const todos = this.activeTodos(ctx, thread);
    const findMatches = this.findOpen ? findTimelineMatches(messages, this.findQuery) : [];
    const activeFindMsgId = findMatches.length
      ? findMatches[Math.min(this.findActiveIdx, findMatches.length - 1)]?.messageId
      : null;

    const { content, viewport, offsetY } = this.syncTimelineScroll(messages.length);
    if (this.timeline.following) {
      this.minimapPinnedIndex = null;
      this.minimapPinnedOffset = null;
    } else if (this.minimapPinnedIndex !== null) {
      if (this.minimapPinnedOffset === null) this.minimapPinnedOffset = offsetY;
      else if (Math.abs(offsetY - this.minimapPinnedOffset) > 24) {
        this.minimapPinnedIndex = null;
        this.minimapPinnedOffset = null;
      }
    }

    const minimapItems = deriveMinimapItems(messages);
    const minimapCur = estimateCurrentMinimapIndex(minimapItems, messages.length, {
      following: this.timeline.following,
      offsetY,
      contentHeight: content.height,
      viewportHeight: viewport.height,
      pinnedIndex: this.minimapPinnedIndex,
    });
    const minimap = this.renderTimelineMinimap(t, messages, minimapCur, 0);

    const headerPopover = this.renderHeaderPopovers(t, ctx, thread, allScopeThreads, contextMeter, todos);
    const findBar = this.renderFindBar(t, findMatches);
    const banner = this.renderBannerLane(t, ctx, thread, model.info?.provider);
    const scrollPill = this.renderScrollToEndPill(t, messages.length > 0, activePrompt, running, minimap !== null);
    const lightbox = this.renderImageLightbox(t);

    return v_flex().id("chat-root").relative().size_full().bg(t.background).text_color(t.foreground)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKeyDown(e, cx))
      .on_drop((e, cx) => {
        const paths = Array.isArray(e?.paths) ? e.paths : [];
        if (paths.length) this.addAttachmentPaths(paths, cx);
      })
      .child(this.renderHeader(t, ctx, thread, allScopeThreads, messages.length > 0, loading, status, contextMeter, todos, activePrompt, cx))
      .when(headerPopover !== null, el => el.child(headerPopover))
      .when(findBar !== null, el => el.child(findBar))
      .when(banner !== null, el => el.child(banner))
      .child(div().relative().flex_1().min_h(0).w_full()
        .child(v_flex().id("chat-timeline").size_full().pl(20).pr(minimap !== null ? 48 : 20).py(12).items_center()
          .overflow_y_scroll().track_scroll(this.timelineScroll)
          .when(messages.length === 0 && !loading, el => el.child(this.renderEmptyState(t, ctx, thread, "")))
          .when(messages.length > 0, el => el
            .children(
              messages.map((msg, idx) =>
                div().id(`row-${msg.id}`).w_full().max_w(780)
                  .child(this.renderMessage(t, msg, thread, messages, idx, running, msg.id === activeFindMsgId, workingElapsed))
              )
            )))
        .when(minimap !== null, el => el.child(minimap))
        .child(Scrollbar.vertical("chat-timeline").viewport_from_layout().absolute().top(0).bottom(0).right(2).w(8))
        .when(scrollPill !== null, el => el.child(scrollPill)))
      .child(this.renderComposer(t, ctx, thread, model, permission, running, activePrompt))
      .when(lightbox !== null, el => el.child(lightbox));
  }
}
