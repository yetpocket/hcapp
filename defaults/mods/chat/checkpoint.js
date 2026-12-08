// Non-invasive Git checkpoint capture & safe workspace file restoration
// modeled on t3code's RevertConfirmHost / useTimelineRewind.

export const CAPTURE_CHECKPOINT_SCRIPT = `
if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  printf 'NONE\\n'
  exit 0
fi
head=$(git rev-parse HEAD 2>/dev/null || true)
if [ -z "$head" ]; then
  printf 'NONE\\n'
  exit 0
fi
stash=$(git stash create "herdr-chat-checkpoint" 2>/dev/null || true)
printf 'OK\\t%s\\t%s\\n' "$head" "$stash"
`;

export const RESTORE_CHECKPOINT_SCRIPT = `
head="$1"
stash="$2"
if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  printf 'ERR\\tNot a git repository\\n'
  exit 1
fi
target="$head"
if [ -n "$stash" ] && git rev-parse --verify "$stash^{commit}" >/dev/null 2>&1; then
  target="$stash"
elif [ -z "$head" ] || ! git rev-parse --verify "$head^{commit}" >/dev/null 2>&1; then
  printf 'ERR\\tCheckpoint commit no longer exists\\n'
  exit 1
fi
backup=$(git stash create "herdr-chat-pre-rewind" 2>/dev/null || true)
if ! git checkout "$target" -- . 2>&1; then
  printf 'ERR\\tFailed to restore files from checkpoint\\n'
  exit 1
fi
printf 'OK\\t%s\\t%s\\n' "$target" "$backup"
`;

export function parseCheckpointCapture(stdout, cwd = "") {
  const line = String(stdout ?? "").trim().split(/\r?\n/)[0] ?? "";
  const [kind, head, stashRef] = line.split("\t");
  if (kind !== "OK" || !head) return null;
  return {
    head: head.trim(),
    stashRef: (stashRef || "").trim() || null,
    cwd: String(cwd || ""),
    at: Date.now(),
  };
}

export function parseCheckpointRestore(stdout) {
  const line = String(stdout ?? "").trim().split(/\r?\n/).pop() ?? "";
  const [kind, target, backupRef] = line.split("\t");
  if (kind === "OK") {
    return { ok: true, target: (target || "").trim(), backupRef: (backupRef || "").trim() || null };
  }
  return { ok: false, error: (target || line || "Failed to restore checkpoint").trim() };
}
