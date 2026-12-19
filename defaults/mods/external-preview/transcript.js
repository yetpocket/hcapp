// Lightweight read-only transcript reader & parser for external terminal agents
// (Claude Code and Codex CLI running outside herdr-core).

function parseTimestamp(ts) {
  if (typeof ts === "number" && Number.isFinite(ts)) return ts;
  if (typeof ts === "string" && ts) {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function truncateText(text, max = 600) {
  const s = String(text ?? "");
  return s.length > max ? `${s.slice(0, max)}\n…` : s;
}

function extractTextContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === "string") return part;
        if (part && typeof part.text === "string") return part.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function summarizeToolInput(input) {
  if (!input || typeof input !== "object") return "";
  if (typeof input.command === "string") return input.command.replace(/\s+/g, " ").trim().slice(0, 140);
  if (typeof input.file_path === "string") return input.file_path;
  if (typeof input.path === "string") return input.path;
  if (typeof input.pattern === "string") return input.pattern;
  if (typeof input.query === "string") return input.query;
  if (typeof input.url === "string") return input.url;
  if (typeof input.description === "string") return input.description.slice(0, 100);
  const firstStr = Object.values(input).find(v => typeof v === "string" && v.trim());
  return typeof firstStr === "string" ? firstStr.replace(/\s+/g, " ").trim().slice(0, 100) : "";
}

export function cleanUserText(raw) {
  let s = String(raw ?? "");
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "");
  s = s.replace(/<task-notification>[\s\S]*?<\/task-notification>/g, "");
  s = s.replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, "");
  s = s.replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, "");
  s = s.replace(/<local-command-stderr>[\s\S]*?<\/local-command-stderr>/g, "");
  s = s.replace(/<command-name>[\s\S]*?<\/command-name>/g, "");
  s = s.replace(/<command-message>[\s\S]*?<\/command-message>/g, "");
  s = s.replace(/<command-args>[\s\S]*?<\/command-args>/g, "");
  return s.trim();
}

function isCodexSystemPreamble(text) {
  const t = String(text ?? "").trim();
  return (
    t.startsWith("# AGENTS.md instructions") ||
    t.startsWith("<environment_context>") ||
    t.startsWith("<permissions instructions>") ||
    t.startsWith("<INSTRUCTIONS>")
  );
}

const MAX_ENTRIES = 250;

export function createExternalTranscript(provider = "claude") {
  return {
    provider,
    model: null,
    entries: [],
    pendingLine: "",
    _seenUuids: new Set(),
    _toolById: new Map(),
    _seq: 0,
  };
}

function pushEntry(state, entry) {
  state.entries.push(entry);
  if (state.entries.length > MAX_ENTRIES) {
    state.entries.splice(0, state.entries.length - MAX_ENTRIES);
  }
}

export function appendClaudeEntries(state, chunk) {
  if (!chunk || typeof chunk !== "string") return false;
  let changed = false;

  for (const rawLine of chunk.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object" || obj.isMeta) continue;
    if (typeof obj.uuid === "string" && obj.uuid) {
      if (state._seenUuids.has(obj.uuid)) continue;
      state._seenUuids.add(obj.uuid);
    }

    const type = obj.type;
    const at = parseTimestamp(obj.timestamp);

    if (type === "system") {
      if (obj.subtype === "compact_boundary") {
        pushEntry(state, { id: obj.uuid || `sys-${++state._seq}`, kind: "system", text: "Context compacted", at });
        changed = true;
      } else if (obj.subtype === "api_error" && (obj.error?.message || obj.message)) {
        pushEntry(state, { id: obj.uuid || `err-${++state._seq}`, kind: "error", text: String(obj.error?.message ?? obj.message), at });
        changed = true;
      }
      continue;
    }

    if (type !== "user" && type !== "assistant") continue;
    const msg = obj.message;
    if (!msg || typeof msg !== "object") continue;
    const content = msg.content;

    if (type === "user") {
      if (typeof content === "string") {
        const text = cleanUserText(content);
        if (!text) continue;
        pushEntry(state, { id: obj.uuid || `u-${++state._seq}`, kind: "user", text, at });
        changed = true;
      } else if (Array.isArray(content)) {
        const parts = [];
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "tool_result" && block.tool_use_id) {
            const item = state._toolById.get(block.tool_use_id);
            if (item) {
              item.status = block.is_error ? "error" : "done";
              const out = truncateText(extractTextContent(block.content), 400).trim();
              if (out) item.output = out;
              changed = true;
            }
          } else if (block.type === "text" && typeof block.text === "string") {
            const text = cleanUserText(block.text);
            if (text) parts.push(text);
          }
        }
        const combined = parts.join("\n").trim();
        if (combined) {
          pushEntry(state, { id: obj.uuid || `u-${++state._seq}`, kind: "user", text: combined, at });
          changed = true;
        }
      }
      continue;
    }

    // assistant
    const model = typeof msg.model === "string" && msg.model && msg.model !== "<synthetic>" ? msg.model : null;
    if (model && state.model !== model) {
      state.model = model;
      changed = true;
    }
    const blocks = Array.isArray(content)
      ? content
      : typeof content === "string" && content.trim()
        ? [{ type: "text", text: content }]
        : [];
    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "tool_use") {
        const id = block.id || `tool-${++state._seq}`;
        let item = state._toolById.get(id);
        if (!item) {
          item = {
            id,
            kind: "tool",
            name: block.name || "Tool",
            detail: summarizeToolInput(block.input),
            output: "",
            status: "running",
            at,
          };
          state._toolById.set(id, item);
          pushEntry(state, item);
        } else {
          item.detail = summarizeToolInput(block.input) || item.detail;
        }
        changed = true;
      } else if (block.type === "text" && typeof block.text === "string") {
        const text = block.text.trim();
        if (!text) continue;
        const last = state.entries[state.entries.length - 1];
        if (last && last.kind === "assistant" && last.text === text) continue;
        pushEntry(state, { id: `a-${++state._seq}`, kind: "assistant", text, at });
        changed = true;
      }
    }
  }

  return changed;
}

export function appendCodexEntries(state, chunk) {
  if (!chunk || typeof chunk !== "string") return false;
  let changed = false;

  for (const rawLine of chunk.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || !trimmed.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    const at = parseTimestamp(obj.timestamp);
    const p = obj.payload;

    if (obj.type === "turn_context" && p && typeof p.model === "string" && p.model) {
      if (state.model !== p.model) {
        state.model = p.model;
        changed = true;
      }
      continue;
    }
    if (obj.type === "event_msg" && p && typeof p === "object") {
      if (p.type === "context_compacted") {
        pushEntry(state, { id: `csys-${++state._seq}`, kind: "system", text: "Context compacted", at });
        changed = true;
      } else if (p.type === "error" && p.message) {
        pushEntry(state, { id: `cerr-${++state._seq}`, kind: "error", text: String(p.message), at });
        changed = true;
      }
      continue;
    }
    if (obj.type !== "response_item" || !p || typeof p !== "object") continue;

    if (p.type === "message" && p.role === "user") {
      const parts = Array.isArray(p.content) ? p.content : [];
      const text = parts
        .filter(c => c && (c.type === "input_text" || c.type === "text") && typeof c.text === "string")
        .map(c => c.text)
        .join("\n")
        .trim();
      if (!text || isCodexSystemPreamble(text)) continue;
      pushEntry(state, { id: p.id || `cu-${++state._seq}`, kind: "user", text, at });
      changed = true;
      continue;
    }

    if (p.type === "message" && p.role === "assistant") {
      const parts = Array.isArray(p.content) ? p.content : [];
      const text = parts
        .filter(c => c && (c.type === "output_text" || c.type === "text") && typeof c.text === "string")
        .map(c => c.text)
        .join("\n")
        .trim();
      if (!text) continue;
      pushEntry(state, { id: p.id || `ca-${++state._seq}`, kind: "assistant", text, at });
      changed = true;
      continue;
    }

    if (p.type === "function_call" || p.type === "custom_tool_call") {
      const id = p.call_id || `ct-${++state._seq}`;
      let detail = "";
      if (typeof p.arguments === "string") {
        try {
          detail = summarizeToolInput(JSON.parse(p.arguments));
        } catch {
          detail = p.arguments.replace(/\s+/g, " ").trim().slice(0, 140);
        }
      } else if (typeof p.input === "string") {
        detail = p.input.replace(/\s+/g, " ").trim().slice(0, 140);
      }
      const item = {
        id,
        kind: "tool",
        name: p.name || "Tool",
        detail,
        output: "",
        status: "running",
        at,
      };
      state._toolById.set(id, item);
      pushEntry(state, item);
      changed = true;
      continue;
    }

    if ((p.type === "function_call_output" || p.type === "custom_tool_call_output") && p.call_id) {
      const item = state._toolById.get(p.call_id);
      if (item) {
        item.status = "done";
        const out = truncateText(typeof p.output === "string" ? p.output : extractTextContent(p.output), 400).trim();
        if (out) item.output = out;
        changed = true;
      }
    }
  }

  return changed;
}

export function appendExternalTranscriptChunk(state, chunk) {
  const prevPending = state.pendingLine ?? "";
  const combined = (prevPending.length > 4_000_000 ? "" : prevPending) + (chunk ?? "");
  const newline = combined.lastIndexOf("\n");
  state.pendingLine = combined.slice(newline + 1);
  const complete = combined.slice(0, newline + 1);
  return state.provider === "codex"
    ? appendCodexEntries(state, complete)
    : appendClaudeEntries(state, complete);
}

// Collapses consecutive tool calls into one expandable summary group so raw
// command/stdout spam never buries the user's messages and assistant replies.
export function groupPreviewEntries(entries) {
  const out = [];
  for (const entry of entries ?? []) {
    if (!entry) continue;
    if (entry.kind === "tool") {
      const prev = out[out.length - 1];
      if (prev && prev.kind === "tool_group") {
        prev.tools.push(entry);
        if (entry.status === "running") prev.running = true;
        else if (entry.status === "error") prev.errorCount++;
        else prev.doneCount++;
      } else {
        out.push({
          kind: "tool_group",
          id: `tg-${entry.id}`,
          tools: [entry],
          running: entry.status === "running",
          doneCount: entry.status === "done" ? 1 : 0,
          errorCount: entry.status === "error" ? 1 : 0,
          at: entry.at,
        });
      }
    } else {
      out.push(entry);
    }
  }
  return out;
}

export function previewUserText(text, expanded = false, maxChars = 420, maxLines = 10) {
  const raw = String(text ?? "");
  if (expanded) return { text: raw, truncated: false };
  const lines = raw.split(/\r?\n/);
  if (raw.length <= maxChars && lines.length <= maxLines) {
    return { text: raw, truncated: false };
  }
  const sliced = lines.slice(0, maxLines).join("\n");
  const clipped = sliced.length > maxChars ? sliced.slice(0, maxChars).trimEnd() : sliced.trimEnd();
  return { text: `${clipped}…`, truncated: true };
}

// POSIX shell script run via:
//   exec("sh", ["-c", POLL_EXTERNAL_SCRIPT, "external-preview", pid, cwd, hintPath, byteOffset, providerHint, sessionId, configDir], { on: machine, timeout: 15000 })
// Reads bounded initial tail (<= 512KB) or incremental UTF-8-aligned DELTA chunks from the
// external agent's JSONL transcript without ever blocking or reading unbounded history.
export const POLL_EXTERNAL_SCRIPT = `
pid="$1"
cwd="$2"
hint="$3"
offset="\${4:-0}"
prov_hint="$5"
sid_hint="$6"
cfg_hint="$7"

file=""
provider="\${prov_hint:-claude}"
session_id="$sid_hint"

if [ -n "$hint" ] && [ -f "$hint" ]; then
  file="$hint"
fi

if [ -z "$file" ] && [ "$provider" = "claude" ]; then
  claude_dir="\${cfg_hint:-\${CLAUDE_CONFIG_DIR:-$HOME/.claude}}"
  if [ -z "$session_id" ] && [ -n "$pid" ] && [ -f "$claude_dir/sessions/$pid.json" ]; then
    session_id=$(sed -n 's/.*"sessionId"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$claude_dir/sessions/$pid.json" | head -n 1)
  fi
  if [ -n "$session_id" ]; then
    if [ -n "$cwd" ]; then
      enc=$(printf '%s' "$cwd" | sed 's/[^a-zA-Z0-9-]/-/g')
      cand="$claude_dir/projects/$enc/$session_id.jsonl"
      if [ -f "$cand" ]; then file="$cand"; fi
    fi
    if [ -z "$file" ]; then
      for cand in "$claude_dir/projects"/*/"$session_id.jsonl"; do
        if [ -f "$cand" ]; then file="$cand"; break; fi
      done
    fi
  fi
fi

if [ -z "$file" ] && [ "$provider" = "codex" ] && [ -n "$pid" ]; then
  if [ -d "/proc/$pid/fd" ]; then
    cand=$(readlink "/proc/$pid/fd"/* 2>/dev/null | grep '/\\.codex/sessions/.*\\.jsonl$' | tail -n 1)
  elif command -v lsof >/dev/null 2>&1; then
    cand=$(lsof -p "$pid" -Fn 2>/dev/null | sed -n 's/^n//p' | grep '/\\.codex/sessions/.*\\.jsonl$' | tail -n 1)
  else
    cand=""
  fi
  if [ -n "$cand" ] && [ -f "$cand" ]; then
    file="$cand"
  fi
fi

if [ -z "$file" ] || [ ! -f "$file" ]; then
  printf 'NONE\\n'
  exit 0
fi

if command -v python3 >/dev/null 2>&1; then
  python3 - "$file" "$provider" "$session_id" "$hint" "$offset" <<'PY'
import os, sys

file, provider, sid, hint, offset_s = sys.argv[1:6]
offset = int(offset_s) if offset_s.isdigit() else 0
max_chunk = 1048576
max_catchup = 8388608
initial_tail = 524288
size = os.path.getsize(file)

if file == hint and size == offset:
    sys.stdout.write("UNCHANGED\\n")
    sys.exit(0)

if file == hint and 0 < offset < size and (size - offset) <= max_catchup:
    with open(file, "rb") as f:
        f.seek(offset)
        buf = f.read(max_chunk)
        if offset + len(buf) >= size:
            sys.stdout.write(f"DELTA\\t{provider}\\t{sid}\\t{size}\\t{file}\\n")
            sys.stdout.flush()
            sys.stdout.buffer.write(buf)
            sys.exit(0)
        nl = buf.rfind(b"\\n")
        if nl >= 0:
            chunk = buf[:nl + 1]
            next_off = offset + len(chunk)
            more = "\\t1" if next_off < size else ""
            sys.stdout.write(f"DELTA\\t{provider}\\t{sid}\\t{next_off}\\t{file}{more}\\n")
            sys.stdout.flush()
            sys.stdout.buffer.write(chunk)
            sys.exit(0)
        while True:
            skip = f.read(65536)
            if not skip:
                next_off = size
                break
            snl = skip.find(b"\\n")
            if snl >= 0:
                next_off = f.tell() - len(skip) + snl + 1
                break
        more = "\\t1" if next_off < size else ""
        sys.stdout.write(f"DELTA\\t{provider}\\t{sid}\\t{next_off}\\t{file}{more}\\n")
        sys.exit(0)

with open(file, "rb") as f:
    if size > initial_tail:
        f.seek(size - initial_tail)
        data = f.read()
        first_nl = data.find(b"\\n")
        if first_nl >= 0:
            data = data[first_nl + 1:]
    else:
        data = f.read()

sys.stdout.write(f"FULL\\t{provider}\\t{sid}\\t{size}\\t{file}\\n")
sys.stdout.flush()
sys.stdout.buffer.write(data)
PY
  exit 0
fi

size=$(wc -c < "$file" | tr -d '[:space:]')
if [ "$file" = "$hint" ] && [ "$size" = "$offset" ]; then
  printf 'UNCHANGED\\n'
  exit 0
fi
printf 'FULL\\t%s\\t%s\\t%s\\t%s\\n' "$provider" "$session_id" "$size" "$file"
tail -c 524288 "$file"
`;
