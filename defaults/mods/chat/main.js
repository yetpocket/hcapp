// t3code-inspired Chat view for Herdr: streams Claude Code and Codex turns
// with @ files, $ skills, / commands, attachments, model/effort picker,
// collapsible work log (thinking + tool calls), and thread persistence.

import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, TextareaState, Textarea, TextView, ScrollHandle, Scrollbar } from "gpui-base";
import {
  spaces, panes, terminals, agents, focused, home, appHome, checking, theme, settings, window, layout, run, exec, hc,
  shared, setShared, openOverlay,
  readTextFile, writeTextFile, terminalRows, knownAgents, pickFiles, pasteClipboard, stageImage,
  streamStart, streamNext, streamStop,
  nextCommand, notify,
} from "herdr";
import {
  DEFAULT_EFFORTS, PERMISSION_MODES, formatEffort, stripAnsi, isImagePath,
  parseClaudeSettings, hasClaudeGatewayConfig, fetchClaudeGatewayModels,
  parseCodexToml, buildCatalog, findModelInfo,
  classifyProviderError, formatRetryStatus,
} from "./providers.js";
import {
  isFishShell, detectTerminalProvider, formatPromptForTerminal, terminalLaunchPermissionMode,
  buildInteractiveLaunchCommand, createTranscriptState,
  appendClaudeTranscriptLines, appendCodexTranscriptLines,
  prependTranscriptLines, SESSION_POLL_SCRIPT, SESSION_PAGE_SCRIPT,
  reconcilePendingPrompts, reconcilePendingPromptsDetailed, hasAssistantReplyAfter,
  observePendingPromptsStatus, pruneSettledPendingPrompts,
} from "./terminal-sync.js";
import {
  rowsToPlainText, parseTerminalScreenPrompt, extractTerminalScreenError,
  mergeTerminalPrompt, buildTerminalPromptResponseActions, lastMeaningfulTerminalLine,
} from "./terminal-prompt.js";
import {
  BUILTIN_COMMANDS, detectTrigger, applyCompletion, filterItems,
  buildPromptHistoryStep, findTimelineMatches, proposedPlanTitle, collapsedPlanPreview,
  computeContextMeter,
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
    this.gatewayModelsCache = new Map(); // machineKey -> raw /v1/models JSON
    this.remoteHomes = new Map(); // machine -> remote $HOME
    this.termSync = new Map(); // terminalId -> live transcript & screen sync state
    this.externalSync = new Map(); // externalAgent.key -> live transcript sync state
    this.lastExternalKey = null;
    this.externalScopeAnchor = null;
    this.lastTermSignal = ""; // detects turn/status/terminal changes for immediate refresh
    this.preloadingTranscript = false;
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

    // Interactive terminal prompt state (approvals, AskUserQuestion, ExitPlanMode, CLI prompts)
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

    // Embedded live terminal drawer (`chat-terminal` in main.json).
    this.chatTerminalAutoOpened = false;
    this.chatTerminalAutoKey = null;
    this.dismissedRawPromptKeys = new Set();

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

    // Prune any stale `chat.working` hints left over from an earlier session.
    const existingHints = shared("chat.working");
    if (existingHints && typeof existingHints === "object") {
      const nowMs = Date.now();
      const kept = {};
      let pruned = false;
      for (const [addr, ts] of Object.entries(existingHints)) {
        if (typeof ts === "number" && Number.isFinite(ts) && nowMs - ts < 20000) kept[addr] = ts;
        else pruned = true;
      }
      if (pruned) setShared("chat.working", kept);
    }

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
      const termInfo = this.getTerminalInfo(ctx.terminalId);
      this.pollActiveTerminal(cx);
      if (!ctx.terminalId || sync?.hasLoaded || sync?.loadFailed) {
        this.preloadAgentTranscript(cx, ctx.terminalId);
      }
      // Keep live elapsed working timer and voice recording clock ticking smoothly.
      if (this.isTerminalBusy(ctx.terminalId, termInfo) || this.voiceActive) {
        cx.notify();
      }
    });
  }

  async close() {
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
      // Restore where the reader left this tab (or start at the newest message
      // on first visit / when they left it following the bottom).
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
        startOffset: 0,
        hasEarlier: false,
        loadingEarlier: false,
        lastEarlierAt: 0,
        provider: null,
        sessionId: null,
        transcript: null,
        hasLoaded: false,
        loadFailed: false,
        consecutiveErrors: 0,
        sawSession: false,
        screenPreview: "",
        rawScreen: "",
        screenPrompt: null,
        activePrompt: null,
        screenError: null,
        pendingPrompts: [],
        awaitingReply: null,
        repoll: false,
        lastPollAt: 0,
      };
      this.termSync.set(terminalId, sync);
    }
    return sync;
  }

  // Claims an initial prompt submitted from New Agent (or an empty Chat launch)
  // so it renders immediately in the new terminal's Chat view while Claude/Codex boots.
  consumePendingLaunch(ctx, thread, termInfo) {
    if (checking() || typeof shared !== "function") return;
    const launch = shared("chat.pendingLaunch");
    if (!launch || typeof launch !== "object") return;
    const now = Date.now();
    if (launch.at && now - launch.at > 30000) {
      try { setShared?.("chat.pendingLaunch", null); } catch {}
      return;
    }
    const terminalId = ctx?.terminalId;
    if (!terminalId) return;
    const known = Array.isArray(launch.knownTerminals) ? launch.knownTerminals : [];
    if (known.includes(terminalId)) return;
    if ((launch.machine ?? null) !== (ctx.machine ?? null)) return;
    if (launch.spaceId && launch.spaceId !== ctx.spaceId) return;

    try { setShared?.("chat.pendingLaunch", null); } catch {}

    const normalizedAtts = Array.isArray(launch.attachments)
      ? launch.attachments
          .map(a => normalizeAttachment(typeof a === "string" ? { path: a } : a))
          .filter(Boolean)
      : [];
    const rawText = String(launch.text ?? "").trim();
    const formattedText = String(launch.formattedText ?? rawText).trim();
    const text = rawText || (normalizedAtts.length ? "" : formattedText);
    if (!text && !formattedText && !normalizedAtts.length) return;

    const sync = this.ensureTermSync(terminalId);
    const existingMsgs = sync.transcript?.messages ?? [];
    const lastExisting = existingMsgs.length ? existingMsgs[existingMsgs.length - 1] : null;
    const pending = {
      id: makeId("u"),
      text,
      formattedText: formattedText || text,
      attachments: normalizedAtts,
      at: launch.at || now,
      sentAt: launch.at || now,
      sessionId: sync.sessionId,
      sentStatus: termInfo?.status ?? "idle",
      sentTurn: typeof termInfo?.turn === "number" ? termInfo.turn : null,
      sawCoreWorking: false,
      sawNonWorkingAfterSend: false,
      launchTimeoutMs: 60000,
      baseMsgCount: existingMsgs.length,
      baseLastMsgId: lastExisting?.id ?? null,
    };
    const unmatched = reconcilePendingPrompts([pending], existingMsgs);
    if (!unmatched.length) return;
    if (!Array.isArray(sync.pendingPrompts)) sync.pendingPrompts = [];
    sync.pendingPrompts.push(pending);
    if (launch.provider && !thread.provider) thread.provider = launch.provider;
    if (launch.model && !thread.model) thread.model = launch.model;
    if (!thread.title || thread.title === "New chat") {
      thread.title = deriveThreadTitle(text || normalizedAtts[0]?.name || baseName(normalizedAtts[0]?.path));
    }
    this.setWorkingHint(terminalId, true);
    this.requestScrollBottom(true);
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
    sync.startOffset = 0;
    sync.hasEarlier = false;
    sync.loadingEarlier = false;
    sync.transcript = null;
    sync.sawSession ||= Boolean(provider);
    sync.screenPreview = "";
    sync.awaitingReply = null;
    // An optimistic prompt belongs to the session it was sent to. A prompt
    // that launched an agent has no session yet; keep it for the first poll.
    if (sync.pendingPrompts?.length) {
      const kept = [];
      for (const p of sync.pendingPrompts) {
        if (!p.sessionId) {
          if (sessionId) p.sessionId = sessionId;
          kept.push(p);
        }
      }
      sync.pendingPrompts = kept;
      if (!kept.length) this.setWorkingHint(ctx.terminalId, false);
    } else {
      this.setWorkingHint(ctx.terminalId, false);
    }

    const thread = this.findThread(ctx);
    if (thread) {
      thread.sessionId = sessionId;
      thread.title = "New chat";
      thread.bannerError = null;
    }
    if (this.lastScopeKey === ctx.scopeKey) {
      this.selectedText = "";
      this.requestScrollBottom(true);
    }
    return true;
  }

  isTerminalBusy(terminalId, termInfo) {
    if (!terminalId) return false;
    const sync = this.termSync.get(terminalId);
    const status = termInfo?.status;
    if (status === "blocked" || status === "error") return false;
    if (sync?.activePrompt) return false;
    if (sync?.pendingPrompts?.length || sync?.awaitingReply) return true;
    return status === "working";
  }

  layoutRoot() {
    if (typeof layout !== "function") return null;
    try {
      const l = layout();
      return l?.root ?? l ?? null;
    } catch {
      return null;
    }
  }

  chatTerminalNode() {
    return findLayoutNode(this.layoutRoot(), "chat-terminal");
  }

  isChatTerminalOpen() {
    const node = this.chatTerminalNode();
    return Boolean(node && !node.hidden);
  }

  openFullTerminal() {
    const ctx = this.currentContext();
    if (ctx?.tabId && typeof setShared === "function") {
      const prev = shared("work.tabModes");
      setShared("work.tabModes", { ...(prev && typeof prev === "object" ? prev : {}), [ctx.tabId]: "main" });
    }
    run("layout.select", { stack: "work-mode", child: "main" });
    if (typeof setShared === "function") setShared("work.mode", "main");
  }

  openChatTerminal(terminalId, { auto = false, focus = true } = {}) {
    if (!this.chatTerminalNode()) {
      this.openFullTerminal();
      return;
    }
    this.chatTerminalAutoOpened = Boolean(auto);
    if (!auto) this.chatTerminalAutoKey = null;
    run("layout.show", { id: "chat-terminal" });
    if (focus && terminalId) {
      run("pane.focus", { terminal: terminalId });
    }
  }

  closeChatTerminal({ focusInput = true } = {}) {
    this.chatTerminalAutoOpened = false;
    this.chatTerminalAutoKey = null;
    if (this.chatTerminalNode()) {
      run("layout.hide", { id: "chat-terminal" });
    }
    if (focusInput) {
      try { this.input?.focus(); } catch {}
    }
  }

  toggleChatTerminal(ctx, activePrompt = null) {
    if (!this.chatTerminalNode()) {
      this.openFullTerminal();
      return;
    }
    if (this.isChatTerminalOpen()) {
      if (activePrompt?.kind === "raw-blocked" && ctx?.terminalId) {
        this.dismissedRawPromptKeys.add(`${ctx.terminalId}:${activePrompt.id}`);
      }
      this.closeChatTerminal({ focusInput: true });
    } else {
      if (activePrompt?.kind === "raw-blocked" && ctx?.terminalId) {
        this.dismissedRawPromptKeys.delete(`${ctx.terminalId}:${activePrompt.id}`);
      }
      this.openChatTerminal(ctx?.terminalId, { auto: false, focus: true });
    }
  }

  syncAutoChatTerminal(ctx, activePrompt) {
    if (checking()) return;
    const root = this.layoutRoot();
    const node = findLayoutNode(root, "chat-terminal");
    if (!node) return;
    const workMode = findLayoutNode(root, "work-mode");
    if (workMode && workMode.active && workMode.active !== "chat") return;

    const isOpen = !node.hidden;
    if (activePrompt?.kind === "raw-blocked" && ctx?.terminalId) {
      const key = `${ctx.terminalId}:${activePrompt.id}`;
      if (!this.dismissedRawPromptKeys.has(key)) {
        if (!isOpen && this.chatTerminalAutoKey !== key) {
          this.chatTerminalAutoOpened = true;
          this.chatTerminalAutoKey = key;
          run("layout.show", { id: "chat-terminal" });
          run("pane.focus", { terminal: ctx.terminalId });
        } else if (isOpen && this.chatTerminalAutoOpened && this.chatTerminalAutoKey !== key) {
          this.chatTerminalAutoKey = key;
        }
      }
      return;
    }

    if (this.chatTerminalAutoOpened) {
      this.chatTerminalAutoOpened = false;
      this.chatTerminalAutoKey = null;
      if (isOpen) {
        run("layout.hide", { id: "chat-terminal" });
        try { this.input?.focus(); } catch {}
      }
    }
  }

  readLiveTerminalRows(terminalId) {
    if (!terminalId || typeof terminalRows !== "function") return null;
    try {
      const probe = terminalRows(terminalId, 0, 1);
      if (!probe || !Number.isFinite(probe.total) || probe.total <= 0) return null;
      const count = Math.min(60, probe.total);
      const from = Math.max(0, probe.total - count);
      const slice = terminalRows(terminalId, from, count);
      return slice ? rowsToPlainText(slice) : null;
    } catch {
      return null;
    }
  }

  activeTerminalPrompt(ctx, termInfo) {
    if (!ctx?.terminalId) return null;
    const sync = this.termSync.get(ctx.terminalId);
    if (sync?.activePrompt) return sync.activePrompt;
    // Even before the next async poll returns, compute synchronously from live VT rows or transcript.
    const liveScreen = this.readLiveTerminalRows(ctx.terminalId) ?? sync?.rawScreen ?? "";
    const provider = sync?.provider || detectTerminalProvider(termInfo) || null;
    const isBlocked = termInfo?.status === "blocked" || termInfo?.status === "error";
    const parsed = liveScreen ? parseTerminalScreenPrompt(liveScreen, { isBlocked, provider }) : null;
    return mergeTerminalPrompt(parsed, sync?.transcript, termInfo, liveScreen);
  }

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

  respondToTerminalPrompt(cx, prompt, response) {
    const ctx = this.currentContext();
    const terminalId = ctx.terminalId;
    if (!terminalId || !prompt || this.promptSending) return;
    const actions = buildTerminalPromptResponseActions(prompt, response);
    if (!actions.length) return;

    const sync = this.ensureTermSync(terminalId);
    this.promptSending = true;
    cx.notify();

    cx.spawn(async cx => {
      try {
        for (const action of actions) {
          if (action.type === "keys" && Array.isArray(action.keys) && action.keys.length) {
            const r = await hc(["keys", terminalId, ...action.keys]);
            if (r.code !== 0) {
              const thread = this.activeThread(ctx);
              thread.bannerError = (r.stderr || r.stdout || `Failed to send key to ${terminalId}`).trim();
              break;
            }
          } else if (action.type === "send") {
            const r = await hc(["send", "--force", terminalId, action.text ?? ""]);
            if (r.code !== 0) {
              const thread = this.activeThread(ctx);
              thread.bannerError = (r.stderr || r.stdout || `Failed to send reply to ${terminalId}`).trim();
              break;
            }
          }
        }
        sync.activePrompt = null;
        sync.screenPrompt = null;
        this.promptLastId = null;
        this.promptAnswers = {};
        this.promptQuestionIndex = 0;
        this.secretValue = "";
        try { this.secretInput?.set_value(""); } catch {}
        this.pollActiveTerminal(cx, true);
      } catch (err) {
        const thread = this.activeThread(ctx);
        thread.bannerError = String(err?.message ?? err ?? "Failed to reply to terminal prompt");
      } finally {
        this.promptSending = false;
        cx.notify();
      }
    });
  }

  submitSecretPrompt(cx) {
    const ctx = this.currentContext();
    const prompt = this.activeTerminalPrompt(ctx, this.getTerminalInfo(ctx.terminalId));
    if (!prompt || !prompt.secret) return;
    const val = this.secretValue;
    this.secretValue = "";
    try { this.secretInput?.set_value(""); } catch {}
    this.respondToTerminalPrompt(cx, prompt, { type: "text", text: val });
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
    // Single-select on final (or only) question submits immediately (t3code parity)
    this.respondToTerminalPrompt(cx, prompt, {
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
    this.respondToTerminalPrompt(cx, prompt, {
      type: "question-answers",
      answers: this.promptAnswers,
    });
  }

  otherBlockedAgents(ctx) {
    if (typeof agents !== "function") return [];
    try {
      return (agents() ?? []).filter(a => a && a.status === "blocked" && a.address && a.address !== ctx?.terminalId);
    } catch {
      return [];
    }
  }

  // Returns the live messages to display for `thread`: synced directly from the
  // linked terminal's Claude/Codex transcript when available, plus any optimistic
  // prompt just sent from Chat before the transcript flushes it.
  displayedMessages(ctx, thread, termInfo) {
    const sync = ctx.terminalId ? this.termSync.get(ctx.terminalId) : null;
    if (!sync) return thread.messages;

    const busy = termInfo?.status === "working";
    const blocked = termInfo?.status === "blocked" || termInfo?.status === "error" || Boolean(sync.activePrompt);
    const activeTurn = busy || (!blocked && Boolean(sync.pendingPrompts?.length || sync.awaitingReply));
    let lastDialogueIdx = -1;
    if (sync.transcript?.messages) {
      for (let i = sync.transcript.messages.length - 1; i >= 0; i--) {
        const role = sync.transcript.messages[i]?.role;
        if (role === "user" || role === "assistant") {
          lastDialogueIdx = i;
          break;
        }
      }
    }
    let base = sync.transcript
      ? sync.transcript.messages.map((m, idx) => {
          const isLastAssistant = idx === lastDialogueIdx && m.role === "assistant";
          const work = Array.isArray(m.work)
            ? m.work.map(w => ({
                ...w,
                status: (!activeTurn && w.status === "running") ? "done" : w.status,
              }))
            : [];
          return {
            ...m,
            work,
            streaming: isLastAssistant && activeTurn,
          };
        })
      : sync.sawSession ? [] : thread.messages;

    const makeWaitMessage = (idPrefix, at) => ({
      id: `${idPrefix}-wait`,
      role: "assistant",
      text: "",
      work: [],
      error: null,
      streaming: true,
      provider: sync.provider || thread.provider,
      model: sync.provider ? (sync.transcript?.model || "") : thread.model,
      at: at ?? Date.now(),
      durationMs: 0,
    });

    const unmatched = sync.pendingPrompts?.length
      ? reconcilePendingPrompts(sync.pendingPrompts, base)
      : [];
    if (unmatched.length) {
      const last = unmatched[unmatched.length - 1];
      base = [
        ...base,
        ...unmatched.map(p => ({
          id: p.id,
          role: "user",
          text: p.text,
          attachments: p.attachments ?? [],
          at: p.at,
        })),
        makeWaitMessage(last.id, last.at),
      ];
    } else if (activeTurn) {
      // User message has already flushed into JSONL, but the first assistant
      // chunk has not arrived yet: keep the Thinking… row visible seamlessly.
      let lastDialogue = null;
      for (let i = base.length - 1; i >= 0; i--) {
        if (base[i]?.role === "user" || base[i]?.role === "assistant") {
          lastDialogue = base[i];
          break;
        }
      }
      if (lastDialogue?.role === "user") {
        base = [...base, makeWaitMessage(lastDialogue.id, lastDialogue.at)];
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
    if (sync.inFlight) {
      if (force) sync.repoll = true;
      return;
    }

    const now = Date.now();
    const busy = this.isTerminalBusy(terminalId, termInfo);
    const blocked = termInfo?.status === "blocked" || termInfo?.status === "error";
    const minInterval = (busy || blocked || sync.activePrompt) ? 600 : 2400;
    if (!force && now - sync.lastPollAt < minInterval) return;

    sync.inFlight = true;
    sync.repoll = false;
    sync.lastPollAt = now;
    const providerHint = detectTerminalProvider(termInfo) || sync.provider || "";
    const machine = ctx.machine ?? null;
    const cwd = ctx.cwd ?? "";

    cx.spawn(async cx => {
      let changed = false;
      let loaded = false;
      let hasMore = false;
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
          { on: machine, timeout: 15000 }
        );
        if (r.code !== 0) return;

        const out = r.stdout ?? "";
        const nl = out.indexOf("\n");
        const header = (nl >= 0 ? out.slice(0, nl) : out).trim();
        const body = nl >= 0 ? out.slice(nl + 1) : "";

        const [kind, provider, sessionId, sizeStr, filePath, extraFlag] = header.split("\t");
        hasMore = kind === "DELTA" && extraFlag === "1";
        if (kind === "FULL" || kind === "DELTA") {
          changed = this.bindTerminalSession(ctx, sync, provider, sessionId);
          if (kind === "FULL" || !sync.transcript || sync.filePath !== filePath) {
            sync.transcript = createTranscriptState(provider);
            const startOff = kind === "FULL" ? Math.max(0, Number(extraFlag) || 0) : 0;
            sync.startOffset = startOff;
            sync.hasEarlier = startOff > 0;
          }
          sync.filePath = filePath;
          sync.byteOffset = Number(sizeStr) || 0;
          sync.screenPreview = "";

          // JSONL writes may be observed mid-record. Keep the unfinished tail
          // with this transcript so the next delta completes it instead of losing it.
          const prevPending = sync.transcript.pendingLine ?? "";
          const chunk = (prevPending.length > 4_000_000 ? "" : prevPending) + body;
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
            if (kind === "FULL" && this.lastScopeKey === ctx.scopeKey) this.requestScrollBottom(true);
          }

          if (sync.pendingPrompts?.length && sync.transcript.messages.length > 0) {
            const { remaining, matched } = reconcilePendingPromptsDetailed(sync.pendingPrompts, sync.transcript.messages);
            if (matched.length) {
              sync.pendingPrompts = remaining;
              const latestMatch = matched[matched.length - 1];
              const latestInfo = this.getTerminalInfo(terminalId) ?? termInfo;
              const hasReply = hasAssistantReplyAfter(sync.transcript.messages, latestMatch.message.id);
              if (!hasReply || latestInfo?.status !== "working") {
                sync.awaitingReply = {
                  userMsgId: latestMatch.message.id,
                  at: latestMatch.pending.at,
                  sentAt: latestMatch.pending.sentAt ?? Date.now(),
                  sentStatus: latestMatch.pending.sentStatus,
                  sentTurn: latestMatch.pending.sentTurn,
                  sawCoreWorking: Boolean(latestMatch.pending.sawCoreWorking),
                  sawNonWorkingAfterSend: Boolean(latestMatch.pending.sawNonWorkingAfterSend),
                };
              }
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

        // Inspect live terminal screen for interactive prompts (approvals, AskUserQuestion,
        // ExitPlanMode, trust dialogs, yes/no, password prompts) and visible CLI errors.
        const isBlocked = termInfo?.status === "blocked" || termInfo?.status === "error";
        const needsScreenCheck =
          isBlocked ||
          Boolean(sync.transcript?.pendingQuestion) ||
          Boolean(sync.transcript?.pendingPlan) ||
          Boolean(sync.transcript?.pendingTool) ||
          Boolean(sync.activePrompt) ||
          Boolean(sync.screenError) ||
          !sync.sawSession;

        let liveScreen = this.readLiveTerminalRows(terminalId);
        if (liveScreen === null && needsScreenCheck) {
          try {
            const readRes = await hc(["read", terminalId]);
            if (readRes.code === 0) {
              liveScreen = stripAnsi(readRes.stdout ?? "").replace(/\r/g, "").replace(/\n+$/, "");
            }
          } catch {}
        }
        if (typeof liveScreen === "string") {
          const parsedScreenPrompt = parseTerminalScreenPrompt(liveScreen, {
            isBlocked,
            provider: sync.provider || providerHint || null,
          });
          const nextPrompt = mergeTerminalPrompt(parsedScreenPrompt, sync.transcript, termInfo, liveScreen);
          const nextError = extractTerminalScreenError(liveScreen);
          const prevKey = sync.activePrompt
            ? `${sync.activePrompt.id}:${sync.activePrompt.selectedIndex}:${sync.activePrompt.options?.length ?? 0}:${sync.activePrompt.screenExcerpt ?? ""}`
            : "";
          const nextKey = nextPrompt
            ? `${nextPrompt.id}:${nextPrompt.selectedIndex}:${nextPrompt.options?.length ?? 0}:${nextPrompt.screenExcerpt ?? ""}`
            : "";
          if (prevKey !== nextKey || sync.screenError !== nextError || sync.rawScreen !== liveScreen) {
            sync.rawScreen = liveScreen;
            sync.screenPrompt = parsedScreenPrompt;
            sync.activePrompt = nextPrompt;
            sync.screenError = nextError;
            changed = true;
            if (nextPrompt && this.lastScopeKey === ctx.scopeKey) this.shouldScrollBottom = true;
          }
        } else if (!isBlocked && !sync.transcript?.pendingQuestion && !sync.transcript?.pendingPlan && sync.activePrompt) {
          sync.activePrompt = null;
          sync.screenPrompt = null;
          changed = true;
        }

        const tracking = [
          ...(sync.pendingPrompts ?? []),
          ...(sync.awaitingReply ? [sync.awaitingReply] : []),
        ];
        if (tracking.length) {
          const latestTermInfo = this.getTerminalInfo(terminalId) ?? termInfo;
          const coreWorking = observePendingPromptsStatus(tracking, latestTermInfo);
          if (coreWorking) this.setWorkingHint(ctx.terminalId, false);
          if (sync.pendingPrompts?.length) {
            const kept = pruneSettledPendingPrompts(sync.pendingPrompts, latestTermInfo, Date.now(), { allowSettled: loaded });
            if (kept.length !== sync.pendingPrompts.length) {
              sync.pendingPrompts = kept;
              changed = true;
            }
          }
          if (sync.awaitingReply) {
            const hasReply = hasAssistantReplyAfter(sync.transcript?.messages, sync.awaitingReply.userMsgId);
            const blockedNow = latestTermInfo?.status === "blocked" || latestTermInfo?.status === "error" || Boolean(sync.activePrompt);
            const keptAwait = pruneSettledPendingPrompts([sync.awaitingReply], latestTermInfo, Date.now(), { allowSettled: loaded });
            if ((hasReply && coreWorking) || blockedNow || !keptAwait.length) {
              sync.awaitingReply = null;
              changed = true;
            }
          }
          if (!sync.pendingPrompts?.length && !sync.awaitingReply) {
            this.setWorkingHint(ctx.terminalId, false);
          }
        }

      } catch {
      } finally {
        if (loaded) {
          sync.consecutiveErrors = 0;
        } else {
          sync.consecutiveErrors = (sync.consecutiveErrors ?? 0) + 1;
          // If incremental delta polling fails repeatedly (e.g. oversized gap or rotated file),
          // reset the read cursor so the next poll recovers with a bounded FULL tail read.
          if (sync.consecutiveErrors >= 2 && sync.byteOffset > 0) {
            sync.filePath = "";
            sync.byteOffset = 0;
            sync.consecutiveErrors = 0;
          }
        }
        if (loaded && !sync.hasLoaded) changed = true;
        if (sync.loadFailed !== !loaded) changed = true;
        sync.hasLoaded ||= loaded;
        sync.loadFailed = !loaded;
        const needRepoll = Boolean(sync.repoll);
        sync.repoll = false;
        sync.inFlight = false;
        onComplete?.();
        if (changed && this.lastScopeKey === ctx.scopeKey) cx.notify();
        if (((loaded && hasMore) || needRepoll) && this.lastScopeKey === ctx.scopeKey) {
          this.pollTerminal(cx, ctx, true, this.getTerminalInfo(terminalId));
        }
      }
    });
  }

  loadEarlierTranscript(cx, ctx) {
    const terminalId = ctx?.terminalId;
    if (!terminalId) return;
    const sync = this.termSync.get(terminalId);
    if (!sync || sync.loadingEarlier || !sync.hasEarlier || sync.startOffset <= 0 || !sync.filePath) return;

    const beforeTurn = sync.startOffset;
    const targetFile = sync.filePath;
    const targetSession = sync.sessionId;
    const prov = sync.provider || "claude";
    sync.loadingEarlier = true;
    sync.lastEarlierAt = Date.now();
    cx?.notify();

    cx.spawn(async cx => {
      try {
        const r = await exec(
          "sh",
          ["-c", SESSION_PAGE_SCRIPT, "chat-page", targetFile, prov, String(beforeTurn), "15"],
          { on: ctx.machine ?? null, timeout: 15000 },
        );
        if (r.code !== 0) return;
        if (sync.filePath !== targetFile || sync.sessionId !== targetSession) return;
        const out = r.stdout ?? "";
        const nl = out.indexOf("\n");
        const header = (nl >= 0 ? out.slice(0, nl) : out).trim();
        const body = nl >= 0 ? out.slice(nl + 1) : "";
        const [kind, startStr] = header.split("\t");
        if (kind === "PAGE" || kind === "EMPTY") {
          const nextStart = Math.max(0, Number(startStr) || 0);
          sync.startOffset = nextStart;
          sync.hasEarlier = nextStart > 0;
          if (body && sync.transcript) {
            prependTranscriptLines(sync.transcript, body);
            const thread = this.findThread(ctx);
            if (thread) this.updateThreadFromTerminal(thread, sync);
          }
        }
      } catch {
      } finally {
        sync.loadingEarlier = false;
        if (this.lastScopeKey === ctx.scopeKey) cx.notify();
      }
    });
  }

  loadEarlierExternal(cx, ext) {
    if (!ext?.key) return;
    const sync = this.externalSync.get(ext.key);
    if (!sync || sync.loadingEarlier || !sync.hasEarlier || sync.startOffset <= 0 || !sync.filePath) return;

    const beforeTurn = sync.startOffset;
    const targetFile = sync.filePath;
    const prov = sync.provider || ext.provider || "claude";
    sync.loadingEarlier = true;
    sync.lastEarlierAt = Date.now();
    cx?.notify();

    cx.spawn(async cx => {
      try {
        const r = await exec(
          "sh",
          ["-c", SESSION_PAGE_SCRIPT, "chat-page", targetFile, prov, String(beforeTurn), "15"],
          { on: ext.machine ?? null, timeout: 15000 },
        );
        if (r.code !== 0 || sync.filePath !== targetFile) return;
        const out = r.stdout ?? "";
        const nl = out.indexOf("\n");
        const header = (nl >= 0 ? out.slice(0, nl) : out).trim();
        const body = nl >= 0 ? out.slice(nl + 1) : "";
        const [kind, startStr] = header.split("\t");
        if (kind === "PAGE" || kind === "EMPTY") {
          const nextStart = Math.max(0, Number(startStr) || 0);
          sync.startOffset = nextStart;
          sync.hasEarlier = nextStart > 0;
          if (body && sync.transcript) {
            prependTranscriptLines(sync.transcript, body);
          }
        }
      } catch {
      } finally {
        sync.loadingEarlier = false;
        if (this.lastExternalKey === ext.key) cx.notify();
      }
    });
  }

  renderLoadEarlierBar(t, sync, onLoad) {
    if (!sync?.hasEarlier) return null;
    const remain = Number(sync.startOffset ?? 0);
    const label = sync.loadingEarlier
      ? "Loading earlier turns…"
      : remain > 0
        ? `Load earlier turns · ${remain} earlier`
        : "Load earlier turns";
    return h_flex().id("chat-load-earlier-wrap").w_full().max_w(780).pb(10).justify_center()
      .child(h_flex().id("chat-load-earlier").h(28).px(12).gap(6).items_center().rounded_full()
        .bg(t.surface).border(1).border_color(t.border).text_size(11.5).text_color(t.muted)
        .when(!sync.loadingEarlier, el => el.cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => onLoad(cx)))
        .when(sync.loadingEarlier, el => el.child(
          svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900)
        ))
        .when(!sync.loadingEarlier, el => el.child(
          svg("mods/chat/history.svg").size(12).text_color(t.dim)
        ))
        .child(label));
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

      const machineKey = machine ?? "";
      const extraRaws = [claudeLocalRaw, projClaudeRaw, projClaudeLocalRaw];
      const applyCatalog = (gatewayRaw) => {
        this.catalog = buildCatalog({
          claudeSettingsRaw: claudeRaw,
          claudeExtraSettingsRaws: extraRaws,
          claudeGatewayModelsRaw: gatewayRaw,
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
        if (!this.pickerOpen || !this.pickerProvider) this.pickerProvider = this.prefs.provider;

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
      };

      const cachedGatewayRaw = this.gatewayModelsCache.get(machineKey) ?? null;
      applyCatalog(cachedGatewayRaw);

      if (checking()) return;
      const claudeCfg = parseClaudeSettings(claudeRaw, extraRaws);
      if (!hasClaudeGatewayConfig(claudeCfg.gateway)) return;

      const withTimeout = (promise, ms) => new Promise((resolve, reject) => {
        let settled = false;
        let sync = true;
        cx.timer.after(ms, () => {
          if (sync || settled) return;
          settled = true;
          reject(new Error("gateway request timed out"));
        });
        sync = false;
        Promise.resolve(promise).then(
          val => { if (!settled) { settled = true; resolve(val); } },
          err => { if (!settled) { settled = true; reject(err); } },
        );
      });
      const liveGatewayRaw = await fetchClaudeGatewayModels(claudeCfg.gateway, {
        machine,
        execFn: exec,
        platform: window()?.platform ?? "",
        withTimeout,
      });
      if (seq !== this.catalogSeq) return;
      if (liveGatewayRaw && liveGatewayRaw !== cachedGatewayRaw) {
        this.gatewayModelsCache.set(machineKey, liveGatewayRaw);
        applyCatalog(liveGatewayRaw);
      }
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

  currentFindMatches(ctx = null, thread = null, termInfo = null) {
    if (!this.findOpen || !this.findQuery.trim()) return [];
    const c = ctx ?? this.currentContext();
    const th = thread ?? this.activeThread(c);
    const ti = termInfo ?? this.getTerminalInfo(c.terminalId);
    const messages = this.displayedMessages(c, th, ti);
    return findTimelineMatches(messages, this.findQuery);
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
    const ctx = this.currentContext();
    const sync = ctx.terminalId ? this.termSync.get(ctx.terminalId) : null;
    const itemOffset = sync?.hasEarlier ? 1 : 0;
    try { this.timelineScroll?.scroll_to_item(hit.messageIndex + itemOffset); } catch {}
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

  attachTerminalSnapshot(cx) {
    const ctx = this.currentContext();
    if (!ctx.terminalId) return;
    cx.spawn(async cx => {
      let text = this.readLiveTerminalRows(ctx.terminalId);
      if (text === null) {
        try {
          const r = await hc(["read", ctx.terminalId, "--lines", "40"]);
          if (r.code === 0) text = stripAnsi(r.stdout ?? "").replace(/\r/g, "").trim();
        } catch {}
      }
      if (!text || !text.trim()) {
        notify({ title: "Terminal is empty", body: "No terminal output to attach.", level: "info" });
        return;
      }
      const excerpt = text.split("\n").slice(-30).join("\n").trim();
      this.addCitation(`Terminal (${ctx.terminalName || ctx.terminalId})`, excerpt, "terminal", cx);
    });
  }

  forkFromMessage(msgIndex, cx) {
    const ctx = this.currentContext();
    const thread = this.activeThread(ctx);
    const messages = this.displayedMessages(ctx, thread, this.getTerminalInfo(ctx.terminalId));
    const slice = messages.slice(0, msgIndex + 1).map(m => ({ ...m, streaming: false }));
    const forked = createThread({
      scopeKey: ctx.scopeKey,
      terminalId: null, // forked thread starts as an independent branch
      spaceId: ctx.spaceId,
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
    this.threads.unshift(forked);
    this.activeMap[ctx.scopeKey] = forked.id;
    this.requestScrollBottom(true);
    this.persist();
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
    const messages = this.displayedMessages(ctx, thread, this.getTerminalInfo(ctx.terminalId));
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
    const ctx = this.currentContext();
    if (!ctx.terminalId || !model) return;
    cx.spawn(async cx => {
      try {
        const cmd = provider === "codex" ? `/model ${model}` : `/model ${model}`;
        await hc(["send", "--force", ctx.terminalId, cmd]);
        this.pickerOpen = false;
        this.pollActiveTerminal(cx, true);
      } catch {}
      cx.notify();
    });
  }

  stepPromptHistory(direction, cx) {
    const ctx = this.currentContext();
    const thread = this.activeThread(ctx);
    const messages = this.displayedMessages(ctx, thread, this.getTerminalInfo(ctx.terminalId));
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
      this.stopThread(thread.id, cx);
      if (ctx.terminalId) {
        const termInfo = this.getTerminalInfo(ctx.terminalId);
        const sync = this.termSync.get(ctx.terminalId);
        const runningProvider = sync?.provider || detectTerminalProvider(termInfo);
        if (sync) {
          sync.pendingPrompts = [];
          sync.awaitingReply = null;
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
      this.loadCatalog(cx, ctx.machine, ctx.cwd, true);
      try { this.pickerInput.focus(); } catch {}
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
      if (ctx.terminalId) {
        const termInfo = this.getTerminalInfo(ctx.terminalId);
        const sync = this.termSync.get(ctx.terminalId);
        const runningProvider = sync?.provider || detectTerminalProvider(termInfo);
        if (runningProvider === "claude") {
          cx.spawn(async cx => {
            try { await hc(["send", "--force", ctx.terminalId, "/plan"]); } catch {}
            this.pollActiveTerminal(cx, true);
          });
        }
      }
      return;
    }
    if (cmdId === "compact") {
      if (ctx.terminalId) {
        const termInfo = this.getTerminalInfo(ctx.terminalId);
        const sync = this.termSync.get(ctx.terminalId);
        const runningProvider = sync?.provider || detectTerminalProvider(termInfo);
        if (runningProvider === "claude" || runningProvider === "codex") {
          cx.spawn(async cx => {
            try { await hc(["send", "--force", ctx.terminalId, "/compact"]); } catch {}
            this.pollActiveTerminal(cx, true);
          });
          return;
        }
      }
      notify({ title: "No live agent to compact", body: "Start Claude or Codex in this terminal first.", level: "info" });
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
          "- **`/`** — `/new`, `/clear`, `/model`, `/effort`, `/mode`, `/plan`, `/compact`, `/find`, `/stash`, `/terminal`, `/help`",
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
    this.requestScrollBottom(true);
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
      const hasInFlight = Boolean(sync?.pendingPrompts?.length || sync?.awaitingReply || (sync?.inFlightSends ?? 0) > 0);
      if (hasInFlight || termInfo?.status === "working") {
        if (sync) {
          sync.stopEpoch = (sync.stopEpoch ?? 0) + 1;
          sync.pendingPrompts = [];
          sync.awaitingReply = null;
          sync.inFlightSends = 0;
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
    const ctx = this.currentContext();
    const thread = this.activeThread(ctx);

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

    // When the linked terminal is actively waiting on a structured interactive prompt
    // (approval, AskUserQuestion, ExitPlanMode, trust, confirm, secret), route the composer's
    // submitted text directly as the answer/feedback. For unstructured raw-blocked states,
    // the user interacts directly with the live terminal drawer instead of hijacking Chat.
    if (overridePrompt === null && ctx.terminalId && !files.length) {
      const termInfo = this.getTerminalInfo(ctx.terminalId);
      const activePrompt = this.activeTerminalPrompt(ctx, termInfo);
      if (activePrompt && activePrompt.kind !== "raw-blocked") {
        if (activePrompt.kind === "question" && Array.isArray(activePrompt.questions) && activePrompt.questions.length) {
          this.submitQuestionAnswers(activePrompt, cx);
          return;
        }
        if (activePrompt.kind === "approval" || activePrompt.kind === "plan-approval" || activePrompt.kind === "trust") {
          this.clearComposer();
          this.respondToTerminalPrompt(cx, activePrompt, { type: "feedback", text });
          return;
        }
        this.clearComposer();
        this.respondToTerminalPrompt(cx, activePrompt, { type: "text", text });
        return;
      }
    }

    const termBusy = Boolean(ctx.terminalId && this.isTerminalBusy(ctx.terminalId, this.getTerminalInfo(ctx.terminalId)));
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

      const existingMsgs = sync.transcript?.messages ?? [];
      const lastExisting = existingMsgs.length ? existingMsgs[existingMsgs.length - 1] : null;
      const pending = {
        id: makeId("u"),
        text,
        formattedText: formatPromptForTerminal(text, files),
        attachments: files,
        at: now,
        sentAt: null,
        sessionId: sync.sessionId,
        sentStatus: termInfo?.status ?? null,
        sentTurn: typeof termInfo?.turn === "number" ? termInfo.turn : null,
        sawCoreWorking: false,
        sawNonWorkingAfterSend: false,
        baseMsgCount: existingMsgs.length,
        baseLastMsgId: lastExisting?.id ?? null,
      };
      const sendEpoch = sync.stopEpoch ?? 0;
      const savedDraft = overridePrompt === null ? {
        scopeKey: ctx.scopeKey,
        draft: String(this.draft ?? ""),
        attachments: [...this.attachments],
        citations: [...(this.citations ?? [])],
      } : null;
      const restoreDraft = () => {
        if (!savedDraft) return;
        const cur = this.currentContext();
        if (cur.scopeKey === savedDraft.scopeKey && !this.draft.trim() && !this.attachments.length && !this.citations.length) {
          this.draft = savedDraft.draft;
          this.attachments = savedDraft.attachments;
          this.citations = savedDraft.citations;
          try { this.input.set_value(savedDraft.draft); } catch {}
        }
      };
      const dropPending = () => {
        sync.pendingPrompts = (sync.pendingPrompts ?? []).filter(p => p !== pending);
        if (!sync.pendingPrompts.length && !sync.awaitingReply) this.setWorkingHint(terminalId, false);
      };
      if (!Array.isArray(sync.pendingPrompts)) sync.pendingPrompts = [];
      sync.awaitingReply = null;
      sync.pendingPrompts.push(pending);
      sync.inFlightSends = (sync.inFlightSends ?? 0) + 1;
      this.setWorkingHint(terminalId, true);
      if (overridePrompt === null) this.clearComposer();
      this.pickerOpen = false;
      this.historyOpen = false;
      this.modeOpen = false;
      this.requestScrollBottom(false);
      this.persist();
      cx.notify();

      cx.spawn(async cx => {
        try {
          const resolvedFiles = terminalId.includes("/") && files.length
            ? await this.uploadRemoteAttachments(terminalId, files)
            : files;
          if ((sync.stopEpoch ?? 0) !== sendEpoch) return;
          if (!sync.pendingPrompts.includes(pending)) return;
          const formatted = formatPromptForTerminal(text, resolvedFiles);
          pending.formattedText = formatted;
          const toSend = runningProvider
            ? formatted
            : buildInteractiveLaunchCommand({
                provider,
                model,
                effort,
                permissionMode,
                prompt: text,
                attachments: resolvedFiles,
                isFish: isFishShell(termInfo),
              });
          const r = await hc(["send", "--force", terminalId, toSend]);
          if ((sync.stopEpoch ?? 0) !== sendEpoch) return;
          if (!sync.pendingPrompts.includes(pending)) return;
          if (r.code !== 0) {
            dropPending();
            restoreDraft();
            thread.bannerError = (r.stderr || r.stdout || `Failed to send to terminal ${terminalId}`).trim();
            this.persist();
            cx.notify();
            return;
          }
          pending.sentAt = Date.now();
          // While Claude Code is working, the Enter above only queues the text
          // for the end of the turn. Every send steers, so press the agent's
          // send-now key (Ctrl+Enter) once the text is queued. With nothing
          // queued it is a no-op.
          if (termBusy && runningProvider === "claude") {
            await hc(["keys", terminalId, "ctrl+enter"]).catch(() => {});
          }
          // Poll quickly so the new user turn and streaming response appear immediately.
          this.pollActiveTerminal(cx, true);
        } catch (err) {
          if ((sync.stopEpoch ?? 0) !== sendEpoch) return;
          if (!sync.pendingPrompts.includes(pending)) return;
          dropPending();
          restoreDraft();
          thread.bannerError = String(err?.message ?? err ?? `Failed to send to terminal ${terminalId}`);
          this.persist();
          cx.notify();
        } finally {
          if ((sync.stopEpoch ?? 0) === sendEpoch) {
            sync.inFlightSends = Math.max(0, (sync.inFlightSends ?? 1) - 1);
          }
        }
      });
      return;
    }

    // No terminal tab open yet: start a real space/tab in herdr-core running the
    // native interactive Claude/Codex TUI so Chat never spawns processes outside hc.
    const argv = provider === "codex"
      ? [
          "codex", "--no-daemon",
          ...(model ? ["-m", model] : []),
          ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : []),
          ...(permissionMode === "bypassPermissions"
            ? ["--dangerously-bypass-approvals-and-sandbox"]
            : permissionMode === "acceptEdits"
              ? ["--full-auto"]
              : permissionMode === "plan"
                ? ["-s", "read-only"]
                : []),
        ]
      : [
          "claude",
          ...(model ? ["--model", model] : []),
          ...(effort ? ["--effort", effort] : []),
          ...(permissionMode === "bypassPermissions"
            ? ["--dangerously-skip-permissions"]
            : permissionMode && permissionMode !== "default"
              ? ["--permission-mode", permissionMode]
              : []),
        ];
    const task = formatPromptForTerminal(text, files);
    if (overridePrompt === null) this.clearComposer();
    this.pickerOpen = false;
    this.historyOpen = false;
    this.modeOpen = false;
    if (typeof setShared === "function") {
      const launchedAt = Date.now();
      setShared("chat.preferNextTab", { spaceId: null, machine: ctx.machine ?? null, at: launchedAt });
      if (task) {
        const knownTerminals = (typeof panes === "function" ? panes() : []).map(p => p.terminal).filter(Boolean);
        setShared("chat.pendingLaunch", {
          text,
          formattedText: task,
          attachments: files,
          provider,
          model: model || "",
          spaceId: null,
          machine: ctx.machine ?? null,
          cwd: thread.cwd || "",
          knownTerminals,
          at: launchedAt,
        });
      }
    }
    run("space.new", {
      machine: ctx.machine ?? "",
      ...(thread.cwd ? { folder: thread.cwd } : {}),
      argv,
      ...(task ? { task } : {}),
    });
    cx.notify();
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
        this.loadCatalog(cx, ctx.machine, ctx.cwd, true);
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
      const messages = this.displayedMessages(ctx, thread, this.getTerminalInfo(ctx.terminalId));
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
      const prompt = this.activeTerminalPrompt(ctx, this.getTerminalInfo(ctx.terminalId));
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
          this.respondToTerminalPrompt(cx, prompt, { type: "option", optionIndex: optIdx });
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
      const termInfo = this.getTerminalInfo(ctx.terminalId);
      const prompt = this.activeTerminalPrompt(ctx, termInfo);
      if (prompt && prompt.kind !== "raw-blocked" && prompt.allowCancel) {
        this.respondToTerminalPrompt(cx, prompt, { type: "cancel" });
        cx.stop_propagation();
        return;
      }
      if (this.isTerminalBusy(ctx.terminalId, termInfo)) {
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
    const sync = ctx?.terminalId ? this.termSync.get(ctx.terminalId) : null;
    return sync?.transcript?.usage ?? thread?.usage ?? null;
  }

  activeTodos(ctx, thread) {
    const sync = ctx?.terminalId ? this.termSync.get(ctx.terminalId) : null;
    const list = sync?.transcript?.todos?.length ? sync.transcript.todos : (thread?.todos ?? []);
    return Array.isArray(list) ? list : [];
  }

  renderHeader(t, ctx, thread, allSpaceThreads, hasMessages, loading, status, contextMeter, todos, activePrompt, cx) {
    const termDrawerAvailable = Boolean(ctx.terminalId && this.chatTerminalNode());
    const termDrawerOpen = termDrawerAvailable && this.isChatTerminalOpen();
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
            .child(loading ? ctx.terminalName || "Chat" : thread.title || "New chat")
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
        .when(termDrawerAvailable, el => el.child(
          iconBtn(
            "chat-terminal-toggle-btn",
            "mods/chat/terminal.svg",
            termDrawerOpen ? "Hide live terminal drawer" : "Show live terminal drawer",
            termDrawerOpen,
            (_e, cx) => {
              this.toggleChatTerminal(ctx, activePrompt);
              cx.notify();
            },
          )
        ))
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
              .child(div().text_size(11).font_medium().text_color(t.dim).child(ctx.terminalId ? "Threads in this terminal" : "Threads in this space"))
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
      const sync = ctx.terminalId ? this.termSync.get(ctx.terminalId) : null;
      const sid = sync?.sessionId || thread.sessionId || "";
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
              .when(Boolean(ctx.terminalId), el => el.child(
                h_flex().id("detail-open-term").h(22).px(8).gap(4).items_center().rounded(6).cursor_pointer()
                  .bg(t.raised).text_size(11).text_color(t.foreground).hover(s => s.bg(t.selected))
                  .on_click(() => this.openFullTerminal())
                  .child(svg("mods/chat/terminal.svg").size(11))
                  .child("Terminal")
              )))));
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
    const sync = ctx?.terminalId ? this.termSync.get(ctx.terminalId) : null;
    const missingCli = providerInfo && !providerInfo.installed
      ? `${providerInfo.name} CLI is not installed on this machine.`
      : null;
    const screenErr = sync?.screenError && sync.screenError !== this.dismissedScreenError
      ? sync.screenError
      : null;
    const transcriptErr = sync?.transcript?.lastError && sync.transcript.lastError !== this.dismissedScreenError
      ? sync.transcript.lastError
      : null;
    const bannerText = thread.bannerError || screenErr || transcriptErr || missingCli;
    if (!bannerText) return null;

    const errClass = classifyProviderError(bannerText);
    const toneColor = errClass === "usage_limit" ? t.working : t.blocked;
    const canDismiss = Boolean(thread.bannerError || screenErr || transcriptErr);

    // Centered pill alert matching t3code's ThreadErrorBanner / Image #1.
    return h_flex().id("chat-banner-lane").px(20).pt(10).pb(2).flex_none().justify_center()
      .child(h_flex().max_w(640).px(14).py(8).gap(9).items_center().rounded(12)
        .bg(alpha(toneColor, "14")).border(1).border_color(alpha(toneColor, "66"))
        .child(svg("mods/chat/alert-circle.svg").size(15).flex_none().text_color(toneColor))
        .child(div().flex_1().min_w(0).text_size(12.5).text_color(toneColor).child(bannerText))
        .when(canDismiss, el => el.child(
          div().id("chat-banner-dismiss").p(3).rounded(5).flex_none().text_color(t.muted).cursor_pointer()
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => {
              if (thread.bannerError) thread.bannerError = null;
              if (screenErr) this.dismissedScreenError = screenErr;
              else if (transcriptErr) this.dismissedScreenError = transcriptErr;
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
    const oneLine = (text, max = 140) => {
      const flat = String(text ?? "").replace(/\s+/g, " ").trim();
      return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
    };
    const expanded = this.expandedWork.has(msg.id);
    const running = items.find(w => w.status === "running");
    const totalAdded = items.reduce((acc, w) => acc + (w.diff?.added ?? 0), 0);
    const totalRemoved = items.reduce((acc, w) => acc + (w.diff?.removed ?? 0), 0);
    const runningDetail = running?.detail ? oneLine(running.detail, 120) : "";
    const summary = running
      ? `${oneLine(running.title, 40)}${runningDetail ? `: ${runningDetail}` : "…"}`
      : `${items.length} ${items.length === 1 ? "step" : "steps"}${msg.durationMs ? ` · ${formatDuration(msg.durationMs)}` : ""}`;

    return v_flex().mb(8).gap(4)
      .child(h_flex().id(`work-toggle-${msg.id}`).h(24).max_w_full().overflow_hidden().px(8).gap(6).self_start().items_center().rounded(6).cursor_pointer()
        .bg(alpha(t.raised, "88")).hover(s => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (expanded) this.expandedWork.delete(msg.id);
          else this.expandedWork.add(msg.id);
          cx.notify();
        })
        .child(running
          ? svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)
          : svg("mods/chat/wrench.svg").size(12).flex_none().text_color(t.dim))
        .child(div().max_w(460).min_w(0).truncate().whitespace_nowrap().text_size(11.5).text_color(t.muted).child(summary))
        .when(totalAdded > 0 || totalRemoved > 0, el => el.child(
          h_flex().gap(4).flex_none().items_center().text_size(10.5).font_medium()
            .when(totalAdded > 0, b => b.child(div().text_color(t.done).child(`+${totalAdded}`)))
            .when(totalRemoved > 0, b => b.child(div().text_color(t.blocked).child(`-${totalRemoved}`)))
        ))
        .child(svg(`mods/workspace-chrome/chevron-${expanded ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim)))
      .when(expanded, el => el.child(
        v_flex().id(`work-body-${msg.id}`).pl(10).gap(6).border_l(2).border_color(t.border)
          .children(items.map((w, idx) => {
            const stepKey = `${msg.id}:${idx}`;
            const multilineCommand = Boolean(w.command && String(w.command).includes("\n"));
            const hasExpandable = Boolean(w.output || w.diff?.preview || multilineCommand || (w.kind === "thinking" && w.detail));
            const stepOpen = this.expandedSteps.has(stepKey) || items.length <= 3;
            const stepText = [w.title, w.command || w.filePath || w.detail, w.diff?.preview, w.output].filter(Boolean).join("\n");
            const headerDetail = w.kind !== "thinking" ? oneLine(w.filePath || w.command || w.detail || "", 160) : "";
            return v_flex().id(`work-${msg.id}-${idx}`).p(8).gap(4).rounded(8).bg(t.surface).border(1).border_color(t.border)
              .hover(s => s.border_color(t.input))
              .child(h_flex().gap(6).min_w(0).items_center().text_size(11.5)
                .when(hasExpandable, b => b.cursor_pointer().on_click((_e, cx) => {
                  cx.stop_propagation();
                  if (this.expandedSteps.has(stepKey)) this.expandedSteps.delete(stepKey);
                  else this.expandedSteps.add(stepKey);
                  cx.notify();
                }))
                .child(this.workItemIcon(w, t))
                .child(div().flex_none().whitespace_nowrap().font_medium().text_color(t.foreground).child(oneLine(w.title, 48)))
                .child(div().flex_1().min_w(0).truncate().whitespace_nowrap().text_color(t.muted)
                  .child(headerDetail))
                .when(Boolean(w.diff && (w.diff.added || w.diff.removed)), b => b.child(
                  h_flex().gap(4).flex_none().items_center().text_size(10.5).font_medium()
                    .when(w.diff.added > 0, d => d.child(div().text_color(t.done).child(`+${w.diff.added}`)))
                    .when(w.diff.removed > 0, d => d.child(div().text_color(t.blocked).child(`-${w.diff.removed}`)))
                ))
                .when(typeof w.exitCode === "number" && w.exitCode !== 0, b => b.child(
                  div().flex_none().px(4).rounded(4).bg(alpha(t.blocked, "20")).text_size(10).text_color(t.blocked).child(`exit ${w.exitCode}`)
                ))
                .when(Boolean(stepText), b => b.child(this.copyButton(t, `work-${msg.id}-${idx}`, stepText, "Copy step"))))
              .when(stepOpen && Boolean(w.detail && w.kind === "thinking"), el => el.child(
                div().text_size(11.5).text_color(t.muted).child(w.detail)
              ))
              .when(stepOpen && multilineCommand, el => el.child(
                div().mt(2).p(6).rounded(6).bg(t.background).text_size(11).text_color(t.muted)
                  .child(TextView.html(`work-cmd-${msg.id}-${idx}`, preTextHtml(w.command)).selectable(true).on_selection_change(s => this.trackSelection(s)))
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

  renderSystemRow(t, msg, findHighlight = false) {
    if (msg.kind === "recap") {
      const body = String(msg.text || msg.detail || "").trim();
      return v_flex().id(`chat-msg-${msg.id}`).w_full().py(4)
        .child(v_flex().w_full().px(12).py(9).gap(4).rounded(10)
          .bg(findHighlight ? alpha(t.accent, "14") : t.surface)
          .border(1).border_color(findHighlight ? t.accent : t.border)
          .child(h_flex().gap(6).items_center()
            .child(svg("mods/chat/sparkles.svg").size(12).flex_none().text_color(t.muted))
            .child(div().text_size(11).font_medium().text_color(t.muted).child(msg.title || "Recap")))
          .when(Boolean(body), el => el.child(
            div().w_full().text_size(12.5).text_color(t.foreground)
              .child(TextView.markdown(`recap-md-${msg.id}`, body).selectable(true).on_selection_change(s => this.trackSelection(s)))
          )));
    }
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
      return this.renderSystemRow(t, msg, findHighlight);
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
        h_flex().gap(8).items_center().py(2).text_size(12.5).text_color(t.muted)
          .child(svg("mods/workspace-chrome/spinner.svg").size(13).text_color(t.working).spin(900))
          .child(isLast && workingElapsed ? `Thinking… · ${workingElapsed}` : "Thinking…")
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

  // What the linked agent is doing right now, shown in Chat because the
  // sidebar can't always tell: a remote shell can sit in front of the agent.
  liveStatus(ctx, termInfo, activePrompt = null, workingElapsed = "") {
    if (!ctx.terminalId) return null;
    const sync = this.termSync.get(ctx.terminalId);
    const word = termInfo?.status;
    if (word === "blocked" || word === "error" || activePrompt) {
      return { kind: "blocked", label: "Needs you" };
    }
    if (sync?.pendingPrompts?.length || sync?.awaitingReply || word === "working") {
      const retry = sync?.transcript?.retry;
      if (retry) {
        return { kind: "working", label: formatRetryStatus(retry, true) + (workingElapsed ? ` · ${workingElapsed}` : "") };
      }
      return { kind: "working", label: workingElapsed ? `Working · ${workingElapsed}` : "Working" };
    }
    if (sync?.loadFailed) return { kind: "waiting", label: "Connecting" };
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
    const hasDrawer = Boolean(this.chatTerminalNode());
    const drawerOpen = this.isChatTerminalOpen();
    const summaryLine = screenPreview ? lastMeaningfulTerminalLine(screenPreview) : "";
    return v_flex().flex_1().w_full().max_w(780).items_center().justify_center().py(32).gap(14)
      .when(Boolean(summaryLine && !drawerOpen), el => el.child(
        h_flex().id("chat-empty-term-bar").w_full().max_w(640).px(12).py(8).gap(10).items_center()
          .rounded(10).bg(t.surface).border(1).border_color(t.border)
          .child(svg("mods/chat/terminal.svg").size(13).flex_none().text_color(t.muted))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(summaryLine))
          .when(hasDrawer, d => d.child(
            h_flex().id("chat-empty-show-term").h(24).px(9).gap(4).flex_none().items_center().rounded(6).cursor_pointer()
              .bg(t.raised).border(1).border_color(t.input).text_size(11.5).font_medium().text_color(t.foreground)
              .hover(s => s.bg(t.selected))
              .on_click((_e, cx) => {
                this.openChatTerminal(ctx.terminalId, { auto: false, focus: true });
                cx.notify();
              })
              .child("Live terminal")
          ))
          .child(h_flex().id("chat-open-term").h(24).px(8).flex_none().items_center().rounded(6).cursor_pointer()
            .text_size(11.5).text_color(t.accent).hover(s => s.bg(t.hover))
            .on_click(() => this.openFullTerminal())
            .child("Full terminal"))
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
    const sync = this.termSync.get(ctx.terminalId);
    const provider = sync?.provider || detectTerminalProvider(termInfo);
    if (provider === "claude" || provider === "codex") {
      const model = sync?.transcript?.model;
      const info = findModelInfo(this.catalog, provider, model, { matchBackendId: true });
      return {
        info,
        provider,
        label: sync?.transcript?.modelSelection || (model ? info?.model?.label || model : "Model not reported"),
        live: true,
      };
    }
    const info = findModelInfo(this.catalog, thread.provider, thread.model);
    return { info, provider: thread.provider, label: info?.model?.label || thread.model || "Select model", live: false };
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
    const blocked = this.otherBlockedAgents(ctx);
    if (!blocked.length) return null;
    return v_flex().id("chat-child-approvals").w_full().max_w(780).mb(6).gap(4)
      .children(blocked.slice(0, 3).map(ag => {
        const label = ag.pane_name || ag.tab_name || ag.program?.name || ag.address;
        return h_flex().id(`child-blocked-${ag.address}`).w_full().px(12).py(6).gap(8).items_center()
          .rounded(10).bg(alpha(t.blocked, "14")).border(1).border_color(alpha(t.blocked, "55"))
          .child(svg("mods/chat/shield.svg").size(13).flex_none().text_color(t.blocked))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground)
            .child(`${ag.space_name ? `${ag.space_name} / ` : ""}${label} is waiting for your reply`))
          .child(h_flex().id(`child-focus-${ag.address}`).h(22).px(8).flex_none().items_center().rounded(6)
            .bg(t.raised).border(1).border_color(t.input).text_size(11).font_medium().text_color(t.foreground)
            .cursor_pointer().hover(s => s.bg(t.selected))
            .on_click(() => run("agent.focus", { terminal: ag.address }))
            .child("Switch"));
      }));
  }

  renderTerminalPromptDock(t, ctx, prompt) {
    if (!prompt) return null;
    const isRaw = prompt.kind === "raw-blocked";
    const hasDrawer = Boolean(this.chatTerminalNode());
    const drawerOpen = this.isChatTerminalOpen();

    // Unstructured terminal prompts use the real interactive live terminal drawer
    // instead of a static text screenshot and virtual arrow/enter buttons.
    if (isRaw) {
      const rawKey = ctx?.terminalId ? `${ctx.terminalId}:${prompt.id}` : null;
      if (rawKey && this.dismissedRawPromptKeys.has(rawKey)) return null;
      const hint = hasDrawer
        ? (drawerOpen ? "Use the live terminal below" : "Open the live terminal to reply")
        : "Switch to Terminal to reply";
      return h_flex().id("chat-terminal-prompt").w_full().max_w(780).mb(8).px(12).py(7).gap(8).items_center()
        .rounded(10).bg(alpha(t.blocked, "12")).border(1).border_color(alpha(t.blocked, "55"))
        .child(svg("mods/chat/terminal.svg").size(13).flex_none().text_color(t.blocked))
        .child(div().flex_none().text_size(12).font_semibold().text_color(t.blocked)
          .child(prompt.title && prompt.title !== "Terminal is waiting for your reply" ? prompt.title : "Terminal needs your reply"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(hint))
        .when(hasDrawer, el => el.child(
          h_flex().id("chat-prompt-toggle-term").h(24).px(9).gap(4).flex_none().items_center().rounded(6).cursor_pointer()
            .bg(drawerOpen ? t.raised : t.solid)
            .border(1).border_color(drawerOpen ? t.border : t.solid)
            .text_size(11.5).font_medium().text_color(drawerOpen ? t.foreground : t.solid_foreground)
            .hover(s => drawerOpen ? s.bg(t.selected) : s.opacity(0.9))
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.toggleChatTerminal(ctx, prompt);
              cx.notify();
            })
            .child(drawerOpen ? "Hide terminal" : "Show terminal")
        ))
        .child(h_flex().id("chat-prompt-open-term").h(24).px(8).gap(4).flex_none().items_center().rounded(6).cursor_pointer()
          .bg(t.raised).text_size(11.5).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Switch to full-screen Terminal view")
          .on_click(e => {
            e?.stop_propagation?.();
            this.openFullTerminal();
          })
          .child("Full terminal"))
        .child(div().id("chat-prompt-dismiss").p(4).rounded(5).flex_none().text_color(t.muted).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Dismiss")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            if (rawKey) this.dismissedRawPromptKeys.add(rawKey);
            if (this.chatTerminalAutoOpened && drawerOpen) {
              this.closeChatTerminal({ focusInput: true });
            }
            cx.notify();
          })
          .child(svg("mods/workspace-chrome/x.svg").size(12)));
    }

    const isQuestion = prompt.kind === "question" && Array.isArray(prompt.questions) && prompt.questions.length > 0;
    const isPlan = prompt.kind === "plan-approval";
    const isSecret = prompt.kind === "input" && Boolean(prompt.secret);
    const isConfirm = prompt.kind === "confirm" || prompt.kind === "press-enter";
    const accentColor = isQuestion || isPlan ? t.accent : t.blocked;

    const kindLabel = isQuestion
      ? "Question from agent"
      : isPlan
        ? "Plan approval"
        : prompt.kind === "trust"
          ? "Trust folder?"
          : prompt.requestKind === "command"
            ? "Command approval"
            : prompt.requestKind === "file-change"
              ? "File change approval"
              : prompt.requestKind === "file-read"
                ? "File read approval"
                : isSecret
                  ? "Secret input required"
                  : prompt.kind === "choice"
                    ? "Choose an option"
                    : "Approval required";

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
      // Header bar (click to collapse/expand, matching t3code ComposerPendingUserInputPanel)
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
        .when(hasDrawer, el => el.child(
          h_flex().id("chat-prompt-toggle-term").h(22).px(7).gap(4).flex_none().items_center().rounded(6)
            .bg(drawerOpen ? t.selected : t.raised).text_size(11).text_color(drawerOpen ? t.foreground : t.muted)
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip(drawerOpen ? "Hide live terminal drawer" : "Show live terminal drawer")
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.toggleChatTerminal(ctx, prompt);
              cx.notify();
            })
            .child(drawerOpen ? "Hide drawer" : "Live drawer")
        ))
        .child(h_flex().id("chat-prompt-open-term").h(22).px(7).gap(4).flex_none().items_center().rounded(6)
          .bg(t.raised).text_size(11).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Open Terminal view")
          .on_click(e => {
            e?.stop_propagation?.();
            this.openFullTerminal();
          })
          .child(svg("mods/chat/terminal.svg").size(11))
          .child("Terminal"))
        .when(prompt.allowCancel, el => el.child(
          div().id("chat-prompt-cancel").p(4).rounded(5).flex_none().text_color(t.muted)
            .hover(s => s.bg(t.hover).text_color(t.blocked))
            .tooltip("Cancel / send Esc")
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.respondToTerminalPrompt(cx, prompt, { type: "cancel" });
            })
            .child(svg("mods/workspace-chrome/x.svg").size(12))
        ))
        .child(svg(`mods/workspace-chrome/chevron-${this.promptCollapsed ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim)))
      // Collapsible Body
      .when(!this.promptCollapsed, el => el.child(
        v_flex().id("chat-prompt-body").p(12).gap(8)
          // Question / Title line
          .when(Boolean(activeQ?.question || prompt.question), el => el.child(
            div().text_size(13).font_medium().text_color(t.foreground)
              .child(activeQ?.question || prompt.question)
          ))
          // Command / File / Detail excerpt (strictly bounded so it never overlaps option buttons)
          .when(Boolean(prompt.detail && !isQuestion), el => el.child(
            div().w_full().max_h(120).overflow_hidden().rounded(8).bg(t.background).border(1).border_color(t.border)
              .child(div().id("prompt-detail-scroll").w_full().max_h(120).p(8).overflow_y_scrollbar()
                .on_scroll_wheel((_e, cx) => { cx.stop_propagation(); })
                .text_size(12).text_color(t.muted)
                .child(TextView.html(`prompt-detail-${prompt.id}`, preTextHtml(prompt.detail)).selectable(true).on_selection_change(s => this.trackSelection(s))))
          ))
          // Diff preview for pending Edit/Write approvals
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
          // Structured AskUserQuestion radio/checkbox options (t3code ComposerPendingUserInputPanel)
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
                  // Number badge 1-9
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
              // Multi-question / multi-select navigation bar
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
          // Standard numbered / approval / plan-approval / confirm options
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
                  if (opt.isCustomInput) {
                    try { this.input.focus(); } catch {}
                    cx.notify();
                    return;
                  }
                  this.respondToTerminalPrompt(cx, prompt, { type: "option", optionIndex: idx });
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
                .when(opt.isApprove && !isConfirm, d => d.child(
                  div().px(6).py(1).rounded(4).bg(alpha(t.done, "18")).text_size(10.5).text_color(t.done).child("Approve")
                ))
                .when(opt.isDecline && !isConfirm, d => d.child(
                  div().px(6).py(1).rounded(4).bg(alpha(t.blocked, "18")).text_size(10.5).text_color(t.blocked).child("Decline")
                ));
            }))
          ))
          // Masked password / secret input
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
          // Footer hint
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

  notifyTimelineDrag(e, cx) {
    if (e.pressed_button !== "left") return;
    const offset = this.timelineScroll.offset().y;
    const content = this.timelineScroll.content_size().height;
    const viewport = this.timelineScroll.viewport_size().height;
    const moved = this.timeline.lastOffset !== null && Math.abs(offset - this.timeline.lastOffset) > 0.5;
    const leftBottom = this.timeline.following && content > viewport && offset + viewport < content - 1;
    // Window mouse observers run after the native scrollbar's drag, even if it stops bubbling.
    if (moved || leftBottom) cx.notify();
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

    const promptHint = activePrompt && activePrompt.kind !== "raw-blocked"
      ? activePrompt.kind === "question"
        ? "Or type a custom answer and press Enter…"
        : activePrompt.kind === "approval" || activePrompt.kind === "plan-approval" || activePrompt.kind === "trust"
          ? "Type feedback to decline / redirect this request…"
          : "Type your reply to the terminal prompt and press Enter…"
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
            .when(Boolean(ctx.terminalId), el => el.child(
              div().id("chat-term-ctx-btn").size(28).flex().items_center().justify_center().rounded(7).cursor_pointer()
                .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
                .tooltip("Attach recent terminal output as context")
                .on_click((_e, cx) => this.attachTerminalSnapshot(cx))
                .child(svg("mods/chat/terminal.svg").size(14))
            ))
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

  activeExternalAgent(ctx = null) {
    const ext = shared("chat.externalAgent");
    if (!ext || typeof ext !== "object" || !ext.key || !ext.sessionId) {
      if (this.lastExternalKey !== null) {
        this.saveScrollState();
        this.lastExternalKey = null;
        this.externalScopeAnchor = null;
        const nextKey = ctx?.scopeKey ?? this.lastScopeKey;
        this.activeScrollKey = nextKey;
        this.restoreScrollState(nextKey);
      } else {
        this.externalScopeAnchor = null;
      }
      return null;
    }
    if (this.lastExternalKey !== ext.key) {
      this.saveScrollState();
      this.lastExternalKey = ext.key;
      this.externalScopeAnchor = ctx?.scopeKey ?? null;
      this.activeScrollKey = `ext:${ext.key}`;
      this.restoreScrollState(this.activeScrollKey);
    } else if (ctx && this.externalScopeAnchor && ctx.scopeKey !== this.externalScopeAnchor) {
      // User switched to a different hc tab/space: exit external preview.
      this.saveScrollState();
      this.lastExternalKey = null;
      this.externalScopeAnchor = null;
      this.activeScrollKey = null;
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
        startOffset: 0,
        hasEarlier: false,
        loadingEarlier: false,
        lastEarlierAt: 0,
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
      let hasMore = false;
      try {
        const r = await exec(
          "sh",
          ["-c", SESSION_POLL_SCRIPT, "chat-sync", String(ext.pid), cwd, sync.filePath, String(sync.byteOffset), providerHint],
          { on: machine, timeout: 15000 },
        );
        if (r.code !== 0) {
          sync.consecutiveErrors = (sync.consecutiveErrors ?? 0) + 1;
          if (sync.consecutiveErrors >= 2 && sync.byteOffset > 0) {
            sync.filePath = "";
            sync.byteOffset = 0;
            sync.consecutiveErrors = 0;
          }
          sync.loadFailed = true;
          changed = true;
          return;
        }
        const out = r.stdout ?? "";
        const nl = out.indexOf("\n");
        const header = (nl >= 0 ? out.slice(0, nl) : out).trim();
        const body = nl >= 0 ? out.slice(nl + 1) : "";
        const [kind, provider, _sid, sizeStr, filePath, extraFlag] = header.split("\t");
        hasMore = kind === "DELTA" && extraFlag === "1";
        if (kind === "FULL" || kind === "DELTA") {
          const prov = provider || providerHint;
          sync.provider = prov;
          if (kind === "FULL" || !sync.transcript || sync.filePath !== filePath) {
            sync.transcript = createTranscriptState(prov);
            const startOff = kind === "FULL" ? Math.max(0, Number(extraFlag) || 0) : 0;
            sync.startOffset = startOff;
            sync.hasEarlier = startOff > 0;
          }
          sync.filePath = filePath;
          sync.byteOffset = Number(sizeStr) || 0;
          const prevPending = sync.transcript.pendingLine ?? "";
          const chunk = (prevPending.length > 4_000_000 ? "" : prevPending) + body;
          const newline = chunk.lastIndexOf("\n");
          sync.transcript.pendingLine = chunk.slice(newline + 1);
          const complete = chunk.slice(0, newline + 1);
          const parsedChanged = prov === "codex"
            ? appendCodexTranscriptLines(sync.transcript, complete)
            : appendClaudeTranscriptLines(sync.transcript, complete);
          if (parsedChanged || kind === "FULL") {
            changed = true;
            if (kind === "FULL" && this.lastExternalKey === ext.key) this.requestScrollBottom(true);
          }
          sync.hasLoaded = true;
          sync.loadFailed = false;
          sync.consecutiveErrors = 0;
        } else if (kind === "UNCHANGED" || kind === "WAITING" || kind === "NONE") {
          if (!sync.hasLoaded) {
            sync.hasLoaded = true;
            changed = true;
          }
          sync.loadFailed = false;
          sync.consecutiveErrors = 0;
        } else {
          sync.loadFailed = true;
          changed = true;
        }
      } catch {
        sync.consecutiveErrors = (sync.consecutiveErrors ?? 0) + 1;
        if (sync.consecutiveErrors >= 2 && sync.byteOffset > 0) {
          sync.filePath = "";
          sync.byteOffset = 0;
          sync.consecutiveErrors = 0;
        }
        sync.loadFailed = true;
        changed = true;
      } finally {
        sync.inFlight = false;
        if (changed) cx.notify();
        if (hasMore && this.lastExternalKey === ext.key) {
          this.pollExternalAgent(cx, ext, true);
        }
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

    const { content, viewport, offsetY: extOffsetY, restored: extRestored } = this.syncTimelineScroll(messages.length);

    const startLabel = `在 ${this.formatExternalPath(ext.cwd, ext.machine) || ext.cwd} 开始`;
    if (this.timeline.following) {
      this.minimapPinnedIndex = null;
      this.minimapPinnedOffset = null;
    } else if (this.minimapPinnedIndex !== null) {
      if (this.minimapPinnedOffset === null) this.minimapPinnedOffset = extOffsetY;
      else if (Math.abs(extOffsetY - this.minimapPinnedOffset) > 24) {
        this.minimapPinnedIndex = null;
        this.minimapPinnedOffset = null;
      }
    }
    if (
      !checking() &&
      !extRestored &&
      sync?.hasEarlier &&
      !sync.loadingEarlier &&
      !this.timeline.following &&
      content.height > viewport.height &&
      Math.abs(extOffsetY) < 80 &&
      Date.now() - (sync.lastEarlierAt ?? 0) > 400
    ) {
      this.loadEarlierExternal(cx, ext);
    }
    const extLoadEarlier = this.renderLoadEarlierBar(t, sync, cx => this.loadEarlierExternal(cx, ext));
    const extMinimapItems = deriveMinimapItems(messages);
    const extMinimapCur = estimateCurrentMinimapIndex(extMinimapItems, messages.length, {
      following: this.timeline.following,
      offsetY: extOffsetY,
      contentHeight: content.height,
      viewportHeight: viewport.height,
      pinnedIndex: this.minimapPinnedIndex,
    });
    const extMinimap = this.renderTimelineMinimap(t, messages, extMinimapCur, 1 + (extLoadEarlier ? 1 : 0));

    return v_flex().id("chat-root").size_full().bg(t.background).text_color(t.foreground)
      .track_focus(this.handle)
      .child(this.renderExternalHeader(t, ext, sync, cx))
      .child(div().relative().flex_1().min_h(0).w_full()
        // Notify after the native child scroller moves, without consuming its wheel event.
        .on_scroll_wheel((_e, cx) => cx.notify())
        .on_window_mouse_move((e, cx) => this.notifyTimelineDrag(e, cx))
        .child(v_flex().id("chat-timeline").size_full().pl(20).pr(extMinimap !== null ? 48 : 20).py(12).items_center()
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
            .when(extLoadEarlier !== null, inner => inner.child(extLoadEarlier))
            .children(
              messages.map((msg, idx) =>
                div().id(`row-${msg.id}`).w_full().max_w(780)
                  .child(this.renderMessage(t, msg, previewThread, messages, idx, true)),
              ),
            )))
        .when(extMinimap !== null, el => el.child(extMinimap))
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
    const thread = this.activeThread(ctx);
    this.consumePendingLaunch(ctx, thread, termInfo);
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

    const allScopeThreads = this.scopeThreads(ctx.scopeKey);
    const sync = ctx.terminalId ? this.termSync.get(ctx.terminalId) : null;
    if (sync?.pendingPrompts?.length || sync?.awaitingReply) {
      const tracking = [
        ...(sync.pendingPrompts ?? []),
        ...(sync.awaitingReply ? [sync.awaitingReply] : []),
      ];
      const coreWorking = observePendingPromptsStatus(tracking, termInfo);
      if (coreWorking && !checking()) this.setWorkingHint(ctx.terminalId, false);
      if (sync.pendingPrompts?.length) {
        const kept = pruneSettledPendingPrompts(sync.pendingPrompts, termInfo, Date.now(), { allowSettled: false });
        if (kept.length !== sync.pendingPrompts.length) sync.pendingPrompts = kept;
      }
      if (sync.awaitingReply) {
        const hasReply = hasAssistantReplyAfter(sync.transcript?.messages, sync.awaitingReply.userMsgId);
        const blockedNow = termInfo?.status === "blocked" || termInfo?.status === "error" || Boolean(sync.activePrompt);
        const keptAwait = pruneSettledPendingPrompts([sync.awaitingReply], termInfo, Date.now(), { allowSettled: false });
        if ((hasReply && coreWorking) || blockedNow || !keptAwait.length) {
          sync.awaitingReply = null;
        }
      }
      if (!sync.pendingPrompts?.length && !sync.awaitingReply && !checking()) {
        this.setWorkingHint(ctx.terminalId, false);
      }
    }
    const messages = this.displayedMessages(ctx, thread, termInfo);
    const loading = messages.length === 0 && this.terminalLoadingState(ctx, termInfo);
    const activePrompt = this.activeTerminalPrompt(ctx, termInfo);
    this.syncPromptUiState(activePrompt);
    this.syncAutoChatTerminal(ctx, activePrompt);
    const running = this.isTerminalBusy(ctx.terminalId, termInfo);

    // Track working elapsed time per scope for live WorkingTimer display.
    if (running) {
      if (!this.workingSinceByScope.has(ctx.scopeKey)) {
        this.workingSinceByScope.set(ctx.scopeKey, Date.now());
      }
    } else {
      this.workingSinceByScope.delete(ctx.scopeKey);
    }
    const workingSince = this.workingSinceByScope.get(ctx.scopeKey);
    const workingElapsed = workingSince ? formatDuration(Math.max(1000, Date.now() - workingSince)) : "";

    const status = this.liveStatus(ctx, termInfo, activePrompt, workingElapsed);
    if (!checking() && this.trigger?.trigger === "#") {
      this.ensureGitRefs(cx, ctx);
    }

    const model = this.composerModel(ctx, thread, termInfo);
    const permission = this.composerPermission(ctx, thread, termInfo);
    const usage = this.activeUsage(ctx, thread);
    const configuredMaxContext = model.info?.model?.contextWindow || model.info?.provider?.maxContextTokens || null;
    const contextMeter = computeContextMeter(usage, model.info?.model?.id || thread.model, { configuredMaxContext });
    const todos = this.activeTodos(ctx, thread);
    const findMatches = this.findOpen ? findTimelineMatches(messages, this.findQuery) : [];
    const activeFindMsgId = findMatches.length
      ? findMatches[Math.min(this.findActiveIdx, findMatches.length - 1)]?.messageId
      : null;

    // Follow the newest message while the reader is at the end; keep their
    // place when they scrolled up, including across tabs or Terminal and back.
    const { content, viewport, offsetY, restored } = this.syncTimelineScroll(messages.length);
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
    // Auto lazy-load the previous history page when the user scrolls near the top.
    if (
      !checking() &&
      !restored &&
      sync?.hasEarlier &&
      !sync.loadingEarlier &&
      !this.timeline.following &&
      content.height > viewport.height &&
      Math.abs(offsetY) < 80 &&
      Date.now() - (sync.lastEarlierAt ?? 0) > 400
    ) {
      this.loadEarlierTranscript(cx, ctx);
    }

    const loadEarlierBar = this.renderLoadEarlierBar(t, sync, cx => this.loadEarlierTranscript(cx, ctx));
    const minimapItems = deriveMinimapItems(messages);
    const minimapCur = estimateCurrentMinimapIndex(minimapItems, messages.length, {
      following: this.timeline.following,
      offsetY,
      contentHeight: content.height,
      viewportHeight: viewport.height,
      pinnedIndex: this.minimapPinnedIndex,
    });
    const minimap = this.renderTimelineMinimap(t, messages, minimapCur, loadEarlierBar ? 1 : 0);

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
      // Scrollable timeline
      .child(div().relative().flex_1().min_h(0).w_full()
        // Notify after the native child scroller moves, without consuming its wheel event.
        .on_scroll_wheel((_e, cx) => cx.notify())
        .on_window_mouse_move((e, cx) => this.notifyTimelineDrag(e, cx))
        .child(v_flex().id("chat-timeline").size_full().pl(20).pr(minimap !== null ? 48 : 20).py(12).items_center()
          .overflow_y_scroll().track_scroll(this.timelineScroll)
          .when(Boolean(loading), el => el.child(this.renderTerminalLoading(t, loading)))
          .when(messages.length === 0 && !loading, el => el.child(this.renderEmptyState(t, ctx, thread, sync?.screenPreview || "")))
          .when(messages.length > 0, el => el
            .when(loadEarlierBar !== null, inner => inner.child(loadEarlierBar))
            .children(
              messages.map((msg, idx) =>
                div().id(`row-${msg.id}`).w_full().max_w(780)
                  .child(this.renderMessage(t, msg, thread, messages, idx, running, msg.id === activeFindMsgId, workingElapsed))
              )
            )))
        .when(minimap !== null, el => el.child(minimap))
        .child(Scrollbar.vertical("chat-timeline").viewport_from_layout().absolute().top(0).bottom(0).right(2).w(8))
        .when(scrollPill !== null, el => el.child(scrollPill)))
      // Bottom composer + interactive terminal prompt dock
      .child(this.renderComposer(t, ctx, thread, model, permission, running, activePrompt))
      .when(lightbox !== null, el => el.child(lightbox));
  }
}
