/**
 * Zero-dependency unified diff generator and printer for `trellis update --diff`.
 */

import fs from "node:fs";
import chalk from "chalk";

export type DiffOp =
  | { kind: "equal"; line: string }
  | { kind: "delete"; line: string }
  | { kind: "insert"; line: string };

export interface DiffFileTarget {
  path: string;
  relativePath: string;
  newContent: string;
}

/**
 * Compute a compact unified diff between `oldText` and `newText`.
 *
 * Uses common prefix/suffix trimming + LCS DP so typical config/skill files diff in <2ms
 * with zero external dependencies, and falls back gracefully on huge dissimilar files.
 *
 * @internal Exported for testing only
 */
export function formatUnifiedDiff(
  relativePath: string,
  oldText: string,
  newText: string,
  options?: { contextLines?: number; maxDiffLines?: number },
): string {
  const contextLines = options?.contextLines ?? 3;
  const maxDiffLines = options?.maxDiffLines ?? 160;
  const oldLines = oldText.replace(/\r\n/g, "\n").split("\n");
  const newLines = newText.replace(/\r\n/g, "\n").split("\n");

  // Trim identical prefix & suffix to keep DP matrix tiny.
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++;
  }

  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (
    oldEnd > prefix &&
    newEnd > prefix &&
    oldLines[oldEnd - 1] === newLines[newEnd - 1]
  ) {
    oldEnd--;
    newEnd--;
  }

  if (prefix === oldEnd && prefix === newEnd) {
    return "";
  }

  const midOld = oldLines.slice(prefix, oldEnd);
  const midNew = newLines.slice(prefix, newEnd);
  const ops: DiffOp[] = [];

  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: "equal", line: oldLines[i] });
  }

  const MAX_DP_CELLS = 2_000_000;
  if (midOld.length * midNew.length <= MAX_DP_CELLS) {
    const m = midOld.length;
    const n = midNew.length;
    const stride = n + 1;
    const dp = new Uint32Array((m + 1) * stride);

    for (let i = m - 1; i >= 0; i--) {
      const rowOffset = i * stride;
      const nextRowOffset = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        ops.push({ kind: "equal", line: midOld[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
        ops.push({ kind: "delete", line: midOld[i] });
        i++;
      } else {
        ops.push({ kind: "insert", line: midNew[j] });
        j++;
      }
    }
    while (i < m) {
      ops.push({ kind: "delete", line: midOld[i] });
      i++;
    }
    while (j < n) {
      ops.push({ kind: "insert", line: midNew[j] });
      j++;
    }
  } else {
    for (const line of midOld) {
      ops.push({ kind: "delete", line });
    }
    for (const line of midNew) {
      ops.push({ kind: "insert", line });
    }
  }

  for (let i = oldEnd; i < oldLines.length; i++) {
    ops.push({ kind: "equal", line: oldLines[i] });
  }

  // Group non-equal indices into hunks padded by `contextLines`.
  const changeIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].kind !== "equal") {
      changeIndices.push(idx);
    }
  }
  if (changeIndices.length === 0) return "";

  const ranges: { start: number; end: number }[] = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const out: string[] = [
    `--- ${relativePath} (current)`,
    `+++ ${relativePath} (new template)`,
  ];

  // Track 1-based line numbers across ops.
  const oldLineAt: number[] = new Array<number>(ops.length);
  const newLineAt: number[] = new Array<number>(ops.length);
  let oldCursor = 1;
  let newCursor = 1;
  for (let idx = 0; idx < ops.length; idx++) {
    oldLineAt[idx] = oldCursor;
    newLineAt[idx] = newCursor;
    if (ops[idx].kind === "equal") {
      oldCursor++;
      newCursor++;
    } else if (ops[idx].kind === "delete") {
      oldCursor++;
    } else {
      newCursor++;
    }
  }

  for (const range of ranges) {
    let oldCount = 0;
    let newCount = 0;
    for (let idx = range.start; idx <= range.end; idx++) {
      const k = ops[idx].kind;
      if (k === "equal" || k === "delete") oldCount++;
      if (k === "equal" || k === "insert") newCount++;
    }
    const oldStart =
      oldCount === 0
        ? Math.max(0, oldLineAt[range.start] - 1)
        : oldLineAt[range.start];
    const newStart =
      newCount === 0
        ? Math.max(0, newLineAt[range.start] - 1)
        : newLineAt[range.start];
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);

    for (let idx = range.start; idx <= range.end; idx++) {
      const op = ops[idx];
      if (op.kind === "equal") {
        out.push(` ${op.line}`);
      } else if (op.kind === "delete") {
        out.push(`-${op.line}`);
      } else {
        out.push(`+${op.line}`);
      }
    }
  }

  if (maxDiffLines > 0 && out.length > maxDiffLines) {
    const remaining = out.length - maxDiffLines;
    return [
      ...out.slice(0, maxDiffLines),
      `... (${remaining} more diff line(s) truncated; compare with --create-new for full view)`,
    ].join("\n");
  }

  return out.join("\n");
}

/**
 * Print a colored unified diff between the current file on disk and its new template.
 */
export function printFileDiff(file: DiffFileTarget, maxDiffLines = 160): void {
  if (!fs.existsSync(file.path)) {
    console.log(chalk.gray(`  (current file missing: ${file.relativePath})`));
    return;
  }
  const existing = fs.readFileSync(file.path, "utf-8");
  const diffText = formatUnifiedDiff(
    file.relativePath,
    existing,
    file.newContent,
    {
      maxDiffLines,
    },
  );
  if (!diffText) {
    console.log(chalk.gray(`  (no textual diff for ${file.relativePath})`));
    return;
  }
  for (const line of diffText.split("\n")) {
    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      console.log(chalk.bold(line));
    } else if (line.startsWith("@@ ")) {
      console.log(chalk.cyan(line));
    } else if (line.startsWith("+")) {
      console.log(chalk.green(line));
    } else if (line.startsWith("-")) {
      console.log(chalk.red(line));
    } else {
      console.log(chalk.gray(line));
    }
  }
}
