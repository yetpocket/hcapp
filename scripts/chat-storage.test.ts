import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const source = (await readFile(new URL("../defaults/mods/chat/storage.js", import.meta.url), "utf8"))
  .replace(/^export /gm, "");

function harness(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  const api = new Function("localStorage", `${source}; return { loadPrefs, savePrefs, loadThreads, saveThreads, loadActiveMap, saveActiveMap, createThread };`)({
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
  });
  return { ...api, data };
}

test("one damaged thread entry does not discard the other saved chats", () => {
  const valid = { id: "saved", terminalId: "remote/t1", spaceId: "sp1", title: "Keep me", messages: [{ id: "answer", role: "assistant", text: "saved reply", streaming: true }] };
  const raw = JSON.stringify([null, 42, "bad", [], valid]);
  const h = harness({ "chat.threads.v1": raw });
  expect(h.loadThreads()).toEqual([{ ...valid, scopeKey: "terminal:remote/t1", messages: [{ ...valid.messages[0], streaming: false }] }]);
  // Loading is read-only: keep the original file until an intentional save.
  expect(h.data.get("chat.threads.v1")).toBe(raw);
});

test("malformed saved message entries cannot crash conversation rendering", () => {
  const h = harness({ "chat.threads.v1": JSON.stringify([{ id: "saved", spaceId: "sp1", messages: [null, 42, "bad", [], { id: "m", role: "user", text: "keep" }] }]) });
  expect(h.loadThreads()[0].messages).toEqual([{ id: "m", role: "user", text: "keep", streaming: false }]);
});

test("legacy space threads and current terminal threads retain independent scopes", () => {
  const h = harness({ "chat.threads.v1": JSON.stringify([
    { id: "legacy", spaceId: "sp1", messages: [] },
    { id: "local", spaceId: "sp1", terminalId: "t1", messages: [] },
    { id: "remote", spaceId: "sp1", terminalId: "box/t1", messages: [] },
  ]) });
  expect(h.loadThreads().map((t: any) => t.scopeKey)).toEqual(["space:sp1", "terminal:t1", "terminal:box/t1"]);
});

test("thread and message caps preserve newest data without changing in-memory active streams", () => {
  const h = harness();
  const messages = Array.from({ length: 125 }, (_, i) => ({ id: `m${i}`, role: "assistant", text: `reply ${i}`, streaming: true,
    work: [{ id: "tool", status: "running", detail: "d".repeat(900), output: "o".repeat(900) }] }));
  const threads = Array.from({ length: 30 }, (_, i) => ({ id: `t${i}`, terminalId: "t1", updatedAt: i, messages }));
  h.saveThreads(threads);
  const saved = JSON.parse(h.data.get("chat.threads.v1"));
  expect(saved).toHaveLength(25);
  expect(saved[0].id).toBe("t29");
  expect(saved.at(-1).id).toBe("t5");
  expect(saved[0].messages).toHaveLength(120);
  expect(saved[0].messages[0].id).toBe("m5");
  expect(saved[0].messages[0]).toMatchObject({ streaming: false, work: [{ id: "tool", detail: "d".repeat(800), output: "o".repeat(800), status: "done" }] });
  expect(messages[0].streaming).toBe(true);
  expect(messages[0].work[0].status).toBe("running");
  expect(threads).toHaveLength(30);
});

test("total storage cap and scope cap apply independently", () => {
  const h = harness();
  h.saveThreads(Array.from({ length: 210 }, (_, i) => ({ id: `thread${i}`, terminalId: `t${i}`, updatedAt: i, messages: [] })));
  const saved = JSON.parse(h.data.get("chat.threads.v1"));
  expect(saved).toHaveLength(200);
  expect(saved[0].id).toBe("thread209");
  expect(saved.at(-1).id).toBe("thread10");
});

for (const raw of ["{bad", "null", "42", '"text"', "[]"]) test(`damaged preferences and active maps load safe defaults: ${raw}`, () => {
  const h = harness({ "chat.prefs.v1": raw, "chat.active.v1": raw });
  expect(h.loadPrefs()).toBeNull();
  expect(h.loadActiveMap()).toEqual({});
});
