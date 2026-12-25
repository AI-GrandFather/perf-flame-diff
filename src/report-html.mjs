/**
 * Standalone interactive HTML Differential Flamegraph generator.
 * Zero external CDN dependencies — embeds Canvas renderer, zoom/icicle/search controls,
 * hover tooltips, and sortable regression/improvement tables in one self-contained file.
 */

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Extract all inline <script> bodies from an HTML document (for syntax verification).
 *
 * @param {string} html
 * @returns {string[]}
 */
export function extractInlineScripts(html) {
  const scripts = [];
  const re = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    scripts.push(m[1]);
  }
  return scripts;
}

/**
 * Render a standalone single-file HTML differential flamegraph report.
 *
 * @param {ReturnType<import("./diff.mjs").diffProfiles>} diff
 * @param {{ title?: string, budget?: ReturnType<import("./diff.mjs").evaluateBudget> | null }} [options]
 * @returns {string}
 */
export function generateHtmlReport(diff, options = {}) {
  const s = diff.summary;
  const title = options.title || `Differential Flamegraph: ${s.baselineName} → ${s.candidateName}`;

  const payload = {
    summary: s,
    budget: options.budget || null,
    diffTree: diff.diffTree,
    regressions: diff.regressions,
    improvements: diff.improvements,
    newFunctions: diff.newFunctions,
    removedFunctions: diff.removedFunctions,
  };

  const inlineScript = `
(function () {
  "use strict";

  const DATA = ${safeJsonForScript(payload)};
  const UNIT = DATA.summary.unit || "ms";

  const state = {
    orientation: "flamegraph", // "flamegraph" (bottom-up) | "icicle" (top-down)
    diffMode: "normalized",    // "normalized" (share pp) | "raw" (relative raw time)
    zoomNodeId: DATA.diffTree.id,
    searchQuery: "",
    hoveredRect: null,
    sortReg: { col: "deltaTotalShare", dir: -1 },
    sortImp: { col: "deltaTotalShare", dir: 1 },
  };

  // Index nodes by id and track parent pointers for ancestor rendering.
  const nodeById = new Map();
  const parentById = new Map();
  let maxDepth = 0;

  function indexTree(node, parentId) {
    nodeById.set(node.id, node);
    if (parentId !== null) parentById.set(node.id, parentId);
    if (node.depth > maxDepth) maxDepth = node.depth;
    for (let i = 0; i < node.children.length; i++) {
      indexTree(node.children[i], node.id);
    }
  }
  indexTree(DATA.diffTree, null);

  function fmtVal(v) {
    if (!Number.isFinite(v)) return "n/a";
    if (UNIT === "samples") return Number.isInteger(v) ? String(v) : v.toFixed(1);
    return v.toFixed(2) + " " + UNIT;
  }

  function fmtSignedVal(v) {
    if (!Number.isFinite(v)) return "n/a";
    const sign = v > 0 ? "+" : "";
    if (UNIT === "samples") return sign + (Number.isInteger(v) ? String(v) : v.toFixed(1));
    return sign + v.toFixed(2) + " " + UNIT;
  }

  function fmtSignedPp(v) {
    if (!Number.isFinite(v)) return "n/a";
    return (v > 0 ? "+" : "") + v.toFixed(2) + "pp";
  }

  function fmtRelPct(v, status) {
    if (status === "new") return "NEW";
    if (status === "removed") return "REMOVED";
    if (v === null || !Number.isFinite(v)) return "n/a";
    return (v > 0 ? "+" : "") + v.toFixed(1) + "%";
  }

  function buildMatcher(query) {
    const q = query.trim();
    if (!q) return null;
    if (q.length >= 2 && q.startsWith("/") && q.lastIndexOf("/") > 0) {
      const last = q.lastIndexOf("/");
      const pattern = q.slice(1, last);
      const flags = q.slice(last + 1) || "i";
      try {
        const re = new RegExp(pattern, flags);
        return (node) => re.test(node.key) || re.test(node.name);
      } catch (_err) {
        // Fall back to substring match if regex is invalid while typing.
      }
    }
    try {
      const re = new RegExp(q, "i");
      return (node) => re.test(node.key) || re.test(node.name);
    } catch (_err) {
      const low = q.toLowerCase();
      return (node) => node.key.toLowerCase().includes(low);
    }
  }

  /**
   * Brendan Gregg differential flamegraph color scale:
   *  score > 0 -> red shades (slower / regressed)
   *  score < 0 -> blue shades (faster / improved)
   *  |score| < 0.04 -> neutral warm ivory
   */
  function diffColor(node, matched, dim) {
    if (matched) {
      return dim ? "rgba(192, 64, 240, 0.55)" : "rgb(204, 68, 255)";
    }
    const score = state.diffMode === "raw" ? node.rawColorScore : node.normalizedColorScore;
    let r, g, b;
    if (Math.abs(score) < 0.04) {
      r = 232;
      g = 229;
      b = 222;
    } else if (score > 0) {
      const t = Math.min(1, score);
      r = 248;
      g = Math.round(224 - t * 142);
      b = Math.round(216 - t * 150);
    } else {
      const t = Math.min(1, -score);
      r = Math.round(216 - t * 146);
      g = Math.round(228 - t * 92);
      b = 250;
    }
    return dim ? "rgba(" + r + "," + g + "," + b + ",0.45)" : "rgb(" + r + "," + g + "," + b + ")";
  }

  const canvas = document.getElementById("flame-canvas");
  const ctx = canvas.getContext("2d");
  const tooltip = document.getElementById("tooltip");
  const searchInput = document.getElementById("search-input");
  const matchReadout = document.getElementById("match-readout");
  const zoomReadout = document.getElementById("zoom-readout");
  const btnOrientation = document.getElementById("btn-orientation");
  const btnDiffMode = document.getElementById("btn-diff-mode");
  const btnResetZoom = document.getElementById("btn-reset-zoom");

  const ROW_H = 22;
  const ROW_GAP = 1;
  const PAD_X = 8;
  const PAD_Y = 10;

  let renderedRects = [];

  function getAncestorChain(nodeId) {
    const chain = [];
    let cur = nodeId;
    while (cur !== undefined && cur !== null) {
      const n = nodeById.get(cur);
      if (!n) break;
      chain.push(n);
      cur = parentById.get(cur);
    }
    chain.reverse();
    return chain;
  }

  function computeMatchedTotal(rootNode, matcher) {
    if (!matcher) return 0;
    let total = 0;
    function walk(node) {
      if (matcher(node)) {
        total += node.candTotal;
        return; // Don't double-count children already inside this frame's inclusive total.
      }
      for (let i = 0; i < node.children.length; i++) {
        walk(node.children[i]);
      }
    }
    walk(rootNode);
    return total;
  }

  function computeLayout(width) {
    const zoomNode = nodeById.get(state.zoomNodeId) || DATA.diffTree;
    const ancestors = getAncestorChain(zoomNode.id);
    const usableW = Math.max(200, width - PAD_X * 2);
    const zoomTotal = zoomNode.candTotal > 0 ? zoomNode.candTotal : 1;

    let visibleMaxDepth = zoomNode.depth;
    function findDepth(n) {
      if (n.depth > visibleMaxDepth) visibleMaxDepth = n.depth;
      for (let i = 0; i < n.children.length; i++) findDepth(n.children[i]);
    }
    findDepth(zoomNode);

    const totalRows = visibleMaxDepth + 1;
    const height = Math.max(240, PAD_Y * 2 + totalRows * (ROW_H + ROW_GAP));
    const rects = [];

    function rowY(depth) {
      if (state.orientation === "icicle") {
        return PAD_Y + depth * (ROW_H + ROW_GAP);
      }
      return height - PAD_Y - (depth + 1) * (ROW_H + ROW_GAP);
    }

    // Draw ancestor frames (full width, dimmed).
    for (let i = 0; i < ancestors.length - 1; i++) {
      const anc = ancestors[i];
      rects.push({
        node: anc,
        x: PAD_X,
        y: rowY(anc.depth),
        w: usableW,
        h: ROW_H,
        dim: true,
      });
    }

    // Draw zoomNode and its subtree proportionally.
    function layoutSubtree(node, x, w) {
      if (w < 0.75) return;
      rects.push({
        node,
        x,
        y: rowY(node.depth),
        w,
        h: ROW_H,
        dim: false,
      });

      let cursorX = x;
      for (let i = 0; i < node.children.length; i++) {
        const child = node.children[i];
        const childW = (child.candTotal / zoomTotal) * usableW;
        layoutSubtree(child, cursorX, childW);
        cursorX += childW;
      }
    }

    layoutSubtree(zoomNode, PAD_X, usableW);
    return { rects, height, zoomNode };
  }

  function renderFlamegraph() {
    const containerW = canvas.parentElement.clientWidth || 1000;
    const dpr = window.devicePixelRatio || 1;
    const matcher = buildMatcher(state.searchQuery);
    const { rects, height, zoomNode } = computeLayout(containerW);
    renderedRects = rects;

    canvas.width = Math.round(containerW * dpr);
    canvas.height = Math.round(height * dpr);
    canvas.style.width = containerW + "px";
    canvas.style.height = height + "px";

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, containerW, height);
    ctx.font = "12px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
    ctx.textBaseline = "middle";

    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      const isMatch = matcher ? matcher(r.node) : false;
      const isHovered = state.hoveredRect && state.hoveredRect.node.id === r.node.id;

      ctx.fillStyle = diffColor(r.node, isMatch, r.dim);
      ctx.fillRect(r.x, r.y, Math.max(0.8, r.w - 0.5), r.h);

      ctx.strokeStyle = isHovered ? "#111827" : "rgba(15, 23, 42, 0.16)";
      ctx.lineWidth = isHovered ? 1.5 : 0.6;
      ctx.strokeRect(r.x + 0.25, r.y + 0.25, Math.max(0.5, r.w - 1), r.h - 0.5);

      if (r.w >= 34) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(r.x + 3, r.y, r.w - 6, r.h);
        ctx.clip();

        ctx.fillStyle = isMatch ? "#ffffff" : "#111827";
        const label =
          r.w >= 140
            ? r.node.name + " (" + r.node.candTotalShare.toFixed(1) + "%, " + fmtSignedPp(r.node.deltaTotalShare) + ")"
            : r.node.name;
        ctx.fillText(label, r.x + 4, r.y + r.h / 2);
        ctx.restore();
      }
    }

    // Update search matched % readout.
    if (matcher) {
      const matched = computeMatchedTotal(zoomNode, matcher);
      const pct = zoomNode.candTotal > 0 ? (matched / zoomNode.candTotal) * 100 : 0;
      matchReadout.textContent = "Matched: " + pct.toFixed(2) + "% (" + fmtVal(matched) + ")";
      matchReadout.classList.add("active");
    } else {
      matchReadout.textContent = "Matched: —";
      matchReadout.classList.remove("active");
    }

    // Update zoom status readout.
    if (zoomNode.id === DATA.diffTree.id) {
      zoomReadout.textContent = "Zoom: (root) 100.0%";
      btnResetZoom.disabled = true;
    } else {
      zoomReadout.textContent =
        "Zoom: " + zoomNode.name + " (" + zoomNode.candTotalShare.toFixed(2) + "% of candidate)";
      btnResetZoom.disabled = false;
    }
  }

  function hitTest(clientX, clientY) {
    const bounds = canvas.getBoundingClientRect();
    const x = clientX - bounds.left;
    const y = clientY - bounds.top;
    for (let i = renderedRects.length - 1; i >= 0; i--) {
      const r = renderedRects[i];
      if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
        return r;
      }
    }
    return null;
  }

  function showTooltip(rect, clientX, clientY) {
    const n = rect.node;
    const statusLabel = n.status.toUpperCase();
    tooltip.innerHTML =
      '<div class="tt-title">' + escapeText(n.name) + ' <span class="badge badge-' + n.status + '">' + statusLabel + "</span></div>" +
      (n.file ? '<div class="tt-sub">' + escapeText(n.file + (n.line ? ":" + n.line : "")) + "</div>" : "") +
      '<div class="tt-grid">' +
        "<span>Total (Base → Cand):</span><strong>" + fmtVal(n.baseTotal) + " → " + fmtVal(n.candTotal) + "</strong>" +
        "<span>Total Share Δ:</span><strong>" + n.baseTotalShare.toFixed(2) + "% → " + n.candTotalShare.toFixed(2) + "% (" + fmtSignedPp(n.deltaTotalShare) + ")</strong>" +
        "<span>Raw Total Δ:</span><strong>" + fmtSignedVal(n.deltaTotal) + " (" + fmtRelPct(n.deltaTotalPct, n.status) + ")</strong>" +
        "<span>Self (Base → Cand):</span><strong>" + fmtVal(n.baseSelf) + " → " + fmtVal(n.candSelf) + " (" + fmtSignedPp(n.deltaSelfShare) + ")</strong>" +
      "</div>";

    tooltip.style.display = "block";
    const pad = 14;
    const tw = tooltip.offsetWidth || 320;
    const th = tooltip.offsetHeight || 120;
    let left = clientX + pad;
    let top = clientY + pad;
    if (left + tw > window.innerWidth - 10) left = Math.max(10, clientX - tw - pad);
    if (top + th > window.innerHeight - 10) top = Math.max(10, clientY - th - pad);
    tooltip.style.left = left + "px";
    tooltip.style.top = top + "px";
  }

  function escapeText(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  canvas.addEventListener("mousemove", function (ev) {
    const hit = hitTest(ev.clientX, ev.clientY);
    const prevId = state.hoveredRect ? state.hoveredRect.node.id : null;
    const nextId = hit ? hit.node.id : null;
    state.hoveredRect = hit;
    canvas.style.cursor = hit ? "pointer" : "default";
    if (hit) {
      showTooltip(hit, ev.clientX, ev.clientY);
    } else {
      tooltip.style.display = "none";
    }
    if (prevId !== nextId) renderFlamegraph();
  });

  canvas.addEventListener("mouseleave", function () {
    state.hoveredRect = null;
    tooltip.style.display = "none";
    renderFlamegraph();
  });

  canvas.addEventListener("click", function (ev) {
    const hit = hitTest(ev.clientX, ev.clientY);
    if (hit) {
      state.zoomNodeId = hit.node.id;
      renderFlamegraph();
    }
  });

  btnOrientation.addEventListener("click", function () {
    state.orientation = state.orientation === "flamegraph" ? "icicle" : "flamegraph";
    btnOrientation.textContent =
      state.orientation === "flamegraph" ? "View: Flamegraph (Bottom-Up)" : "View: Icicle (Top-Down)";
    renderFlamegraph();
  });

  btnDiffMode.addEventListener("click", function () {
    state.diffMode = state.diffMode === "normalized" ? "raw" : "normalized";
    btnDiffMode.textContent =
      state.diffMode === "normalized" ? "Color: Normalized Share Δ" : "Color: Raw Time Δ";
    renderFlamegraph();
  });

  btnResetZoom.addEventListener("click", function () {
    state.zoomNodeId = DATA.diffTree.id;
    renderFlamegraph();
  });

  searchInput.addEventListener("input", function () {
    state.searchQuery = searchInput.value;
    renderFlamegraph();
  });

  window.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape") {
      if (state.zoomNodeId !== DATA.diffTree.id) {
        state.zoomNodeId = DATA.diffTree.id;
        renderFlamegraph();
      } else if (state.searchQuery) {
        state.searchQuery = "";
        searchInput.value = "";
        renderFlamegraph();
      }
    }
  });

  window.addEventListener("resize", renderFlamegraph);

  // Sortable tables for Top Regressions and Top Improvements.
  function renderTable(tbodyId, rows, sortState) {
    const tbody = document.getElementById(tbodyId);
    if (!tbody) return;
    const sorted = rows.slice().sort(function (a, b) {
      const col = sortState.col;
      const av = a[col];
      const bv = b[col];
      if (typeof av === "string") return av.localeCompare(String(bv)) * sortState.dir;
      const an = Number.isFinite(av) ? av : -Infinity;
      const bn = Number.isFinite(bv) ? bv : -Infinity;
      return (an - bn) * sortState.dir;
    });

    if (sorted.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="empty">None detected</td></tr>';
      return;
    }

    tbody.innerHTML = sorted
      .map(function (f) {
        const cls = f.deltaTotalShare > 0 ? "neg" : "pos";
        return (
          '<tr data-fn="' + escapeText(f.name) + '">' +
            '<td class="fn-cell" title="' + escapeText(f.key) + '">' + escapeText(f.key) + "</td>" +
            '<td class="num">' + fmtVal(f.baseTotal) + " (" + f.baseTotalShare.toFixed(1) + "%)</td>" +
            '<td class="num">' + fmtVal(f.candTotal) + " (" + f.candTotalShare.toFixed(1) + "%)</td>" +
            '<td class="num ' + cls + '">' + fmtSignedVal(f.deltaTotal) + "</td>" +
            '<td class="num ' + cls + '"><strong>' + fmtSignedPp(f.deltaTotalShare) + "</strong></td>" +
            '<td class="num">' + fmtRelPct(f.deltaTotalPct, f.status) + "</td>" +
          "</tr>"
        );
      })
      .join("");

    tbody.querySelectorAll("tr[data-fn]").forEach(function (tr) {
      tr.addEventListener("click", function () {
        const fn = tr.getAttribute("data-fn") || "";
        searchInput.value = fn;
        state.searchQuery = fn;
        renderFlamegraph();
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
    });
  }

  function wireSortableTable(tableId, tbodyId, rows, sortState) {
    const table = document.getElementById(tableId);
    if (!table) return;
    table.querySelectorAll("th[data-sort]").forEach(function (th) {
      th.addEventListener("click", function () {
        const col = th.getAttribute("data-sort");
        if (sortState.col === col) {
          sortState.dir *= -1;
        } else {
          sortState.col = col;
          sortState.dir = col === "key" ? 1 : -1;
        }
        renderTable(tbodyId, rows, sortState);
      });
    });
    renderTable(tbodyId, rows, sortState);
  }

  wireSortableTable("table-regressions", "tbody-regressions", DATA.regressions, state.sortReg);
  wireSortableTable("table-improvements", "tbody-improvements", DATA.improvements, state.sortImp);
  renderFlamegraph();
})();
`;

  const totalDeltaSign = s.totalDelta > 0 ? "+" : "";
  const totalDeltaClass = s.totalDelta > 0 ? "neg" : s.totalDelta < 0 ? "pos" : "";
  const totalPctStr =
    s.totalDeltaPct === null || !Number.isFinite(s.totalDeltaPct)
      ? "n/a"
      : `${s.totalDeltaPct > 0 ? "+" : ""}${s.totalDeltaPct.toFixed(1)}%`;

  const budgetHtml = options.budget
    ? options.budget.passed
      ? '<span class="pill pill-pass">BUDGET PASS</span>'
      : `<span class="pill pill-fail">BUDGET FAIL (${options.budget.violations.length})</span>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  :root {
    --bg: #0f172a;
    --surface: #1e293b;
    --surface-2: #0b1220;
    --border: #334155;
    --text: #e2e8f0;
    --muted: #94a3b8;
    --red: #f87171;
    --blue: #60a5fa;
    --green: #4ade80;
    --accent: #a78bfa;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.45;
  }
  .wrap { max-width: 1440px; margin: 0 auto; padding: 20px; }
  header {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    margin-bottom: 16px;
  }
  h1 { margin: 0; font-size: 1.25rem; font-weight: 700; }
  .subtitle { color: var(--muted); font-size: 0.85rem; margin-top: 2px; }
  .cards {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
    gap: 10px;
    margin-bottom: 16px;
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 12px 14px;
  }
  .card-label { font-size: 0.74rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
  .card-val { font-size: 1.15rem; font-weight: 700; margin-top: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .neg { color: var(--red); }
  .pos { color: var(--green); }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 8px 8px 0 0;
    padding: 10px 12px;
  }
  .toolbar button {
    background: var(--surface-2);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 6px 10px;
    font-size: 0.82rem;
    cursor: pointer;
  }
  .toolbar button:hover:not(:disabled) { border-color: var(--accent); }
  .toolbar button:disabled { opacity: 0.45; cursor: not-allowed; }
  .toolbar input {
    background: var(--surface-2);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 6px 10px;
    font-size: 0.84rem;
    min-width: 240px;
    flex: 1;
    max-width: 380px;
  }
  .toolbar input:focus { outline: none; border-color: var(--accent); }
  .readout {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.78rem;
    color: var(--muted);
    margin-left: auto;
  }
  .readout.active { color: #e879f9; font-weight: 600; }
  .legend {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 0.76rem;
    color: var(--muted);
    background: var(--surface-2);
    border-left: 1px solid var(--border);
    border-right: 1px solid var(--border);
    padding: 6px 12px;
  }
  .swatch { display: inline-block; width: 14px; height: 10px; border-radius: 2px; vertical-align: middle; margin-right: 4px; }
  .canvas-box {
    background: #ffffff;
    border: 1px solid var(--border);
    border-radius: 0 0 8px 8px;
    overflow-x: auto;
    margin-bottom: 20px;
  }
  #flame-canvas { display: block; }
  .tables {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(520px, 1fr));
    gap: 16px;
  }
  .panel {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow: hidden;
  }
  .panel h2 {
    margin: 0;
    padding: 10px 14px;
    font-size: 0.95rem;
    border-bottom: 1px solid var(--border);
    background: var(--surface-2);
  }
  table { width: 100%; border-collapse: collapse; font-size: 0.82rem; }
  th, td { padding: 8px 10px; border-bottom: 1px solid rgba(51, 65, 85, 0.55); }
  th { text-align: left; color: var(--muted); font-weight: 600; cursor: pointer; user-select: none; }
  th:hover { color: var(--text); }
  th.num, td.num { text-align: right; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; white-space: nowrap; }
  td.fn-cell { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  tbody tr { cursor: pointer; }
  tbody tr:hover { background: rgba(167, 139, 250, 0.1); }
  td.empty { text-align: center; color: var(--muted); padding: 18px; }
  #tooltip {
    position: fixed;
    display: none;
    pointer-events: none;
    z-index: 999;
    background: rgba(15, 23, 42, 0.96);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 12px;
    font-size: 0.78rem;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
    max-width: 440px;
  }
  .tt-title { font-weight: 700; font-size: 0.84rem; margin-bottom: 3px; word-break: break-all; }
  .tt-sub { color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; margin-bottom: 6px; }
  .tt-grid { display: grid; grid-template-columns: auto 1fr; gap: 3px 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .tt-grid span { color: var(--muted); }
  .badge { font-size: 0.68rem; padding: 1px 5px; border-radius: 4px; margin-left: 6px; vertical-align: middle; }
  .badge-regressed, .badge-new { background: rgba(248, 113, 113, 0.2); color: var(--red); }
  .badge-improved { background: rgba(96, 165, 250, 0.2); color: var(--blue); }
  .badge-unchanged { background: rgba(148, 163, 184, 0.2); color: var(--muted); }
  .pill { font-size: 0.75rem; font-weight: 700; padding: 4px 10px; border-radius: 999px; }
  .pill-pass { background: rgba(74, 222, 128, 0.18); color: var(--green); border: 1px solid rgba(74, 222, 128, 0.4); }
  .pill-fail { background: rgba(248, 113, 113, 0.18); color: var(--red); border: 1px solid rgba(248, 113, 113, 0.4); }
  footer { margin-top: 18px; color: var(--muted); font-size: 0.76rem; text-align: center; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>${escapeHtml(title)}</h1>
      <div class="subtitle">Click any frame to zoom · Esc to reset · Click any table row to highlight in flamegraph</div>
    </div>
    <div>${budgetHtml}</div>
  </header>

  <section class="cards">
    <div class="card">
      <div class="card-label">Baseline Total</div>
      <div class="card-val">${escapeHtml(s.baselineTotal.toFixed(2))} ${escapeHtml(s.unit)}</div>
    </div>
    <div class="card">
      <div class="card-label">Candidate Total</div>
      <div class="card-val">${escapeHtml(s.candidateTotal.toFixed(2))} ${escapeHtml(s.unit)}</div>
    </div>
    <div class="card">
      <div class="card-label">Total Delta</div>
      <div class="card-val ${totalDeltaClass}">${totalDeltaSign}${escapeHtml(s.totalDelta.toFixed(2))} ${escapeHtml(s.unit)} (${escapeHtml(totalPctStr)})</div>
    </div>
    <div class="card">
      <div class="card-label">Function Changes</div>
      <div class="card-val"><span class="neg">${s.regressedCount}↑</span> / <span class="pos">${s.improvedCount}↓</span> / ${s.newCount} new</div>
    </div>
  </section>

  <div class="toolbar">
    <button id="btn-orientation" type="button">View: Flamegraph (Bottom-Up)</button>
    <button id="btn-diff-mode" type="button">Color: Normalized Share Δ</button>
    <button id="btn-reset-zoom" type="button" disabled>Reset Zoom</button>
    <input id="search-input" type="search" placeholder="Search frame (substring or /regex/i)..." aria-label="Search frames" />
    <span id="zoom-readout" class="readout">Zoom: (root) 100.0%</span>
    <span id="match-readout" class="readout">Matched: —</span>
  </div>
  <div class="legend">
    <span><i class="swatch" style="background:rgb(248,100,82)"></i>Slower / Regressed</span>
    <span><i class="swatch" style="background:rgb(232,229,222)"></i>Unchanged</span>
    <span><i class="swatch" style="background:rgb(88,150,250)"></i>Faster / Improved</span>
    <span><i class="swatch" style="background:rgb(204,68,255)"></i>Search Match</span>
  </div>
  <div class="canvas-box">
    <canvas id="flame-canvas"></canvas>
  </div>

  <section class="tables">
    <div class="panel">
      <h2>Top Regressions (click column to sort)</h2>
      <table id="table-regressions">
        <thead>
          <tr>
            <th data-sort="key">Function</th>
            <th class="num" data-sort="baseTotal">Baseline</th>
            <th class="num" data-sort="candTotal">Candidate</th>
            <th class="num" data-sort="deltaTotal">Raw Δ</th>
            <th class="num" data-sort="deltaTotalShare">Share Δ</th>
            <th class="num" data-sort="deltaTotalPct">Rel %</th>
          </tr>
        </thead>
        <tbody id="tbody-regressions"></tbody>
      </table>
    </div>

    <div class="panel">
      <h2>Top Improvements (click column to sort)</h2>
      <table id="table-improvements">
        <thead>
          <tr>
            <th data-sort="key">Function</th>
            <th class="num" data-sort="baseTotal">Baseline</th>
            <th class="num" data-sort="candTotal">Candidate</th>
            <th class="num" data-sort="deltaTotal">Raw Δ</th>
            <th class="num" data-sort="deltaTotalShare">Share Δ</th>
            <th class="num" data-sort="deltaTotalPct">Rel %</th>
          </tr>
        </thead>
        <tbody id="tbody-improvements"></tbody>
      </table>
    </div>
  </section>

  <footer>Generated by perf-flame-diff (zero external dependencies)</footer>
</div>
<div id="tooltip"></div>
<script>${inlineScript}</script>
</body>
</html>
`;
}
