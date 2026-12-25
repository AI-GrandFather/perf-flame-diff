# Contributing to perf-flame-diff

Contributions are welcome. Keep changes focused, dependency-free, and covered by tests.

## Ground Rules

1. **Zero external runtime dependencies**: `package.json` must keep `"dependencies": {}`. Use Node.js built-in modules only.
2. **Pure ESM**: All source files use `.mjs` and Node 20+ native ESM.
3. **Prove it with tests**: Add test cases to `test/run.mjs` for every parser edge case, diff calculation, or reporter change.
4. **No external CDN links in HTML reports**: Generated differential flamegraphs must open offline as standalone single-file HTML documents.

## Local Workflow

```bash
npm test
node bin/perf-flame-diff.mjs --help
```

## Pull Requests

- Describe the profiling format, bug, or regression-detection scenario your change addresses.
- Include before/after output when changing CLI or Markdown formatting.
