/**
 * `trellis channel list` — table summary of all channels in `~/.trellis/channels/`.
 *
 * Columns: name, created (ts), workers (alive/total), last activity, task.
 * Sorted by most recent activity first.
 */

import fs from "node:fs";
import path from "node:path";

import chalk from "chalk";

import {
  pidAlive,
  summarizeChannelHeadTail,
} from "@mindfoldhq/trellis-core/channel";

import {
  channelDir,
  currentProjectKey,
  isSafeName,
  listProjects,
  migrateLegacyChannels,
  projectDir,
} from "./store/paths.js";
import { GLOBAL_PROJECT_KEY, parseChannelScope } from "./store/schema.js";

interface ChannelSummary {
  name: string;
  /** Project bucket the channel lives in. Useful when `--all-projects`
   *  surfaces channels from multiple buckets. */
  project: string;
  createdAt?: string;
  task?: string;
  workersAlive: number;
  workersTotal: number;
  lastEventTs?: string;
  lastEventKind?: string;
  totalEvents: number;
  ephemeral: boolean;
  type: string;
  description?: string;
}

export interface ListOptions {
  json?: boolean;
  project?: string;
  /** Include ephemeral channels in the output (default: hide them). */
  all?: boolean;
  /** Scan every project bucket, not just the current cwd's. */
  allProjects?: boolean;
  scope?: string;
}

export async function channelList(opts: ListOptions = {}): Promise<void> {
  // Move any pre-bucket flat channels into `_legacy/` before listing,
  // so the new layout is the authoritative view.
  migrateLegacyChannels();

  const scope = parseChannelScope(opts.scope);
  const projects =
    scope === "global"
      ? [GLOBAL_PROJECT_KEY]
      : opts.allProjects
        ? listProjects()
        : [currentProjectKey()];

  const targets: { name: string; project: string }[] = [];
  for (const project of projects) {
    const dir = projectDir(project);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || !entry.isDirectory()) continue;
      if (!isSafeName(entry.name)) continue;
      targets.push({ name: entry.name, project });
    }
  }
  const SUMMARY_CONCURRENCY = 16;
  const rawSummaries: (ChannelSummary | null)[] = new Array(targets.length);
  let nextIdx = 0;
  const workerCount = Math.min(SUMMARY_CONCURRENCY, targets.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < targets.length) {
        const idx = nextIdx++;
        const target = targets[idx];
        rawSummaries[idx] = await summarize(target.name, target.project);
      }
    }),
  );
  const summaries = rawSummaries.filter(
    (s): s is ChannelSummary => s !== null,
  );

  // Filter by project (matches task substring for now)
  const projectFilter = opts.project;
  let filtered = projectFilter
    ? summaries.filter((s) => s.task?.includes(projectFilter))
    : summaries;
  // Hide ephemeral channels unless --all (keeps the default `list`
  // uncluttered after lots of one-shot CR / brainstorm sessions).
  const ephemeralHidden = opts.all
    ? 0
    : filtered.filter((s) => s.ephemeral).length;
  if (!opts.all) {
    filtered = filtered.filter((s) => !s.ephemeral);
  }

  // Sort by last activity desc; channels without activity bubble to bottom
  filtered.sort((a, b) => {
    const ta = a.lastEventTs ?? "";
    const tb = b.lastEventTs ?? "";
    return tb.localeCompare(ta);
  });

  if (opts.json) {
    console.log(JSON.stringify(filtered, null, 2));
    return;
  }

  if (filtered.length === 0) {
    console.log("(no channels match)");
    if (ephemeralHidden > 0) {
      console.log(
        `(${ephemeralHidden} ephemeral channel${ephemeralHidden === 1 ? "" : "s"} hidden — use --all to show)`,
      );
    }
    return;
  }

  printTable(filtered);
  if (ephemeralHidden > 0) {
    console.log(
      `\n(${ephemeralHidden} ephemeral channel${ephemeralHidden === 1 ? "" : "s"} hidden — use --all to show)`,
    );
  }
}

async function summarize(
  name: string,
  project: string,
): Promise<ChannelSummary | null> {
  const summary = await summarizeChannelHeadTail({
    channel: name,
    projectKey: project,
  });
  if (!summary) return null;

  // Worker counts: scan *.pid files in dir, probe each pid.
  let workersAlive = 0;
  let workersTotal = 0;
  const dir = channelDir(name, project);
  try {
    const entries = await fs.promises.readdir(dir);
    const pidFiles = entries.filter((e) => e.endsWith(".pid"));
    workersTotal = pidFiles.length;
    if (pidFiles.length > 0) {
      const contents = await Promise.all(
        pidFiles.map((e) =>
          fs.promises.readFile(path.join(dir, e), "utf-8").catch(() => ""),
        ),
      );
      for (const raw of contents) {
        const pid = Number(raw.trim());
        if (pid && pidAlive(pid)) workersAlive++;
      }
    }
  } catch {
    // ignore
  }

  return {
    name: summary.name,
    project: summary.project,
    createdAt: summary.createdAt,
    task: summary.task,
    type: summary.type,
    description: summary.title ?? summary.description,
    workersAlive,
    workersTotal,
    lastEventTs: summary.lastEventTs,
    lastEventKind: summary.lastEventKind,
    totalEvents: summary.totalEvents,
    ephemeral: summary.ephemeral,
  };
}

function printTable(rows: ChannelSummary[]): void {
  const cols = [
    { key: "name", label: "NAME", width: 24 },
    { key: "workers", label: "WORKERS", width: 9 },
    { key: "events", label: "EVENTS", width: 7 },
    { key: "last", label: "LAST", width: 19 },
    { key: "kind", label: "KIND", width: 9 },
    { key: "type", label: "TYPE", width: 7 },
    { key: "task", label: "TASK", width: 0 }, // last column, no truncate
  ];

  // Header
  console.log(
    chalk.bold(
      cols.map((c) => (c.width ? c.label.padEnd(c.width) : c.label)).join("  "),
    ),
  );

  // Rows
  for (const r of rows) {
    const displayName = r.ephemeral ? `${r.name} *` : r.name;
    const name = trunc(displayName, cols[0].width);
    const workers =
      r.workersAlive > 0
        ? chalk.green(`${r.workersAlive}/${r.workersTotal}`)
        : r.workersTotal > 0
          ? chalk.gray(`0/${r.workersTotal}`)
          : chalk.gray("-");
    const events = String(r.totalEvents);
    const last = r.lastEventTs
      ? r.lastEventTs.slice(0, 19).replace("T", " ")
      : "-";
    const kind = colorKind(r.lastEventKind);
    const task = r.task ?? r.description ?? "-";

    console.log(
      [
        name.padEnd(cols[0].width),
        // workers cell needs visible-width padding (chalk adds ANSI bytes)
        padVisible(workers, cols[1].width),
        events.padEnd(cols[2].width),
        last.padEnd(cols[3].width),
        padVisible(kind, cols[4].width),
        r.type.padEnd(cols[5].width),
        task,
      ].join("  "),
    );
  }
}

function trunc(s: string, w: number): string {
  if (s.length <= w) return s;
  return s.slice(0, w - 1) + "…";
}

/** Pad a string accounting for ANSI escape codes which take 0 visible width. */
function padVisible(s: string, w: number): string {
  // eslint-disable-next-line no-control-regex
  const visible = s.replace(/\x1b\[[0-9;]*m/g, "");
  const pad = Math.max(0, w - visible.length);
  return s + " ".repeat(pad);
}

function colorKind(k: string | undefined): string {
  if (!k) return chalk.gray("-");
  switch (k) {
    case "done":
      return chalk.green(k);
    case "error":
    case "killed":
      return chalk.red(k);
    case "spawned":
      return chalk.cyan(k);
    case "message":
      return chalk.yellow(k);
    case "progress":
      return chalk.gray(k);
    default:
      return k;
  }
}
