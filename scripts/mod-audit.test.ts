import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

async function readMod(relPath: string) {
  return readFile(new URL(`../${relPath}`, import.meta.url), "utf8");
}

test("bounded scroll containers in new-agent enforce wheel containment", async () => {
  // Nested scroll areas inside NewAgentDialog (#na-composer, #na-model-list, #na-dir-list) must stop wheel propagation.
  const newAgentSrc = await readMod("defaults/mods/sheet-side/new-agent.js");
  for (const id of ["na-composer", "na-model-scroll-boundary", "na-dir-scroll-boundary"]) {
    const idx = newAgentSrc.indexOf(`"${id}"`);
    expect(idx, `expected #${id} in new-agent.js`).toBeGreaterThan(-1);
    const slice = newAgentSrc.slice(idx, idx + 420);
    expect(slice, `#${id} must call on_scroll_wheel`).toContain("on_scroll_wheel");
  }
});

test("every exec() call in defaults/mods/external-preview specifies an explicit millisecond timeout", async () => {
  const previewSrc = await readMod("defaults/mods/external-preview/main.js");
  const execRe = /\bexec\s*\(/g;
  let match;
  let count = 0;
  while ((match = execRe.exec(previewSrc)) !== null) {
    const before = previewSrc.slice(Math.max(0, match.index - 20), match.index);
    if (/\.\s*$/.test(before) || /\/\//.test(before)) continue;
    count++;
    const callSlice = previewSrc.slice(match.index, match.index + 420);
    const timeoutMatch = callSlice.match(/timeout\s*:\s*(\d+)/);
    expect(timeoutMatch, `exec() near offset ${match.index} must pass timeout in ms:\n${callSlice}`).not.toBeNull();
    const ms = Number(timeoutMatch![1]);
    expect(ms, `exec() timeout ${ms} looks like seconds instead of ms`).toBeGreaterThanOrEqual(1000);
    expect(ms).toBeLessThanOrEqual(600_000);
  }
  expect(count).toBeGreaterThanOrEqual(1);
});

test("POLL_EXTERNAL_SCRIPT enforces bounded reads and UTF-8-safe newline alignment", async () => {
  const syncSrc = await readMod("defaults/mods/external-preview/transcript.js");
  expect(syncSrc).toContain("max_chunk");
  expect(syncSrc).toContain("max_catchup");
  expect(syncSrc).toContain("initial_tail");
  expect(syncSrc).toContain("rfind(");
});
