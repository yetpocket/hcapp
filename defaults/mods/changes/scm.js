// Pure Git SCM parsing, tree building, diff/hunk patch construction, and
// VS Code-style action state helpers for the Changes (Source Control) mod.

export const countLines = (text) => (text ? text.split("\n").length - Number(text.endsWith("\n")) : 0);

const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}ᄀ-ᅟ⺀-꓏가-힣︐-︙︰-﹯！-｠￠-￦]/gu;

// Keep room for spacing marks and give wide glyphs at least two columns.
export function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) {
    if (glyph.length === 1) columns++;
  }
  return columns;
}

// Text draws a tab as nothing: pad each to the next 4-column stop.
export const untab = (text) =>
  text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - ((s.length - 1) % 4) + 4));

const truncateLine = (line) => (line.length > 4000 ? line.slice(0, 4000) + "… (line truncated)" : line);

// Numbers each diff line once, so a frame only draws the rows on screen.
export function diffRows(lines) {
  let oldNum = 0, newNum = 0, hunkIndex = -1;
  return lines.map((line) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) {
      oldNum = +match[1];
      newNum = +match[2];
      hunkIndex++;
      return { kind: "@", hunkIndex, text: truncateLine(line) };
    }
    const kind = line[0];
    if (kind === "-") {
      const n = oldNum++;
      return { kind, number: n, oldNum: n, newNum: undefined, text: untab(truncateLine(line.slice(1))) || " " };
    }
    if (kind === "+") {
      const n = newNum++;
      return { kind, number: n, oldNum: undefined, newNum: n, text: untab(truncateLine(line.slice(1))) || " " };
    }
    if (kind === " ") {
      const o = oldNum++, n = newNum++;
      return { kind, number: n, oldNum: o, newNum: n, text: untab(truncateLine(line.slice(1))) || " " };
    }
    return { kind: "", text: truncateLine(line) };
  });
}

// Splits a raw `git diff` output into patch header lines, raw hunks (for `git apply`),
// and display rows (bounded to 1500 rows for smooth rendering).
export function parseDiffDocument(rawDiff, fallbackMessage = "No text diff available") {
  if (!rawDiff) {
    return { headerLines: [], hunks: [], rows: diffRows([fallbackMessage]) };
  }
  const all = rawDiff.replace(/\n$/, "").split("\n");
  const firstHunk = all.findIndex((l) => l.startsWith("@@"));
  if (firstHunk < 0) {
    return { headerLines: [], hunks: [], rows: diffRows([fallbackMessage]) };
  }
  // A combined merge diff (`@@@ ... @@@`) has one row per parent and cannot be
  // represented by the ordinary two-column model. Refuse rather than drawing
  // prefixes as content; conflict rows have their own Accept actions.
  if (all.slice(firstHunk).some((l) => l.startsWith("@@@"))) {
    return {
      headerLines: [],
      hunks: [],
      rows: diffRows([
        "Combined merge diff",
        "Use the Merge Changes row actions (Accept Current/Incoming/Both) or compare the commit with a parent.",
      ]),
    };
  }
  const headerLines = all.slice(0, firstHunk);
  const body = all.slice(firstHunk);
  const hunks = [];
  let current = null;
  for (const line of body) {
    if (line.startsWith("@@")) {
      current = { index: hunks.length, header: line, rawLines: [line] };
      hunks.push(current);
    } else if (current) {
      current.rawLines.push(line);
    }
  }
  return {
    headerLines,
    hunks,
    rows: diffRows(body.slice(0, 1500)),
    omitted: Math.max(0, body.length - 1500),
  };
}

// Constructs a single-hunk unified diff patch suitable for `git apply -p1`.
export function buildHunkPatch(headerLines, hunk) {
  if (!headerLines?.length || !hunk?.rawLines?.length) return null;
  const hasFrom = headerLines.some((l) => l.startsWith("--- "));
  const hasTo = headerLines.some((l) => l.startsWith("+++ "));
  if (!hasFrom || !hasTo) return null;
  return `${headerLines.join("\n")}\n${hunk.rawLines.join("\n")}\n`;
}

// The paths a patch says it touches, with the `a/` and `b/` prefixes removed.
// Git C-quotes paths containing tabs, newlines, quotes or non-UTF-8 bytes in
// patch headers, so decode those before comparing with a porcelain path.
export function unquoteGitPath(path) {
  let text = path;
  if (text.startsWith('"') && text.endsWith('"')) {
    text = text.slice(1, -1).replace(/\\(?:([\\"abfnrtv])|([0-7]{1,3}))/g, (_all, simple, octal) => {
      if (simple) {
        return ({ "\\": "\\", '"': '"', a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" })[simple] ?? simple;
      }
      return String.fromCharCode(parseInt(octal, 8));
    });
  }
  return text;
}

export function patchPaths(headerLines) {
  const out = [];
  for (const line of headerLines ?? []) {
    const match = /^(?:---|\+\+\+) (.*)$/.exec(line);
    if (!match) continue;
    let path = unquoteGitPath(match[1]);
    if (!path || path === "/dev/null") continue;
    if (path.startsWith("a/") || path.startsWith("b/")) path = path.slice(2);
    if (!out.includes(path)) out.push(path);
  }
  return out;
}

export function patchTouchesPath(headerLines, path) {
  const paths = patchPaths(headerLines);
  if (!paths.length) return false;
  return paths.every((p) => p === path);
}

// Escapes a repository-relative path for a literal line in .gitignore. Git's
// ignore syntax treats `*?[]!\` and a leading `#` or `!` as syntax, and strips
// trailing spaces; a filename is not allowed to mean a sibling glob.
export function gitignorePattern(relPath) {
  const clean = String(relPath ?? "").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!clean) throw new Error("No path to ignore");
  if (clean.includes("\n") || clean.includes("\r")) {
    throw new Error("File names with newlines cannot be added to .gitignore");
  }
  let escaped = clean.replace(/[\\*?[\]!#]/g, (ch) => `\\${ch}`);
  // A trailing space must be escaped twice: once for Git's parser and once for
  // the rule's own trailing-space trimming.
  escaped = escaped.replace(/ +$/, (spaces) => spaces.replace(/ /g, "\\ "));
  return `/${escaped}`;
}

function tokenizeWords(text) {
  const tokens = [];
  const re = /\w+|\s+|[=!<>]=*|[&|?]{2}|=>|->|::|\.\.|[^\w\s]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    tokens.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  }
  return tokens;
}

function mergeRanges(ranges) {
  if (!ranges.length) return [];
  const out = [{ start: ranges[0].start, end: ranges[0].end }];
  for (let i = 1; i < ranges.length; i++) {
    const prev = out[out.length - 1];
    if (ranges[i].start <= prev.end) prev.end = Math.max(prev.end, ranges[i].end);
    else out.push({ start: ranges[i].start, end: ranges[i].end });
  }
  return out;
}

// Computes intraline word/token diff ranges between a removed line and an added line.
// Returns `{ oldRanges, newRanges }` as merged `{ start, end }` char offsets.
export function computeWordDiff(oldText, newText) {
  if (!oldText || !newText || oldText === newText) return { oldRanges: [], newRanges: [] };
  const a = tokenizeWords(oldText);
  const b = tokenizeWords(newText);
  if (!a.length || !b.length) return { oldRanges: [], newRanges: [] };

  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix].text === b[prefix].text) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix].text === b[b.length - 1 - suffix].text
  ) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  if (!midA.length && !midB.length) return { oldRanges: [], newRanges: [] };

  const matchedA = new Uint8Array(midA.length);
  const matchedB = new Uint8Array(midB.length);

  if (midA.length * midB.length <= 16_000) {
    const m = midA.length;
    const n = midB.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midA[i].text === midB[j].text) dp[i][j] = dp[i + 1][j + 1] + 1;
        else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (midA[i].text === midB[j].text) {
        matchedA[i] = 1;
        matchedB[j] = 1;
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        i++;
      } else {
        j++;
      }
    }
  }

  // Only highlight word-level changes when the two lines actually share meaningful content;
  // completely unrelated replacement lines look cleaner with uniform line tint.
  let sharedChars = 0;
  const countNonWs = (tok) => (tok.text.trim() ? tok.text.length : 0);
  for (let i = 0; i < prefix; i++) sharedChars += countNonWs(a[i]);
  for (let i = 0; i < suffix; i++) sharedChars += countNonWs(a[a.length - 1 - i]);
  for (let i = 0; i < midA.length; i++) if (matchedA[i]) sharedChars += countNonWs(midA[i]);

  const aNonWs = oldText.replace(/\s+/g, "").length;
  const bNonWs = newText.replace(/\s+/g, "").length;
  const base = Math.max(1, Math.min(aNonWs, bNonWs));
  if (sharedChars / base < 0.25) return { oldRanges: [], newRanges: [] };

  const oldRaw = [];
  for (let i = 0; i < midA.length; i++) {
    if (!matchedA[i]) oldRaw.push({ start: midA[i].start, end: midA[i].end });
  }
  const newRaw = [];
  for (let j = 0; j < midB.length; j++) {
    if (!matchedB[j]) newRaw.push({ start: midB[j].start, end: midB[j].end });
  }
  return { oldRanges: mergeRanges(oldRaw), newRanges: mergeRanges(newRaw) };
}

// Pairs unified diff rows into VS Code-style side-by-side rows (original left, modified right)
// and annotates paired modified lines with intraline word-diff ranges for both split and inline views.
export function buildSideBySideRows(rows) {
  const out = [];
  let i = 0;
  while (i < rows.length) {
    const r = rows[i];
    if (r.kind === "@") {
      out.push({ kind: "@", hunkIndex: r.hunkIndex, text: r.text });
      i++;
      continue;
    }
    if (r.kind === " ") {
      out.push({
        kind: "pair",
        left: { kind: " ", num: r.oldNum, text: r.text },
        right: { kind: " ", num: r.newNum, text: r.text },
      });
      i++;
      continue;
    }
    if (r.kind === "-" || r.kind === "+") {
      const dels = [];
      const adds = [];
      while (i < rows.length && rows[i].kind === "-") { dels.push(rows[i]); i++; }
      while (i < rows.length && rows[i].kind === "+") { adds.push(rows[i]); i++; }
      const n = Math.max(dels.length, adds.length);
      for (let j = 0; j < n; j++) {
        const d = dels[j];
        const a = adds[j];
        let oldRanges = [];
        let newRanges = [];
        if (d && a) {
          ({ oldRanges, newRanges } = computeWordDiff(d.text, a.text));
          d.changes = oldRanges;
          a.changes = newRanges;
        }
        out.push({
          kind: "pair",
          left: d ? { kind: "-", num: d.oldNum, text: d.text, changes: oldRanges } : null,
          right: a ? { kind: "+", num: a.newNum, text: a.text, changes: newRanges } : null,
        });
      }
      continue;
    }
    out.push({
      kind: "meta",
      text: r.text,
    });
    i++;
  }
  return out;
}

// Parses `git diff --numstat -z --no-renames` output into `{ [path]: { add, del, binary } }`.
export function parseNumstat(stdout) {
  const stats = {};
  if (!stdout) return stats;
  for (const entry of stdout.split("\0")) {
    if (!entry) continue;
    const [a, d, ...parts] = entry.split("\t");
    if (!parts.length) continue;
    const path = parts.join("\t");
    const prev = stats[path] ?? { add: 0, del: 0, binary: false };
    stats[path] = {
      add: prev.add + (Number(a) || 0),
      del: prev.del + (Number(d) || 0),
      binary: prev.binary || a === "-",
    };
  }
  return stats;
}

const CONFLICT_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

// Parses `git status --porcelain=v1 -z` (with or without `--no-renames`)
// into VS Code resource groups (`merge`, `staged`, `changes`) plus a combined `files` list.
export function parsePorcelainStatus(stdout, stagedStats = {}, unstagedStats = {}, limit = 1000) {
  const rawTokens = (stdout ?? "").split("\0");
  const records = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const entry = rawTokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const path = entry.slice(3);
    let origPath;
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      if (i + 1 < rawTokens.length && rawTokens[i + 1]) {
        origPath = rawTokens[++i];
      }
    }
    records.push({ xy, path, origPath });
  }
  const limited = records.length > limit;
  const shown = records.slice(0, limit);
  const merge = [];
  const staged = [];
  const changes = [];
  const files = [];

  for (const { xy, path, origPath } of shown) {
    const x = xy[0], y = xy[1];
    const fresh = xy === "??";
    const conflict = CONFLICT_CODES.has(xy);
    const sStat = stagedStats[path] ?? { add: 0, del: 0, binary: false };
    const uStat = unstagedStats[path] ?? { add: 0, del: 0, binary: false };

    let hasStaged = false;
    let hasUnstaged = false;

    if (conflict) {
      merge.push({
        path,
        origPath,
        xy,
        status: "C",
        group: "merge",
        fresh: false,
        conflict: true,
        add: uStat.add || sStat.add,
        del: uStat.del || sStat.del,
        binary: uStat.binary || sStat.binary,
      });
    } else {
      if (x !== " " && x !== "?") {
        hasStaged = true;
        staged.push({
          path,
          origPath,
          xy,
          status: x,
          group: "staged",
          fresh: false,
          conflict: false,
          add: sStat.add,
          del: sStat.del,
          binary: sStat.binary,
        });
      }
      if (fresh || (y !== " " && y !== "?")) {
        hasUnstaged = true;
        changes.push({
          path,
          origPath,
          xy,
          status: fresh ? "U" : y,
          group: "changes",
          fresh,
          conflict: false,
          add: uStat.add,
          del: uStat.del,
          binary: uStat.binary,
        });
      }
    }

    const summaryStatus = conflict ? "U" : xy.includes("D") ? "D" : fresh || xy.includes("A") ? "A" : "M";
    files.push({
      path,
      origPath,
      xy,
      status: summaryStatus,
      fresh,
      conflict,
      staged: hasStaged,
      unstaged: hasUnstaged,
      add: sStat.add + uStat.add,
      del: sStat.del + uStat.del,
      binary: sStat.binary || uStat.binary,
    });
  }

  return { merge, staged, changes, files, limited, totalEntries: records.length };
}

// Builds a VS Code-style compact folder tree from a list of resource items.
export function buildTree(items) {
  const root = { dirs: new Map(), files: [] };
  for (const item of items) {
    const parts = item.path.split("/");
    const name = parts.pop();
    let node = root;
    let acc = "";
    for (const seg of parts) {
      acc = acc ? `${acc}/${seg}` : seg;
      if (!node.dirs.has(seg)) {
        node.dirs.set(seg, { name: seg, path: acc, dirs: new Map(), files: [] });
      }
      node = node.dirs.get(seg);
    }
    node.files.push({ name, item });
  }

  function finalize(dirNode) {
    // Compact single-child directory chains (e.g. src/mods/changes).
    let name = dirNode.name;
    let path = dirNode.path;
    let cur = dirNode;
    while (cur.dirs.size === 1 && cur.files.length === 0) {
      const only = [...cur.dirs.values()][0];
      name = `${name}/${only.name}`;
      path = only.path;
      cur = only;
    }
    const subdirs = [...cur.dirs.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(finalize);
    const files = [...cur.files]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((f) => ({ kind: "file", name: f.name, path: f.item.path, item: f.item }));
    const allItems = [
      ...subdirs.flatMap((d) => d.allItems),
      ...files.map((f) => f.item),
    ];
    return {
      kind: "dir",
      name,
      path,
      children: [...subdirs, ...files],
      allItems,
      fileCount: allItems.length,
    };
  }

  const topDirs = [...root.dirs.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(finalize);
  const topFiles = [...root.files]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((f) => ({ kind: "file", name: f.name, path: f.item.path, item: f.item }));
  return [...topDirs, ...topFiles];
}

// Flattens a tree into renderable rows respecting collapsed folder keys.
export function flattenTree(nodes, collapsed, groupKey, depth = 0, out = []) {
  for (const node of nodes) {
    if (node.kind === "dir") {
      const key = `${groupKey}:${node.path}`;
      const isCollapsed = collapsed.has(key);
      out.push({
        kind: "dir",
        key,
        depth,
        name: node.name,
        path: node.path,
        collapsed: isCollapsed,
        allItems: node.allItems,
        fileCount: node.fileCount,
      });
      if (!isCollapsed) {
        flattenTree(node.children, collapsed, groupKey, depth + 1, out);
      }
    } else {
      out.push({
        kind: "file",
        key: `${groupKey}:${node.path}`,
        depth,
        name: node.name,
        path: node.path,
        item: node.item,
      });
    }
  }
  return out;
}

// Parses `%D` decoration string from git log into structured pills. `local`
// and `remote` are the exact short ref names, so a local branch such as
// `feat/scm` is not mistaken for a remote branch just because it has a slash.
export function parseRefs(rawRefs, { local = null, remote = null } = {}) {
  if (!rawRefs || !rawRefs.trim()) return [];
  const pills = [];
  for (const token of rawRefs.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (token.startsWith("HEAD -> ")) {
      pills.push({ kind: "head", label: token.slice(8) });
    } else if (token === "HEAD") {
      pills.push({ kind: "head", label: "HEAD" });
    } else if (token.startsWith("tag: ")) {
      pills.push({ kind: "tag", label: token.slice(5) });
    } else if (local?.has(token)) {
      pills.push({ kind: "branch", label: token });
    } else if (remote?.has(token) || token.includes("/")) {
      pills.push({ kind: "remote", label: token });
    } else {
      pills.push({ kind: "branch", label: token });
    }
  }
  return pills;
}

export function formatCommitDate(unixSeconds) {
  if (!unixSeconds || !Number.isFinite(unixSeconds)) return "";
  const d = new Date(unixSeconds * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// Exact GitLens date marker thresholds from vscode-gitlens/src/views/nodes/helpers.ts.
const GITLENS_DATE_MARKERS = [
  [0, "Less than a week ago"],
  [7, "Over a week ago"],
  [25, "Over a month ago"],
  [77, "Over 3 months ago"],
];

export function commitDateBucket(unixSeconds, nowMs = Date.now()) {
  if (!unixSeconds || !Number.isFinite(unixSeconds)) return "";
  const ageDays = (nowMs / 1000 - unixSeconds) / 86400;
  if (ageDays >= 77) return "Over 3 months ago";
  if (ageDays >= 25) return "Over a month ago";
  if (ageDays >= 7) return "Over a week ago";
  return "";
}

// Inserts GitLens-style relative date markers matching vscode-gitlens `insertDateMarkers`:
// never places a marker before the first commit and advances across buckets cleanly.
export function groupCommitsByDate(commits, nowMs = Date.now()) {
  const out = [];
  let index = 0;
  let threshold = undefined;
  let first = true;

  for (const commit of commits) {
    if (!commit.incoming && commit.timestamp && index < GITLENS_DATE_MARKERS.length) {
      let [daysAgo, marker] = GITLENS_DATE_MARKERS[index];
      if (threshold === undefined) {
        const d = new Date(nowMs);
        threshold = d.setDate(d.getDate() - daysAgo);
      }
      const commitDay = new Date(commit.timestamp * 1000).setUTCHours(0, 0, 0, 0);
      if (commitDay <= threshold) {
        while (index < GITLENS_DATE_MARKERS.length - 1) {
          const [nextDays] = GITLENS_DATE_MARKERS[index + 1];
          const nd = new Date(nowMs);
          const nextThreshold = nd.setDate(nd.getDate() - nextDays);
          if (commitDay > nextThreshold) break;
          index++;
          threshold = undefined;
          [, marker] = GITLENS_DATE_MARKERS[index];
        }
        if (!first) {
          out.push({ kind: "divider", label: marker });
        }
        index++;
        threshold = undefined;
      }
    }
    first = false;
    out.push({ kind: "commit", commit });
  }
  return out;
}

// Parses `git log` output:
// - 9-field GitLens format: `%H%x1f%h%x1f%P%x1f%D%x1f%an%x1f%ae%x1f%at%x1f%ar%x1f%s%x1e`
// - 7-field legacy format:  `%H%x1f%h%x1f%P%x1f%D%x1f%an%x1f%ar%x1f%s%x1e`
export function parseCommits(stdout, { outgoing = new Set(), incoming = false, userEmail = "", localRefs = null, remoteRefs = null } = {}) {
  if (!stdout) return [];
  const normEmail = userEmail ? userEmail.trim().toLowerCase() : "";
  const out = [];
  for (const rec of stdout.split("\x1e")) {
    const trimmed = rec.replace(/^\n+/, "");
    if (!trimmed) continue;
    const fields = trimmed.split("\x1f");
    const [hash, shortHash, parentsRaw, refsRaw, author] = fields;
    if (!hash) continue;
    let authorEmail = "";
    let timestamp = 0;
    let relDate = "";
    let subject = "";
    if (fields.length >= 9 && /^\d+$/.test(fields[6] ?? "")) {
      authorEmail = fields[5] ?? "";
      timestamp = Number(fields[6]) || 0;
      relDate = fields[7] ?? "";
      subject = fields.slice(8).join("\x1f").trim();
    } else {
      relDate = fields[5] ?? "";
      subject = fields.slice(6).join("\x1f").trim();
    }
    const parents = (parentsRaw ?? "").split(" ").filter(Boolean);
    const isYou = Boolean(normEmail && authorEmail && authorEmail.trim().toLowerCase() === normEmail);
    out.push({
      hash,
      shortHash: shortHash || hash.slice(0, 7),
      parents,
      isMerge: parents.length > 1,
      refs: parseRefs(refsRaw, { local: localRefs, remote: remoteRefs }),
      author: author ?? "",
      authorEmail,
      isYou,
      timestamp,
      formattedDate: formatCommitDate(timestamp),
      relDate,
      subject,
      outgoing: outgoing.has(hash),
      incoming,
    });
  }
  return out;
}

// Parses `git for-each-ref --format=%(refname)%x1f%(refname:short)%x1f%(HEAD)%x1f%(upstream:short)%x1f%(upstream:track)%x1f%(objectname:short)%x1f%(subject)`
export function parseBranches(stdout) {
  const local = [];
  const remote = [];
  if (!stdout) return { local, remote };
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const [refname, shortName, headMark, upstream, track, hash, ...subjectParts] = line.split("\x1f");
    if (!refname || !shortName || shortName.endsWith("/HEAD")) continue;
    const entry = {
      refname,
      name: shortName,
      current: headMark === "*",
      upstream: upstream || null,
      track: track || "",
      hash: hash || "",
      subject: subjectParts.join("\x1f").trim(),
    };
    if (refname.startsWith("refs/heads/")) local.push(entry);
    else if (refname.startsWith("refs/remotes/")) remote.push(entry);
  }
  local.sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name));
  remote.sort((a, b) => a.name.localeCompare(b.name));
  return { local, remote };
}

// Parses `git tag --sort=-creatordate --format=%(refname:short)%1f%(objectname:short)%1f%(creatordate:short)%1f%(subject)`
export function parseTags(stdout) {
  if (!stdout) return [];
  const out = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const [name, hash, date, ...subjectParts] = line.split("\x1f");
    if (!name) continue;
    out.push({ name, hash: hash || "", date: date || "", subject: subjectParts.join("\x1f").trim() });
  }
  return out;
}

// Parses `git remote -v` output into deduplicated remotes with fetch/push URLs.
export function parseRemotes(stdout) {
  if (!stdout) return [];
  const map = new Map();
  for (const line of stdout.split("\n")) {
    const m = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line.trim());
    if (!m) continue;
    const [, name, url, kind] = m;
    const entry = map.get(name) ?? { name, fetchUrl: "", pushUrl: "" };
    if (kind === "fetch") entry.fetchUrl = url;
    else entry.pushUrl = url;
    map.set(name, entry);
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// Parses `git worktree list --porcelain` output into structured worktrees.
export function parseWorktrees(stdout) {
  if (!stdout) return [];
  const out = [];
  let cur = null;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) {
      if (cur) { out.push(cur); cur = null; }
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (cur) out.push(cur);
      const path = line.slice(9).trim();
      cur = { path, name: path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path, head: "", branch: "", detached: false, bare: false };
    } else if (cur && line.startsWith("HEAD ")) {
      cur.head = line.slice(5).trim().slice(0, 7);
    } else if (cur && line.startsWith("branch ")) {
      cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, "");
    } else if (cur && line === "detached") {
      cur.detached = true;
    } else if (cur && line === "bare") {
      cur.bare = true;
    }
  }
  if (cur) out.push(cur);
  return out;
}

// Parses `git stash list --format=%gd%x1f%gs%x1f%ci%x1e` into stash entries.
export function parseStashes(stdout) {
  if (!stdout) return [];
  const out = [];
  for (const record of stdout.split("\x1e")) {
    const line = record.replace(/^\n+/, "");
    if (!line.trim()) continue;
    const [ref, subject, date] = line.split("\x1f");
    if (!ref) continue;
    out.push({ ref: ref.trim(), subject: (subject ?? "").trim(), date: (date ?? "").trim() });
  }
  return out;
}

// Parses `git shortlog -sne --all` output into contributors sorted by commit count.
export function parseContributors(stdout) {
  if (!stdout) return [];
  const out = [];
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(.+?)\s+<([^>]+)>$/.exec(line);
    if (!m) continue;
    out.push({ count: Number(m[1]) || 0, name: m[2].trim(), email: m[3].trim() });
  }
  return out;
}

// Turns a git remote URL into a browsable commit URL for the common hosts.
export function commitWebUrl(remoteUrl, hash) {
  if (!remoteUrl || !hash) return null;
  let url = remoteUrl.trim();
  const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(url);
  if (scp && !url.includes("://")) url = `https://${scp[1]}/${scp[2]}`;
  if (url.startsWith("ssh://")) {
    const m = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/.exec(url);
    if (m) url = `https://${m[1]}/${m[2]}`;
  }
  if (!/^https?:\/\//.test(url)) return null;
  url = url.replace(/\.git$/, "").replace(/\/$/, "");
  const hostMatch = /^https?:\/\/([^/]+)\//.exec(url);
  if (!hostMatch) return null;
  const host = hostMatch[1].toLowerCase().split(":")[0];
  if (host === "gitlab.com") return `${url}/-/commit/${hash}`;
  if (host === "bitbucket.org") return `${url}/commits/${hash}`;
  return `${url}/commit/${hash}`;
}

// Parses `git log --format=%B%x1e`: commit messages for the Up/Down history.
export function parseCommitMessages(stdout) {
  if (!stdout) return [];
  const seen = new Set();
  const out = [];
  for (const record of stdout.split("\x1e")) {
    const message = record.trim();
    if (!message || seen.has(message)) continue;
    seen.add(message);
    out.push(message);
  }
  return out;
}

// VS Code "Sort Changes by Name / Path / Status" for a resource group.
export function sortChanges(items, mode = "path") {
  const list = [...items];
  const name = (p) => p.split("/").pop() ?? p;
  if (mode === "name") list.sort((a, b) => name(a.path).localeCompare(name(b.path)) || a.path.localeCompare(b.path));
  else if (mode === "status") list.sort((a, b) => String(a.status ?? "").localeCompare(String(b.status ?? "")) || a.path.localeCompare(b.path));
  else list.sort((a, b) => a.path.localeCompare(b.path));
  return list;
}

// Computes the VS Code / GitLens primary Action Button state.
export function primaryAction({
  branch,
  hasHead,
  stagedCount,
  changesCount,
  mergeCount,
  opState,
  amend,
  message,
  busy,
  loading,
  commitAction = "commit",
}) {
  const hasMessage = Boolean(message?.trim());
  const blockedByBusy = Boolean(busy || loading);
  const postLabel = commitAction === "commit-push" ? "Commit & Push" : commitAction === "commit-sync" ? "Commit & Sync" : "Commit";
  const postIcon = commitAction === "commit-push" ? "arrow-up" : commitAction === "commit-sync" ? "refresh" : "check";
  const post = commitAction === "commit-push" ? "push" : commitAction === "commit-sync" ? "sync" : null;

  if (opState && mergeCount === 0) {
    const label = opState === "rebase" ? "Continue Rebase" : opState === "cherry-pick" ? "Continue Cherry-Pick" : opState === "revert" ? "Continue Revert" : "Commit Merge";
    return { mode: `continue-${opState}`, label, sublabel: "", icon: "check", post: null, enabled: !blockedByBusy };
  }

  if (amend) {
    return {
      mode: "commit-amend",
      label: "Commit (Amend)",
      sublabel: stagedCount > 0 ? `${stagedCount} staged` : "",
      icon: "check",
      post: null,
      enabled: !blockedByBusy && hasHead && hasMessage && mergeCount === 0,
    };
  }

  if (stagedCount > 0) {
    return {
      mode: "commit-staged",
      label: postLabel,
      sublabel: `${stagedCount} staged`,
      icon: postIcon,
      post,
      enabled: !blockedByBusy && hasMessage && mergeCount === 0,
    };
  }

  if (changesCount > 0) {
    return {
      mode: "commit-all",
      label: postLabel,
      sublabel: "",
      icon: postIcon,
      post,
      enabled: !blockedByBusy && hasMessage && mergeCount === 0,
    };
  }

  // Clean working tree: Publish Branch or Sync Changes, matching VS Code's ActionButton!
  if (hasHead && branch?.name && !branch.detached && !branch.upstream) {
    return {
      mode: "publish",
      label: "Publish Branch",
      sublabel: branch.name,
      icon: "upload",
      post: null,
      enabled: !blockedByBusy,
    };
  }

  const ahead = branch?.ahead ?? 0;
  const behind = branch?.behind ?? 0;
  if (hasHead && branch?.upstream && (ahead > 0 || behind > 0)) {
    const parts = [];
    if (behind > 0) parts.push(`↓${behind}`);
    if (ahead > 0) parts.push(`↑${ahead}`);
    return {
      mode: "sync",
      label: "Sync Changes",
      sublabel: parts.join(" "),
      icon: "refresh",
      post: null,
      enabled: !blockedByBusy,
    };
  }

  return {
    mode: "commit",
    label: postLabel,
    sublabel: "",
    icon: postIcon,
    post,
    enabled: false,
  };
}
