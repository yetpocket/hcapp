import { describe, expect, test } from "bun:test";
import { checkExample, checkMarkdown, commandPage, type Reference } from "./docs";

const ref: Reference = {
  help: "Usage:\n  herdr-app status\n  herdr-app ls\n  herdr-app do <command> [args]\n  herdr-app commands\n  herdr-app --skill\n  herdr-app --version\n",
  commands: [{ name: "pane.split", about: "Split a pane.", args: [{ name: "direction", required: true }] }],
};

describe("CLI examples", () => {
  test("validates commands and named arguments without executing examples", () => {
    for (const source of ["herdr-app", "herdr-app ls", "herdr-app --help", "herdr-app --skill", "herdr-app do pane.split --direction right", `herdr-app do pane.split '{"direction":"right"}'`]) {
      expect(checkExample(source, ref)).toEqual([]);
    }
    expect(checkExample("herdr-app wat", ref)).toEqual(["unknown command or flag: wat"]);
    expect(checkExample("herdr-app ls && herdr-app wat", ref)).toEqual(["unknown command or flag: wat"]);
    expect(checkExample("herdr-app --wat", ref)).toHaveLength(1);
    expect(checkExample("herdr-app ls --wat", ref)).toHaveLength(1);
    expect(checkExample("herdr-app do pane.wat", ref)).toHaveLength(1);
    expect(checkExample("herdr-app do pane.split --wat right", ref)).toHaveLength(1);
    expect(checkExample("herdr-app do pane.split --direction=right", ref)).toContain("unknown flag for do: --direction=right");
    expect(checkExample("herdr-app do pane.split --direction='right'", ref)).toContain("unknown flag for do: --direction=right");
    expect(checkExample('herdr-app ls "--wat"', ref)).toEqual(["unknown flag for ls: --wat"]);
    expect(checkExample('herdr-app do pane.split "--wat" right', ref)).toEqual(["unknown flag for do: --wat"]);
    expect(checkExample('herdr-app do pane.split "--direction" "right"', ref)).toEqual([]);
    expect(checkExample("herdr-app do pane.split --direction", ref)).toEqual(["missing value for --direction"]);
  });

  test("ignores flags inside quotes and comments, and other programs", () => {
    expect(checkExample(`herdr-app do pane.split --direction '--not-a-flag' # --comment`, ref)).toEqual([]);
    expect(checkExample("curl --not-our-flag https://example.org", ref)).toEqual([]);
    expect(checkExample("herdr-app ls | other --not-our-flag", ref)).toEqual([]);
    expect(checkExample("herdr-app do pane.split --direction herdr-app", ref)).toEqual([]);
  });

  test("only checks executable positions, not another program's arguments", () => {
    for (const source of [
      "cargo test --locked -p herdr-app -p herdr-shell",
      "brew install --cask herdr-app",
      "printf '%s' herdr-app --not-our-flag",
      "cd herdr-app",
    ]) expect(checkExample(source, ref)).toEqual([]);
    expect(checkExample("HERDR_APP_HOME=/tmp/test herdr-app status", ref)).toEqual([]);
    expect(checkExample("env HERDR_APP_HOME=/tmp/test herdr-app wat", ref)).toEqual(["unknown command or flag: wat"]);
    expect(checkExample("cargo test -p herdr-app && herdr-app wat", ref)).toEqual(["unknown command or flag: wat"]);
    expect(checkExample("printf text | ./target/debug/herdr-app wat", ref)).toEqual(["unknown command or flag: wat"]);
  });

  test("reports inline and fenced examples with file and line", () => {
    expect(checkMarkdown("README.md", "Text `herdr-app wat`.\n\n```sh\nherdr-app ls --wat\n```", ref)).toEqual([
      "README.md:1: unknown command or flag: wat",
      "README.md:4: unknown flag for ls: --wat",
    ]);
    expect(checkMarkdown("docs/example.md", "~~~sh\nherdr-app do pane.split \\\n  --wat right\n~~~", ref)).toEqual(["docs/example.md:2: unknown flag for do: --wat"]);
    expect(checkMarkdown("README.md", "Plain prose herdr-app wat is not code.", ref)).toEqual([]);
  });
});

test("command reference comes from the catalog", () => {
  const page = commandPage(ref.commands);
  expect(page).toContain("## `pane.split`");
  expect(page).toContain("| `direction` | yes |");
  expect(page).toContain("Split a pane.");
  expect(checkMarkdown("docs/commands.md", page, ref)).toEqual([]);
});

