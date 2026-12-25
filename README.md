# perf-flame-diff

[![CI](https://github.com/AI-GrandFather/perf-flame-diff/actions/workflows/ci.yml/badge.svg)](https://github.com/AI-GrandFather/perf-flame-diff/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-blue)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](./LICENSE)

Zero-dependency differential CPU flamegraph generator, multi-format profile parser, and CI performance regression gate for Node.js (20+).

Compare two CPU profiles from **V8 / Chrome / Node.js (`.cpuprofile`)**, **collapsed/folded stacks** (`perf`, `async-profiler`, `py-spy`, `cargo-flamegraph`), or **Speedscope JSON** (`sampled` and `evented`) — even when total sample counts differ.

![Terminal demo of perf-flame-diff](docs/demo.svg)

Run it without cloning or installing (Node.js 20 or newer):

```bash
npx github:AI-GrandFather/perf-flame-diff diff baseline.cpuprofile candidate-regressed.cpuprofile
```

[What changed in the latest version](CHANGELOG.md)

## Features

- **Multi-format auto-detection**: Parses V8 `.cpuprofile`, Brendan Gregg folded stacks, and Speedscope JSON into a unified recursion-safe `ProfileTree`.
- **Cross-checkout frame matching**: Normalizes `file://` URLs and CI runner paths and keys frames without volatile line numbers so commits still match cleanly.
- **Normalized + Raw differential math**: Tracks both raw time/sample deltas and normalized percentage-of-total share deltas (in percentage points, `pp`) so a 2× longer capture does not look like a false regression.
- **Standalone interactive HTML differential flamegraph**: Single-file offline HTML with Canvas rendering, Brendan Gregg red/blue differential color scale, click-to-zoom, Flamegraph ↔ Icicle toggle, live regex/substring search with recursion-safe matched % readout, hover tooltips, and sortable regression/improvement tables. Zero external CDN links.
- **CI regression budget gate**: Fail builds when total profile time grows by `--fail-on-total-pct <N>` or when any single function's share grows by `--fail-on-func-pct <N>` above `--min-ms <M>`.
- **Built-in Node.js live capture**: Run `perf-flame-diff capture --out base.cpuprofile -- node bench.mjs` using V8's native `--cpu-prof`.
- **Zero runtime dependencies**: Pure ESM, Node 20+ built-ins only.

## Quick Start

```bash
# Inspect a single profile
node bin/perf-flame-diff.mjs summary examples/baseline.cpuprofile

# Diff two V8 .cpuprofile files in the terminal
node bin/perf-flame-diff.mjs diff examples/baseline.cpuprofile examples/candidate-regressed.cpuprofile

# Emit a GitHub PR-comment Markdown summary with a CI regression gate
node bin/perf-flame-diff.mjs diff examples/baseline.cpuprofile examples/candidate-regressed.cpuprofile \
  --format md \
  --fail-on-total-pct 15 \
  --fail-on-func-pct 10 \
  --min-ms 20

# Generate an offline interactive HTML differential flamegraph
node bin/perf-flame-diff.mjs report examples/baseline.cpuprofile examples/candidate-regressed.cpuprofile \
  --out diff-flamegraph.html

# Convert any supported profile to Brendan Gregg folded stacks
node bin/perf-flame-diff.mjs fold examples/baseline.cpuprofile --out baseline.folded

# Capture a live Node.js CPU profile
node bin/perf-flame-diff.mjs capture --out run.cpuprofile -- -e "for (let i = 0; i < 5e7; i++) {}"
```

## CLI Reference

| Command | Description |
| --- | --- |
| `diff <baseline> <candidate>` | Compare two profiles (`--format text\|json\|md`) and optionally enforce CI budgets |
| `summary <profile>` | Print top functions by self time and inclusive total time |
| `report <baseline> <candidate> --out <file.html>` | Generate a standalone interactive HTML differential flamegraph |
| `fold <profile> [--out <file>]` | Export any supported profile as collapsed/folded stacks |
| `capture [--out <file.cpuprofile>] -- <node-args...>` | Run a Node.js command under `--cpu-prof` and parse the result |

### Regression Gate Flags

- `--fail-on-regression <pct>` / `--fail-on-total-pct <pct>`: Exit `1` if total profile time/weight increased by `>= pct%`.
- `--fail-on-func-pct <pct>`: Exit `1` if any function with candidate total `>= --min-ms` grew its normalized share by `>= pct` percentage points.
- `--min-ms <M>`: Ignore small functions below `M` ms/samples when reporting or evaluating function budgets.
- `--include-idle`: Include V8 `(idle)` samples (excluded by default).

## Programmatic API

```js
import {
  parseProfileFile,
  diffProfiles,
  evaluateBudget,
  formatMarkdownDiff,
  generateHtmlReport,
} from "perf-flame-diff";

const baseline = await parseProfileFile("examples/baseline.cpuprofile");
const candidate = await parseProfileFile("examples/candidate-regressed.cpuprofile");

const diff = diffProfiles(baseline, candidate, { minMs: 10 });
const budget = evaluateBudget(diff, { failOnTotalPct: 20, failOnFuncPct: 10, minMs: 10 });

console.log(formatMarkdownDiff(diff, { budget }));
const html = generateHtmlReport(diff, { budget });
```

## Supported Input Formats

1. **V8 / Chrome DevTools / Node.js `.cpuprofile`** — Reconstructs call stacks from `nodes`, `samples`, and `timeDeltas` (with `hitCount` fallback).
2. **Collapsed / Folded Stacks** — `frameA;frameB;frameC 42` lines (comments starting with `#` ignored; optional `(file:line)` frame suffixes parsed).
3. **Speedscope JSON** — Both `sampled` and `evented` profiles with automatic unit conversion (`nanoseconds`, `microseconds`, `milliseconds`, `seconds`, `bytes`, `none`).

## Testing

```bash
npm test
```

## License

MIT © 2026 [Mian Muhammad Athar](https://atharbuilds.com)
