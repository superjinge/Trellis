/**
 * One descriptor per mem platform. `sessions.ts` loops this table instead of
 * growing a seventh if-chain / switch / prepare-release special case.
 */

import {
  antigravityExtractDialogue,
  antigravityListSessions,
  antigravitySearch,
  collectAntigravityTurnsAndEvents,
} from "./adapters/antigravity.js";
import {
  claudeExtractDialogue,
  claudeListSessions,
  claudeSearch,
  collectClaudeTurnsAndEvents,
} from "./adapters/claude.js";
import {
  codexExtractDialogue,
  codexListSessions,
  codexSearch,
  collectCodexTurnsAndEvents,
} from "./adapters/codex.js";
import {
  collectDevinTurnsAndEvents,
  devinExtractDialogue,
  devinListSessions,
  devinSearch,
  prepareDevinSessionStore,
  releaseDevinSessionStore,
} from "./adapters/devin.js";
import {
  collectGrokTurnsAndEvents,
  grokExtractDialogue,
  grokListSessions,
  grokSearch,
} from "./adapters/grok.js";
import {
  opencodeExtractDialogue,
  opencodeListSessions,
  opencodeSearch,
  prepareOpencodeSessionStore,
  releaseOpencodeSessionStore,
} from "./adapters/opencode.js";
import {
  collectPiTurnsAndEvents,
  piExtractDialogue,
  piListSessions,
  piSearch,
} from "./adapters/pi.js";
import {
  collectZcodeTurnsAndEvents,
  prepareZcodeSessionStore,
  releaseZcodeSessionStore,
  zcodeExtractDialogue,
  zcodeListSessions,
  zcodeSearch,
} from "./adapters/zcode.js";
import type { MemPreparedStoreScope } from "./internal/sqlite-adapter.js";
import type {
  DialogueTurn,
  MemFilter,
  MemSessionInfo,
  MemSourceKind,
  MemWarning,
  SearchHit,
  TaskPyEvent,
} from "./types.js";

export interface MemTurnsAndEvents {
  turns: DialogueTurn[];
  events: TaskPyEvent[];
}

export interface MemPlatformAdapter {
  list: (f: MemFilter, warnings: MemWarning[]) => MemSessionInfo[];
  extract: (
    s: MemSessionInfo,
    warnings: MemWarning[],
    scope?: MemPreparedStoreScope,
  ) => DialogueTurn[];
  search: (
    s: MemSessionInfo,
    kw: string,
    warnings: MemWarning[],
    scope?: MemPreparedStoreScope,
  ) => SearchHit;
  collect: (
    s: MemSessionInfo,
    warnings: MemWarning[],
    scope?: MemPreparedStoreScope,
  ) => MemTurnsAndEvents;
  phaseSupported: boolean;
  prepare?: (
    dbPath: string,
    warnings: MemWarning[],
    scope?: MemPreparedStoreScope,
  ) => void;
  release?: (dbPath?: string, scope?: MemPreparedStoreScope) => void;
}

export const MEM_PLATFORMS: Record<MemSourceKind, MemPlatformAdapter> = {
  antigravity: {
    phaseSupported: true,
    list: (f, warnings) => antigravityListSessions(f, warnings),
    extract: (s) => antigravityExtractDialogue(s),
    search: (s, kw) => antigravitySearch(s, kw),
    collect: (s) => collectAntigravityTurnsAndEvents(s),
  },
  claude: {
    phaseSupported: true,
    list: (f) => claudeListSessions(f),
    extract: (s) => claudeExtractDialogue(s),
    search: (s, kw) => claudeSearch(s, kw),
    collect: (s) => collectClaudeTurnsAndEvents(s),
  },
  codex: {
    phaseSupported: true,
    list: (f) => codexListSessions(f),
    extract: (s, warnings) => codexExtractDialogue(s, warnings),
    search: (s, kw) => codexSearch(s, kw),
    collect: (s, warnings) => collectCodexTurnsAndEvents(s, warnings),
  },
  grok: {
    phaseSupported: true,
    list: (f) => grokListSessions(f),
    extract: (s, warnings) => grokExtractDialogue(s, warnings),
    search: (s, kw) => grokSearch(s, kw),
    collect: (s, warnings) => collectGrokTurnsAndEvents(s, warnings),
  },
  opencode: {
    phaseSupported: false,
    list: (f, warnings) => opencodeListSessions(f, warnings),
    extract: (s, warnings, scope) => opencodeExtractDialogue(s, warnings, scope),
    search: (s, kw, warnings, scope) => opencodeSearch(s, kw, warnings, scope),
    collect: (s, warnings, scope) => ({
      turns: opencodeExtractDialogue(s, warnings, scope),
      events: [],
    }),
    prepare: prepareOpencodeSessionStore,
    release: releaseOpencodeSessionStore,
  },
  pi: {
    phaseSupported: true,
    list: (f) => piListSessions(f),
    extract: (s) => piExtractDialogue(s),
    search: (s, kw) => piSearch(s, kw),
    collect: (s) => collectPiTurnsAndEvents(s),
  },
  zcode: {
    phaseSupported: true,
    list: (f, warnings) => zcodeListSessions(f, warnings),
    extract: (s, warnings, scope) => zcodeExtractDialogue(s, warnings, scope),
    search: (s, kw, warnings, scope) => zcodeSearch(s, kw, warnings, scope),
    collect: (s, warnings, scope) =>
      collectZcodeTurnsAndEvents(s, warnings, scope),
    prepare: prepareZcodeSessionStore,
    release: releaseZcodeSessionStore,
  },
  devin: {
    phaseSupported: true,
    list: (f, warnings) => devinListSessions(f, warnings),
    extract: (s, warnings, scope) => devinExtractDialogue(s, warnings, scope),
    search: (s, kw, warnings, scope) => devinSearch(s, kw, warnings, scope),
    collect: (s, warnings, scope) =>
      collectDevinTurnsAndEvents(s, warnings, scope),
    prepare: prepareDevinSessionStore,
    release: releaseDevinSessionStore,
  },
};
