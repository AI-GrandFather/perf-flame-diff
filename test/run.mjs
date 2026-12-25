import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  captureNodeProfile,
  detectFormat,
  diffProfiles,
  evaluateBudget,
  extractInlineScripts,
  formatJsonDiff,
  formatMarkdownDiff,
  formatProfileSummary,
  formatTerminalDiff,
  generateHtmlReport,
  parseFoldedStacks,
  parseProfile,
  parseProfileFile,
  parseSpeedscope,
  parseV8CpuProfile,
  toFoldedStacks,
} from "../src/index.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const CLI = join(ROOT, "bin", "perf-flame-diff.mjs");
const EXAMPLES = join(ROOT, "examples");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    process.stdout.write(`  ✓ ${name}\n`);
  } catch (err) {
    failed++;
    process.stderr.write(`  ✖ ${name}\n    ${err?.stack || err}\n`);
  }
}

function approx(actual, expected, eps = 1e-6, msg = "") {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${msg ? msg + ": " : ""}expected ${actual} to be within ${eps} of ${expected}`,
  );
}

console.log("Running perf-flame-diff test suite...");

await test("1. V8 .cpuprofile parsing computes exact self/total times and excludes (idle) by default", async () => {
  const base = await parseProfileFile(join(EXAMPLES, "baseline.cpuprofile"));
  assert.equal(base.format, "v8-cpuprofile");
  assert.equal(base.unit, "ms");
  // 22 samples * 10ms = 220ms total, minus 2 (idle) samples = 200ms active.
  approx(base.totalValue, 200, 1e-6, "active total ms");
  assert.equal(base.sampleCount, 20);

  const handler = base.functions.get("handleHttpRequest (src/server.mjs)");
  assert.ok(handler, "handleHttpRequest normalized across file:///app/src/server.mjs");
  approx(handler.selfValue, 10, 1e-6, "handler self ms");
  approx(handler.totalValue, 200, 1e-6, "handler inclusive total ms");
  approx(handler.totalPct, 100, 1e-6, "handler total %");

  const validate = base.functions.get("validatePayload (src/validator.mjs)");
  approx(validate.selfValue, 20, 1e-6, "validatePayload self ms");
  approx(validate.totalValue, 50, 1e-6, "validatePayload inclusive ms (20 self + 30 child)");

  const withIdle = await parseProfileFile(join(EXAMPLES, "baseline.cpuprofile"), {
    includeIdle: true,
  });
  approx(withIdle.totalValue, 220, 1e-6, "total ms including idle");
});

await test("2. V8 .cpuprofile handles recursive call stacks without double-counting inclusive total time", () => {
  const recursiveProfile = {
    nodes: [
      { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1 }, children: [2] },
      { id: 2, callFrame: { functionName: "fib", url: "src/math.mjs", lineNumber: 1 }, children: [3] },
      { id: 3, callFrame: { functionName: "helper", url: "src/math.mjs", lineNumber: 10 }, children: [4] },
      { id: 4, callFrame: { functionName: "fib", url: "src/math.mjs", lineNumber: 1 }, children: [] },
    ],
    samples: [4, 2],
    timeDeltas: [40000, 10000],
  };

  const p = parseV8CpuProfile(recursiveProfile);
  approx(p.totalValue, 50, 1e-6);
  const fib = p.functions.get("fib (src/math.mjs)");
  approx(fib.selfValue, 50, 1e-6, "fib self");
  approx(fib.totalValue, 50, 1e-6, "fib inclusive must not double-count recursion");
  approx(fib.totalPct, 100, 1e-6, "fib totalPct <= 100%");
});

await test("3. Folded stack parser handles comments, spaces in frame names, optional (file:line), and round-trips", () => {
  const raw = [
    "# comment line",
    "main;parse input (src/parse.mjs:12);tokenize 30",
    "main;render (src/ui.mjs:5) 70.5",
    "",
  ].join("\n");

  assert.equal(detectFormat(raw), "folded");
  const p = parseFoldedStacks(raw);
  assert.equal(p.format, "folded");
  approx(p.totalValue, 100.5, 1e-6);
  const parseFn = p.functions.get("parse input (src/parse.mjs)");
  assert.ok(parseFn);
  approx(parseFn.totalValue, 30, 1e-6);
  approx(parseFn.selfValue, 0, 1e-6);

  const exported = toFoldedStacks(p);
  const reparsed = parseFoldedStacks(exported);
  approx(reparsed.totalValue, 100.5, 1e-6);
  assert.equal(reparsed.stacks.size, 2);
});

await test("4. Speedscope JSON parser supports both 'sampled' and 'evented' profiles with unit conversion", async () => {
  const raw = await readFile(join(EXAMPLES, "sample-speedscope.json"), "utf8");
  assert.equal(detectFormat(raw), "speedscope");

  const sampled = parseProfile(raw, { profileName: "sampled-run" });
  assert.equal(sampled.format, "speedscope-sampled");
  assert.equal(sampled.unit, "ms");
  approx(sampled.totalValue, 100, 1e-6);
  approx(sampled.functions.get("parseCsv (src/csv.mjs)").selfValue, 60, 1e-6);
  approx(sampled.functions.get("buildIndex (src/index-builder.mjs)").selfValue, 40, 1e-6);

  const evented = parseSpeedscope(JSON.parse(raw), { profileIndex: 1 });
  assert.equal(evented.format, "speedscope-evented");
  approx(evented.totalValue, 80, 1e-6);
  // main: 0..5 (5ms) + 75..80 (5ms) = 10ms self, 80ms total
  approx(evented.functions.get("main (src/index.mjs)").selfValue, 10, 1e-6);
  approx(evented.functions.get("main (src/index.mjs)").totalValue, 80, 1e-6);
  // parseCsv: 15..55 = 40ms self & total
  approx(evented.functions.get("parseCsv (src/csv.mjs)").selfValue, 40, 1e-6);
  // buildIndex: 55..75 = 20ms self & total
  approx(evented.functions.get("buildIndex (src/index-builder.mjs)").selfValue, 20, 1e-6);
});

await test("5. Differential normalization accurately compares profiles with different total sample counts", async () => {
  const base = await parseProfileFile(join(EXAMPLES, "baseline.folded"));
  const cand = await parseProfileFile(join(EXAMPLES, "candidate.folded"));
  // baseline = 1000 samples, candidate = 2000 samples (2x run)
  approx(base.totalValue, 1000, 1e-6);
  approx(cand.totalValue, 2000, 1e-6);

  const diff = diffProfiles(base, cand);
  // parseQuery: 120/1000 (12%) vs 240/2000 (12%) => 0pp share change -> unchanged!
  const parseQuery = diff.functions.find((f) => f.key === "parseQuery");
  approx(parseQuery.deltaTotalShare, 0, 1e-6);
  assert.equal(parseQuery.status, "unchanged");

  // fullTableScan: 0% -> 480/2000 (24%) => NEW regression
  const fullScan = diff.functions.find((f) => f.key === "fullTableScan");
  assert.equal(fullScan.status, "new");
  approx(fullScan.deltaTotalShare, 24, 1e-6);

  // compressGzip: 150/1000 (15%) -> 100/2000 (5%) => -10pp improvement
  const gzip = diff.functions.find((f) => f.key === "compressGzip");
  assert.equal(gzip.status, "improved");
  approx(gzip.deltaTotalShare, -10, 1e-6);
});

await test("6. Regression vs improvement, new, and removed function detection on V8 .cpuprofile", async () => {
  const base = await parseProfileFile(join(EXAMPLES, "baseline.cpuprofile"));
  const cand = await parseProfileFile(join(EXAMPLES, "candidate-regressed.cpuprofile"));
  const diff = diffProfiles(base, cand);

  // baseline active = 200ms, candidate active = 300ms (+50%)
  approx(diff.summary.baselineTotal, 200, 1e-6);
  approx(diff.summary.candidateTotal, 300, 1e-6);
  approx(diff.summary.totalDeltaPct, 50, 1e-6);

  // validatePayload: 50/200 (25%) -> 170/300 (56.67%) => regressed (+31.67pp)
  const val = diff.regressions.find((f) => f.name === "validatePayload");
  assert.ok(val, "validatePayload should be in regressions");
  approx(val.deltaTotalShare, 31.6666667, 1e-3);

  // deepCloneConfig: new function (50ms / 300ms = 16.67%)
  const clone = diff.newFunctions.find((f) => f.name === "deepCloneConfig");
  assert.ok(clone, "deepCloneConfig should be in newFunctions");
  approx(clone.candTotal, 50, 1e-6);

  // legacyFlushBuffer: removed function (40ms -> 0ms)
  const legacy = diff.removedFunctions.find((f) => f.name === "legacyFlushBuffer");
  assert.ok(legacy, "legacyFlushBuffer should be in removedFunctions");
  approx(legacy.baseTotal, 40, 1e-6);

  // gzipResponse: 100/200 (50%) -> 30/300 (10%) => -40pp improvement
  const gzip = diff.improvements.find((f) => f.name === "gzipResponse");
  assert.ok(gzip, "gzipResponse should be in improvements");
  approx(gzip.deltaTotalShare, -40, 1e-6);
});

await test("7. CI budget evaluator triggers and passes accurately with --min-ms noise filtering", async () => {
  const base = await parseProfileFile(join(EXAMPLES, "baseline.cpuprofile"));
  const cand = await parseProfileFile(join(EXAMPLES, "candidate-regressed.cpuprofile"));
  const diff = diffProfiles(base, cand);

  const strict = evaluateBudget(diff, { failOnTotalPct: 20, failOnFuncPct: 15, minMs: 40 });
  assert.equal(strict.passed, false);
  assert.ok(strict.violations.some((v) => v.kind === "total"));
  assert.ok(strict.violations.some((v) => v.kind === "function" && v.target.includes("validatePayload")));

  const lenient = evaluateBudget(diff, { failOnTotalPct: 60, failOnFuncPct: 40, minMs: 100 });
  assert.equal(lenient.passed, true);
  assert.equal(lenient.violations.length, 0);
});

await test("8. Markdown PR-comment reporter formats verdict, tables, and regressed call paths", async () => {
  const base = await parseProfileFile(join(EXAMPLES, "baseline.cpuprofile"));
  const cand = await parseProfileFile(join(EXAMPLES, "candidate-regressed.cpuprofile"));
  const diff = diffProfiles(base, cand);
  const budget = evaluateBudget(diff, { failOnTotalPct: 10 });
  const md = formatMarkdownDiff(diff, { budget });

  assert.match(md, /## Flamegraph Diff Report — ❌ Regression Budget Exceeded/);
  assert.match(md, /### Top Regressions/);
  assert.match(md, /### Top Improvements/);
  assert.match(md, /validatePayload/);
  assert.match(md, /gzipResponse/);
  assert.match(md, /<details>/);
});

await test("9. Terminal and JSON reporters produce clean, parseable output", async () => {
  const base = await parseProfileFile(join(EXAMPLES, "baseline.cpuprofile"));
  const cand = await parseProfileFile(join(EXAMPLES, "candidate-regressed.cpuprofile"));
  const diff = diffProfiles(base, cand);

  const text = formatTerminalDiff(diff, { color: false });
  assert.match(text, /perf-flame-diff — Differential CPU Profile Report/);
  assert.match(text, /Top Regressions/);
  assert.match(text, /Top Improvements/);

  const jsonStr = formatJsonDiff(diff);
  const parsed = JSON.parse(jsonStr);
  assert.equal(parsed.summary.baselineTotal, 200);
  assert.equal(parsed.summary.candidateTotal, 300);
  assert.ok(Array.isArray(parsed.regressions) && parsed.regressions.length > 0);

  const sumText = formatProfileSummary(base, { format: "text", color: false });
  assert.match(sumText, /Top Functions by Self Time/);
});

await test("10. HTML differential flamegraph has zero CDN deps and valid inline JS (verified with new Function)", async () => {
  const base = await parseProfileFile(join(EXAMPLES, "baseline.cpuprofile"));
  const cand = await parseProfileFile(join(EXAMPLES, "candidate-regressed.cpuprofile"));
  const diff = diffProfiles(base, cand);
  const budget = evaluateBudget(diff, { failOnTotalPct: 25 });

  const html = generateHtmlReport(diff, { budget, title: "API Perf Diff" });
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /<canvas id="flame-canvas"><\/canvas>/);
  assert.match(html, /id="btn-orientation"/);
  assert.match(html, /id="search-input"/);
  assert.match(html, /id="table-regressions"/);
  assert.doesNotMatch(html, /https?:\/\/[^"']*cdn/i, "must not depend on external CDNs");

  const scripts = extractInlineScripts(html);
  assert.ok(scripts.length >= 1, "expected at least one inline <script>");
  for (const body of scripts) {
    assert.doesNotThrow(() => new Function(body), "inline script must parse cleanly with new Function");
  }
});

await test("11. HTML report safely escapes </script> breakout payloads in function names", () => {
  const evilBase = parseFoldedStacks("main;normalFn 50\n");
  const evilCand = parseFoldedStacks("main;</script><script>alert(1)</script> 80\n");
  const diff = diffProfiles(evilBase, evilCand);
  const html = generateHtmlReport(diff);

  const scripts = extractInlineScripts(html);
  assert.equal(scripts.length, 1, "escaped payload must not split <script> tag");
  assert.doesNotThrow(() => new Function(scripts[0]));
});

await test("12. Live Node.js CPU profiler capture (captureNodeProfile) captures real V8 .cpuprofile", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "pfd-test-cap-"));
  try {
    const outFile = join(tmpDir, "live.cpuprofile");
    const res = await captureNodeProfile(
      [
        "-e",
        "function busyWork(){ let s=0; for(let i=0;i<2e7;i++) s += (i*7)%13; return s; } busyWork();",
      ],
      { outPath: outFile, intervalUs: 200, quiet: true },
    );
    assert.equal(res.exitCode, 0);
    assert.equal(res.profilePath, outFile);
    assert.equal(res.profile.format, "v8-cpuprofile");
    assert.ok(res.profile.sampleCount > 0, "expected at least one captured sample");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

await test("13. CLI regression gate returns exit code 0 on pass and exit code 1 on regression", () => {
  const basePath = join(EXAMPLES, "baseline.cpuprofile");
  const candPath = join(EXAMPLES, "candidate-regressed.cpuprofile");

  // Candidate total grew +50% -> threshold 20% must exit 1
  const failRun = spawnSync(
    process.execPath,
    [CLI, "diff", basePath, candPath, "--fail-on-regression", "20", "--no-color"],
    { encoding: "utf8" },
  );
  assert.equal(failRun.status, 1, `expected exit 1, got ${failRun.status}: ${failRun.stderr}`);
  assert.match(failRun.stdout, /FAIL/);

  // Threshold 100% must exit 0
  const passRun = spawnSync(
    process.execPath,
    [CLI, "diff", basePath, candPath, "--fail-on-regression", "100", "--no-color"],
    { encoding: "utf8" },
  );
  assert.equal(passRun.status, 0, `expected exit 0, got ${passRun.status}: ${passRun.stderr}`);
  assert.match(passRun.stdout, /PASS/);
});

await test("14. CLI report, summary, and fold subcommands execute end-to-end", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "pfd-test-cli-"));
  try {
    const htmlOut = join(tmpDir, "diff.html");
    const foldOut = join(tmpDir, "base.folded");
    const basePath = join(EXAMPLES, "baseline.cpuprofile");
    const candPath = join(EXAMPLES, "candidate-regressed.cpuprofile");

    const rep = spawnSync(
      process.execPath,
      [CLI, "report", basePath, candPath, "--out", htmlOut],
      { encoding: "utf8" },
    );
    assert.equal(rep.status, 0, rep.stderr);
    const html = await readFile(htmlOut, "utf8");
    assert.ok(html.length > 5000);
    for (const s of extractInlineScripts(html)) {
      new Function(s);
    }

    const fold = spawnSync(
      process.execPath,
      [CLI, "fold", basePath, "--out", foldOut],
      { encoding: "utf8" },
    );
    assert.equal(fold.status, 0, fold.stderr);
    const foldedText = await readFile(foldOut, "utf8");
    assert.match(foldedText, /handleHttpRequest \(src\/server\.mjs\);validatePayload \(src\/validator\.mjs\)/);

    const sum = spawnSync(
      process.execPath,
      [CLI, "summary", basePath, "--format", "json"],
      { encoding: "utf8" },
    );
    assert.equal(sum.status, 0, sum.stderr);
    const sumJson = JSON.parse(sum.stdout);
    assert.equal(sumJson.totalValue, 200);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

console.log(`\nResults: ${passed} passed, ${failed} failed (total ${passed + failed})`);
if (failed > 0) {
  process.exitCode = 1;
}
