// Live terminal interactive prompt detection, transcript merging, and keystroke
// response builders so Chat can display and answer approvals, AskUserQuestion
// forms, ExitPlanMode confirmations, and generic CLI prompts directly.

import { stripAnsi, categorizeToolName } from "./providers.js";

const BOX_BORDER_RE = /^[─━═┄┅┈┉┌┐└┘├┤┬┴┼╭╮╰╯+\-=\s]+$/;
const STATUS_CHROME_RE = /^(?:[⏵▶▸›>]{2}|»|⏸)\s*(?:bypass|accept|auto-accept|plan mode|shift\+tab)|(?:\bshift\+tab\s+to\s+cycle\b|\besc\s+to\s+interrupt\b)|^(?:ctrl\+c\s+to\s+(?:interrupt|clear)|ctrl\+o\s+to|\?\s+for\s+shortcuts)/i;
const CURSOR_RE = /^([❯›▸▶>])\s+(.*)$/;
const NUMBERED_OPT_RE = /^(?:([❯›▸▶>])\s+)?(\d{1,2})[.)]\s+(.*)$/;
const CHECKBOX_RE = /^(\[[ xX✓✔]\]|[☐☑☒◯◉○●])\s+(.*)$/;
const FOOTER_HINT_RE = /(?:esc(?:ape)?\s+to\s+cancel|enter\s+to\s+(?:confirm|select|submit)|tab\s+to\s+amend|space\s+to\s+(?:select|toggle)|ctrl\+c\s+to\s+(?:exit|cancel)|↑\/↓|↑↓|up\/down|arrow\s+keys)/i;
const PROMPT_QUESTION_RE = /(?:\?\s*$|do you want to proceed|do you trust|quick safety check|is this a project you created|would you like to|ready to code|allow\b.*\?|approve\b|confirm\b|select an? option|choose an? option|what should|how would you like)/i;
const NON_OPTION_PREFIX_RE = /^(?:[└├│⎿╭╰•·\-–—\*:]|::|✗|✘|✖|✓|✔|⚠|\/)/;
const ELAPSED_SUMMARY_RE = /^[A-Z][a-z]+\s+for\s+\d+(?:m\s+\d+s|[smh])\b/;
const BARE_SHELL_PROMPT_RE = /^(?:[\$#%>❯›λ]|[\w.-]+@[\w.-]+[:\s].*[\$#%>❯›]?)$/;

function isUnnumberedSiblingCandidate(text, indentLen, cursorIndentLen) {
  if (!text) return false;
  if (CHECKBOX_RE.test(text)) return true;
  if (text.length > 72) return false;
  if (PROMPT_QUESTION_RE.test(text)) return false;
  if (NON_OPTION_PREFIX_RE.test(text)) return false;
  if (ELAPSED_SUMMARY_RE.test(text)) return false;
  return indentLen >= 1 && indentLen <= cursorIndentLen + 4;
}

function hasActiveRunningOrIdleComposer(tailLines) {
  const effective = [...tailLines];
  let sawStatusChrome = false;
  let sawBottomBorder = false;

  while (effective.length) {
    const last = effective[effective.length - 1].trim();
    if (!last) {
      effective.pop();
      continue;
    }
    if (BOX_BORDER_RE.test(last)) {
      sawBottomBorder = true;
      effective.pop();
      continue;
    }
    if (STATUS_CHROME_RE.test(last)) {
      if (/\besc\s+to\s+interrupt\b/i.test(last)) return true;
      sawStatusChrome = true;
      effective.pop();
      continue;
    }
    break;
  }

  if (!effective.length) return false;
  const last = effective[effective.length - 1].trim();

  // Bare shell or agent composer prompt (`❯`, `›`, `$`, `#`, etc.) at the bottom of the screen.
  if (BARE_SHELL_PROMPT_RE.test(last)) return true;

  // Claude Code / Codex composer box with draft or placeholder text enclosed by
  // horizontal dividers above the normal mode status bar.
  if (sawStatusChrome && sawBottomBorder && !FOOTER_HINT_RE.test(last)) {
    let sawComposerPrompt = CURSOR_RE.test(last);
    for (let i = effective.length - 2; i >= Math.max(0, effective.length - 8); i--) {
      const t = effective[i].trim();
      if (!t) continue;
      if (NUMBERED_OPT_RE.test(t) || CHECKBOX_RE.test(t) || FOOTER_HINT_RE.test(t)) break;
      if (BOX_BORDER_RE.test(t)) {
        if (sawComposerPrompt) return true;
        break;
      }
      if (BARE_SHELL_PROMPT_RE.test(t) || CURSOR_RE.test(t)) {
        sawComposerPrompt = true;
      }
    }
  }

  // Active spinner/status line near the bottom explicitly indicating an in-flight turn.
  for (let i = effective.length - 1; i >= Math.max(0, effective.length - 3); i--) {
    if (/\besc\s+to\s+interrupt\b/i.test(effective[i])) return true;
  }

  return false;
}

export function lastMeaningfulTerminalLine(rawScreen) {
  const lines = normalizeScreenLines(rawScreen);
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (BOX_BORDER_RE.test(trimmed) || STATUS_CHROME_RE.test(trimmed)) continue;
    if (BARE_SHELL_PROMPT_RE.test(trimmed)) continue;
    return trimmed;
  }
  return lines[lines.length - 1]?.trim() || "";
}

/**
 * Text currently sitting in the bottom composer box (draft restored by an
 * interrupt, or typed directly in the TUI), or "" when the composer is empty.
 * Only reads the box between the last two horizontal dividers above the
 * status bar, so echoed prompts in the transcript above are ignored.
 */
export function terminalComposerDraft(rawScreen) {
  const lines = normalizeScreenLines(rawScreen);
  if (!lines.length) return "";
  const tail = lines.slice(-40);

  let bottom = -1;
  for (let i = tail.length - 1; i >= 0; i--) {
    const t = tail[i].trim();
    if (!t || STATUS_CHROME_RE.test(t)) continue;
    if (BOX_BORDER_RE.test(t)) { bottom = i; break; }
    return "";
  }
  if (bottom < 0) return "";

  let top = -1;
  for (let i = bottom - 1; i >= Math.max(0, bottom - 12); i--) {
    if (BOX_BORDER_RE.test(tail[i].trim())) { top = i; break; }
  }
  if (top < 0) return "";

  const box = tail.slice(top + 1, bottom);
  const firstIdx = box.findIndex(l => l.trim());
  if (firstIdx < 0) return "";
  const m = box[firstIdx].match(CURSOR_RE);
  if (!m) return "";
  const parts = [m[2].trim()];
  for (let i = firstIdx + 1; i < box.length; i++) {
    const t = box[i].trim();
    if (t) parts.push(t);
  }
  const text = parts.filter(Boolean).join("\n").trim();
  if (!text) return "";
  if (/^Press up to edit queued messages$/i.test(text)) return "";
  if (/^Ask Codex to do anything$/i.test(text)) return "";
  return text;
}

/**
 * Keys that clear a restored or typed TUI composer draft, or null when the
 * composer is empty. Claude Code clears its draft on a double Esc, but a
 * double Esc on an empty composer opens the rewind menu, so callers must
 * send these only when a draft is present.
 */
export function buildComposerDraftClearKeys(rawScreen) {
  return terminalComposerDraft(rawScreen) ? ["esc", "esc"] : null;
}

function compactDraftText(text) {
  return String(text ?? "").replace(/\s+/g, "").trim();
}

/**
 * Whether the composer draft is the prompt an interrupt restored (or the
 * collapsed "[Pasted text #N +M lines]" stand-in for a long one), rather than
 * something the person typed directly in the terminal TUI.
 */
export function isStoppedPromptDraft(draft, stoppedTexts = []) {
  const raw = String(draft ?? "").trim();
  if (!raw) return false;
  const candidates = Array.isArray(stoppedTexts) ? stoppedTexts : [];
  if (!candidates.length) return false;
  if (/^\[Pasted text #\d+(?:\s+\+\d+ lines?)?\]$/.test(raw)) return true;
  const compact = compactDraftText(raw);
  if (!compact) return false;
  return candidates.some(t => {
    const c = compactDraftText(t);
    if (!c) return false;
    if (c === compact) return true;
    // Attachment lines are stripped from the transcript copy of a prompt but
    // stay in the TUI composer, so a draft that adds "[Attached ...]" lines
    // still counts as the restored prompt.
    return c.length >= 4 && compact.includes(c) && /\[Attached\s/.test(raw);
  });
}

function stripBoxEdges(line) {
  return line
    .replace(/^\s*[│┃║]\s?/, "")
    .replace(/\s?[│┃║]\s*$/, "")
    .replace(/\s+$/, "");
}

function normalizeScreenLines(rawScreen) {
  const cleaned = stripAnsi(String(rawScreen ?? "")).replace(/\r\n?/g, "\n");
  const lines = cleaned.split("\n").map(stripBoxEdges);
  // Trim trailing empty lines
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  while (lines.length && !lines[0].trim()) lines.shift();
  return lines;
}

export function rowsToPlainText(rowsResult) {
  if (!rowsResult || !Array.isArray(rowsResult.rows)) return "";
  const out = [];
  let current = "";
  for (const row of rowsResult.rows) {
    const cells = Array.isArray(row?.cells) ? row.cells : [];
    const text = cells.map(c => (c && typeof c.text === "string" && c.text ? c.text : " ")).join("");
    current += text;
    if (!row?.wrapped) {
      out.push(current.replace(/\s+$/, ""));
      current = "";
    }
  }
  if (current) out.push(current.replace(/\s+$/, ""));
  return out.join("\n").replace(/\n+$/, "");
}

function classifyOption(label) {
  const s = String(label ?? "").trim();
  const keySuffix = s.match(/\(([a-z0-9]|esc)\)\s*$/i);
  const explicitKey = keySuffix ? keySuffix[1].toLowerCase() : null;
  const isCustomInput = /type (?:here|something)|tell (?:claude|codex) what to|other\b|custom answer|amend\b|provide feedback/i.test(s);
  const isDecline = !isCustomInput && /^(?:no\b|deny\b|decline\b|reject\b|cancel\b|abort\b|don'?t\b)/i.test(s);
  const isAlwaysAllow = /don'?t ask again|always allow|allow .*session|for this project|allow all/i.test(s);
  const isApprove = !isDecline && !isCustomInput && /^(?:yes\b|allow\b|approve\b|proceed\b|accept\b|continue\b|run\b|apply\b)/i.test(s);
  return { explicitKey, isCustomInput, isDecline, isAlwaysAllow, isApprove };
}

function detectPromptKinds(contextText, options) {
  const lower = contextText.toLowerCase();
  const labelsJoined = options.map(o => o.label).join(" ").toLowerCase();

  if (
    /ready to code|approve.*plan|exit plan mode|proposed plan|clear context and (?:auto-accept|bypass)/.test(lower) ||
    /clear context and (?:auto-accept|bypass)|manually approve edits/.test(labelsJoined)
  ) {
    return { kind: "plan-approval", requestKind: "plan" };
  }
  if (/do you trust the files|trust this folder|trust this workspace|safety check/.test(lower)) {
    return { kind: "trust", requestKind: "permission" };
  }
  if (/bash command|run the following command|execute command|shell command|^\s*\$\s+/m.test(lower)) {
    return { kind: "approval", requestKind: "command" };
  }
  if (/\bedit file\b|\bwrite file\b|\bcreate file\b|\bupdate file\b|\bapply patch\b|\bdelete file\b|(?:edit|write|update)\([^)]+\)/i.test(contextText)) {
    return { kind: "approval", requestKind: "file-change" };
  }
  if (/\bread file\b|\bread\([^)]+\)/i.test(contextText)) {
    return { kind: "approval", requestKind: "file-read" };
  }
  if (options.some(o => o.isApprove) && options.some(o => o.isDecline || o.isCustomInput)) {
    return { kind: "approval", requestKind: "permission" };
  }
  return { kind: "choice", requestKind: "question" };
}

export function extractTerminalScreenError(rawScreen) {
  const lines = normalizeScreenLines(rawScreen);
  if (!lines.length) return null;
  const tail = lines.slice(-24);
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i].trim();
    if (!line || BOX_BORDER_RE.test(line)) continue;
    if (
      /missing environment variable:/i.test(line) ||
      /^(?:api error|provider error|authentication error|rate limit|usage limit|error:)\s*.+/i.test(line) ||
      /(?:credit balance is too low|oauth token.*expired|invalid api key|unauthorized \(401\)|429 too many requests|hit your .*usage limit)/i.test(line)
    ) {
      return line.replace(/^[✗✘✖⚠!•\-\s]+/, "").trim();
    }
  }
  return null;
}

function parseOptionBlock(tailLines, { isBlocked = false, provider = null } = {}) {
  // Strip trailing status chrome / border / footer hint lines from bottom
  const effective = [...tailLines];
  let footerHint = "";
  while (effective.length) {
    const last = effective[effective.length - 1].trim();
    if (!last || BOX_BORDER_RE.test(last) || STATUS_CHROME_RE.test(last)) {
      effective.pop();
      continue;
    }
    if (FOOTER_HINT_RE.test(last) && !NUMBERED_OPT_RE.test(last) && !CURSOR_RE.test(last)) {
      footerHint = footerHint ? `${last} · ${footerHint}` : last;
      effective.pop();
      continue;
    }
    break;
  }
  if (!effective.length) return null;

  // Scan bottom-up for the lowest option block (numbered or cursor-driven).
  // Allow skipping up to 2 unrecognized trailing lines (e.g. a disclaimer or
  // link beneath the footer hint) before finding the bottom of the option list.
  const rawOptions = [];
  let blockStart = effective.length;
  let sawCursor = false;
  let sawCheckbox = false;
  let pendingDescriptions = [];
  let pendingTrailing = [];
  let skippedTrailing = 0;

  for (let i = effective.length - 1; i >= 0; i--) {
    const line = effective[i];
    const trimmed = line.trim();
    if (!trimmed || BOX_BORDER_RE.test(trimmed)) {
      if (rawOptions.length > 0) {
        // Claude's question picker separates “Chat about this” from the other
        // numbered choices. Cross a gap only when the footer confirms a live
        // menu and the preceding row continues that same numbering.
        let previous = i - 1;
        while (previous >= 0 && (!effective[previous].trim() || BOX_BORDER_RE.test(effective[previous].trim()))) previous--;
        const precedingOption = effective[previous]?.trim().match(NUMBERED_OPT_RE);
        const continuesMenu = footerHint && rawOptions.every(o => o.number !== null)
          && precedingOption && Number(precedingOption[2]) === rawOptions[0].number - 1;
        if (!continuesMenu) break;
      }
      pendingDescriptions = [];
      pendingTrailing = [];
      if (BOX_BORDER_RE.test(trimmed) && skippedTrailing > 0 && !footerHint) break;
      continue;
    }
    if (rawOptions.length === 0 && BARE_SHELL_PROMPT_RE.test(trimmed)) {
      break;
    }

    const numMatch = trimmed.match(NUMBERED_OPT_RE);
    const curMatch = !numMatch ? trimmed.match(CURSOR_RE) : null;
    const indentMatch = !numMatch && !curMatch ? line.match(/^(\s{2,})(.+)$/) : null;

    if (numMatch) {
      const hasCursor = Boolean(numMatch[1]);
      if (hasCursor) sawCursor = true;
      const number = Number.parseInt(numMatch[2], 10);
      let label = numMatch[3].trim();
      let checked = false;
      const cb = label.match(CHECKBOX_RE);
      if (cb) {
        sawCheckbox = true;
        checked = /x|✓|✔|☑|◉|●/i.test(cb[1]);
        label = cb[2].trim();
      }
      const descParts = rawOptions.length === 0 && pendingTrailing.length > 0
        ? pendingTrailing.slice(0, 2).map(x => x.text)
        : pendingDescriptions;
      rawOptions.unshift({
        number,
        selected: hasCursor,
        checked,
        label,
        description: descParts.reverse().join(" ").trim(),
      });
      pendingDescriptions = [];
      pendingTrailing = [];
      blockStart = i;
      continue;
    }

    if (curMatch) {
      // Unnumbered cursor option (e.g., `❯ Yes` / `  No`, or `> No, exit` / `  Yes, I trust this folder`)
      const text = curMatch[2].trim();
      const cursorIndent = (line.match(/^(\s*)/)?.[1] ?? "").length;
      // Don't treat a bare shell prompt `❯ `, long sentence, or echoed slash command (`> /model ...`) as a menu option.
      if (!text || text.length > 140 || (!CHECKBOX_RE.test(text) && text.startsWith("/"))) {
        if (rawOptions.length > 0) break;
        pendingTrailing = [];
        if (++skippedTrailing > 2) break;
        continue;
      }
      sawCursor = true;
      let label = text;
      let checked = false;
      const cb = label.match(CHECKBOX_RE);
      if (cb) {
        sawCheckbox = true;
        checked = /x|✓|✔|☑|◉|●/i.test(cb[1]);
        label = cb[2].trim();
      }

      // When scanning bottom-up and the cursor is on the first (or middle) option of
      // an unnumbered menu, its sibling options below it were captured in pendingTrailing.
      const trailingBelow = rawOptions.length === 0 && pendingTrailing.length > 0
        ? [...pendingTrailing].reverse()
        : [];
      const belowSiblings = [];
      for (const item of trailingBelow) {
        if (isUnnumberedSiblingCandidate(item.text, item.indent, cursorIndent)) {
          belowSiblings.push(item);
        } else {
          break;
        }
      }

      if (belowSiblings.length > 0) {
        for (let bi = belowSiblings.length - 1; bi >= 0; bi--) {
          const itemText = belowSiblings[bi].text;
          const scb = itemText.match(CHECKBOX_RE);
          let sLabel = itemText;
          let sChecked = false;
          if (scb) {
            sawCheckbox = true;
            sChecked = /x|✓|✔|☑|◉|●/i.test(scb[1]);
            sLabel = scb[2].trim();
          }
          rawOptions.unshift({
            number: null,
            selected: false,
            checked: sChecked,
            label: sLabel,
            description: "",
          });
        }
        rawOptions.unshift({
          number: null,
          selected: true,
          checked,
          label,
          description: "",
        });
      } else {
        const descParts = rawOptions.length === 0 && pendingTrailing.length > 0
          ? pendingTrailing.slice(0, 2).map(x => x.text)
          : pendingDescriptions;
        rawOptions.unshift({
          number: null,
          selected: true,
          checked,
          label,
          description: descParts.reverse().join(" ").trim(),
        });
      }
      pendingDescriptions = [];
      pendingTrailing = [];
      blockStart = i;
      continue;
    }

    // Check if an indented line is either an unnumbered sibling option or a description for the option above
    if (indentMatch && rawOptions.length > 0) {
      const indentText = indentMatch[2].trim();
      const cb = indentText.match(CHECKBOX_RE);
      if (cb) {
        sawCheckbox = true;
        const checked = /x|✓|✔|☑|◉|●/i.test(cb[1]);
        rawOptions.unshift({
          number: null,
          selected: false,
          checked,
          label: cb[2].trim(),
          description: pendingDescriptions.reverse().join(" ").trim(),
        });
        pendingDescriptions = [];
        blockStart = i;
        continue;
      }
      // If we already have a cursor-only option (no numbers), indented short labels right beside it can be sibling options
      if (
        rawOptions.every(o => o.number === null) &&
        indentText.length <= 72 &&
        !PROMPT_QUESTION_RE.test(indentText) &&
        !NON_OPTION_PREFIX_RE.test(indentText) &&
        !ELAPSED_SUMMARY_RE.test(indentText)
      ) {
        rawOptions.unshift({
          number: null,
          selected: false,
          checked: false,
          label: indentText,
          description: "",
        });
        blockStart = i;
        continue;
      }
      // Wrapped VT rows are rejoined by rowsToPlainText; numbered-choice
      // descriptions can therefore exceed one terminal line. Keep them bounded.
      if (pendingDescriptions.length < 2 && (indentText.length <= 140 || rawOptions.every(o => o.number !== null))) {
        pendingDescriptions.push(indentText.slice(0, 2000));
        continue;
      }
    }

    // Handle trailing sibling options, descriptions, or footer lines beneath the lowest matched option
    if (rawOptions.length === 0) {
      if (FOOTER_HINT_RE.test(trimmed)) {
        footerHint = footerHint ? `${trimmed} · ${footerHint}` : trimmed;
        pendingDescriptions = [];
        pendingTrailing = [];
        continue;
      }
      if (
        indentMatch &&
        !NON_OPTION_PREFIX_RE.test(indentMatch[2].trim()) &&
        !ELAPSED_SUMMARY_RE.test(indentMatch[2].trim()) &&
        pendingTrailing.length < 8 &&
        indentMatch[2].trim().length <= 140
      ) {
        pendingTrailing.push({ text: indentMatch[2].trim(), indent: indentMatch[1].length });
        continue;
      }
      if (++skippedTrailing <= 2) {
        pendingDescriptions = [];
        pendingTrailing = [];
        continue;
      }
      break;
    }

    break;
  }

  if (rawOptions.length < 2) return null;

  // Validate numbering if numbered (must start at 1 and be sequential)
  const numbered = rawOptions.filter(o => o.number !== null);
  if (numbered.length > 0) {
    if (numbered.length !== rawOptions.length) return null;
    for (let idx = 0; idx < rawOptions.length; idx++) {
      if (rawOptions[idx].number !== idx + 1) return null;
    }
  }

  // Extract context lines above the option block (question + command/file detail)
  const above = [];
  for (let i = blockStart - 1; i >= Math.max(0, blockStart - 14); i--) {
    const trimmed = effective[i].trim();
    if (BOX_BORDER_RE.test(trimmed)) {
      if (above.length > 0) break;
      continue;
    }
    if (!trimmed) {
      if (above.length >= 4) break;
      if (above.length > 0) above.unshift("");
      continue;
    }
    above.unshift(effective[i]);
  }
  while (above.length && !above[0].trim()) above.shift();
  while (above.length && !above[above.length - 1].trim()) above.pop();

  const questionLine = [...above].reverse().find(l => l.trim() && PROMPT_QUESTION_RE.test(l.trim()))?.trim()
    ?? [...above].reverse().find(l => l.trim())?.trim()
    ?? "";

  // Being blocked is not enough: terminal screens can contain ordinary
  // numbered lines (queued chat messages, markdown lists, recap blocks) while
  // blocked. Require a real menu signal — a cursor, checkbox, footer hint,
  // question line, or option words that behave like a prompt.
  const normalizedOptions = rawOptions.map((opt) => ({ label: opt.label, meta: classifyOption(opt.label) }));
  const looksLikeMenuOption = normalizedOptions.some(({ meta }) =>
    meta.isApprove || meta.isDecline || meta.isCustomInput || meta.isAlwaysAllow);
  const looksLikeQueuedMessage = rawOptions.some((opt) =>
    /^\[Attached (?:image|file|screenshot)/i.test(String(opt.label ?? "").trim()));
  const hasCorroboratingSignal =
    sawCheckbox ||
    Boolean(footerHint) ||
    PROMPT_QUESTION_RE.test(questionLine) ||
    looksLikeMenuOption;
  // For unnumbered non-checkbox blocks, `❯ ` / `› ` alone is ambiguous with echoed
  // user chat messages in Claude Code / Codex, so require a corroborating prompt signal.
  const hasInteractiveSignal = numbered.length > 0
    ? (sawCursor || hasCorroboratingSignal)
    : hasCorroboratingSignal;

  if (!hasInteractiveSignal) return null;
  if (looksLikeQueuedMessage && !sawCursor && !sawCheckbox && !footerHint) return null;

  const detailLines = above.filter(l => l.trim() !== questionLine);
  const detail = detailLines.join("\n").trim();

  const options = rawOptions.map((opt, idx) => {
    const meta = classifyOption(opt.label);
    return {
      index: idx,
      number: opt.number,
      key: meta.explicitKey ?? (opt.number !== null ? String(opt.number) : null),
      label: opt.label,
      description: opt.description,
      selected: opt.selected,
      checked: opt.checked,
      ...meta,
    };
  });

  const selectedIndex = Math.max(0, options.findIndex(o => o.selected));
  const contextText = [detail, questionLine].filter(Boolean).join("\n");
  const { kind, requestKind } = detectPromptKinds(contextText, options);

  return {
    id: `screen-${kind}-${questionLine.slice(0, 32)}-${options.length}`,
    source: "screen",
    provider,
    kind: sawCheckbox ? "question" : kind,
    requestKind: sawCheckbox ? "question" : requestKind,
    title: questionLine || (kind === "approval" ? "Approval required" : "Terminal needs your reply"),
    question: questionLine,
    detail,
    options,
    multiSelect: sawCheckbox,
    hasCursor: sawCursor,
    selectedIndex,
    allowCancel: /esc/i.test(footerHint) || options.some(o => o.isDecline),
    allowAmend: /tab\s+to\s+amend/i.test(footerHint) || options.some(o => o.isCustomInput),
    footerHint,
    screenExcerpt: tailLines.slice(-18).join("\n").trim(),
  };
}

function parseSingleLinePrompt(tailLines, { provider = null } = {}) {
  const nonEmpty = tailLines
    .map(l => l.trim())
    .filter(l => l && !BOX_BORDER_RE.test(l) && !STATUS_CHROME_RE.test(l));
  if (!nonEmpty.length) return null;

  const last = nonEmpty[nonEmpty.length - 1];
  const prev = nonEmpty.length > 1 ? nonEmpty[nonEmpty.length - 2] : "";

  // 1. Yes / No confirmation prompts: [y/N], (Y/n), (yes/no), (yes/no/[fingerprint])?
  const ynMatch = last.match(/(\[(?:y\/n|Y\/n|y\/N|yes\/no)\]|(?:\((?:y\/n|Y\/n|y\/N|yes\/no(?:\/\[fingerprint\])?)\)))\s*[?:]?\s*$/i);
  if (ynMatch) {
    const token = ynMatch[1];
    const defaultYes = /Y\/n|yes\/NO/.test(token);
    const usesFullWord = /yes\/no/i.test(token);
    return {
      id: `confirm-${last.slice(0, 40)}`,
      source: "screen",
      provider,
      kind: "confirm",
      requestKind: "permission",
      title: last,
      question: last,
      detail: prev,
      defaultYes,
      options: [
        {
          index: 0,
          number: 1,
          key: "y",
          sendText: usesFullWord ? "yes" : "y",
          label: defaultYes ? "Yes (default)" : "Yes",
          description: "",
          selected: defaultYes,
          checked: false,
          isApprove: true,
          isDecline: false,
          isCustomInput: false,
          isAlwaysAllow: false,
        },
        {
          index: 1,
          number: 2,
          key: "n",
          sendText: usesFullWord ? "no" : "n",
          label: !defaultYes ? "No (default)" : "No",
          description: "",
          selected: !defaultYes,
          checked: false,
          isApprove: false,
          isDecline: true,
          isCustomInput: false,
          isAlwaysAllow: false,
        },
      ],
      multiSelect: false,
      hasCursor: false,
      selectedIndex: defaultYes ? 0 : 1,
      allowCancel: true,
      allowAmend: false,
      footerHint: "",
      screenExcerpt: nonEmpty.slice(-12).join("\n"),
    };
  }

  // 2. Press Enter / any key prompts
  if (/press\s+(?:enter|return|any\s+key)\s+to\s+continue|hit\s+enter\s+to/i.test(last)) {
    return {
      id: `enter-${last.slice(0, 40)}`,
      source: "screen",
      provider,
      kind: "press-enter",
      requestKind: "permission",
      title: last,
      question: last,
      detail: prev,
      options: [
        {
          index: 0,
          number: 1,
          key: "enter",
          label: "Continue (Enter)",
          description: "",
          selected: true,
          checked: false,
          isApprove: true,
          isDecline: false,
          isCustomInput: false,
          isAlwaysAllow: false,
        },
      ],
      multiSelect: false,
      hasCursor: false,
      selectedIndex: 0,
      allowCancel: true,
      allowAmend: false,
      footerHint: "",
      screenExcerpt: nonEmpty.slice(-12).join("\n"),
    };
  }

  // 3. Password / passphrase / secret input prompts
  if (/(?:password|passphrase|pin|verification code|2fa code|otp|token)\s*(?:for [^:]+)?:\s*$/i.test(last)) {
    return {
      id: `secret-${last.slice(0, 40)}`,
      source: "screen",
      provider,
      kind: "input",
      requestKind: "permission",
      secret: true,
      title: last,
      question: last,
      detail: prev,
      options: [],
      multiSelect: false,
      hasCursor: false,
      selectedIndex: 0,
      allowCancel: true,
      allowAmend: false,
      footerHint: "",
      screenExcerpt: nonEmpty.slice(-10).join("\n"),
    };
  }

  return null;
}

export function parseTerminalScreenPrompt(rawScreen, { isBlocked = false, provider = null } = {}) {
  const lines = normalizeScreenLines(rawScreen);
  if (!lines.length) return null;
  const tail = lines.slice(-40);

  if (hasActiveRunningOrIdleComposer(tail)) return null;

  const optionPrompt = parseOptionBlock(tail, { isBlocked, provider });
  if (optionPrompt) return optionPrompt;

  const singlePrompt = parseSingleLinePrompt(tail, { provider });
  if (singlePrompt) return singlePrompt;

  return null;
}

export function buildBlockedFallbackPrompt(rawScreen, pendingTool = null, provider = null) {
  const lines = normalizeScreenLines(rawScreen);
  const excerpt = lines
    .filter(l => !STATUS_CHROME_RE.test(l.trim()) && !BOX_BORDER_RE.test(l.trim()))
    .slice(-14)
    .join("\n")
    .trim();
  const title = pendingTool?.title
    ? `Waiting for reply (${pendingTool.title})`
    : "Terminal is waiting for your reply";
  return {
    id: `blocked-${pendingTool?.id ?? "raw"}-${excerpt.slice(-24)}`,
    source: "fallback",
    provider,
    kind: "raw-blocked",
    requestKind: pendingTool ? categorizeToolName(pendingTool.title) : "permission",
    title,
    question: title,
    detail: pendingTool?.detail || "",
    options: [],
    multiSelect: false,
    hasCursor: false,
    selectedIndex: 0,
    allowCancel: true,
    allowAmend: false,
    footerHint: "Use the live terminal below to reply",
    screenExcerpt: excerpt,
  };
}

export function mergeTerminalPrompt(screenPrompt, transcriptState, termInfo, rawScreen = "") {
  const provider = transcriptState?.provider || screenPrompt?.provider || null;
  const isBlocked = termInfo?.status === "blocked" || termInfo?.status === "error";

  // 1. Structured AskUserQuestion from Claude transcript gives full multi-question metadata.
  const pq = transcriptState?.pendingQuestion;
  if (pq && Array.isArray(pq.questions) && pq.questions.length > 0 && (isBlocked || screenPrompt)) {
    return {
      id: `q-${pq.toolUseId}`,
      source: "transcript",
      provider: provider || "claude",
      kind: "question",
      requestKind: "question",
      toolUseId: pq.toolUseId,
      title: pq.questions[0]?.header || "Question from agent",
      question: pq.questions[0]?.question || "",
      detail: "",
      questions: pq.questions,
      options: pq.questions[0]?.options?.map((o, idx) => ({
        index: idx,
        number: idx + 1,
        key: String(idx + 1),
        label: o.label,
        description: o.description || "",
        preview: o.preview || "",
        selected: idx === (screenPrompt?.selectedIndex ?? 0),
        checked: false,
        isCustomInput: false,
        isDecline: false,
        isAlwaysAllow: false,
        isApprove: false,
      })) ?? [],
      multiSelect: Boolean(pq.questions[0]?.multiSelect),
      hasCursor: Boolean(screenPrompt?.hasCursor),
      selectedIndex: screenPrompt?.selectedIndex ?? 0,
      allowCancel: true,
      allowAmend: true,
      footerHint: screenPrompt?.footerHint || "Choose an option or type a custom answer below",
      screenExcerpt: screenPrompt?.screenExcerpt || normalizeScreenLines(rawScreen).slice(-14).join("\n"),
    };
  }

  // 2. Structured ExitPlanMode from Claude transcript -> plan approval card with full plan markdown.
  const pp = transcriptState?.pendingPlan;
  if (pp && (isBlocked || screenPrompt)) {
    const options = screenPrompt?.options?.length
      ? screenPrompt.options
      : [
          {
            index: 0,
            number: 1,
            key: "1",
            label: "Yes, approve and implement",
            description: "",
            selected: true,
            checked: false,
            isApprove: true,
            isDecline: false,
            isAlwaysAllow: false,
            isCustomInput: false,
          },
          {
            index: 1,
            number: 2,
            key: "2",
            label: "Yes, manually approve edits",
            description: "",
            selected: false,
            checked: false,
            isApprove: true,
            isDecline: false,
            isAlwaysAllow: false,
            isCustomInput: false,
          },
          {
            index: 2,
            number: 3,
            key: "3",
            label: "Request changes",
            description: "Type feedback in the composer below",
            selected: false,
            checked: false,
            isApprove: false,
            isDecline: false,
            isAlwaysAllow: false,
            isCustomInput: true,
          },
        ];
    return {
      id: `plan-${pp.toolUseId}`,
      source: screenPrompt ? "merged" : "transcript",
      provider: provider || "claude",
      kind: "plan-approval",
      requestKind: "plan",
      toolUseId: pp.toolUseId,
      title: screenPrompt?.title || "Plan approval",
      question: screenPrompt?.question || "Approve this plan to start implementation?",
      detail: screenPrompt?.detail || "",
      planTitle: pp.title || "Proposed plan",
      planMarkdown: pp.markdown || "",
      options,
      multiSelect: false,
      hasCursor: Boolean(screenPrompt?.hasCursor),
      selectedIndex: screenPrompt?.selectedIndex ?? 0,
      allowCancel: true,
      allowAmend: true,
      footerHint: screenPrompt?.footerHint || "Approve plan or type feedback below",
      screenExcerpt: screenPrompt?.screenExcerpt || "",
    };
  }

  // 3. Live screen prompt enriched with pending tool details from transcript.
  const pt = transcriptState?.pendingTool;
  if (screenPrompt) {
    if (pt && screenPrompt.kind === "approval") {
      return {
        ...screenPrompt,
        source: "merged",
        toolName: pt.title,
        requestKind: screenPrompt.requestKind === "permission" && pt.toolCategory
          ? pt.toolCategory
          : screenPrompt.requestKind,
        detail: screenPrompt.detail || pt.command || pt.filePath || pt.detail || "",
        filePath: pt.filePath || "",
        command: pt.command || "",
        diff: pt.diff || null,
      };
    }
    return screenPrompt;
  }

  // 4. Fallback when terminal explicitly reports blocked status even if TUI didn't match a known template.
  if (isBlocked) {
    return buildBlockedFallbackPrompt(rawScreen, pt, provider);
  }

  return null;
}

function arrowSteps(fromIndex, toIndex) {
  const delta = toIndex - fromIndex;
  if (delta === 0) return [];
  const dir = delta > 0 ? "down" : "up";
  return Array.from({ length: Math.abs(delta) }, () => dir);
}

/**
 * Translates a user's Chat response to an interactive terminal prompt into an
 * ordered list of `hc` operations (`{ type: "keys", keys }` or `{ type: "send", text }`).
 */
export function buildTerminalPromptResponseActions(prompt, response) {
  if (!prompt || !response) return [];

  if (response.type === "cancel") {
    return [{ type: "keys", keys: ["esc"] }];
  }
  if (response.type === "key" && response.key) {
    return [{ type: "keys", keys: [String(response.key)] }];
  }
  if (response.type === "text") {
    const text = String(response.text ?? "");
    return [{ type: "send", text }];
  }
  if (response.type === "press-enter") {
    return [{ type: "keys", keys: ["enter"] }];
  }
  if (response.type === "confirm") {
    const opt = response.accept
      ? prompt.options?.find(o => o.isApprove) ?? prompt.options?.[0]
      : prompt.options?.find(o => o.isDecline) ?? prompt.options?.[1];
    return [{ type: "send", text: opt?.sendText ?? (response.accept ? "y" : "n") }];
  }

  if (response.type === "option") {
    const idx = Number(response.optionIndex ?? 0);
    const opt = prompt.options?.[idx];
    if (!opt) return [];

    if (prompt.kind === "confirm") {
      return [{ type: "send", text: opt.sendText ?? (opt.isApprove ? "y" : "n") }];
    }
    if (prompt.kind === "press-enter") {
      return [{ type: "keys", keys: ["enter"] }];
    }
    if (opt.explicitKey) {
      return [{ type: "keys", keys: [opt.explicitKey] }];
    }
    if (prompt.hasCursor) {
      return [{ type: "keys", keys: [...arrowSteps(prompt.selectedIndex ?? 0, idx), "enter"] }];
    }
    if (opt.number !== null && opt.number !== undefined) {
      return [{ type: "keys", keys: [String(opt.number)] }];
    }
    return [{ type: "keys", keys: [...arrowSteps(prompt.selectedIndex ?? 0, idx), "enter"] }];
  }

  if (response.type === "feedback") {
    const text = String(response.text ?? "").trim();
    if (!text) return [];
    const options = Array.isArray(prompt.options) ? prompt.options : [];
    const customOpt = options.find(o => o.isCustomInput);
    const declineOpt = options.find(o => o.isDecline);
    const target = customOpt || declineOpt;
    if (!target) {
      return [{ type: "send", text }];
    }
    const actions = [];
    if (target.explicitKey && target.explicitKey !== "esc") {
      actions.push({ type: "keys", keys: [target.explicitKey] });
    } else if (prompt.hasCursor) {
      actions.push({ type: "keys", keys: [...arrowSteps(prompt.selectedIndex ?? 0, target.index), "enter"] });
    } else if (target.number !== null && target.number !== undefined) {
      actions.push({ type: "keys", keys: [String(target.number)] });
    }
    actions.push({ type: "send", text });
    return actions;
  }

  // Multi-question / single-question AskUserQuestion structured submission
  if (response.type === "question-answers") {
    const questions = Array.isArray(prompt.questions) ? prompt.questions : [];
    const answers = response.answers ?? {};
    const actions = [];
    for (let qi = 0; qi < questions.length; qi++) {
      const q = questions[qi];
      const qId = q.id || `q-${qi}`;
      const ans = answers[qId] ?? {};
      const opts = Array.isArray(q.options) ? q.options : [];
      const custom = String(ans.customText ?? "").trim();
      const selected = Array.isArray(ans.selectedIndices) ? ans.selectedIndices : [];

      if (custom) {
        // Claude Code AskUserQuestion puts "Type something." right after the N options (index N = option N+1).
        const customIdx = opts.length;
        actions.push({ type: "keys", keys: [...arrowSteps(0, customIdx), "enter"] });
        actions.push({ type: "send", text: custom });
      } else if (q.multiSelect) {
        const sorted = [...new Set(selected)].filter(i => i >= 0 && i < opts.length).sort((a, b) => a - b);
        let cursor = 0;
        const keys = [];
        for (const targetIdx of sorted) {
          keys.push(...arrowSteps(cursor, targetIdx), "space");
          cursor = targetIdx;
        }
        // Navigate down to Submit/Next or press enter
        keys.push("enter");
        actions.push({ type: "keys", keys });
      } else {
        const pick = selected[0] ?? 0;
        if (qi === 0 && prompt.hasCursor) {
          actions.push({ type: "keys", keys: [...arrowSteps(prompt.selectedIndex ?? 0, pick), "enter"] });
        } else {
          actions.push({ type: "keys", keys: [String(pick + 1)] });
        }
      }
    }
    // Multi-question Claude AskUserQuestion ends with a confirmation screen ("Submit answers")
    if (questions.length > 1) {
      actions.push({ type: "keys", keys: ["enter"] });
    }
    return actions;
  }

  return [];
}
