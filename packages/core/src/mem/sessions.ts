/**
 * Session orchestration: source fan-out, platform dispatch, sub-agent child
 * merging, session lookup, phase slicing, and the public `listMemSessions`,
 * `searchMemSessions`, and `extractMemDialogue` entry points.
 */

import * as path from "node:path";

import { fileMayContainAllTokens } from "./internal/jsonl.js";
import {
  createPreparedStoreScope,
  type MemPreparedStoreScope,
} from "./internal/sqlite-adapter.js";
import { MEM_PLATFORMS } from "./platforms.js";
import { buildBrainstormWindows } from "./phase.js";
import { relevanceScore, searchInDialogue } from "./search.js";
import {
  MEM_SOURCE_KINDS,
  type DialogueTurn,
  type ExtractMemDialogueOptions,
  type ListMemSessionsOptions,
  type MemDialogueGroup,
  type MemExtractResult,
  type MemFilter,
  type MemPhase,
  type MemSearchMatch,
  type MemSearchResult,
  type MemSessionInfo,
  type MemSourceKind,
  type MemWarning,
  type SearchHit,
  type SearchMemSessionsOptions,
  type TaskPyEvent,
} from "./types.js";

/** Internal wide limit — `limit` only caps display; search recall and session
 * lookup must scan everything. */
export const WIDE_LIMIT = 1_000_000;

/** Thrown by `readMemContext` / `extractMemDialogue` when the requested
 * session id cannot be resolved. */
export class MemSessionNotFoundError extends Error {
  readonly sessionId: string;
  readonly warnings: MemWarning[];
  constructor(sessionId: string, warnings: MemWarning[] = []) {
    super(`mem session not found: ${sessionId}`);
    this.name = "MemSessionNotFoundError";
    this.sessionId = sessionId;
    this.warnings = warnings;
  }
}

/** Fill platform / limit defaults so internal helpers see a complete filter. */
export function resolveFilter(filter?: MemFilter): MemFilter {
  return {
    platform: filter?.platform ?? "all",
    since: filter?.since,
    until: filter?.until,
    cwd: filter?.cwd,
    limit: filter?.limit ?? 50,
  };
}

function inPlatformScope(f: MemFilter, kind: MemSourceKind): boolean {
  return f.platform === "all" || f.platform === kind;
}

/** Fan out to every in-scope platform, merge by recency, cap at `f.limit`. */
export function listAll(
  f: MemFilter,
  warnings: MemWarning[] = [],
): MemSessionInfo[] {
  const all: MemSessionInfo[] = [];
  for (const kind of MEM_SOURCE_KINDS) {
    if (!inPlatformScope(f, kind)) continue;
    all.push(...MEM_PLATFORMS[kind].list(f, warnings));
  }
  all.sort((a, b) =>
    (b.updated ?? b.created ?? "").localeCompare(a.updated ?? a.created ?? ""),
  );
  return all.slice(0, f.limit);
}

function extractDialogue(
  s: MemSessionInfo,
  warnings: MemWarning[] = [],
  scope?: MemPreparedStoreScope,
): DialogueTurn[] {
  return MEM_PLATFORMS[s.platform].extract(s, warnings, scope);
}

function searchSession(
  s: MemSessionInfo,
  kw: string,
  warnings: MemWarning[] = [],
  scope?: MemPreparedStoreScope,
): SearchHit {
  return MEM_PLATFORMS[s.platform].search(s, kw, warnings, scope);
}

function collectTurnsAndEvents(
  s: MemSessionInfo,
  warnings: MemWarning[] = [],
  scope?: MemPreparedStoreScope,
): { turns: DialogueTurn[]; events: TaskPyEvent[] } {
  return MEM_PLATFORMS[s.platform].collect(s, warnings, scope);
}

function prepareSqliteStores(
  candidates: readonly MemSessionInfo[],
  warnings: MemWarning[],
  scope: MemPreparedStoreScope,
): (() => void)[] {
  const seen = new Set<string>();
  const releases: (() => void)[] = [];
  try {
    for (const s of candidates) {
      const key = `${s.platform}\0${s.filePath}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const platform = MEM_PLATFORMS[s.platform];
      if (!platform.prepare || !platform.release) continue;
      const filePath = s.filePath;
      const release = platform.release;
      platform.prepare(filePath, warnings, scope);
      releases.push(() => release(filePath, scope));
    }
    return releases;
  } catch (err) {
    for (const release of releases) release();
    scope.clear();
    throw err;
  }
}

/** Build a parent → descendants index (transitively flattened) for OpenCode
 * sub-agent chains. Other platforms have no native `parent_id`. */
function buildChildIndex(
  sessions: readonly MemSessionInfo[],
): Map<string, MemSessionInfo[]> {
  const directChildren = new Map<string, MemSessionInfo[]>();
  for (const s of sessions) {
    if (!s.parent_id) continue;
    const list = directChildren.get(s.parent_id) ?? [];
    list.push(s);
    directChildren.set(s.parent_id, list);
  }
  const out = new Map<string, MemSessionInfo[]>();
  for (const [pid] of directChildren) {
    const stack = [...(directChildren.get(pid) ?? [])];
    const flat: MemSessionInfo[] = [];
    while (stack.length) {
      const cur = stack.pop();
      if (cur === undefined) break;
      flat.push(cur);
      for (const c of directChildren.get(cur.id) ?? []) stack.push(c);
    }
    out.set(pid, flat);
  }
  return out;
}

const JSONL_PLATFORMS: ReadonlySet<MemSourceKind> = new Set([
  "antigravity",
  "claude",
  "codex",
  "grok",
  "pi",
]);

const EMPTY_SESSIONS: readonly MemSessionInfo[] = [];

function antigravityFullTranscriptPath(compactPath: string): string {
  return path.join(path.dirname(compactPath), "transcript_full.jsonl");
}

function sessionMayContainAllTokens(
  s: MemSessionInfo,
  tokens: readonly string[],
): boolean {
  if (!JSONL_PLATFORMS.has(s.platform)) return true;
  if (fileMayContainAllTokens(s.filePath, tokens)) return true;
  if (s.platform === "antigravity") {
    return fileMayContainAllTokens(
      antigravityFullTranscriptPath(s.filePath),
      tokens,
    );
  }
  return false;
}

/**
 * Conservative token-union prefilter across `[parent, ...children]`.
 *
 * Returns `true` immediately when any member is SQLite-backed or contains all
 * tokens on its own; otherwise keeps only tokens not yet matched in any JSONL
 * file of the family so a query split across parent+child is never dropped.
 */
function familyMayContainAllTokens(
  members: readonly MemSessionInfo[],
  tokens: readonly string[],
): boolean {
  if (members.length === 1) {
    const only = members[0];
    return only ? sessionMayContainAllTokens(only, tokens) : false;
  }
  const jsonlFiles: string[] = [];
  for (const m of members) {
    if (!JSONL_PLATFORMS.has(m.platform)) return true;
    if (fileMayContainAllTokens(m.filePath, tokens)) return true;
    jsonlFiles.push(m.filePath);
    if (m.platform === "antigravity") {
      const fullPath = antigravityFullTranscriptPath(m.filePath);
      if (fileMayContainAllTokens(fullPath, tokens)) return true;
      jsonlFiles.push(fullPath);
    }
  }
  if (tokens.length <= 1) return false;
  let remaining: readonly string[] = tokens;
  for (const file of jsonlFiles) {
    const next: string[] = [];
    for (const tok of remaining) {
      if (!fileMayContainAllTokens(file, [tok])) next.push(tok);
    }
    if (next.length === 0) return true;
    remaining = next;
  }
  return false;
}

function searchSessionWithChildren(
  s: MemSessionInfo,
  kw: string,
  children: readonly MemSessionInfo[],
  warnings: MemWarning[],
  scope: MemPreparedStoreScope,
): SearchHit {
  if (children.length === 0) return searchSession(s, kw, warnings, scope);
  const merged: DialogueTurn[] = [...extractDialogue(s, warnings, scope)];
  for (const c of children) merged.push(...extractDialogue(c, warnings, scope));
  return searchInDialogue(merged, kw);
}

/** Resolve a session by exact id or id prefix, scanning every project. */
export function findSessionById(
  id: string,
  f: MemFilter,
  warnings: MemWarning[] = [],
): MemSessionInfo | undefined {
  const wide: MemFilter = { ...f, cwd: undefined, limit: WIDE_LIMIT };
  const all = listAll(wide, warnings);
  return all.find((s) => s.id === id) ?? all.find((s) => s.id.startsWith(id));
}

interface PhaseSlice {
  groups: MemDialogueGroup[];
  windows: MemExtractResult["windows"];
  totalTurns: number;
  warnings: MemWarning[];
}

/** Slice cleaned dialogue by phase. Platforms with `phaseSupported: false`
 * (OpenCode) degrade to "all turns + warning". */
function sliceMemPhase(
  s: MemSessionInfo,
  phase: MemPhase,
  warnings: MemWarning[] = [],
): PhaseSlice {
  const platform = MEM_PLATFORMS[s.platform];
  if (phase === "all" || !platform.phaseSupported) {
    if (phase !== "all" && !platform.phaseSupported) {
      warnings.push({
        code: `${s.platform}-phase-unsupported`,
        message:
          `--phase ${phase} on platform=${s.platform} is not yet supported; ` +
          `returning full dialogue.`,
      });
    }
    const turns = extractDialogue(s, warnings);
    return {
      groups: [{ label: null, turns }],
      windows: [],
      totalTurns: turns.length,
      warnings,
    };
  }

  const { turns, events } = collectTurnsAndEvents(s, warnings);
  const windows = buildBrainstormWindows(events, turns.length);

  if (phase === "brainstorm") {
    if (windows.length === 0) {
      warnings.push({
        code: "no-brainstorm-boundary",
        message: `no task.py create/start boundary found in session — returning full dialogue.`,
      });
      return {
        groups: [{ label: null, turns }],
        windows: [],
        totalTurns: turns.length,
        warnings,
      };
    }
    const groups = windows.map((w) => ({
      label: w.label,
      turns: turns.slice(w.startTurn, w.endTurn),
    }));
    return { groups, windows, totalTurns: turns.length, warnings };
  }

  // phase === "implement": all turns NOT inside any brainstorm window.
  if (windows.length === 0) {
    warnings.push({
      code: "no-brainstorm-boundary",
      message: `no task.py create/start boundary found in session — implement phase is empty.`,
    });
    return {
      groups: [{ label: null, turns: [] }],
      windows: [],
      totalTurns: turns.length,
      warnings,
    };
  }
  const covered = new Set<number>();
  for (const w of windows) {
    for (let i = w.startTurn; i < w.endTurn; i++) covered.add(i);
  }
  const implementTurns: DialogueTurn[] = [];
  for (let i = 0; i < turns.length; i++) {
    if (!covered.has(i)) {
      const t = turns[i];
      if (t) implementTurns.push(t);
    }
  }
  return {
    groups: [{ label: null, turns: implementTurns }],
    windows,
    totalTurns: turns.length,
    warnings,
  };
}

// ---------- public API ----------

/** List session metadata across every mem platform, sorted by recency and
 * capped at the filter's `limit` (default 50). */
export function listMemSessions(
  options?: ListMemSessionsOptions,
): MemSessionInfo[] {
  const warnings: MemWarning[] = [];
  const sessions = listAll(resolveFilter(options?.filter), warnings);
  for (const warning of warnings) options?.onWarning?.(warning);
  return sessions;
}

/** Multi-token AND grep over cleaned dialogue across all matching sessions,
 * ranked by weighted-density relevance. `matches` is capped at the filter's
 * `limit`; `totalMatches` is the full match count. */
export function searchMemSessions(
  options: SearchMemSessionsOptions,
): MemSearchResult {
  const f = resolveFilter(options.filter);
  const kw = options.keyword;
  const includeChildren = options.includeChildren === true;
  const warnings: MemWarning[] = [];

  const candidates = listAll({ ...f, limit: WIDE_LIMIT }, warnings);
  const childIndex = includeChildren
    ? buildChildIndex(candidates)
    : new Map<string, MemSessionInfo[]>();
  const candidateIds = new Set(candidates.map((s) => s.id));
  const isAbsorbedChild = (s: MemSessionInfo): boolean =>
    includeChildren &&
    s.parent_id !== undefined &&
    candidateIds.has(s.parent_id);

  const tokens = kw.toLowerCase().split(/\s+/).filter(Boolean);
  const matches: MemSearchMatch[] = [];
  const scope = createPreparedStoreScope();
  const releases = prepareSqliteStores(candidates, warnings, scope);
  try {
    for (const s of candidates) {
      if (isAbsorbedChild(s)) continue;
      const children = includeChildren
        ? (childIndex.get(s.id) ?? EMPTY_SESSIONS)
        : EMPTY_SESSIONS;
      if (tokens.length > 0) {
        const mayMatch =
          children.length === 0
            ? sessionMayContainAllTokens(s, tokens)
            : familyMayContainAllTokens([s, ...children], tokens);
        if (!mayMatch) continue;
      }
      const hit =
        children.length === 0
          ? searchSession(s, kw, warnings, scope)
          : searchSessionWithChildren(s, kw, children, warnings, scope);
      if (hit.count === 0) continue;
      matches.push({
        session: s,
        hit,
        score: relevanceScore(hit),
        descendantsMerged: children.length,
      });
    }
  } finally {
    for (const release of releases) release();
    scope.clear();
  }
  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.hit.count !== a.hit.count) return b.hit.count - a.hit.count;
    return (b.session.updated ?? b.session.created ?? "").localeCompare(
      a.session.updated ?? a.session.created ?? "",
    );
  });

  return {
    matches: matches.slice(0, f.limit),
    totalMatches: matches.length,
    warnings,
  };
}

/** Dump cleaned dialogue for one session, optionally sliced by brainstorm
 * phase and filtered by a multi-token AND `grep`. */
export function extractMemDialogue(
  options: ExtractMemDialogueOptions,
): MemExtractResult {
  const f = resolveFilter(options.filter);
  const phase: MemPhase = options.phase ?? "all";
  const warnings: MemWarning[] = [];
  const s = findSessionById(options.sessionId, f, warnings);
  if (!s) throw new MemSessionNotFoundError(options.sessionId, warnings);

  const slice = sliceMemPhase(s, phase, warnings);
  const grepLc =
    typeof options.grep === "string" ? options.grep.toLowerCase() : undefined;
  const filterTurns = (turns: DialogueTurn[]): DialogueTurn[] =>
    grepLc ? turns.filter((t) => t.text.toLowerCase().includes(grepLc)) : turns;

  const groups = slice.groups.map((g) => ({
    label: g.label,
    turns: filterTurns(g.turns),
  }));
  const flat = groups.flatMap((g) => g.turns);

  return {
    session: s,
    phase,
    windows: slice.windows,
    totalTurns: slice.totalTurns,
    groups,
    turns: flat,
    warnings: slice.warnings,
  };
}

// Re-exports needed by sibling orchestration modules.
export { extractDialogue, buildChildIndex, prepareSqliteStores };
