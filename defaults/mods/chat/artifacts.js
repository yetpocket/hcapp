// Native GPUI rich Markdown artifact extractors & render helpers (t3code parity):
// - Mermaid diagram parser (flowchart/graph/sequence/state/class -> visual node/edge cards)
// - GFM Markdown table parser + CSV & SVG/PNG exporters
// - HTML / SVG fenced code preview cards

function escapeXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function cleanNodeLabel(raw) {
  const s = String(raw ?? "").trim();
  const m = s.match(/^([A-Za-z0-9_.-]+)\s*(?:\[\((.+?)\)\]|\(\((.+?)\)\)|\{\{(.+?)\}\}|\[(.+?)\]|\((.+?)\)|\{(.+?)\})$/);
  if (!m) return { id: s, label: s, shape: "box" };
  const id = m[1];
  const label = (m[2] || m[3] || m[4] || m[5] || m[6] || m[7] || id).replace(/^["']|["']$/g, "").trim();
  const shape = m[7] || m[4] ? "decision" : m[3] || m[6] ? "round" : m[2] ? "db" : "box";
  return { id, label, shape };
}

export function parseMermaidDiagram(source) {
  const raw = String(source ?? "").trim();
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith("%%"));
  const header = (lines[0] ?? "").toLowerCase();

  let diagramType = "Diagram";
  if (/^(?:flowchart|graph)\b/.test(header)) diagramType = "Flowchart";
  else if (/^sequencediagram\b/.test(header)) diagramType = "Sequence";
  else if (/^statediagram/.test(header)) diagramType = "State";
  else if (/^classdiagram\b/.test(header)) diagramType = "Class";
  else if (/^erdiagram\b/.test(header)) diagramType = "ER";
  else if (/^gantt\b/.test(header)) diagramType = "Gantt";
  else if (/^pie\b/.test(header)) diagramType = "Pie";

  const nodes = new Map();
  const edges = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^(?:subgraph|end|style|classDef|class|click|participant|actor|direction|note|loop|alt|else|opt)\b/i.test(line)) {
      if (/^(?:participant|actor)\s+/i.test(line)) {
        const pm = line.match(/^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i);
        if (pm) nodes.set(pm[1], { id: pm[1], label: (pm[2] || pm[1]).trim(), shape: "actor" });
      }
      continue;
    }

    // Sequence diagram arrows: Alice->>Bob: Hello
    const seqMatch = line.match(/^([A-Za-z0-9_.-]+)\s*(->>|-->>|->|-->|-x|--x)\s*([A-Za-z0-9_.-]+)\s*:\s*(.+)$/);
    if (seqMatch && diagramType === "Sequence") {
      const from = seqMatch[1].trim();
      const to = seqMatch[3].trim();
      const label = seqMatch[4].trim();
      if (!nodes.has(from)) nodes.set(from, { id: from, label: from, shape: "actor" });
      if (!nodes.has(to)) nodes.set(to, { id: to, label: to, shape: "actor" });
      edges.push({ from, fromLabel: nodes.get(from).label, to, toLabel: nodes.get(to).label, label, arrow: seqMatch[2] });
      continue;
    }

    // Flowchart / state edges: A[Start] -->|yes| B{Done} or A -- yes --> B
    const flowMatch = line.match(/^(.+?)\s*(?:-->\|([^|]+)\||--\s+([^->]+?)\s+-->|==>|-.->|-->|->)\s*(.+)$/);
    if (flowMatch) {
      const left = cleanNodeLabel(flowMatch[1]);
      const right = cleanNodeLabel(flowMatch[4]);
      const label = (flowMatch[2] || flowMatch[3] || "").trim();
      if (!nodes.has(left.id) || left.label !== left.id) nodes.set(left.id, left);
      if (!nodes.has(right.id) || right.label !== right.id) nodes.set(right.id, right);
      edges.push({
        from: left.id,
        fromLabel: nodes.get(left.id).label,
        to: right.id,
        toLabel: nodes.get(right.id).label,
        label,
        arrow: "→",
      });
      continue;
    }

    // Standalone node declaration: A[Label]
    const solo = cleanNodeLabel(line);
    if (solo.label !== solo.id && !nodes.has(solo.id)) {
      nodes.set(solo.id, solo);
    }
  }

  return {
    diagramType,
    nodes: [...nodes.values()],
    edges,
    lineCount: lines.length,
  };
}

function splitTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map(cell => cell.trim());
}

function parseAlignmentRow(line) {
  const cells = splitTableRow(line);
  if (!cells.length) return null;
  const aligns = [];
  for (const c of cells) {
    if (!/^:?-{2,}:?$/.test(c)) return null;
    if (c.startsWith(":") && c.endsWith(":")) aligns.push("center");
    else if (c.endsWith(":")) aligns.push("right");
    else aligns.push("left");
  }
  return aligns;
}

export function parseMarkdownTables(markdown) {
  const lines = String(markdown ?? "").split(/\r?\n/);
  const tables = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!trimmed.includes("|") || i + 1 >= lines.length) continue;

    const aligns = parseAlignmentRow(lines[i + 1]);
    if (!aligns) continue;
    const headers = splitTableRow(lines[i]);
    if (headers.length !== aligns.length || headers.length < 2) continue;

    const rows = [];
    let j = i + 2;
    while (j < lines.length) {
      const rowLine = lines[j].trim();
      if (!rowLine || !rowLine.includes("|") || /^```/.test(rowLine)) break;
      const cells = splitTableRow(rowLine);
      if (cells.length === 0) break;
      // Pad or trim to match header count
      const normalized = headers.map((_, ci) => cells[ci] ?? "");
      rows.push(normalized);
      j++;
    }

    if (rows.length > 0) {
      tables.push({
        id: `tbl-${tables.length}`,
        kind: "table",
        headers,
        alignments: aligns,
        rows,
      });
      i = j - 1;
    }
  }

  return tables;
}

export function tableToCsv(table) {
  if (!table || !Array.isArray(table.headers)) return "";
  const escapeCell = cell => {
    const s = String(cell ?? "");
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const all = [table.headers, ...(table.rows ?? [])];
  return all.map(row => row.map(escapeCell).join(",")).join("\n");
}

export function tableToSvg(table, palette = {}) {
  const headers = Array.isArray(table?.headers) ? table.headers : [];
  const rows = Array.isArray(table?.rows) ? table.rows : [];
  const bg = palette.background || "#17191d";
  const surface = palette.surface || "#202329";
  const border = palette.border || "#343842";
  const fg = palette.foreground || "#eeeeef";
  const muted = palette.muted || "#a1a4ad";

  const colWidths = headers.map((h, ci) => {
    const maxChars = Math.max(
      String(h).length,
      ...rows.map(r => String(r[ci] ?? "").length),
    );
    return Math.max(96, Math.min(280, maxChars * 8 + 28));
  });
  const totalWidth = Math.max(240, colWidths.reduce((a, b) => a + b, 0) + 24);
  const rowH = 34;
  const headerH = 38;
  const totalHeight = 24 + headerH + rows.length * rowH;

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${totalHeight}" viewBox="0 0 ${totalWidth} ${totalHeight}">`,
    `<rect width="100%" height="100%" rx="12" fill="${bg}"/>`,
    `<rect x="12" y="12" width="${totalWidth - 24}" height="${totalHeight - 24}" rx="8" fill="${surface}" stroke="${border}" stroke-width="1"/>`,
  ];

  // Header row
  let x = 12;
  for (let ci = 0; ci < headers.length; ci++) {
    const w = colWidths[ci];
    parts.push(`<text x="${x + 12}" y="36" fill="${fg}" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="13" font-weight="600">${escapeXml(String(headers[ci]).slice(0, 32))}</text>`);
    x += w;
  }
  parts.push(`<line x1="12" y1="${12 + headerH}" x2="${totalWidth - 12}" y2="${12 + headerH}" stroke="${border}" stroke-width="1"/>`);

  // Data rows
  for (let ri = 0; ri < rows.length; ri++) {
    const y = 12 + headerH + ri * rowH;
    if (ri > 0) {
      parts.push(`<line x1="12" y1="${y}" x2="${totalWidth - 12}" y2="${y}" stroke="${border}" stroke-opacity="0.5" stroke-width="1"/>`);
    }
    let rx = 12;
    for (let ci = 0; ci < headers.length; ci++) {
      const w = colWidths[ci];
      const val = String(rows[ri]?.[ci] ?? "").slice(0, 32);
      parts.push(`<text x="${rx + 12}" y="${y + 22}" fill="${muted}" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="12.5">${escapeXml(val)}</text>`);
      rx += w;
    }
  }
  parts.push("</svg>");
  return parts.join("\n");
}

export const EXPORT_SVG_TO_PNG_SCRIPT = `
svg_path="$1"
png_path="$2"
dir=$(dirname "$png_path")
mkdir -p "$dir"
if command -v rsvg-convert >/dev/null 2>&1; then
  rsvg-convert -o "$png_path" "$svg_path" && printf 'PNG\\t%s\\n' "$png_path" && exit 0
fi
if command -v qlmanage >/dev/null 2>&1; then
  tmp_dir=$(mktemp -d)
  if qlmanage -t -s 1600 -o "$tmp_dir" "$svg_path" >/dev/null 2>&1; then
    cand="$tmp_dir/$(basename "$svg_path").png"
    if [ -f "$cand" ]; then
      mv -f "$cand" "$png_path"
      rm -rf "$tmp_dir"
      printf 'PNG\\t%s\\n' "$png_path"
      exit 0
    fi
  fi
  rm -rf "$tmp_dir"
fi
printf 'SVG\\t%s\\n' "$svg_path"
`;

/**
 * Extracts Mermaid diagrams, HTML/SVG fenced previews, and GFM tables from
 * assistant markdown so Herdr Chat can render rich native artifact cards.
 */
export function extractMarkdownArtifacts(markdown) {
  const s = String(markdown ?? "");
  if (!s) return { mermaid: [], html: [], tables: [] };

  const mermaid = [];
  const html = [];
  const fenceRe = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g;
  let match;
  while ((match = fenceRe.exec(s)) !== null) {
    const lang = (match[1] || "").trim().toLowerCase();
    const body = (match[2] || "").trim();
    if (!body) continue;
    if (lang === "mermaid") {
      const parsed = parseMermaidDiagram(body);
      mermaid.push({
        id: `mmd-${mermaid.length}`,
        kind: "mermaid",
        source: body,
        ...parsed,
      });
    } else if ((lang === "html" || lang === "svg") && /<[a-z][^>]*>/i.test(body)) {
      const titleMatch = body.match(/<title>([\s\S]*?)<\/title>/i) || body.match(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i);
      const title = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, "").trim().slice(0, 60) : (lang === "svg" ? "SVG Preview" : "HTML Preview");
      html.push({
        id: `html-${html.length}`,
        kind: "html",
        lang,
        title,
        source: body,
      });
    }
  }

  const tables = parseMarkdownTables(s);
  return { mermaid, html, tables };
}
