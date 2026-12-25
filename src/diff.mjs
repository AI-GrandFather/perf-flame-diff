/**
 * Differential profiling engine and CI regression budget evaluator.
 * Compares baseline vs candidate ProfileTrees using both raw deltas and
 * normalized percentage-of-total share deltas so profiles with different
 * sample counts or capture durations remain directly comparable.
 */

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function safePctChange(base, cand) {
  if (base <= 0) {
    return cand > 0 ? null : 0;
  }
  return ((cand - base) / base) * 100;
}

/**
 * Build a Brendan Gregg differential flamegraph tree rooted at candidate's call tree
 * with matched baseline metrics at every node.
 */
function buildDiffTree(baseNode, candNode, baseTotal, candTotal, options) {
  const bTotal = baseNode ? baseNode.totalValue : 0;
  const bSelf = baseNode ? baseNode.selfValue : 0;
  const cTotal = candNode.totalValue;
  const cSelf = candNode.selfValue;

  const baseTotalShare = baseTotal > 0 ? (bTotal / baseTotal) * 100 : 0;
  const candTotalShare = candTotal > 0 ? (cTotal / candTotal) * 100 : 0;
  const baseSelfShare = baseTotal > 0 ? (bSelf / baseTotal) * 100 : 0;
  const candSelfShare = candTotal > 0 ? (cSelf / candTotal) * 100 : 0;

  const deltaTotal = cTotal - bTotal;
  const deltaSelf = cSelf - bSelf;
  const deltaTotalShare = candTotalShare - baseTotalShare;
  const deltaSelfShare = candSelfShare - baseSelfShare;

  const saturationPp = options.colorSaturationPp || 8;
  const noiseSharePp = options.noiseSharePp ?? 0.25;

  let status = "unchanged";
  if (bTotal === 0 && cTotal > 0) {
    status = "new";
  } else if (deltaTotalShare >= noiseSharePp) {
    status = "regressed";
  } else if (deltaTotalShare <= -noiseSharePp) {
    status = "improved";
  }

  // Normalized differential score in [-1, 1]: positive = red (slower), negative = blue (faster).
  const normalizedColorScore =
    status === "new"
      ? clamp(0.45 + candTotalShare / (saturationPp * 1.5), 0.45, 1)
      : clamp(deltaTotalShare / saturationPp, -1, 1);

  // Raw differential score in [-1, 1] based on relative raw time change.
  let rawColorScore = 0;
  if (bTotal === 0 && cTotal > 0) {
    rawColorScore = 0.85;
  } else if (bTotal > 0) {
    rawColorScore = clamp((cTotal - bTotal) / bTotal, -1, 1);
  }

  const children = [];
  const childEntries = Array.from(candNode.children.values()).sort((a, b) =>
    a.key.localeCompare(b.key),
  );

  for (const candChild of childEntries) {
    const baseChild = baseNode ? baseNode.children.get(candChild.key) || null : null;
    children.push(
      buildDiffTree(baseChild, candChild, baseTotal, candTotal, options),
    );
  }

  return {
    id: candNode.id,
    key: candNode.key,
    name: candNode.name,
    file: candNode.file,
    line: candNode.line,
    depth: candNode.depth,
    baseSelf: bSelf,
    candSelf: cSelf,
    baseTotal: bTotal,
    candTotal: cTotal,
    baseSelfShare,
    candSelfShare,
    baseTotalShare,
    candTotalShare,
    deltaSelf,
    deltaTotal,
    deltaSelfPct: safePctChange(bSelf, cSelf),
    deltaTotalPct: safePctChange(bTotal, cTotal),
    deltaSelfShare,
    deltaTotalShare,
    normalizedColorScore,
    rawColorScore,
    status,
    children,
  };
}

/**
 * Compute a complete differential analysis between baseline and candidate profiles.
 *
 * @param {import("./model.mjs").createProfileTree extends (...args: any) => infer R ? R : any} baseline
 * @param {import("./model.mjs").createProfileTree extends (...args: any) => infer R ? R : any} candidate
 * @param {{ minMs?: number, top?: number, noiseSharePp?: number, colorSaturationPp?: number }} [options]
 */
export function diffProfiles(baseline, candidate, options = {}) {
  const minMs = Number.isFinite(options.minMs) && options.minMs > 0 ? options.minMs : 0;
  const top = Number.isFinite(options.top) && options.top > 0 ? options.top : 15;
  const noiseSharePp = Number.isFinite(options.noiseSharePp) ? options.noiseSharePp : 0.25;

  const baseTotal = baseline.totalValue;
  const candTotal = candidate.totalValue;
  const totalDelta = candTotal - baseTotal;
  const totalDeltaPct = safePctChange(baseTotal, candTotal);
  const sameUnit = baseline.unit === candidate.unit;
  const unit = sameUnit ? candidate.unit : `${baseline.unit}/${candidate.unit}`;

  // Per-function differential table.
  const allFnKeys = new Set([
    ...baseline.functions.keys(),
    ...candidate.functions.keys(),
  ]);

  const functions = [];
  for (const key of allFnKeys) {
    const b = baseline.functions.get(key);
    const c = candidate.functions.get(key);

    const bSelf = b ? b.selfValue : 0;
    const cSelf = c ? c.selfValue : 0;
    const bTot = b ? b.totalValue : 0;
    const cTot = c ? c.totalValue : 0;

    const baseSelfShare = baseTotal > 0 ? (bSelf / baseTotal) * 100 : 0;
    const candSelfShare = candTotal > 0 ? (cSelf / candTotal) * 100 : 0;
    const baseTotalShare = baseTotal > 0 ? (bTot / baseTotal) * 100 : 0;
    const candTotalShare = candTotal > 0 ? (cTot / candTotal) * 100 : 0;

    const deltaSelf = cSelf - bSelf;
    const deltaTotal = cTot - bTot;
    const deltaSelfShare = candSelfShare - baseSelfShare;
    const deltaTotalShare = candTotalShare - baseTotalShare;

    const normalizedBaseSelf = (baseSelfShare / 100) * candTotal;
    const normalizedBaseTotal = (baseTotalShare / 100) * candTotal;
    const normalizedDeltaSelf = cSelf - normalizedBaseSelf;
    const normalizedDeltaTotal = cTot - normalizedBaseTotal;

    let status = "unchanged";
    if (!b && c) {
      status = "new";
    } else if (b && !c) {
      status = "removed";
    } else if (deltaTotalShare >= noiseSharePp) {
      status = "regressed";
    } else if (deltaTotalShare <= -noiseSharePp) {
      status = "improved";
    }

    const meta = c || b;
    functions.push({
      key,
      name: meta.name,
      file: meta.file,
      line: meta.line,
      baseSelf: bSelf,
      candSelf: cSelf,
      deltaSelf,
      deltaSelfPct: safePctChange(bSelf, cSelf),
      baseSelfShare,
      candSelfShare,
      deltaSelfShare,
      normalizedDeltaSelf,
      baseTotal: bTot,
      candTotal: cTot,
      deltaTotal,
      deltaTotalPct: safePctChange(bTot, cTot),
      baseTotalShare,
      candTotalShare,
      deltaTotalShare,
      normalizedDeltaTotal,
      status,
    });
  }

  const eligibleFns = functions.filter(
    (f) => Math.max(f.baseTotal, f.candTotal) >= minMs,
  );

  const regressions = eligibleFns
    .filter((f) => (f.status === "regressed" || f.status === "new") && f.deltaTotalShare > 0)
    .sort((a, b) => b.deltaTotalShare - a.deltaTotalShare || b.deltaTotal - a.deltaTotal)
    .slice(0, top);

  const improvements = eligibleFns
    .filter((f) => (f.status === "improved" || f.status === "removed") && f.deltaTotalShare < 0)
    .sort((a, b) => a.deltaTotalShare - b.deltaTotalShare || a.deltaTotal - b.deltaTotal)
    .slice(0, top);

  const newFunctions = eligibleFns
    .filter((f) => f.status === "new")
    .sort((a, b) => b.candTotalShare - a.candTotalShare || b.candTotal - a.candTotal)
    .slice(0, top);

  const removedFunctions = eligibleFns
    .filter((f) => f.status === "removed")
    .sort((a, b) => b.baseTotalShare - a.baseTotalShare || b.baseTotal - a.baseTotal)
    .slice(0, top);

  // Per-call-stack path differential table.
  const allStackKeys = new Set([
    ...baseline.stacks.keys(),
    ...candidate.stacks.keys(),
  ]);

  const stackDiffs = [];
  for (const stack of allStackKeys) {
    const bVal = baseline.stacks.get(stack) || 0;
    const cVal = candidate.stacks.get(stack) || 0;
    if (Math.max(bVal, cVal) < minMs) continue;

    const baseShare = baseTotal > 0 ? (bVal / baseTotal) * 100 : 0;
    const candShare = candTotal > 0 ? (cVal / candTotal) * 100 : 0;
    const deltaShare = candShare - baseShare;
    const deltaValue = cVal - bVal;

    stackDiffs.push({
      stack,
      baseValue: bVal,
      candValue: cVal,
      deltaValue,
      deltaPct: safePctChange(bVal, cVal),
      baseShare,
      candShare,
      deltaShare,
      status: bVal === 0 ? "new" : cVal === 0 ? "removed" : deltaShare >= noiseSharePp ? "regressed" : deltaShare <= -noiseSharePp ? "improved" : "unchanged",
    });
  }

  const topStackRegressions = stackDiffs
    .filter((s) => s.deltaShare > 0)
    .sort((a, b) => b.deltaShare - a.deltaShare || b.deltaValue - a.deltaValue)
    .slice(0, top);

  const topStackImprovements = stackDiffs
    .filter((s) => s.deltaShare < 0)
    .sort((a, b) => a.deltaShare - b.deltaShare || a.deltaValue - b.deltaValue)
    .slice(0, top);

  const diffTree = buildDiffTree(
    baseline.root,
    candidate.root,
    baseTotal,
    candTotal,
    {
      noiseSharePp,
      colorSaturationPp: options.colorSaturationPp || 8,
    },
  );

  return {
    summary: {
      baselineName: baseline.name,
      candidateName: candidate.name,
      baselineFormat: baseline.format,
      candidateFormat: candidate.format,
      unit,
      sameUnit,
      baselineTotal: baseTotal,
      candidateTotal: candTotal,
      totalDelta,
      totalDeltaPct,
      baselineSamples: baseline.sampleCount,
      candidateSamples: candidate.sampleCount,
      baselineFunctions: baseline.functions.size,
      candidateFunctions: candidate.functions.size,
      regressedCount: functions.filter((f) => f.status === "regressed").length,
      improvedCount: functions.filter((f) => f.status === "improved").length,
      newCount: functions.filter((f) => f.status === "new").length,
      removedCount: functions.filter((f) => f.status === "removed").length,
      maxDepth: candidate.maxDepth,
    },
    functions,
    regressions,
    improvements,
    newFunctions,
    removedFunctions,
    topStackRegressions,
    topStackImprovements,
    diffTree,
  };
}

/**
 * Evaluate CI performance regression budget rules against a computed diff.
 *
 * @param {ReturnType<typeof diffProfiles>} diff
 * @param {{ failOnTotalPct?: number | null, failOnFuncPct?: number | null, minMs?: number }} [thresholds]
 */
export function evaluateBudget(diff, thresholds = {}) {
  const failOnTotalPct = Number.isFinite(thresholds.failOnTotalPct)
    ? thresholds.failOnTotalPct
    : null;
  const failOnFuncPct = Number.isFinite(thresholds.failOnFuncPct)
    ? thresholds.failOnFuncPct
    : null;
  const minMs = Number.isFinite(thresholds.minMs) && thresholds.minMs > 0 ? thresholds.minMs : 0;

  const violations = [];

  if (failOnTotalPct !== null && diff.summary.totalDeltaPct !== null) {
    if (diff.summary.totalDeltaPct >= failOnTotalPct) {
      violations.push({
        kind: "total",
        target: "total profile time",
        actual: diff.summary.totalDeltaPct,
        limit: failOnTotalPct,
        message: `Total profile regression +${diff.summary.totalDeltaPct.toFixed(2)}% exceeds budget of +${failOnTotalPct}%`,
      });
    }
  }

  if (failOnFuncPct !== null) {
    for (const fn of diff.functions) {
      if (fn.candTotal < minMs) continue;
      if (fn.deltaTotalShare >= failOnFuncPct) {
        violations.push({
          kind: "function",
          target: fn.key,
          actual: fn.deltaTotalShare,
          limit: failOnFuncPct,
          message: `Function "${fn.key}" share grew by +${fn.deltaTotalShare.toFixed(2)}pp (candidate ${fn.candTotal.toFixed(2)} ${diff.summary.unit}), exceeding budget of +${failOnFuncPct}pp`,
        });
      }
    }
  }

  return {
    passed: violations.length === 0,
    thresholds: {
      failOnTotalPct,
      failOnFuncPct,
      minMs,
    },
    violations,
  };
}
