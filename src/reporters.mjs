/**
 * Terminal, Markdown (PR comment), and JSON reporters for perf-flame-diff.
 */

import { summarizeProfile } from "./model.mjs";

function makeAnsi(enabled) {
  if (!enabled) {
    return {
      bold: (s) => s,
      dim: (s) => s,
      red: (s) => s,
      green: (s) => s,
      yellow: (s) => s,
      cyan: (s) => s,
      magenta: (s) => s,
      bgRed: (s) => s,
      bgGreen: (s) => s,
    };
  }
  return {
    bold: (s) => `\x1b[1m${s}\x1b[0m`,
    dim: (s) => `\x1b[2m${s}\x1b[0m`,
    red: (s) => `\x1b[31m${s}\x1b[0m`,
    green: (s) => `\x1b[32m${s}\x1b[0m`,
    yellow: (s) => `\x1b[33m${s}\x1b[0m`,
    cyan: (s) => `\x1b[36m${s}\x1b[0m`,
    magenta: (s) => `\x1b[35m${s}\x1b[0m`,
    bgRed: (s) => `\x1b[41;97;1m${s}\x1b[0m`,
    bgGreen: (s) => `\x1b[42;30;1m${s}\x1b[0m`,
  };
}

function fmtVal(val, unit) {
  if (!Number.isFinite(val)) return "n/a";
  if (unit === "samples") {
    return Number.isInteger(val) ? String(val) : val.toFixed(1);
  }
  return `${val.toFixed(2)} ${unit}`;
}

function fmtSignedVal(val, unit) {
  if (!Number.isFinite(val)) return "n/a";
  const sign = val > 0 ? "+" : "";
  if (unit === "samples") {
    return `${sign}${Number.isInteger(val) ? String(val) : val.toFixed(1)}`;
  }
  return `${sign}${val.toFixed(2)} ${unit}`;
}

function fmtSignedPct(val) {
  if (val === null || !Number.isFinite(val)) return "NEW";
  const sign = val > 0 ? "+" : "";
  return `${sign}${val.toFixed(1)}%`;
}

function fmtSignedPp(val) {
  if (!Number.isFinite(val)) return "n/a";
  const sign = val > 0 ? "+" : "";
  return `${sign}${val.toFixed(2)}pp`;
}

function truncate(str, maxLen) {
  if (str.length <= maxLen) return str;
  return str.slice(0, Math.max(1, maxLen - 1)) + "…";
}

function renderAsciiTable(headers, rows, rightAlignCols = new Set()) {
  const widths = headers.map((h, i) => {
    let w = h.length;
    for (const r of rows) {
      const plain = String(r[i] ?? "").replace(/\x1b\[[0-9;]*m/g, "");
      if (plain.length > w) w = plain.length;
    }
    return w;
  });

  const pad = (text, width, right) => {
    const plainLen = text.replace(/\x1b\[[0-9;]*m/g, "").length;
    const gap = Math.max(0, width - plainLen);
    return right ? " ".repeat(gap) + text : text + " ".repeat(gap);
  };

  const lines = [];
  lines.push(headers.map((h, i) => pad(h, widths[i], rightAlignCols.has(i))).join("  "));
  lines.push(widths.map((w) => "─".repeat(w)).join("──"));
  for (const r of rows) {
    lines.push(r.map((c, i) => pad(String(c ?? ""), widths[i], rightAlignCols.has(i))).join("  "));
  }
  return lines.join("\n");
}

/**
 * Render a colorized terminal differential report.
 *
 * @param {ReturnType<import("./diff.mjs").diffProfiles>} diff
 * @param {{ budget?: ReturnType<import("./diff.mjs").evaluateBudget> | null, color?: boolean, top?: number }} [options]
 */
export function formatTerminalDiff(diff, options = {}) {
  const useColor =
    options.color !== undefined
      ? options.color
      : !process.env.NO_COLOR && Boolean(process.stdout.isTTY);
  const c = makeAnsi(useColor);
  const s = diff.summary;
  const top = options.top || 10;
  const lines = [];

  lines.push(c.bold("perf-flame-diff — Differential CPU Profile Report"));
  lines.push(
    `${c.dim("Baseline:")}  ${s.baselineName} (${s.baselineFormat}, ${fmtVal(s.baselineTotal, s.unit)}, ${s.baselineSamples} samples, ${s.baselineFunctions} fns)`,
  );
  lines.push(
    `${c.dim("Candidate:")} ${s.candidateName} (${s.candidateFormat}, ${fmtVal(s.candidateTotal, s.unit)}, ${s.candidateSamples} samples, ${s.candidateFunctions} fns)`,
  );

  const deltaColor = s.totalDelta > 0 ? c.red : s.totalDelta < 0 ? c.green : c.dim;
  lines.push(
    `${c.dim("Total Δ:")}   ${deltaColor(`${fmtSignedVal(s.totalDelta, s.unit)} (${fmtSignedPct(s.totalDeltaPct)})`)}  ` +
      `${c.red(`${s.regressedCount} regressed`)} · ${c.green(`${s.improvedCount} improved`)} · ${c.yellow(`${s.newCount} new`)} · ${c.cyan(`${s.removedCount} removed`)}`,
  );

  if (options.budget) {
    lines.push("");
    if (options.budget.passed) {
      lines.push(`${c.bgGreen(" PASS ")} Performance budget checks passed.`);
    } else {
      lines.push(`${c.bgRed(" FAIL ")} Performance budget exceeded (${options.budget.violations.length} violation${options.budget.violations.length === 1 ? "" : "s"}):`);
      for (const v of options.budget.violations) {
        lines.push(`  ${c.red("✖")} ${v.message}`);
      }
    }
  }

  const regSlice = diff.regressions.slice(0, top);
  if (regSlice.length > 0) {
    lines.push("");
    lines.push(c.bold(c.red("Top Regressions (by normalized share Δ)")));
    const rows = regSlice.map((f) => [
      truncate(f.key, 44),
      `${fmtVal(f.baseTotal, s.unit)} (${f.baseTotalShare.toFixed(1)}%)`,
      `${fmtVal(f.candTotal, s.unit)} (${f.candTotalShare.toFixed(1)}%)`,
      c.red(fmtSignedVal(f.deltaTotal, s.unit)),
      c.red(fmtSignedPp(f.deltaTotalShare)),
      f.status === "new" ? c.yellow("NEW") : c.red(fmtSignedPct(f.deltaTotalPct)),
    ]);
    lines.push(
      renderAsciiTable(
        ["Function", "Baseline", "Candidate", "Raw Δ", "Share Δ", "Rel %"],
        rows,
        new Set([1, 2, 3, 4, 5]),
      ),
    );
  }

  const impSlice = diff.improvements.slice(0, top);
  if (impSlice.length > 0) {
    lines.push("");
    lines.push(c.bold(c.green("Top Improvements (by normalized share Δ)")));
    const rows = impSlice.map((f) => [
      truncate(f.key, 44),
      `${fmtVal(f.baseTotal, s.unit)} (${f.baseTotalShare.toFixed(1)}%)`,
      `${fmtVal(f.candTotal, s.unit)} (${f.candTotalShare.toFixed(1)}%)`,
      c.green(fmtSignedVal(f.deltaTotal, s.unit)),
      c.green(fmtSignedPp(f.deltaTotalShare)),
      f.status === "removed" ? c.cyan("GONE") : c.green(fmtSignedPct(f.deltaTotalPct)),
    ]);
    lines.push(
      renderAsciiTable(
        ["Function", "Baseline", "Candidate", "Raw Δ", "Share Δ", "Rel %"],
        rows,
        new Set([1, 2, 3, 4, 5]),
      ),
    );
  }

  const pathSlice = diff.topStackRegressions.slice(0, Math.min(5, top));
  if (pathSlice.length > 0) {
    lines.push("");
    lines.push(c.bold("Top Regressed Call Paths"));
    for (const p of pathSlice) {
      const displayPath = p.stack.split(";").slice(-4).join(" → ");
      lines.push(
        `  ${c.red(fmtSignedPp(p.deltaShare).padStart(9))}  ${c.dim(`(${fmtSignedVal(p.deltaValue, s.unit)})`)}  ${truncate(displayPath, 88)}`,
      );
    }
  }

  return lines.join("\n") + "\n";
}

function escapeMd(str) {
  return String(str).replace(/\|/g, "\\|").replace(/\n/g, " ");
}

/**
 * Render a GitHub PR-comment-ready Markdown summary.
 *
 * @param {ReturnType<import("./diff.mjs").diffProfiles>} diff
 * @param {{ budget?: ReturnType<import("./diff.mjs").evaluateBudget> | null, top?: number }} [options]
 */
export function formatMarkdownDiff(diff, options = {}) {
  const s = diff.summary;
  const top = options.top || 10;
  const lines = [];

  const verdict = options.budget
    ? options.budget.passed
      ? "✅ Budget Passed"
      : "❌ Regression Budget Exceeded"
    : s.totalDelta > 0
      ? "⚠️ Slower vs Baseline"
      : s.totalDelta < 0
        ? "✅ Faster vs Baseline"
        : "➖ Unchanged";

  lines.push(`## Flamegraph Diff Report — ${verdict}`);
  lines.push("");
  lines.push("| Metric | Baseline | Candidate | Delta |");
  lines.push("| --- | ---: | ---: | ---: |");
  lines.push(`| Profile | \`${escapeMd(s.baselineName)}\` | \`${escapeMd(s.candidateName)}\` | — |`);
  lines.push(
    `| Total (${s.unit}) | ${fmtVal(s.baselineTotal, s.unit)} | ${fmtVal(s.candidateTotal, s.unit)} | **${fmtSignedVal(s.totalDelta, s.unit)} (${fmtSignedPct(s.totalDeltaPct)})** |`,
  );
  lines.push(`| Samples | ${s.baselineSamples} | ${s.candidateSamples} | ${fmtSignedVal(s.candidateSamples - s.baselineSamples, "samples")} |`);
  lines.push(`| Unique Functions | ${s.baselineFunctions} | ${s.candidateFunctions} | ${s.regressedCount} regressed / ${s.improvedCount} improved / ${s.newCount} new / ${s.removedCount} removed |`);

  if (options.budget && !options.budget.passed) {
    lines.push("");
    lines.push("### Budget Violations");
    for (const v of options.budget.violations) {
      lines.push(`- ❌ ${escapeMd(v.message)}`);
    }
  }

  const regSlice = diff.regressions.slice(0, top);
  if (regSlice.length > 0) {
    lines.push("");
    lines.push("### Top Regressions");
    lines.push("");
    lines.push("| Function | Baseline | Candidate | Raw Δ | Share Δ | Status |");
    lines.push("| --- | ---: | ---: | ---: | ---: | --- |");
    for (const f of regSlice) {
      lines.push(
        `| \`${escapeMd(truncate(f.key, 60))}\` | ${fmtVal(f.baseTotal, s.unit)} (${f.baseTotalShare.toFixed(1)}%) | ${fmtVal(f.candTotal, s.unit)} (${f.candTotalShare.toFixed(1)}%) | ${fmtSignedVal(f.deltaTotal, s.unit)} | **${fmtSignedPp(f.deltaTotalShare)}** | ${f.status === "new" ? "NEW" : fmtSignedPct(f.deltaTotalPct)} |`,
      );
    }
  }

  const impSlice = diff.improvements.slice(0, top);
  if (impSlice.length > 0) {
    lines.push("");
    lines.push("### Top Improvements");
    lines.push("");
    lines.push("| Function | Baseline | Candidate | Raw Δ | Share Δ | Status |");
    lines.push("| --- | ---: | ---: | ---: | ---: | --- |");
    for (const f of impSlice) {
      lines.push(
        `| \`${escapeMd(truncate(f.key, 60))}\` | ${fmtVal(f.baseTotal, s.unit)} (${f.baseTotalShare.toFixed(1)}%) | ${fmtVal(f.candTotal, s.unit)} (${f.candTotalShare.toFixed(1)}%) | ${fmtSignedVal(f.deltaTotal, s.unit)} | **${fmtSignedPp(f.deltaTotalShare)}** | ${f.status === "removed" ? "REMOVED" : fmtSignedPct(f.deltaTotalPct)} |`,
      );
    }
  }

  const pathSlice = diff.topStackRegressions.slice(0, 5);
  if (pathSlice.length > 0) {
    lines.push("");
    lines.push("<details>");
    lines.push("<summary>Top Regressed Call Paths</summary>");
    lines.push("");
    for (const p of pathSlice) {
      lines.push(`- **${fmtSignedPp(p.deltaShare)}** (${fmtSignedVal(p.deltaValue, s.unit)}): \`${escapeMd(p.stack)}\``);
    }
    lines.push("");
    lines.push("</details>");
  }

  return lines.join("\n") + "\n";
}

/**
 * Render clean JSON diff output.
 */
export function formatJsonDiff(diff, options = {}) {
  const payload = {
    summary: diff.summary,
    budget: options.budget || null,
    regressions: diff.regressions,
    improvements: diff.improvements,
    newFunctions: diff.newFunctions,
    removedFunctions: diff.removedFunctions,
    topStackRegressions: diff.topStackRegressions,
    topStackImprovements: diff.topStackImprovements,
  };
  return JSON.stringify(payload, null, 2) + "\n";
}

/**
 * Render a single-profile summary for terminal or Markdown.
 */
export function formatProfileSummary(profile, options = {}) {
  const format = options.format || "text";
  const summary = summarizeProfile(profile, { top: options.top || 15 });

  if (format === "json") {
    return JSON.stringify(summary, null, 2) + "\n";
  }

  if (format === "md") {
    const lines = [];
    lines.push(`## Profile Summary: \`${escapeMd(summary.name)}\``);
    lines.push("");
    lines.push(`- **Format**: ${summary.format}`);
    lines.push(`- **Total**: ${fmtVal(summary.totalValue, summary.unit)} (${summary.sampleCount} samples)`);
    lines.push(`- **Functions**: ${summary.uniqueFunctions} unique · **Stacks**: ${summary.uniqueStacks} · **Max Depth**: ${summary.maxDepth}`);
    lines.push("");
    lines.push("### Top Functions by Self Time");
    lines.push("");
    lines.push("| Function | Self | Self % | Total | Total % |");
    lines.push("| --- | ---: | ---: | ---: | ---: |");
    for (const f of summary.topBySelf) {
      lines.push(
        `| \`${escapeMd(truncate(f.key, 60))}\` | ${fmtVal(f.selfValue, summary.unit)} | ${f.selfPct.toFixed(1)}% | ${fmtVal(f.totalValue, summary.unit)} | ${f.totalPct.toFixed(1)}% |`,
      );
    }
    return lines.join("\n") + "\n";
  }

  const useColor =
    options.color !== undefined
      ? options.color
      : !process.env.NO_COLOR && Boolean(process.stdout.isTTY);
  const c = makeAnsi(useColor);
  const lines = [];

  lines.push(c.bold(`Profile Summary: ${summary.name}`));
  lines.push(
    `${c.dim("Format:")} ${summary.format}  ${c.dim("Total:")} ${fmtVal(summary.totalValue, summary.unit)}  ` +
      `${c.dim("Samples:")} ${summary.sampleCount}  ${c.dim("Functions:")} ${summary.uniqueFunctions}  ${c.dim("Max Depth:")} ${summary.maxDepth}`,
  );
  lines.push("");
  lines.push(c.bold("Top Functions by Self Time"));
  const selfRows = summary.topBySelf.map((f) => [
    truncate(f.key, 48),
    fmtVal(f.selfValue, summary.unit),
    `${f.selfPct.toFixed(1)}%`,
    fmtVal(f.totalValue, summary.unit),
    `${f.totalPct.toFixed(1)}%`,
  ]);
  lines.push(
    renderAsciiTable(
      ["Function", "Self", "Self %", "Total", "Total %"],
      selfRows,
      new Set([1, 2, 3, 4]),
    ),
  );

  lines.push("");
  lines.push(c.bold("Top Functions by Inclusive Total Time"));
  const totalRows = summary.topByTotal.map((f) => [
    truncate(f.key, 48),
    fmtVal(f.totalValue, summary.unit),
    `${f.totalPct.toFixed(1)}%`,
    fmtVal(f.selfValue, summary.unit),
    `${f.selfPct.toFixed(1)}%`,
  ]);
  lines.push(
    renderAsciiTable(
      ["Function", "Total", "Total %", "Self", "Self %"],
      totalRows,
      new Set([1, 2, 3, 4]),
    ),
  );

  return lines.join("\n") + "\n";
}
