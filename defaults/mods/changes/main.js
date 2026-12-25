// VS Code-style Source Control sidebar for Herdr:
// Merge / Staged / Changes groups, List & Compact Tree views, per-file/folder/hunk staging & discarding,
// multiline commit composer + smart action button (Commit / Publish / Sync),
// branch switcher & creator, and the commit graph with a diff inspector.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea, Scrollbar, ScrollHandle } from "gpui-base";
import {
  spaces, panes, focused, exec, readTextFile, watchFolder, layout, run,
  theme, settings, window, props, shared, setShared, notify, pickFolder,
} from "herdr";
import {
  displayColumns, diffRows, buildHunkPatch, patchTouchesPath,
  parseNumstat, parsePorcelainStatus, primaryAction, commitWebUrl,
} from "./scm.js";
import {
  literalArgs, repoStatus, invalidateScan, gitRead, gitWrite, gitApplyPatch,
  loadRepoMeta, loadCommitsPage, loadRepoSummary, loadRepoDetails, discoverRepositories,
  loadBranches, loadCommitFiles, loadCompareFiles, loadRefFiles, loadDiffDocument, loadCommitBody, loadFileHistory,
  defaultRemote, addToGitignore,
} from "./git.js";
import {
  icon, iconBtn, renderRepositoriesSection, renderResourceGroups, renderGraphSection, renderDiffPane,
} from "./render-sections.js";
import { renderPopover, renderConfirmModal } from "./render-popovers.js";
import { CenterDiffView } from "./diff-view.js";

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const found = findNode(child, id);
      if (found) return found;
    }
  }
  return null;
}

function hasCenterDiff() {
  if (typeof layout !== "function") return false;
  const stack = findNode(layout()?.root ?? layout(), "work-mode");
  return Boolean(stack?.type === "stack" && Array.isArray(stack.children) && stack.children.some((c) => c?.id === "diff"));
}

// The tab that shows the center diff, when it is open (its only pane is this mod).
// A closed tab is gone from the tab list, so clicking a file makes a new one.
const DIFF_TAB = "Changes";
function diffTab() {
  if (typeof spaces !== "function" || typeof panes !== "function") return null;
  const space = spaces().find((s) => s.active);
  if (!space) return null;
  const tabs = new Set((space.tabs ?? []).map((t) => t.id));
  return panes().find((p) => p.mod === "changes" && p.tab && tabs.has(p.tab))?.tab ?? null;
}

function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, branch: pane?.branch || space?.branch || "" };
}
const key = () => {
  const { cwd, on } = location();
  return JSON.stringify({ cwd, on });
};
// Visible repositories belong to one space on one machine, never leaking
// local paths onto remote machines or piling up when switching spaces.
function visibleScope(loc = location()) {
  const on = loc.on ?? null;
  const space = typeof spaces === "function" ? (spaces() ?? []).find((s) => s.active) : null;
  if (space && (space.machine ?? null) === on) {
    if (space.id) return JSON.stringify([on, "space", space.id]);
    if (space.folder) return JSON.stringify([on, "folder", rootKey(space.folder, on)]);
  }
  return JSON.stringify([on, "cwd", rootKey(loc.cwd || "", on)]);
}

// Every action and cache entry is owned by one repository on one machine.
// `root` alone is not unique across remote machines, and a path captured
// before an operation must never be re-read from whatever is selected later.
// `/private` is an alias on this Mac, not on a remote Linux machine where a
// leading `/private` is a real directory. Normalize only for the local host.
const localMac = () => window()?.platform === "macos";
const rootKey = (root, on = null) => {
  let text = String(root ?? "").replace(/[\\/]+$/, "");
  if ((on ?? null) === null && localMac()) text = text.replace(/^\/private(?=\/)/, "");
  return text;
};
const sameRoot = (a, b, on = null) => Boolean(a) && Boolean(b) && rootKey(a, on) === rootKey(b, on);
const sourceId = (source) => JSON.stringify([source?.on ?? null, rootKey(source?.root, source?.on ?? null)]);
const sameSource = (a, b) => (a?.on ?? null) === (b?.on ?? null) && sameRoot(a?.root, b?.root, a?.on ?? null);
const repoName = (root) => String(root ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || String(root ?? "");
const commitCacheKey = (source, hash) => `${sourceId(source)}|${hash}`;

function sameDiffTarget(a, b) {
  if (!a || !b) return false;
  return (a.root ?? null) === (b.root ?? null)
    && (a.on ?? null) === (b.on ?? null)
    && a.kind === b.kind
    && a.path === b.path
    && (a.hash ?? null) === (b.hash ?? null)
    && (a.ref ?? null) === (b.ref ?? null)
    && (a.parent ?? null) === (b.parent ?? null)
    && Boolean(a.fresh) === Boolean(b.fresh);
}

// The diff was laid out for 11px text: 20px rows, 7px characters.
const rowHeight = (size) => Math.ceil(size * 1.8);
const charWidth = (size) => size * 0.64;

export default class Changes extends View {
  init(p, cx) {
    if ((p ?? props?.())?.role === "diff") {
      this._diffView = new CenterDiffView();
      this._diffView.init(p, cx);
      return;
    }
    this._lastRev = typeof shared === "function" ? (shared("changes.rev") ?? 0) : 0;
    // `loadToken` rejects results from an older folder or repository selection;
    // `sourceGen` changes only when another repository becomes active.
    this.loadToken = 0;
    this.loading = false;
    this.busy = false;
    this.sourceGen = 0;
    this.busySources = new Map();
    this.drafts = new Map();
    this.extraComposers = new Map();
    this.selectedFiles = new Set();
    this.selectionAnchor = null;
    this.navRows = [];
    this.focusRowKey = null;
    this.allowNoVerify = typeof shared === "function" && shared("changes.allowNoVerify") === true;
    this.smartCommit = typeof shared === "function" && shared("changes.smartCommit") === true;
    this.commitBodies = new Map();
    const newScroll = () => (typeof ScrollHandle !== "undefined" && typeof ScrollHandle.new === "function" ? ScrollHandle.new() : null);
    this.repoScroll = newScroll();
    this.changesScroll = newScroll();
    this.graphScroll = newScroll();
    this.listScroll = this.changesScroll;
    const savedWeights = typeof shared === "function" ? shared("changes.sectionWeights") : null;
    const validWeights = Boolean(
      savedWeights && typeof savedWeights === "object"
      && Number(savedWeights.repositories) > 0 && Number(savedWeights.changes) > 0 && Number(savedWeights.graph) > 0,
    );
    this.customRepoWeight = Boolean(validWeights && savedWeights.customRepo === true);
    this.sectionWeights = validWeights
      ? {
          repositories: Number(savedWeights.repositories),
          changes: Number(savedWeights.changes),
          graph: Number(savedWeights.graph),
        }
      : { repositories: 0.24, changes: 0.42, graph: 0.34 };
    this.panesHeight = 0;
    this.paneDrag = null;
    this.files = [];
    this.groups = { merge: [], staged: [], changes: [] };
    this.rows = [];
    this.diffDoc = null;
    this.diffTarget = null;
    this.diffDocVersion = 0;
    this.diffDocTarget = "";
    this.open = null;
    this.longest = 0;
    this.gutterChars = 4;
    this.message = "";
    this.amend = false;
    this.diffExpanded = false;
    this.filterOpen = false;
    this.filterQuery = "";
    this.branchQuery = "";
    this.promptQuery = "";
    this.urlQuery = "";
    this.viewMode = (typeof shared === "function" && shared("changes.viewMode") === "tree") ? "tree" : "list";
    this.commitAction = (typeof shared === "function" && shared("changes.commitAction")) || "commit";
    this.sections = { repositories: true, merge: true, staged: true, changes: true, changesView: true, graph: true, commitsRepo: true };
    this.collapsedDirs = new Set();
    this.repos = [];
    this.selectedRepoRoot = null;
    const initialLoc = location();
    this.on = initialLoc.on ?? null;
    this._visibleScope = visibleScope(initialLoc);
    this.visibleRepos = this.loadVisibleReposFor(this._visibleScope);
    this._seededVisible = false;
    this.repoSnapshots = new Map();
    this.repoViewCache = new Map();
    this.cwdRootCache = globalThis[Symbol.for("herdr.cwdRoot.v1")] ??= new Map();
    this.discoveryCache = new Map();
    this._hasLoadedOnce = false;
    this._repoHasData = false;
    this.expandedRepos = new Set();
    this.expandedRepoSubs = new Set();
    this.repoDetails = new Map();
    const savedStarred = typeof shared === "function" ? shared("changes.starredRepos") : null;
    this.starredRepos = new Set(Array.isArray(savedStarred) ? savedStarred : []);
    this.branch = { name: "", detached: false, upstream: null, ahead: 0, behind: 0 };
    this.opState = null;
    this.hasHead = false;
    this.headOid = "";
    this.userEmail = "";
    this.outgoingHashes = new Set();
    this.commits = [];
    this.headCommitCount = 0;
    this.commitsHasMore = false;
    this.commitsLoadingMore = false;
    this.commitsAllBranches = false;
    this.myCommitsOnly = false;
    this.commitAuthorFilter = "";
    this.commitAuthorLabel = "";
    this.commitSearchOpen = false;
    this.commitSearchQuery = "";
    this.commitSearchError = "";
    this.identityMissing = false;
    this._commitClickSeq = 0;
    this._fileHistorySeq = 0;
    this._diffRequestSeq = 0;
    this.metaError = "";
    this.lastFetchedAt = 0;
    this.remoteUrl = "";
    this.sessionMessages = [];
    this.metaMessages = [];
    this.historyIndex = -1;
    this.historyDraft = "";
    this._historyValue = "";
    const savedSort = typeof shared === "function" ? shared("changes.fileSort") : null;
    this.fileSort = ["name", "path", "status"].includes(savedSort) ? savedSort : "path";
    const savedLayout = typeof shared === "function" ? shared("changes.commitFileLayout") : null;
    this.commitFileLayout = savedLayout === "list" || savedLayout === "tree" ? savedLayout : "auto";
    this.showAvatars = !(typeof shared === "function" && shared("changes.showAvatars") === false);
    this.alwaysShowActions = typeof shared === "function" && shared("changes.alwaysShowActions") === true;
    this.hoveredRow = null;
    this.hideMergeCommits = typeof shared === "function" && shared("changes.hideMergeCommits") === true;
    this.branches = { local: [], remote: [] };
    this.branchesLoading = false;
    this.commitFiles = new Map();
    this.expandedCommit = null;
    this.popover = null;
    this.confirmState = null;
    this.note = null;
    this.statusNote = null;
    this.busyLabel = "";
    this.handle = cx.focus_handle();

    this.inputPlaceholder = this.commitInputPlaceholder();
    this.input = this.makeCommitInput(this.inputPlaceholder);

    this.filterInput = InputState.new({ placeholder: "Filter files…" });
    this.filterInput.on("change", (_e, cx) => {
      this.filterQuery = this.filterInput.value();
      cx.notify();
    });
    this.filterInput.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.filterInput.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });

    this.commitSearchInput = InputState.new({ placeholder: "Search commits (message, hash)…" });
    this.commitSearchInput.on("change", (_e, cx) => {
      this.commitSearchQuery = this.commitSearchInput.value();
      this.reloadCommits(cx);
    });
    this.commitSearchInput.on("submit", (_e, cx) => this.reloadCommits(cx));
    this.commitSearchInput.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.commitSearchInput.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });

    this.branchInput = InputState.new({ placeholder: "Filter or create branch…" });
    this.branchInput.on("change", (_e, cx) => {
      this.branchQuery = this.branchInput.value();
      cx.notify();
    });
    this.branchInput.on("submit", (_e, cx) => {
      const q = this.branchQuery.trim();
      if (!q) return;
      const exact = this.branches.local.find((b) => b.name === q);
      if (exact) this.checkoutBranch(exact.name, false, cx);
      else if (!/\s/.test(q)) this.createBranch(q, null, cx);
    });
    this.branchInput.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.branchInput.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });

    this.urlInput = InputState.new({ placeholder: "https://github.com/owner/repo.git" });
    this.urlInput.on("change", (_e, cx) => {
      this.urlQuery = this.urlInput.value();
      cx.notify();
    });
    this.urlInput.on("submit", (_e, cx) => {
      const value = this.urlQuery.trim();
      if (!value) return;
      if (this.popover?.kind === "clone-repo") this.cloneRepository(value, cx);
      else if (this.popover?.kind === "add-remote") this.addRemote(this.popover.repoRoot, value, cx);
    });
    this.urlInput.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.urlInput.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });

    this.promptInput = InputState.new({ placeholder: "Name" });
    this.promptInput.on("change", (_e, cx) => {
      this.promptQuery = this.promptInput.value();
      cx.notify();
    });
    this.promptInput.on("submit", (_e, cx) => {
      const val = this.promptQuery.trim();
      if (this.popover?.kind === "branch-from-commit" && val && !/\s/.test(val)) {
        this.createBranch(val, this.popover.commit.hash, cx);
      } else if (this.popover?.kind === "create-tag" && val && !/\s/.test(val)) {
        this.createTag(this.popover.repoRoot, val, this.popover.ref, cx);
      } else if (this.popover?.kind === "rename-branch" && val && !/\s/.test(val)) {
        this.renameBranch(this.popover.repoRoot, this.popover.oldName, val, cx);
      }
    });
    this.promptInput.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.promptInput.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });

    this.refresh(cx);
    cx.timer.every(500, (cx) => this.refreshIfDue(cx));
  }

  // VS Code's placeholder names the branch the commit will land on.
  commitInputPlaceholder() {
    return this.composerPlaceholder(this.branch?.name);
  }

  composerPlaceholder(branchName) {
    const mac = window()?.platform === "macos";
    const on = branchName ? ` on "${branchName}"` : "";
    return `Message (${mac ? "⌘" : "Ctrl+"}Enter to commit${on})`;
  }

  newMessageInput(placeholder) {
    const input = TextareaState.new({ placeholder, rows: 2 });
    input.set_auto_grow?.(2, 6);
    input.set_soft_wrap?.(true);
    // The native textarea owns Enter. Submitting on Enter lets JS handle both
    // chords: plain Enter inserts a newline, Cmd/Ctrl+Enter commits. The
    // previous `on_key_down` path never saw either chord.
    input.set_submit_on_enter?.(true);
    input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    return input;
  }

  makeCommitInput(placeholder) {
    const input = this.newMessageInput(placeholder);
    input.on("change", (_e, cx) => {
      const value = input.value();
      this.message = value;
      // A real edit (not our own set_value) starts a new draft.
      if (this.historyIndex !== -1 && value !== this._historyValue) {
        this.historyIndex = -1;
        this.historyDraft = "";
      }
      cx.notify();
    });
    input.on("submit", (event, cx) => {
      if (event?.secondary) {
        const src = { root: this.root, on: this.on };
        this.runPrimaryActionFor(this.primaryActionForSource(src), src, cx);
      } else if (!event?.shift) {
        input.replace("\n");
        this.message = input.value();
        cx.notify();
      }
    });
    return input;
  }

  // Each visible repository has its own message box, like VS Code's
  // multi-repository Source Control view. Secondary boxes are created outside
  // render (retained inputs cannot be constructed in render).
  ensureExtraComposer(source) {
    const id = sourceId(source);
    const existing = this.extraComposers.get(id);
    if (existing) {
      const draft = this.drafts.get(id);
      // Update only when the retained box still holds its own last value;
      // text typed since then is never replaced.
      if (draft && existing.input.value() === existing.message && existing.message !== draft.message) {
        existing.message = draft.message;
        existing.input.set_value(draft.message);
      }
      return existing;
    }
    const draft = this.drafts.get(id);
    const branchName = typeof source.branch === "string" ? source.branch : source.branch?.name || "";
    const input = this.newMessageInput(this.composerPlaceholder(branchName));
    const composer = { id, input, message: draft?.message ?? "", branchName, source: { root: source.root, on: source.on ?? null } };
    input.on("change", (_e, cx) => {
      composer.message = input.value();
      const next = this.drafts.get(id) ?? { amend: false };
      next.message = composer.message;
      this.drafts.set(id, next);
      cx.notify();
    });
    input.on("submit", (event, cx) => {
      if (event?.secondary) {
        this.runPrimaryActionFor(this.primaryActionForSource(composer.source), composer.source, cx);
      } else if (!event?.shift) {
        input.replace("\n");
        composer.message = input.value();
        cx.notify();
      }
    });
    input.set_value(composer.message);
    this.extraComposers.set(id, composer);
    return composer;
  }

  extraComposer(source) {
    return this.extraComposers.get(sourceId(source)) ?? null;
  }

  sourceBusy(source) {
    return this.busySources.has(sourceId(source));
  }

  isActiveSource(source) {
    return sameSource(source, { root: this.root, on: this.on ?? null });
  }

  // A native submit or menu can carry only {root,on}; fill capabilities from
  // the live snapshot so keyboard and pointer use the same action.
  resolveSource(source) {
    if (!source?.root) return this.sourceFor(this.root);
    const fresh = this.sourceFor(source.root);
    return {
      ...fresh,
      ...source,
      groups: source.groups ?? fresh.groups,
      files: source.files ?? fresh.files,
      hasHead: source.hasHead ?? fresh.hasHead,
      branch: source.branch ?? fresh.branch,
      upstream: source.upstream ?? fresh.upstream,
      ahead: source.ahead ?? fresh.ahead,
      behind: source.behind ?? fresh.behind,
    };
  }

  isRepoVisible(root) {
    return [...this.visibleRepos].some((candidate) => sameRoot(candidate, root, this.on));
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false, context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) return;
    if (refocused && (context.dirtyAt || !context.watch)) context.catchUp = true;
    if (!active || this.loading || this.busy) return;
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) this.refresh(cx);
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async (cx) => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) context.watch = null;
      }
    });
  }

  // One visit to a folder: results from an earlier visit to the same folder are stale too.
  current(context) {
    return this.context === context && key() === context.key;
  }

  flash(text, cx) {
    this.statusNote = text;
    const seq = (this._flashSeq = (this._flashSeq ?? 0) + 1);
    cx.notify();
    cx.spawn(async (cx) => {
      await cx.sleep(3500);
      if (this._flashSeq === seq) {
        this.statusNote = null;
        cx.notify();
      }
    });
  }

  cwdCacheKey(cwd, on = this.on) {
    return JSON.stringify([on ?? null, rootKey(cwd || "", on ?? null)]);
  }

  getCachedCwdRoot(cwd, on = this.on) {
    if (!cwd) return null;
    const raw = this.cwdRootCache.get(this.cwdCacheKey(cwd, on));
    if (!raw) return null;
    if (typeof raw === "string") return raw;
    if (raw.root && Date.now() - (raw.at ?? 0) < 60000) return raw.root;
    return null;
  }

  rememberCwdRoot(cwd, on, root) {
    if (!cwd || !root) return;
    const k = this.cwdCacheKey(cwd, on);
    this.cwdRootCache.delete(k);
    this.cwdRootCache.set(k, { root, at: Date.now() });
    if (this.cwdRootCache.size > 64) {
      const oldest = this.cwdRootCache.keys().next().value;
      if (oldest !== undefined) this.cwdRootCache.delete(oldest);
    }
  }

  saveRepoViewCache() {
    if (!this.root || !this._repoHasData) return;
    const id = sourceId({ on: this.on, root: this.root });
    this.repoViewCache.delete(id);
    this.repoViewCache.set(id, {
      root: this.root,
      on: this.on ?? null,
      scope: this._visibleScope,
      hasHead: this.hasHead,
      headOid: this.headOid,
      userEmail: this.userEmail,
      outgoingHashes: new Set(this.outgoingHashes),
      branch: { ...this.branch },
      opState: this.opState,
      files: this.files,
      groups: this.groups,
      limited: this.limited,
      commits: this.commits,
      headCommitCount: this.headCommitCount,
      commitsHasMore: this.commitsHasMore,
      metaMessages: this.metaMessages,
      remoteUrl: this.remoteUrl,
      repos: this.repos,
      at: Date.now(),
    });
    if (this.repoViewCache.size > 24) {
      const oldest = this.repoViewCache.keys().next().value;
      if (oldest !== undefined) this.repoViewCache.delete(oldest);
    }
  }

  hydrateFromViewCache(cached, scope) {
    if (!cached) return false;
    this.root = cached.root;
    this.hasHead = Boolean(cached.hasHead);
    this.headOid = cached.headOid || "";
    this.userEmail = cached.userEmail || "";
    this.outgoingHashes = new Set(cached.outgoingHashes ?? []);
    this.branch = { ...(cached.branch ?? { name: "", detached: false, upstream: null, ahead: 0, behind: 0 }) };
    this.opState = cached.opState ?? null;
    this.files = cached.files ?? [];
    this.groups = cached.groups ?? { merge: [], staged: [], changes: [] };
    this.limited = Boolean(cached.limited);
    this.commits = cached.commits ?? [];
    this.headCommitCount = cached.headCommitCount ?? 0;
    this.commitsHasMore = Boolean(cached.commitsHasMore);
    this.metaMessages = cached.metaMessages ?? [];
    this.remoteUrl = cached.remoteUrl || "";
    if (cached.scope === scope && Array.isArray(cached.repos) && cached.repos.length > 0) {
      this.repos = cached.repos;
    } else {
      this.repos = [this.activeRepoSummary()];
    }
    this._repoHasData = true;
    return true;
  }

  activeRepoSummary(root = this.root, liveBranch = "") {
    const r = root || this.root;
    const existing = (this.repos ?? []).find((item) => sameRoot(item.root, r, this.on));
    return {
      root: r,
      name: repoName(r),
      branch: this.branch?.name || liveBranch || existing?.branch || "HEAD",
      upstream: this.branch?.upstream ?? existing?.upstream ?? null,
      ahead: this.branch?.ahead ?? existing?.ahead ?? 0,
      behind: this.branch?.behind ?? existing?.behind ?? 0,
      dirty: this.files.length,
    };
  }

  syncActiveRepoSummary(liveBranch = "") {
    if (!this.root) return;
    const summary = this.activeRepoSummary(this.root, liveBranch);
    if (!Array.isArray(this.repos) || this.repos.length === 0) {
      this.repos = [summary];
      return;
    }
    const idx = this.repos.findIndex((item) => sameRoot(item.root, this.root, this.on));
    if (idx === -1) this.repos = [summary, ...this.repos];
    else this.repos[idx] = summary;
  }

  refresh(cx, force = false) {
    const loc = location();
    const { cwd, on, branch: liveBranch } = loc, next = key();
    const visiting = next !== this.context?.key;
    let cachedRootForVisit = null;
    if (visiting) {
      const prevOn = this.on ?? null;
      const nextOn = on ?? null;
      const nextScope = visibleScope(loc);
      this.saveDraft();
      this.saveRepoViewCache();
      this.context?.watch?.pending?.cancel();
      this.context = { key: next, on, dirtyAt: 0, metaAt: 0, reposAt: 0 };
      this.on = nextOn;
      if (nextOn !== prevOn) {
        this.repoSnapshots.clear();
        this.repoDetails.clear();
        this.expandedRepos.clear();
        this.expandedRepoSubs.clear();
      }
      if (nextScope !== this._visibleScope) {
        this._visibleScope = nextScope;
        this.visibleRepos = this.loadVisibleReposFor(nextScope);
      }
      cachedRootForVisit = cwd ? this.getCachedCwdRoot(cwd, nextOn) : null;
      const sameRepoSwitch = Boolean(
        cachedRootForVisit
        && nextOn === prevOn
        && this._repoHasData
        && sameRoot(cachedRootForVisit, this.root, nextOn),
      );
      if (!sameRepoSwitch) {
        this._seededVisible = false;
        this.selectedRepoRoot = null;
        this.open = null;
        this.diffTarget = null;
        this.diffDoc = null;
        this.diffExpanded = false;
        this.setLines([]);
        this.message = "";
        this.input.set_value("");
        this.amend = false;
        this.error = null;
        this.note = null;
        this.statusNote = null;
        this.closed = false;
        this.loading = false;
        this.commitsLoadingMore = false;
        this.commitFiles = new Map();
        this.expandedCommit = null;
        this.popover = null;
        this.confirmState = null;
        this._restoredSource = null;
        this.selectedFiles.clear();
        this.navRows = [];

        const cachedView = cachedRootForVisit
          ? this.repoViewCache.get(sourceId({ on: nextOn, root: cachedRootForVisit }))
          : null;
        if (!this.hydrateFromViewCache(cachedView, nextScope)) {
          this.root = null;
          this.repos = [];
          this.files = [];
          this.groups = { merge: [], staged: [], changes: [] };
          this.limited = false;
          this.hasHead = false;
          this.headOid = "";
          this.branch = { name: liveBranch, detached: false, upstream: null, ahead: 0, behind: 0 };
          this.opState = null;
          this.commits = [];
          this.headCommitCount = 0;
          this.commitsHasMore = false;
          this._repoHasData = false;
        }
      } else {
        this.loading = false;
        this.error = null;
        this.popover = null;
        this.confirmState = null;
      }
    }
    // A load left behind in another folder (a slow git, a read that never ends) must not hold this one.
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    // A forced refresh (refresh button, repository switch) may start while an
    // older one is still running. Its token makes that older result a no-op.
    if (!force && (this.loading || this.busy)) return;
    if (force || (context.catchUp && !context.dirtyAt)) context.dirtyAt = now + 1;
    const coldReuse = visiting && !force && !this._hasLoadedOnce;
    const request = {
      after: visiting ? (coldReuse ? now - 3000 : now + 1) : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: force || visiting || context.catchUp,
      allowInactive: force || visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    const token = ++this.loadToken;
    const fresh = () => this.context === context && this.loadToken === token;

    const coldPaint = !this._repoHasData;

    cx.spawn(async (cx) => {
      try {
        let root = this.selectedRepoRoot || (!force ? this.getCachedCwdRoot(cwd, on) : null);
        if (!root) {
          const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
          if (!fresh()) return;
          if (top.code === 0 && top.stdout.trim()) {
            root = top.stdout.trim();
          } else {
            // If `cwd` is a multi-repo workspace folder (not itself a git repo), discover nested repos.
            const discovered = await discoverRepositories(cwd, on, []);
            if (!fresh()) return;
            if (discovered.length > 0) {
              root = discovered[0];
              this.selectedRepoRoot = root;
            }
          }
        }
        if (!root) {
          this.cwdRootCache.delete(this.cwdCacheKey(cwd, on));
          this.root = null;
          this.repos = [];
          this.files = [];
          this.groups = { merge: [], staged: [], changes: [] };
          this.commits = [];
          this.headCommitCount = 0;
          this.commitsHasMore = false;
          this.hasHead = false;
          this._repoHasData = false;
          this.setLines([]);
          this.open = null;
          this.diffTarget = null;
          this.error = "Not a git repository";
          return;
        }
        this.rememberCwdRoot(cwd, on, root);
        // Hydrate cached repo state immediately if visiting a new subfolder of an already-cached repo.
        if (!this._repoHasData) {
          const cachedView = this.repoViewCache.get(sourceId({ on, root }));
          if (this.hydrateFromViewCache(cachedView, this._visibleScope)) cx.notify();
        }
        this.root = root;
        this.on = on ?? null;
        if (this.repos.length === 0) this.syncActiveRepoSummary(liveBranch);
        this.watch(root, context, cx);

        // Launch status, numstat, repo metadata, and nested-repo discovery in parallel
        // so all three sections arrive together instead of popping in across sequential stages.
        const headPromise = gitRead(root, on, ["rev-parse", "--verify", "HEAD"]).catch(() => ({ code: 1, stdout: "" }));
        const stagedNumstatPromise = gitRead(root, on, ["diff", "--cached", "--numstat", "-z", "--no-renames"]).catch(() => ({ code: 1, stdout: "" }));
        const unstagedNumstatPromise = gitRead(root, on, ["diff", "--numstat", "-z", "--no-renames"]).catch(() => ({ code: 1, stdout: "" }));

        const needMeta = force || visiting || context.metaDirty || Date.now() - (context.metaAt ?? 0) > 30000;
        let metaPromise = null;
        if (needMeta) {
          context.metaDirty = false;
          metaPromise = this.refreshMeta(cx, context, { deferNotify: coldPaint });
        }
        const needRepos = force || visiting || Date.now() - (context.reposAt ?? 0) > 60000;
        if (needRepos) {
          this.refreshRepositories(cx, context, { knownRoot: root, force, deferNotify: coldPaint });
        }

        const scan = await repoStatus(root, on, request, cx, () => fresh());
        if (!scan || !fresh()) return;
        const { status, started, pollAt, watchAt } = scan;
        context.lastStatus = started;
        context.pollAt = pollAt;
        context.watchAt = watchAt;
        // A failed scan still answers the edit that asked for it: retrying at once would spin.
        if (context.dirtyAt <= started) context.dirtyAt = 0;
        if (scan.error) throw scan.error;
        if (status.code !== 0) {
          if (status.code === 128) this.cwdRootCache.delete(this.cwdCacheKey(cwd, on));
          throw new Error(status.stderr);
        }
        if (request.urgent && request.after > started) context.catchUp = true;

        const entries = status.stdout.split("\0").filter(Boolean);
        const shown = entries.slice(0, 1000);
        const tracked = shown.some((entry) => !entry.startsWith("??"));
        let hasHead = this.hasHead;
        let stagedStats = {};
        let unstagedStats = {};

        {
          const [headRes, stagedRes, unstagedRes] = await Promise.all([
            headPromise,
            tracked ? stagedNumstatPromise : null,
            tracked ? unstagedNumstatPromise : null,
          ]);
          if (!fresh()) return;
          hasHead = headRes.code === 0;
          if (stagedRes?.code === 0) stagedStats = parseNumstat(stagedRes.stdout);
          if (unstagedRes?.code === 0) unstagedStats = parseNumstat(unstagedRes.stdout);
        }

        const parsed = parsePorcelainStatus(status.stdout, stagedStats, unstagedStats, 1000);
        if (!fresh()) return;

        // On a cold initial paint, let the already-in-flight metadata batch settle
        // (up to a short 250ms budget) so Repositories, Changes, and Commits appear
        // together in one crisp frame instead of popping in piece-by-piece.
        if (coldPaint && metaPromise) {
          await Promise.race([metaPromise, cx.sleep(250)]);
          if (!fresh()) return;
        }

        this.root = root;
        this.on = on ?? null;
        this.hasHead = hasHead;
        this._hasLoadedOnce = true;
        this._repoHasData = true;
        // VS Code shows the repository you opened; others join by selection.
        if (!this._seededVisible) {
          if (this.visibleRepos.size <= 1 && !this.isRepoVisible(root)) {
            this.visibleRepos = new Set([root]);
          } else if (!this.isRepoVisible(root)) {
            this.visibleRepos.add(root);
          }
          this._seededVisible = true;
          this.persistVisibleRepos();
        } else if (!this.visibleRepos.size) {
          this.visibleRepos.add(root);
          this.persistVisibleRepos();
        }
        this.refreshVisibleRepos(cx);
        this.groups = { merge: parsed.merge, staged: parsed.staged, changes: parsed.changes };
        this.files = parsed.files;
        this.limited = parsed.limited;
        this.error = null;
        this.syncActiveRepoSummary(liveBranch);
        this.saveRepoViewCache();
        this.restoreDraft();

        // The center diff does not sit in this panel's watch, so an external
        // edit that changes the status invalidates its open document too.
        const statusSig = parsed.files
          .map((f) => `${f.path}\0${f.status}\0${f.staged ? 1 : 0}\0${f.unstaged ? 1 : 0}\0${f.add}\0${f.del}`)
          .join("\n");
        if (this._statusSig !== undefined && this._statusSig !== statusSig && hasCenterDiff() && this.diffTarget?.root === root) {
          try { setShared?.("changes.diffRev", Date.now()); } catch {}
        }
        this._statusSig = statusSig;
        // Keep the center diff's identity in step with the sidebar: a file
        // discarded or staged from here must not leave actionable stale rows,
        // and a file that gains/loses an index version must update the switch.
        const sharedDiff = typeof shared === "function" ? shared("changes.diff") : null;
        if (sharedDiff && sameRoot(sharedDiff.root ?? root, root, on) && (sharedDiff.on ?? null) === (on ?? null)
          && ["changes", "staged", "merge"].includes(sharedDiff.kind)) {
          const item = this.groups[sharedDiff.kind].find((f) => f.path === sharedDiff.path);
          if (!item) {
            try { setShared?.("changes.diff", null); } catch {}
          } else {
            const hasBoth = this.groups.staged.some((f) => f.path === sharedDiff.path)
              && this.groups.changes.some((f) => f.path === sharedDiff.path);
            try {
              setShared?.("changes.diff", {
                ...sharedDiff,
                fresh: item.fresh,
                binary: item.binary,
                hasBoth,
                hasHead: this.hasHead,
              });
            } catch {}
          }
        }
        if (hasCenterDiff() && this.diffTarget && ["changes", "staged", "merge", "compare-working-file"].includes(this.diffTarget.kind)
          && sameRoot(this.diffTarget.root ?? root, root, on) && (this.diffTarget.on ?? null) === (on ?? null)) {
          this.refreshDiffFingerprint(cx, { root, on }, this.diffTarget);
        }

        // Keep open diff valid if it was a working-tree / staged / merge file.
        if (this.diffTarget && ["merge", "staged", "changes"].includes(this.diffTarget.kind)) {
          const stillThere = this.groups[this.diffTarget.kind].find((f) => f.path === this.diffTarget.path);
          if (stillThere) {
            this.diffTarget = { ...this.diffTarget, fresh: stillThere.fresh, binary: stillThere.binary };
          } else {
            this.diffTarget = null;
            this.open = null;
            this.diffDoc = null;
            this.setLines([]);
          }
        }

        // In standalone mode (without a center diff block), preview the first changed file inline.
        if (!hasCenterDiff()) {
          if (!this.diffTarget && !this.closed) {
            const first = parsed.merge[0] ?? parsed.changes[0] ?? parsed.staged[0];
            if (first) {
              this.diffTarget = { kind: first.group, path: first.path, fresh: first.fresh, binary: first.binary, root, on, hasHead };
              this.open = first.path;
            }
          }

          if (this.diffTarget && ["merge", "staged", "changes"].includes(this.diffTarget.kind)) {
            try {
              await this.loadDiff(this.diffTarget, context, token);
            } catch {
              if (fresh()) this.setLines(["Cannot preview this diff (too large or unreadable)"]);
            }
          }
        }
      } catch (e) {
        if (fresh()) this.error = String(e);
      } finally {
        if (this.loadToken === token) this.loading = false;
        cx.notify();
      }
    });
  }

  // VS Code keeps a draft per repository. Switching repositories must neither
  // discard the message typed in the old one nor apply it to the new one.
  draftKey() {
    return this.root ? sourceId({ on: this.on, root: this.root }) : null;
  }

  saveDraft() {
    const id = this.draftKey();
    if (!id) return;
    this.drafts.set(id, {
      message: this.message,
      amend: this.amend,
      historyIndex: this.historyIndex,
      historyDraft: this.historyDraft,
    });
  }

  restoreDraft() {
    const id = this.draftKey();
    if (!id || this._restoredSource === id) return;
    this._restoredSource = id;
    const typed = this.input.value();
    // Someone typed while the repository was still loading: that text is the
    // draft, not the older saved one.
    if (typed || this.message) {
      this.drafts.set(id, {
        message: this.message || typed,
        amend: this.amend,
        historyIndex: this.historyIndex,
        historyDraft: this.historyDraft,
      });
      return;
    }
    const draft = this.drafts.get(id);
    this.message = draft?.message ?? "";
    this.amend = draft?.amend ?? false;
    this.historyIndex = draft?.historyIndex ?? -1;
    this.historyDraft = draft?.historyDraft ?? "";
    if (this.input.value() !== this.message) this.input.set_value(this.message);
  }

  refreshMeta(cx, context = this.context, { deferNotify = false } = {}) {
    if (!this.root || !context) return Promise.resolve();
    const root = this.root, on = this.on, gen = this.sourceGen;
    // Every request supersedes earlier ones, even while one is still loading;
    // otherwise a toggle returns early and lets the old result win.
    const queryGen = (context.metaGen = (context.metaGen ?? 0) + 1);
    context.metaLoading = true;
    context.metaLoadingRoot = root;
    context.metaLoadingToken = queryGen;
    let finish;
    const done = new Promise((resolve) => { finish = resolve; });
    cx.spawn(async (cx) => {
      try {
        const meta = await loadRepoMeta(root, on, {
          includeGraph: this.sections.graph,
          allBranches: this.commitsAllBranches,
          author: this.myCommitsOnly ? "__self__" : this.commitAuthorFilter,
        });
        if (!this.current(context) || this.root !== root || this.sourceGen !== gen || context.metaGen !== queryGen) return;
        this.hasHead = meta.hasHead;
        this.headOid = meta.headOid || "";
        this.userEmail = meta.userEmail;
        this.outgoingHashes = meta.outgoingHashes ?? new Set();
        this.branch = meta.branch;
        // The placeholder names the branch; refresh it unless someone is typing
        // or has a draft. (A new TextareaState can't be made during render.)
        if (!this.typing && !this.input.value()) {
          const placeholder = this.commitInputPlaceholder();
          if (placeholder !== this.inputPlaceholder) {
            this.input = this.makeCommitInput(placeholder);
            this.inputPlaceholder = placeholder;
          }
        }
        this.identityMissing = Boolean(meta.identityMissing);
        this.metaError = meta.graphError || "";
        this.opState = meta.opState;
        this.metaMessages = meta.messages ?? [];
        this.remoteUrl = meta.remoteUrl || "";
        if (this.sections.graph && !this.commitSearchQuery.trim()) {
          const reset = Boolean(context.resetCommitPages);
          context.resetCommitPages = false;
          const paged = !reset && this.headCommitCount > (meta.headCommitCount ?? meta.commits.length);
          // A background metadata refresh must not collapse pages the user
          // already loaded back to page one.
          if (!paged) {
            this.commits = meta.commits;
            this.headCommitCount = meta.headCommitCount ?? meta.commits.length;
            this.commitsHasMore = Boolean(meta.hasMoreCommits);
          }
        }
        context.metaAt = Date.now();
        this.lastFetchedAt = Date.now();
        this.syncActiveRepoSummary();
        this.saveRepoViewCache();
      } catch {
        // Metadata queries are best-effort and never block the changes list.
      } finally {
        if (context.metaLoadingRoot === root && context.metaLoadingToken === queryGen) context.metaLoading = false;
        finish?.();
        if (!(deferNotify && this.loading && !this._repoHasData)) cx.notify();
      }
    });
    return done;
  }

  // VS Code's no-repository state: create a repository here, or add one from
  // the system folder picker.
  initializeRepository(cx) {
    const { cwd, on } = location();
    if (!cwd) return;
    cx.spawn(async (cx) => {
      try {
        const res = await exec("git", ["init"], { cwd, on });
        if (res.code !== 0) throw new Error(res.stderr || "git init failed");
        this.flash("Initialized a Git repository", cx);
        this.context && (this.context.reposAt = 0);
        this.refresh(cx, true);
      } catch (e) {
        this.flash(`Could not initialize repository: ${e?.message ?? e}`, cx);
      }
    });
  }

  openRepository(cx) {
    if (typeof pickFolder !== "function") return;
    if (this.on) {
      this.flash("Open Repository picks a folder on this computer; switch to a local space", cx);
      return;
    }
    const context = this.context, visit = key();
    cx.spawn(async (cx) => {
      try {
        const folder = await pickFolder({ prompt: "Open Repository" });
        if (!folder) return;
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, on: null });
        if (top.code !== 0 || !top.stdout.trim()) {
          this.flash(`${folder} is not a Git repository`, cx);
          return;
        }
        if (this.context !== context || key() !== visit || (this.on ?? null) !== null) return;
        const root = top.stdout.trim();
        this.visibleRepos.add(root);
        this.persistVisibleRepos();
        this.showRepository(root, cx);
      } catch (e) {
        this.flash(`Could not open repository: ${e?.message ?? e}`, cx);
      }
    });
  }

  openClonePrompt(cx) {
    if (this.on) {
      this.flash("Clone Repository is available in a local space", cx);
      return;
    }
    if (typeof pickFolder !== "function") return;
    this.popover = { kind: "clone-repo" };
    this.urlQuery = "";
    this.urlInput.set_value("");
    this.urlInput.focus?.();
    cx.notify();
  }

  cloneRepository(url, cx) {
    if (this.on) return;
    this.popover = null;
    const context = this.context, visit = key();
    cx.spawn(async (cx) => {
      try {
        const parent = await pickFolder({ prompt: "Choose Parent Folder" });
        if (!parent) return;
        const base = url.replace(/[\\/]+$/, "").split(/[\\/]/).pop()?.replace(/\.git$/, "") || "repository";
        const dest = `${parent.replace(/[\\/]+$/, "")}/${base}`;
        const res = await exec("git", ["clone", url, dest], { on: null, timeout: 600000 });
        if (res.code !== 0) throw new Error((res.stderr || "git clone failed").trim());
        // The space or machine may have changed while the clone ran. The clone
        // is a local repository; do not activate it in a remote visit.
        if (this.context !== context || key() !== visit || (this.on ?? null) !== null) {
          this.flash(`Cloned into ${dest}`, cx);
          return;
        }
        this.flash(`Cloned into ${dest}`, cx);
        this.visibleRepos.add(dest);
        this.persistVisibleRepos();
        this.showRepository(dest, cx);
      } catch (e) {
        this.flash(`Clone failed: ${e?.message ?? e}`, cx);
      }
    });
    cx.notify();
  }

  openAddRemotePrompt(repoRoot, cx) {
    const targetRoot = repoRoot || this.root;
    this.popover = { kind: "add-remote", repoRoot: targetRoot };
    this.urlQuery = "";
    this.urlInput.set_value("");
    this.urlInput.focus?.();
    cx.notify();
  }

  addRemote(repoRoot, url, cx) {
    const src = { root: repoRoot || this.root, on: this.on ?? null };
    this.popover = null;
    this.runAction("Add Remote", async (root, on) => {
      const existing = await gitRead(root, on, ["remote"]).catch(() => ({ code: 1, stdout: "" }));
      const names = existing.code === 0 ? existing.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : [];
      const name = !names.includes("origin") ? "origin" : !names.includes("upstream") ? "upstream" : `remote-${names.length + 1}`;
      await gitWrite(root, on, ["remote", "add", name, url]);
      this.repoDetails.delete(src.root);
      return `Added remote ${name}`;
    }, cx, { source: src });
  }

  lastFetchedLabel() {
    if (!this.lastFetchedAt) return "Last fetched just now";
    const seconds = Math.max(0, Math.floor((Date.now() - this.lastFetchedAt) / 1000));
    if (seconds < 5) return "Last fetched just now";
    if (seconds < 60) return `Last fetched ${seconds} seconds ago`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `Last fetched ${minutes} minute${minutes === 1 ? "" : "s"} ago`;
    const hours = Math.floor(minutes / 60);
    return `Last fetched ${hours} hour${hours === 1 ? "" : "s"} ago`;
  }

  refreshRepository(repoRoot, cx) {
    if (!repoRoot) return;
    if (sameRoot(repoRoot, this.root, this.on)) {
      invalidateScan(this.root, this.on);
      if (this.context) this.context.metaDirty = true;
      this.refresh(cx, true);
    } else {
      this.repoSnapshots.delete(repoRoot);
      this.refreshVisibleRepos(cx);
      this.refreshRepositories(cx);
    }
    cx.notify();
  }

  refreshRepositories(cx, context = this.context, { knownRoot = null, force = false, deferNotify = false } = {}) {
    const { cwd, on } = location();
    if (!cwd || !context || context.reposLoading) return;
    context.reposLoading = true;

    cx.spawn(async (cx) => {
      try {
        const discKey = this.cwdCacheKey(cwd, on);
        const cachedDisc = !force ? this.discoveryCache.get(discKey) : null;
        let roots;
        if (cachedDisc && Date.now() - cachedDisc.at < 60000) {
          roots = [...cachedDisc.roots];
        } else {
          roots = await discoverRepositories(cwd, on, [], { knownRoot: knownRoot || this.root });
          if (!this.current(context)) return;
          this.discoveryCache.set(discKey, { roots: [...roots], at: Date.now() });
        }
        if (this.root && !roots.some((r) => sameRoot(r, this.root, on))) roots.unshift(this.root);
        for (const visible of this.visibleRepos) {
          if (visible && !roots.some((r) => sameRoot(r, visible, on))) roots.push(visible);
        }
        const summaries = await Promise.all(
          roots.map((r) => {
            // Active repository branch/ahead/behind/dirty already comes from refreshMeta + refresh;
            // build its summary AFTER awaiting sibling repos so a slower sibling never overwrites
            // newer branch/dirty state with an earlier snapshot.
            if (sameRoot(r, this.root, on)) return Promise.resolve({ __active: r });
            return loadRepoSummary(r, on, null).catch(() => null);
          }),
        );
        if (!this.current(context)) return;
        const list = summaries
          .map((item) => (item?.__active ? this.activeRepoSummary(item.__active) : item))
          .filter(Boolean);
        this.repos = list;
        if (list.length > 1 && !context.reposTouched) {
          this.sections.repositories = true;
          context.reposTouched = true;
        }
        context.reposAt = Date.now();
        this.saveRepoViewCache();
        this.refreshVisibleRepos(cx);
      } catch {
        // Best-effort discovery
      } finally {
        context.reposLoading = false;
        if (!(deferNotify && this.loading && !this._repoHasData)) cx.notify();
      }
    });
  }

  selectRepository(repoRoot, cx) {
    if (!repoRoot || sameRoot(repoRoot, this.root, this.on)) return;
    this.saveDraft();
    this.saveRepoViewCache();
    this.storeActiveSnapshot();
    this.sourceGen++;
    this.loadToken++;
    this.loading = false;
    this.selectedRepoRoot = repoRoot;
    this.root = repoRoot;
    const cachedView = this.repoViewCache.get(sourceId({ on: this.on, root: repoRoot }));
    if (cachedView) {
      this.hasHead = Boolean(cachedView.hasHead);
      this.headOid = cachedView.headOid || "";
      this.branch = { ...(cachedView.branch ?? this.branch) };
      this.opState = cachedView.opState ?? null;
      this.files = cachedView.files ?? [];
      this.groups = cachedView.groups ?? { merge: [], staged: [], changes: [] };
      this.limited = Boolean(cachedView.limited);
      this.commits = cachedView.commits ?? [];
      this.headCommitCount = cachedView.headCommitCount ?? 0;
      this.commitsHasMore = Boolean(cachedView.commitsHasMore);
      this.metaMessages = cachedView.metaMessages ?? [];
      this.remoteUrl = cachedView.remoteUrl || "";
      this._repoHasData = true;
    } else {
      this.files = [];
      this.groups = { merge: [], staged: [], changes: [] };
      this.commits = [];
      this.headCommitCount = 0;
      this.commitsHasMore = false;
      this._repoHasData = false;
    }
    this.commitsLoadingMore = false;
    this.commitFiles = new Map();
    this.expandedCommit = null;
    this.diffTarget = null;
    this.open = null;
    this.popover = null;
    this.selectedFiles.clear();
    this.selectionAnchor = null;
    this.navRows = [];
    this.message = "";
    this.amend = false;
    this.input.set_value("");
    this._restoredSource = null;
    if (this.context) {
      this.context.metaDirty = true;
      this.context.reposTouched = true;
      this.context.metaLoading = false;
      this.context.metaLoadingRoot = null;
    }
    invalidateScan(repoRoot, this.on);
    this.refresh(cx, true);
    cx.notify();
  }

  loadVisibleReposFor(scope) {
    const raw = typeof shared === "function" ? shared("changes.visibleRepos") : null;
    // Ignore legacy unscoped arrays so local paths never leak onto remote machines.
    if (!raw || Array.isArray(raw) || typeof raw !== "object") return new Set();
    const list = raw[scope];
    return new Set(Array.isArray(list) ? list.filter((r) => typeof r === "string" && r) : []);
  }

  persistVisibleRepos() {
    const scope = this._visibleScope ?? visibleScope();
    const raw = typeof shared === "function" ? shared("changes.visibleRepos") : null;
    const map = raw && !Array.isArray(raw) && typeof raw === "object" ? { ...raw } : {};
    map[scope] = [...this.visibleRepos];
    try { setShared?.("changes.visibleRepos", map); } catch {}
  }

  // A source is one visible repository: the active one, or another repo's
  // snapshot loaded in the background for the multi-repository Changes list.
  sourceFor(root) {
    const repo = (this.repos ?? []).find((r) => sameRoot(r.root, root, this.on));
    if (sameRoot(root, this.root, this.on)) {
      return {
        root: this.root, on: this.on, hasHead: this.hasHead, active: true,
        groups: this.groups, files: this.files, branch: this.branch?.name || repo?.branch || "",
        upstream: this.branch?.upstream ?? null, ahead: this.branch?.ahead ?? 0, behind: this.branch?.behind ?? 0,
      };
    }
    const snap = this.repoSnapshots.get(root);
    if (snap && (snap.on ?? null) !== (this.on ?? null)) {
      return {
        root, on: this.on, hasHead: false, active: false,
        groups: { merge: [], staged: [], changes: [] }, files: [], branch: repo?.branch || "",
        upstream: repo?.upstream ?? null, ahead: repo?.ahead ?? 0, behind: repo?.behind ?? 0,
        loading: true, error: null,
      };
    }
    return {
      root, on: this.on, hasHead: Boolean(snap?.hasHead), active: false,
      groups: snap?.groups ?? { merge: [], staged: [], changes: [] },
      files: snap?.files ?? [], branch: repo?.branch || "",
      upstream: repo?.upstream ?? null, ahead: repo?.ahead ?? 0, behind: repo?.behind ?? 0,
      loading: Boolean(snap?.loading), error: snap?.error ?? null,
    };
  }

  visibleSources() {
    const roots = [...this.visibleRepos];
    if (this.root && !roots.some((root) => sameRoot(root, this.root, this.on))) roots.push(this.root);
    const known = new Set((this.repos ?? []).map((r) => rootKey(r.root, this.on)));
    const seen = new Set();
    const out = [];
    for (const root of roots) {
      if (!(sameRoot(root, this.root, this.on) || known.has(rootKey(root, this.on)) || this.repoSnapshots.has(root))) continue;
      const source = this.sourceFor(root);
      const id = sourceId(source);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(source);
    }
    return out;
  }

  storeActiveSnapshot() {
    if (!this.root) return;
    this.repoSnapshots.set(this.root, {
      groups: this.groups, files: this.files, hasHead: this.hasHead,
      limited: this.limited, error: null, loading: false, at: Date.now(),
      on: this.on,
    });
  }

  // Worktrees and "Show in Changes & Commits" make a repository visible first.
  showRepository(root, cx) {
    if (!root) return;
    this.storeActiveSnapshot();
    this.visibleRepos.add(root);
    this.persistVisibleRepos();
    this.selectRepository(root, cx);
    this.refreshVisibleRepos(cx);
    cx.notify();
  }

  deleteVisibleRepo(root) {
    for (const candidate of [...this.visibleRepos]) {
      if (sameRoot(candidate, root, this.on)) this.visibleRepos.delete(candidate);
    }
  }

  // Plain click shows only the clicked repository under Changes and makes it
  // the active repository for Commits.
  selectOnlyRepository(root, cx) {
    if (!root) return;
    this.storeActiveSnapshot();
    const alreadyActive = sameRoot(root, this.root, this.on);
    this.visibleRepos = new Set([root]);
    this.persistVisibleRepos();
    if (!alreadyActive) {
      this.selectRepository(root, cx);
    }
    this.refreshVisibleRepos(cx);
    cx.notify();
  }

  // Alt+click (and Cmd/Ctrl+click) multi-selects repositories for Changes;
  // a plain click narrows Changes to only the clicked repository.
  clickRepo(root, event, cx) {
    const modifiers = event?.modifiers ?? {};
    if (modifiers.alt || modifiers.platform || modifiers.control) {
      this.toggleRepoVisible(root, cx, { keepActive: true });
      return;
    }
    this.selectOnlyRepository(root, cx);
  }

  nextVisibleRoot(exclude = null) {
    const known = new Set((this.repos ?? []).map((r) => r.root));
    return [...this.visibleRepos].find((r) =>
      (!exclude || !sameRoot(r, exclude, this.on)) && (known.has(r) || this.repoSnapshots.has(r)),
    ) ?? null;
  }

  toggleRepoVisible(root, cx, { keepActive = false } = {}) {
    if (!root) return;
    if (sameRoot(root, this.root, this.on)) {
      const next = this.nextVisibleRoot(root);
      if (next) {
        this.deleteVisibleRepo(root);
        this.storeActiveSnapshot();
        this.selectRepository(next, cx);
      }
    } else if (this.isRepoVisible(root)) {
      this.deleteVisibleRepo(root);
    } else {
      this.storeActiveSnapshot();
      if (this.root && !this.isRepoVisible(this.root)) this.visibleRepos.add(this.root);
      this.visibleRepos.add(root);
      if (!keepActive || !this.root) this.selectRepository(root, cx);
    }
    this.persistVisibleRepos();
    this.refreshVisibleRepos(cx);
    cx.notify();
  }

  refreshVisibleRepos(cx) {
    const on = this.on ?? null, context = this.context;
    for (const root of this.visibleRepos) {
      if (sameRoot(root, this.root, on)) continue;
      this.ensureExtraComposer(this.sourceFor(root));
      const previous = this.repoSnapshots.get(root);
      // A load for another machine must not block this machine's request forever.
      if (previous?.loading && (previous.on ?? null) === on) continue;
      this.repoSnapshots.set(root, { ...(previous ?? {}), loading: true, on });
      cx.spawn(async (cx) => {
        const snap = await this.loadRepoSnapshot(root, on, cx, context).catch((e) => ({
          error: String(e?.message ?? e) || "Could not read repository status",
        }));
        // A result belongs to one visit and one machine. Switching spaces or
        // machines must not paint another repository's files under this root.
        if (!this.current(context) || (this.on ?? null) !== on || !this.isRepoVisible(root)) return;
        const prev = this.repoSnapshots.get(root) ?? {};
        this.repoSnapshots.set(root, snap && !snap.error
          ? { ...snap, on, loading: false, at: Date.now() }
          : { ...prev, on, loading: false, error: snap?.error || "Could not read repository status" });
        cx.notify();
      });
    }
  }

  async loadRepoSnapshot(root, on, cx, context = null) {
    const alive = () => !context || this.current(context);
    const scan = await repoStatus(root, on, { after: 0, visiting: false, urgent: false, allowInactive: true }, cx, alive);
    if (!alive()) return null;
    if (!scan) return { error: "Could not read repository status" };
    if (scan.error) return { error: String(scan.error?.message ?? scan.error) || "Could not read repository status" };
    if (!scan.status || scan.status.code !== 0) {
      const detail = (scan.status?.stderr || "").trim();
      return { error: detail || "Could not read repository status" };
    }
    const entries = scan.status.stdout.split("\0").filter(Boolean);
    const tracked = entries.some((entry) => !entry.startsWith("??"));
    let hasHead = false, stagedStats = {}, unstagedStats = {};
    {
      const [headRes, stagedRes, unstagedRes] = await Promise.all([
        gitRead(root, on, ["rev-parse", "--verify", "HEAD"]),
        tracked ? gitRead(root, on, ["diff", "--cached", "--numstat", "-z", "--no-renames"]) : null,
        tracked ? gitRead(root, on, ["diff", "--numstat", "-z", "--no-renames"]) : null,
      ]);
      hasHead = headRes.code === 0;
      if (stagedRes?.code === 0) stagedStats = parseNumstat(stagedRes.stdout);
      if (unstagedRes?.code === 0) unstagedStats = parseNumstat(unstagedRes.stdout);
    }
    const parsed = parsePorcelainStatus(scan.status.stdout, stagedStats, unstagedStats, 1000);
    return {
      groups: { merge: parsed.merge, staged: parsed.staged, changes: parsed.changes },
      files: parsed.files, hasHead, limited: parsed.limited, error: null,
    };
  }

  // Stage/unstage/discard in any repository, active or not. Kept as a named
  // path for the secondary-repository callers below.
  runRepoAction(source, label, fn, cx) {
    this.runAction(label, fn, cx, { source, reloadMeta: true });
  }

  syncRepository(repoRoot, cx) {
    if (!repoRoot) return;
    const src = { root: repoRoot, on: this.on ?? null };
    this.runAction("Sync", async (root, on) => {
      const up = await gitRead(root, on, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).catch(() => ({ code: 1, stdout: "" }));
      if (up.code === 0 && up.stdout.trim()) {
        await gitWrite(root, on, ["pull", "--no-rebase"]);
        await gitWrite(root, on, ["push"]);
      } else {
        const sym = await gitRead(root, on, ["symbolic-ref", "--short", "HEAD"]);
        const remote = await defaultRemote(root, on);
        if (sym.code === 0 && sym.stdout.trim()) {
          await gitWrite(root, on, ["push", "-u", remote, sym.stdout.trim()]);
        }
      }
      return `Synced ${repoName(root)}`;
    }, cx, { source: src, systemToast: true });
  }

  loadMoreCommits(cx) {
    if (!this.root || !this.commitsHasMore || this.commitsLoadingMore) return;
    const root = this.root, on = this.on, context = this.context, gen = this.sourceGen;
    const skip = this.headCommitCount || this.commits.filter((c) => !c.incoming).length;
    const filters = JSON.stringify([this.commitsAllBranches, this.myCommitsOnly, this.commitAuthorFilter, this.commitSearchQuery]);
    const reloadSeq = this._commitReloadSeq ?? 0;
    this.commitsLoadingMore = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const page = await loadCommitsPage(root, on, {
          skip,
          allBranches: this.commitsAllBranches,
          userEmail: this.userEmail,
          outgoing: this.outgoingHashes,
          query: this.commitSearchQuery,
          author: this.myCommitsOnly ? "__self__" : this.commitAuthorFilter,
        });
        if (!this.current(context) || this.root !== root || this.sourceGen !== gen) return;
        // Filters changed while this page was loading: the new query owns the list.
        if (JSON.stringify([this.commitsAllBranches, this.myCommitsOnly, this.commitAuthorFilter, this.commitSearchQuery]) !== filters) return;
        if ((this._commitReloadSeq ?? 0) !== reloadSeq) return;
        if (page.error) {
          this.commitSearchError = page.error;
          return;
        }
        this.commitSearchError = "";
        this.identityMissing = Boolean(page.identityMissing);
        const seen = new Set(this.commits.map((c) => c.hash));
        const added = page.commits.filter((c) => !seen.has(c.hash));
        this.commits = [...this.commits, ...added];
        this.headCommitCount = skip + page.commits.length;
        this.commitsHasMore = page.hasMore;
      } finally {
        if (this.sourceGen === gen) this.commitsLoadingMore = false;
        cx.notify();
      }
    });
  }

  reloadCommits(cx) {
    if (!this.root) return;
    const root = this.root, on = this.on, context = this.context, gen = this.sourceGen;
    const seq = (this._commitReloadSeq = (this._commitReloadSeq ?? 0) + 1);
    cx.spawn(async (cx) => {
      const page = await loadCommitsPage(root, on, {
        skip: 0,
        allBranches: this.commitsAllBranches,
        userEmail: this.userEmail,
        outgoing: this.outgoingHashes,
        query: this.commitSearchQuery,
        author: this.myCommitsOnly ? "__self__" : this.commitAuthorFilter,
      });
      if (!this.current(context) || this.root !== root || this.sourceGen !== gen || this._commitReloadSeq !== seq) return;
      this.commitSearchError = page.error || "";
      this.identityMissing = Boolean(page.identityMissing);
      this.commits = page.commits;
      this.headCommitCount = page.commits.length;
      this.commitsHasMore = page.hasMore;
      cx.notify();
    });
  }

  toggleCommitsAllBranches(cx) {
    this.commitsAllBranches = !this.commitsAllBranches;
    if (this.commitSearchQuery.trim()) this.reloadCommits(cx);
    else this.refreshMeta(cx);
    cx.notify();
  }

  toggleCommitSearch(cx) {
    this.commitSearchOpen = !this.commitSearchOpen;
    if (!this.commitSearchOpen) {
      this.clearCommitSearch(cx);
    } else {
      this.commitSearchInput.focus?.();
      cx.notify();
    }
  }

  clearCommitSearch(cx) {
    this.commitSearchQuery = "";
    this.commitSearchInput.set_value("");
    // A new reload owns the list; an older search result must not land later.
    this.reloadCommits(cx);
    cx.notify();
  }

  setCommitAction(action, cx) {
    this.commitAction = action;
    try { setShared?.("changes.commitAction", action); } catch {}
    cx.notify();
  }

  toggleMyCommitsOnly(cx) {
    this.myCommitsOnly = !this.myCommitsOnly;
    if (this.myCommitsOnly) {
      this.commitAuthorFilter = "";
      this.commitAuthorLabel = "";
    }
    this.reloadCommits(cx);
    cx.notify();
  }

  filterCommitsByAuthor(email, label, cx, repoRoot = null) {
    if (repoRoot && !sameRoot(repoRoot, this.root, this.on)) this.selectRepository(repoRoot, cx);
    this.myCommitsOnly = false;
    if (this.commitAuthorFilter === email) {
      this.commitAuthorFilter = "";
      this.commitAuthorLabel = "";
    } else {
      this.commitAuthorFilter = email;
      this.commitAuthorLabel = label || email;
    }
    this.sections.graph = true;
    this.reloadCommits(cx);
    cx.notify();
  }

  clearAuthorFilter(cx) {
    this.myCommitsOnly = false;
    this.commitAuthorFilter = "";
    this.commitAuthorLabel = "";
    this.reloadCommits(cx);
    cx.notify();
  }

  toggleRepoExpand(repoRoot, cx) {
    if (this.expandedRepos.has(repoRoot)) {
      this.expandedRepos.delete(repoRoot);
      cx.notify();
      return;
    }
    this.expandedRepos.add(repoRoot);
    this.loadRepoDetailsFor(repoRoot, cx);
    cx.notify();
  }

  loadRepoDetailsFor(repoRoot, cx, source = null) {
    const src = source ?? { root: repoRoot, on: this.on };
    const context = this.context;
    cx.spawn(async (cx) => {
      const details = await loadRepoDetails(src.root, src.on).catch(() => null);
      if (!this.current(context) || !this.expandedRepos.has(repoRoot)) return;
      if (details) this.repoDetails.set(repoRoot, { ...details, on: src.on ?? null });
      else this.repoDetails.set(repoRoot, {
        branches: { local: [], remote: [] }, remotes: [], tags: [], worktrees: [], contributors: [], stashes: [],
      });
      cx.notify();
    });
  }

  toggleStarRepo(repoRoot, cx) {
    if (this.starredRepos.has(repoRoot)) this.starredRepos.delete(repoRoot);
    else this.starredRepos.add(repoRoot);
    try { setShared?.("changes.starredRepos", [...this.starredRepos]); } catch {}
    cx.notify();
  }

  openRepoMenu(repo, _e, cx) {
    this.showMenu({ kind: "repo-item", repo }, cx);
  }

  openBranchItemMenu(repoRoot, branch, isRemote, _e, cx) {
    this.showMenu({ kind: "branch-item", repoRoot, branch, isRemote }, cx);
  }

  openTagItemMenu(repoRoot, tag, _e, cx) {
    this.showMenu({ kind: "tag-item", repoRoot, tag }, cx);
  }

  openCreateTagPrompt(repoRoot, ref, cx) {
    this.popover = { kind: "create-tag", repoRoot: repoRoot || this.root, ref };
    this.promptQuery = "";
    this.promptInput.set_value("");
    this.promptInput.focus?.();
    cx.notify();
  }

  openRenameBranchPrompt(repoRoot, oldName, cx) {
    this.popover = { kind: "rename-branch", repoRoot: repoRoot || this.root, oldName };
    this.promptQuery = oldName;
    this.promptInput.set_value(oldName);
    this.promptInput.focus?.();
    cx.notify();
  }

  // GitLens branch comparison: a changed-file inventory between two refs.
  openCompareWithRef(ref, label, cx, source = null) {
    const src = source ?? { root: this.root, on: this.on };
    if (!src.root || !ref) return;
    const gen = this.sourceGen, context = this.context;
    const head = this.branch?.name || "HEAD";
    const seq = ++this._diffRequestSeq;
    cx.spawn(async (cx) => {
      const entries = await loadRefFiles(src.root, src.on, ref, head).catch(() => null);
      if (!this.current(context) || this._diffRequestSeq !== seq || !sameSource({ root: this.root, on: this.on ?? null }, src) || this.sourceGen !== gen) return;
      if (!entries) {
        this.flash(`Could not compare with ${label}`, cx);
        return;
      }
      if (entries.length === 0) {
        this.flash(`${label} and ${head} are identical`, cx);
        cx.notify();
        return;
      }
      const title = `${head} vs ${label}`;
      const multiEntries = entries.map((entry) => ({ ...entry, root: src.root, on: src.on }));
      const first = multiEntries[0];
      this.diffTarget = { ...first, root: src.root, on: src.on, label: first.path };
      this.open = first.path;
      this.closed = false;
      this.publishCenterDiff({ ...this.diffTarget, multi: { group: "compare", title, entries: multiEntries, index: 0 } });
      cx.notify();
    });
    cx.notify();
  }

  openCompareRefPicker(cx, mode = "branch") {
    if (!this.root) return;
    const gen = this.sourceGen, context = this.context;
    this.showMenu({ kind: "compare-ref", mode, branches: this.branches, loading: true }, cx);
    cx.spawn(async (cx) => {
      const branches = await loadBranches(this.root, this.on).catch(() => ({ local: [], remote: [] }));
      if (!this.current(context) || this.sourceGen !== gen || this.popover?.kind !== "compare-ref") return;
      this.branches = branches;
      this.popover = { ...this.popover, branches, loading: false };
      cx.notify();
    });
    cx.notify();
  }
  openCompareWithWorking(commit, cx) {
    const src = { root: this.root, on: this.on };
    if (!src.root) return;
    const gen = this.sourceGen, context = this.context;
    const seq = ++this._diffRequestSeq;
    cx.spawn(async (cx) => {
      const entries = await loadCompareFiles(src.root, src.on, commit.hash).catch(() => null);
      if (!this.current(context) || this._diffRequestSeq !== seq || this.root !== src.root || this.sourceGen !== gen) return;
      if (!entries || entries.length === 0) {
        this.flash(`No differences between working tree and ${commit.shortHash || commit.hash}`, cx);
        cx.notify();
        return;
      }
      const label = `Working Tree vs ${commit.shortHash || commit.hash}`;
      const multiEntries = entries.map((entry) => ({ ...entry, root: src.root, on: src.on }));
      const first = multiEntries[0];
      this.diffTarget = { ...first, root: src.root, on: src.on, label: first.path };
      this.open = first.path;
      this.closed = false;
      this.publishCenterDiff({ ...this.diffTarget, multi: { group: "compare", title: label, entries: multiEntries, index: 0 } });
      cx.notify();
    });
    cx.notify();
  }

  checkoutBranchInRepo(repoRoot, name, isRemote, cx) {
    const source = { root: repoRoot || this.root, on: this.on };
    if (repoRoot && repoRoot !== this.root) this.selectRepository(repoRoot, cx);
    this.checkoutBranch(name, isRemote, cx, source);
  }

  mergeBranch(repoRoot, name, cx) {
    const targetRoot = repoRoot || this.root;
    this.runAction("Merge", async (_root, on) => {
      await gitWrite(targetRoot, on, ["merge", name]);
      return `Merged ${name}`;
    }, cx, { source: { root: targetRoot, on: this.on } });
  }

  renameBranch(repoRoot, oldName, newName, cx) {
    const targetRoot = repoRoot || this.root;
    this.runAction("Rename Branch", async (_root, on) => {
      await gitWrite(targetRoot, on, ["branch", "-m", oldName, newName]);
      this.repoDetails.delete(targetRoot);
      return `Renamed ${oldName} → ${newName}`;
    }, cx, { source: { root: targetRoot, on: this.on } });
  }

  createTag(repoRoot, tagName, ref, cx) {
    const targetRoot = repoRoot || this.root;
    this.runAction("Create Tag", async (_root, on) => {
      await gitWrite(targetRoot, on, ["tag", tagName, ref || "HEAD"]);
      this.repoDetails.delete(targetRoot);
      return `Created tag ${tagName}`;
    }, cx, { source: { root: targetRoot, on: this.on } });
  }

  confirmDeleteTag(repoRoot, tagName, cx) {
    const targetRoot = repoRoot || this.root;
    const targetOn = this.on ?? null;
    this.askConfirm({
      title: "Delete Tag",
      detail: `Repository: ${repoName(targetRoot)}\nDelete local tag "${tagName}"?`,
      confirmLabel: "Delete Tag",
      danger: true,
      targetLabel: `${repoName(targetRoot)} · ${targetRoot}`,
      onConfirm: (cx) => this.runAction("Delete Tag", async (_root, on) => {
        await gitWrite(targetRoot, on, ["tag", "-d", tagName]);
        this.repoDetails.delete(targetRoot);
        return `Deleted tag ${tagName}`;
      }, cx, { source: { root: targetRoot, on: targetOn } }),
    }, cx);
  }

  fetchRemote(repoRoot, remoteName, cx) {
    const targetRoot = repoRoot || this.root;
    this.runAction("Fetch", async (_root, on) => {
      await gitWrite(targetRoot, on, remoteName ? ["fetch", remoteName] : ["fetch"]);
      this.repoDetails.delete(targetRoot);
      return remoteName ? `Fetched ${remoteName}` : "Fetched from remote";
    }, cx, { source: { root: targetRoot, on: this.on } });
  }

  stashSave(repoRoot, cx) {
    const targetRoot = repoRoot || this.root;
    this.runAction("Stash", async (_root, on) => {
      await gitWrite(targetRoot, on, ["stash", "push", "--include-untracked"]);
      this.repoDetails.delete(targetRoot);
      return "Stashed changes";
    }, cx, { source: { root: targetRoot, on: this.on } });
  }

  stashApply(ref, cx, source = null) {
    const src = source ?? { root: this.root, on: this.on };
    this.runAction("Apply Stash", async (root, on) => {
      await gitWrite(root, on, ["stash", "apply", ref]);
      this.repoDetails.delete(root);
      return `Applied ${ref}`;
    }, cx, { source: src });
  }

  stashPop(ref, cx, source = null) {
    const src = source ?? { root: this.root, on: this.on };
    this.runAction("Pop Stash", async (root, on) => {
      await gitWrite(root, on, ["stash", "pop", ref]);
      this.repoDetails.delete(root);
      return `Popped ${ref}`;
    }, cx, { source: src });
  }

  confirmStashDrop(ref, cx, source = null) {
    const src = source ?? { root: this.root, on: this.on };
    this.askConfirm({
      title: "Drop Stash",
      detail: `Repository: ${repoName(src.root)}\nDrop "${ref}"? This cannot be undone.`,
      confirmLabel: "Drop Stash",
      danger: true,
      targetLabel: `${repoName(src.root)} · ${ref}`,
      onConfirm: (cx) => this.runAction("Drop Stash", async (root, on) => {
        await gitWrite(root, on, ["stash", "drop", ref]);
        this.repoDetails.delete(root);
        return `Dropped ${ref}`;
      }, cx, { source: src }),
    }, cx);
  }

  openStashMenu(repoRoot, stash, _e, cx) {
    this.showMenu({ kind: "stash-item", repoRoot, stash, source: { root: repoRoot, on: this.on } }, cx);
  }

  pushToCommit(hash, cx, source = null) {
    const src = source ? { root: source.root, on: source.on ?? null } : { root: this.root, on: this.on };
    this.runAction("Push to Commit", async (root, on, state) => {
      const upstream = state.branch?.upstream;
      let remote = null, remoteBranch = null;
      if (upstream && upstream.includes("/")) {
        remote = upstream.slice(0, upstream.indexOf("/"));
        remoteBranch = upstream.slice(upstream.indexOf("/") + 1);
      }
      if (!remote) {
        remote = await defaultRemote(root, on);
        remoteBranch = state.branch?.name;
      }
      if (!remoteBranch) throw new Error("No upstream branch to push to");
      await gitWrite(root, on, ["push", remote, `${hash}:refs/heads/${remoteBranch}`]);
      return `Pushed up to ${hash.slice(0, 7)}`;
    }, cx, { systemToast: true, source: src });
  }

  confirmRebaseOnto(label, ref, cx, source = null) {
    const src = source ? { root: source.root, on: source.on ?? null } : { root: this.root, on: this.on };
    this.askConfirm({
      title: "Rebase Current Branch",
      detail: `Repository: ${repoName(src.root)}\nRebase "${this.branch?.name || "HEAD"}" onto ${label}?`,
      confirmLabel: "Rebase",
      danger: true,
      targetLabel: `${repoName(src.root)} · ${src.root}`,
      onConfirm: (cx) => this.runAction("Rebase", (root, on) => gitWrite(root, on, ["rebase", ref]), cx, {
        successText: `Rebased onto ${label}`,
        source: src,
      }),
    }, cx);
  }

  confirmReset(commit, mode, cx, source = null) {
    const src = source ? { root: source.root, on: source.on ?? null } : { root: this.root, on: this.on ?? null };
    const expectedHead = sameSource(src, { root: this.root, on: this.on ?? null }) ? this.headOid : "";
    const expectedBranch = this.branch?.name || "";
    const expectedDetached = Boolean(this.branch?.detached);
    const titles = { soft: "Reset Soft", mixed: "Reset Mixed", hard: "Reset Hard" };
    const details = {
      soft: `Move HEAD to ${commit.shortHash} ("${commit.subject}") while keeping all changes staged?`,
      mixed: `Move HEAD to ${commit.shortHash} ("${commit.subject}") and unstage changes (keep files on disk)?`,
      hard: `Move HEAD to ${commit.shortHash} ("${commit.subject}") and DISCARD ALL uncommitted changes? This cannot be undone.`,
    };
    this.askConfirm({
      title: `${titles[mode]} to Commit`,
      detail: `Repository: ${repoName(src.root)}\n${details[mode]}`,
      confirmLabel: titles[mode],
      danger: true,
      targetLabel: `${repoName(src.root)} · ${commit.shortHash}`,
      onConfirm: (cx) => this.runAction(titles[mode], async (root, on) => {
        // The reviewed branch/HEAD must still be what Reset moves. Failing to
        // read state is a refusal, never a pass.
        if (!expectedHead) throw new Error("Repository state is still loading; review the reset again");
        const head = await gitRead(root, on, ["rev-parse", "HEAD"]).catch(() => null);
        if (head?.code !== 0 || head.stdout.trim() !== expectedHead) {
          throw new Error("HEAD changed since you confirmed; review the reset again");
        }
        const sym = await gitRead(root, on, ["symbolic-ref", "--short", "HEAD"]).catch(() => null);
        const nowDetached = sym?.code !== 0;
        if (nowDetached !== expectedDetached) {
          throw new Error("The branch state changed since you confirmed; review the reset again");
        }
        if (!expectedDetached && (nowDetached || sym.stdout.trim() !== expectedBranch)) {
          throw new Error("The branch changed since you confirmed; review the reset again");
        }
        await gitWrite(root, on, ["reset", `--${mode}`, commit.hash]);
        return `${titles[mode]} to ${commit.shortHash}`;
      }, cx, { source: src }),
    }, cx);
  }

  // A status scan with the same path/status/counts can still describe edited
  // content (one line replaced by another). Hash the open file or index entry
  // so the center diff reloads on those edits too.
  refreshDiffFingerprint(cx, source, target) {
    const key = `${sourceId(source)}|${target.kind}|${target.path}`;
    const context = this.context;
    cx.spawn(async (cx) => {
      let hash = null;
      if (target.kind === "staged") {
        const r = await gitRead(source.root, source.on, ["rev-parse", `:${target.path}`]).catch(() => null);
        hash = r?.code === 0 ? r.stdout.trim() : null;
      } else {
        const r = await gitRead(source.root, source.on, ["hash-object", "--", target.path]).catch(() => null);
        hash = r?.code === 0 ? r.stdout.trim() : null;
      }
      if (!this.current(context) || !this.diffTarget || !sameDiffTarget(this.diffTarget, target)) return;
      const previous = this._diffFingerprint;
      this._diffFingerprint = { key, hash };
      if (previous && previous.key === key && previous.hash && hash && previous.hash !== hash) {
        try { setShared?.("changes.diffRev", Date.now()); } catch {}
      }
    });
  }

  async loadDiff(target, context, token = null) {
    if (!target || !this.root) return;
    const src = { root: target.root ?? this.root, on: target.on ?? this.on };
    const doc = await loadDiffDocument(src.root, src.on, target);
    const docSig = `${sourceId(src)}|${target.kind}|${target.path}|${target.hash ?? ""}|${target.ref ?? ""}|${target.fresh ? 1 : 0}`;
    const stillCurrent = this.current(context) && (token === null || this.loadToken === token)
      && this.diffTarget && sameDiffTarget(this.diffTarget, target);
    if (stillCurrent && doc.linesAdded !== undefined && target.kind === "changes" && target.fresh && sameSource(src, { root: this.root, on: this.on ?? null })) {
      const item = this.groups.changes.find((f) => f.path === target.path);
      if (item) item.add = doc.linesAdded;
      const summary = this.files.find((f) => f.path === target.path);
      if (summary) summary.add = doc.linesAdded;
    }
    if (stillCurrent) {
      this.diffDoc = doc;
      this.diffDocVersion += 1;
      this.diffDocTarget = docSig;
      this.diffDocSig = `${docSig}#${this.diffDocVersion}`;
      this.setRows(doc.rows);
    }
  }

  setLines(lines) {
    this.setRows(diffRows(lines));
  }

  setRows(rows) {
    this.rows = rows;
    this.longest = Math.max(0, ...rows.map((row) => displayColumns(row.text)));
    const maxNum = Math.max(0, ...rows.map((row) => Math.max(row.oldNum ?? 0, row.newNum ?? 0, row.number ?? 0)));
    this.gutterChars = Math.max(3, String(maxNum).length);
  }

  publishCenterDiff(target) {
    const root = target.root ?? this.root;
    const on = target.on ?? this.on;
    const hasHead = target.hasHead ?? this.hasHead;
    const groups = target.groups ?? this.groups;
    const hasBoth =
      (target.kind === "staged" || target.kind === "changes")
      && groups.staged.some((f) => f.path === target.path)
      && groups.changes.some((f) => f.path === target.path);
    const { groups: _groups, ...sharedTarget } = target;
    try {
      setShared?.("changes.diff", {
        ...sharedTarget,
        root,
        on,
        hasBoth,
        hasHead,
        rev: Date.now(),
      });
    } catch {}
    // The diff is its own tab: ensure the main tab stack is shown (e.g. exit external preview).
    if (typeof shared === "function" && shared("external.preview")) {
      try { setShared?.("external.preview", null); } catch {}
    }
    run("layout.select", { stack: "work-mode", child: "main" });
    const open = diffTab();
    if (open) {
      run("tab.select", { id: open });
      return;
    }
    run("tab.new", { name: DIFF_TAB, mod: "changes", props: { role: "diff", tab: true } });
  }

  // VS Code's "View Changes" / "View Staged Changes": one diff surface that
  // steps through the group's files (alt-left / alt-right or the toolbar).
  viewGroupDiff(group, cx, source = null) {
    this._diffRequestSeq += 1;
    const src = source ?? this.sourceFor(this.root);
    const items = src.groups[group] ?? [];
    if (!items.length) return;
    const both = (path) => Boolean(
      src.groups.staged.some((f) => f.path === path) && src.groups.changes.some((f) => f.path === path),
    );
    const entries = items.map((f) => ({
      kind: group, path: f.path, fresh: f.fresh, binary: f.binary,
      status: f.status, add: f.add, del: f.del,
      hasBoth: (group === "staged" || group === "changes") && both(f.path),
    }));
    const first = entries[0];
    this.diffTarget = { kind: group, path: first.path, fresh: first.fresh, binary: first.binary, root: src.root, on: src.on, hasHead: src.hasHead };
    this.open = first.path;
    this.closed = false;
    this.publishCenterDiff({ ...this.diffTarget, groups: src.groups, multi: { group, entries, index: 0 } });
    cx.notify();
  }

  // GitLens opens a commit's changes with one click; its chevron expands the file list.
  openCommitDiff(commit, cx) {
    this._diffRequestSeq += 1;
    const src = { root: this.root, on: this.on };
    const cacheKey = commitCacheKey(src, commit.hash);
    const gen = this.sourceGen;
    const clickSeq = ++this._diffRequestSeq;
    const publish = (files) => {
      if (!files?.length) {
        this.flash(`Commit ${commit.shortHash || commit.hash.slice(0, 7)} has no files to show`, cx);
        return;
      }
      const entries = files.map((f) => ({
        kind: "commit", hash: commit.hash, shortHash: commit.shortHash,
        parent: f.parent ?? commit.parents?.[0] ?? null,
        path: f.path, label: f.path, status: f.status, add: f.add, del: f.del,
      }));
      this.diffTarget = {
        kind: "commit", hash: commit.hash, shortHash: commit.shortHash, parent: entries[0].parent,
        path: entries[0].path, label: entries[0].path, root: src.root, on: src.on,
      };
      this.open = entries[0].path;
      this.closed = false;
      this.publishCenterDiff({ ...this.diffTarget, multi: { group: "commit", title: commit.shortHash, entries, index: 0 } });
    };
    if (this.commitFiles.has(cacheKey) || this.commitFiles.has(commit.hash)) {
      publish(this.commitFiles.get(cacheKey) ?? this.commitFiles.get(commit.hash));
      cx.notify();
      return;
    }
    const context = this.context;
    cx.spawn(async (cx) => {
      const files = await loadCommitFiles(src.root, src.on, commit.hash).catch(() => null);
      if (!this.current(context) || this._diffRequestSeq !== clickSeq || this.root !== src.root || this.sourceGen !== gen) return;
      if (files === null) {
        this.flash(`Could not load files for ${commit.shortHash || commit.hash.slice(0, 7)}`, cx);
        return;
      }
      this.commitFiles.set(cacheKey, files);
      publish(files);
      cx.notify();
    });
    cx.notify();
  }

  openFileDiff(group, path, cx, source = null) {
    this._diffRequestSeq += 1;
    const src = source ?? this.sourceFor(this.root);
    const item = src.groups[group]?.find((f) => f.path === path);
    if (hasCenterDiff()) {
      this.diffTarget = { kind: group, path, fresh: item?.fresh ?? false, binary: item?.binary ?? false, root: src.root, on: src.on, hasHead: src.hasHead };
      this.open = path;
      this.closed = false;
      this.publishCenterDiff({ ...this.diffTarget, groups: src.groups });
      cx.notify();
      return;
    }
    if (this.diffTarget?.kind === group && this.diffTarget?.path === path
      && sameRoot(this.diffTarget?.root ?? this.root, src.root)) {
      this.closeDiff(cx);
      return;
    }
    this.diffTarget = { kind: group, path, fresh: item?.fresh ?? false, binary: item?.binary ?? false, root: src.root, on: src.on, hasHead: src.hasHead };
    this.open = path;
    this.closed = false;
    this.diffDoc = null;
    this.diffDocSig = null;
    this.setLines([]);
    this.note = null;
    const context = this.context;
    const target = this.diffTarget;
    cx.spawn(async (cx) => {
      try { await this.loadDiff(target, context); }
      catch (e) { if (this.current(context)) this.note = `Cannot preview diff: ${e}`; }
      cx.notify();
    });
    cx.notify();
  }

  openCommitFileDiff(commit, path, cx, source = null) {
    this._diffRequestSeq += 1;
    const src = source ?? this.sourceFor(this.root);
    this.diffTarget = {
      kind: "commit", hash: commit.hash, shortHash: commit.shortHash,
      parent: commit.parents?.[0] ?? null, path, label: path, root: src.root, on: src.on,
    };
    this.open = path;
    this.closed = false;
    if (hasCenterDiff()) {
      this.publishCenterDiff(this.diffTarget);
      cx.notify();
      return;
    }
    this.diffDoc = null;
    this.diffDocSig = null;
    this.setLines([]);
    this.note = null;
    const context = this.context;
    const target = this.diffTarget;
    cx.spawn(async (cx) => {
      try { await this.loadDiff(target, context); }
      catch (e) { if (this.current(context)) this.note = `Cannot load commit diff: ${e}`; }
      cx.notify();
    });
    cx.notify();
  }

  closeDiff(cx) {
    this.diffTarget = null;
    this.open = null;
    this.diffDoc = null;
    this.diffExpanded = false;
    this.closed = true;
    this.setLines([]);
    cx.notify();
  }

  ensureCommitBody(hash, cx) {
    if (!this.root || !hash) return;
    const src = { root: this.root, on: this.on };
    const key = commitCacheKey(src, hash);
    if (this.commitBodies.has(key)) return;
    const gen = this.sourceGen, context = this.context;
    this.commitBodies.set(key, null);
    cx.spawn(async (cx) => {
      const body = await loadCommitBody(src.root, src.on, hash).catch(() => null);
      if (!this.current(context) || this.root !== src.root || this.sourceGen !== gen) return;
      this.commitBodies.set(key, body ?? "");
      cx.notify();
    });
  }

  copyCommitMessage(commit, cx) {
    const src = { root: this.root, on: this.on };
    const key = commitCacheKey(src, commit.hash);
    const copy = (text) => {
      cx.write_to_clipboard(text);
      this.flash("Copied commit message", cx);
      this.closePopover(cx);
    };
    const body = this.commitBodies.get(key);
    if (typeof body === "string" && body) {
      copy(body);
      return;
    }
    cx.spawn(async (cx) => {
      const text = await loadCommitBody(src.root, src.on, commit.hash).catch(() => "");
      this.commitBodies.set(key, text);
      copy(text || commit.subject || "");
    });
  }

  // GitLens File History: revisions that touched one path, newest first.
  openFileHistory(path, cx, source = null, commit = null) {
    const src = source ?? this.sourceFor(this.root);
    const gen = this.sourceGen, context = this.context;
    const seq = ++this._fileHistorySeq;
    this.popover = { kind: "file-history", path, source: src, commit, entries: null, hasMore: false, error: "" };
    cx.spawn(async (cx) => {
      const res = await loadFileHistory(src.root, src.on, path).catch(() => null);
      if (!this.current(context) || this.sourceGen !== gen || this._fileHistorySeq !== seq
        || this.popover?.kind !== "file-history" || this.popover.path !== path) return;
      if (!res) {
        this.popover = { ...this.popover, entries: [], error: "Could not load file history" };
      } else {
        this.popover = { ...this.popover, entries: res.commits, hasMore: res.hasMore };
      }
      cx.notify();
    });
    cx.notify();
  }

  toggleCommit(hash, cx) {
    if (this.expandedCommit === hash) {
      this.expandedCommit = null;
      cx.notify();
      return;
    }
    this.expandedCommit = hash;
    this.ensureCommitBody(hash, cx);
    const src = { root: this.root, on: this.on };
    const cacheKey = commitCacheKey(src, hash);
    if (!this.commitFiles.has(cacheKey) && this.root) {
      const gen = this.sourceGen, context = this.context;
      cx.spawn(async (cx) => {
        const files = await loadCommitFiles(src.root, src.on, hash).catch(() => null);
        if (this.current(context) && sameSource({ root: this.root, on: this.on ?? null }, src) && this.sourceGen === gen) {
          if (files !== null) this.commitFiles.set(cacheKey, files);
          cx.notify();
        }
      });
    }
    cx.notify();
  }

  toggleViewMode(cx) {
    this.viewMode = this.viewMode === "tree" ? "list" : "tree";
    try { setShared?.("changes.viewMode", this.viewMode); } catch {}
    cx.notify();
  }

  // GitLens: Hide/Show Avatars, Hide/Show Merge Commits, View Files as Auto/List/Tree.
  // VS Code's Up/Down in the message box browses recent commit messages
  // (session first, then git history); Alt forces it from anywhere in the text.
  remoteCommitUrl(commit) {
    return commitWebUrl(this.remoteUrl, commit?.hash);
  }

  openUrl(url, cx) {
    if (!url) return;
    const platform = window()?.platform;
    const command = platform === "macos" ? "open" : platform === "windows" ? "explorer" : "xdg-open";
    cx.spawn(async () => {
      try { await exec(command, [url], { on: this.on }); } catch {}
    });
  }

  rememberMessage(text) {
    const message = text.trim();
    if (!message) return;
    this.sessionMessages = [message, ...this.sessionMessages.filter((m) => m !== message)].slice(0, 20);
    this.historyIndex = -1;
    this.historyDraft = "";
  }

  messageChoices() {
    const seen = new Set();
    const out = [];
    for (const message of [...this.sessionMessages, ...this.metaMessages]) {
      if (!message || seen.has(message)) continue;
      seen.add(message);
      out.push(message);
    }
    return out;
  }

  // step +1 goes older (Up), -1 newer (Down); -1 is the draft being typed.
  browseMessageHistory(step, cx) {
    const choices = this.messageChoices();
    if (!choices.length) return false;
    if (this.historyIndex === -1) this.historyDraft = this.input.value();
    let index = this.historyIndex + step;
    if (index >= choices.length) index = choices.length - 1;
    if (index < -1) index = -1;
    this.historyIndex = index;
    const value = index === -1 ? this.historyDraft : choices[index];
    this._historyValue = value;
    this.input.set_value(value);
    this.message = value;
    cx.notify();
    return true;
  }

  toggleAvatars(cx) {
    this.showAvatars = !this.showAvatars;
    try { setShared?.("changes.showAvatars", this.showAvatars); } catch {}
    cx.notify();
  }

  // VS Code's scm.alwaysShowActions: inline stage/discard buttons on hover by default.
  toggleAlwaysShowActions(cx) {
    this.alwaysShowActions = !this.alwaysShowActions;
    try { setShared?.("changes.alwaysShowActions", this.alwaysShowActions); } catch {}
    cx.notify();
  }

  setHoveredRow(key, hovered, cx) {
    if (hovered) {
      if (this.hoveredRow === key) return;
      this.hoveredRow = key;
    } else {
      if (this.hoveredRow !== key) return;
      this.hoveredRow = null;
    }
    cx.notify();
  }

  // --- Selection and keyboard navigation ---

  resetNavRows() {
    this.navRows = [];
  }

  // `rowIndex` is the direct child index of the sidebar scroller, which is what
  // ScrollHandle.scroll_to_item reveals.
  pushNavRow(descriptor, rowIndex) {
    const entry = { ...descriptor, section: this.navSection ?? "resource", rowIndex };
    this.navRows.push(entry);
    return entry;
  }

  setFocusRow(key, cx) {
    this.focusRowKey = key;
    cx.notify();
  }

  navIndex() {
    if (!this.navRows.length) return -1;
    const at = this.navRows.findIndex((row) => row.key === this.focusRowKey);
    return at;
  }

  scrollToNavRow(row) {
    if (!row || row.rowIndex < 0) return;
    const handle = row.section === "repo" ? this.repoScroll
      : row.section === "graph" ? this.graphScroll
      : this.changesScroll;
    handle?.scroll_to_item(row.rowIndex);
  }

  moveFocus(delta, cx) {
    if (!this.navRows.length) return false;
    let at = this.navIndex();
    if (at < 0) at = delta > 0 ? -1 : this.navRows.length;
    const next = Math.max(0, Math.min(this.navRows.length - 1, at + delta));
    const row = this.navRows[next];
    this.focusRowKey = row.key;
    this.scrollToNavRow(row);
    cx.notify();
    return true;
  }

  activateFocusedRow(cx) {
    const row = this.navRows[this.navIndex()];
    if (!row) return false;
    if (row.type === "file") {
      this.openFileDiff(row.group, row.path, cx, row.source);
    } else if (row.type === "group") {
      this.sections[row.groupKey] = this.sections[row.groupKey] === false;
    } else if (row.type === "dir") {
      if (this.collapsedDirs.has(row.dirKey)) this.collapsedDirs.delete(row.dirKey);
      else this.collapsedDirs.add(row.dirKey);
    } else if (row.type === "commit") {
      this.openCommitDiff(row.commit, cx);
    } else if (row.type === "repo") {
      this.selectOnlyRepository(row.root, cx);
    } else if (row.type === "commit-file") {
      this.openCommitFileDiff(row.commit, row.path, cx, row.source);
    }
    cx.notify();
    return true;
  }

  toggleFocusedSelection(cx) {
    const row = this.navRows[this.navIndex()];
    if (!row) return false;
    if (row.type === "repo") {
      this.toggleRepoVisible(row.root, cx, { keepActive: true });
      return true;
    }
    if (row.type !== "file") return false;
    const key = this.fileKey(row.item, row.group, row.source);
    if (this.selectedFiles.has(key)) this.selectedFiles.delete(key);
    else this.selectedFiles.add(key);
    this.selectionAnchor = { key, index: this.navIndex() };
    cx.notify();
    return true;
  }

  expandFocusedRow(expand, cx) {
    const row = this.navRows[this.navIndex()];
    if (!row) return false;
    if (row.type === "group") this.sections[row.groupKey] = expand;
    else if (row.type === "dir") {
      if (expand) this.collapsedDirs.delete(row.dirKey);
      else this.collapsedDirs.add(row.dirKey);
    } else if (row.type === "commit") {
      if (expand && this.expandedCommit !== row.commit.hash) this.toggleCommit(row.commit.hash, cx);
      else if (!expand && this.expandedCommit === row.commit.hash) this.toggleCommit(row.commit.hash, cx);
    } else {
      return false;
    }
    cx.notify();
    return true;
  }

  // A plain click opens the diff and clears a multi-selection; modifier clicks
  // build a VS Code resource selection without navigating.
  clickFile(group, item, source, event, cx) {
    const modifiers = event?.modifiers ?? {};
    const key = this.fileKey(item, group, source);
    if (modifiers.shift && this.selectionAnchor) {
      const from = this.navRows.findIndex((row) => row.key === this.selectionAnchor.key);
      const to = this.navRows.findIndex((row) => row.type === "file" && row.path === item.path && row.group === group && sourceId(row.source) === sourceId(source));
      if (from >= 0 && to >= 0) {
        for (let i = Math.min(from, to); i <= Math.max(from, to); i++) {
          const row = this.navRows[i];
          if (row.type === "file") this.selectedFiles.add(this.fileKey(row.item, row.group, row.source));
        }
        this.focusRowKey = this.navRows[to].key;
        cx.notify();
        return;
      }
    }
    if (modifiers.platform || modifiers.control) {
      if (this.selectedFiles.has(key)) this.selectedFiles.delete(key);
      else this.selectedFiles.add(key);
      this.selectionAnchor = { key, index: this.navIndex() };
      this.focusRowKey = key;
      cx.notify();
      return;
    }
    this.selectedFiles.clear();
    this.selectionAnchor = { key, index: this.navIndex() };
    this.focusRowKey = key;
    this.openFileDiff(group, item.path, cx, source);
  }

  clickCommitFile(commit, path, source, event, cx) {
    const modifiers = event?.modifiers ?? {};
    if (modifiers.platform || modifiers.control) return; // commit-file multi-select is handled by the diff list
    this.openCommitFileDiff(commit, path, cx, source);
  }

  toggleMergeCommits(cx) {
    this.hideMergeCommits = !this.hideMergeCommits;
    try { setShared?.("changes.hideMergeCommits", this.hideMergeCommits); } catch {}
    cx.notify();
  }

  toggleAllowNoVerify(cx) {
    this.allowNoVerify = !this.allowNoVerify;
    try { setShared?.("changes.allowNoVerify", this.allowNoVerify); } catch {}
    cx.notify();
  }

  toggleSmartCommit(cx) {
    this.smartCommit = !this.smartCommit;
    try { setShared?.("changes.smartCommit", this.smartCommit); } catch {}
    cx.notify();
  }

  setFileSort(mode, cx) {
    if (!["name", "path", "status"].includes(mode)) return;
    this.fileSort = mode;
    try { setShared?.("changes.fileSort", mode); } catch {}
    cx.notify();
  }

  cycleCommitFileLayout(cx) {
    this.commitFileLayout = this.commitFileLayout === "auto" ? "list" : this.commitFileLayout === "list" ? "tree" : "auto";
    try { setShared?.("changes.commitFileLayout", this.commitFileLayout); } catch {}
    cx.notify();
  }

  commitFileTree(hash, files) {
    const mode = this.commitFileLayout === "auto" ? (files.length > 5 ? "tree" : "list") : this.commitFileLayout;
    return mode === "tree";
  }

  compareWorkingTree(cx) {
    if (!this.root || !this.hasHead) return;
    this.openCompareWithWorking({ hash: "HEAD", shortHash: "HEAD" }, cx);
  }

  toggleFilter(cx) {
    this.filterOpen = !this.filterOpen;
    if (!this.filterOpen) {
      this.filterQuery = "";
      this.filterInput.set_value("");
    } else {
      this.filterInput.focus?.();
    }
    cx.notify();
  }

  // --- Popovers & Confirmation ---

  showMenu(popover, cx) {
    this.popover = { ...popover, menuIndex: -1 };
    this.menuItems = [];
    this.handle?.focus?.();
    cx.notify();
  }

  closePopover(cx) {
    this.popover = null;
    this.menuItems = [];
    cx.notify();
  }

  movePopoverSelection(delta, cx) {
    const items = this.menuItems ?? [];
    if (!items.length) return false;
    const length = items.length;
    let index = Number.isInteger(this.popover?.menuIndex) ? this.popover.menuIndex : (delta > 0 ? -1 : 0);
    for (let step = 0; step < length; step++) {
      index = (index + delta + length) % length;
      if (!items[index]?.disabled) {
        this.popover = { ...this.popover, menuIndex: index };
        this.handle?.focus?.();
        cx.notify();
        return true;
      }
    }
    return false;
  }

  activatePopoverItem(cx) {
    const index = this.popover?.menuIndex;
    const item = Number.isInteger(index) ? this.menuItems?.[index] : null;
    if (!item || item.disabled) return false;
    item.onClick?.(null, cx);
    return true;
  }

  openBranchPopover(cx) {
    if (this.popover?.kind === "branch") { this.closePopover(cx); return; }
    this.popover = { kind: "branch" };
    this.branchQuery = "";
    this.branchInput.set_value("");
    this.branchesLoading = true;
    this.branchInput.focus?.();
    const root = this.root, on = this.on, context = this.context;
    cx.spawn(async (cx) => {
      try {
        const branches = await loadBranches(root, on);
        if (this.current(context)) this.branches = branches;
      } finally {
        if (this.current(context)) {
          this.branchesLoading = false;
          cx.notify();
        }
      }
    });
    cx.notify();
  }

  openFileMenu(group, item, _e, cx, source = null) {
    const src = source ?? this.sourceFor(this.root);
    this.showMenu({ kind: "file", group, item, items: this.selectionFor(group, item, src), source: src }, cx);
  }

  openGroupMenu(group, items, _e, cx, source = null) {
    const src = source ?? this.sourceFor(this.root);
    this.showMenu({ kind: "group", group, items: [...items], source: src }, cx);
  }

  revealLabel() {
    const platform = window()?.platform;
    return platform === "macos" ? "Reveal in Finder" : platform === "windows" ? "Reveal in File Explorer" : "Open Containing Folder";
  }

  // Opens a changed file, or its folder, in the system's file manager/editor.
  openInSystem(path, cx, { reveal = false, source = null } = {}) {
    const src = source ?? this.sourceFor(this.root);
    if (!src.root) return;
    const full = `${src.root.replace(/[\\/]+$/, "")}/${path.replace(/^[\\/]+/, "")}`;
    const platform = window()?.platform;
    const command = platform === "macos" ? "open" : platform === "windows" ? "explorer" : "xdg-open";
    const args = platform === "macos"
      ? (reveal ? ["-R", full] : [full])
      : platform === "windows"
        ? (reveal ? [`/select,${full}`] : [full])
        : [reveal ? full.replace(/[\\/][^\\/]*$/, "") : full];
    this.flash(`${reveal ? "Revealing" : "Opening"} ${path}`, cx);
    cx.spawn(async (cx) => {
      try {
        const res = await exec(command, args, { on: src.on });
        if (res.code !== 0) this.flash(`Could not ${reveal ? "reveal" : "open"} ${path}: ${(res.stderr || "").trim() || "command failed"}`, cx);
      } catch (e) {
        this.flash(`Could not ${reveal ? "reveal" : "open"} ${path}: ${e?.message ?? e}`, cx);
      }
    });
  }

  openCommitMenu(commit, _e, cx) {
    this.showMenu({ kind: "commit-item", commit, source: { root: this.root, on: this.on } }, cx);
  }

  openCommitFileMenu(commit, file, _e, cx, source = null) {
    this.showMenu({ kind: "commit-file", commit, file, source: source ?? this.sourceFor(this.root) }, cx);
  }

  commitBody(hash) {
    return this.commitBodies.get(commitCacheKey({ root: this.root, on: this.on }, hash));
  }

  commitFilesFor(hash) {
    return this.commitFiles.get(commitCacheKey({ root: this.root, on: this.on }, hash))
      ?? this.commitFiles.get(hash);
  }

  openHunkMenu(hunkIndex, mode, cx) {
    this.showMenu({ kind: "hunk", hunkIndex, mode }, cx);
  }

  openBranchFromCommitPrompt(commit, cx) {
    this.popover = { kind: "branch-from-commit", commit };
    this.promptQuery = "";
    this.promptInput.set_value("");
    this.promptInput.focus?.();
    cx.notify();
  }

  askConfirm({ title, detail, confirmLabel = "Confirm", danger = true, targetLabel = "", choices = null, onConfirm = null }, cx) {
    this.popover = null;
    this.confirmState = { title, detail, confirmLabel, danger, targetLabel, choices, onConfirm };
    this.handle?.focus?.();
    cx.notify();
  }

  acceptConfirm(cx) {
    const c = this.confirmState;
    this.confirmState = null;
    cx.notify();
    if (!c) return;
    if (Array.isArray(c.choices) && c.choices.length) c.choices[0].onSelect?.(cx);
    else c.onConfirm?.(cx);
  }

  chooseConfirm(index, cx) {
    const choice = this.confirmState?.choices?.[index];
    this.confirmState = null;
    cx.notify();
    choice?.onSelect?.(cx);
  }

  // --- Unified Git Action Runner ---

  // One write per repository at a time. The source (machine + root) and the
  // branch it intends to touch are frozen at submit; selecting another
  // repository while Git runs cannot redirect the result or its refresh.
  runAction(label, fn, cx, { successText = "", systemToast = false, reloadMeta = true, source = null, branch: branchState = null } = {}) {
    const src = source ? { root: source.root, on: source.on ?? null } : { root: this.root, on: this.on ?? null };
    if (!src.root || !this.context) return;
    const id = sourceId(src);
    if (this.busySources.has(id)) {
      this.flash(`${label}: ${repoName(src.root)} is already running ${this.busySources.get(id)}`, cx);
      return;
    }
    const context = this.context;
    const branch = branchState ? { ...branchState } : { ...this.branch };
    const startedActive = sameSource(src, { root: this.root, on: this.on ?? null });
    this.busySources.set(id, label);
    if (startedActive) {
      this.busy = true;
      this.busyLabel = label;
      this._busyOwner = id;
    }
    this.note = null;
    this.popover = null;
    cx.notify();

    cx.spawn(async (cx) => {
      let failed = null;
      try {
        const res = await fn(src.root, src.on, { branch, context });
        if (this.context === context) {
          const msg = typeof res === "string" && res ? res : successText;
          if (msg) {
            if (sameSource({ root: this.root, on: this.on ?? null }, src)) this.flash(msg, cx);
            else this.flash(`${msg} · ${repoName(src.root)}`, cx);
            if (systemToast && typeof notify === "function") notify({ title: "Source Control", body: msg, level: "success", timeout: 3000 });
          }
        }
      } catch (e) {
        failed = e;
        const text = `${label} failed: ${e?.message ?? e}`;
        if (this.context === context && sameSource({ root: this.root, on: this.on ?? null }, src)) this.note = text;
        else if (this.context === context) this.flash(`${text} · ${repoName(src.root)}`, cx);
      } finally {
        this.busySources.delete(id);
        if (startedActive && this._busyOwner === id) {
          this.busy = false;
          this._busyOwner = null;
          if (sameSource({ root: this.root, on: this.on ?? null }, src)) this.busyLabel = "";
        }
        invalidateScan(src.root, src.on);
        if (this.expandedRepos.has(src.root)) this.loadRepoDetailsFor(src.root, cx, src);
        if (!this.context || this.context !== context) {
          cx.notify();
          return;
        }
        if (sameSource({ root: this.root, on: this.on ?? null }, src)) {
          context.metaDirty = reloadMeta;
          if (reloadMeta) context.resetCommitPages = true;
          // A metadata query from before this write would otherwise race the
          // fresh branch/operation state and could put the old value back.
          context.metaGen = (context.metaGen ?? 0) + 1;
          context.metaLoading = false;
          context.metaLoadingRoot = null;
          if (!failed && hasCenterDiff()) {
            try {
              const rev = Date.now();
              this._lastRev = rev;
              setShared?.("changes.rev", rev);
            } catch {}
          }
          this.refresh(cx, true);
        } else {
          this.repoSnapshots.delete(src.root);
          this.refreshVisibleRepos(cx);
          this.refreshRepositories(cx, context);
        }
        cx.notify();
      }
    });
  }

  // --- Stage / Unstage / Discard / Hunk Actions ---

  fileKey(item, group, source) {
    return `${sourceId(source)}|${group}|${item.path}`;
  }

  // Inline/context actions apply to the whole file selection when the clicked
  // row is part of a multi-selection, exactly like VS Code's resource tree.
  selectionFor(group, item, source) {
    const key = this.fileKey(item, group, source);
    if (this.selectedFiles.size > 1 && this.selectedFiles.has(key)) {
      const out = [];
      for (const candidate of source.groups?.[group] ?? []) {
        if (this.selectedFiles.has(this.fileKey(candidate, group, source))) out.push(candidate);
      }
      if (out.length > 1) return out;
    }
    return [item];
  }

  stagePaths(paths, cx, source = null) {
    if (!paths?.length) return;
    const src = source ?? this.sourceFor(this.root);
    const args = literalArgs(["add", "-A", "--", ...paths]);
    this.runAction("Stage", (root, on) => gitWrite(root, on, args), cx, { reloadMeta: false, source: src });
  }

  stageAll(cx, source = null) {
    const src = source ?? this.sourceFor(this.root);
    this.runAction("Stage All", (root, on) => gitWrite(root, on, ["add", "-A"]), cx, { reloadMeta: false, source: src });
  }

  stageAllMerge(cx, source = null) {
    const src = source ?? this.sourceFor(this.root);
    this.stagePaths(src.groups.merge.map((f) => f.path), cx, src);
  }

  unstagePaths(paths, cx, source = null) {
    if (!paths?.length) return;
    const src = source ?? this.sourceFor(this.root);
    const hasHead = src.hasHead;
    const fn = (root, on) =>
      gitWrite(root, on, literalArgs(hasHead ? ["reset", "HEAD", "--", ...paths] : ["rm", "--cached", "-f", "--", ...paths]));
    this.runAction("Unstage", fn, cx, { reloadMeta: false, source: src });
  }

  unstageAll(cx, source = null) {
    const src = source ?? this.sourceFor(this.root);
    const hasHead = src.hasHead;
    const fn = (root, on) =>
      gitWrite(root, on, hasHead ? ["reset", "HEAD"] : ["rm", "--cached", "-r", "-f", "."]);
    this.runAction("Unstage All", fn, cx, { reloadMeta: false, source: src });
  }

  confirmDiscardItems(items, cx, label = null, source = null) {
    if (!items?.length) return;
    const src = source ?? this.sourceFor(this.root);
    // Freeze the exact paths and repository. The modal can stay open through a
    // selection change; the write must still land in the repository it named.
    const frozen = items.map((item) => ({ ...item }));
    const untracked = frozen.filter((i) => i.fresh);
    const where = repoName(src.root);
    const desc = label
      ? `Discard all uncommitted changes in ${label} (${frozen.length} file${frozen.length === 1 ? "" : "s"})?`
      : frozen.length === 1
        ? `Discard changes to "${frozen[0].path}"?${frozen[0].fresh ? " This untracked file will be permanently deleted." : ""}`
        : `Discard changes to ${frozen.length} files?${untracked.length ? ` ${untracked.length} untracked file${untracked.length === 1 ? "" : "s"} will be deleted.` : ""}`;
    this.askConfirm({
      title: "Discard Changes",
      detail: `Repository: ${where}\n${desc} This cannot be undone.`,
      confirmLabel: "Discard",
      danger: true,
      targetLabel: `${where} · ${src.root}`,
      onConfirm: (cx) => this.discardItems(frozen, cx, src),
    }, cx);
  }

  confirmDiscardAll(cx, source = null) {
    const src = source ?? this.sourceFor(this.root);
    this.confirmDiscardItems(src.groups.changes, cx, "all working tree files", src);
  }

  confirmDiscardUntracked(cx, source = null) {
    const src = source ?? this.sourceFor(this.root);
    this.confirmDiscardItems(src.groups.changes.filter((f) => f.fresh), cx, "all untracked files", src);
  }

  discardItems(items, cx, source = null) {
    const src = source ?? this.sourceFor(this.root);
    const tracked = items.filter((i) => !i.fresh).map((i) => i.path);
    const untracked = items.filter((i) => i.fresh).map((i) => i.path);
    const fn = async (root, on) => {
      if (tracked.length) await gitWrite(root, on, literalArgs(["checkout", "--", ...tracked]));
      if (untracked.length) await gitWrite(root, on, literalArgs(["clean", "-fd", "--", ...untracked]));
    };
    this.runAction("Discard", fn, cx, { reloadMeta: false, source: src });
  }

  hunkPatch(hunkIndex, expectedKind) {
    const target = this.diffTarget;
    if (!target || target.kind !== expectedKind) return null;
    const doc = this.diffDoc, sig = this.diffDocSig;
    if (!doc || (doc.omitted ?? 0) > 0) return null;
    const base = `${sourceId({ root: target.root ?? this.root, on: target.on ?? this.on })}|${target.kind}|${target.path}|${target.hash ?? ""}|${target.ref ?? ""}|${target.fresh ? 1 : 0}`;
    if (this.diffDocTarget && this.diffDocTarget !== base) return null;
    const patch = buildHunkPatch(doc.headerLines, doc.hunks?.[hunkIndex]);
    if (!patch) return null;
    // Refuse a patch whose header describes another path: `git apply` would
    // otherwise be free to write a different file than the one on screen.
    if (!patchTouchesPath(doc.headerLines, target.path)) return null;
    return { patch, sig, target: { ...target } };
  }

  stageHunk(hunkIndex, cx) {
    const hunk = this.hunkPatch(hunkIndex, "changes");
    if (!hunk) return;
    this.runAction("Stage Hunk", (root, on) => gitApplyPatch(root, on, ["apply", "--cached", "-p1", "-"], hunk.patch), cx, {
      reloadMeta: false,
      source: { root: hunk.target.root ?? this.root, on: hunk.target.on ?? this.on },
    });
  }

  unstageHunk(hunkIndex, cx) {
    const hunk = this.hunkPatch(hunkIndex, "staged");
    if (!hunk) return;
    this.runAction("Unstage Hunk", (root, on) => gitApplyPatch(root, on, ["apply", "--cached", "-p1", "-R", "-"], hunk.patch), cx, {
      reloadMeta: false,
      source: { root: hunk.target.root ?? this.root, on: hunk.target.on ?? this.on },
    });
  }

  confirmRevertHunk(hunkIndex, cx) {
    const hunk = this.hunkPatch(hunkIndex, "changes");
    if (!hunk) return;
    const hunkSource = { root: hunk.target.root ?? this.root, on: hunk.target.on ?? this.on ?? null };
    this.askConfirm({
      title: "Revert Hunk",
      detail: `Repository: ${repoName(hunk.target.root)}\nRevert this hunk in "${hunk.target.path}"? This cannot be undone.`,
      confirmLabel: "Revert Hunk",
      danger: true,
      targetLabel: `${repoName(hunk.target.root)} · ${hunk.target.path}`,
      onConfirm: (cx) => this.runAction("Revert Hunk", (root, on) => gitApplyPatch(root, on, ["apply", "-p1", "-R", "-"], hunk.patch), cx, {
        reloadMeta: false,
        source: hunkSource,
      }),
    }, cx);
  }

  ignorePath(relPath, cx, source = null) {
    const src = source ?? this.sourceFor(this.root);
    const fn = async (root, on) => {
      const added = await addToGitignore(root, on, relPath);
      return added ? `Added ${relPath} to .gitignore` : `${relPath} is already in .gitignore`;
    };
    this.runAction("Ignore", fn, cx, { reloadMeta: false, source: src });
  }

  // VS Code's Merge Changes row actions: take one side, or mark resolved.
  // During a rebase Git's "ours" is the branch being rebased onto, so Current
  // and Incoming map to the opposite index sides there.
  acceptConflict(side, path, cx, source = null) {
    const src = source ?? this.sourceFor(this.root);
    const label = side === "both" ? "Mark Resolved" : side === "current" ? "Accept Current Change" : "Accept Incoming Change";
    this.askConfirm({
      title: label,
      detail: side === "both"
        ? `Repository: ${repoName(src.root)}\nMark "${path}" resolved? Both sides must already be present and the conflict markers removed.`
        : `Repository: ${repoName(src.root)}\nReplace the whole file "${path}" with the ${side} side and mark it resolved? Edits made in the working copy outside the conflict markers will be lost.`,
      confirmLabel: label,
      danger: side !== "both",
      targetLabel: `${repoName(src.root)} · ${path}`,
      onConfirm: (cx) => this.applyConflict(side, path, cx, src),
    }, cx);
  }

  // VS Code's Merge Changes row actions: take one side, or mark resolved.
  // During a rebase Git's "ours" is the branch being rebased onto, so Current
  // and Incoming map to the opposite index sides there.
  applyConflict(side, path, cx, source = null) {
    const src = source ?? this.sourceFor(this.root);
    const swapped = sameSource({ root: this.root, on: this.on ?? null }, src) && this.opState === "rebase";
    const current = side === "current";
    const flag = current !== swapped ? "--ours" : "--theirs";
    const label = side === "both" ? "Mark Resolved" : current ? "Accept Current Change" : "Accept Incoming Change";
    this.runAction(label, async (root, on) => {
      if (side === "both") {
        const text = await readTextFile(`${root}/${path}`, { on }).catch(() => null);
        if (text === null || /^(<{7}|={7}|>{7})/m.test(text)) {
          throw new Error("Remove the conflict markers before accepting both sides");
        }
        await gitWrite(root, on, literalArgs(["add", "--", path]));
        return `Marked ${path} resolved`;
      }
      await gitWrite(root, on, literalArgs(["checkout", flag, "--", path]));
      await gitWrite(root, on, literalArgs(["add", "--", path]));
      return `${label.replace("Accept ", "Accepted ")} in ${path}`;
    }, cx, { reloadMeta: false, source: src });
  }

  // --- Commit / Amend / Undo / Primary Action ---

  toggleAmend(cx) {
    this.popover = null;
    if (!this.hasHead || this.opState || this.groups.merge.length > 0) {
      this.flash("Finish the current operation before amending", cx);
      return;
    }
    if (this.amend) {
      this.amend = false;
      cx.notify();
      return;
    }
    this.amend = true;
    if (!this.message.trim() && this.root) {
      const root = this.root, on = this.on, context = this.context, gen = this.sourceGen;
      cx.spawn(async (cx) => {
        const r = await gitRead(root, on, ["log", "-1", "--format=%B"]).catch(() => null);
        if (this.current(context) && this.sourceGen === gen && this.amend
          && sameSource({ root: this.root, on: this.on ?? null }, { root, on }) && r?.code === 0 && !this.message.trim()) {
          const prev = r.stdout.trimEnd();
          this.message = prev;
          this.input.set_value(prev);
          cx.notify();
        }
      });
    }
    cx.notify();
  }

  // VS Code's smart commit default is off (`git.enableSmartCommit` false): when
  // nothing is staged, ask before staging the whole working tree instead of
  // silently committing unrelated files.
  offerSmartStage(src, msg, post, noVerify, cx) {
    const doCommit = (cx) => this.commit(cx, { mode: "all", post, noVerify, message: msg, source: src });
    this.askConfirm({
      title: "Stage All Changes?",
      detail: `There are no staged changes. Stage all changes in ${repoName(src.root)} and commit them?`,
      confirmLabel: "Stage All & Commit",
      targetLabel: `${repoName(src.root)} · ${src.root}`,
      danger: false,
      choices: [
        { label: "Yes", onSelect: doCommit },
        { label: "Always", onSelect: (cx) => {
          this.smartCommit = true;
          try { setShared?.("changes.smartCommit", true); } catch {}
          doCommit(cx);
        } },
        { label: "Never", onSelect: (cx) => {
          this.smartCommit = false;
          try { setShared?.("changes.smartCommit", false); } catch {}
          cx.notify();
        } },
      ],
      onConfirm: doCommit,
    }, cx);
  }

  commit(cx, { mode = "smart", noVerify = false, signoff = false, post = null, message = null, source = null } = {}) {
    const resolved = source ? this.resolveSource(source) : null;
    const src = resolved
      ? { root: resolved.root, on: resolved.on ?? null }
      : { root: this.root, on: this.on ?? null };
    if (!src.root) return;
    const active = sameSource(src, { root: this.root, on: this.on ?? null });
    const groups = active ? this.groups : (resolved?.groups ?? { merge: [], staged: [], changes: [] });
    const other = active ? null : this.extraComposer(source);
    const branch = active
      ? this.branch
      : { name: resolved?.branch || "", upstream: resolved?.upstream ?? null, ahead: resolved?.ahead ?? 0, behind: resolved?.behind ?? 0 };
    const msg = (message ?? (active ? this.message : other?.message ?? this.drafts.get(sourceId(src))?.message ?? "")).trim();
    if (this.busySources.has(sourceId(src))) {
      this.flash("This repository is already running a Git action", cx);
      return;
    }
    if (!msg && mode !== "empty") {
      this.flash("Enter a commit message", cx);
      return;
    }
    const opState = active ? this.opState : null;
    if (opState === "merge" && groups.merge.length > 0) {
      this.flash("Resolve all merge conflicts before committing", cx);
      return;
    }
    const hasStaged = groups.staged.length > 0;
    const hasChanges = groups.changes.length > 0;
    const isAmend = active && (mode === "amend" || (mode === "smart" && this.amend));
    if (mode === "staged" && !hasStaged) {
      this.flash("There are no staged changes to commit", cx);
      return;
    }
    if (mode === "smart" && !isAmend && !hasStaged && hasChanges && !this.smartCommit) {
      this.offerSmartStage(src, msg, post, noVerify, cx);
      return;
    }
    const stageAllFirst = mode === "all" || (mode === "smart" && !hasStaged && !isAmend && this.smartCommit);
    const context = this.context, gen = this.sourceGen, draftId = sourceId(src);
    const submitted = msg;

    this.runAction("Commit", async (root, on, state) => {
      if (stageAllFirst) await gitWrite(root, on, ["add", "-A"]);
      const args = ["commit"];
      if (isAmend) args.push("--amend");
      if (noVerify) args.push("--no-verify");
      if (signoff) args.push("--signoff");
      if (!submitted) args.push("--allow-empty-message");
      args.push("-m", submitted);
      await gitWrite(root, on, args);

      // Clear the submitted draft only in the repository it was submitted from,
      // and only if nobody typed something newer while Git ran.
      const isCurrent = this.context === context && this.sourceGen === gen && sameSource({ root: this.root, on: this.on ?? null }, src);
      if (isCurrent && active && this.message.trim() === submitted) {
        this.rememberMessage(submitted);
        this.message = "";
        this.input.set_value("");
        this.amend = false;
        this.historyIndex = -1;
      } else if (!active) {
        if (other && other.message.trim() === submitted) {
          other.message = "";
          other.input.set_value("");
        }
      }
      // The submitted draft is cleared in its own source even if the user
      // activated another repository while Git was committing.
      const draft = this.drafts.get(draftId);
      if (!draft || typeof draft.message !== "string" || draft.message.trim() === submitted) this.drafts.delete(draftId);
      // The user may have activated this source while Git ran; clear its active
      // box as well, not only the secondary composer captured at submit.
      if (sameSource({ root: this.root, on: this.on ?? null }, src) && this.message.trim() === submitted) {
        this.message = "";
        this.input.set_value("");
        this.amend = false;
      }
      if (active) this.rememberMessage(submitted);
      if (active) this.flash(isAmend ? "Amended last commit" : "Committed changes", cx);

      if (post) {
        try {
          if (post === "push") await this._pushImpl(root, on, { branch: state.branch });
          else await this._syncImpl(root, on, { branch: state.branch });
          return post === "push" ? "Committed and pushed" : "Committed and synced";
        } catch (e) {
          const text = `Committed; ${post === "push" ? "push" : "sync"} failed: ${e?.message ?? e}`;
          if (active) this.note = text;
          return text;
        }
      }
      return isAmend ? "Amended last commit" : "Committed changes";
    }, cx, { systemToast: Boolean(post), source: src, branch });
  }

  undoLastCommit(cx) {
    if (!this.root || !this.hasHead) return;
    const src = { root: this.root, on: this.on };
    const context = this.context;
    const perform = (parents, isRoot, oldHead, parentHead, reviewedRef, cx) => {
      this.runAction("Undo Commit", async (root, on, state) => {
        if (!oldHead || !reviewedRef) throw new Error("Repository state is still loading; review Undo again");
        const sym = await gitRead(root, on, ["symbolic-ref", "-q", "HEAD"]).catch(() => null);
        const nowRef = sym?.code === 0 && sym.stdout.trim() ? sym.stdout.trim() : "HEAD";
        // A detached review must not suddenly move a branch that happens to
        // point at the same OID. A named branch is updated by its full ref, so
        // switching branches cannot redirect the undo; Git's expected-old-OID
        // form still makes a concurrent commit refuse atomically.
        if (reviewedRef === "HEAD" && nowRef !== "HEAD") {
          throw new Error("A branch is checked out since Undo was opened; review it again");
        }
        const msgRes = await gitRead(root, on, ["log", "-1", "--format=%B", reviewedRef]).catch(() => null);
        // For a detached review, --no-deref makes Git write (or refuse) HEAD
        // itself atomically; if another client attaches HEAD to a branch in
        // between, the expected OID no longer matches and the branch is safe.
        const noDeref = reviewedRef === "HEAD" ? ["--no-deref"] : [];
        if (isRoot) {
          await gitWrite(root, on, ["update-ref", ...noDeref, "-d", reviewedRef, oldHead]);
        } else {
          if (!parentHead) throw new Error("Could not find the parent commit; review Undo again");
          await gitWrite(root, on, ["update-ref", ...noDeref, reviewedRef, parentHead, oldHead]);
        }
        const reviewedIsCurrent = reviewedRef === "HEAD" || this.branch?.name === reviewedRef.replace(/^refs\/heads\//, "");
        if (reviewedIsCurrent && this.current(context) && sameRoot(this.root, root, src.on) && (src.on ?? null) === (this.on ?? null) && !this.message.trim() && msgRes?.code === 0) {
          const prev = msgRes.stdout.trimEnd();
          this.message = prev;
          this.input.set_value(prev);
        }
        return isRoot ? "Undid the first commit (changes kept staged)" : "Undid last commit (changes kept staged)";
      }, cx, { source: src });
    };
    cx.spawn(async (cx) => {
      const r = await gitRead(src.root, src.on, ["rev-list", "--parents", "-n", "1", "HEAD"]).catch(() => null);
      const fields = r?.code === 0 && r.stdout.trim() ? r.stdout.trim().split(/\s+/) : null;
      const oldHead = fields?.[0] ?? "";
      const known = fields ? fields.slice(1) : null;
      const parents = known ?? [];
      const isRoot = known !== null && known.length === 0;
      const sym = await gitRead(src.root, src.on, ["symbolic-ref", "-q", "HEAD"]).catch(() => null);
      const reviewedRef = sym?.code === 0 && sym.stdout.trim() ? sym.stdout.trim() : "HEAD";
      if (reviewedRef === "HEAD") {
        // A detached root commit cannot be undone by deleting HEAD without
        // destroying the repository's HEAD file; a detached non-root needs a
        // different review. Keep the safe, branch-only workflow.
        this.flash("Undo Last Commit needs a checked-out branch; create one first", cx);
        return;
      }
      if (parents.length > 1) {
        this.askConfirm({
          title: "Undo Merge Commit",
          detail: `Repository: ${repoName(src.root)}\nUndo the merge commit at HEAD? This moves HEAD back to its first parent and keeps the changes staged.`,
          confirmLabel: "Undo Merge Commit",
          danger: true,
          targetLabel: `${repoName(src.root)} · ${src.root}`,
          onConfirm: (cx) => perform(parents, false, oldHead, parents[0] ?? "", reviewedRef, cx),
        }, cx);
        return;
      }
      perform(parents, isRoot, oldHead, parents[0] ?? "", reviewedRef, cx);
    });
  }

  runPrimaryAction(action, cx) {
    if (!action.enabled) return;
    if (action.mode === "publish") return this.publishBranch(cx);
    if (action.mode === "sync") return this.sync(cx);
    if (action.mode.startsWith("continue-")) return this.continueOp(cx);
    if (action.mode === "commit-amend") return this.commit(cx, { mode: "amend" });
    if (action.mode === "commit-staged") return this.commit(cx, { mode: "staged", post: action.post ?? null });
    return this.commit(cx, { mode: "smart", post: action.post ?? null });
  }

  // --- Remote Sync (Fetch / Pull / Push / Publish / Sync) ---

  async _pushImpl(root, on, { force = false, branch = this.branch } = {}) {
    if (!branch?.upstream && branch?.name && !branch?.detached) {
      const remote = await defaultRemote(root, on);
      await gitWrite(root, on, ["push", "-u", remote, branch.name]);
      return `Published ${branch.name} to ${remote}`;
    }
    const args = ["push"];
    if (force) args.push("--force-with-lease");
    await gitWrite(root, on, args);
    return force ? "Force pushed (with lease)" : "Pushed to remote";
  }

  async _syncImpl(root, on, { branch = this.branch } = {}) {
    if (!branch?.upstream) return this._pushImpl(root, on, { branch });
    await gitWrite(root, on, ["pull", "--no-rebase"]);
    await gitWrite(root, on, ["push"]);
    return "Synced with remote";
  }

  fetch(cx, { prune = false } = {}) {
    this.runAction("Fetch", (root, on) => gitWrite(root, on, prune ? ["fetch", "--prune"] : ["fetch"]), cx, {
      successText: prune ? "Fetched (pruned)" : "Fetched from remote",
    });
  }

  pull(cx, { rebase = false } = {}) {
    this.runAction("Pull", (root, on) => gitWrite(root, on, rebase ? ["pull", "--rebase"] : ["pull"]), cx, {
      successText: rebase ? "Pulled with rebase" : "Pulled from remote",
      systemToast: true,
    });
  }

  push(cx, { force = false } = {}) {
    this.runAction("Push", (root, on, state) => this._pushImpl(root, on, { force, branch: state.branch }), cx, { systemToast: true });
  }

  confirmForcePush(cx) {
    const src = { root: this.root, on: this.on ?? null };
    const branch = { ...this.branch };
    const expectedHead = this.headOid;
    const expectedDetached = Boolean(branch.detached);
    this.askConfirm({
      title: "Force Push (With Lease)",
      detail: `Repository: ${repoName(src.root)}\nForce push "${branch.name || "HEAD"}" using --force-with-lease? This rewrites remote history if you amended or rebased.`,
      confirmLabel: "Force Push",
      danger: true,
      targetLabel: `${repoName(src.root)} · ${branch.upstream || branch.name || "HEAD"}`,
      onConfirm: (cx) => this.runAction("Force Push", async (root, on, state) => {
        if (!expectedHead || expectedDetached || !state.branch?.name) {
          throw new Error("Review the branch again; a checked-out branch is required for Force Push");
        }
        const head = await gitRead(root, on, ["rev-parse", "HEAD"]).catch(() => null);
        if (head?.code !== 0 || head.stdout.trim() !== expectedHead) {
          throw new Error("HEAD changed since you confirmed; review the force push again");
        }
        const cur = await gitRead(root, on, ["symbolic-ref", "--short", "HEAD"]).catch(() => null);
        if (cur?.code !== 0 || cur.stdout.trim() !== state.branch.name) {
          throw new Error("The branch changed since you confirmed; review the force push again");
        }
        return this._pushImpl(root, on, { force: true, branch: state.branch });
      }, cx, {
        systemToast: true,
        source: src,
        branch,
      }),
    }, cx);
  }

  publishBranch(cx) {
    this.runAction("Publish Branch", async (root, on, state) => {
      const remote = await defaultRemote(root, on);
      const name = state.branch?.name;
      if (!name) throw new Error("No active branch to publish");
      await gitWrite(root, on, ["push", "-u", remote, name]);
      return `Published ${name} to ${remote}`;
    }, cx, { systemToast: true });
  }

  sync(cx) {
    this.runAction("Sync", (root, on, state) => this._syncImpl(root, on, { branch: state.branch }), cx, { systemToast: true });
  }

  // --- Branch & Merge/Rebase Operations ---

  // Switching to a remote branch never force-recreates a local branch: an
  // existing local branch is checked out as-is, and a missing one is created
  // with `-b` + a tracking upstream. Resetting a divergent local branch is a
  // separate, explicit operation.
  checkoutBranch(name, isRemote, cx, source = null) {
    const src = source ? { root: source.root, on: source.on ?? null } : { root: this.root, on: this.on };
    if (!name || name.startsWith("-")) {
      this.note = "Invalid branch name";
      cx.notify();
      return;
    }
    this.runAction("Checkout", async (root, on) => {
      if (isRemote) {
        const slash = name.indexOf("/");
        const localName = slash >= 0 ? name.slice(slash + 1) : name;
        if (!localName || localName.startsWith("-")) throw new Error(`Cannot derive a local branch name from ${name}`);
        const local = await gitRead(root, on, ["show-ref", "--verify", "--quiet", `refs/heads/${localName}`]);
        if (local.code === 0) {
          await gitWrite(root, on, ["checkout", localName]);
          return `Switched to existing local branch ${localName}`;
        }
        const valid = await gitRead(root, on, ["check-ref-format", "--branch", localName]);
        if (valid.code !== 0) throw new Error(`"${localName}" is not a valid branch name`);
        await gitWrite(root, on, ["checkout", "-b", localName, "--track", name]);
        return `Switched to new branch ${localName} tracking ${name}`;
      }
      const valid = await gitRead(root, on, ["check-ref-format", "--branch", name]);
      if (valid.code !== 0) throw new Error(`"${name}" is not a valid branch name`);
      await gitWrite(root, on, ["checkout", name]);
      return `Switched to ${name}`;
    }, cx, { source: src });
  }

  createBranch(name, startPoint, cx) {
    this.runAction("Create Branch", async (root, on) => {
      const args = ["checkout", "-b", name];
      if (startPoint) args.push(startPoint);
      await gitWrite(root, on, args);
      return `Created branch ${name}`;
    }, cx);
  }

  confirmDeleteBranch(name, cx, source = null) {
    const src = source ? { root: source.root, on: source.on ?? null } : { root: this.root, on: this.on };
    this.askConfirm({
      title: "Delete Branch",
      detail: `Repository: ${repoName(src.root)}\nDelete local branch "${name}"?`,
      confirmLabel: "Delete",
      danger: true,
      targetLabel: `${repoName(src.root)} · ${name}`,
      onConfirm: (cx) => this.runAction("Delete Branch", async (root, on) => {
        await gitWrite(root, on, ["branch", "-d", name]);
        return `Deleted branch ${name}`;
      }, cx, { source: src }),
    }, cx);
  }

  continueOp(cx) {
    const op = this.opState;
    if (!op) return;
    if (op === "merge" && this.groups.merge.length > 0) {
      this.note = "Resolve all merge conflicts before continuing";
      cx.notify();
      return;
    }
    this.runAction(`Continue ${op}`, async (root, on) => {
      if (op === "rebase") await gitWrite(root, on, ["-c", "core.editor=true", "rebase", "--continue"]);
      else if (op === "cherry-pick") await gitWrite(root, on, ["-c", "core.editor=true", "cherry-pick", "--continue"]);
      else if (op === "revert") await gitWrite(root, on, ["-c", "core.editor=true", "revert", "--continue"]);
      else await gitWrite(root, on, ["-c", "core.editor=true", "merge", "--continue"]);
      return `Completed ${op}`;
    }, cx);
  }

  confirmAbortOp(cx) {
    const op = this.opState;
    if (!op) return;
    const src = { root: this.root, on: this.on };
    this.askConfirm({
      title: `Abort ${op}`,
      detail: `Repository: ${repoName(src.root)}\nAbort the in-progress ${op} and restore the branch to its previous state?`,
      confirmLabel: `Abort ${op}`,
      danger: true,
      targetLabel: `${repoName(src.root)} · ${src.root}`,
      onConfirm: (cx) => this.runAction(`Abort ${op}`, (root, on) => gitWrite(root, on, [op, "--abort"]), cx, {
        successText: `Aborted ${op}`,
        source: src,
      }),
    }, cx);
  }

  // --- Commit History Actions ---

  cherryPick(hash, cx, { mainline = null, source = null } = {}) {
    const src = source ? { root: source.root, on: source.on ?? null } : { root: this.root, on: this.on };
    const args = ["cherry-pick"];
    if (mainline) args.push("-m", String(mainline));
    args.push(hash);
    this.runAction("Cherry-Pick", (root, on) => gitWrite(root, on, args), cx, {
      successText: `Cherry-picked ${hash.slice(0, 7)}`,
      source: src,
    });
  }

  revertCommit(hash, cx, { mainline = null, source = null } = {}) {
    const src = source ? { root: source.root, on: source.on ?? null } : { root: this.root, on: this.on };
    const args = ["revert", "--no-edit"];
    if (mainline) args.push("-m", String(mainline));
    args.push(hash);
    this.runAction("Revert Commit", (root, on) => gitWrite(root, on, args), cx, {
      successText: `Reverted ${hash.slice(0, 7)}`,
      source: src,
    });
  }

  confirmCheckoutCommit(commit, cx, source = null) {
    const src = source ? { root: source.root, on: source.on ?? null } : { root: this.root, on: this.on };
    this.askConfirm({
      title: "Switch to Commit (Detached HEAD)",
      detail: `Repository: ${repoName(src.root)}\nCheck out commit ${commit.shortHash} ("${commit.subject}") in detached HEAD mode?`,
      confirmLabel: "Switch",
      danger: false,
      targetLabel: `${repoName(src.root)} · ${commit.shortHash}`,
      onConfirm: (cx) => this.runAction("Checkout Commit", (root, on) => gitWrite(root, on, ["checkout", "--detach", commit.hash]), cx, {
        successText: `Checked out ${commit.shortHash} (detached)`,
        source: src,
      }),
    }, cx);
  }

  confirmResetSoft(commit, cx, source = null) {
    const src = source ? { root: source.root, on: source.on ?? null } : { root: this.root, on: this.on };
    this.askConfirm({
      title: "Reset Soft to Commit",
      detail: `Repository: ${repoName(src.root)}\nMove HEAD back to ${commit.shortHash} ("${commit.subject}") while keeping all changes staged?`,
      confirmLabel: "Reset Soft",
      danger: true,
      targetLabel: `${repoName(src.root)} · ${commit.shortHash}`,
      onConfirm: (cx) => this.runAction("Reset Soft", (root, on) => gitWrite(root, on, ["reset", "--soft", commit.hash]), cx, {
        successText: `Reset soft to ${commit.shortHash}`,
        source: src,
      }),
    }, cx);
  }

  // --- Render ---

  renderHeader(t, bare) {
    return h_flex()
      .h(bare ? 34 : 38)
      .flex_none()
      .px(10)
      .gap(6)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().text_size(13).font_semibold().text_color(t.foreground).child("Source Control"))
      .when(Boolean(this.root), (e) =>
        e
          .child(iconBtn("scm-filter-toggle", "search", this.filterOpen ? t.accent : t.muted, t, (_ev, cx) => this.toggleFilter(cx), { size: 13, box: 22, bg: this.filterOpen ? t.selected : null, label: "Filter Files" }))
          .child(iconBtn("scm-view-mode", this.viewMode === "tree" ? "list" : "list-tree", t.muted, t, (_ev, cx) => this.toggleViewMode(cx), { size: 13, box: 22, label: this.viewMode === "tree" ? "View as List" : "View as Tree" }))
          .child(iconBtn("scm-refresh", "refresh", t.muted, t, (_ev, cx) => {
            if (this.root) this.refreshRepository(this.root, cx);
          }, { size: 13, box: 22, label: "Refresh" }))
          .child(iconBtn("scm-more-btn", "ellipsis", t.muted, t, (_ev, cx) => {
            if (this.popover?.kind === "more") { this.popover = null; cx.notify(); }
            else this.showMenu({ kind: "more" }, cx);
          }, { size: 13, box: 22, bg: this.popover?.kind === "more" ? t.selected : null, label: "More Actions" })),
      );
  }

  primaryActionForSource(source = null) {
    const src = this.resolveSource(source);
    const active = sameSource(src, { root: this.root, on: this.on ?? null });
    const groups = src.groups ?? this.groups;
    const branch = active
      ? this.branch
      : { name: src.branch || "", upstream: src.upstream ?? null, ahead: src.ahead ?? 0, behind: src.behind ?? 0 };
    const composer = active ? null : this.extraComposer(src);
    const message = active ? this.message : composer?.message ?? this.drafts.get(sourceId(src))?.message ?? "";
    return primaryAction({
      branch,
      hasHead: active ? this.hasHead : src.hasHead,
      stagedCount: groups.staged.length,
      changesCount: groups.changes.length,
      mergeCount: groups.merge.length,
      opState: active ? this.opState : null,
      amend: active ? this.amend : false,
      message,
      busy: active ? this.busy : this.sourceBusy(src),
      loading: active ? this.loading : Boolean(src.loading),
      commitAction: this.commitAction,
    });
  }

  runPrimaryActionFor(action, source, cx) {
    const src = this.resolveSource(source);
    if (!action?.enabled) return;
    const active = sameRoot(src.root, this.root, src.on ?? null) && (src.on ?? null) === (this.on ?? null);
    if (action.mode === "publish") return this.publishBranchFor(src, cx);
    if (action.mode === "sync") return this.syncFor(src, cx);
    if (action.mode.startsWith("continue-")) return active ? this.continueOp(cx) : null;
    if (action.mode === "commit-amend") return this.commit(cx, { mode: "amend", source: src });
    if (action.mode === "commit-staged") return this.commit(cx, { mode: "staged", post: action.post ?? null, source: src });
    return this.commit(cx, { mode: "smart", post: action.post ?? null, source: src });
  }

  publishBranchFor(src, cx) {
    const branch = sameSource(src, { root: this.root, on: this.on ?? null })
      ? this.branch
      : { name: src.branch || "", upstream: src.upstream ?? null, ahead: src.ahead ?? 0, behind: src.behind ?? 0 };
    this.runAction("Publish Branch", async (root, on, state) => {
      const remote = await defaultRemote(root, on);
      const name = state.branch?.name;
      if (!name) throw new Error("No branch to publish");
      await gitWrite(root, on, ["push", "-u", remote, name]);
      return `Published ${name} to ${remote}`;
    }, cx, { systemToast: true, source: src, branch });
  }

  syncFor(src, cx) {
    const branch = sameSource(src, { root: this.root, on: this.on ?? null })
      ? this.branch
      : { name: src.branch || "", upstream: src.upstream ?? null, ahead: src.ahead ?? 0, behind: src.behind ?? 0 };
    this.runAction("Sync", (root, on, state) => this._syncImpl(root, on, { branch: state.branch }), cx, {
      systemToast: true,
      source: src,
      branch,
    });
  }

  renderComposer(t, source = null) {
    if (!this.root) return null;
    const src = source ?? this.sourceFor(this.root);
    const active = sameSource(src, { root: this.root, on: this.on ?? null });
    const composer = active ? null : this.extraComposer(src);
    // A secondary composer is created by refreshVisibleRepos, never in render.
    if (!active && !composer) return null;
    const message = active ? this.message : composer.message;
    const input = active ? this.input : composer.input;
    const groups = src.groups ?? this.groups;
    const branch = active
      ? this.branch
      : { name: src.branch || "", upstream: src.upstream ?? null, ahead: src.ahead ?? 0, behind: src.behind ?? 0 };
    const opState = active ? this.opState : null;
    const amend = active ? this.amend : false;
    const busy = active ? this.busy : this.busySources.has(sourceId(src));
    const busyLabel = active ? this.busyLabel : this.busySources.get(sourceId(src)) ?? "";
    const action = primaryAction({
      branch,
      hasHead: active ? this.hasHead : src.hasHead,
      stagedCount: groups.staged.length,
      changesCount: groups.changes.length,
      mergeCount: groups.merge.length,
      opState,
      amend,
      message,
      busy,
      loading: active ? this.loading : Boolean(src.loading),
      commitAction: this.commitAction,
    });
    const firstLineLen = message.split("\n")[0]?.length ?? 0;
    const composerId = active ? "commit-message" : `commit-message-${src.root}`;

    return v_flex()
      .id(active ? "scm-composer-active" : `scm-composer-${src.root}`)
      .flex_none()
      .ml(14)
      .pl(8)
      .pr(6)
      .py(4)
      .gap(6)
      .border_l(1)
      .border_color(t.border)
      .when(active && Boolean(opState), (e) =>
        e.child(
          h_flex()
            .px(8)
            .py(5)
            .gap(6)
            .items_center()
            .rounded(6)
            .bg(t.blocked + "20")
            .border_1()
            .border_color(t.blocked + "60")
            .child(div().flex_1().min_w(0).truncate().text_size(11).font_semibold().text_color(t.blocked).child(`${opState.toUpperCase()} IN PROGRESS`))
            .child(
              div()
                .id("scm-op-abort-btn")
                .px(6)
                .py(2)
                .rounded(4)
                .bg(t.raised)
                .text_size(10.5)
                .text_color(t.ansi1)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_ev, cx) => this.confirmAbortOp(cx))
                .child("Abort"),
            )
            .child(
              div()
                .id("scm-op-continue-btn")
                .px(6)
                .py(2)
                .rounded(4)
                .bg(groups.merge.length > 0 ? t.raised : t.solid)
                .text_size(10.5)
                .text_color(groups.merge.length > 0 ? t.dim : t.solid_foreground)
                .when(groups.merge.length === 0, (e) => e.cursor_pointer().hover((s) => s.opacity(0.88)))
                .on_click((_ev, cx) => this.continueOp(cx))
                .child("Continue"),
            ),
        ),
      )
      .when(active && amend, (e) =>
        e.child(
          h_flex()
            .px(7)
            .py(3)
            .gap(6)
            .items_center()
            .rounded(5)
            .bg(t.accent + "1a")
            .child(div().flex_1().text_size(11).text_color(t.accent).child("Amending last commit"))
            .child(
              div()
                .id("scm-amend-exit")
                .text_size(11)
                .text_color(t.muted)
                .cursor_pointer()
                .hover((s) => s.text_color(t.foreground))
                .on_click((_ev, cx) => { this.amend = false; cx.notify(); })
                .child("×"),
            ),
        ),
      )
      .child(
        div()
          .id(composerId)
          .w_full()
          .px(10)
          .py(6)
          .rounded(4)
          .bg(t.surface)
          .border_1()
          .border_color(this.typing ? t.accent : t.border)
          .cursor_text()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_key_down((e, cx) => {
            if (e.keystroke === "cmd-enter" || e.keystroke === "ctrl-enter") {
              cx.stop_propagation();
              this.runPrimaryActionFor(action, src, cx);
            } else if (e.key === "escape" && !this.popover && !this.confirmState && input.value()) {
              cx.stop_propagation();
              input.set_value("");
              if (active) this.message = "";
              else composer.message = "";
              cx.notify();
            } else if (active && !this.popover && !this.confirmState && (e.keystroke === "alt-up" || (e.key === "up" && this.input.selected_range?.()?.start === 0))) {
              if (this.browseMessageHistory(1, cx)) cx.stop_propagation();
            } else if (active && !this.popover && !this.confirmState && (e.keystroke === "alt-down" || (e.key === "down" && this.input.selected_range?.()?.end === this.input.value().length))) {
              if (this.browseMessageHistory(-1, cx)) cx.stop_propagation();
            }
          })
          .child(div().w_full().text_size(12).text_color(t.foreground).child(Textarea.new(input).w_full()))
          .when(firstLineLen > 50, (e) =>
            e.child(
              div()
                .pt(2)
                .text_right()
                .text_size(10)
                .text_color(firstLineLen > 72 ? t.blocked : t.dim)
                .child(`${firstLineLen} chars`),
            ),
          ),
      )
      .child(
        h_flex()
          .h(30)
          .w_full()
          .gap(0)
          .child(
            h_flex()
              .id(active ? "commit" : `commit-${src.root}`)
              .flex_1()
              .h_full()
              .px(10)
              .gap(6)
              .items_center()
              .justify_center()
              .rounded_l(4)
              .bg(action.enabled ? t.solid : t.raised)
              .text_color(action.enabled ? t.solid_foreground : t.dim)
              .text_size(12)
              .font_medium()
              .when(action.enabled, (e) => e.cursor_pointer().hover((s) => s.opacity(0.9)))
              .on_click((_e, cx) => this.runPrimaryActionFor(action, src, cx))
              .child(icon(action.icon, 12, action.enabled ? t.solid_foreground : t.dim))
              .child(busy ? `${busyLabel || "Working"}…` : action.label)
              .when(!busy && Boolean(action.sublabel), (e) =>
                e.child(div().text_size(10.5).opacity(0.8).child(action.sublabel)),
              ),
          )
          .child(
            h_flex()
              .id(active ? "commit-menu-btn" : `commit-menu-btn-${src.root}`)
              .w(28)
              .h_full()
              .items_center()
              .justify_center()
              .rounded_r(4)
              .bg(action.enabled ? t.solid : t.raised)
              .border_l(1)
              .border_color(action.enabled ? t.solid_foreground + "55" : t.border)
              .cursor_pointer()
              .hover((s) => s.opacity(0.88))
              .on_click((_e, cx) => {
                const open = this.popover?.kind === "commit" && this.popover.sourceId === sourceId(src);
                if (open) { this.popover = null; cx.notify(); }
                else this.showMenu({ kind: "commit", source: src, sourceId: sourceId(src) }, cx);
              })
              .child(icon("chevron-down", 12, action.enabled ? t.solid_foreground : t.muted)),
          ),
      );
  }

  persistSectionWeights() {
    try { setShared?.("changes.sectionWeights", { ...this.sectionWeights, customRepo: this.customRepoWeight }); } catch {}
  }

  resetPaneWeights(cx) {
    this.sectionWeights = { repositories: 0.24, changes: 0.42, graph: 0.34 };
    this.customRepoWeight = false;
    this.paneDrag = null;
    this.persistSectionWeights();
    cx.notify();
  }

  startPaneDrag(upper, lower, panes, y, cx) {
    const collapsedPx = panes.filter((p) => !p.open).reduce((sum, p) => sum + (p.headerHeight ?? 28), 0);
    const openPanes = panes.filter((p) => p.open);
    const sashPx = Math.max(0, openPanes.length - 1) * 4;
    const totalAvail = Math.max(160, (this.panesHeight || 600) - collapsedPx - sashPx);

    const touchesRepo = upper === "repositories" || lower === "repositories";
    const repoPane = openPanes.find((p) => p.id === "repositories");
    let flexAvail = totalAvail;
    if (touchesRepo && repoPane?.autoFitPx) {
      // Snapshot the current auto-fit pixel height into a weight so dragging
      // starts smoothly with no jump.
      const repoW = Math.max(0.1, Math.min(0.6, repoPane.autoFitPx / totalAvail));
      const others = openPanes.filter((p) => p.id !== "repositories");
      const otherSum = others.reduce((s, p) => s + (this.sectionWeights[p.id] ?? 0.33), 0) || 1;
      const nextWeights = { ...this.sectionWeights, repositories: repoW };
      for (const p of others) {
        nextWeights[p.id] = ((this.sectionWeights[p.id] ?? 0.33) / otherSum) * (1 - repoW);
      }
      this.sectionWeights = nextWeights;
      this.customRepoWeight = true;
    } else if (!touchesRepo && repoPane?.autoFitPx) {
      flexAvail = Math.max(160, totalAvail - repoPane.autoFitPx);
    }

    const flexPanes = openPanes.filter((p) => p.id !== "repositories" || !p.autoFitPx || touchesRepo);
    const totalWeight = flexPanes.reduce((s, p) => s + (this.sectionWeights[p.id] ?? 0.33), 0) || 1;
    this.paneDrag = {
      upper,
      lower,
      startY: y,
      startUpper: this.sectionWeights[upper] ?? 0.33,
      startLower: this.sectionWeights[lower] ?? 0.33,
      totalWeight,
      availPx: flexAvail,
    };
    cx.notify();
  }

  updatePaneDrag(y, cx) {
    const drag = this.paneDrag;
    if (!drag) return;
    const dy = y - drag.startY;
    const dw = (dy / Math.max(120, drag.availPx)) * drag.totalWeight;
    const sum = drag.startUpper + drag.startLower;
    const minW = Math.min(sum * 0.45, (72 / Math.max(120, drag.availPx)) * drag.totalWeight);
    const nextUpper = Math.max(minW, Math.min(sum - minW, drag.startUpper + dw));
    const nextLower = sum - nextUpper;
    this.sectionWeights = {
      ...this.sectionWeights,
      [drag.upper]: nextUpper,
      [drag.lower]: nextLower,
    };
    cx.notify();
  }

  finishPaneDrag(cx) {
    if (!this.paneDrag) return;
    this.paneDrag = null;
    this.persistSectionWeights();
    cx.notify();
  }

  renderSplitPanes(t, repoRows, resourceRows, graphRows, centerDiff) {
    const panes = [];
    if (repoRows && repoRows.length > 0) {
      const open = this.sections.repositories !== false;
      const body = repoRows.slice(1);
      let autoFitPx = null;
      if (open && !this.customRepoWeight && body.length > 0) {
        const raw = 28 + body.length * 28 + 6;
        const cap = this.panesHeight > 0 ? Math.max(84, Math.floor(this.panesHeight * 0.28)) : 146;
        if (raw <= cap) autoFitPx = raw;
      }
      panes.push({
        id: "repositories",
        scrollId: "changes-repos-list",
        scroll: this.repoScroll,
        open,
        header: repoRows[0],
        headerHeight: 28,
        body,
        autoFitPx,
      });
    }

    const changesHasHeader = Boolean(this.root && resourceRows.length > 0);
    const changesOpen = !changesHasHeader || this.sections.changesView !== false;
    const changesBody = changesHasHeader ? resourceRows.slice(1) : resourceRows;
    if (this.limited && changesOpen) {
      changesBody.push(div().px(10).py(4).text_size(10.5).text_color(t.dim).child("Showing the first 1,000 changed files"));
    }
    panes.push({
      id: "changes",
      scrollId: "changes-list",
      scroll: this.changesScroll,
      open: changesOpen,
      header: changesHasHeader ? resourceRows[0] : null,
      headerHeight: 28,
      body: changesBody,
      autoFitPx: null,
    });

    if (graphRows && graphRows.length > 0) {
      panes.push({
        id: "graph",
        scrollId: "changes-commits-list",
        scroll: this.graphScroll,
        open: this.sections.graph !== false,
        header: graphRows[0],
        headerHeight: 30,
        body: graphRows.slice(1),
        autoFitPx: null,
      });
    }

    const openCount = panes.filter((p) => p.open).length;
    const flexPanes = openCount === 1
      ? panes.filter((p) => p.open)
      : panes.filter((p) => p.open && !p.autoFitPx);
    const flexWeightSum = flexPanes.reduce((sum, p) => sum + (this.sectionWeights[p.id] ?? 0.33), 0) || 1;
    const children = [];
    let lastOpenId = null;

    for (let i = 0; i < panes.length; i++) {
      const pane = panes[i];
      const hasAbove = i > 0;
      const canResize = hasAbove && pane.open && lastOpenId !== null;

      if (canResize) {
        const upperId = lastOpenId;
        const lowerId = pane.id;
        const activeDrag = this.paneDrag?.upper === upperId && this.paneDrag?.lower === lowerId;
        children.push(
          div()
            .id(`scm-sash-${upperId}-${lowerId}`)
            .h(4)
            .flex_none()
            .cursor_row_resize()
            .flex()
            .items_center()
            .when(activeDrag, (e) => e.bg(t.accent + "44"))
            .hover((s) => s.bg(t.accent + "33"))
            .on_mouse_down("left", (e, cx) => {
              cx.stop_propagation();
              if (e.click_count === 2) {
                this.resetPaneWeights(cx);
                return;
              }
              this.startPaneDrag(upperId, lowerId, panes, e.position?.y ?? 0, cx);
            })
            .child(div().w_full().h(1).bg(activeDrag ? t.accent : t.border)),
        );
      }

      const needsTopBorder = hasAbove && !canResize;
      if (!pane.open) {
        children.push(
          v_flex()
            .id(`scm-pane-${pane.id}`)
            .flex_none()
            .when(needsTopBorder, (e) => e.border_t(1).border_color(t.border))
            .when(Boolean(pane.header), (e) => e.child(pane.header)),
        );
        continue;
      }

      let paneBox = v_flex()
        .id(`scm-pane-${pane.id}`)
        .min_h(openCount > 1 ? 64 : 0)
        .overflow_hidden()
        .when(needsTopBorder, (e) => e.border_t(1).border_color(t.border));

      if (openCount === 1 || (flexPanes.length === 1 && !pane.autoFitPx)) {
        paneBox = paneBox.flex_1();
      } else if (pane.autoFitPx) {
        paneBox = paneBox.flex_none().h(pane.autoFitPx);
      } else {
        // Scale flex-grow so the active flex panes always sum to 100 (>= 1.0):
        // in CSS/Taffy flexbox, a total flex-grow < 1 leaves unused blank space
        // below the last pane (e.g. under a collapsed Commits header).
        const normalized = ((this.sectionWeights[pane.id] ?? 0.33) / flexWeightSum) * 100;
        paneBox = paneBox.flex_grow(normalized).flex_shrink_1().flex_basis(0);
      }

      paneBox = paneBox
        .when(Boolean(pane.header), (e) => e.child(pane.header))
        .child(
          div()
            .flex_1()
            .min_h(0)
            .relative()
            .overflow_hidden()
            .child(
              v_flex()
                .id(pane.scrollId)
                .absolute()
                .inset_0()
                .overflow_y_scroll()
                .pb(6)
                .when(Boolean(pane.scroll), (e) => e.track_scroll(pane.scroll))
                .children(pane.body),
            )
            .child(Scrollbar.vertical(pane.scrollId).viewport_from_layout().absolute().inset_0()),
        );

      children.push(paneBox);
      lastOpenId = pane.id;
    }

    return v_flex()
      .id("changes-panes")
      .flex_1()
      .min_h(80)
      .overflow_hidden()
      .when(!centerDiff, (e) => e.border_b(1).border_color(t.border))
      .on_size_change((size, cx) => {
        const h = Math.round(size?.height ?? 0);
        if (h > 0 && Math.abs(h - this.panesHeight) >= 2) {
          this.panesHeight = h;
          cx.notify();
        }
      })
      .on_window_mouse_move((e, cx) => {
        if (!this.paneDrag) return;
        if (e.pressed_button !== "left") {
          this.finishPaneDrag(cx);
          return;
        }
        this.updatePaneDrag(e.position?.y ?? this.paneDrag.startY, cx);
      })
      .on_window_mouse_up("left", (_e, cx) => {
        if (this.paneDrag) this.finishPaneDrag(cx);
      })
      .children(children);
  }

  render(cx) {
    if (this._diffView) return this._diffView.render(cx);

    const rev = typeof shared === "function" ? (shared("changes.rev") ?? 0) : 0;
    if (rev !== this._lastRev) {
      this._lastRev = rev;
      if (this.root) invalidateScan(this.root, this.on);
      this.refresh(cx, true);
    } else if (key() !== this.context?.key) {
      this.refresh(cx);
    } else {
      this.refreshIfDue(cx);
    }

    const t = theme();
    const size = settings().font_size;
    const bare = props()?.bare === true;
    const centerDiff = hasCenterDiff();
    this.resetNavRows();
    this.navSection = "repo";
    const repoRows = renderRepositoriesSection(this, t);
    this.navSection = "resource";
    const resourceRows = renderResourceGroups(this, t);
    this.navSection = "graph";
    const graphRows = renderGraphSection(this, t);
    this.navSection = null;
    // Each pane pins its header above its own scroller, so body child indices
    // inside that scroller are shifted down by 1 when a header is present.
    const pinnedOffset = {
      repo: repoRows?.length ? 1 : 0,
      resource: (this.root && resourceRows.length) ? 1 : 0,
      graph: graphRows?.length ? 1 : 0,
    };
    for (const row of this.navRows) row.rowIndex -= pinnedOffset[row.section] ?? 0;
    const popover = renderPopover(this, t);
    const confirmModal = renderConfirmModal(this, t);

    // If the focused row disappeared (filter, refresh, collapse), fall back to
    // the nearest row so keyboard navigation never becomes a dead end.
    if (this.focusRowKey && this.navRows.length && !this.navRows.some((row) => row.key === this.focusRowKey)) {
      this.focusRowKey = null;
    }

    return v_flex()
      .id("changes")
      .size_full()
      .min_h(0)
      .relative()
      .overflow_hidden()
      .text_color(t.foreground)
      .text_size(13)
      .when(!bare, (el) => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .track_focus(this.handle)
      .on_mouse_down("left", (_e, cx) => {
        // Clicking empty panel space gives the tree the keyboard without
        // stealing focus from an input that stopped propagation itself.
        this.handle.focus();
        cx.notify();
      })
      .on_key_down((e, cx) => {
        const typing = this.typing || this.confirmState;
        if (e.key === "escape") {
          if (this.confirmState) { this.confirmState = null; cx.stop_propagation(); cx.notify(); return; }
          if (this.popover) { this.popover = null; cx.stop_propagation(); cx.notify(); return; }
          if (this.filterOpen) { this.toggleFilter(cx); cx.stop_propagation(); return; }
          if (this.typing) { this.typing = false; this.handle.focus(); cx.stop_propagation(); cx.notify(); return; }
        }
        if (e.key === "enter" && this.confirmState) {
          cx.stop_propagation();
          this.acceptConfirm(cx);
          return;
        }
        if (this.popover && (e.key === "down" || e.key === "up")) {
          if (this.movePopoverSelection(e.key === "down" ? 1 : -1, cx)) cx.stop_propagation();
          return;
        }
        if (this.popover && e.key === "enter") {
          if (this.activatePopoverItem(cx)) cx.stop_propagation();
          return;
        }
        if (typing) return;
        if (e.keystroke === "cmd-enter" || e.keystroke === "ctrl-enter") {
          const action = primaryAction({
            branch: this.branch, hasHead: this.hasHead,
            stagedCount: this.groups.staged.length, changesCount: this.groups.changes.length,
            mergeCount: this.groups.merge.length, opState: this.opState, amend: this.amend,
            message: this.message, busy: this.busy, loading: this.loading, commitAction: this.commitAction,
          });
          cx.stop_propagation();
          this.runPrimaryAction(action, cx);
          return;
        }
        if (e.key === "down") { if (this.moveFocus(1, cx)) cx.stop_propagation(); }
        else if (e.key === "up") { if (this.moveFocus(-1, cx)) cx.stop_propagation(); }
        else if (e.key === "home" && this.navRows.length) { this.focusRowKey = this.navRows[0].key; this.scrollToNavRow(this.navRows[0]); cx.stop_propagation(); cx.notify(); }
        else if (e.key === "end" && this.navRows.length) { const last = this.navRows[this.navRows.length - 1]; this.focusRowKey = last.key; this.scrollToNavRow(last); cx.stop_propagation(); cx.notify(); }
        else if (e.key === "enter") { if (this.activateFocusedRow(cx)) cx.stop_propagation(); }
        else if (e.key === "space" || e.key === " ") { if (this.toggleFocusedSelection(cx)) cx.stop_propagation(); }
        else if (e.key === "right") { if (this.expandFocusedRow(true, cx)) cx.stop_propagation(); }
        else if (e.key === "left") { if (this.expandFocusedRow(false, cx)) cx.stop_propagation(); }
      })
      .child(this.renderHeader(t, bare))
      .when((centerDiff || !this.diffExpanded) && this.filterOpen, (el) =>
        el.child(
          h_flex()
            .flex_none()
            .px(8)
            .py(5)
            .gap(6)
            .items_center()
            .border_b(1)
            .border_color(t.border)
            .child(
              h_flex()
                .id("scm-filter-box")
                .flex_1()
                .h(26)
                .px(8)
                .gap(6)
                .items_center()
                .rounded(6)
                .bg(t.surface)
                .border_1()
                .border_color(t.border)
                .cursor_text()
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .child(icon("search", 11, t.dim))
                .child(Input.new(this.filterInput).h_full().text_size(12).text_color(t.foreground)),
            )
            .child(iconBtn("scm-filter-close", "x", t.muted, t, (_ev, cx) => this.toggleFilter(cx), { size: 11, box: 20 })),
        ),
      )
      .when(Boolean(this.note), (el) =>
        el.child(
          h_flex()
            .flex_none()
            .px(10)
            .py(6)
            .gap(6)
            .items_center()
            .bg(t.ansi1 + "1a")
            .border_b(1)
            .border_color(t.ansi1 + "40")
            .child(div().flex_1().min_w(0).text_size(11).text_color(t.ansi1).child(this.note))
            .child(iconBtn("scm-note-close", "x", t.ansi1, t, (_ev, cx) => { this.note = null; cx.notify(); }, { size: 11, box: 18 })),
        ),
      )
      .when(Boolean(this.statusNote) && !this.note, (el) =>
        el.child(
          div()
            .flex_none()
            .px(10)
            .py(4)
            .bg(t.ansi2 + "18")
            .border_b(1)
            .border_color(t.ansi2 + "35")
            .text_size(11)
            .text_color(t.ansi2)
            .child(this.statusNote),
        ),
      )
      .when(centerDiff || !this.diffExpanded, (el) =>
        el.child(this.renderSplitPanes(t, repoRows, resourceRows, graphRows, centerDiff)),
      )
      .when(!centerDiff, (el) => el.child(renderDiffPane(this, t, size, rowHeight, charWidth)))
      .when(Boolean(popover), (el) => el.child(popover))
      .when(Boolean(confirmModal), (el) => el.child(confirmModal));
  }
}
