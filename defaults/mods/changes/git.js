// Git execution and repository metadata loaders for the Changes (Source Control) mod.
// Keeps read operations lock-free so folder watches never loop on .git index writes.

import { exec, streamStart, streamNext, readTextFile, writeTextFile, window } from "herdr";
import {
  countLines, diffRows, parseDiffDocument, parseNumstat, parseCommits, parseCommitMessages,
  parseBranches, parseTags, parseRemotes, parseWorktrees, parseContributors, parseStashes, gitignorePattern,
} from "./scm.js";

export const COMMIT_LOG_FORMAT = "%H%x1f%h%x1f%P%x1f%D%x1f%an%x1f%ae%x1f%at%x1f%ar%x1f%s%x1e";
export const COMMIT_PAGE_SIZE = 30;

// Shared across Files and Changes panels in one VM; host tasks belong to separate copies.
export const scans = globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map();

// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie)
// and force UTF-8 log output regardless of repo i18n.logOutputEncoding. Diff
// prefixes are pinned too: a user's `diff.noprefix` (or mnemonic prefixes)
// would make `git apply -p1` write a sibling file with a shortened name.
export const READ = [
  "--no-optional-locks",
  "-c", "core.fsmonitor=false",
  "-c", "diff.autoRefreshIndex=false",
  "-c", "i18n.logOutputEncoding=UTF-8",
  "-c", "diff.noprefix=false",
  "-c", "diff.mnemonicPrefix=false",
  "-c", "core.quotePath=false",
];

// Patch-producing diffs use these through `gitRead`; the matching apply strip
// is explicit (`-p1`) so a repository's configuration cannot change either end.
const DIFF_PREFIX_ARGS = [
  "--no-ext-diff", "--no-textconv", "--no-color",
  "--src-prefix=a/", "--dst-prefix=b/",
];

// Wraps git args with `--literal-pathspecs` so filenames containing glob characters
// (e.g. `[target].md` or `*`) never match sibling files during stage/unstage/discard/diff.
export function literalArgs(args) {
  return ["--literal-pathspecs", ...args];
}

export function invalidateScan(root, on) {
  scans.delete(JSON.stringify([on, root]));
}

export async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]), now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) scans.delete(key);
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable = scan?.status?.code === 0 && Date.now() < scan.pollAt
      && (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) return null;
      const next = {};
      let wakeDone = null;
      next.done = new Promise((resolve) => { wakeDone = resolve; });
      next.task = cx.spawn(async (cx) => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) { wakeDone?.(); return; }
        next.started = Date.now();
        try {
          next.status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on });
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now(), duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) scans.delete(repo);
          wakeDone?.();
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) {
      await (scan.done ? Promise.race([scan.done, cx.sleep(50)]) : cx.sleep(50));
    }
    if (!current()) return null;
    if (!scan.pollAt) continue; // The scanning copy closed or reloaded.
    return scan;
  }
  return null;
}

export async function gitRead(root, on, args) {
  return exec("git", [...READ, ...args], { cwd: root, on });
}

export async function gitWrite(root, on, args, timeout = 120_000) {
  const r = await exec("git", args, { cwd: root, on, timeout });
  if (r.code !== 0) {
    throw new Error((r.stderr || r.stdout || `git ${args[0]} failed (exit ${r.code})`).trim());
  }
  return r;
}

// Applies a unified diff patch via stdin using `streamStart`, working on local, WSL, and remote machines.
export async function gitApplyPatch(root, on, args, patch) {
  const id = streamStart("git", args, { cwd: root, on, stdin: patch });
  let code = -1;
  const stderr = [];
  const stdout = [];
  for (;;) {
    const ev = await streamNext(id);
    if (!ev) break;
    if (ev.kind === "stderr" && ev.line !== undefined) stderr.push(ev.line);
    else if (ev.kind === "stdout" && ev.line !== undefined) stdout.push(ev.line);
    else if (ev.kind === "error") throw new Error(ev.message || "git apply failed");
    else if (ev.kind === "exit") { code = ev.code ?? 0; break; }
  }
  if (code !== 0) {
    throw new Error((stderr.join("\n") || stdout.join("\n") || `git apply failed (exit ${code})`).trim());
  }
}

// Loads branch, upstream ahead/behind, active merge/rebase/cherry-pick state,
// and paginated GitLens commits (with `You` detection and `hasMore`).
const escapeGitRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export async function loadRepoMeta(root, on, { includeGraph = true, allBranches = false, author = "", pageSize = COMMIT_PAGE_SIZE } = {}) {
  const run = (args) => gitRead(root, on, args).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  const empty = { code: 1, stdout: "", stderr: "" };

  // Topological order keeps every parent below its children, which is what
  // layoutGraph assumes while it holds lanes open.
  const buildLogArgs = (effectiveAuthor) => {
    const args = ["log", "--topo-order", "-n", String(pageSize + 1), `--format=${COMMIT_LOG_FORMAT}`];
    if (allBranches) args.push("--all");
    if (effectiveAuthor && effectiveAuthor.trim()) args.push(`--author=<${escapeGitRegex(effectiveAuthor.trim())}>`);
    return args;
  };
  const needsEmailForLog = author === "__self__";

  // Run all independent Git reads in a single parallel batch instead of
  // serializing branch/upstream/rebase/log/messages/remote across 9 round-trips.
  const [
    symRef, headOidRes, upstreamRes,
    mergeHead, rebaseHead, cherryHead, revertHead, rebasePathsRes,
    emailRes, refNamesRes,
    countsRes, outRes, inRes,
    initialLogRes, messagesRes, remoteRes,
  ] = await Promise.all([
    run(["symbolic-ref", "--short", "HEAD"]),
    run(["rev-parse", "HEAD"]),
    run(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]),
    run(["rev-parse", "-q", "--verify", "MERGE_HEAD"]),
    run(["rev-parse", "-q", "--verify", "REBASE_HEAD"]),
    run(["rev-parse", "-q", "--verify", "CHERRY_PICK_HEAD"]),
    run(["rev-parse", "-q", "--verify", "REVERT_HEAD"]),
    window()?.platform === "windows"
      ? Promise.resolve(empty)
      : run(["rev-parse", "--git-path", "rebase-merge", "--git-path", "rebase-apply"]),
    run(["config", "user.email"]),
    run(["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"]),
    run(["rev-list", "--left-right", "--count", "@{u}...HEAD"]),
    includeGraph ? run(["rev-list", "@{u}..HEAD"]) : Promise.resolve(empty),
    includeGraph ? run(["log", "-n", "15", "--topo-order", `--format=${COMMIT_LOG_FORMAT}`, "HEAD..@{u}"]) : Promise.resolve(empty),
    includeGraph && !needsEmailForLog ? run(buildLogArgs(author)) : Promise.resolve(empty),
    run(["log", "-n", "20", "--format=%B%x1e"]),
    run(["remote", "get-url", "origin"]),
  ]);

  const localRefs = new Set();
  const remoteRefs = new Set();
  if (refNamesRes.code === 0) {
    for (const line of refNamesRes.stdout.split("\n")) {
      const ref = line.trim();
      if (ref.startsWith("refs/heads/")) localRefs.add(ref.slice("refs/heads/".length));
      else if (ref.startsWith("refs/remotes/")) remoteRefs.add(ref.slice("refs/remotes/".length));
    }
  }

  const userEmail = emailRes.code === 0 ? emailRes.stdout.trim() : "";
  const headOid = headOidRes.code === 0 ? headOidRes.stdout.trim() : "";
  const hasHead = Boolean(headOid);
  const detached = symRef.code !== 0 && hasHead;
  const branchName = symRef.code === 0
    ? symRef.stdout.trim()
    : hasHead
      ? headOid.slice(0, 7)
      : "";
  const upstream = upstreamRes.code === 0 ? upstreamRes.stdout.trim() : null;

  let ahead = 0, behind = 0;
  let outgoingHashes = new Set();
  let incomingStdout = "";

  if (hasHead && upstream) {
    if (countsRes.code === 0) {
      const [b, a] = countsRes.stdout.trim().split(/\s+/);
      behind = Number(b) || 0;
      ahead = Number(a) || 0;
    }
    if (outRes.code === 0) {
      outgoingHashes = new Set(outRes.stdout.split("\n").map((s) => s.trim()).filter(Boolean));
    }
    if (inRes.code === 0) incomingStdout = inRes.stdout;
  }

  let opState = null;
  if (rebaseHead.code === 0) opState = "rebase";
  else if (mergeHead.code === 0) opState = "merge";
  else if (cherryHead.code === 0) opState = "cherry-pick";
  else if (revertHead.code === 0) opState = "revert";

  const identityMissing = needsEmailForLog && !userEmail;
  const rebaseDirs = !opState && hasHead && rebasePathsRes.code === 0
    ? rebasePathsRes.stdout.split("\n").map((s) => s.trim()).filter(Boolean)
    : [];

  // Only two optional follow-ups remain, and both run together when needed:
  // interactive rebase sequencer dir check (1 shell call) and self-author log.
  const [rebaseDirRes, selfLogRes] = await Promise.all([
    rebaseDirs.length > 0 && window()?.platform !== "windows"
      ? exec("sh", ["-c", '[ -n "$1" ] && [ -d "$1" ] || { [ -n "$2" ] && [ -d "$2" ]; }', "sh", rebaseDirs[0] || "", rebaseDirs[1] || ""], { cwd: root, on }).catch(() => ({ code: 1 }))
      : Promise.resolve({ code: 1 }),
    includeGraph && hasHead && needsEmailForLog && !identityMissing
      ? run(buildLogArgs(userEmail))
      : Promise.resolve(null),
  ]);
  if (!opState && rebaseDirRes.code === 0) opState = "rebase";

  const logRes = !includeGraph || !hasHead || identityMissing
    ? empty
    : (needsEmailForLog ? (selfLogRes ?? empty) : initialLogRes);
  const graphError = includeGraph && hasHead && !identityMissing && logRes.code !== 0
    ? (logRes.stderr || "Could not read commit history")
    : "";

  const incomingCommits = incomingStdout ? parseCommits(incomingStdout, { incoming: true, userEmail, localRefs, remoteRefs }) : [];
  const parsedHead = logRes.code === 0 ? parseCommits(logRes.stdout, { outgoing: outgoingHashes, userEmail, localRefs, remoteRefs }) : [];
  const hasMoreCommits = parsedHead.length > pageSize;
  const headCommits = hasMoreCommits ? parsedHead.slice(0, pageSize) : parsedHead;

  return {
    hasHead,
    headOid,
    userEmail,
    outgoingHashes,
    branch: { name: branchName, detached, upstream, ahead, behind },
    opState,
    commits: [...incomingCommits, ...headCommits],
    identityMissing,
    graphError,
    headCommitCount: headCommits.length,
    hasMoreCommits,
    incomingCount: incomingCommits.length,
    messages: hasHead && messagesRes.code === 0 ? parseCommitMessages(messagesRes.stdout) : [],
    remoteUrl: remoteRes.code === 0 ? remoteRes.stdout.trim() : "",
  };
}

export async function loadCommitsPage(root, on, { skip = 0, pageSize = COMMIT_PAGE_SIZE, allBranches = false, userEmail = "", outgoing = new Set(), query = "", author = "" } = {}) {
  const q = (query ?? "").trim();
  const readRefs = async () => {
    const r = await gitRead(root, on, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"]).catch(() => ({ code: 1, stdout: "" }));
    const local = new Set(), remote = new Set();
    if (r.code === 0) {
      for (const line of r.stdout.split("\n")) {
        const ref = line.trim();
        if (ref.startsWith("refs/heads/")) local.add(ref.slice("refs/heads/".length));
        else if (ref.startsWith("refs/remotes/")) remote.add(ref.slice("refs/remotes/".length));
      }
    }
    return { local, remote };
  };
  // GitLens search resolves a full or abbreviated hash first; only a query that
  // is not a commit identifier falls back to the message grep.
  if (q && /^[0-9a-f]{4,40}$/i.test(q)) {
    const resolved = await gitRead(root, on, ["rev-parse", "--verify", `${q}^{commit}`]).catch(() => ({ code: 1, stdout: "" }));
    if (resolved.code === 0 && resolved.stdout.trim()) {
      const hash = resolved.stdout.trim();
      const row = await gitRead(root, on, ["log", "-n", "1", `--format=${COMMIT_LOG_FORMAT}`, hash]).catch(() => ({ code: 1, stdout: "" }));
      if (row.code === 0 && row.stdout) {
        const refs = await readRefs();
        return { commits: parseCommits(row.stdout, { outgoing, userEmail, localRefs: refs.local, remoteRefs: refs.remote }), hasMore: false, hashQuery: true };
      }
    }
  }
  if (author === "__self__" && !userEmail) {
    return { commits: [], hasMore: false, identityMissing: true };
  }
  const args = ["log", "--topo-order", "--skip", String(skip), "-n", String(pageSize + 1), `--format=${COMMIT_LOG_FORMAT}`];
  if (allBranches) args.push("--all");
  const effectiveAuthor = author === "__self__" ? userEmail : author;
  if (effectiveAuthor && effectiveAuthor.trim()) args.push(`--author=<${escapeGitRegex(effectiveAuthor.trim())}>`);
  if (q) {
    args.push("--regexp-ignore-case", `--grep=${q}`);
  }
  const r = await gitRead(root, on, args).catch((error) => ({ code: 1, stdout: "", stderr: String(error?.message ?? error) }));
  if (r.code !== 0) {
    return { commits: [], hasMore: false, error: (r.stderr || "Commit search failed").trim() };
  }
  const refs = await readRefs();
  const parsed = parseCommits(r.stdout, { outgoing, userEmail, localRefs: refs.local, remoteRefs: refs.remote });
  const hasMore = parsed.length > pageSize;
  return { commits: hasMore ? parsed.slice(0, pageSize) : parsed, hasMore };
}

// Loads GitLens Repositories sub-tree details (Branches, Remotes, Tags, Worktrees, Contributors).
export async function loadRepoDetails(root, on) {
  const run = (args) => gitRead(root, on, args).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  const [branches, remoteRes, tagRes, worktreeRes, contribRes, stashRes] = await Promise.all([
    loadBranches(root, on).catch(() => ({ local: [], remote: [] })),
    run(["remote", "-v"]),
    run(["tag", "--sort=-creatordate", "--format=%(refname:short)%1f%(objectname:short)%1f%(creatordate:short)%1f%(subject)"]),
    run(["worktree", "list", "--porcelain"]),
    run(["shortlog", "-sne", "HEAD"]),
    run(["stash", "list", "--format=%gd%x1f%gs%x1f%ci%x1e"]),
  ]);
  return {
    branches,
    remotes: remoteRes.code === 0 ? parseRemotes(remoteRes.stdout) : [],
    tags: tagRes.code === 0 ? parseTags(tagRes.stdout) : [],
    worktrees: worktreeRes.code === 0 ? parseWorktrees(worktreeRes.stdout) : [],
    contributors: contribRes.code === 0 ? parseContributors(contribRes.stdout) : [],
    stashes: stashRes.code === 0 ? parseStashes(stashRes.stdout) : [],
  };
}

export async function loadRepoSummary(root, on, knownDirty = null) {
  const run = (args) => gitRead(root, on, args).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  const [symRef, headCheck, upstreamRes, statusRes, countsRes] = await Promise.all([
    run(["symbolic-ref", "--short", "HEAD"]),
    run(["rev-parse", "--short", "HEAD"]),
    run(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]),
    knownDirty === null
      ? exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root, on }).catch(() => ({ code: 1, stdout: "" }))
      : Promise.resolve(null),
    run(["rev-list", "--left-right", "--count", "@{u}...HEAD"]),
  ]);
  const branch = symRef.code === 0 ? symRef.stdout.trim() : headCheck.code === 0 ? headCheck.stdout.trim() : "HEAD";
  const upstream = upstreamRes.code === 0 ? upstreamRes.stdout.trim() : null;
  let ahead = 0, behind = 0;
  if (upstream && countsRes.code === 0) {
    const [b, a] = countsRes.stdout.trim().split(/\s+/);
    behind = Number(b) || 0;
    ahead = Number(a) || 0;
  }
  const dirty = knownDirty !== null
    ? knownDirty
    : statusRes?.code === 0
      ? statusRes.stdout.split("\0").filter(Boolean).length
      : 0;
  const trimmed = root.replace(/[\\/]+$/, "");
  const name = trimmed.split(/[\\/]/).pop() || trimmed;
  return { root, name, branch, upstream, ahead, behind, dirty };
}

// Discovers Git repositories under `cwd` (current repo + up to 2 nested levels) and any explicit extra folders.
export async function discoverRepositories(cwd, on, extraFolders = [], { knownRoot = null } = {}) {
  const roots = new Set();
  const ordered = [];
  const addRoot = (p) => {
    const clean = (p ?? "").trim().replace(/\/+$/, "");
    if (!clean || roots.has(clean)) return;
    roots.add(clean);
    ordered.push(clean);
  };

  if (knownRoot) addRoot(knownRoot);

  if (cwd) {
    // Scan immediate and second-level child folders for nested git repos (e.g.
    // monorepo/workspace root). The script always exits 0: hitting the cap is a
    // partial result, not a failure. Windows' default shell has no `sh`, so
    // there the current/extra folder repositories are the supported inventory.
    const scanScript = 'n=0; for d in "$1"/*/.git "$1"/*/*/.git; do [ -e "$d" ] || continue; p=${d%/.git}; case "$p" in */node_modules/*|*/target/*|*/vendor/*|*/.git/*) continue ;; esac; printf "%s\\n" "$p"; n=$((n+1)); [ "$n" -ge 32 ] && break; done; exit 0';
    const [top, scan] = await Promise.all([
      knownRoot
        ? Promise.resolve({ code: 0, stdout: "" })
        : exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => ({ code: 1, stdout: "" })),
      window()?.platform === "windows"
        ? Promise.resolve({ code: 1, stdout: "" })
        : exec("sh", ["-c", scanScript, "scm-repos", cwd], { on }).catch(() => ({ code: 1, stdout: "" })),
    ]);
    if (!knownRoot && top.code === 0 && top.stdout.trim()) addRoot(top.stdout.trim());
    if (scan.code === 0 && scan.stdout) {
      for (const line of scan.stdout.split("\n")) {
        const p = line.trim();
        // Guard against unrelated mock `sh` output: real paths must be absolute or contain a slash.
        if (p && p.startsWith("/") && !p.includes("\0")) addRoot(p);
      }
    }
  }

  for (const folder of extraFolders) {
    if (!folder || ordered.length >= 32) break;
    const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, on }).catch(() => ({ code: 1, stdout: "" }));
    if (top.code === 0 && top.stdout.trim()) addRoot(top.stdout.trim());
  }

  return ordered;
}

export async function loadBranches(root, on) {
  const r = await gitRead(root, on, [
    "for-each-ref",
    "--format=%(refname)%1f%(refname:short)%1f%(HEAD)%1f%(upstream:short)%1f%(upstream:track)%1f%(objectname:short)%1f%(subject)",
    "refs/heads",
    "refs/remotes",
  ]);
  if (r.code !== 0) return { local: [], remote: [] };
  return parseBranches(r.stdout);
}

export async function loadCommitFiles(root, on, hash) {
  // A merge commit has no single diff-tree result. Compare it with its first
  // parent explicitly so the file list is neither empty nor a combined diff.
  const parentsRes = await gitRead(root, on, ["rev-list", "--parents", "-n", "1", hash]).catch(() => ({ code: 1, stdout: "" }));
  const parentFields = parentsRes.code === 0 ? parentsRes.stdout.trim().split(/\s+/).filter(Boolean) : [];
  const firstParent = parentFields.length > 1 ? parentFields[1] : null;
  const range = firstParent ? [firstParent, hash] : [hash];
  const [statusRes, numstatRes] = await Promise.all([
    gitRead(root, on, firstParent
      ? ["diff", "--name-status", "-r", "-z", "--no-renames", "--no-ext-diff", ...range]
      : ["diff-tree", "--no-commit-id", "--name-status", "-r", "-z", "--root", "--no-renames", hash]),
    gitRead(root, on, firstParent
      ? ["diff", "--numstat", "-r", "-z", "--no-renames", "--no-ext-diff", ...range]
      : ["diff-tree", "--no-commit-id", "--numstat", "-r", "-z", "--root", "--no-renames", hash]),
  ]);
  if (statusRes.code !== 0) return [];
  const stats = numstatRes.code === 0 ? parseNumstat(numstatRes.stdout) : {};
  const parts = statusRes.stdout.split("\0");
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i];
    const path = parts[i + 1];
    if (!status || !path) continue;
    const st = stats[path] ?? { add: 0, del: 0, binary: false };
    const entry = { status: status[0], path, add: st.add, del: st.del, binary: st.binary };
    // Only a merge needs the explicit parent for its diff document.
    if (parentFields.length > 2) entry.parent = firstParent;
    files.push(entry);
  }
  return files;
}

// The changed-file inventory of "compare a commit with the working tree", so
// the multi-file diff steps through real files instead of parsing one aggregate
// patch as if it described a single file.
export async function loadCompareFiles(root, on, hash) {
  const run = (args) => gitRead(root, on, args).catch(() => ({ code: 1, stdout: "" }));
  const [statusRes, numstatRes, statusWork] = await Promise.all([
    run(["diff", "--name-status", "-r", "-z", "--no-renames", "--no-ext-diff", hash]),
    run(["diff", "--numstat", "-r", "-z", "--no-renames", "--no-ext-diff", hash]),
    run(["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
  ]);
  if (statusRes.code !== 0) return [];
  const stats = numstatRes.code === 0 ? parseNumstat(numstatRes.stdout) : {};
  const parts = statusRes.stdout.split("\0");
  const entries = [];
  const seen = new Set();
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i];
    const path = parts[i + 1];
    if (!status || !path || seen.has(path)) continue;
    seen.add(path);
    const st = stats[path] ?? { add: 0, del: 0, binary: false };
    entries.push({
      kind: "compare-working-file", hash, path, status: status[0], add: st.add, del: st.del, binary: st.binary,
    });
  }
  // `git diff <commit>` does not include untracked files; VS Code and GitLens
  // list them as additions, so add the untracked worktree paths here.
  if (statusWork.code === 0) {
    for (const token of statusWork.stdout.split("\0")) {
      if (!token.startsWith("?? ")) continue;
      // Keep leading/trailing spaces: -z gives the literal path.
      const path = token.slice(3);
      if (!path || seen.has(path)) continue;
      seen.add(path);
      entries.push({ kind: "changes", fresh: true, path, status: "U", add: 0, del: 0, binary: false });
    }
  }
  return entries;
}

export async function loadRefFiles(root, on, base, head) {
  const run = (args) => gitRead(root, on, args).catch(() => ({ code: 1, stdout: "" }));
  const [statusRes, numstatRes] = await Promise.all([
    run(["diff", "--name-status", "-r", "-z", "--no-renames", "--no-ext-diff", base, head]),
    run(["diff", "--numstat", "-r", "-z", "--no-renames", "--no-ext-diff", base, head]),
  ]);
  if (statusRes.code !== 0) return [];
  const stats = numstatRes.code === 0 ? parseNumstat(numstatRes.stdout) : {};
  const parts = statusRes.stdout.split("\0");
  const entries = [];
  const seen = new Set();
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i];
    const path = parts[i + 1];
    if (!status || !path || seen.has(path)) continue;
    seen.add(path);
    const st = stats[path] ?? { add: 0, del: 0, binary: false };
    entries.push({
      kind: "compare-ref-file", base, head, path, status: status[0], add: st.add, del: st.del, binary: st.binary,
    });
  }
  return entries;
}

export async function loadCommitBody(root, on, hash) {
  const r = await gitRead(root, on, ["show", "-s", "--format=%B", hash]).catch(() => ({ code: 1, stdout: "" }));
  return r.code === 0 ? r.stdout.trimEnd() : "";
}

export async function loadFileHistory(root, on, path, { limit = 40 } = {}) {
  const r = await gitRead(root, on, ["log", "--follow", "--topo-order", "-n", String(limit + 1), `--format=${COMMIT_LOG_FORMAT}`, "--", path]).catch(() => ({ code: 1, stdout: "" }));
  if (r.code !== 0) return { commits: [], hasMore: false };
  const commits = parseCommits(r.stdout);
  return { commits: commits.slice(0, limit), hasMore: commits.length > limit };
}

export async function defaultRemote(root, on) {
  const r = await gitRead(root, on, ["remote"]);
  if (r.code !== 0) return "origin";
  const remotes = r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  if (remotes.includes("origin")) return "origin";
  return remotes[0] || "origin";
}

export async function loadDiffDocument(root, on, target) {
  if (!target || !root) return { headerLines: [], hunks: [], rows: [], linesAdded: 0 };

  if (target.kind === "compare-working") {
    const r = await gitRead(root, on, ["diff", ...DIFF_PREFIX_ARGS, target.hash]);
    if (r.code !== 0) throw new Error(r.stderr);
    return parseDiffDocument(r.stdout, "No differences with working tree");
  }
  if (target.kind === "compare-working-file") {
    const args = ["diff", ...DIFF_PREFIX_ARGS];
    if (target.parent) args.push(target.parent);
    args.push(target.hash, "--", target.path);
    const r = await gitRead(root, on, literalArgs(args));
    if (r.code !== 0) throw new Error(r.stderr);
    return parseDiffDocument(r.stdout, "No differences with working tree");
  }
  if (target.kind === "compare-ref-file") {
    const r = await gitRead(root, on, literalArgs(["diff", ...DIFF_PREFIX_ARGS, target.base, target.head, "--", target.path]));
    if (r.code !== 0) throw new Error(r.stderr);
    return parseDiffDocument(r.stdout, "No differences between these revisions");
  }
  if (target.kind === "commit") {
    // A merge commit is compared with its first parent, matching the file
    // inventory the commit row showed. Ordinary commits use `show`.
    const args = target.parent
      ? ["diff", ...DIFF_PREFIX_ARGS, target.parent, target.hash, "--", target.path]
      : ["show", ...DIFF_PREFIX_ARGS, "--format=", target.hash, "--", target.path];
    const r = await gitRead(root, on, literalArgs(args));
    if (r.code !== 0) throw new Error(r.stderr);
    return parseDiffDocument(r.stdout, "No text diff available");
  }
  if (target.kind === "changes" && target.fresh) {
    const text = await readTextFile(`${root}/${target.path}`, { on }).catch(() => null);
    if (text === null) {
      return { headerLines: [], hunks: [], rows: diffRows(["Cannot preview this file (binary, too large, or unreadable)"]) };
    }
    if (text.includes("\0")) {
      return { headerLines: [], hunks: [], rows: diffRows(["Binary file · no text diff"]) };
    }
    const linesCount = countLines(text);
    const previewLines = text.slice(0, 400000).replace(/\n$/, "").split("\n").slice(0, 1500);
    const lines = [
      `@@ -0,0 +1,${linesCount} @@`,
      ...previewLines.map((l) => `+${l}`),
    ];
    return {
      headerLines: [], hunks: [], rows: diffRows(lines), linesAdded: linesCount,
      omitted: Math.max(0, linesCount - previewLines.length),
    };
  }
  if (target.kind === "staged") {
    const r = await gitRead(root, on, literalArgs(["diff", "--cached", ...DIFF_PREFIX_ARGS, "--", target.path]));
    if (r.code !== 0) throw new Error(r.stderr);
    return parseDiffDocument(r.stdout, target.binary ? "Binary file staged" : "No staged text diff");
  }
  const r = await gitRead(root, on, literalArgs(["diff", ...DIFF_PREFIX_ARGS, "--", target.path]));
  if (r.code !== 0) throw new Error(r.stderr);
  return parseDiffDocument(r.stdout, target.binary ? "Binary file changed" : "No text diff available");
}

export async function addToGitignore(root, on, relPath) {
  const entry = gitignorePattern(relPath);
  if (!on) {
    const file = `${root.replace(/\/$/, "")}/.gitignore`;
    const existing = await readTextFile(file).catch(() => null);
    const lines = existing ? existing.split("\n") : [];
    if (lines.includes(entry)) return false;
    const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
    const next = (existing ?? "") + prefix + entry + "\n";
    await writeTextFile(file, next, existing);
    return true;
  }
  const exists = await exec("sh", ["-c", 'grep -Fxq -- "$1" "$2/.gitignore" 2>/dev/null', "sh", entry, root], { on });
  if (exists.code === 0) return false;
  // Keep the existing final line intact before appending. The remote file has
  // no expected-snapshot support, but the newline guard prevents a merge of the
  // old last line and the new rule.
  const r = await exec("sh", ["-c", 'f="$2/.gitignore"; if [ -s "$f" ] && [ "$(tail -c1 "$f")" != "" ]; then printf "\\n" >> "$f"; fi; printf "%s\\n" "$1" >> "$f"', "sh", entry, root], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Failed to update .gitignore");
  return true;
}
