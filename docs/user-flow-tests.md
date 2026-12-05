# User-flow regression checks

This map describes automated coverage, not a guarantee that every desktop operation is bug-free.

## Run

```sh
bun install --frozen-lockfile
bun run test:scripts
cargo test --locked -p herdr-app -p herdr-shell
```

On Linux, also run `bash scripts/test-base` for vendored GPUI tests.
`just test` runs these platform-appropriate suites. New Chat suites are included
in `package.json`'s `test:scripts`, so Linux CI runs them with the existing tests.

## Added coverage

| Area | Tests | Boundary exercised |
|---|---|---|
| Chat actions | `scripts/chat-user-flows.test.ts` | The shipped controller with deferred host replies: correct Stop/delete target, busy/duplicate submit, attachment picker scope, failed/cancelled remote upload, incomplete transcript writes, fallback stream cancellation. |
| Chat persistence | `scripts/chat-storage.test.ts` | Stored JSON recovery, independent local/remote/legacy scopes, newest-thread/message caps, and preserving in-memory streaming state. |
| Chat process integration | `scripts/chat-terminal.integration.test.ts` and `scripts/chat-user-flows.test.ts` | Real child processes and POSIX shells with fake Claude/Codex/hc executables. Literal quotes, newlines, Unicode and shell metacharacters; correct target arguments; incremental tool results and model changes. No provider calls or credentials. POSIX process cases skip on Windows. |
| Creation dialogs | `scripts/sheet-side-new-space.test.ts`, `scripts/sheet-side-new-agent.test.ts` | Remote home-resolution failures, launch-option snapshot, and worktree failures preserving input and not recording a launch. |
| Terminal events | `src/hc.rs` tests | Lost/restarted terminal identity, stale-event exclusion, and ignoring events for unknown terminals until a full creation record arrives. |
| Pane navigation | `src/model.rs` tests | Invalid cross-tab/space swap targets leave layout and focus unchanged; explicit focus reaches its own tab/space. |
| CLI process integration | `tests/commands.rs` | Help/version/manual without initializing app/core data; malformed actions rejected before contacting a window. Runs the built app with scratch homes. |

The JavaScript controller harnesses do **not** exercise native GPUI layout,
keyboard focus, clipboard access or real file-picker dialogs. Fake-agent tests
verify process arguments and transcript handling, not Claude/Codex service behavior.
The native CLI tests require a successfully built app; adding them is not evidence
that they ran on a machine without the app's build dependencies.

## Desktop checks still needed

Use the isolated Linux sandbox for real pointer/keyboard/screenshot checks:
`scripts/sandbox up`, `do`, `status`, `shot`, then `scripts/sandbox down`.
`scripts/test-terminal-lifetime` and `scripts/test-peek-paste` exercise the real
app/core boundary there. Never use a real display or another person's session.
Windows and macOS native behavior must be checked on their own systems.

Suggested manual cases: switch Chat/Terminal while sending; select another tab
before Stop/file-picker completion; cancel a remote launch; disconnect/reconnect
a remote machine; reopen after an app restart; verify clipboard image previews,
model-picker scroll, and tab/pane keyboard focus.

[Back to Herdr](../README.md)
