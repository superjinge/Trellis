# Design — `10-task-store-and-queue-linear-scan-elimination`

- **Owning Modules & Locality**: `.trellis/scripts/common/{tasks,task_store,task_queue,task_utils}.py` (+ template twins).
- **Depth & Deletion Test**: Centralizes active/archive directory traversal into one `TaskDirectorySnapshot` **Module** inside `tasks.py`, eliminating scattered `iterdir()` + `read_json_checked()` loops across callers. Purely in-process, lifetime = one CLI invocation (zero staleness risk).

## Technical Approach

1. **`TaskDirectorySnapshot`**:
   - Built once via `os.scandir(tasks_dir)` (avoids `stat()` per entry via `DirEntry.is_dir(follow_symlinks=False)`).
   - Indexes `tasks_by_name: dict[str, dict]`, `children_by_parent: dict[str, list[str]]`, and lazily-populated `archived_names: set[str]` (only scanned when a caller actually asks for archive membership!).
   - Note: `is_within_tasks_dir` verifies symlink containment cleanly using lexical path checks for non-symlink `DirEntry` entries.
2. **Eliminate `O(T^2)` Edge Reads**:
   - `_find_active_children` reads `children_by_parent` in `O(1)` from the snapshot instead of scanning every sibling `task.json`.
   - `children_progress` resolves counts in `O(deg(parent))` instead of re-opening child JSON files.
