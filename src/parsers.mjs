import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import {
  addStack,
  createProfileTree,
  finalizeProfile,
  isIgnoredFrame,
  normalizeFrame,
} from "./model.mjs";

/**
 * Auto-detect profile format from raw text (and optional filename hint).
 *
 * @param {string} rawText
 * @param {string} [filename]
 * @returns {"v8-cpuprofile" | "speedscope" | "folded"}
 */
export function detectFormat(rawText, filename = "") {
  const trimmed = rawText.trimStart();
  if (trimmed.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`Invalid JSON in profile${filename ? ` (${filename})` : ""}`);
    }

    if (
      parsed &&
      typeof parsed === "object" &&
      (typeof parsed.$schema === "string" && parsed.$schema.includes("speedscope") ||
        (parsed.shared && Array.isArray(parsed.shared.frames) && Array.isArray(parsed.profiles)))
    ) {
      return "speedscope";
    }

    if (parsed && typeof parsed === "object" && Array.isArray(parsed.nodes)) {
      return "v8-cpuprofile";
    }

    throw new Error(
      `Unrecognized JSON profile format${filename ? ` (${filename})` : ""}. Expected V8 .cpuprofile or Speedscope JSON.`,
    );
  }

  return "folded";
}

/**
 * Parse a V8 / Chrome DevTools / Node.js --cpu-prof .cpuprofile JSON object.
 *
 * @param {Record<string, any>} data
 * @param {{ name?: string, includeIdle?: boolean, keepFullPaths?: boolean, includeLineInKey?: boolean }} [options]
 */
export function parseV8CpuProfile(data, options = {}) {
  if (!data || !Array.isArray(data.nodes)) {
    throw new Error("Invalid V8 .cpuprofile: missing 'nodes' array.");
  }

  const includeIdle = Boolean(options.includeIdle);
  const startTime = Number.isFinite(data.startTime) ? data.startTime : 0;
  const endTime = Number.isFinite(data.endTime) ? data.endTime : 0;
  const durationMs = endTime > startTime ? (endTime - startTime) / 1000 : 0;

  const profile = createProfileTree({
    format: "v8-cpuprofile",
    name: options.name || "v8.cpuprofile",
    unit: "ms",
    durationMs,
    metadata: {
      startTime,
      endTime,
      nodeCount: data.nodes.length,
    },
  });

  const nodeById = new Map();
  const parentById = new Map();

  for (const node of data.nodes) {
    nodeById.set(node.id, node);
  }
  for (const node of data.nodes) {
    if (Array.isArray(node.children)) {
      for (const childId of node.children) {
        if (!parentById.has(childId)) {
          parentById.set(childId, node.id);
        }
      }
    }
  }

  // Cache reconstructed root-to-node frame arrays by node ID.
  const stackCache = new Map();
  const getStackForNode = (nodeId) => {
    const cached = stackCache.get(nodeId);
    if (cached) return cached;

    const rawChain = [];
    const guard = new Set();
    let curId = nodeId;

    while (curId !== undefined && !guard.has(curId)) {
      guard.add(curId);
      const node = nodeById.get(curId);
      if (!node) break;
      rawChain.push(node);
      curId = parentById.get(curId);
    }

    rawChain.reverse();

    const frames = [];
    for (const node of rawChain) {
      const cf = node.callFrame || {};
      const fnName = cf.functionName || "(anonymous)";
      if (isIgnoredFrame(fnName, includeIdle)) {
        if (fnName === "(idle)" && !includeIdle) {
          stackCache.set(nodeId, []);
          return [];
        }
        continue;
      }
      frames.push(
        normalizeFrame(
          {
            name: fnName,
            file: cf.url || "",
            line: Number.isFinite(cf.lineNumber) && cf.lineNumber >= 0 ? cf.lineNumber + 1 : 0,
            col: Number.isFinite(cf.columnNumber) && cf.columnNumber >= 0 ? cf.columnNumber + 1 : 0,
          },
          options,
        ),
      );
    }

    stackCache.set(nodeId, frames);
    return frames;
  };

  const samples = Array.isArray(data.samples) ? data.samples : [];
  const timeDeltas = Array.isArray(data.timeDeltas) ? data.timeDeltas : [];

  if (samples.length > 0) {
    // In V8 .cpuprofile, timeDeltas[i] is the microseconds elapsed before sample[i].
    // Standard DevTools attribution assigns timeDeltas[i+1] (or average interval for last sample)
    // to samples[i], or when timeDeltas[i] is positive for each sample, uses timeDeltas[i] directly
    // when timeDeltas[0] > 0. Let's handle both V8 conventions accurately:
    // If timeDeltas[0] === 0 and timeDeltas.length === samples.length, shift by 1 so sample[i]
    // gets timeDeltas[i + 1] (and the trailing sample gets the median delta if needed).
    const useShifted = timeDeltas.length === samples.length && timeDeltas[0] === 0 && samples.length > 1;
    let fallbackDeltaUs = 1000;
    if (timeDeltas.length > 0) {
      const positive = timeDeltas.filter((d) => Number.isFinite(d) && d > 0);
      if (positive.length > 0) {
        fallbackDeltaUs = positive.reduce((a, b) => a + b, 0) / positive.length;
      }
    }

    for (let i = 0; i < samples.length; i++) {
      const nodeId = samples[i];
      let deltaUs;
      if (timeDeltas.length === 0) {
        deltaUs = fallbackDeltaUs;
      } else if (useShifted) {
        deltaUs = i + 1 < timeDeltas.length ? timeDeltas[i + 1] : fallbackDeltaUs;
      } else {
        deltaUs = timeDeltas[i];
      }

      if (!Number.isFinite(deltaUs) || deltaUs <= 0) continue;
      const frames = getStackForNode(nodeId);
      if (frames.length === 0) continue;
      addStack(profile, frames, deltaUs / 1000);
    }
  } else {
    // Fallback for minimal .cpuprofile files that only populate node.hitCount.
    const totalHits = data.nodes.reduce((acc, n) => acc + (n.hitCount || 0), 0);
    const msPerHit = durationMs > 0 && totalHits > 0 ? durationMs / totalHits : 1;
    for (const node of data.nodes) {
      const hits = Number.isFinite(node.hitCount) ? node.hitCount : 0;
      if (hits <= 0) continue;
      const frames = getStackForNode(node.id);
      if (frames.length === 0) continue;
      addStack(profile, frames, hits * msPerHit);
    }
  }

  return finalizeProfile(profile);
}

/**
 * Parse a folded/collapsed stack frame string, extracting optional "(file:line)" suffix.
 */
function parseFoldedFrameToken(token, options) {
  const trimmed = token.trim();
  const match = /^(.*?)\s+\(([^()]+?)(?::(\d+))?\)$/.exec(trimmed);
  if (match) {
    return normalizeFrame(
      {
        name: match[1],
        file: match[2],
        line: match[3] ? Number(match[3]) : 0,
      },
      options,
    );
  }
  return normalizeFrame({ name: trimmed }, options);
}

/**
 * Parse Brendan Gregg collapsed/folded stack format:
 *   main;parse;tokenize 42
 *
 * @param {string} text
 * @param {{ name?: string, unit?: string, includeIdle?: boolean, keepFullPaths?: boolean, includeLineInKey?: boolean }} [options]
 */
export function parseFoldedStacks(text, options = {}) {
  if (typeof text !== "string") {
    throw new Error("Invalid folded stack input: expected string.");
  }

  const includeIdle = Boolean(options.includeIdle);
  const profile = createProfileTree({
    format: "folded",
    name: options.name || "folded.stacks",
    unit: options.unit || "samples",
  });

  const lines = text.split(/\r?\n/);
  let parsedLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith("#")) continue;

    // Split on the LAST whitespace before the numeric weight so frame names with spaces work.
    const lastSpace = raw.search(/\s+[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/);
    if (lastSpace === -1) {
      throw new Error(`Invalid folded stack line ${i + 1}: "${raw.slice(0, 80)}"`);
    }

    const stackPart = raw.slice(0, lastSpace).trim();
    const weight = Number(raw.slice(lastSpace).trim());
    if (!stackPart || !Number.isFinite(weight) || weight <= 0) continue;

    const rawTokens = stackPart.split(";").filter((s) => s.trim().length > 0);
    const frames = [];
    let skippedIdle = false;

    for (const token of rawTokens) {
      const f = parseFoldedFrameToken(token, options);
      if (isIgnoredFrame(f.name, includeIdle)) {
        if (f.name === "(idle)" && !includeIdle) {
          skippedIdle = true;
          break;
        }
        continue;
      }
      frames.push(f);
    }

    if (!skippedIdle && frames.length > 0) {
      addStack(profile, frames, weight);
      parsedLines++;
    }
  }

  profile.metadata.parsedLines = parsedLines;
  return finalizeProfile(profile);
}

/**
 * Convert a Speedscope unit into a multiplier to milliseconds (or raw unit).
 */
function speedscopeUnitConversion(unit) {
  switch (unit) {
    case "nanoseconds":
      return { unit: "ms", factor: 1e-6 };
    case "microseconds":
      return { unit: "ms", factor: 1e-3 };
    case "milliseconds":
      return { unit: "ms", factor: 1 };
    case "seconds":
      return { unit: "ms", factor: 1000 };
    case "bytes":
      return { unit: "bytes", factor: 1 };
    default:
      return { unit: "samples", factor: 1 };
  }
}

/**
 * Parse a Speedscope JSON file (supports both "sampled" and "evented" profiles).
 *
 * @param {Record<string, any>} data
 * @param {{ name?: string, profileIndex?: number, profileName?: string, includeIdle?: boolean, keepFullPaths?: boolean, includeLineInKey?: boolean }} [options]
 */
export function parseSpeedscope(data, options = {}) {
  if (!data || !data.shared || !Array.isArray(data.shared.frames) || !Array.isArray(data.profiles)) {
    throw new Error("Invalid Speedscope JSON: missing 'shared.frames' or 'profiles'.");
  }
  if (data.profiles.length === 0) {
    throw new Error("Invalid Speedscope JSON: 'profiles' array is empty.");
  }

  let selected = data.profiles[0];
  if (options.profileName) {
    const found = data.profiles.find((p) => p.name === options.profileName);
    if (!found) {
      throw new Error(`Speedscope profile "${options.profileName}" not found.`);
    }
    selected = found;
  } else if (Number.isInteger(options.profileIndex)) {
    if (options.profileIndex < 0 || options.profileIndex >= data.profiles.length) {
      throw new Error(`Speedscope profileIndex ${options.profileIndex} out of range (0..${data.profiles.length - 1}).`);
    }
    selected = data.profiles[options.profileIndex];
  }

  const includeIdle = Boolean(options.includeIdle);
  const conv = speedscopeUnitConversion(selected.unit);
  const sharedFrames = data.shared.frames.map((f) =>
    normalizeFrame(
      {
        name: f.name || "(anonymous)",
        file: f.file || "",
        line: Number.isFinite(f.line) ? f.line : 0,
        col: Number.isFinite(f.col) ? f.col : 0,
      },
      options,
    ),
  );

  const durationMs =
    conv.unit === "ms" && Number.isFinite(selected.startValue) && Number.isFinite(selected.endValue)
      ? Math.max(0, (selected.endValue - selected.startValue) * conv.factor)
      : 0;

  const profile = createProfileTree({
    format: selected.type === "evented" ? "speedscope-evented" : "speedscope-sampled",
    name: options.name || selected.name || data.name || "speedscope",
    unit: conv.unit,
    durationMs,
    metadata: {
      speedscopeType: selected.type,
      profileCount: data.profiles.length,
      selectedProfile: selected.name || "",
    },
  });

  if (selected.type === "sampled") {
    const samples = Array.isArray(selected.samples) ? selected.samples : [];
    const weights = Array.isArray(selected.weights) ? selected.weights : [];

    for (let i = 0; i < samples.length; i++) {
      const indices = samples[i];
      const rawWeight = weights.length > i ? weights[i] : 1;
      const weight = rawWeight * conv.factor;
      if (!Array.isArray(indices) || !Number.isFinite(weight) || weight <= 0) continue;

      const frames = [];
      let skippedIdle = false;
      for (const idx of indices) {
        const f = sharedFrames[idx];
        if (!f) continue;
        if (isIgnoredFrame(f.name, includeIdle)) {
          if (f.name === "(idle)" && !includeIdle) {
            skippedIdle = true;
            break;
          }
          continue;
        }
        frames.push(f);
      }

      if (!skippedIdle && frames.length > 0) {
        addStack(profile, frames, weight);
      }
    }
  } else if (selected.type === "evented") {
    const events = Array.isArray(selected.events) ? selected.events : [];
    const openStack = [];
    let lastAt = events.length > 0 && Number.isFinite(events[0].at) ? events[0].at : 0;

    for (const ev of events) {
      if (!ev || !Number.isFinite(ev.at)) continue;
      const delta = (ev.at - lastAt) * conv.factor;
      if (delta > 0 && openStack.length > 0) {
        const frames = openStack.filter((f) => !isIgnoredFrame(f.name, includeIdle));
        if (frames.length > 0) {
          addStack(profile, frames, delta);
        }
      }
      lastAt = ev.at;

      if (ev.type === "O") {
        const f = sharedFrames[ev.frame];
        if (f) openStack.push(f);
      } else if (ev.type === "C") {
        if (openStack.length > 0) {
          // Pop matching frame from top (or top frame if exact match).
          const target = sharedFrames[ev.frame];
          if (target && openStack[openStack.length - 1].key === target.key) {
            openStack.pop();
          } else {
            openStack.pop();
          }
        }
      }
    }
  } else {
    throw new Error(`Unsupported Speedscope profile type: "${selected.type}". Expected "sampled" or "evented".`);
  }

  return finalizeProfile(profile);
}

/**
 * Auto-detect and parse any supported profile from raw string or parsed JSON object.
 *
 * @param {string | Record<string, any>} input
 * @param {{ name?: string, format?: string, profileIndex?: number, profileName?: string, includeIdle?: boolean, keepFullPaths?: boolean, includeLineInKey?: boolean }} [options]
 */
export function parseProfile(input, options = {}) {
  if (typeof input === "object" && input !== null) {
    if (Array.isArray(input.nodes)) {
      return parseV8CpuProfile(input, options);
    }
    if (input.shared && Array.isArray(input.profiles)) {
      return parseSpeedscope(input, options);
    }
    throw new Error("Unsupported profile object: expected V8 .cpuprofile or Speedscope JSON.");
  }

  if (typeof input !== "string") {
    throw new Error("parseProfile expects a string or JSON object.");
  }

  const fmt = options.format || detectFormat(input, options.name);
  if (fmt === "v8-cpuprofile") {
    return parseV8CpuProfile(JSON.parse(input), options);
  }
  if (fmt === "speedscope") {
    return parseSpeedscope(JSON.parse(input), options);
  }
  if (fmt === "folded") {
    return parseFoldedStacks(input, options);
  }

  throw new Error(`Unsupported profile format: "${fmt}"`);
}

/**
 * Read and parse a profile file from disk.
 *
 * @param {string} filePath
 * @param {Record<string, any>} [options]
 */
export async function parseProfileFile(filePath, options = {}) {
  const raw = await readFile(filePath, "utf8");
  return parseProfile(raw, {
    name: options.name || basename(filePath),
    ...options,
  });
}
