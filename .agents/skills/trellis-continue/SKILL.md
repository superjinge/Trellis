---
name: trellis-continue
description: "Resume work on the current task. Loads the workflow Phase Index, figures out which phase/step to pick up at, then pulls the step-level detail via get_context.py --mode phase. Use when coming back to an in-progress task and you need to know what to do next."
---

# Continue Current Task

Resume work on the currently bound active task using the active workflow's continuation contract.

---

## Step 1: Load Current Context

```bash
python3 ./.trellis/scripts/get_context.py
```

Confirms: `## CURRENT TASK` binding, resolved `Workflow:`, git state, and recent commits.

## Step 2: Verify Current Task Binding

Inspect `## CURRENT TASK` from Step 1:

- If `## CURRENT TASK` is `(none)` (or reports a stale, ambiguous, or unreadable task state), **stop and report `no_current_task`** (or the exact resolver diagnostic).
- Do **not** create a task automatically and do **not** pick or guess a task from `## ACTIVE TASKS`.

## Step 3: Load the Workflow Continuation Contract

Once an active task is confirmed, load the continuation rules owned by the active workflow:

```bash
python3 ./.trellis/scripts/get_context.py --mode continuation --platform codex
```

- If this command exits non-zero with `invalid_continuation_contract`, **stop and report the exact error**. Do not fall back to any built-in or guessed route table.
- This command helps locate the next workflow step; it does not by itself authorize implementation or bypass planning review gates.

## Step 4: Follow the Contract and Load Step Detail

Follow the continuation contract returned in Step 3. When it directs you to a workflow step, load that step's detailed instructions on demand:

```bash
python3 ./.trellis/scripts/get_context.py --mode phase --step <X.Y> --platform codex
```

---

## Reference

Continuation rules and detailed phase steps live in the resolved active workflow reported by `get_context.py`. This command is a thin, workflow-neutral entry point.
