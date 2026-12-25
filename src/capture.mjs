import { spawn } from "node:child_process";
import { mkdtemp, readdir, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseProfileFile } from "./parsers.mjs";

/**
 * Run a Node.js command with V8 --cpu-prof enabled, capture the generated .cpuprofile,
 * optionally copy it to outPath, and return the parsed ProfileTree.
 *
 * @param {string[]} nodeArgs - Arguments passed to `node` (e.g. ["script.mjs", "--iter", "100"])
 * @param {{ outPath?: string, cwd?: string, intervalUs?: number, includeIdle?: boolean, quiet?: boolean }} [options]
 */
export async function captureNodeProfile(nodeArgs, options = {}) {
  if (!Array.isArray(nodeArgs) || nodeArgs.length === 0) {
    throw new Error("captureNodeProfile requires at least one argument (e.g. a script path or -e code).");
  }

  const workDir = await mkdtemp(join(tmpdir(), "perf-flame-diff-"));
  const profName = `capture-${Date.now()}.cpuprofile`;

  // If the caller passed "node" as the first token, strip it so we invoke process.execPath cleanly.
  const cleanedArgs = nodeArgs[0] === "node" ? nodeArgs.slice(1) : nodeArgs;
  const profFlags = [
    "--cpu-prof",
    `--cpu-prof-dir=${workDir}`,
    `--cpu-prof-name=${profName}`,
  ];
  if (Number.isFinite(options.intervalUs) && options.intervalUs > 0) {
    profFlags.push(`--cpu-prof-interval=${Math.trunc(options.intervalUs)}`);
  }

  const fullArgs = [...profFlags, ...cleanedArgs];

  try {
    const childResult = await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, fullArgs, {
        cwd: options.cwd || process.cwd(),
        stdio: options.quiet ? ["ignore", "pipe", "pipe"] : "inherit",
        env: process.env,
      });

      let stdout = "";
      let stderr = "";
      if (options.quiet) {
        child.stdout?.on("data", (d) => {
          stdout += d.toString();
        });
        child.stderr?.on("data", (d) => {
          stderr += d.toString();
        });
      }

      child.on("error", rejectPromise);
      child.on("close", (code, signal) => {
        resolvePromise({ code: code ?? 1, signal, stdout, stderr });
      });
    });

    const files = (await readdir(workDir)).filter((f) => f.endsWith(".cpuprofile"));
    if (files.length === 0) {
      throw new Error(
        `No .cpuprofile was generated (exit code ${childResult.code}). Ensure the command runs Node.js long enough to emit a profile.`,
      );
    }

    const capturedTmpPath = join(workDir, files[0]);
    let savedPath = capturedTmpPath;

    if (options.outPath) {
      savedPath = resolve(options.outPath);
      await copyFile(capturedTmpPath, savedPath);
    }

    const profile = await parseProfileFile(capturedTmpPath, {
      name: options.outPath ? options.outPath : profName,
      includeIdle: Boolean(options.includeIdle),
    });

    return {
      exitCode: childResult.code,
      signal: childResult.signal,
      stdout: childResult.stdout,
      stderr: childResult.stderr,
      profilePath: options.outPath ? savedPath : null,
      profile,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
