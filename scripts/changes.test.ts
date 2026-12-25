import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import * as scm from "../defaults/mods/changes/scm.js";
import { layoutGraph, graphSegments } from "../defaults/mods/changes/graph.js";

const mainSource = await readFile(new URL("../defaults/mods/changes/main.js", import.meta.url), "utf8");
const gitSource = await readFile(new URL("../defaults/mods/changes/git.js", import.meta.url), "utf8");
const diffViewSource = await readFile(new URL("../defaults/mods/changes/diff-view.js", import.meta.url), "utf8");
const filesSource = await readFile(new URL("../defaults/mods/files/main.js", import.meta.url), "utf8");

test("Changes keeps tab indentation, to the next 4-column stop", () => {
  const rows = scm.diffRows(["@@ -1,2 +1,2 @@", "-\tif x {", "+\t\tif x {", " a\tb", "+    spaces"]);
  expect(rows.map((r: { text: string }) => r.text)).toEqual(["@@ -1,2 +1,2 @@", "    if x {", "        if x {", "a   b", "    spaces"]);
});

test("parsePorcelainStatus separates merge conflicts, staged changes, working tree changes, and renames", () => {
  const stdout = [
    "M  staged-only.ts",
    " M unstaged-only.ts",
    "MM both.ts",
    "A  added.ts",
    "?? untracked.txt",
    "UU conflict.rs",
    "AA both-added.rs",
    "DD both-deleted.rs",
    "DU deleted-by-us.rs",
    "UD deleted-by-them.rs",
    "AU added-by-us.rs",
    "UA added-by-them.rs",
    " D deleted.js",
    "R  newname.ts",
    "oldname.ts",
  ].join("\0") + "\0";
  const stagedStats = {
    "staged-only.ts": { add: 4, del: 1, binary: false },
    "both.ts": { add: 2, del: 0, binary: false },
    "added.ts": { add: 10, del: 0, binary: false },
  };
  const unstagedStats = {
    "unstaged-only.ts": { add: 3, del: 2, binary: false },
    "both.ts": { add: 1, del: 1, binary: false },
    "deleted.js": { add: 0, del: 8, binary: false },
  };
  const res = scm.parsePorcelainStatus(stdout, stagedStats, unstagedStats);

  expect(res.merge.map((f) => f.path)).toEqual([
    "conflict.rs", "both-added.rs", "both-deleted.rs", "deleted-by-us.rs", "deleted-by-them.rs", "added-by-us.rs", "added-by-them.rs",
  ]);
  expect(res.merge.every((f) => f.status === "C" && f.conflict)).toBe(true);
  expect(res.staged.map((f) => [f.path, f.status, f.origPath])).toEqual([
    ["staged-only.ts", "M", undefined],
    ["both.ts", "M", undefined],
    ["added.ts", "A", undefined],
    ["newname.ts", "R", "oldname.ts"],
  ]);
  expect(res.changes.map((f) => [f.path, f.status, f.fresh, f.add, f.del])).toEqual([
    ["unstaged-only.ts", "M", false, 3, 2],
    ["both.ts", "M", false, 1, 1],
    ["untracked.txt", "U", true, 0, 0],
    ["deleted.js", "D", false, 0, 8],
  ]);
  expect(res.files.find((f) => f.path === "both.ts")).toMatchObject({ staged: true, unstaged: true, add: 3, del: 1 });
});

test("buildTree compacts single-child folders and flattenTree respects collapse state", () => {
  const items = [
    { path: "defaults/mods/changes/main.js", status: "M" },
    { path: "defaults/mods/changes/scm.js", status: "A" },
    { path: "README.md", status: "M" },
  ];
  const tree = scm.buildTree(items);
  expect(tree).toHaveLength(2);
  expect(tree[0]).toMatchObject({ kind: "dir", name: "defaults/mods/changes", path: "defaults/mods/changes", fileCount: 2 });
  expect(tree[1]).toMatchObject({ kind: "file", name: "README.md" });

  const expanded = scm.flattenTree(tree, new Set(), "changes");
  expect(expanded.map((r) => [r.kind, r.depth, r.name])).toEqual([
    ["dir", 0, "defaults/mods/changes"],
    ["file", 1, "main.js"],
    ["file", 1, "scm.js"],
    ["file", 0, "README.md"],
  ]);

  const collapsed = scm.flattenTree(tree, new Set(["changes:defaults/mods/changes"]), "changes");
  expect(collapsed.map((r) => [r.kind, r.depth, r.name])).toEqual([
    ["dir", 0, "defaults/mods/changes"],
    ["file", 0, "README.md"],
  ]);
});

test("parseDiffDocument extracts hunks, buildHunkPatch builds valid patches, and buildSideBySideRows pairs changes", () => {
  const raw = [
    "diff --git a/foo.txt b/foo.txt",
    "index 111..222 100644",
    "--- a/foo.txt",
    "+++ b/foo.txt",
    "@@ -1,3 +1,4 @@",
    " line1",
    "-old2",
    "+new2a",
    "+new2b",
    " line3",
    "@@ -10,2 +11,3 @@",
    " tail1",
    "+added",
    " tail2",
  ].join("\n") + "\n";

  const doc = scm.parseDiffDocument(raw);
  expect(doc.headerLines).toHaveLength(4);
  expect(doc.hunks).toHaveLength(2);
  expect(doc.rows.filter((r) => r.kind === "@").map((r) => r.hunkIndex)).toEqual([0, 1]);

  const patch = scm.buildHunkPatch(doc.headerLines, doc.hunks[1]);
  expect(patch).toBe([
    "diff --git a/foo.txt b/foo.txt",
    "index 111..222 100644",
    "--- a/foo.txt",
    "+++ b/foo.txt",
    "@@ -10,2 +11,3 @@",
    " tail1",
    "+added",
    " tail2",
    "",
  ].join("\n"));

  const split = scm.buildSideBySideRows(doc.rows);
  expect(split[0]).toMatchObject({ kind: "@", hunkIndex: 0 });
  expect(split[1]).toMatchObject({ kind: "pair", left: { kind: " ", num: 1, text: "line1" }, right: { kind: " ", num: 1, text: "line1" } });
  expect(split[2]).toMatchObject({ kind: "pair", left: { kind: "-", num: 2, text: "old2" }, right: { kind: "+", num: 2, text: "new2a" } });
  // Second added line has empty left filler cell
  expect(split[3]).toMatchObject({ kind: "pair", left: null, right: { kind: "+", num: 3, text: "new2b" } });
  expect(split[4]).toMatchObject({ kind: "pair", left: { kind: " ", num: 3, text: "line3" }, right: { kind: " ", num: 4, text: "line3" } });
});

test("layoutGraph keeps separate tips on their own lanes and joins merges to each parent", () => {
  const rows = layoutGraph([
    { hash: "M", parents: ["A", "B"] },
    { hash: "A", parents: ["C"] },
    { hash: "B", parents: ["C"] },
    { hash: "C", parents: [] },
  ]);
  expect(rows.map((r) => ({ lane: r.lane, width: r.width, edges: r.edges.map((e) => e.lane) }))).toEqual([
    { lane: 0, width: 2, edges: [0, 1] },
    { lane: 0, width: 2, edges: [0] },
    { lane: 1, width: 2, edges: [0] },
    { lane: 0, width: 1, edges: [] },
  ]);
  // The merge's second parent keeps its own color; the first inherits M's.
  expect(rows[0].edges).toEqual([{ lane: 0, color: 0 }, { lane: 1, color: 1 }]);
  // A's next-parent lane (B) passes through A's row.
  expect(rows[1].through).toEqual([{ lane: 1, color: 1 }]);
  // A lane that was waiting from above draws the stem into its dot.
  expect(rows.map((r) => r.fromAbove)).toEqual([false, true, true, true]);
});

test("layoutGraph reuses a freed lane for a later tip and its color", () => {
  const rows = layoutGraph([
    { hash: "A", parents: ["C"] },
    { hash: "B", parents: ["D"] },
    { hash: "C", parents: [] },
    { hash: "E", parents: [] },
    { hash: "D", parents: [] },
  ]);
  expect(rows[1].lane).toBe(1);
  expect(rows[2].lane).toBe(0);
  // E opens the hole C left while B's parent D still waits in lane 1.
  expect(rows[3].lane).toBe(0);
  expect(rows[3].color).toBe(rows[0].color);
  expect(rows[4].lane).toBe(1);
});

test("graphSegments draws through lanes, the dot stem, and straight or merging parents", () => {
  const [merge, , , root] = layoutGraph([
    { hash: "M", parents: ["A", "B"] },
    { hash: "A", parents: ["C"] },
    { hash: "B", parents: ["C"] },
    { hash: "C", parents: [] },
  ]);
  expect(graphSegments(merge)).toEqual([
    { color: 0, points: [4, 13, 4, 26] },
    { color: 1, points: [4, 13, 14, 26] },
  ]);
  // A root has no line below its dot.
  expect(graphSegments(root)).toEqual([{ color: 0, points: [4, 0, 4, 13] }]);
});

test("parseCommits, groupCommitsByDate, and parseBranches parse GitLens metadata", () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const recentTs = nowSec - 3600;
  const oldWeekTs = nowSec - 10 * 86400;
  const oldMonthTs = nowSec - 45 * 86400;
  const log = [
    `abcdef1234567890\x1fabcdef1\x1fp1 p2\x1fHEAD -> main, origin/main, tag: v1.0\x1fAlice\x1falice@example.com\x1f${recentTs}\x1f1 hour ago\x1ffeat: scm sidebar`,
    `1111111111111111\x1f1111111\x1fp0\x1f\x1fBob\x1fbob@example.com\x1f${oldWeekTs}\x1f10 days ago\x1fchore: older commit`,
    `2222222222222222\x1f2222222\x1f\x1f\x1fAlice\x1fALICE@example.com\x1f${oldMonthTs}\x1f45 days ago\x1finit`,
  ].join("\x1e") + "\x1e";

  const commits = scm.parseCommits(log, { outgoing: new Set(["abcdef1234567890"]), userEmail: "alice@example.com" });
  expect(commits).toHaveLength(3);
  expect(commits[0]).toMatchObject({
    hash: "abcdef1234567890",
    shortHash: "abcdef1",
    parents: ["p1", "p2"],
    isMerge: true,
    refs: [
      { kind: "head", label: "main" },
      { kind: "remote", label: "origin/main" },
      { kind: "tag", label: "v1.0" },
    ],
    author: "Alice",
    authorEmail: "alice@example.com",
    isYou: true,
    subject: "feat: scm sidebar",
    outgoing: true,
    incoming: false,
  });
  expect(commits[1].isYou).toBe(false);
  expect(commits[2].isYou).toBe(true);

  const grouped = scm.groupCommitsByDate(commits, nowSec * 1000);
  expect(grouped.map((g: any) => (g.kind === "divider" ? g.label : g.commit.shortHash))).toEqual([
    "abcdef1",
    "Over a week ago",
    "1111111",
    "Over a month ago",
    "2222222",
  ]);

  // GitLens parsers: tags, remotes, worktrees, contributors
  expect(scm.parseTags("v1.2.0\x1fabc1234\x1f2026-12-01\x1fRelease 1.2\n")).toEqual([
    { name: "v1.2.0", hash: "abc1234", date: "2026-12-01", subject: "Release 1.2" },
  ]);
  expect(scm.parseRemotes("origin\thttps://github.com/a/b.git (fetch)\norigin\thttps://github.com/a/b.git (push)\n")).toEqual([
    { name: "origin", fetchUrl: "https://github.com/a/b.git", pushUrl: "https://github.com/a/b.git" },
  ]);
  expect(scm.parseWorktrees("worktree /repo\nHEAD abc1234567890\nbranch refs/heads/main\n\nworktree /repo-wt\nHEAD def5678901234\ndetached\n")).toEqual([
    { path: "/repo", name: "repo", head: "abc1234", branch: "main", detached: false, bare: false },
    { path: "/repo-wt", name: "repo-wt", head: "def5678", branch: "", detached: true, bare: false },
  ]);
  expect(scm.parseContributors("    12\tAlice <alice@example.com>\n     3\tBob <bob@example.com>\n")).toEqual([
    { count: 12, name: "Alice", email: "alice@example.com" },
    { count: 3, name: "Bob", email: "bob@example.com" },
  ]);

  const branches = scm.parseBranches([
    "refs/heads/main\x1fmain\x1f*\x1forigin/main\x1f[ahead 1]\x1fabc1234\x1flatest",
    "refs/heads/feat\x1ffeat\x1f \x1f\x1f\x1fdef5678\x1fwork",
    "refs/remotes/origin/HEAD\x1forigin/HEAD\x1f \x1f\x1f\x1fabc1234\x1flatest",
    "refs/remotes/origin/main\x1forigin/main\x1f \x1f\x1f\x1fabc1234\x1flatest",
  ].join("\n"));
  expect(branches.local.map((b) => [b.name, b.current])).toEqual([["main", true], ["feat", false]]);
  expect(branches.remote.map((b) => b.name)).toEqual(["origin/main"]);
});

test("primaryAction follows VS Code ActionButton priority: Continue -> Amend -> Commit -> Publish -> Sync", () => {
  expect(scm.primaryAction({
    branch: { name: "feat", detached: false, upstream: null, ahead: 0, behind: 0 },
    hasHead: true, stagedCount: 2, changesCount: 1, mergeCount: 0, opState: null, amend: false, message: "msg", busy: false, loading: false,
  })).toMatchObject({ mode: "commit-staged", label: "Commit", sublabel: "2 staged", enabled: true });

  expect(scm.primaryAction({
    branch: { name: "feat", detached: false, upstream: null, ahead: 0, behind: 0 },
    hasHead: true, stagedCount: 0, changesCount: 0, mergeCount: 0, opState: null, amend: false, message: "", busy: false, loading: false,
  })).toMatchObject({ mode: "publish", label: "Publish Branch", sublabel: "feat", enabled: true });

  expect(scm.primaryAction({
    branch: { name: "main", detached: false, upstream: "origin/main", ahead: 2, behind: 1 },
    hasHead: true, stagedCount: 0, changesCount: 0, mergeCount: 0, opState: null, amend: false, message: "", busy: false, loading: false,
  })).toMatchObject({ mode: "sync", label: "Sync Changes", sublabel: "↓1 ↑2", enabled: true });

  expect(scm.primaryAction({
    branch: { name: "main", detached: false, upstream: "origin/main", ahead: 0, behind: 0 },
    hasHead: true, stagedCount: 0, changesCount: 0, mergeCount: 0, opState: "rebase", amend: false, message: "", busy: false, loading: false,
  })).toMatchObject({ mode: "continue-rebase", label: "Continue Rebase", enabled: true });

  expect(scm.primaryAction({
    branch: { name: "main", detached: false, upstream: "origin/main", ahead: 0, behind: 0 },
    hasHead: true, stagedCount: 1, changesCount: 0, mergeCount: 0, opState: null, amend: true, message: "amended", busy: false, loading: false,
  })).toMatchObject({ mode: "commit-amend", label: "Commit (Amend)", sublabel: "1 staged", enabled: true });
});

// A timer turn runs every promise continuation that is ready.
const settled = () => new Promise(resolve => setTimeout(resolve));
const held = () => { let release!: () => void; const wait = new Promise<void>(resolve => { release = resolve; }); return { wait, release }; };
const never = new Promise<void>(() => {});
type Answer<T> = T & { wait?: Promise<void>; fail?: boolean };

function stripImportsAndExports(src: string) {
  return src
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];\n/gm, "")
    .replace(/^export\s+(?=(?:async\s+)?function|const|let|var|class)/gm, "");
}

// The panel on a machine with git repos /repo-a and /repo-b; any other folder is not a repo.
async function panel(
  statuses: Record<string, Answer<{ files?: string[]; raw?: string }>[]> = {},
  reads: Record<string, Answer<{ text: string }>[]> = {},
  both = false,
  startDelay = 50,
  extra: { hasHead?: boolean; diff?: Record<string, string>; lastCommitMsg?: string; centerDiffLayout?: boolean; openDiffTab?: string; initialShared?: Record<string, unknown>; machine?: string | null; cwd?: string; otherSpaces?: { folder: string; machine: string | null }[] } = {},
) {
  const at = { cwd: extra.cwd ?? "/repo-a", machine: extra.machine ?? null as string | null, active: true };
  const directoryEntries = new Set(["a.txt"]);
  const asked: string[] = [];
  const askedOn: { cwd: string; on: string | null }[] = [];
  const gitOps: string[][] = [];
  const opsCwd: { cwd: string; args: string[] }[] = [];
  const patches: { args: string[]; stdin: string }[] = [];
  const commandsRun: { name: string; args: unknown }[] = [];
  const vm: Record<string, unknown> = {};
  let now = 1;
  const sleepers: { at: number, wake: () => void }[] = [];
  const watches = new Set<(paths: string[]) => void>();
  const sharedStore = new Map<string, unknown>(Object.entries(extra.initialShared ?? {}));

  const execMock = async (command: string, args: string[], { cwd, on }: { cwd: string; on?: string | null }) => {
    if (command === "sh") return { code: 0, stdout: [...directoryEntries].map(entry => `f\0${entry}\0`).join(""), stderr: "" };
    const repo = (on ?? null) === null
      ? /^\/repo-[ab]/.exec(cwd)?.[0]
      : /^\/remote-[ab]/.exec(cwd)?.[0];
    if (!repo) {
      if (args.includes("status")) askedOn.push({ cwd, on: on ?? null });
      return { code: 128, stdout: "", stderr: "not a git repository" };
    }
    if (args.includes("--show-toplevel")) return { code: 0, stdout: `${repo}\n`, stderr: "" };
    if (args.includes("status")) {
      asked.push(repo);
      askedOn.push({ cwd: repo, on: on ?? null });
      const answer = statuses[repo]?.shift() ?? { files: [`${repo.slice(-1)}.txt`] };
      await answer.wait;
      if (answer.fail) return { code: 128, stdout: "", stderr: "fatal: bad object HEAD" };
      const stdout = answer.raw !== undefined ? answer.raw : (answer.files ?? []).map(f => `?? ${f}\0`).join("");
      return { code: 0, stdout, stderr: "" };
    }
    if (args.includes("symbolic-ref")) return { code: 0, stdout: "main\n", stderr: "" };
    if (args.includes("rev-parse") && args.includes("HEAD")) {
      if (extra.hasHead) return { code: 0, stdout: "abc1234\n", stderr: "" };
      return { code: 128, stdout: "", stderr: "no HEAD" };
    }
    if (args.includes("rev-parse")) return { code: 1, stdout: "", stderr: "" };
    if (args.includes("rev-list") && args.includes("--parents")) return { code: 0, stdout: "abc1234 parent1\n", stderr: "" };
    if (args.includes("log") && args.includes("-1")) return { code: 0, stdout: (extra.lastCommitMsg ?? "prev commit") + "\n", stderr: "" };
    if (args.includes("log") || args.includes("for-each-ref") || args.includes("rev-list") || args.includes("config")) {
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args.includes("remote")) return { code: 0, stdout: "origin\n", stderr: "" };
    if (args.includes("diff") && args.includes("--name-status")) return { code: 0, stdout: "M\0a.txt\0", stderr: "" };
    if (args.includes("diff") && !args.includes("--numstat")) {
      const target = args[args.length - 1];
      return { code: 0, stdout: extra.diff?.[target] ?? "", stderr: "" };
    }
    if (args.includes("diff") && args.includes("--numstat")) {
      return { code: 0, stdout: "", stderr: "" };
    }
    gitOps.push(args);
    opsCwd.push({ cwd, args: [...args] });
    return { code: 0, stdout: "", stderr: "" };
  };

  const readTextFileMock = async (path: string) => {
    const answer = reads[path]?.shift() ?? { text: "text\n" };
    await answer.wait;
    return answer.text;
  };

  const watchFolderMock = () => {
    let deliver!: (paths: string[]) => void;
    const promise = new Promise<string[]>(resolve => { deliver = resolve; watches.add(resolve); });
    return Object.assign(promise, { cancel() { watches.delete(deliver); deliver([]); } });
  };

  let streamSeq = 0;
  const streamQueues = new Map<string, { kind: string; code?: number }[]>();
  const streamStartMock = (_cmd: string, args: string[], opts: { stdin?: string }) => {
    const id = `s-${++streamSeq}`;
    patches.push({ args, stdin: opts?.stdin ?? "" });
    streamQueues.set(id, [{ kind: "exit", code: 0 }]);
    return id;
  };
  const streamNextMock = async (id: string) => streamQueues.get(id)?.shift() ?? null;

  const makeInput = () => {
    let val = "";
    const handlers: Record<string, (e: unknown, cx: unknown) => void> = {};
    return {
      on(ev: string, fn: (e: unknown, cx: unknown) => void) { handlers[ev] = fn; },
      value: () => val,
      set_value(v: string) { val = v; },
      replace(text: string) { val = val.slice(0, val.length) + text; },
      set_auto_grow() {},
      set_soft_wrap() {},
      set_submit_on_enter() {},
      focus() {},
      _emit(ev: string, e: unknown, cx: unknown) { handlers[ev]?.(e, cx); },
    };
  };

  const layoutMock = () => extra.centerDiffLayout
    ? { root: { id: "work-mode", type: "stack", active: "main", children: [{ id: "main" }, { id: "external-preview" }, { id: "diff" }] } }
    : { root: { id: "standalone", type: "block" } };
  const spacesMock = () => [
    { active: true, folder: at.cwd, machine: at.machine, tabs: extra.openDiffTab ? [{ id: extra.openDiffTab, name: "Changes", active: true }] : [] },
    ...(extra.otherSpaces ?? []).map((s) => ({ active: false, folder: s.folder, machine: s.machine, tabs: [] })),
  ];
  const panesMock = () => extra.openDiffTab
    ? [{ pane: "p-diff", terminal: null, mod: "changes", tab: extra.openDiffTab, title: "changes", name: "Changes", focused: true, zoomed: false }]
    : [];
  const runMock = (name: string, args: unknown) => { commandsRun.push({ name, args }); return null; };

  const gitMod = new Function(
    "exec", "streamStart", "streamNext", "readTextFile", "writeTextFile", "window", "globalThis", "Date",
    "countLines", "diffRows", "parseDiffDocument", "parseNumstat", "parseCommits", "parseCommitMessages", "parseBranches", "parseTags", "parseRemotes", "parseWorktrees", "parseContributors", "parseStashes", "gitignorePattern",
    `${stripImportsAndExports(gitSource)}\nreturn { READ, literalArgs, repoStatus, invalidateScan, gitRead, gitWrite, gitApplyPatch, loadRepoMeta, loadCommitsPage, loadRepoSummary, loadRepoDetails, discoverRepositories, loadBranches, loadCommitFiles, loadCompareFiles, loadRefFiles, loadDiffDocument, loadCommitBody, loadFileHistory, defaultRemote, addToGitignore };`,
  )(
    execMock, streamStartMock, streamNextMock, readTextFileMock, async () => null,
    () => ({ active: at.active, platform: "macos" }), vm, { now: () => now },
    scm.countLines, scm.diffRows, scm.parseDiffDocument, scm.parseNumstat, scm.parseCommits, scm.parseCommitMessages, scm.parseBranches, scm.parseTags, scm.parseRemotes, scm.parseWorktrees, scm.parseContributors, scm.parseStashes, scm.gitignorePattern,
  );

  const CenterDiffView = new Function(
    "div", "v_flex", "h_flex", "Scrollbar", "v_virtual_list", "VirtualListScrollHandle",
    "run", "theme", "settings", "shared", "setShared",
    "displayColumns", "buildHunkPatch", "buildSideBySideRows", "patchTouchesPath",
    "literalArgs", "invalidateScan", "gitRead", "gitWrite", "gitApplyPatch", "loadDiffDocument",
    "icon", "iconBtn", "renderPopover", "renderConfirmModal",
    `${stripImportsAndExports(diffViewSource)}\nreturn CenterDiffView;`,
  )(
    () => ({}), () => ({}), () => ({}), {}, () => ({}), { new: () => ({ scroll_to_item() {} }) },
    runMock, () => ({}), () => ({ font_size: 12 }), (k: string) => sharedStore.get(k), (k: string, v: unknown) => sharedStore.set(k, v),
    scm.displayColumns, scm.buildHunkPatch, scm.buildSideBySideRows, scm.patchTouchesPath,
    gitMod.literalArgs, gitMod.invalidateScan, gitMod.gitRead, gitMod.gitWrite, gitMod.gitApplyPatch, gitMod.loadDiffDocument,
    () => null, () => null, () => null, () => null,
  );

  const defineChanges = () => new Function(
    "View", "InputState", "TextareaState", "spaces", "panes", "focused", "exec", "readTextFile", "watchFolder",
    "layout", "run", "props",
    "window", "shared", "setShared", "notify", "globalThis", "Date",
    "displayColumns", "diffRows", "buildHunkPatch", "patchTouchesPath", "parseNumstat", "parsePorcelainStatus", "primaryAction", "commitWebUrl",
    "literalArgs", "repoStatus", "invalidateScan", "gitRead", "gitWrite", "gitApplyPatch", "loadRepoMeta", "loadCommitsPage", "loadRepoSummary", "loadRepoDetails", "discoverRepositories", "loadBranches", "loadCommitFiles", "loadCompareFiles", "loadRefFiles", "loadDiffDocument", "loadCommitBody", "loadFileHistory", "defaultRemote", "addToGitignore",
    "icon", "iconBtn", "renderRepositoriesSection", "renderResourceGroups", "renderGraphSection", "renderDiffPane",
    "renderPopover", "renderConfirmModal", "CenterDiffView",
    stripImportsAndExports(mainSource).replace("export default class", "return class"),
  )(
    class {},
    { new: makeInput },
    { new: makeInput },
    spacesMock, panesMock, () => null,
    execMock, readTextFileMock, watchFolderMock,
    layoutMock, runMock, () => ({}),
    () => ({ active: at.active, platform: "macos" }),
    (k: string) => sharedStore.get(k),
    (k: string, v: unknown) => sharedStore.set(k, v),
    () => "",
    vm, { now: () => now },
    scm.displayColumns, scm.diffRows, scm.buildHunkPatch, scm.patchTouchesPath, scm.parseNumstat, scm.parsePorcelainStatus, scm.primaryAction, scm.commitWebUrl,
    gitMod.literalArgs, gitMod.repoStatus, gitMod.invalidateScan, gitMod.gitRead, gitMod.gitWrite, gitMod.gitApplyPatch, gitMod.loadRepoMeta, gitMod.loadCommitsPage, gitMod.loadRepoSummary, gitMod.loadRepoDetails, gitMod.discoverRepositories, gitMod.loadBranches, gitMod.loadCommitFiles, gitMod.loadCompareFiles, gitMod.loadRefFiles, gitMod.loadDiffDocument, gitMod.loadCommitBody, gitMod.loadFileHistory, gitMod.defaultRemote, gitMod.addToGitignore,
    () => null, () => null, () => null, () => [], () => null, () => null, () => null,
    () => null, () => null, CenterDiffView,
  );

  const defineFiles = () => new Function(
    "View", "InputState", "spaces", "panes", "focused", "exec", "readTextFile", "watchFolder", "window", "globalThis", "Date",
    filesSource.replace(/^import .*;\n/gm, "").replace("export default class", "return class"),
  )(
    class {},
    { new: makeInput },
    () => [{ active: true, folder: at.cwd, machine: null }], () => [], () => null,
    execMock, readTextFileMock, watchFolderMock,
    () => ({ active: at.active }), vm, { now: () => now },
  );

  const Changes = defineChanges(), view = new Changes();
  const ticks: ((cx: unknown) => void)[] = [];
  const cx = {
    focus_handle: () => ({ focus() {} }),
    timer: { every(_interval: number, tick: (cx: unknown) => void) { ticks.push(tick); } },
    sleep(ms: number) { return new Promise<void>(wake => sleepers.push({ at: now + ms, wake })); },
    notify() {},
    spawn(task: (cx: unknown) => Promise<unknown>) {
      let done = false;
      task(cx).finally(() => { done = true; });
      return { is_done: () => done };
    },
  };
  const wait = async (ms: number) => {
    const until = now + ms;
    for (;;) {
      sleepers.sort((a, b) => a.at - b.at);
      const next = sleepers[0];
      if (!next || next.at > until) break;
      now = next.at;
      sleepers.shift()?.wake();
      await settled();
    }
    now = until;
    await settled();
  };
  view.init({}, cx);
  const files = both ? new (defineFiles())() : null;
  files?.init({}, cx);
  await settled();
  await wait(startDelay);
  const show = async (cwd: string, machine: string | null = at.machine) => { at.cwd = cwd; at.machine = machine; view.refresh(cx); await settled(); await wait(50); };
  const edit = async (name = "a.txt") => {
    now++;
    directoryEntries.add(name);
    const listeners = [...watches];
    watches.clear();
    for (const deliver of listeners) deliver([`${at.cwd}/${name}`]);
    await settled();
  };
  return {
    view, files, cx, show, asked, askedOn, gitOps, opsCwd, patches, commandsRun, sharedStore, CenterDiffView, edit, at,
    wait,
    poll: async () => { for (const tick of ticks) tick(cx); await settled(); await wait(50); },
    paths: () => view.files.map((f: { path: string }) => f.path),
    preview: () => view.rows.map((r: { text: string }) => r.text),
  };
}

test.each([
  ["Bengali spacing marks", "বাংলা ".repeat(8) + "END", 51],
  ["tab-indented CJK glyphs", "\t" + "界".repeat(20) + "END", 47],
])("Changes leaves horizontal room for %s", async (_name, text, columns) => {
  const h = await panel({}, { "/repo-a/a.txt": [{ text }] });
  expect(h.view.longest).toBeGreaterThanOrEqual(columns);
});

test("Changes follows a space switch while the last repo's preview never finishes", async () => {
  const h = await panel({}, { "/repo-a/a.txt": [{ text: "", wait: never }] });
  expect(h.paths()).toEqual(["a.txt"]);
  await h.show("/repo-b");
  expect(h.paths()).toEqual(["b.txt"]);
  await h.show("/plain");
  expect(h.paths()).toEqual([]);
  expect(h.view.error).toBe("Not a git repository");
});

test("Changes runs one load at a time in a repo, even when the one it left finishes late", async () => {
  const preview = held(), status = held();
  const h = await panel({ "/repo-b": [{ files: ["b.txt"], wait: status.wait }] }, { "/repo-a/a.txt": [{ text: "text\n", wait: preview.wait }] });
  await h.show("/repo-b");
  preview.release();
  await settled();
  h.view.refresh(h.cx);
  await settled();
  expect(h.asked).toEqual(["/repo-a", "/repo-b"]);
  status.release();
  await settled();
  await h.wait(50);
  expect(h.paths()).toEqual(["b.txt"]);
  expect(h.view.loading).toBe(false);
});

test("Changes keeps the newer list when a load from an earlier visit to the repo finishes last", async () => {
  const first = held();
  const h = await panel({ "/repo-a": [{ files: ["old.txt"], wait: first.wait }, { files: ["new.txt"] }] });
  await h.show("/repo-b");
  await h.show("/repo-a");
  expect(h.paths()).toEqual(["new.txt"]);
  first.release();
  await settled();
  await h.wait(50);
  expect(h.paths()).toEqual(["new.txt"]);
  expect(h.view.loading).toBe(false);
});

test("Changes keeps the newer preview when one from an earlier visit to the repo finishes last", async () => {
  const first = held();
  const h = await panel({}, { "/repo-a/a.txt": [{ text: "old\n", wait: first.wait }, { text: "new\n" }] });
  await h.show("/repo-b");
  await h.show("/repo-a");
  expect(h.preview()).toEqual(["@@ -0,0 +1,1 @@", "new"]);
  first.release();
  await settled();
  expect(h.preview()).toEqual(["@@ -0,0 +1,1 @@", "new"]);
});

test("Files and Changes use one status and both catch edits during it", async () => {
  const first = held();
  const h = await panel({ "/repo-a": [{ files: [], wait: first.wait }, { files: ["a.txt"] }] }, {}, true);
  expect(h.asked).toEqual(["/repo-a"]);
  await h.edit();
  await h.edit();
  expect(h.asked).toEqual(["/repo-a"]);
  first.release();
  await settled();
  await h.wait(50);
  await h.poll();
  expect(h.asked).toEqual(["/repo-a", "/repo-a"]);
  expect(h.paths()).toEqual(["a.txt"]);
  expect(h.files.marks).toEqual({ "/repo-a/a.txt": "A" });
});

test("Files lists a file created between its directory listing and the Git scan", async () => {
  const h = await panel({ "/repo-a": [{ files: ["created.txt"] }] }, {}, true, 0);
  await h.edit("created.txt");
  await h.wait(50);
  await h.poll();
  expect(h.files.entries.get("").map((entry: { name: string }) => entry.name)).toContain("created.txt");
  expect(h.files.marks).toEqual({ "/repo-a/created.txt": "A" });
  expect(h.asked).toEqual(["/repo-a"]);
});

test("Changes backs off a slow poll until five scan lengths after it finished", async () => {
  const first = held();
  const h = await panel({ "/repo-a": [{ files: [], wait: first.wait }] });
  await h.wait(5000);
  first.release();
  await settled();
  await h.wait(24900);
  await h.poll();
  expect(h.asked).toEqual(["/repo-a"]);
  await h.wait(200);
  await h.poll();
  expect(h.asked).toEqual(["/repo-a", "/repo-a"]);
});

test("Changes doesn't rescan in a loop when git status keeps failing after an edit", async () => {
  const failing = Array.from({ length: 50 }, () => ({ files: [], fail: true }));
  const h = await panel({ "/repo-a": failing });
  expect(h.view.error).toContain("bad object HEAD");
  const before = h.asked.length;
  await h.edit();
  for (let frame = 0; frame < 60; frame++) {
    h.view.refreshIfDue(h.cx);
    await h.wait(16);
  }
  expect(h.asked.length - before).toBeLessThanOrEqual(1);
});

test("Files and Changes space out watch scans, pause while unfocused and catch up once", async () => {
  const first = held();
  const h = await panel({ "/repo-a": [{ files: [], wait: first.wait }] }, {}, true);
  await h.wait(5000);
  first.release();
  await h.wait(50);
  await h.edit();
  await h.edit();
  await h.wait(5000);
  await h.poll();
  expect(h.asked).toEqual(["/repo-a"]);

  h.at.active = false;
  await h.edit();
  await h.wait(30000);
  await h.poll();
  expect(h.asked).toEqual(["/repo-a"]);

  h.at.active = true;
  await h.poll();
  expect(h.asked).toEqual(["/repo-a", "/repo-a"]);
  expect(h.paths()).toEqual(["a.txt"]);
  expect(h.files.marks).toEqual({ "/repo-a/a.txt": "A" });
  await h.poll();
  expect(h.asked).toEqual(["/repo-a", "/repo-a"]);
});

test("Changes uses --literal-pathspecs for stage, unstage, discard, and commits staged-only vs smart-all", async () => {
  const raw = "M  staged.ts\0 M dirty.ts\0?? fresh.txt\0";
  const h = await panel({ "/repo-a": [{ raw }, { raw }, { raw }, { raw }, { raw }] }, {}, false, 50, { hasHead: true });

  expect(h.view.groups.staged.map((f: { path: string }) => f.path)).toEqual(["staged.ts"]);
  expect(h.view.groups.changes.map((f: { path: string }) => f.path)).toEqual(["dirty.ts", "fresh.txt"]);

  h.view.stagePaths(["dirty.ts"], h.cx);
  await settled();
  await h.wait(50);
  expect(h.gitOps[0]).toEqual(["--literal-pathspecs", "add", "-A", "--", "dirty.ts"]);

  h.view.unstagePaths(["staged.ts"], h.cx);
  await settled();
  await h.wait(50);
  expect(h.gitOps[1]).toEqual(["--literal-pathspecs", "reset", "HEAD", "--", "staged.ts"]);

  h.view.discardItems(h.view.groups.changes, h.cx);
  await settled();
  await h.wait(50);
  expect(h.gitOps[2]).toEqual(["--literal-pathspecs", "checkout", "--", "dirty.ts"]);
  expect(h.gitOps[3]).toEqual(["--literal-pathspecs", "clean", "-fd", "--", "fresh.txt"]);

  h.view.message = "feat: commit staged only";
  h.view.commit(h.cx, { mode: "smart" });
  await settled();
  await h.wait(50);
  expect(h.gitOps[4]).toEqual(["commit", "-m", "feat: commit staged only"]);
});

test("Changes stages individual hunks via git apply stdin", async () => {
  const diffText = [
    "diff --git a/app.ts b/app.ts",
    "index 111..222 100644",
    "--- a/app.ts",
    "+++ b/app.ts",
    "@@ -1,2 +1,2 @@",
    "-old",
    "+new",
    " keep",
  ].join("\n") + "\n";

  const h = await panel(
    { "/repo-a": [{ raw: " M app.ts\0" }, { raw: "M  app.ts\0" }] },
    {},
    false,
    50,
    { hasHead: true, diff: { "app.ts": diffText } },
  );

  expect(h.view.diffDoc.hunks).toHaveLength(1);
  h.view.stageHunk(0, h.cx);
  await settled();
  await h.wait(50);
  expect(h.patches[0].args).toEqual(["apply", "--cached", "-p1", "-"]);
  expect(h.patches[0].stdin).toContain("@@ -1,2 +1,2 @@");
  expect(h.patches[0].stdin).toContain("+new");
});

test("Clicking a file opens diff in the center work-mode area and closing returns to previous workspace mode", async () => {
  const diffText = [
    "diff --git a/src/app.ts b/src/app.ts",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1,2 +1,2 @@",
    "-old",
    "+new",
    " keep",
  ].join("\n") + "\n";

  const h = await panel(
    { "/repo-a": [{ raw: "MM src/app.ts\0" }] },
    {},
    false,
    50,
    { hasHead: true, centerDiffLayout: true, diff: { "src/app.ts": diffText } },
  );

  h.view.openFileDiff("changes", "src/app.ts", h.cx);

  expect(h.sharedStore.get("changes.diff")).toMatchObject({
    root: "/repo-a",
    kind: "changes",
    path: "src/app.ts",
    hasBoth: true,
    hasHead: true,
  });
  // The diff is its own tab, and the workspace shows that tab's pane.
  expect(h.commandsRun).toContainEqual({ name: "layout.select", args: { stack: "work-mode", child: "main" } });
  expect(h.commandsRun).toContainEqual({
    name: "tab.new",
    args: { name: "Changes", mod: "changes", props: { role: "diff", tab: true } },
  });

  // CenterDiffView loads the diff into both inline and side-by-side split rows
  const center = new h.CenterDiffView();
  center.init({ role: "diff" }, h.cx);
  await settled();
  expect(center.rows.length).toBeGreaterThan(0);
  expect(center.splitRows.length).toBeGreaterThan(0);
  expect(center.hunkRowIndices).toEqual([0]);

  // In a tab, closing CenterDiffView closes that tab (the tab bar's close key does the same).
  h.commandsRun.length = 0;
  const inTab = new h.CenterDiffView();
  inTab.init({ role: "diff", tab: true }, h.cx);
  inTab.close(h.cx);
  expect(h.commandsRun).toEqual([{ name: "tab.close", args: {} }]);

  // A layout's own diff block returns to the main terminal stack.
  h.commandsRun.length = 0;
  center.close(h.cx);
  expect(h.commandsRun).toEqual([{ name: "layout.select", args: { stack: "work-mode", child: "main" } }]);
});

test("sortChanges matches VS Code's Sort Changes by Name, Path, and Status", () => {
  const items = [
    { path: "src/zeta.ts", status: "M" },
    { path: "docs/alpha.md", status: "A" },
    { path: "src/beta.ts", status: "D" },
  ];
  expect(scm.sortChanges(items, "path").map((i: any) => i.path)).toEqual(["docs/alpha.md", "src/beta.ts", "src/zeta.ts"]);
  expect(scm.sortChanges(items, "name").map((i: any) => i.path)).toEqual(["docs/alpha.md", "src/beta.ts", "src/zeta.ts"]);
  expect(scm.sortChanges(items, "status").map((i: any) => i.path)).toEqual(["docs/alpha.md", "src/beta.ts", "src/zeta.ts"]);
  expect(scm.sortChanges([{ path: "b.ts", status: "M" }, { path: "a.ts", status: "D" }], "status").map((i: any) => i.path)).toEqual(["a.ts", "b.ts"]);
});

test("Sort Changes choice persists for the panel", async () => {
  const h = await panel();
  expect(h.view.fileSort).toBe("path");
  h.view.setFileSort("status", h.cx);
  expect(h.view.fileSort).toBe("status");
  expect(h.sharedStore.get("changes.fileSort")).toBe("status");
  h.view.setFileSort("bogus", h.cx);
  expect(h.view.fileSort).toBe("status");
});

test("Commits view options toggle avatars, merge commits, and the commit file layout", async () => {
  const h = await panel();

  expect(h.view.showAvatars).toBe(true);
  h.view.toggleAvatars(h.cx);
  expect(h.view.showAvatars).toBe(false);
  expect(h.sharedStore.get("changes.showAvatars")).toBe(false);

  expect(h.view.alwaysShowActions).toBe(false);
  h.view.toggleAlwaysShowActions(h.cx);
  expect(h.view.alwaysShowActions).toBe(true);
  expect(h.sharedStore.get("changes.alwaysShowActions")).toBe(true);

  expect(h.view.hideMergeCommits).toBe(false);
  h.view.toggleMergeCommits(h.cx);
  expect(h.view.hideMergeCommits).toBe(true);
  expect(h.sharedStore.get("changes.hideMergeCommits")).toBe(true);

  // Auto keeps short file lists flat and trees longer ones.
  expect(h.view.commitFileLayout).toBe("auto");
  expect(h.view.commitFileTree("h", new Array(3).fill({}))).toBe(false);
  expect(h.view.commitFileTree("h", new Array(6).fill({}))).toBe(true);

  h.view.cycleCommitFileLayout(h.cx);
  expect(h.view.commitFileLayout).toBe("list");
  expect(h.view.commitFileTree("h", new Array(6).fill({}))).toBe(false);
  h.view.cycleCommitFileLayout(h.cx);
  expect(h.view.commitFileLayout).toBe("tree");
  expect(h.sharedStore.get("changes.commitFileLayout")).toBe("tree");
  expect(h.view.commitFileTree("h", new Array(1).fill({}))).toBe(true);
  h.view.cycleCommitFileLayout(h.cx);
  expect(h.view.commitFileLayout).toBe("auto");
});

test("Compare Working Tree with the branch opens the working-tree diff in its tab", async () => {
  const h = await panel({}, {}, false, 50, { hasHead: true });
  h.view.compareWorkingTree(h.cx);
  await settled();
  await h.wait(50);
  expect(h.sharedStore.get("changes.diff")).toMatchObject({ kind: "compare-working-file", hash: "HEAD" });
  expect(h.commandsRun).toContainEqual({
    name: "tab.new",
    args: { name: "Changes", mod: "changes", props: { role: "diff", tab: true } },
  });
});

test("commitWebUrl builds provider-specific commit URLs from ssh and https remotes", () => {
  expect(scm.commitWebUrl("git@github.com:a/b.git", "abc")).toBe("https://github.com/a/b/commit/abc");
  expect(scm.commitWebUrl("https://github.com/a/b", "abc")).toBe("https://github.com/a/b/commit/abc");
  expect(scm.commitWebUrl("https://gitlab.com/a/b.git", "abc")).toBe("https://gitlab.com/a/b/-/commit/abc");
  expect(scm.commitWebUrl("ssh://git@gitlab.com:22/a/b.git", "abc")).toBe("https://gitlab.com/a/b/-/commit/abc");
  expect(scm.commitWebUrl("https://bitbucket.org/a/b", "abc")).toBe("https://bitbucket.org/a/b/commits/abc");
  expect(scm.commitWebUrl("", "abc")).toBeNull();
  expect(scm.commitWebUrl("https://github.com/a/b", "")).toBeNull();
});

test("Commit message history parses git log and browses with Up/Down", async () => {
  expect(scm.parseCommitMessages("first\x1e\nsecond\n\n\x1ethird\x1efirst\x1e")).toEqual(["first", "second", "third"]);

  const h = await panel();
  // git log order: newest first.
  h.view.metaMessages = ["newest", "older"];
  h.view.input.set_value("draft");
  expect(h.view.browseMessageHistory(1, h.cx)).toBe(true);
  expect(h.view.input.value()).toBe("newest");
  h.view.browseMessageHistory(1, h.cx);
  expect(h.view.input.value()).toBe("older");
  h.view.browseMessageHistory(1, h.cx);
  expect(h.view.input.value()).toBe("older");
  h.view.browseMessageHistory(-1, h.cx);
  expect(h.view.input.value()).toBe("newest");
  h.view.browseMessageHistory(-1, h.cx);
  expect(h.view.input.value()).toBe("draft");

  // A sent message becomes the newest choice, ahead of the git history.
  h.view.rememberMessage("newest");
  expect(h.view.messageChoices()[0]).toBe("newest");
});

test("Repositories can be multi-selected and their changes merge into visible sources", async () => {
  const h = await panel();
  h.view.repos = [
    { root: "/repo-a", name: "repo-a", branch: "main" },
    { root: "/repo-b", name: "repo-b", branch: "dev" },
  ];
  h.view.root = "/repo-a";
  h.view.visibleRepos = new Set(["/repo-a"]);
  h.view.repoSnapshots.set("/repo-b", {
    groups: { merge: [], staged: [], changes: [{ path: "b.txt", status: "M" }] },
    files: [{ path: "b.txt", status: "M" }],
    hasHead: true,
  });

  // Selecting a second repository makes it visible and active.
  h.view.toggleRepoVisible("/repo-b", h.cx);
  expect(h.view.visibleRepos.has("/repo-b")).toBe(true);
  expect((h.sharedStore.get("changes.visibleRepos") as Record<string, string[]>)[h.view._visibleScope]).toEqual(expect.arrayContaining(["/repo-a", "/repo-b"]));
  expect(h.view.root).toBe("/repo-b");

  // Non-active repos keep their own groups; the active one uses the live panel.
  h.view.root = "/repo-a";
  const sources = h.view.visibleSources();
  expect(sources.map((s: any) => [s.root, s.active])).toEqual([["/repo-a", true], ["/repo-b", false]]);
  expect(sources[1].groups.changes[0].path).toBe("b.txt");

  // Clicking the active repository again puts it away when another stays visible.
  h.view.toggleRepoVisible("/repo-a", h.cx);
  expect(h.view.visibleRepos.has("/repo-a")).toBe(false);
  expect((h.sharedStore.get("changes.visibleRepos") as Record<string, string[]>)[h.view._visibleScope]).toEqual(["/repo-b"]);

  // Actions from a non-active repository run in that repository.
  h.view.stagePaths(["x.ts"], h.cx, { root: "/repo-b", on: null, hasHead: true, active: false });
  await settled();
  expect(h.gitOps).toContainEqual(["--literal-pathspecs", "add", "-A", "--", "x.ts"]);
});

test("Clicking a repo shows only that repo; Alt+click multi-selects repos for Changes", async () => {
  const h = await panel();
  h.view.repos = [
    { root: "/repo-a", name: "repo-a", branch: "main" },
    { root: "/repo-b", name: "repo-b", branch: "dev" },
    { root: "/repo-c", name: "repo-c", branch: "feat" },
  ];
  h.view.root = "/repo-a";
  h.view.visibleRepos = new Set(["/repo-a"]);

  // Alt+click adds /repo-b without dropping /repo-a or switching the active repo.
  h.view.clickRepo("/repo-b", { modifiers: { alt: true } }, h.cx);
  expect([...h.view.visibleRepos]).toEqual(["/repo-a", "/repo-b"]);
  expect(h.view.root).toBe("/repo-a");
  expect(h.view.visibleSources().map((s: any) => s.root)).toEqual(["/repo-a", "/repo-b"]);

  // Alt+click adds /repo-c as a third visible repository.
  h.view.clickRepo("/repo-c", { modifiers: { alt: true } }, h.cx);
  expect(h.view.visibleSources().map((s: any) => s.root)).toEqual(["/repo-a", "/repo-b", "/repo-c"]);

  // Alt+click on an already-selected non-active repo hides it from Changes.
  h.view.clickRepo("/repo-b", { modifiers: { alt: true } }, h.cx);
  expect(h.view.visibleSources().map((s: any) => s.root)).toEqual(["/repo-a", "/repo-c"]);

  // Alt+click on the active repo removes it and switches active to another visible repo.
  h.view.clickRepo("/repo-a", { modifiers: { alt: true } }, h.cx);
  expect(h.view.root).toBe("/repo-c");
  expect(h.view.visibleSources().map((s: any) => s.root)).toEqual(["/repo-c"]);

  // Multi-select again, then plain click on /repo-b: Changes shows ONLY /repo-b.
  h.view.clickRepo("/repo-a", { modifiers: { alt: true } }, h.cx);
  expect(h.view.visibleSources().map((s: any) => s.root)).toEqual(["/repo-c", "/repo-a"]);
  h.view.clickRepo("/repo-b", { modifiers: {} }, h.cx);
  expect(h.view.root).toBe("/repo-b");
  expect([...h.view.visibleRepos]).toEqual(["/repo-b"]);
  expect(h.view.visibleSources().map((s: any) => s.root)).toEqual(["/repo-b"]);

  // Plain click on the already-active repo while multi-selected narrows Changes to only it.
  h.view.clickRepo("/repo-a", { modifiers: { alt: true } }, h.cx);
  expect(h.view.visibleSources().map((s: any) => s.root)).toEqual(["/repo-b", "/repo-a"]);
  h.view.clickRepo("/repo-b", { modifiers: {} }, h.cx);
  expect(h.view.root).toBe("/repo-b");
  expect([...h.view.visibleRepos]).toEqual(["/repo-b"]);
});

test("Split pane sash drag resizes section weights with clamping and persists them", async () => {
  const h = await panel();
  h.view.panesHeight = 600;
  const panes = [
    { id: "repositories", open: true, headerHeight: 28, autoFitPx: 88 },
    { id: "changes", open: true, headerHeight: 28, autoFitPx: null },
    { id: "graph", open: true, headerHeight: 30, autoFitPx: null },
  ];

  // Dragging Changes/Commits sash moves weight between them without freezing Repositories auto-fit.
  const beforeChanges = h.view.sectionWeights.changes;
  const beforeGraph = h.view.sectionWeights.graph;
  h.view.startPaneDrag("changes", "graph", panes, 300, h.cx);
  h.view.updatePaneDrag(400, h.cx);
  expect(h.view.sectionWeights.changes).toBeGreaterThan(beforeChanges);
  expect(h.view.sectionWeights.graph).toBeLessThan(beforeGraph);
  expect(h.view.sectionWeights.changes + h.view.sectionWeights.graph).toBeCloseTo(beforeChanges + beforeGraph, 6);
  expect(h.view.customRepoWeight).toBe(false);

  // Extreme drag clamps so Commits is never squashed to zero.
  h.view.updatePaneDrag(2000, h.cx);
  expect(h.view.sectionWeights.graph).toBeGreaterThan(0.05);
  h.view.finishPaneDrag(h.cx);
  expect(h.sharedStore.get("changes.sectionWeights")).toMatchObject({
    changes: h.view.sectionWeights.changes,
    graph: h.view.sectionWeights.graph,
    customRepo: false,
  });

  // Reset restores defaults.
  h.view.resetPaneWeights(h.cx);
  expect(h.view.sectionWeights).toEqual({ repositories: 0.24, changes: 0.42, graph: 0.34 });
});

test("View Changes opens a multi-file diff and steps through the group", async () => {
  const h = await panel({ "/repo-a": [{ raw: " M a.txt\0 M b.txt\0" }] }, {}, false, 50, { centerDiffLayout: true });
  h.view.viewGroupDiff("changes", h.cx);
  const published: any = h.sharedStore.get("changes.diff");
  expect(published).toMatchObject({ kind: "changes", path: "a.txt", multi: { group: "changes", index: 0 } });
  expect(published.multi.entries.map((e: any) => e.path)).toEqual(["a.txt", "b.txt"]);

  const diffView = new h.CenterDiffView();
  diffView.init({ role: "diff", tab: true }, h.cx);
  expect(diffView.multi.index).toBe(0);
  h.commandsRun.length = 0;
  diffView.stepFile(1, h.cx);
  expect(h.sharedStore.get("changes.diff")).toMatchObject({ kind: "changes", path: "b.txt", multi: { index: 1 } });
  expect(h.commandsRun).toEqual([]);
  diffView.syncFromShared(h.cx);
  expect(diffView.diffTarget.path).toBe("b.txt");

  // Commit rows open their files the same way; a loaded file list publishes at once.
  const commitHarness = await panel({}, {}, false, 50, { centerDiffLayout: true });
  commitHarness.view.commitFiles.set(`[null,"/repo-a"]|abc123`, [{ path: "src/x.ts", status: "M", add: 2, del: 1 }]);
  commitHarness.view.openCommitDiff({ hash: "abc123", shortHash: "abc1234" }, commitHarness.cx);
  expect(commitHarness.sharedStore.get("changes.diff")).toMatchObject({
    kind: "commit",
    path: "src/x.ts",
    multi: { group: "commit", entries: [{ kind: "commit", path: "src/x.ts" }] },
  });
});

test("Clicking another file reuses the open diff tab instead of opening a second one", async () => {
  const diffText = "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n keep\n";
  const h = await panel(
    { "/repo-a": [{ raw: "MM src/app.ts\0" }] },
    {},
    false,
    50,
    { hasHead: true, centerDiffLayout: true, openDiffTab: "tb-diff", diff: { "src/app.ts": diffText } },
  );

  h.view.openFileDiff("changes", "src/app.ts", h.cx);

  expect(h.commandsRun).toContainEqual({ name: "tab.select", args: { id: "tb-diff" } });
  expect(h.commandsRun).not.toContainEqual(expect.objectContaining({ name: "tab.new" }));
});

test("Changes supports undoLastCommit restoring previous message, branch creation, and publish", async () => {
  const h = await panel(
    { "/repo-a": [{ raw: "" }, { raw: "" }, { raw: "" }, { raw: "" }] },
    {},
    false,
    50,
    { hasHead: true, lastCommitMsg: "wip: restore me" },
  );

  h.view.undoLastCommit(h.cx);
  await settled();
  await h.wait(50);
  expect(h.gitOps[0]).toEqual(["update-ref", "main", "parent1", "abc1234"]);
  expect(h.view.message).toBe("wip: restore me");

  h.view.createBranch("feat/scm", null, h.cx);
  await settled();
  await h.wait(50);
  expect(h.gitOps[1]).toEqual(["checkout", "-b", "feat/scm"]);

  h.view.branch = { name: "feat/scm", detached: false, upstream: null, ahead: 0, behind: 0 };
  h.view.publishBranch(h.cx);
  await settled();
  await h.wait(50);
  expect(h.gitOps[2]).toEqual(["push", "-u", "origin", "feat/scm"]);
});

test("Selecting another repository wins over an older status that finishes late", async () => {
  const slow = held();
  const h = await panel({
    "/repo-a": [{ raw: " M a.txt\0", wait: slow.wait }],
    "/repo-b": [{ raw: " M b.txt\0" }],
  });
  h.view.selectRepository("/repo-b", h.cx);
  await settled();
  slow.release();
  await settled();
  await h.wait(60);
  expect(h.view.root).toBe("/repo-b");
  expect(h.view.files.map((f: any) => f.path)).toEqual(["b.txt"]);
  expect(h.view.selectedRepoRoot).toBe("/repo-b");
});

test("Switching repositories keeps each message draft", async () => {
  const h = await panel({
    "/repo-a": [{ raw: " M a.txt\0" }],
    "/repo-b": [{ raw: " M b.txt\0" }],
  });
  h.view.message = "draft for A";
  h.view.input.set_value("draft for A");
  h.view.selectRepository("/repo-b", h.cx);
  await settled();
  await h.wait(60);
  expect(h.view.message).toBe("");
  h.view.message = "draft for B";
  h.view.input.set_value("draft for B");
  h.view.selectRepository("/repo-a", h.cx);
  await settled();
  await h.wait(60);
  expect(h.view.message).toBe("draft for A");
  expect(h.view.drafts.get(`[null,"/repo-b"]`)).toMatchObject({ message: "draft for B" });
});

test("patch path parsing decodes Git C quoting and requires the exact file", () => {
  const quoted = ['--- "a/dir/na\\tme.txt"', '+++ "b/dir/na\\tme.txt"'];
  expect(scm.patchPaths(quoted)).toEqual(["dir/na\tme.txt"]);
  expect(scm.patchTouchesPath(quoted, "dir/na\tme.txt")).toBe(true);
  expect(scm.patchTouchesPath(quoted, "dir")).toBe(false);
  expect(scm.patchPaths(["--- a/ lead.txt", "+++ b/ lead.txt"])).toEqual([" lead.txt"]);
  expect(scm.patchTouchesPath(["--- a/ lead.txt", "+++ b/ lead.txt"], "lead.txt")).toBe(false);
});

test("Composer submit event commits on primary+Enter and inserts a newline on Enter", async () => {
  const h = await panel({ "/repo-a": [{ raw: "M  app.ts\0" }] }, {}, false, 50, { hasHead: true });
  h.gitOps.length = 0;
  h.view.message = "commit from keyboard";
  h.view.input.set_value("commit from keyboard");
  h.view.input._emit("submit", { secondary: true }, h.cx);
  await settled();
  await h.wait(60);
  expect(h.gitOps.some((args) => args.includes("commit") && args.includes("commit from keyboard"))).toBe(true);

  h.view.message = "draft";
  h.view.input.set_value("draft");
  h.view.input._emit("submit", { secondary: false, shift: false }, h.cx);
  expect(h.view.input.value()).toBe("draft\n");
});

test("Native submit on a secondary composer resolves that repository's capabilities", async () => {
  const h = await panel({ "/repo-a": [{ raw: "" }] });
  h.view.repos.push({ root: "/repo-b", name: "b", branch: "dev", dirty: 1 });
  h.view.visibleRepos.add("/repo-b");
  h.view.repoSnapshots.set("/repo-b", {
    on: null, hasHead: true,
    groups: { merge: [], staged: [{ path: "b.txt", status: "M", add: 1, del: 0 }], changes: [] },
    files: [], loading: false,
  });
  const composer = h.view.ensureExtraComposer(h.view.sourceFor("/repo-b"));
  composer.message = "B message";
  composer.input.set_value("B message");
  const action = h.view.primaryActionForSource({ root: "/repo-b", on: null });
  expect(action.mode).toBe("commit-staged");
  expect(action.enabled).toBe(true);
  composer.input._emit("submit", { secondary: true }, h.cx);
  await settled();
  expect(h.gitOps.some((args) => args.includes("commit") && args.includes("B message"))).toBe(true);
});

test("Force Push keeps the repository and branch reviewed in the confirmation", async () => {
  const h = await panel({ "/repo-a": [{ raw: "" }], "/repo-b": [{ raw: "" }] }, {}, false, 50, { hasHead: true });
  h.view.branch = { name: "main", detached: false, upstream: "origin/main", ahead: 1, behind: 0 };
  h.view.headOid = "abc1234";
  h.view.confirmForcePush(h.cx);
  h.view.selectRepository("/repo-b", h.cx);
  h.view.branch = { name: "other", detached: false, upstream: "origin/other", ahead: 1, behind: 0 };
  h.opsCwd.length = 0;
  h.view.acceptConfirm(h.cx);
  await settled();
  await h.wait(60);
  expect(h.opsCwd.some((op) => op.cwd === "/repo-a" && op.args.includes("push") && op.args.includes("--force-with-lease"))).toBe(true);
  expect(h.opsCwd.some((op) => op.cwd === "/repo-b")).toBe(false);
});

test("Typing before the first status completes is not replaced by the saved draft", async () => {
  const slow = held();
  const h = await panel({ "/repo-a": [{ raw: " M late.txt\0", wait: slow.wait }] });
  h.view.drafts.set(`[null,"/repo-a"]`, { message: "old saved", amend: false });
  h.view.message = "typed while loading";
  h.view.input.set_value("typed while loading");
  slow.release();
  await settled();
  await h.wait(60);
  expect(h.view.message).toBe("typed while loading");
  expect(h.view.input.value()).toBe("typed while loading");
  expect(h.view.drafts.get(`[null,"/repo-a"]`)?.message).toBe("typed while loading");
});

test("A retained secondary composer picks up its repository draft when untouched", async () => {
  const h = await panel({ "/repo-a": [{ raw: "" }] });
  h.view.repos.push({ root: "/repo-b", name: "b", branch: "dev", dirty: 0 });
  h.view.visibleRepos.add("/repo-b");
  h.view.repoSnapshots.set("/repo-b", { on: null, hasHead: true, groups: { merge: [], staged: [], changes: [] }, files: [], loading: false });
  const composer = h.view.ensureExtraComposer(h.view.sourceFor("/repo-b"));
  composer.message = "old B";
  composer.input.set_value("old B");
  h.view.drafts.set(`[null,"/repo-b"]`, { message: "new B", amend: false });
  h.view.ensureExtraComposer(h.view.sourceFor("/repo-b"));
  expect(composer.message).toBe("new B");
  expect(composer.input.value()).toBe("new B");
});

test("Switching from a local space to a remote space does not leak local visibleRepos onto the remote machine", async () => {
  const h = await panel();
  expect(h.view.root).toBe("/repo-a");
  expect(h.view.visibleSources().map((s: any) => s.root)).toEqual(["/repo-a"]);

  h.askedOn.length = 0;
  await h.show("/remote-a", "devbox");
  expect(h.view.root).toBe("/remote-a");
  expect(h.view.on).toBe("devbox");
  // Local /repo-a must never be queried on the remote machine or shown with an error.
  expect(h.askedOn).toEqual([{ cwd: "/remote-a", on: "devbox" }]);
  expect(h.view.visibleSources().map((s: any) => [s.root, s.error ?? null])).toEqual([["/remote-a", null]]);

  // Legacy unscoped shared arrays are also ignored when opening a remote space.
  const remote = await panel({}, {}, false, 50, {
    cwd: "/remote-a",
    machine: "devbox",
    initialShared: { "changes.visibleRepos": ["/repo-a"] },
  });
  expect(remote.askedOn).toEqual([{ cwd: "/remote-a", on: "devbox" }]);
  expect(remote.view.visibleSources().map((s: any) => [s.root, s.error ?? null])).toEqual([["/remote-a", null]]);
});

test("Switching spaces on the same machine isolates each space's visible repositories and restores multi-selection", async () => {
  const h = await panel();
  expect(h.view.visibleSources().map((s: any) => s.root)).toEqual(["/repo-a"]);

  // Multi-select /repo-b in Space A.
  h.view.repos = [
    { root: "/repo-a", name: "repo-a", branch: "main" },
    { root: "/repo-b", name: "repo-b", branch: "dev" },
  ];
  h.view.clickRepo("/repo-b", { modifiers: { alt: true } }, h.cx);
  await settled();
  await h.wait(50);
  expect(h.view.visibleSources().map((s: any) => s.root)).toEqual(["/repo-a", "/repo-b"]);

  // Switching to Space B shows only Space B's repo, not Space A's selection.
  await h.show("/repo-b", null);
  expect(h.view.root).toBe("/repo-b");
  expect(h.view.visibleSources().map((s: any) => s.root)).toEqual(["/repo-b"]);

  // Switching back to Space A restores its multi-selection.
  await h.show("/repo-a", null);
  expect(h.view.root).toBe("/repo-a");
  expect([...h.view.visibleRepos]).toEqual(["/repo-a", "/repo-b"]);
});

test("Secondary repository snapshot failures report the git stderr detail", async () => {
  const h = await panel({ "/repo-b": [{ fail: true }] });
  h.view.repos = [
    { root: "/repo-a", name: "repo-a", branch: "main" },
    { root: "/repo-b", name: "repo-b", branch: "dev" },
  ];
  h.view.clickRepo("/repo-b", { modifiers: { alt: true } }, h.cx);
  await settled();
  await h.wait(60);
  const secondary = h.view.visibleSources().find((s: any) => s.root === "/repo-b");
  expect(secondary?.error).toContain("bad object HEAD");
});

test("Repository discovery stays scoped to the active space and excludes other open spaces", async () => {
  const h = await panel({}, {}, false, 50, {
    cwd: "/repo-a",
    machine: null,
    otherSpaces: [{ folder: "/repo-b", machine: null }],
  });
  await settled();
  await h.wait(50);
  expect(h.view.repos.map((r: any) => r.root)).toEqual(["/repo-a"]);
});

test("Revisiting a repository hydrates files, repos, and branch synchronously before background git status finishes", async () => {
  const revisit = held();
  const h = await panel({
    "/repo-a": [{ files: ["cached-a.txt"] }, { files: ["fresh-a.txt"], wait: revisit.wait }],
    "/repo-b": [{ files: ["b.txt"] }],
  }, {}, false, 50, { hasHead: true });
  expect(h.paths()).toEqual(["cached-a.txt"]);
  expect(h.view.repos.map((r: any) => r.root)).toEqual(["/repo-a"]);

  await h.show("/repo-b");
  expect(h.paths()).toEqual(["b.txt"]);

  // Switch back to /repo-a while its fresh git status is still in flight:
  // the cached view hydrates immediately on frame 0 without flashing empty.
  h.at.cwd = "/repo-a";
  h.view.refresh(h.cx);
  expect(h.view.root).toBe("/repo-a");
  expect(h.paths()).toEqual(["cached-a.txt"]);
  expect(h.view.repos.map((r: any) => r.root)).toEqual(["/repo-a"]);
  expect(h.view.branch.name).toBe("main");

  await settled();
  await h.wait(50);
  revisit.release();
  await settled();
  await h.wait(50);
  expect(h.paths()).toEqual(["fresh-a.txt"]);
});

test("Switching between subdirectories of the same repository keeps the current Changes view intact", async () => {
  const slowSubdir = held();
  const h = await panel({
    "/repo-a": [{ files: ["first.txt"] }, { files: ["second.txt"] }, { files: ["third.txt"], wait: slowSubdir.wait }],
  }, {}, false, 50, { hasHead: true });
  expect(h.paths()).toEqual(["first.txt"]);

  // Visit /repo-a/sub once so cwdRootCache learns /repo-a/sub -> /repo-a.
  await h.show("/repo-a/sub");
  expect(h.paths()).toEqual(["second.txt"]);

  // Switching back to /repo-a while git status is held keeps UI state intact (no blank wipe).
  h.at.cwd = "/repo-a";
  h.view.refresh(h.cx);
  expect(h.view.root).toBe("/repo-a");
  expect(h.paths()).toEqual(["second.txt"]);
  expect(h.view.repos.map((r: any) => r.root)).toEqual(["/repo-a"]);

  await settled();
  await h.wait(50);
  slowSubdir.release();
  await settled();
  await h.wait(50);
  expect(h.paths()).toEqual(["third.txt"]);
});

test("Cold load runs metadata in parallel with git status instead of waiting for status to finish first", async () => {
  const blockedStatus = held();
  const h = await panel({
    "/repo-a": [{ files: ["a.txt"], wait: blockedStatus.wait }],
  }, {}, false, 50, { hasHead: true });
  // Even while git status is still pending, loadRepoMeta has already run in parallel
  // and populated branch metadata instead of waiting behind repoStatus.
  expect(h.view.branch.name).toBe("main");
  expect(h.view.hasHead).toBe(true);

  blockedStatus.release();
  await settled();
  await h.wait(50);
  expect(h.paths()).toEqual(["a.txt"]);
  expect(h.view.repos.map((r: any) => r.root)).toEqual(["/repo-a"]);
});


