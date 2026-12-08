import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

async function readMod(relPath: string) {
  return readFile(new URL(`../${relPath}`, import.meta.url), "utf8");
}

test("all bounded scroll containers in chat and new-agent enforce overflow_hidden and wheel containment", async () => {
  const chatSrc = await readMod("defaults/mods/chat/main.js");
  const lines = chatSrc.split("\n");

  // Every bounded scroll container in chat/main.js (popovers, trigger menu, model list, prompt excerpts)
  // except the main root #chat-timeline must be bounded with overflow_hidden and stop wheel bubbling.
  const scrollLines: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/\.overflow_y_scroll(?:bar)?\(/.test(lines[i])) {
      const windowText = lines.slice(Math.max(0, i - 4), Math.min(lines.length, i + 4)).join("\n");
      if (windowText.includes("this.timelineScroll")) continue;
      scrollLines.push(i + 1);
      expect(windowText, `chat/main.js:${i + 1} scroll container must have overflow_hidden()`).toContain("overflow_hidden");
      expect(windowText, `chat/main.js:${i + 1} scroll container must stop wheel propagation`).toContain("on_scroll_wheel");
    }
  }
  expect(scrollLines.length).toBeGreaterThanOrEqual(6);

  // Nested scroll areas inside NewAgentDialog (#na-composer, #na-model-list, #na-dir-list) must stop wheel propagation.
  const newAgentSrc = await readMod("defaults/mods/sheet-side/new-agent.js");
  for (const id of ["na-composer", "na-model-scroll-boundary", "na-dir-scroll-boundary"]) {
    const idx = newAgentSrc.indexOf(`"${id}"`);
    expect(idx, `expected #${id} in new-agent.js`).toBeGreaterThan(-1);
    const slice = newAgentSrc.slice(idx, idx + 420);
    expect(slice, `#${id} must call on_scroll_wheel`).toContain("on_scroll_wheel");
  }
});

test("every exec() call in defaults/mods/chat specifies an explicit millisecond timeout", async () => {
  const chatSrc = await readMod("defaults/mods/chat/main.js");
  const execRe = /\bexec\s*\(/g;
  let match;
  let count = 0;
  while ((match = execRe.exec(chatSrc)) !== null) {
    // Ignore regex.exec or comments
    const before = chatSrc.slice(Math.max(0, match.index - 20), match.index);
    if (/\.\s*$/.test(before) || /\/\//.test(before)) continue;
    count++;
    const callSlice = chatSrc.slice(match.index, match.index + 320);
    const timeoutMatch = callSlice.match(/timeout\s*:\s*(\d+)/);
    expect(timeoutMatch, `exec() near offset ${match.index} must pass timeout in ms:\n${callSlice}`).not.toBeNull();
    const ms = Number(timeoutMatch![1]);
    expect(ms, `exec() timeout ${ms} looks like seconds instead of ms`).toBeGreaterThanOrEqual(1000);
    expect(ms).toBeLessThanOrEqual(600_000);
  }
  expect(count).toBeGreaterThanOrEqual(10);
});

test("SESSION_POLL_SCRIPT and SESSION_PAGE_SCRIPT enforce bounded turn-based lazy loading and UTF-8-safe newline alignment", async () => {
  const syncSrc = await readMod("defaults/mods/chat/terminal-sync.js");
  expect(syncSrc).toContain("max_chunk");
  expect(syncSrc).toContain("max_catchup");
  expect(syncSrc).toContain("SESSION_PAGE_SCRIPT");
  expect(syncSrc).toContain("load_turns");
  expect(syncSrc).toContain("prependTranscriptLines");
  expect(syncSrc).toContain("rfind(");
});

test("every chat.working reader enforces TTL and never overrides done or blocked", async () => {
  for (const file of ["defaults/mods/sheet-side/agents.js", "defaults/mods/agents/main.js"]) {
    const src = await readMod(file);
    const idx = src.indexOf('shared("chat.working")');
    expect(idx, `${file} should read chat.working`).toBeGreaterThan(-1);
    const block = src.slice(Math.max(0, idx - 160), idx + 420);
    expect(block, `${file} must not override done/blocked`).toContain('"done"');
    expect(block, `${file} must not override done/blocked`).toContain('"blocked"');
    expect(block, `${file} must enforce a Date.now() TTL on chat.working`).toContain("Date.now()");
  }
});
