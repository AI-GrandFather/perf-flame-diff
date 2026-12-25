/**
 * Unified ProfileTree data model for perf-flame-diff.
 * Normalizes V8 .cpuprofile, Brendan Gregg folded stacks, and Speedscope JSON
 * into one hierarchical call-tree + per-function + per-stack representation.
 */

const IDLE_NAMES = new Set([
  "(idle)",
  "(program)",
  "(root)",
  "(garbage collector)",
]);

const SYSTEM_IDLE_ONLY = new Set(["(idle)"]);

/**
 * Normalize a raw file URL or filesystem path so profiles captured on different
 * machines or CI checkout directories match cleanly.
 *
 * @param {string} rawUrl
 * @param {{ keepFullPaths?: boolean }} [options]
 * @returns {string}
 */
export function normalizeFilePath(rawUrl, options = {}) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  let p = rawUrl.trim();
  if (!p) return "";

  if (p.startsWith("file://")) {
    p = p.slice(7);
    if (/^\/[A-Za-z]:\//.test(p)) {
      p = p.slice(1);
    }
  }
  p = p.replace(/\\/g, "/");

  if (options.keepFullPaths) return p;

  if (p.startsWith("node:") || p.startsWith("internal/")) {
    return p;
  }

  // Anchor at common project roots when present.
  const markers = ["/src/", "/lib/", "/app/", "/packages/", "/dist/", "/test/", "/examples/"];
  for (const marker of markers) {
    const idx = p.lastIndexOf(marker);
    if (idx !== -1) {
      return p.slice(idx + 1);
    }
  }

  // Trim absolute paths to the last 2 segments for cross-machine matching.
  if (p.startsWith("/") || /^[A-Za-z]:\//.test(p)) {
    const parts = p.split("/").filter(Boolean);
    if (parts.length > 2) {
      return parts.slice(-2).join("/");
    }
    return parts.join("/");
  }

  return p;
}

/**
 * Build a normalized frame descriptor and canonical matching key.
 * By default, keys omit line numbers so shifting lines across commits still match.
 *
 * @param {{ name?: string, file?: string, line?: number, col?: number }} raw
 * @param {{ keepFullPaths?: boolean, includeLineInKey?: boolean }} [options]
 */
export function normalizeFrame(raw, options = {}) {
  const name = (raw?.name && String(raw.name).trim()) || "(anonymous)";
  const file = normalizeFilePath(raw?.file ?? "", options);
  const line = Number.isFinite(raw?.line) && raw.line > 0 ? Math.trunc(raw.line) : 0;
  const col = Number.isFinite(raw?.col) && raw.col > 0 ? Math.trunc(raw.col) : 0;

  let key = name;
  if (file) {
    if (options.includeLineInKey && line > 0) {
      key = `${name} (${file}:${line})`;
    } else {
      key = `${name} (${file})`;
    }
  }

  return { key, name, file, line, col };
}

/**
 * Check whether a frame name represents an idle/root sentinel.
 *
 * @param {string} name
 * @param {boolean} [includeIdle]
 */
export function isIgnoredFrame(name, includeIdle = false) {
  if (name === "(root)") return true;
  if (includeIdle) return false;
  return SYSTEM_IDLE_ONLY.has(name);
}

/**
 * Check whether a frame is a V8 meta frame ((idle), (program), (garbage collector)).
 *
 * @param {string} name
 */
export function isMetaFrame(name) {
  return IDLE_NAMES.has(name);
}

/**
 * Create a tree node.
 */
function createTreeNode(id, frame, depth) {
  return {
    id,
    key: frame.key,
    name: frame.name,
    file: frame.file,
    line: frame.line,
    col: frame.col,
    depth,
    selfValue: 0,
    totalValue: 0,
    selfPct: 0,
    totalPct: 0,
    children: new Map(),
  };
}

/**
 * Create an empty ProfileTree ready for stack ingestion.
 *
 * @param {{ format: string, name?: string, unit?: string, durationMs?: number, metadata?: Record<string, unknown> }} init
 */
export function createProfileTree(init) {
  const rootFrame = { key: "(root)", name: "(root)", file: "", line: 0, col: 0 };
  return {
    format: init.format,
    name: init.name || "profile",
    unit: init.unit || "ms",
    totalValue: 0,
    sampleCount: 0,
    durationMs: Number.isFinite(init.durationMs) ? init.durationMs : 0,
    maxDepth: 0,
    metadata: init.metadata ? { ...init.metadata } : {},
    nextNodeId: 1,
    root: createTreeNode(0, rootFrame, 0),
    functions: new Map(),
    stacks: new Map(),
  };
}

/**
 * Add a single weighted call stack (ordered root-to-leaf) into a ProfileTree.
 * Inclusive function time is recursion-safe: a function appearing multiple times
 * in the same stack is credited once for that stack's weight.
 *
 * @param {ReturnType<typeof createProfileTree>} profile
 * @param {Array<{ key: string, name: string, file: string, line: number, col: number }>} frames
 * @param {number} weight
 */
export function addStack(profile, frames, weight) {
  if (!Number.isFinite(weight) || weight <= 0 || !frames || frames.length === 0) {
    return;
  }

  profile.totalValue += weight;
  profile.sampleCount += 1;
  profile.root.totalValue += weight;

  let cursor = profile.root;
  const seenInStack = new Set();
  const pathKeys = new Array(frames.length);

  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    pathKeys[i] = frame.key;

    let child = cursor.children.get(frame.key);
    if (!child) {
      child = createTreeNode(profile.nextNodeId++, frame, i + 1);
      cursor.children.set(frame.key, child);
    }
    child.totalValue += weight;
    cursor = child;

    let fn = profile.functions.get(frame.key);
    if (!fn) {
      fn = {
        key: frame.key,
        name: frame.name,
        file: frame.file,
        line: frame.line,
        selfValue: 0,
        totalValue: 0,
        selfPct: 0,
        totalPct: 0,
        samples: 0,
      };
      profile.functions.set(frame.key, fn);
    } else if (fn.line === 0 && frame.line > 0) {
      fn.line = frame.line;
    }

    if (!seenInStack.has(frame.key)) {
      seenInStack.add(frame.key);
      fn.totalValue += weight;
    }
  }

  cursor.selfValue += weight;
  if (frames.length > profile.maxDepth) {
    profile.maxDepth = frames.length;
  }

  const leaf = frames[frames.length - 1];
  const leafFn = profile.functions.get(leaf.key);
  leafFn.selfValue += weight;
  leafFn.samples += 1;

  const stackKey = pathKeys.join(";");
  profile.stacks.set(stackKey, (profile.stacks.get(stackKey) || 0) + weight);
}

/**
 * Finalize derived percentages across all functions and tree nodes.
 *
 * @param {ReturnType<typeof createProfileTree>} profile
 */
export function finalizeProfile(profile) {
  const total = profile.totalValue;
  const inv = total > 0 ? 100 / total : 0;

  for (const fn of profile.functions.values()) {
    fn.selfPct = fn.selfValue * inv;
    fn.totalPct = fn.totalValue * inv;
  }

  const walk = (node) => {
    node.selfPct = node.selfValue * inv;
    node.totalPct = node.totalValue * inv;
    for (const child of node.children.values()) {
      walk(child);
    }
  };
  walk(profile.root);

  if (profile.durationMs <= 0 && profile.unit === "ms") {
    profile.durationMs = profile.totalValue;
  }

  return profile;
}

/**
 * Produce a sorted summary of a single ProfileTree.
 *
 * @param {ReturnType<typeof createProfileTree>} profile
 * @param {{ top?: number }} [options]
 */
export function summarizeProfile(profile, options = {}) {
  const top = Number.isFinite(options.top) && options.top > 0 ? options.top : 15;
  const allFns = Array.from(profile.functions.values());

  const topBySelf = [...allFns]
    .sort((a, b) => b.selfValue - a.selfValue || b.totalValue - a.totalValue)
    .slice(0, top);

  const topByTotal = [...allFns]
    .sort((a, b) => b.totalValue - a.totalValue || b.selfValue - a.selfValue)
    .slice(0, top);

  const topStacks = Array.from(profile.stacks.entries())
    .map(([stack, value]) => ({
      stack,
      value,
      pct: profile.totalValue > 0 ? (value / profile.totalValue) * 100 : 0,
    }))
    .sort((a, b) => b.value - a.value)
    .slice(0, top);

  return {
    name: profile.name,
    format: profile.format,
    unit: profile.unit,
    totalValue: profile.totalValue,
    durationMs: profile.durationMs,
    sampleCount: profile.sampleCount,
    uniqueFunctions: profile.functions.size,
    uniqueStacks: profile.stacks.size,
    maxDepth: profile.maxDepth,
    topBySelf,
    topByTotal,
    topStacks,
  };
}

/**
 * Serialize a ProfileTree into Brendan Gregg collapsed/folded stack format.
 *
 * @param {ReturnType<typeof createProfileTree>} profile
 * @param {{ sort?: boolean, precision?: number }} [options]
 * @returns {string}
 */
export function toFoldedStacks(profile, options = {}) {
  const sort = options.sort !== false;
  const precision = Number.isFinite(options.precision) ? options.precision : 3;

  let entries = Array.from(profile.stacks.entries());
  if (sort) {
    entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }

  return entries
    .map(([stack, value]) => {
      const formatted = Number.isInteger(value)
        ? String(value)
        : Number(value.toFixed(precision)).toString();
      return `${stack} ${formatted}`;
    })
    .join("\n") + (entries.length > 0 ? "\n" : "");
}
