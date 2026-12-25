/**
 * `trellis workflow` command — list and switch the active `.trellis/workflow.md`.
 *
 * Behavior contracts:
 *
 * - Hash boundary: after writing native content, refresh the
 *   `.trellis/workflow.md` entry in `.template-hashes.json`. After writing
 *   any non-native content, remove that entry. This prevents `trellis update`
 *   from silently restoring native bytes over a user-selected variant
 *   (see design.md "Durable-state contract").
 *
 * - Modified-file protection: if the on-disk workflow has been edited (hash
 *   mismatch and it isn't already byte-identical to the chosen template),
 *   interactive runs prompt; non-interactive runs fail unless `--force` or
 *   `--create-new` was passed.
 *
 * - `--create-new`: never touches `.trellis/workflow.md`; writes
 *   `.trellis/workflow.md.new` and leaves the hash file alone.
 *
 * - `--save <id>`: resolves a template through the same pipeline but writes it
 *   to the per-task variant library (`.trellis/workflows/<id>.md`) instead of
 *   the active workflow. Library files are user-managed by definition: this
 *   path never touches `.trellis/workflow.md` or `.template-hashes.json`.
 */

import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import inquirer from "inquirer";

import { DIR_NAMES, PATHS } from "../constants/paths.js";
import { collectMissingAgents } from "../utils/agent-refs.js";
import { replacePythonCommandLiterals } from "../configurators/shared.js";
import {
  computeHash,
  loadHashes,
  removeHash,
  updateHashes,
} from "../utils/template-hash.js";
import {
  listWorkflowTemplates,
  resolveWorkflowTemplate,
  NATIVE_WORKFLOW_ID,
  WorkflowResolveError,
  type ResolvedWorkflowTemplate,
  type WorkflowTemplateListing,
} from "../utils/workflow-resolver.js";
import {
  generateMinimalWorkflowTemplate,
  stripInlineYamlComment,
  validateWorkflowContent,
  validateWorkflowFile,
  WORKFLOW_ID_RE,
  type WorkflowValidationResult,
} from "../utils/workflow-validator.js";
import { writeFileAtomic } from "../utils/atomic-write.js";

export interface WorkflowCommandOptions {
  template?: string;
  marketplace?: string;
  list?: boolean;
  force?: boolean;
  createNew?: boolean;
  save?: string;
}

export type WorkflowProfile = "standard" | "minimal";

export interface CreateWorkflowOptions {
  skipDefaults?: boolean;
  from?: string;
  profile?: WorkflowProfile;
}

export interface ValidateWorkflowCommandOptions {
  all?: boolean;
  strict?: boolean;
  json?: boolean;
}

export interface WorkflowFileValidationSummary {
  path: string;
  ok: boolean;
  errors: WorkflowValidationResult["errors"];
  warnings: WorkflowValidationResult["warnings"];
  capabilities: WorkflowValidationResult["capabilities"];
}

export interface ValidateWorkflowCommandReport {
  ok: boolean;
  strict: boolean;
  results: WorkflowFileValidationSummary[];
}

/**
 * Per-task workflow variant library. Files here are user-managed: never
 * hash-tracked, never touched by `trellis update` (same ownership stance as a
 * non-native `.trellis/workflow.md`).
 */
const WORKFLOWS_LIB_REL = `${DIR_NAMES.WORKFLOW}/workflows`;

function workflowFilePath(cwd: string): string {
  return path.join(cwd, PATHS.WORKFLOW_GUIDE_FILE);
}

function workflowsLibraryDir(cwd: string): string {
  return path.join(cwd, WORKFLOWS_LIB_REL);
}

function workflowLibraryPath(cwd: string, id: string): string {
  return path.join(workflowsLibraryDir(cwd), `${id}.md`);
}

function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY);
}

function printListing(templates: WorkflowTemplateListing[]): void {
  console.log(chalk.cyan("\nAvailable workflow templates:\n"));
  for (const t of templates) {
    const tag =
      t.source === "bundled"
        ? chalk.gray(" (bundled)")
        : chalk.gray(" (marketplace)");
    console.log(`  ${chalk.green(t.id)}${tag} — ${t.name}`);
    if (t.description) {
      console.log(chalk.gray(`    ${t.description}`));
    }
  }
  console.log("");
}

/**
 * `--list` addition: ids already saved to the per-task variant library on
 * disk. Filters out files whose stem does not match `WORKFLOW_ID_RE` (e.g.
 * `review-first.custom.md`) and warns on stderr so dirty library files are
 * surfaced instead of silently listed as broken workflow ids.
 */
function printLibraryListing(cwd: string): void {
  const libDir = workflowsLibraryDir(cwd);
  if (!fs.existsSync(libDir)) return;
  const entries = fs
    .readdirSync(libDir)
    .filter((f) => f.endsWith(".md"))
    .sort();
  const validIds: string[] = [];
  const ignoredFiles: string[] = [];
  for (const file of entries) {
    const id = file.slice(0, -".md".length);
    if (WORKFLOW_ID_RE.test(id)) {
      validIds.push(id);
    } else {
      ignoredFiles.push(file);
    }
  }
  if (validIds.length > 0) {
    console.log(chalk.cyan(`Library (${WORKFLOWS_LIB_REL}/):\n`));
    for (const id of validIds) {
      console.log(`  ${chalk.green(id)}`);
    }
    console.log("");
  }
  if (ignoredFiles.length > 0) {
    process.stderr.write(
      chalk.yellow(
        `\n⚠ Ignored invalid filename(s) in ${WORKFLOWS_LIB_REL}/ (must match [A-Za-z0-9_-]+.md):\n` +
          ignoredFiles.map((f) => `  - ${f}\n`).join(""),
      ),
    );
  }
}

/**
 * Decide whether the existing workflow.md is byte-identical to the resolved
 * template (treat as "safe to overwrite"), pristine (matches tracked hash —
 * also safe), or user-modified (needs confirmation / --force).
 */
function classifyExistingWorkflow(
  cwd: string,
  newContent: string,
):
  | { kind: "missing" }
  | { kind: "identical" }
  | { kind: "pristine" }
  | { kind: "modified" } {
  const filePath = workflowFilePath(cwd);
  if (!fs.existsSync(filePath)) {
    return { kind: "missing" };
  }
  const current = fs.readFileSync(filePath, "utf-8");
  if (current === newContent) {
    return { kind: "identical" };
  }
  const hashes = loadHashes(cwd);
  const storedHash = hashes[PATHS.WORKFLOW_GUIDE_FILE];
  if (storedHash && storedHash === computeHash(current)) {
    return { kind: "pristine" };
  }
  return { kind: "modified" };
}

async function chooseTemplateInteractively(
  templates: WorkflowTemplateListing[],
): Promise<string | null> {
  if (templates.length === 0) return null;
  const { id } = await inquirer.prompt<{ id: string }>([
    {
      type: "list",
      name: "id",
      message: "Select a workflow template:",
      choices: templates.map((t) => ({
        name: `${t.id} — ${t.name}${t.source === "bundled" ? " (bundled)" : ""}`,
        value: t.id,
      })),
    },
  ]);
  return id;
}

async function confirmOverwriteInteractively(): Promise<
  "overwrite" | "skip" | "create-new"
> {
  const { action } = await inquirer.prompt<{ action: string }>([
    {
      type: "list",
      name: "action",
      message:
        "Your .trellis/workflow.md has local edits. What do you want to do?",
      choices: [
        { name: "Overwrite (replace local edits)", value: "overwrite" },
        {
          name: "Write to .trellis/workflow.md.new and keep current",
          value: "create-new",
        },
        { name: "Skip (no changes)", value: "skip" },
      ],
    },
  ]);
  return action as "overwrite" | "skip" | "create-new";
}

function applyHashContract(cwd: string, templateId: string): void {
  const relPath = PATHS.WORKFLOW_GUIDE_FILE;
  if (templateId === NATIVE_WORKFLOW_ID) {
    const filePath = workflowFilePath(cwd);
    const current = fs.readFileSync(filePath, "utf-8");
    const files = new Map<string, string>();
    files.set(relPath, current);
    updateHashes(cwd, files);
  } else {
    // Non-native workflow is user-managed local content. Drop the hash entry
    // so `trellis update` treats it as modified and does not silently restore
    // native bytes.
    removeHash(cwd, relPath);
  }
}

async function writeWorkflow(
  cwd: string,
  template: ResolvedWorkflowTemplate,
  options: WorkflowCommandOptions,
): Promise<void> {
  const filePath = workflowFilePath(cwd);
  const dest = path.dirname(filePath);
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(dest, { recursive: true });
  }
  const finalContent = replacePythonCommandLiterals(template.content);

  // `--create-new` always writes the `.new` sibling, regardless of disk state.
  if (options.createNew) {
    const newPath = `${filePath}.new`;
    fs.writeFileSync(newPath, finalContent, "utf-8");
    console.log(
      chalk.cyan(
        `  + Wrote ${path.relative(cwd, newPath)} (workflow.md unchanged)`,
      ),
    );
    return;
  }

  const classification = classifyExistingWorkflow(cwd, finalContent);

  if (classification.kind === "identical") {
    console.log(
      chalk.gray(
        `  ○ ${PATHS.WORKFLOW_GUIDE_FILE} already matches "${template.id}" — refreshing hash entry`,
      ),
    );
    applyHashContract(cwd, template.id);
    return;
  }

  if (classification.kind === "modified" && !options.force) {
    const explicitTemplate = Boolean(options.template);
    if (explicitTemplate || !isInteractive()) {
      throw new WorkflowCommandError(
        `${PATHS.WORKFLOW_GUIDE_FILE} has local edits. Re-run with --force to overwrite or --create-new to write ${PATHS.WORKFLOW_GUIDE_FILE}.new.`,
      );
    }
    const action = await confirmOverwriteInteractively();
    if (action === "skip") {
      console.log(chalk.gray("  ○ Skipped"));
      return;
    }
    if (action === "create-new") {
      const newPath = `${filePath}.new`;
      fs.writeFileSync(newPath, finalContent, "utf-8");
      console.log(
        chalk.cyan(
          `  + Wrote ${path.relative(cwd, newPath)} (workflow.md unchanged)`,
        ),
      );
      return;
    }
    // fall through to overwrite
  }

  fs.writeFileSync(filePath, finalContent, "utf-8");
  console.log(
    chalk.green(
      `  ✓ Replaced ${PATHS.WORKFLOW_GUIDE_FILE} with "${template.id}"`,
    ),
  );
  applyHashContract(cwd, template.id);
}

function formatValidationIssues(
  issues: WorkflowValidationResult["errors"],
): string {
  return issues
    .map((issue) => {
      const loc = issue.line !== undefined ? ` (line ${issue.line})` : "";
      return `  - [${issue.code}]${loc} ${issue.message}`;
    })
    .join("\n");
}

function emitValidationWarnings(
  relPath: string,
  warnings: WorkflowValidationResult["warnings"],
): void {
  if (warnings.length === 0) return;
  process.stderr.write(
    chalk.yellow(
      `\n⚠ ${relPath} passed with warning(s):\n${formatValidationIssues(warnings)}\n`,
    ),
  );
}

/**
 * `--save <id>`: resolve through the same template pipeline as `--template`,
 * validate against runtime parser contracts, and write to the per-task variant
 * library. Never touches `.trellis/workflow.md` or `.template-hashes.json` —
 * library files are user-managed by definition.
 *
 * Contract errors block the save even when `--force` is passed (`--force` only
 * authorizes overwriting an already-saved file).
 */
async function saveWorkflowToLibrary(
  cwd: string,
  id: string,
  options: WorkflowCommandOptions,
): Promise<void> {
  if (!WORKFLOW_ID_RE.test(id)) {
    throw new WorkflowCommandError(
      `Invalid workflow id "${id}". Library ids must match [A-Za-z0-9_-]+ so per-task resolution can find the saved file.`,
    );
  }

  let template: ResolvedWorkflowTemplate;
  try {
    template = await resolveWorkflowTemplate(id, {
      source: options.marketplace,
    });
  } catch (err) {
    if (err instanceof WorkflowResolveError) {
      throw new WorkflowCommandError(err.message);
    }
    throw err;
  }

  const libDir = workflowsLibraryDir(cwd);
  const destPath = path.join(libDir, `${id}.md`);
  const destRel = `${WORKFLOWS_LIB_REL}/${id}.md`;
  if (fs.existsSync(destPath) && !options.force) {
    throw new WorkflowCommandError(
      `${destRel} already exists. Re-run with --force to overwrite.`,
    );
  }

  const finalContent = replacePythonCommandLiterals(template.content);
  const validation = validateWorkflowContent(finalContent, {
    filename: destRel,
    repoRoot: cwd,
  });
  if (!validation.ok) {
    throw new WorkflowCommandError(
      `Cannot save "${template.id}" to ${destRel}: workflow validation failed:\n${formatValidationIssues(validation.errors)}`,
    );
  }

  if (!fs.existsSync(libDir)) {
    fs.mkdirSync(libDir, { recursive: true });
  }
  writeFileAtomic(destPath, finalContent);
  console.log(chalk.green(`  ✓ Saved "${template.id}" to ${destRel}`));

  emitValidationWarnings(destRel, validation.warnings);
  warnAboutMissingAgents(cwd, finalContent);
}

function setProjectDefaultWorkflow(cwd: string, id: string): void {
  const configPath = path.join(cwd, DIR_NAMES.WORKFLOW, "config.yaml");
  if (!fs.existsSync(configPath)) {
    throw new WorkflowCommandError(
      `Cannot set the project default because ${DIR_NAMES.WORKFLOW}/config.yaml is missing.`,
    );
  }

  const content = fs.readFileSync(configPath, "utf-8");
  const line = `default_workflow: ${id}`;
  let next: string;
  if (/^default_workflow\s*:/m.test(content)) {
    next = content.replace(/^default_workflow\s*:.*$/m, line);
  } else if (/^#\s*default_workflow\s*:/m.test(content)) {
    next = content.replace(/^#\s*default_workflow\s*:.*$/m, line);
  } else {
    next = `${content.trimEnd()}\n\n${line}\n`;
  }
  writeFileAtomic(configPath, next);
}

function setPersonalDefaultWorkflow(cwd: string, id: string): void {
  const developerPath = path.join(cwd, PATHS.DEVELOPER_FILE);
  if (!fs.existsSync(developerPath)) {
    throw new WorkflowCommandError(
      `Cannot set the personal default because ${PATHS.DEVELOPER_FILE} is missing. Run \`trellis init -u <name>\` first.`,
    );
  }

  const content = fs.readFileSync(developerPath, "utf-8");
  const line = `workflow=${id}`;
  const next = /^workflow=.*$/m.test(content)
    ? content.replace(/^workflow=.*$/m, line)
    : `${content.trimEnd()}\n${line}\n`;
  writeFileAtomic(developerPath, next);
}

async function chooseWorkflowDefaults(id: string): Promise<{
  projectDefault: boolean;
  personalDefault: boolean;
}> {
  const { projectDefault } = await inquirer.prompt<{
    projectDefault: boolean;
  }>([
    {
      type: "confirm",
      name: "projectDefault",
      message: `Set "${id}" as the project default in .trellis/config.yaml?`,
      default: false,
    },
  ]);
  const { personalDefault } = await inquirer.prompt<{
    personalDefault: boolean;
  }>([
    {
      type: "confirm",
      name: "personalDefault",
      message: `Set "${id}" as your personal default in .trellis/.developer?`,
      default: false,
    },
  ]);
  return { projectDefault, personalDefault };
}

/**
 * Create a user-managed workflow variant from native, a local library variant
 * (`--from`), or a minimal verification/audit scaffold (`--profile minimal`).
 *
 * The global `.trellis/workflow.md` and its hash entry are never changed.
 * Default isolation: non-interactive runs and `--skip-defaults` never modify
 * `.trellis/config.yaml` or `.trellis/.developer`; interactive prompts default
 * to No so new drafts are tested via `--workflow <id>` first.
 */
export async function runCreateWorkflowCommand(
  id: string,
  options: CreateWorkflowOptions = {},
): Promise<void> {
  const cwd = process.cwd();
  if (!fs.existsSync(path.join(cwd, DIR_NAMES.WORKFLOW))) {
    throw new WorkflowCommandError(
      "No .trellis/ directory found. Run `trellis init` first.",
    );
  }
  if (!WORKFLOW_ID_RE.test(id)) {
    throw new WorkflowCommandError(
      `Invalid workflow id "${id}". Workflow ids must match [A-Za-z0-9_-]+.`,
    );
  }

  const profile: WorkflowProfile = options.profile ?? "standard";
  if (profile !== "standard" && profile !== "minimal") {
    throw new WorkflowCommandError(
      `Invalid --profile "${String(profile)}". Allowed values: standard, minimal.`,
    );
  }
  if (options.from && profile === "minimal") {
    throw new WorkflowCommandError(
      "--from cannot be combined with --profile minimal.",
    );
  }

  const destPath = workflowLibraryPath(cwd, id);
  const destRel = `${WORKFLOWS_LIB_REL}/${id}.md`;
  if (fs.existsSync(destPath)) {
    throw new WorkflowCommandError(
      `${destRel} already exists. Choose another workflow id or edit the existing file.`,
    );
  }

  let rawContent: string;
  let sourceLabel: string;
  if (profile === "minimal") {
    rawContent = generateMinimalWorkflowTemplate(id);
    sourceLabel = "minimal profile";
  } else {
    const base = options.from ?? NATIVE_WORKFLOW_ID;
    if (base === NATIVE_WORKFLOW_ID) {
      const native = await resolveWorkflowTemplate(NATIVE_WORKFLOW_ID);
      rawContent = native.content;
      sourceLabel = "the native workflow";
    } else {
      if (!WORKFLOW_ID_RE.test(base)) {
        throw new WorkflowCommandError(
          `Invalid --from workflow id "${base}". Workflow ids must match [A-Za-z0-9_-]+.`,
        );
      }
      const basePath = workflowLibraryPath(cwd, base);
      if (!fs.existsSync(basePath)) {
        throw new WorkflowCommandError(
          `Base workflow "${base}" not found at ${WORKFLOWS_LIB_REL}/${base}.md.`,
        );
      }
      rawContent = fs.readFileSync(basePath, "utf-8");
      sourceLabel = `${WORKFLOWS_LIB_REL}/${base}.md`;
    }
  }

  const finalContent = replacePythonCommandLiterals(rawContent);
  const validation = validateWorkflowContent(finalContent, {
    filename: destRel,
    repoRoot: cwd,
  });
  if (!validation.ok) {
    throw new WorkflowCommandError(
      `Cannot create ${destRel} from ${sourceLabel}: base workflow failed validation:\n${formatValidationIssues(validation.errors)}`,
    );
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  writeFileAtomic(destPath, finalContent);
  console.log(chalk.green(`  ✓ Created ${destRel} from ${sourceLabel}`));
  console.log(
    chalk.gray(
      `    Trial with \`task.py create "<title>" --description "<desc>" --workflow ${id}\` and validate with \`trellis workflow validate ${id}\`.`,
    ),
  );
  emitValidationWarnings(destRel, validation.warnings);

  if (options.skipDefaults || !isInteractive()) return;

  const defaults = await chooseWorkflowDefaults(id);
  if (
    defaults.projectDefault &&
    !fs.existsSync(path.join(cwd, DIR_NAMES.WORKFLOW, "config.yaml"))
  ) {
    throw new WorkflowCommandError(
      `Created ${destRel}, but cannot set the project default because ${DIR_NAMES.WORKFLOW}/config.yaml is missing.`,
    );
  }
  if (
    defaults.personalDefault &&
    !fs.existsSync(path.join(cwd, PATHS.DEVELOPER_FILE))
  ) {
    throw new WorkflowCommandError(
      `Created ${destRel}, but cannot set the personal default because ${PATHS.DEVELOPER_FILE} is missing. Run \`trellis init -u <name>\` first.`,
    );
  }

  if (defaults.projectDefault) {
    setProjectDefaultWorkflow(cwd, id);
    console.log(
      chalk.green(`  ✓ Set default_workflow: ${id} in .trellis/config.yaml`),
    );
  }
  if (defaults.personalDefault) {
    setPersonalDefaultWorkflow(cwd, id);
    console.log(chalk.green(`  ✓ Set workflow=${id} in .trellis/.developer`));
  }
}

function isStrictlyInsideDir(
  parentDir: string,
  candidatePath: string,
): boolean {
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedParent, resolvedCandidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function readDeveloperWorkflowId(cwd: string): string | null {
  const developerPath = path.join(cwd, PATHS.DEVELOPER_FILE);
  if (!isExistingFile(developerPath)) return null;
  try {
    const content = fs.readFileSync(developerPath, "utf-8");
    let found: string | null = null;
    for (const rawLine of content.split(/\r?\n/)) {
      const match = /^\s*workflow\s*=\s*(.+?)\s*$/.exec(rawLine);
      if (match?.[1]) {
        found = match[1].trim();
      }
    }
    return found;
  } catch {
    return null;
  }
}

function readConfigDefaultWorkflowId(cwd: string): string | null {
  const configPath = path.join(cwd, DIR_NAMES.WORKFLOW, "config.yaml");
  if (!isExistingFile(configPath)) return null;
  try {
    const content = fs.readFileSync(configPath, "utf-8");
    let found: string | null = null;
    for (const rawLine of content.split(/\r?\n/)) {
      const match = /^default_workflow\s*:\s*(.*)$/.exec(rawLine);
      if (!match) continue;
      let cleaned = stripInlineYamlComment(match[1]);
      if (
        cleaned.length >= 2 &&
        ((cleaned.startsWith('"') && cleaned.endsWith('"')) ||
          (cleaned.startsWith("'") && cleaned.endsWith("'")))
      ) {
        cleaned = cleaned.slice(1, -1).trim();
      }
      found = cleaned || null;
    }
    return found;
  } catch {
    return null;
  }
}

function resolveValidationTargets(
  cwd: string,
  id: string | undefined,
  options: ValidateWorkflowCommandOptions,
): string[] {
  if (id && options.all) {
    throw new WorkflowCommandError(
      "Cannot specify both a workflow <id> and --all. Pass either <id> or --all.",
    );
  }

  const libDir = workflowsLibraryDir(cwd);

  if (options.all) {
    const targets: string[] = [];
    const globalWf = workflowFilePath(cwd);
    if (isExistingFile(globalWf)) {
      targets.push(globalWf);
    }
    if (fs.existsSync(libDir)) {
      const libFiles = fs
        .readdirSync(libDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
        .map((entry) => entry.name)
        .sort()
        .map((f) => path.join(libDir, f));
      targets.push(...libFiles);
    }
    if (targets.length === 0) {
      throw new WorkflowCommandError(
        "No workflow files found under .trellis/workflow.md or .trellis/workflows/.",
      );
    }
    return targets;
  }

  if (id) {
    if (id === NATIVE_WORKFLOW_ID) {
      const globalWf = workflowFilePath(cwd);
      if (!isExistingFile(globalWf)) {
        throw new WorkflowCommandError(
          `${PATHS.WORKFLOW_GUIDE_FILE} not found.`,
        );
      }
      return [globalWf];
    }

    if (id.endsWith(".md")) {
      const directPath = path.resolve(cwd, id);
      if (isExistingFile(directPath)) {
        return [directPath];
      }
      if (!id.includes("/") && !id.includes("\\") && !id.includes("..")) {
        const libCandidate = path.resolve(libDir, id);
        if (
          isStrictlyInsideDir(libDir, libCandidate) &&
          isExistingFile(libCandidate)
        ) {
          return [libCandidate];
        }
      }
      throw new WorkflowCommandError(`Workflow file "${id}" not found.`);
    }

    if (id.includes("/") || id.includes("\\") || id.includes("..")) {
      throw new WorkflowCommandError(
        `Invalid workflow id "${id}". Workflow ids must match [A-Za-z0-9_-]+ and cannot contain path separators or "..".`,
      );
    }

    const candidatePath = path.resolve(libDir, `${id}.md`);
    if (!isStrictlyInsideDir(libDir, candidatePath)) {
      throw new WorkflowCommandError(
        `Invalid workflow id "${id}". Workflow ids must stay within ${WORKFLOWS_LIB_REL}/.`,
      );
    }

    if (WORKFLOW_ID_RE.test(id)) {
      if (!isExistingFile(candidatePath)) {
        throw new WorkflowCommandError(
          `Workflow "${id}" not found at ${WORKFLOWS_LIB_REL}/${id}.md.`,
        );
      }
      return [candidatePath];
    }

    if (isExistingFile(candidatePath)) {
      return [candidatePath];
    }

    throw new WorkflowCommandError(
      `Invalid workflow id "${id}". Workflow ids must match [A-Za-z0-9_-]+.`,
    );
  }

  // Default: validate active default workflow (.developer -> config.yaml -> .trellis/workflow.md)
  for (const configuredId of [
    readDeveloperWorkflowId(cwd),
    readConfigDefaultWorkflowId(cwd),
  ]) {
    if (configuredId && WORKFLOW_ID_RE.test(configuredId)) {
      const configuredPath = path.resolve(libDir, `${configuredId}.md`);
      if (
        isStrictlyInsideDir(libDir, configuredPath) &&
        isExistingFile(configuredPath)
      ) {
        return [configuredPath];
      }
    }
  }
  const globalWf = workflowFilePath(cwd);
  if (!isExistingFile(globalWf)) {
    throw new WorkflowCommandError(`${PATHS.WORKFLOW_GUIDE_FILE} not found.`);
  }
  return [globalWf];
}

/**
 * Validate one or all project workflow files against Trellis runtime contracts.
 */
export function runValidateWorkflowCommand(
  id: string | undefined,
  options: ValidateWorkflowCommandOptions = {},
): ValidateWorkflowCommandReport {
  const cwd = process.cwd();
  if (!fs.existsSync(path.join(cwd, DIR_NAMES.WORKFLOW))) {
    throw new WorkflowCommandError(
      "No .trellis/ directory found. Run `trellis init` first.",
    );
  }

  const strict = Boolean(options.strict);
  const targets = resolveValidationTargets(cwd, id, options);
  const results: WorkflowFileValidationSummary[] = targets.map((filePath) => {
    const relPath = path.relative(cwd, filePath).replace(/\\/g, "/");
    const res = validateWorkflowFile(filePath, { repoRoot: cwd });
    const fileOk = strict
      ? res.errors.length === 0 && res.warnings.length === 0
      : res.ok;
    return {
      path: relPath,
      ok: fileOk,
      errors: res.errors,
      warnings: res.warnings,
      capabilities: res.capabilities,
    };
  });

  const overallOk = results.every((r) => r.ok);
  const report: ValidateWorkflowCommandReport = {
    ok: overallOk,
    strict,
    results,
  };

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return report;
  }

  for (const r of results) {
    if (r.ok && r.warnings.length === 0) {
      console.log(chalk.green(`  ✓ ${r.path}`));
    } else if (r.ok) {
      console.log(
        chalk.yellow(
          `  ⚠ ${r.path} (${r.warnings.length} warning${r.warnings.length === 1 ? "" : "s"})`,
        ),
      );
    } else {
      console.log(
        chalk.red(
          `  ✗ ${r.path} (${r.errors.length} error${r.errors.length === 1 ? "" : "s"}, ${r.warnings.length} warning${r.warnings.length === 1 ? "" : "s"})`,
        ),
      );
    }
    for (const err of r.errors) {
      const loc = err.line !== undefined ? ` (line ${err.line})` : "";
      console.log(chalk.red(`    [ERROR] ${err.code}${loc}: ${err.message}`));
    }
    for (const warn of r.warnings) {
      const loc = warn.line !== undefined ? ` (line ${warn.line})` : "";
      console.log(
        chalk.yellow(`    [WARN]  ${warn.code}${loc}: ${warn.message}`),
      );
    }
  }

  return report;
}

/**
 * Distinct error class so `cli/index.ts` can format these as user errors
 * without dumping stack traces.
 */
export class WorkflowCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowCommandError";
  }
}

export async function runWorkflowCommand(
  options: WorkflowCommandOptions,
): Promise<void> {
  const cwd = process.cwd();
  if (!fs.existsSync(path.join(cwd, DIR_NAMES.WORKFLOW))) {
    throw new WorkflowCommandError(
      "No .trellis/ directory found. Run `trellis init` first.",
    );
  }

  // List mode — print and exit.
  if (options.list) {
    const { templates, errorMessage } = await listWorkflowTemplates({
      source: options.marketplace,
    });
    printListing(templates);
    printLibraryListing(cwd);
    if (errorMessage) {
      console.log(chalk.yellow(`⚠ ${errorMessage}`));
    }
    return;
  }

  // `--save <id>` populates the per-task variant library; it never composes
  // with the active-workflow write modes.
  if (options.save !== undefined) {
    if (options.template || options.createNew) {
      throw new WorkflowCommandError(
        "--save cannot be combined with --template or --create-new.",
      );
    }
    await saveWorkflowToLibrary(cwd, options.save, options);
    return;
  }

  // Resolve template id (non-interactive flag or interactive picker).
  let templateId = options.template;
  if (!templateId) {
    if (!isInteractive()) {
      throw new WorkflowCommandError(
        "No --template specified and stdin is not a TTY. Pass --template <id> or run interactively.",
      );
    }
    const { templates, errorMessage } = await listWorkflowTemplates({
      source: options.marketplace,
    });
    if (errorMessage) {
      console.log(chalk.yellow(`⚠ ${errorMessage}`));
    }
    const picked = await chooseTemplateInteractively(templates);
    if (!picked) {
      throw new WorkflowCommandError("No workflow template available.");
    }
    templateId = picked;
  }

  // Resolve content.
  let template: ResolvedWorkflowTemplate;
  try {
    template = await resolveWorkflowTemplate(templateId, {
      source: options.marketplace,
    });
  } catch (err) {
    if (err instanceof WorkflowResolveError) {
      throw new WorkflowCommandError(err.message);
    }
    throw err;
  }

  await writeWorkflow(cwd, template, options);

  // Best-effort warning: if the resolved workflow references
  // `.trellis/agents/<name>.md` files that don't exist on disk, point the user
  // at `trellis update` so `trellis channel spawn --agent <name>` doesn't fail
  // mid-session. Non-blocking; never errors a successful write.
  warnAboutMissingAgents(cwd, template.content);
}

function warnAboutMissingAgents(cwd: string, workflowContent: string): void {
  const missing = collectMissingAgents(cwd, workflowContent);
  if (missing.length === 0) return;
  process.stderr.write(
    chalk.yellow(
      `\n⚠ The selected workflow references .trellis/agents/{${missing.join(",")}}.md, but those files are not on disk.\n`,
    ) +
      chalk.yellow(
        `  Run \`trellis update\` to backfill the bundled agent definitions, or create them under ${PATHS.AGENTS}/.\n`,
      ),
  );
}
