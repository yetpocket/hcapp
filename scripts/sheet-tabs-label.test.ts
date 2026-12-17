import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

// The tab bar's label rule, without a window: a name the person gave stays;
// otherwise an agent's live terminal title names the tab, falling back to the program name.
const source = (await readFile(new URL("../defaults/mods/sheet-tabs/main.js", import.meta.url), "utf8"))
  .replace(/^import .*;\n/gm, "").replace(/^export (default )?/gm, "");
const label = new Function("View", "localStorage", `${source}\nreturn label;`)(class {}, { getItem: () => null, setItem() {} }) as (tab: { name: string; named: boolean }, lead: unknown) => string;

const claude = { program: { key: "claude", name: "Claude Code", agent: true }, terminal: "t1", title: "claude" };

test("tab label follows named tab, else live agent title, else program name (ignoring hctui.goal)", () => {
  expect(label({ name: "", named: false }, { ...claude, labels: { "hctui.goal": "Fix OAuth retry" } })).toBe("Claude Code");
  expect(label({ name: "login", named: true }, { ...claude, title: "web login" })).toBe("login");
  expect(label({ name: "", named: false }, { ...claude, title: "web login" })).toBe("web login");
  expect(label({ name: "Claude Code", named: true }, { ...claude, title: "web login" })).toBe("web login");
});

test("unnamed mod-only tab uses its mod title instead of falling back to Terminal", () => {
  expect(label({ name: "1", named: false }, { mod: "changes", title: "Changes" })).toBe("Changes");
  expect(label({ name: "1", named: false }, { mod: "board" })).toBe("board");
  expect(label({ name: "Review", named: true }, { mod: "changes", title: "Changes" })).toBe("Review");
});
