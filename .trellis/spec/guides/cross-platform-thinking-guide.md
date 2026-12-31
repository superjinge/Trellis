# Cross-Platform Thinking Guide

Most cross-platform bugs come from implicit assumptions (shebangs, separators, line endings, shell syntax, Python version, default encoding). Make every assumption explicit.

## 1. Script Execution & Python Version

- Windows ignores shebangs (`#!/usr/bin/env python3`) and direct `./script.py` execution; `python3` may be absent on Windows while `python` may be Python 2 on Unix.
- **User-facing commands** (docs, help, errors): write `{{PYTHON_CMD}}` or state "`python` on Windows, `python3` elsewhere". Render `{{PYTHON_CMD}}` via `process.platform === "win32" ? "python" : "python3"`.
- **Runtime probes**: probe the exact alias you render/execute; do not silently swap aliases.
- **Python from Python**: always use `[sys.executable, ...]`, never hardcoded `"python3"`.
- **Minimal-PATH hook Python 3.9 trap**: AI CLI hosts often invoke hooks with a minimal `PATH` resolving `python3` → macOS `/usr/bin/python3` (3.9) even when the user's shell has 3.11+. Every `packages/cli/src/templates/**/*.py` using PEP 604 annotations (`X | None`) MUST start with `from __future__ import annotations`; never use runtime PEP 604 unions (`isinstance(x, A | B)`). See `cli/backend/script-conventions/cross-platform-and-hooks.md`.

## 2. Path Handling

- **Python**: always use `pathlib.Path` (never `/` or `\` concatenation).

### Logical key vs filesystem path (TypeScript)

| Role | Format | Why |
| --- | --- | --- |
| `fs.*` calls (`readFileSync`, `path.join(cwd, x)`) | OS-native (`\` on Windows) | Required by OS filesystem APIs |
| `Map<relPath, content>` keys, JSON fields, hash dict keys, persisted paths | POSIX (`/`) via `toPosix()` | Cross-OS parity AND `writeTemplateMap` splits map keys on `/` when writing |

- Single source of truth: `packages/cli/src/utils/posix.ts` (`toPosix(p)`). Normalize once at boundaries (collector exit / `saveHashes`). Always pass `path.relative(cwd, fullPath)` through `toPosix()` before using it as a lookup key.

## 3. Line Endings & Content Hashing

- Enforce LF via `.gitattributes` (`* text=auto eol=lf`, `*.sh`, `*.py`).
- Before computing any cross-OS hash/fingerprint (template hashes, JSON integrity), normalize CRLF → LF (`content.replace(/\r\n/g, "\n")`) because user edits or `core.autocrlf=true` bypass `.gitattributes`.

## 4. Environment Variables & Shell Dialects

- Use `pathlib.Path.home()` instead of `os.environ.get("HOME")` (`USERPROFILE` on Windows); never assume `:` `PATH` separator or case-sensitive paths.
- **Shell-dialect-aware env prefixes**: never choose `export` vs `$env:` from OS alone. On Windows, treat `MSYSTEM`, `MINGW_PREFIX`, `OSTYPE=msys|mingw|cygwin`, `SHELL=...bash`, or a platform Git Bash path setting as POSIX (`export VAR='val';`); default to PowerShell (`$env:VAR = 'val';`) only when none match. Make duplicate-injection guards match both syntaxes.

## 5. Command Availability & Sandbox Advisory Checks

- Avoid Unix-only shell commands (`grep`, `find`, `cat`, `tail -f`); use Python stdlib instead.
- **Advisory checks in sandboxes**: AI CLI subprocesses may have outbound network disabled. Prefer short-timeout local CLI probes (e.g. `trellis --version`), stay silent on failure, and **never** consume a once-per-session marker until a usable value is resolved.

## 6. File, Subprocess & Git Encoding

- Always pass `encoding="utf-8", errors="replace"` on file opens and `subprocess.run`/`Popen` calls (Windows defaults to CP1252/GBK).
- Always run git with `git -c i18n.logOutputEncoding=UTF-8` (via `common/git.py:run_git`).
- Windows stdio (stdout, stderr, stdin) is centralized in `common/__init__.py`.

## 7. External Tool API Contracts

Never guess hook/CLI response envelopes (e.g. Antigravity fails closed on `{}` for `PreToolUse` and requires `{"decision": "ask"}`; Cursor `beforeShellExecution` expects `{"permission": "allow"}`; Gemini renamed `UserPromptSubmit` to `BeforeAgent`; Kiro injects plain stdout). Verify every event format against official host docs.

## 8. Persisted Cross-OS JSON: Schema Migration Sentinel

When cross-OS persisted JSON may carry legacy pollution (Windows path keys, CRLF hashes, locale encoding) **and is recomputable from disk** (caches, `.template-hashes.json`), wrap it in `{ __version: N, ... }` and discard unknown/older versions so the writer regenerates clean data (reference: `packages/cli/src/utils/template-hash.ts` v2). Do **not** discard-and-regenerate irreplaceable user state (tasks, drafts, user settings) — write a real migration there.

## 9. JSON & External Data Defensive Checks

TypeScript types are compile-time only. Validate required fields at runtime (skip missing/invalid entries or return defaults with warnings) for manifests, configs, API responses, and user input.

## Change Propagation & Verification

- **Commands / skills sync**: iterate `PLATFORM_IDS` (in `configurators/index.ts`), update `EXPECTED_COMMAND_NAMES` / `EXPECTED_SKILL_NAMES` in affected tests and `platform-integration.md`, and mirror `.trellis/scripts/` ↔ `packages/cli/src/templates/trellis/scripts/` (enforced byte-for-byte by `packages/cli/test/contracts/spec-invariants.test.ts`). Rebuild `dist/` after template/code changes.
- **Release checklists**:
  - Versioned manifests: ensure `src/migrations/manifests/{version}.json` exists, `pnpm build` copies to `dist/`, and test upgrades from older (not just adjacent) versions.
  - Bundled assets: confirm source lives in the tagged branch, `pnpm build` copies to `dist/templates/**`, `npm pack --dry-run --json` includes it, fresh-init smoke test installs it, `.template-hashes.json` tracks it, and `trellis update --dry-run` reports `Already up to date!`.

## Core Checklist

- `{{PYTHON_CMD}}` / `python` (Win) vs `python3` (Unix); `sys.executable` in Python; `from __future__ import annotations` in templates; no runtime PEP 604 unions.
- `pathlib.Path`; `toPosix()` for logical/persisted keys; LF-normalized cross-OS hashes; `__version` sentinel on recomputable cross-OS JSON.
- `encoding="utf-8", errors="replace"` on file/subprocess I/O; `git -c i18n.logOutputEncoding=UTF-8`; shell-dialect-aware env prefixes; no Unix-only shell binaries.
- Verify host hook envelopes from official docs; validate external JSON at runtime; never burn advisory markers on failure.
