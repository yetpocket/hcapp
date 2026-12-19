import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import * as scm from "../defaults/mods/changes/scm.js";

const diffViewSource = await readFile(new URL("../defaults/mods/changes/diff-view.js", import.meta.url), "utf8");

function loadDiffHelpers() {
  const body = diffViewSource
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];\n/gm, "")
    .replace(/^export\s+(?=(?:async\s+)?function|const|let|var|class)/gm, "");
  return new Function(
    "div", "v_flex", "h_flex", "Scrollbar", "v_virtual_list", "VirtualListScrollHandle",
    "run", "theme", "settings", "shared", "setShared",
    "displayColumns", "buildHunkPatch", "buildSideBySideRows", "patchTouchesPath",
    "literalArgs", "invalidateScan", "gitRead", "gitWrite", "gitApplyPatch", "loadDiffDocument",
    "icon", "iconBtn", "renderPopover", "renderConfirmModal",
    `${body}\nreturn { detectLang, tokenizeCodeLine, buildDisplayRuns, splitHunkHeader };`,
  )(
    () => ({}), () => ({}), () => ({}), {}, () => ({}), { new: () => ({ scroll_to_item() {} }) },
    () => {}, () => ({}), () => ({ font_size: 12 }), () => null, () => {},
    scm.displayColumns, scm.buildHunkPatch, scm.buildSideBySideRows, scm.patchTouchesPath,
    () => [], () => {}, async () => "", async () => "", async () => {}, async () => null,
    () => null, () => null, () => null, () => null,
  );
}

test("computeWordDiff highlights only changed tokens on similar lines", () => {
  const oldLine = 'this.listScroll = typeof ScrollHandle !== "undefined";';
  const newLine = 'this.listScroll = typeof ScrollHandle === "function";';
  const { oldRanges, newRanges } = scm.computeWordDiff(oldLine, newLine);
  expect(oldRanges.map((r) => oldLine.slice(r.start, r.end))).toEqual(["!==", "undefined"]);
  expect(newRanges.map((r) => newLine.slice(r.start, r.end))).toEqual(["===", "function"]);
});

test("computeWordDiff skips noisy highlights for completely unrelated replacement lines", () => {
  const { oldRanges, newRanges } = scm.computeWordDiff(
    "this.listScroll = foo();",
    "const validWeights = Boolean(savedWeights && Number(savedWeights.repositories) > 0);",
  );
  expect(oldRanges).toEqual([]);
  expect(newRanges).toEqual([]);
});

test("buildSideBySideRows attaches intraline word-diff ranges to both unified and split rows", () => {
  const rows = scm.diffRows([
    "@@ -10,2 +10,2 @@ function demo()",
    " const x = 1;",
    "-const label = 'old';",
    "+const label = 'new';",
  ]);
  const split = scm.buildSideBySideRows(rows);
  const delRow = rows[2] as any;
  const addRow = rows[3] as any;
  expect(delRow.changes.map((r: any) => delRow.text.slice(r.start, r.end))).toEqual(["old"]);
  expect(addRow.changes.map((r: any) => addRow.text.slice(r.start, r.end))).toEqual(["new"]);
  expect(split[2].left.changes).toEqual(delRow.changes);
  expect(split[2].right.changes).toEqual(addRow.changes);
});

test("diff-view syntax tokenizer merges keyword, type, string, and intraline change spans cleanly", () => {
  const { detectLang, buildDisplayRuns, splitHunkHeader } = loadDiffHelpers();
  expect(detectLang("defaults/mods/changes/main.js")).toBe("js");
  expect(detectLang("src/window.rs")).toBe("rust");
  expect(detectLang("scripts/bench.py")).toBe("py");

  const line = 'const count = Number("42"); // total';
  const runs = buildDisplayRuns(line, "js", [{ start: 22, end: 24 }]);
  expect(runs.map((r: any) => r.text).join("")).toBe(line);
  expect(runs.find((r: any) => r.text === "const")?.kind).toBe("keyword");
  expect(runs.find((r: any) => r.text === "Number")?.kind).toBe("function");
  expect(runs.find((r: any) => r.text === "42")?.changed).toBe(true);
  expect(runs.find((r: any) => r.text === "42")?.kind).toBe("string");
  expect(runs.find((r: any) => r.text === "// total")?.kind).toBe("comment");

  expect(splitHunkHeader("@@ -122,7 +122,24 @@ export default class Changes")).toEqual({
    range: "@@ -122,7 +122,24 @@",
    context: " export default class Changes",
  });
});
