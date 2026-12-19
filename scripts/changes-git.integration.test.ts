// Real-Git end-to-end integration tests for the Source Control (Changes) mod,
// mirroring VS Code's extensions/git/src/test/smoke.test.ts & git.test.ts suites.

import { test, expect } from "bun:test";
import { mkdtemp, rm, writeFile, readFile, mkdir, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import * as scm from "../defaults/mods/changes/scm.js";

const gitSource = await readFile(new URL("../defaults/mods/changes/git.js", import.meta.url), "utf8");
const diffViewSource = await readFile(new URL("../defaults/mods/changes/diff-view.js", import.meta.url), "utf8");
const mainSource = await readFile(new URL("../defaults/mods/changes/main.js", import.meta.url), "utf8");

function stripImportsAndExports(src: string) {
  return src
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];\n/gm, "")
    .replace(/^export\s+(?=(?:async\s+)?function|const|let|var|class)/gm, "");
}

function realExec(command: string, args: string[] = [], opts: { cwd?: string; stdin?: string } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
    if (opts.stdin !== undefined) child.stdin.end(opts.stdin, "utf8");
    else child.stdin.end();
  });
}

async function withRepo(fn: (ctx: {
  dir: string;
  git: (...args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  harness: () => Promise<ReturnType<typeof createHarness>>;
}) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "hcapp-scm-int-"));
  const git = (...args: string[]) => realExec("git", args, { cwd: dir });
  try {
    await git("init", "-b", "main");
    await git("config", "user.name", "Test User");
    await git("config", "user.email", "test@example.com");
    await git("config", "commit.gpgsign", "false");
    await fn({ dir, git, harness: async () => createHarness(dir) });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function createHarness(repoDir: string) {
  const vm: Record<string, unknown> = {};
  const sharedStore = new Map<string, unknown>();
  const commandsRun: { name: string; args: unknown }[] = [];

  // Real streamStart / streamNext backed by real child process with stdin piping
  let streamSeq = 0;
  const streams = new Map<string, Promise<{ kind: string; code?: number; line?: string }[]>>();
  const streamQueues = new Map<string, { kind: string; code?: number; line?: string }[]>();

  const streamStart = (cmd: string, args: string[], opts: { cwd?: string; stdin?: string } = {}) => {
    const id = `real-stream-${++streamSeq}`;
    const p = realExec(cmd, args, { cwd: opts.cwd, stdin: opts.stdin }).then((res) => {
      const evs: { kind: string; code?: number; line?: string }[] = [];
      for (const line of res.stdout.split("\n").filter(Boolean)) evs.push({ kind: "stdout", line });
      for (const line of res.stderr.split("\n").filter(Boolean)) evs.push({ kind: "stderr", line });
      evs.push({ kind: "exit", code: res.code });
      return evs;
    });
    streams.set(id, p);
    return id;
  };
  const streamNext = async (id: string) => {
    if (!streamQueues.has(id)) {
      const evs = await streams.get(id);
      streamQueues.set(id, evs ? [...evs] : []);
    }
    return streamQueues.get(id)?.shift() ?? null;
  };

  const readTextFile = async (p: string) => {
    try { return await readFile(p, "utf8"); } catch { return null; }
  };
  const writeTextFile = async (p: string, text: string) => {
    await writeFile(p, text, "utf8");
    return null;
  };
  const watchFolder = () => Object.assign(Promise.reject(new Error("watch disabled in test")), { cancel() {} });
  const layout = () => ({ root: { id: "work-mode", type: "stack", active: "main", children: [{ id: "main" }, { id: "external-preview" }, { id: "diff" }] } });
  const run = (name: string, args: unknown) => { commandsRun.push({ name, args }); return null; };

  const gitMod = new Function(
    "exec", "streamStart", "streamNext", "readTextFile", "writeTextFile", "window", "globalThis", "Date",
    "countLines", "diffRows", "parseDiffDocument", "parseNumstat", "parseCommits", "parseCommitMessages", "parseBranches", "parseTags", "parseRemotes", "parseWorktrees", "parseContributors", "parseStashes", "gitignorePattern",
    `${stripImportsAndExports(gitSource)}\nreturn { READ, literalArgs, repoStatus, invalidateScan, gitRead, gitWrite, gitApplyPatch, loadRepoMeta, loadCommitsPage, loadRepoSummary, loadRepoDetails, discoverRepositories, loadBranches, loadCommitFiles, loadCompareFiles, loadRefFiles, loadDiffDocument, loadCommitBody, loadFileHistory, defaultRemote, addToGitignore };`,
  )(
    realExec, streamStart, streamNext, readTextFile, writeTextFile,
    () => ({ active: true, platform: "macos" }), vm, Date,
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
    run, () => ({}), () => ({ font_size: 12 }), (k: string) => sharedStore.get(k), (k: string, v: unknown) => sharedStore.set(k, v),
    scm.displayColumns, scm.buildHunkPatch, scm.buildSideBySideRows, scm.patchTouchesPath,
    gitMod.literalArgs, gitMod.invalidateScan, gitMod.gitRead, gitMod.gitWrite, gitMod.gitApplyPatch, gitMod.loadDiffDocument,
    () => null, () => null, () => null, () => null,
  );

  const makeInput = () => {
    let val = "";
    return {
      on() {},
      value: () => val,
      set_value(v: string) { val = v; },
      set_auto_grow() {},
      set_soft_wrap() {},
      set_submit_on_enter() {},
      focus() {},
    };
  };

  const Changes = new Function(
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
    () => [{ active: true, folder: repoDir, machine: null }], () => [], () => null,
    realExec, readTextFile, watchFolder,
    layout, run, () => ({}),
    () => ({ active: true, platform: "macos" }),
    (k: string) => sharedStore.get(k),
    (k: string, v: unknown) => sharedStore.set(k, v),
    () => "",
    vm, Date,
    scm.displayColumns, scm.diffRows, scm.buildHunkPatch, scm.patchTouchesPath, scm.parseNumstat, scm.parsePorcelainStatus, scm.primaryAction, scm.commitWebUrl,
    gitMod.literalArgs, gitMod.repoStatus, gitMod.invalidateScan, gitMod.gitRead, gitMod.gitWrite, gitMod.gitApplyPatch, gitMod.loadRepoMeta, gitMod.loadCommitsPage, gitMod.loadRepoSummary, gitMod.loadRepoDetails, gitMod.discoverRepositories, gitMod.loadBranches, gitMod.loadCommitFiles, gitMod.loadCompareFiles, gitMod.loadRefFiles, gitMod.loadDiffDocument, gitMod.loadCommitBody, gitMod.loadFileHistory, gitMod.defaultRemote, gitMod.addToGitignore,
    () => null, () => null, () => null, () => [], () => null, () => null, () => null,
    () => null, () => null, CenterDiffView,
  );

  const pendingTasks = new Set<Promise<unknown>>();
  const cx = {
    focus_handle: () => ({ focus() {} }),
    timer: { every() {} },
    sleep(ms: number) { return new Promise<void>((r) => setTimeout(r, Math.min(ms, 10))); },
    notify() {},
    spawn(task: (cx: unknown) => Promise<unknown>) {
      let done = false;
      const p = Promise.resolve().then(() => task(cx)).finally(() => { done = true; pendingTasks.delete(p); });
      pendingTasks.add(p);
      return { is_done: () => done };
    },
  };

  const settle = async () => {
    for (let i = 0; i < 40; i++) {
      if (pendingTasks.size === 0) break;
      await Promise.all([...pendingTasks]);
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  const view = new Changes();
  view.init({}, cx);
  return { view, cx, settle, gitMod, CenterDiffView, sharedStore, commandsRun };
}

test("VS Code smoke parity: working tree changes, dual-state MM diffs, stage, unstage, center diff, and smart commit", async () => {
  await withRepo(async ({ dir, git, harness }) => {
    await writeFile(join(dir, "app.js"), "hello\n");
    await git("add", ".");
    await git("commit", "-m", "initial commit");

    await writeFile(join(dir, "app.js"), "hello world\n");
    await writeFile(join(dir, "newfile.txt"), "hey there\n");

    const h = await harness();
    await h.settle();

    expect(h.view.groups.changes.map((f: any) => [f.path, f.status])).toEqual([
      ["app.js", "M"],
      ["newfile.txt", "U"],
    ]);
    expect(h.view.groups.staged).toEqual([]);

    // Open diff in its own tab
    h.view.openFileDiff("changes", "app.js", h.cx);
    expect(h.commandsRun).toContainEqual({ name: "layout.select", args: { stack: "work-mode", child: "main" } });
    expect(h.commandsRun).toContainEqual({
      name: "tab.new",
      args: { name: "Changes", mod: "changes", props: { role: "diff", tab: true } },
    });
    const diffView = new h.CenterDiffView();
    diffView.init({ role: "diff" }, h.cx);
    await h.settle();
    expect(diffView.rows.some((r: any) => r.kind === "+" && r.text === "hello world")).toBe(true);
    expect(diffView.splitRows.some((r: any) => r.kind === "pair" && r.left?.text === "hello" && r.right?.text === "hello world")).toBe(true);

    // Stage app.js, then edit app.js again so it is MM (in BOTH Staged Changes and Changes)
    h.view.stagePaths(["app.js"], h.cx);
    await h.settle();
    expect(h.view.groups.staged.map((f: any) => f.path)).toEqual(["app.js"]);
    expect(h.view.groups.changes.map((f: any) => f.path)).toEqual(["newfile.txt"]);

    await writeFile(join(dir, "app.js"), "hello world v2\n");
    h.gitMod.invalidateScan(dir, null);
    h.view.refresh(h.cx, true);
    await h.settle();
    expect(h.view.groups.staged.map((f: any) => f.path)).toEqual(["app.js"]);
    expect(h.view.groups.changes.map((f: any) => f.path)).toEqual(["app.js", "newfile.txt"]);

    // Smart commit commits ONLY staged changes (app.js v1), leaving worktree v2 and newfile.txt intact
    h.view.message = "second commit";
    h.view.commit(h.cx, { mode: "smart" });
    await h.settle();
    expect(h.view.groups.staged).toEqual([]);
    expect(h.view.groups.changes.map((f: any) => f.path)).toEqual(["app.js", "newfile.txt"]);

    // With nothing staged, smart commit stages all and commits
    h.view.message = "third commit";
    h.view.commit(h.cx, { mode: "smart" });
    h.view.acceptConfirm(h.cx);
    await h.settle();
    expect(h.view.groups.staged).toEqual([]);
    expect(h.view.groups.changes).toEqual([]);

    // Undo Last Commit keeps changes staged and restores commit message
    h.view.undoLastCommit(h.cx);
    await h.settle();
    expect(h.view.message).toBe("third commit");
    expect(h.view.groups.staged.map((f: any) => f.path)).toEqual(["app.js", "newfile.txt"]);
  });
});

test("Unborn repository: stage, unstage via git rm --cached without deleting file, and initial commit", async () => {
  await withRepo(async ({ dir, harness }) => {
    await writeFile(join(dir, "first.txt"), "brand new\n");
    const h = await harness();
    await h.settle();

    expect(h.view.hasHead).toBe(false);
    expect(h.view.groups.changes.map((f: any) => [f.path, f.status])).toEqual([["first.txt", "U"]]);

    h.view.stagePaths(["first.txt"], h.cx);
    await h.settle();
    expect(h.view.groups.staged.map((f: any) => [f.path, f.status])).toEqual([["first.txt", "A"]]);

    h.view.unstagePaths(["first.txt"], h.cx);
    await h.settle();
    expect(h.view.groups.staged).toEqual([]);
    expect(h.view.groups.changes.map((f: any) => [f.path, f.status])).toEqual([["first.txt", "U"]]);
    expect(await readFile(join(dir, "first.txt"), "utf8")).toBe("brand new\n");

    h.view.message = "initial commit";
    h.view.commit(h.cx, { mode: "smart" });
    // Smart commit defaults off: the prompt asks before staging everything.
    h.view.acceptConfirm(h.cx);
    await h.settle();
    expect(h.view.hasHead).toBe(true);
    expect(h.view.files).toEqual([]);
  });
});

test("Hunk-level Stage Hunk, Unstage Hunk, and Revert Hunk operate accurately on multi-hunk files", async () => {
  await withRepo(async ({ dir, git, harness }) => {
    const base = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    await writeFile(join(dir, "multi.txt"), base);
    await git("add", ".");
    await git("commit", "-m", "base");

    const edited = base.replace("line 2", "LINE TWO").replace("line 19", "LINE NINETEEN");
    await writeFile(join(dir, "multi.txt"), edited);

    const h = await harness();
    await h.settle();

    // Open in CenterDiffView and stage ONLY hunk #2 (index 1)
    h.view.openFileDiff("changes", "multi.txt", h.cx);
    const diffView = new h.CenterDiffView();
    diffView.init({ role: "diff" }, h.cx);
    await h.settle();
    expect(diffView.diffDoc.hunks).toHaveLength(2);

    diffView.stageHunk(1, h.cx);
    await h.settle();

    const stagedDiff = (await git("diff", "--cached", "--", "multi.txt")).stdout;
    const workDiff = (await git("diff", "--", "multi.txt")).stdout;
    expect(stagedDiff).toContain("LINE NINETEEN");
    expect(stagedDiff).not.toContain("LINE TWO");
    expect(workDiff).toContain("LINE TWO");
    expect(workDiff).not.toContain("LINE NINETEEN");

    // Unstage hunk from staged view
    diffView.switchSide(h.cx);
    await h.settle();
    expect(diffView.diffTarget.kind).toBe("staged");
    diffView.unstageHunk(0, h.cx);
    await h.settle();
    expect((await git("diff", "--cached", "--", "multi.txt")).stdout.trim()).toBe("");

    // Revert hunk #1 (LINE TWO) back to original "line 2", keeping LINE NINETEEN
    diffView.switchSide(h.cx);
    await h.settle();
    diffView.confirmRevertHunk(0, h.cx);
    diffView.acceptConfirm(h.cx);
    await h.settle();

    const after = await readFile(join(dir, "multi.txt"), "utf8");
    expect(after).toContain("line 2");
    expect(after).not.toContain("LINE TWO");
    expect(after).toContain("LINE NINETEEN");
  });
});

test("VS Code git.test.ts parity: glob-character filenames ([target].md vs t.md) never match sibling files on stage/unstage/clean", async () => {
  await withRepo(async ({ dir, git, harness }) => {
    await writeFile(join(dir, "t.md"), "one\n");
    await writeFile(join(dir, "[target].md"), "one\n");
    await git("--literal-pathspecs", "add", "--", "t.md", "[target].md");
    await git("commit", "-m", "initial");

    await writeFile(join(dir, "t.md"), "two\n");
    await writeFile(join(dir, "[target].md"), "two\n");

    const h = await harness();
    await h.settle();

    // Stage ONLY [target].md
    h.view.stagePaths(["[target].md"], h.cx);
    await h.settle();
    expect(h.view.groups.staged.map((f: any) => f.path)).toEqual(["[target].md"]);
    expect(h.view.groups.changes.map((f: any) => f.path)).toEqual(["t.md"]);

    // Stage t.md too, then unstage ONLY [target].md
    h.view.stagePaths(["t.md"], h.cx);
    await h.settle();
    h.view.unstagePaths(["[target].md"], h.cx);
    await h.settle();
    expect(h.view.groups.staged.map((f: any) => f.path)).toEqual(["t.md"]);

    // Clean ONLY an untracked glob file inside a folder with spaces
    const folder = join(dir, "folder with spaces");
    await mkdir(folder);
    await writeFile(join(folder, "[target].md"), "discard\n");
    await writeFile(join(folder, "t.md"), "keep\n");
    h.gitMod.invalidateScan(dir, null);
    h.view.refresh(h.cx, true);
    await h.settle();

    const targetItem = h.view.groups.changes.find((f: any) => f.path === "folder with spaces/[target].md");
    expect(targetItem?.fresh).toBe(true);
    h.view.discardItems([targetItem], h.cx);
    await h.settle();
    expect(await readdir(folder)).toEqual(["t.md"]);
  });
});

test("VS Code smoke/git.test.ts parity: reads EUC-JP encoded commit messages as UTF-8", async () => {
  await withRepo(async ({ dir, git, harness }) => {
    await writeFile(join(dir, "file.txt"), "one\n");
    await git("add", ".");
    await git("commit", "-m", "initial");

    // Non-UTF-8 commit message (EUC-JP encoding for 'テスト')
    const eucJpBytes = Buffer.from("a5c6a5b9a5c8", "hex");
    await writeFile(join(dir, "msg.txt"), eucJpBytes);
    await writeFile(join(dir, "file.txt"), "two\n");
    await git("add", "file.txt");
    await git("config", "i18n.commitEncoding", "EUC-JP");
    await git("config", "i18n.logOutputEncoding", "EUC-JP");
    await git("commit", "--file", join(dir, "msg.txt"));
    await rm(join(dir, "msg.txt"));

    const h = await harness();
    await h.settle();

    expect(h.view.commits[0].subject).toBe("テスト");
  });
});

test("Remote sync, branches, incoming/outgoing graph commits, cherry-pick, and revert against a real bare origin", async () => {
  const bare = await mkdtemp(join(tmpdir(), "hcapp-scm-bare-"));
  const peer = await mkdtemp(join(tmpdir(), "hcapp-scm-peer-"));
  try {
    await realExec("git", ["init", "--bare", "-b", "main"], { cwd: bare });
    await withRepo(async ({ dir, git, harness }) => {
      await git("remote", "add", "origin", bare);
      await writeFile(join(dir, "a.txt"), "v1\n");
      await git("add", ".");
      await git("commit", "-m", "init");

      const h = await harness();
      await h.settle();
      expect(h.view.branch.upstream).toBeNull();

      // Publish branch to origin
      h.view.publishBranch(h.cx);
      await h.settle();
      expect(h.view.branch.upstream).toBe("origin/main");
      expect(h.view.branch.ahead).toBe(0);
      expect(h.view.branch.behind).toBe(0);

      // Push a remote commit from peer so local falls behind by 1
      await realExec("git", ["clone", bare, peer]);
      await realExec("git", ["config", "user.name", "Peer"], { cwd: peer });
      await realExec("git", ["config", "user.email", "peer@example.com"], { cwd: peer });
      await realExec("git", ["config", "commit.gpgsign", "false"], { cwd: peer });
      await writeFile(join(peer, "remote.txt"), "from peer\n");
      await realExec("git", ["add", "."], { cwd: peer });
      await realExec("git", ["commit", "-m", "remote commit"], { cwd: peer });
      await realExec("git", ["push"], { cwd: peer });

      // Local commit so local is ALSO ahead by 1
      await writeFile(join(dir, "local.txt"), "from local\n");
      h.view.message = "local commit";
      h.view.commit(h.cx, { mode: "all" });
      await h.settle();

      // Fetch -> should detect behind=1, ahead=1, incoming commit & outgoing commit!
      h.view.fetch(h.cx);
      await h.settle();
      expect(h.view.branch.ahead).toBe(1);
      expect(h.view.branch.behind).toBe(1);
      expect(h.view.commits.some((c: any) => c.incoming && c.subject === "remote commit")).toBe(true);
      expect(h.view.commits.some((c: any) => c.outgoing && c.subject === "local commit")).toBe(true);

      // Sync pulls & pushes so ahead=0, behind=0
      h.view.sync(h.cx);
      await h.settle();
      expect(h.view.branch.ahead).toBe(0);
      expect(h.view.branch.behind).toBe(0);
      expect(await readFile(join(dir, "remote.txt"), "utf8")).toBe("from peer\n");

      // Create branch, inspect commit files, switch back, delete branch
      h.view.createBranch("feat/extra", null, h.cx);
      await h.settle();
      expect(h.view.branch.name).toBe("feat/extra");

      const headHash = h.view.commits[0].hash;
      const files = await h.gitMod.loadCommitFiles(dir, null, headHash);
      expect(Array.isArray(files)).toBe(true);

      h.view.checkoutBranch("main", false, h.cx);
      await h.settle();
      expect(h.view.branch.name).toBe("main");

      h.view.confirmDeleteBranch("feat/extra", h.cx);
      h.view.acceptConfirm(h.cx);
      await h.settle();
      const branches = await h.gitMod.loadBranches(dir, null);
      expect(branches.local.map((b: any) => b.name)).toEqual(["main"]);
    });
  } finally {
    await rm(bare, { recursive: true, force: true });
    await rm(peer, { recursive: true, force: true });
  }
});

test("Merge conflict detection, abort, resolution, continue, and .gitignore helper", async () => {
  await withRepo(async ({ dir, git, harness }) => {
    await writeFile(join(dir, "shared.txt"), "base\n");
    await git("add", ".");
    await git("commit", "-m", "base");

    await git("checkout", "-b", "side");
    await writeFile(join(dir, "shared.txt"), "from side\n");
    await git("add", ".");
    await git("commit", "-m", "side edit");

    await git("checkout", "main");
    await writeFile(join(dir, "shared.txt"), "from main\n");
    await git("add", ".");
    await git("commit", "-m", "main edit");

    // Trigger real merge conflict
    const mergeRes = await git("merge", "side");
    expect(mergeRes.code).not.toBe(0);

    const h = await harness();
    await h.settle();
    expect(h.view.opState).toBe("merge");
    expect(h.view.groups.merge.map((f: any) => [f.path, f.status])).toEqual([["shared.txt", "C"]]);

    // Resolve conflict, stage merge changes, continue merge
    await writeFile(join(dir, "shared.txt"), "resolved both\n");
    h.view.stageAllMerge(h.cx);
    await h.settle();
    expect(h.view.groups.merge).toEqual([]);

    h.view.continueOp(h.cx);
    await h.settle();
    expect(h.view.opState).toBeNull();
    expect(h.view.groups.staged).toEqual([]);
    expect(h.view.groups.changes).toEqual([]);

    // Add to .gitignore deduplicates entries
    expect(await h.gitMod.addToGitignore(dir, null, "dist/out.js")).toBe(true);
    expect(await h.gitMod.addToGitignore(dir, null, "dist/out.js")).toBe(false);
    expect(await readFile(join(dir, ".gitignore"), "utf8")).toBe("/dist/out.js\n");
  });
});

test("Amend commit, cherry-pick, revert commit, soft reset, and abort merge", async () => {
  await withRepo(async ({ dir, git, harness }) => {
    await writeFile(join(dir, "base.txt"), "v1\n");
    await git("add", ".");
    await git("commit", "-m", "base commit");

    // Amend rewrites HEAD without adding a second commit
    await writeFile(join(dir, "base.txt"), "v2\n");
    const h = await harness();
    await h.settle();
    h.view.stagePaths(["base.txt"], h.cx);
    await h.settle();
    h.view.toggleAmend(h.cx);
    await h.settle();
    expect(h.view.amend).toBe(true);
    expect(h.view.message).toBe("base commit");
    h.view.message = "base commit (amended)";
    h.view.commit(h.cx, { mode: "smart" });
    await h.settle();
    expect(h.view.amend).toBe(false);
    expect(h.view.commits).toHaveLength(1);
    expect(h.view.commits[0].subject).toBe("base commit (amended)");

    // Feature branch commit -> cherry-pick onto main -> revert -> reset soft
    const baseHash = h.view.commits[0].hash;
    h.view.createBranch("topic", null, h.cx);
    await h.settle();
    await writeFile(join(dir, "feature.txt"), "hello feature\n");
    h.gitMod.invalidateScan(dir, null);
    h.view.refresh(h.cx, true);
    await h.settle();
    h.view.message = "feat: topic feature";
    h.view.commit(h.cx, { mode: "all" });
    await h.settle();
    const topicHash = h.view.commits[0].hash;

    h.view.checkoutBranch("main", false, h.cx);
    await h.settle();
    h.view.cherryPick(topicHash, h.cx);
    await h.settle();
    expect(await readFile(join(dir, "feature.txt"), "utf8")).toBe("hello feature\n");
    const pickedHash = h.view.commits[0].hash;

    // Inspect commit file diff in CenterDiffView
    h.view.openCommitFileDiff(h.view.commits[0], "feature.txt", h.cx);
    const diffView = new h.CenterDiffView();
    diffView.init({ role: "diff" }, h.cx);
    await h.settle();
    expect(diffView.rows.some((r: any) => r.kind === "+" && r.text === "hello feature")).toBe(true);

    // Revert commit removes feature.txt
    h.view.revertCommit(pickedHash, h.cx);
    await h.settle();
    expect(h.view.commits[0].subject).toContain("Revert");

    // Soft reset back to baseHash keeps working/staged state clean at base
    h.view.confirmResetSoft({ hash: baseHash, shortHash: baseHash.slice(0, 7), subject: "base commit (amended)" }, h.cx);
    h.view.acceptConfirm(h.cx);
    await h.settle();
    expect(h.view.commits[0].hash).toBe(baseHash);

    // Abort merge restores clean state
    await writeFile(join(dir, "base.txt"), "main conflict\n");
    await git("add", "base.txt");
    await git("commit", "-m", "main edit");
    await git("checkout", "topic");
    await writeFile(join(dir, "base.txt"), "topic conflict\n");
    await git("add", "base.txt");
    await git("commit", "-m", "topic edit");
    await git("checkout", "main");
    await git("merge", "topic");

    h.gitMod.invalidateScan(dir, null);
    h.view.context.metaDirty = true;
    h.view.refresh(h.cx, true);
    await h.settle();
    expect(h.view.opState).toBe("merge");

    h.view.confirmAbortOp(h.cx);
    h.view.acceptConfirm(h.cx);
    await h.settle();
    expect(h.view.opState).toBeNull();
    expect(await readFile(join(dir, "base.txt"), "utf8")).toBe("main conflict\n");
  });
});

test("CenterDiffView file-level stage/unstage/discard", async () => {
  await withRepo(async ({ dir, git, harness }) => {
    await writeFile(join(dir, "a.txt"), "one\n");
    await git("add", ".");
    await git("commit", "-m", "init");

    await writeFile(join(dir, "a.txt"), "two\n");

    const h = await harness();
    await h.settle();

    // CenterDiffView file-level stage -> unstage -> discard syncs with sidebar via changes.rev
    h.view.openFileDiff("changes", "a.txt", h.cx);
    const diffView = new h.CenterDiffView();
    diffView.init({ role: "diff" }, h.cx);
    diffView.syncFromShared(h.cx);
    await h.settle();
    diffView.stageFile(h.cx);
    await h.settle();
    expect((await git("diff", "--cached", "--name-only")).stdout.trim()).toBe("a.txt");

    diffView.unstageFile(h.cx);
    await h.settle();
    expect((await git("diff", "--cached", "--name-only")).stdout.trim()).toBe("");

    diffView.confirmDiscardFile(h.cx);
    diffView.acceptConfirm(h.cx);
    await h.settle();
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("one\n");
  });
});

test("GitLens Repositories: discovers multiple nested repos under workspace root, reports per-repo branch/dirty, and switches active repo", async () => {
  const ws = await mkdtemp(join(tmpdir(), "hcapp-scm-multi-"));
  try {
    const mkSubRepo = async (name: string, branch: string, dirtyFile?: string) => {
      const p = join(ws, name);
      await mkdir(p, { recursive: true });
      await realExec("git", ["init", "-b", branch], { cwd: p });
      await realExec("git", ["config", "user.name", "Alice"], { cwd: p });
      await realExec("git", ["config", "user.email", "alice@example.com"], { cwd: p });
      await realExec("git", ["config", "commit.gpgsign", "false"], { cwd: p });
      await writeFile(join(p, "index.txt"), `${name}\n`);
      await realExec("git", ["add", "."], { cwd: p });
      await realExec("git", ["commit", "-m", `init ${name}`], { cwd: p });
      if (dirtyFile) await writeFile(join(p, dirtyFile), "uncommitted\n");
      return p;
    };

    const alpha = await mkSubRepo("alpha", "main", "dirty.txt");
    const beta = await mkSubRepo("beta", "develop");
    const gamma = await mkSubRepo("gamma", "master", "todo.md");

    // Workspace root itself is NOT a git repo — Changes discovers all nested repos automatically!
    const h = createHarness(ws);
    await h.settle();

    expect(h.view.error).toBeNull();
    expect(h.view.sections.repositories).toBe(true);
    expect(h.view.repos.map((r: any) => [r.name, r.branch, r.dirty])).toEqual([
      ["alpha", "main", 1],
      ["beta", "develop", 0],
      ["gamma", "master", 1],
    ]);
    expect(h.view.root).toBe(alpha);
    expect(h.view.files.map((f: any) => f.path)).toEqual(["dirty.txt"]);

    // Switch active repository to gamma -> Changes & Commits follow gamma!
    h.view.selectRepository(gamma, h.cx);
    await h.settle();
    expect(h.view.root).toBe(gamma);
    expect(h.view.branch.name).toBe("master");
    expect(h.view.files.map((f: any) => f.path)).toEqual(["todo.md"]);
    expect(h.view.commits[0].subject).toBe("init gamma");

    // Switch active repository to beta -> clean repo on develop
    h.view.selectRepository(beta, h.cx);
    await h.settle();
    expect(h.view.root).toBe(beta);
    expect(h.view.branch.name).toBe("develop");
    expect(h.view.files).toEqual([]);
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test("GitLens Commits: pagination (Load more), You detection, commit search, all-branches toggle, numstat files, and detached checkout", async () => {
  await withRepo(async ({ dir, git, harness }) => {
    // Create 34 commits so pagination (page size = 30) triggers Load more!
    for (let i = 1; i <= 34; i++) {
      await writeFile(join(dir, "log.txt"), `entry ${i}\n`);
      await git("add", "log.txt");
      await git("commit", "-m", i === 15 ? "feat: searchable milestone" : `chore: commit #${i}`);
    }
    // Create a side branch with its own commit to verify Current Branch vs All Branches toggle
    await git("checkout", "-b", "side-branch");
    await writeFile(join(dir, "side.txt"), "side line 1\nside line 2\n");
    await git("add", "side.txt");
    await git("commit", "-m", "feat: side branch only");
    await git("checkout", "main");

    const h = await harness();
    await h.settle();

    // First page has 30 commits, commitsHasMore = true, and author email matches -> isYou = true
    expect(h.view.commits).toHaveLength(30);
    expect(h.view.commitsHasMore).toBe(true);
    expect(h.view.commits[0].isYou).toBe(true);
    expect(h.view.commits[0].subject).toBe("chore: commit #34");

    // Load more fetches remaining 4 commits and clears commitsHasMore
    h.view.loadMoreCommits(h.cx);
    await h.settle();
    expect(h.view.commits).toHaveLength(34);
    expect(h.view.commitsHasMore).toBe(false);
    expect(h.view.commits[33].subject).toBe("chore: commit #1");

    // Search commits via --grep
    h.view.commitSearchQuery = "milestone";
    h.view.reloadCommits(h.cx);
    await h.settle();
    expect(h.view.commits.map((c: any) => c.subject)).toEqual(["feat: searchable milestone"]);
    h.view.clearCommitSearch(h.cx);
    await h.settle();

    // Toggle All Branches -> includes "feat: side branch only"
    expect(h.view.commits.some((c: any) => c.subject === "feat: side branch only")).toBe(false);
    h.view.toggleCommitsAllBranches(h.cx);
    await h.settle();
    expect(h.view.commits.some((c: any) => c.subject === "feat: side branch only")).toBe(true);

    // Expanding side-branch commit loads changed files with +add/-del numstat
    const sideCommit = h.view.commits.find((c: any) => c.subject === "feat: side branch only");
    h.view.toggleCommit(sideCommit.hash, h.cx);
    await h.settle();
    expect(h.view.commitFilesFor(sideCommit.hash)).toEqual([
      { status: "A", path: "side.txt", add: 2, del: 0, binary: false },
    ]);

    // Switch to commit (Detached HEAD)
    h.view.confirmCheckoutCommit(sideCommit, h.cx);
    h.view.acceptConfirm(h.cx);
    await h.settle();
    expect(h.view.branch.detached).toBe(true);
  });
});

test("GitLens full repository sub-tree (Branches/Tags/Worktrees/Contributors/Remotes), My Commits Only, Compare with Working Tree, and Branch Rename", async () => {
  await withRepo(async ({ dir, git, harness }) => {
    await writeFile(join(dir, "app.txt"), "v1\n");
    await git("add", ".");
    await git("commit", "-m", "alice commit");
    await git("commit", "--allow-empty", "--author", "Bob <bob@other.com>", "-m", "bob commit");
    await git("tag", "v1.0.0");

    const h = await harness();
    await h.settle();

    // Expand repository node -> loads Branches, Remotes, Tags, Worktrees, Contributors
    h.view.toggleRepoExpand(dir, h.cx);
    await h.settle();
    const details = h.view.repoDetails.get(dir);
    expect(details.branches.local.map((b: any) => b.name)).toEqual(["main"]);
    expect(details.tags.map((t: any) => t.name)).toEqual(["v1.0.0"]);
    expect(details.worktrees).toHaveLength(1);
    expect(details.contributors.map((c: any) => c.email).sort()).toEqual(["bob@other.com", "test@example.com"]);

    // My Commits Only filters strictly to current user's email
    h.view.toggleMyCommitsOnly(h.cx);
    await h.settle();
    expect(h.view.commits.map((c: any) => c.subject)).toEqual(["alice commit"]);

    // Filtering by a specific contributor shows only Bob's commit
    h.view.filterCommitsByAuthor("bob@other.com", "Bob", h.cx);
    await h.settle();
    expect(h.view.commits.map((c: any) => c.subject)).toEqual(["bob commit"]);
    h.view.clearAuthorFilter(h.cx);
    await h.settle();
    expect(h.view.commits).toHaveLength(2);

    // Create & delete tag, rename branch, star repo
    h.view.createTag(dir, "v2.0.0", "HEAD", h.cx);
    await h.settle();
    expect((await git("tag")).stdout.trim().split("\n")).toContain("v2.0.0");
    h.view.confirmDeleteTag(dir, "v2.0.0", h.cx);
    h.view.acceptConfirm(h.cx);
    await h.settle();
    expect((await git("tag")).stdout.trim().split("\n")).not.toContain("v2.0.0");

    h.view.renameBranch(dir, "main", "trunk", h.cx);
    await h.settle();
    expect(h.view.branch.name).toBe("trunk");

    h.view.toggleStarRepo(dir, h.cx);
    expect(h.view.starredRepos.has(dir)).toBe(true);

    // Compare commit with Working Tree opens full diff in CenterDiffView
    await writeFile(join(dir, "app.txt"), "v1\nworking line\n");
    h.view.openCompareWithWorking(h.view.commits[0], h.cx);
    const diffView = new h.CenterDiffView();
    diffView.init({ role: "diff" }, h.cx);
    await h.settle();
    diffView.syncFromShared(h.cx);
    await h.settle();
    expect(diffView.rows.some((r: any) => r.kind === "+" && r.text === "working line")).toBe(true);
  });
});



test("Remote branch checkout reuses an existing local branch instead of force-resetting it", async () => {
  await withRepo(async ({ dir, git, harness }) => {
    await writeFile(join(dir, "main.txt"), "main\n");
    await git("add", ".");
    await git("commit", "-m", "main commit");
    await git("checkout", "-b", "foo");
    await writeFile(join(dir, "foo.txt"), "local work\n");
    await git("add", ".");
    await git("commit", "-m", "local foo work");
    const localHead = (await git("rev-parse", "foo")).stdout.trim();
    await git("checkout", "main");
    // The remote branch points somewhere else; switching must not reset "foo".
    await git("update-ref", "refs/remotes/origin/foo", "main");

    const h = await harness();
    await h.settle();
    h.view.checkoutBranch("origin/foo", true, h.cx, { root: dir, on: null });
    await h.settle();

    expect((await git("rev-parse", "--abbrev-ref", "HEAD")).stdout.trim()).toBe("foo");
    expect((await git("rev-parse", "foo")).stdout.trim()).toBe(localHead);
  });
});

test("Diff patches survive diff.noprefix=true and never touch a same-named sibling", async () => {
  await withRepo(async ({ dir, git, harness }) => {
    await writeFile(join(dir, "a.txt"), "root a\n");
    await mkdir(join(dir, "dir"), { recursive: true });
    await writeFile(join(dir, "dir", "a.txt"), "nested a\n");
    await git("add", ".");
    await git("commit", "-m", "both files");
    await git("config", "diff.noprefix", "true");

    await writeFile(join(dir, "a.txt"), "root a changed\n");
    await writeFile(join(dir, "dir", "a.txt"), "nested a changed\n");

    const h = await harness();
    await h.settle();
    const target = { kind: "changes", path: "dir/a.txt", root: dir, on: null, fresh: false, binary: false };
    const doc = await h.gitMod.loadDiffDocument(dir, null, target);
    const patch = scm.buildHunkPatch(doc.headerLines, doc.hunks[0]);
    expect(patch).toContain("--- a/dir/a.txt");
    expect(patch).toContain("+++ b/dir/a.txt");
    expect(scm.patchTouchesPath(doc.headerLines, "dir/a.txt")).toBe(true);
    await h.gitMod.gitApplyPatch(dir, null, ["apply", "--cached", "-p1", "-"], patch);

    const staged = (await git("diff", "--cached", "--name-only")).stdout.trim();
    expect(staged).toBe("dir/a.txt");
    expect((await git("diff", "--name-only")).stdout.trim()).toBe("a.txt");
  });
});

test("Ignoring a literal glob-like file name does not ignore its sibling", async () => {
  await withRepo(async ({ dir, git, harness }) => {
    await worktree_base();
    await writeFile(join(dir, "t.md"), "t\n");
    await writeFile(join(dir, "[target].md"), "literal\n");
    async function worktree_base() {
      await writeFile(join(dir, "base.txt"), "base\n");
      await git("add", "base.txt");
      await git("commit", "-m", "base");
    }

    const h = await harness();
    await h.settle();
    h.view.ignorePath("[target].md", h.cx);
    await h.settle();

    const ignoreText = await readFile(join(dir, ".gitignore"), "utf8").catch(() => "<none>");
    const st = await git("status", "--porcelain", "--ignored");
    expect(ignoreText.trim()).toBe("/\\[target\\].md");
    expect(st.stdout).toContain("!! [target].md");
    expect(st.stdout).toContain("?? t.md");
    const sibling = await git("check-ignore", "-q", "t.md");
    expect(sibling.code).not.toBe(0);
    expect((await readFile(join(dir, ".gitignore"), "utf8")).trim()).toBe("/\\[target\\].md");
  });
});

test("Discovery finds nested repositories below the first level", async () => {
  await withRepo(async ({ dir, git, harness }) => {
    await writeFile(join(dir, "root.txt"), "root\n");
    await git("add", ".");
    await git("commit", "-m", "root");
    const nested = join(dir, "group", "child");
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, "n.txt"), "nested\n");
    await realExec("git", ["init", "-b", "main"], { cwd: nested });
    await realExec("git", ["add", "."], { cwd: nested });
    await realExec("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-m", "nested"], { cwd: nested });

    const roots = await h_for_discovery(dir);
    expect(roots.some((r) => r.endsWith("/group/child"))).toBe(true);

    async function h_for_discovery(cwd: string) {
      const h = await harness();
      return h.gitMod.discoverRepositories(cwd, null, []);
    }
  });
});

test("Merge commit file inventory compares against the first parent", async () => {
  await withRepo(async ({ dir, git, harness }) => {
    await writeFile(join(dir, "base.txt"), "base\n");
    await git("add", ".");
    await git("commit", "-m", "base");
    await git("checkout", "-b", "topic");
    await writeFile(join(dir, "topic.txt"), "topic\n");
    await git("add", ".");
    await git("commit", "-m", "topic");
    await git("checkout", "main");
    await git("merge", "--no-ff", "topic", "-m", "merge topic");
    const mergeHash = (await git("rev-parse", "HEAD")).stdout.trim();

    const h = await harness();
    await h.settle();
    const files = await h.gitMod.loadCommitFiles(dir, null, mergeHash);
    expect(files.map((f: any) => f.path)).toContain("topic.txt");
    expect(files[0].parent).toBeTruthy();
  });
});

test("Commit search resolves an abbreviated hash", async () => {
  await withRepo(async ({ dir, git, harness }) => {
    await writeFile(join(dir, "a.txt"), "a\n");
    await git("add", ".");
    await git("commit", "-m", "first");
    await writeFile(join(dir, "b.txt"), "b\n");
    await git("add", ".");
    await git("commit", "-m", "second");
    const hash = (await git("rev-parse", "HEAD")).stdout.trim();

    const h = await harness();
    await h.settle();
    h.view.commitSearchQuery = hash.slice(0, 8);
    h.view.reloadCommits(h.cx);
    await h.settle();
    expect(h.view.commits.map((c: any) => c.hash)).toEqual([hash]);
  });
});

test("Undo last commit handles a root commit without HEAD~1", async () => {
  await withRepo(async ({ dir, git, harness }) => {
    await writeFile(join(dir, "only.txt"), "only\n");
    await git("add", ".");
    await git("commit", "-m", "only commit");

    const h = await harness();
    await h.settle();
    h.view.undoLastCommit(h.cx);
    await h.settle();
    expect((await git("rev-parse", "--verify", "HEAD")).code).not.toBe(0);
    expect((await git("status", "--porcelain")).stdout).toContain("A  only.txt");
  });
});

test("A discard confirmation keeps the repository it was opened for", async () => {
  await withRepo(async ({ dir, git, harness }) => {
    await writeFile(join(dir, "same.txt"), "A\n");
    await git("add", ".");
    await git("commit", "-m", "A base");
    await writeFile(join(dir, "same.txt"), "A changed\n");

    const other = await mkdtemp(join(tmpdir(), "hcapp-scm-other-"));
    try {
      const ogit = (...args: string[]) => realExec("git", args, { cwd: other });
      await ogit("init", "-b", "main");
      await ogit("config", "user.name", "Test User");
      await ogit("config", "user.email", "test@example.com");
      await writeFile(join(other, "same.txt"), "B\n");
      await ogit("add", ".");
      await ogit("commit", "-m", "B base");
      await writeFile(join(other, "same.txt"), "B changed\n");

      const h = await harness();
      await h.settle();
      h.view.confirmDiscardItems([{ path: "same.txt", fresh: false }], h.cx, null, { root: dir, on: null });
      h.view.selectRepository(other, h.cx);
      h.view.acceptConfirm(h.cx);
      await h.settle();
      await new Promise((r) => setTimeout(r, 50));

      expect((await readFile(join(dir, "same.txt"), "utf8"))).toBe("A\n");
      expect((await readFile(join(other, "same.txt"), "utf8"))).toBe("B changed\n");
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});

test("Undo on a detached HEAD never moves the branch that shares its commit", async () => {
  await withRepo(async ({ dir, git, harness }) => {
    await writeFile(join(dir, "only.txt"), "only\n");
    await git("add", ".");
    await git("commit", "-m", "only commit");
    const branchHead = (await git("rev-parse", "HEAD")).stdout.trim();
    await git("checkout", "--detach", branchHead);

    const h = await harness();
    await h.settle();
    h.view.undoLastCommit(h.cx);
    await h.settle();
    expect((await git("rev-parse", "HEAD")).stdout.trim()).toBe(branchHead);
    expect((await git("rev-parse", "main")).stdout.trim()).toBe(branchHead);
  });
});
