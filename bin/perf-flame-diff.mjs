#!/usr/bin/env node
import { writeFile as fsWriteFile, readFile as fsReadFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  captureNodeProfile,
  diffProfiles,
  evaluateBudget,
  formatJsonDiff,
  formatMarkdownDiff,
  formatProfileSummary,
  formatTerminalDiff,
  generateHtmlReport,
  parseProfileFile,
  toFoldedStacks,
} from "../src/index.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

async function getVersion() {
  const pkgPath = resolve(__dirname, "..", "package.json");
  const pkg = JSON.parse(await fsReadFile(pkgPath, "utf8"));
  return pkg.version || "1.1.0";
}

function printHelp() {
  return `perf-flame-diff — Differential CPU Flamegraph & Regression Gate

Usage:
  perf-flame-diff diff <baseline> <candidate> [options]
  perf-flame-diff summary <profile> [options]
  perf-flame-diff report <baseline> <candidate> --out <file.html> [options]
  perf-flame-diff fold <profile> [--out <file.folded>] [options]
  perf-flame-diff capture [--out <file.cpuprofile>] [--summary] -- <node-args...>

Options:
  --format <text|json|md>      Output format (default: text)
  --out <path>                 Write output to file (required for 'report')
  --title <text>               Custom HTML report title
  --top <n>                    Number of rows per table (default: 10)
  --fail-on-regression <pct>   Exit 1 if total time regresses >= <pct>% (alias for --fail-on-total-pct)
  --fail-on-total-pct <pct>    Exit 1 if total profile time grows >= <pct>%
  --fail-on-func-pct <pct>     Exit 1 if any function share grows >= <pct>pp
  --min-ms <n>                 Minimum ms/samples to consider for function diff/budget (default: 0)
  --include-idle               Include V8 (idle) frames (excluded by default)
  --keep-full-paths            Do not normalize absolute file paths
  --no-color                   Disable ANSI terminal colors
  -v, --version                Print version
  -h, --help                   Show this help
`;
}

function parseNumberFlag(name, val) {
  const n = Number(val);
  if (!Number.isFinite(n)) {
    throw new Error(`Flag ${name} expects a finite number, got "${val}"`);
  }
  return n;
}

function parseCliArgs(argv) {
  const ddIndex = argv.indexOf("--");
  const mainArgs = ddIndex === -1 ? argv : argv.slice(0, ddIndex);
  const passthrough = ddIndex === -1 ? [] : argv.slice(ddIndex + 1);

  const positional = [];
  const flags = {
    format: "text",
    out: null,
    title: null,
    top: 10,
    failOnTotalPct: null,
    failOnFuncPct: null,
    minMs: 0,
    includeIdle: false,
    keepFullPaths: false,
    noColor: false,
    summary: false,
    intervalUs: null,
    help: false,
    version: false,
  };

  for (let i = 0; i < mainArgs.length; i++) {
    const arg = mainArgs[i];
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
    } else if (arg === "-v" || arg === "--version") {
      flags.version = true;
    } else if (arg === "--include-idle") {
      flags.includeIdle = true;
    } else if (arg === "--keep-full-paths") {
      flags.keepFullPaths = true;
    } else if (arg === "--no-color") {
      flags.noColor = true;
    } else if (arg === "--summary") {
      flags.summary = true;
    } else if (arg === "--format" && i + 1 < mainArgs.length) {
      flags.format = mainArgs[++i];
    } else if (arg.startsWith("--format=")) {
      flags.format = arg.slice(9);
    } else if (arg === "--out" && i + 1 < mainArgs.length) {
      flags.out = mainArgs[++i];
    } else if (arg.startsWith("--out=")) {
      flags.out = arg.slice(6);
    } else if (arg === "--title" && i + 1 < mainArgs.length) {
      flags.title = mainArgs[++i];
    } else if (arg.startsWith("--title=")) {
      flags.title = arg.slice(8);
    } else if (arg === "--top" && i + 1 < mainArgs.length) {
      flags.top = parseNumberFlag("--top", mainArgs[++i]);
    } else if (arg.startsWith("--top=")) {
      flags.top = parseNumberFlag("--top", arg.slice(6));
    } else if (
      (arg === "--fail-on-regression" || arg === "--fail-on-total-pct") &&
      i + 1 < mainArgs.length
    ) {
      flags.failOnTotalPct = parseNumberFlag(arg, mainArgs[++i]);
    } else if (arg.startsWith("--fail-on-regression=")) {
      flags.failOnTotalPct = parseNumberFlag("--fail-on-regression", arg.slice(21));
    } else if (arg.startsWith("--fail-on-total-pct=")) {
      flags.failOnTotalPct = parseNumberFlag("--fail-on-total-pct", arg.slice(20));
    } else if (arg === "--fail-on-func-pct" && i + 1 < mainArgs.length) {
      flags.failOnFuncPct = parseNumberFlag("--fail-on-func-pct", mainArgs[++i]);
    } else if (arg.startsWith("--fail-on-func-pct=")) {
      flags.failOnFuncPct = parseNumberFlag("--fail-on-func-pct", arg.slice(19));
    } else if (arg === "--min-ms" && i + 1 < mainArgs.length) {
      flags.minMs = parseNumberFlag("--min-ms", mainArgs[++i]);
    } else if (arg.startsWith("--min-ms=")) {
      flags.minMs = parseNumberFlag("--min-ms", arg.slice(9));
    } else if (arg === "--interval" && i + 1 < mainArgs.length) {
      flags.intervalUs = parseNumberFlag("--interval", mainArgs[++i]);
    } else if (arg.startsWith("--interval=")) {
      flags.intervalUs = parseNumberFlag("--interval", arg.slice(11));
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  return { positional, flags, passthrough };
}

function writeOut(stream, text) {
  return new Promise((resolvePromise, rejectPromise) => {
    stream.write(text, "utf8", (err) => {
      if (err) rejectPromise(err);
      else resolvePromise();
    });
  });
}

async function main() {
  const { positional, flags, passthrough } = parseCliArgs(process.argv.slice(2));

  if (flags.version) {
    await writeOut(process.stdout, (await getVersion()) + "\n");
    return;
  }

  if (flags.help || positional.length === 0) {
    await writeOut(process.stdout, printHelp());
    return;
  }

  const cmd = positional[0];
  const parseOpts = {
    includeIdle: flags.includeIdle,
    keepFullPaths: flags.keepFullPaths,
  };
  const color = flags.noColor ? false : undefined;

  if (cmd === "summary") {
    const file = positional[1];
    if (!file) throw new Error("Usage: perf-flame-diff summary <profile>");
    const profile = await parseProfileFile(file, parseOpts);
    const out = formatProfileSummary(profile, {
      format: flags.format,
      top: flags.top,
      color,
    });
    await writeOut(process.stdout, out);
    return;
  }

  if (cmd === "fold") {
    const file = positional[1];
    if (!file) throw new Error("Usage: perf-flame-diff fold <profile> [--out <file>]");
    const profile = await parseProfileFile(file, parseOpts);
    const folded = toFoldedStacks(profile);
    if (flags.out) {
      await fsWriteFile(resolve(flags.out), folded, "utf8");
      await writeOut(process.stdout, `Wrote folded stacks (${profile.stacks.size} paths) to ${flags.out}\n`);
    } else {
      await writeOut(process.stdout, folded);
    }
    return;
  }

  if (cmd === "diff") {
    const baseFile = positional[1];
    const candFile = positional[2];
    if (!baseFile || !candFile) {
      throw new Error("Usage: perf-flame-diff diff <baseline> <candidate>");
    }
    const [baseline, candidate] = await Promise.all([
      parseProfileFile(baseFile, parseOpts),
      parseProfileFile(candFile, parseOpts),
    ]);

    const diff = diffProfiles(baseline, candidate, {
      minMs: flags.minMs,
      top: flags.top,
    });

    const hasBudget = flags.failOnTotalPct !== null || flags.failOnFuncPct !== null;
    const budget = hasBudget
      ? evaluateBudget(diff, {
          failOnTotalPct: flags.failOnTotalPct,
          failOnFuncPct: flags.failOnFuncPct,
          minMs: flags.minMs,
        })
      : null;

    let output;
    if (flags.format === "json") {
      output = formatJsonDiff(diff, { budget });
    } else if (flags.format === "md" || flags.format === "markdown") {
      output = formatMarkdownDiff(diff, { budget, top: flags.top });
    } else if (flags.format === "text") {
      output = formatTerminalDiff(diff, { budget, color, top: flags.top });
    } else {
      throw new Error(`Unsupported --format "${flags.format}". Expected text, json, or md.`);
    }

    if (flags.out) {
      await fsWriteFile(resolve(flags.out), output, "utf8");
    } else {
      await writeOut(process.stdout, output);
    }

    if (budget && !budget.passed) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "report") {
    const baseFile = positional[1];
    const candFile = positional[2];
    if (!baseFile || !candFile) {
      throw new Error("Usage: perf-flame-diff report <baseline> <candidate> --out <file.html>");
    }
    if (!flags.out) {
      throw new Error("The 'report' command requires --out <file.html>.");
    }

    const [baseline, candidate] = await Promise.all([
      parseProfileFile(baseFile, parseOpts),
      parseProfileFile(candFile, parseOpts),
    ]);

    const diff = diffProfiles(baseline, candidate, {
      minMs: flags.minMs,
      top: Math.max(flags.top, 20),
    });

    const hasBudget = flags.failOnTotalPct !== null || flags.failOnFuncPct !== null;
    const budget = hasBudget
      ? evaluateBudget(diff, {
          failOnTotalPct: flags.failOnTotalPct,
          failOnFuncPct: flags.failOnFuncPct,
          minMs: flags.minMs,
        })
      : null;

    const html = generateHtmlReport(diff, {
      title: flags.title || undefined,
      budget,
    });
    const outPath = resolve(flags.out);
    await fsWriteFile(outPath, html, "utf8");
    await writeOut(
      process.stdout,
      `Generated differential flamegraph report: ${outPath} (${(Buffer.byteLength(html, "utf8") / 1024).toFixed(1)} KB)\n`,
    );

    if (budget && !budget.passed) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "capture") {
    const targetArgs = passthrough.length > 0 ? passthrough : positional.slice(1);
    if (targetArgs.length === 0) {
      throw new Error("Usage: perf-flame-diff capture [--out <file.cpuprofile>] -- <node-args...>");
    }
    const result = await captureNodeProfile(targetArgs, {
      outPath: flags.out || undefined,
      intervalUs: flags.intervalUs || undefined,
      includeIdle: flags.includeIdle,
    });
    if (result.profilePath) {
      await writeOut(process.stdout, `Captured V8 CPU profile: ${result.profilePath} (${result.profile.totalValue.toFixed(2)} ms, ${result.profile.sampleCount} samples)\n`);
    }
    if (flags.summary || !result.profilePath) {
      await writeOut(
        process.stdout,
        formatProfileSummary(result.profile, { format: flags.format, top: flags.top, color }),
      );
    }
    if (result.exitCode !== 0) {
      process.exitCode = result.exitCode;
    }
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
}

main().catch(async (err) => {
  await writeOut(process.stderr, `Error: ${err?.message || err}\n`);
  process.exitCode = 2;
});
