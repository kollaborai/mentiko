// Native in-process SQLite task store.

import Database from "better-sqlite3";
import { existsSync, mkdirSync, readdirSync, rmSync } from "fs";
import { join, dirname } from "path";
import config from "../config";
import { attachmentTaskBlobDir } from "./task-attachment-types";
import { ISSUE_TYPE_PREFIX } from "./task-store-types";
import { TERMINAL_TASK_STATUSES, isTerminalTaskStatus } from "./task-status";
import type {
  TaskRecord,
  TaskDep,
  TaskComment,
  TaskListFilter,
  TaskCreateInput,
  TaskUpdateFields,
} from "./task-store-types";

export type {
  TaskRecord,
  TaskDep,
  TaskComment,
  TaskListFilter,
  TaskCreateInput,
  TaskUpdateFields,
};
export { ISSUE_TYPE_PREFIX };
export { TERMINAL_TASK_STATUSES, isTerminalTaskStatus } from "./task-status";

// ---------- connection management ----------

const connections = new Map<string, Database.Database>();

function getDb(namespaceId: string = "default"): Database.Database {
  let db = connections.get(namespaceId);
  if (db) return db;

  const dbPath = join(
    config.globalRoot,
    "namespaces",
    namespaceId,
    "data",
    "tasks.db"
  );
  mkdirSync(dirname(dbPath), { recursive: true });
  db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  // See tasks_revision_bump below: foreign-key actions (ON DELETE SET NULL on
  // tasks.parent_id) must be able to fire row triggers. Some SQLite versions
  // gate FK-action trigger firing behind this pragma; verified on 3.51.2 they
  // fire either way, but enabling it makes the child-revision bump guaranteed
  // regardless of engine build.
  db.pragma("recursive_triggers = ON");
  db.pragma("busy_timeout = 5000");
  runMigrations(db);
  connections.set(namespaceId, db);
  return db;
}

export function _getDb(namespaceId?: string): Database.Database {
  return getDb(namespaceId);
}

export function closeAll(): void {
  for (const db of connections.values()) {
    try { db.close(); } catch { /* already closed */ }
  }
  connections.clear();
}

// ---------- schema migrations ----------

function runMigrations(db: Database.Database): void {
  db.exec("CREATE TABLE IF NOT EXISTS _migrations (version INTEGER PRIMARY KEY)");
  const row = db.prepare("SELECT MAX(version) as v FROM _migrations").get() as { v: number | null } | undefined;
  const current = row?.v ?? 0;

  if (current < 1) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS id_counters (
        org_id TEXT NOT NULL,
        prefix TEXT NOT NULL,
        next_val INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (org_id, prefix)
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        workspace_id TEXT, -- nullable; scopes task to a workspace within the org (null = org-wide)
        title TEXT NOT NULL,
        description TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        priority INTEGER NOT NULL DEFAULT 2,
        issue_type TEXT NOT NULL DEFAULT 'task',
        owner TEXT DEFAULT '',
        assignee TEXT,
        parent_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        labels TEXT DEFAULT '[]',
        metadata TEXT DEFAULT '{}',
        acceptance_criteria TEXT,
        design TEXT,
        notes TEXT,
        estimated_minutes INTEGER,
        due_at TEXT,
        created_at TEXT NOT NULL,
        created_by TEXT DEFAULT '',
        updated_at TEXT NOT NULL,
        closed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_org ON tasks(org_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_org_status ON tasks(org_id, status);
      CREATE INDEX IF NOT EXISTS idx_tasks_org_type ON tasks(org_id, issue_type);
      CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_updated ON tasks(updated_at);

      CREATE TABLE IF NOT EXISTS task_dependencies (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        depends_on_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        type TEXT NOT NULL DEFAULT 'blocks',
        created_at TEXT NOT NULL,
        created_by TEXT DEFAULT '',
        PRIMARY KEY (task_id, depends_on_id)
      );

      CREATE INDEX IF NOT EXISTS idx_deps_depends_on ON task_dependencies(depends_on_id);

      CREATE TABLE IF NOT EXISTS task_comments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        author TEXT DEFAULT '',
        text TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_comments_task ON task_comments(task_id);

      INSERT INTO _migrations (version) VALUES (1);
    `);
  }

  // Issue #141: monotonic write counter. updated_at has millisecond precision
  // (now()), so two writes inside one ms produce identical strings and a
  // timestamp compare-and-set can be fooled. revision increments on every
  // tasks-row write, so taskUpdateIfUnchanged can guard on it instead.
  //
  // The bump lives in a DATABASE TRIGGER, not in application writers: any
  // statement that UPDATEs a tasks row without touching revision (raw SQL,
  // the startup repairs below, an old server binary writing this database
  // during a rollout/rollback, and the ON DELETE SET NULL that re-parents
  // children when a parent task is deleted) is bumped by the trigger, so a
  // writer cannot forget it. Exactly-one-bump semantics come from the WHEN
  // clause: a statement that already changed revision (NEW != OLD) is not
  // bumped again, and the trigger's own UPDATE (revision = OLD.revision + 1)
  // makes NEW != OLD for that inner statement too, so it cannot re-fire
  // itself -- recursive_triggers is therefore NOT required for recursion
  // safety here (it IS set on our connections for the FK-action path; see
  // getDb). Keyed on id, the table's PRIMARY KEY.
  //
  // Deliberately NOT a new _migrations row: the shared MAX(version) ladder is
  // also used by task-attachment-store.ts, which already claims version 2. A
  // versioned block here would make fresh DBs skip the attachments migration
  // (or vice versa). An idempotent column check cannot collide with it; the
  // IMMEDIATE transaction serializes concurrent first opens on the write lock.
  const addRevisionGuard = db.transaction(() => {
    const cols = db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "revision")) {
      db.exec("ALTER TABLE tasks ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
    }
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS tasks_revision_bump
      AFTER UPDATE ON tasks
      FOR EACH ROW
      WHEN NEW.revision = OLD.revision
      BEGIN
        UPDATE tasks SET revision = OLD.revision + 1 WHERE id = OLD.id;
      END;
      -- SQLite REPLACE deletes and reinserts the row, resetting revision and
      -- allowing an old snapshot to match again. Task ids are never reused;
      -- reject replacement rather than reintroduce that ABA race.
      CREATE TRIGGER IF NOT EXISTS tasks_reject_replace
      BEFORE INSERT ON tasks
      FOR EACH ROW
      WHEN EXISTS (SELECT 1 FROM tasks WHERE id = NEW.id)
      BEGIN
        SELECT RAISE(ABORT, 'task ids cannot be replaced');
      END;
    `);
  });
  addRevisionGuard.immediate();

  // Invariant repair (idempotent, runs once per process per namespace): any
  // task with no workspace_id whose parent IS workspace-scoped inherits the
  // parent's workspace_id. Backfills the orphan class produced by older
  // generators that didn't thread workspace_id. Leaves intentionally-global
  // tasks (no parent, or parent also unscoped) NULL.
  db.exec(`
    UPDATE tasks
    SET workspace_id = (
      SELECT p.workspace_id FROM tasks p WHERE p.id = tasks.parent_id
    )
    WHERE workspace_id IS NULL
      AND parent_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM tasks p
        WHERE p.id = tasks.parent_id AND p.workspace_id IS NOT NULL
      )
  `);

  // Repair lifecycle drift from older writers that only treated `closed` as
  // terminal. Every terminal task must have a close timestamp, and reopened
  // work must not retain one; otherwise default lists, dependency readiness,
  // and UI receipts disagree about whether the task is done.
  const terminalPlaceholders = TERMINAL_TASK_STATUSES.map(() => "?").join(", ");
  db.prepare(`
    UPDATE tasks
    SET closed_at = COALESCE(NULLIF(closed_at, ''), updated_at)
    WHERE status IN (${terminalPlaceholders})
      AND (closed_at IS NULL OR closed_at = '')
  `).run(...TERMINAL_TASK_STATUSES);
  db.prepare(`
    UPDATE tasks
    SET closed_at = NULL
    WHERE status NOT IN (${terminalPlaceholders})
      AND closed_at IS NOT NULL
  `).run(...TERMINAL_TASK_STATUSES);

  // One generation job owns exactly one root side effect. Subtasks share the
  // job id but use role=subtask, so they are intentionally excluded. This
  // database boundary closes the concurrent callback/recovery race that a
  // read-before-write scan alone cannot prevent.
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_generation_job_root
    ON tasks(org_id, json_extract(metadata, '$.task_generation_job_id'))
    WHERE json_extract(metadata, '$.task_generation_job_id') IS NOT NULL
      AND json_extract(metadata, '$.task_generation_role') IN ('parent', 'decision')
  `);

  // Chain-contract Track C: task-creation-service.ts idempotency replay guard.
  // A caller-supplied or agent-derived idempotency key is stamped into
  // metadata.idempotency_key on create; this closes the same race the index
  // above closes for generation jobs -- two concurrent creates with the same
  // key can't both win, the loser's INSERT throws and the service re-queries
  // to return the winner's row instead of a duplicate.
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_idempotency_key
    ON tasks(org_id, json_extract(metadata, '$.idempotency_key'))
    WHERE json_extract(metadata, '$.idempotency_key') IS NOT NULL
  `);
}

// ---------- ID generation ----------

function generateId(db: Database.Database, _orgId: string, issueType: string): string {
  const prefix = ISSUE_TYPE_PREFIX[issueType] || "TASK";
  // global counter (not per-org) so IDs are unique across the entire namespace db
  const stmt = db.prepare(`
    INSERT INTO id_counters (org_id, prefix, next_val)
    VALUES ('_global', ?, 2)
    ON CONFLICT (org_id, prefix) DO UPDATE SET next_val = next_val + 1
    RETURNING next_val - 1 as val
  `);
  const row = stmt.get(prefix) as { val: number };
  return `${prefix}-${String(row.val).padStart(3, "0")}`;
}

// ---------- row helpers ----------

interface RawTaskRow {
  id: string;
  org_id: string;
  workspace_id: string | null;
  title: string;
  description: string;
  status: string;
  priority: number;
  issue_type: string;
  owner: string;
  assignee: string | null;
  parent_id: string | null;
  labels: string;
  metadata: string;
  acceptance_criteria: string | null;
  design: string | null;
  notes: string | null;
  estimated_minutes: number | null;
  due_at: string | null;
  created_at: string;
  created_by: string;
  updated_at: string;
  closed_at: string | null;
  revision: number;
}

function rowToTaskRecord(row: RawTaskRow): TaskRecord {
  let labels: string[] = [];
  try { labels = JSON.parse(row.labels); } catch { /* empty */ }

  let metadata: Record<string, unknown> = {};
  try { metadata = JSON.parse(row.metadata); } catch { /* empty */ }

  return { ...row, labels, metadata };
}

function now(): string {
  return new Date().toISOString();
}

// ---------- CRUD ----------

// Row cap used when a caller doesn't bound the query itself (e.g. the web UI's
// full task list). Bounded consumers (MCP list endpoint) pass filter.limit.
const DEFAULT_TASK_LIMIT = 500;

// Shared WHERE builder for taskList / taskCount so the two queries can't drift
// (a mismatch would make has_more lie). Returns the clause (without "WHERE")
// and its bind params.
function buildTaskWhere(
  orgId: string,
  filter: TaskListFilter | undefined,
  workspaceId?: string,
): { clause: string; params: unknown[] } {
  const conditions: string[] = ["org_id = ?"];
  const params: unknown[] = [orgId];

  if (workspaceId) {
    conditions.push("workspace_id = ?");
    params.push(workspaceId);
  }

  if (filter?.status && filter.status !== "all") {
    conditions.push("status = ?");
    params.push(filter.status);
  } else if (!filter?.status) {
    conditions.push(`status NOT IN (${TERMINAL_TASK_STATUSES.map(() => "?").join(", ")})`);
    params.push(...TERMINAL_TASK_STATUSES);
  }

  if (filter?.issue_type && filter.issue_type !== "all") {
    conditions.push("issue_type = ?");
    params.push(filter.issue_type);
  }

  if (filter?.assignee) {
    conditions.push("assignee = ?");
    params.push(filter.assignee);
  }

  if (filter?.query) {
    conditions.push("title LIKE ?");
    params.push(`%${filter.query}%`);
  }

  return { clause: conditions.join(" AND "), params };
}

export function taskList(
  orgId: string,
  filter?: TaskListFilter,
  workspaceId?: string,
  namespaceId?: string
): TaskRecord[] {
  const db = getDb(namespaceId);
  const where = buildTaskWhere(orgId, filter, workspaceId);

  const limit = filter?.limit ?? DEFAULT_TASK_LIMIT;
  const offset = filter?.offset ?? 0;
  const sql = `SELECT * FROM tasks WHERE ${where.clause} ORDER BY updated_at DESC LIMIT ? OFFSET ?`;
  const rows = db.prepare(sql).all(...where.params, limit, offset) as RawTaskRow[];
  if (rows.length === 0) return [];

  const ids = rows.map((r) => r.id);
  const ph = ids.map(() => "?").join(",");

  const depCounts = db
    .prepare(`SELECT task_id, COUNT(*) as cnt FROM task_dependencies WHERE task_id IN (${ph}) GROUP BY task_id`)
    .all(...ids) as Array<{ task_id: string; cnt: number }>;
  const depMap = new Map(depCounts.map((r) => [r.task_id, r.cnt]));

  const dntCounts = db
    .prepare(`SELECT depends_on_id, COUNT(*) as cnt FROM task_dependencies WHERE depends_on_id IN (${ph}) GROUP BY depends_on_id`)
    .all(...ids) as Array<{ depends_on_id: string; cnt: number }>;
  const dntMap = new Map(dntCounts.map((r) => [r.depends_on_id, r.cnt]));

  const cmtCounts = db
    .prepare(`SELECT task_id, COUNT(*) as cnt FROM task_comments WHERE task_id IN (${ph}) GROUP BY task_id`)
    .all(...ids) as Array<{ task_id: string; cnt: number }>;
  const cmtMap = new Map(cmtCounts.map((r) => [r.task_id, r.cnt]));

  return rows.map((row) => {
    const record = rowToTaskRecord(row);
    record.dependency_count = depMap.get(row.id) ?? 0;
    record.dependent_count = dntMap.get(row.id) ?? 0;
    record.comment_count = cmtMap.get(row.id) ?? 0;
    return record;
  });
}

// Total count of rows matching the same filter (ignores limit/offset).
// Pair with taskList() to compute has_more for paginated consumers.
export function taskCount(
  orgId: string,
  filter?: TaskListFilter,
  workspaceId?: string,
  namespaceId?: string
): number {
  const db = getDb(namespaceId);
  const where = buildTaskWhere(orgId, filter, workspaceId);
  const row = db
    .prepare(`SELECT COUNT(*) as cnt FROM tasks WHERE ${where.clause}`)
    .get(...where.params) as { cnt: number } | undefined;
  return row?.cnt ?? 0;
}

export function taskGet(
  orgId: string,
  id: string,
  namespaceId?: string
): TaskRecord | null {
  const db = getDb(namespaceId);
  const row = db.prepare("SELECT * FROM tasks WHERE id = ? AND org_id = ?").get(id, orgId) as RawTaskRow | undefined;
  if (!row) return null;

  const record = rowToTaskRecord(row);

  record.dependencies = (db.prepare(`
    SELECT d.task_id, d.depends_on_id, d.type, d.created_at, d.created_by,
           t.title, t.status, t.priority, t.issue_type
    FROM task_dependencies d
    LEFT JOIN tasks t ON t.id = d.depends_on_id
    WHERE d.task_id = ?
  `).all(id) as Array<{ task_id: string; depends_on_id: string; type: string; created_at: string; created_by: string; title: string; status: string; priority: number; issue_type: string }>).map((d) => ({
    id: d.depends_on_id,
    task_id: d.task_id,
    depends_on_id: d.depends_on_id,
    type: d.type,
    created_at: d.created_at,
    created_by: d.created_by,
    title: d.title,
    status: d.status,
    priority: d.priority,
    issue_type: d.issue_type,
  }));

  record.dependents = (db.prepare(`
    SELECT d.task_id, d.depends_on_id, d.type, d.created_at, d.created_by,
           t.title, t.status, t.priority, t.issue_type
    FROM task_dependencies d
    LEFT JOIN tasks t ON t.id = d.task_id
    WHERE d.depends_on_id = ?
  `).all(id) as Array<{ task_id: string; depends_on_id: string; type: string; created_at: string; created_by: string; title: string; status: string; priority: number; issue_type: string }>).map((d) => ({
    id: d.task_id,
    task_id: d.task_id,
    depends_on_id: d.depends_on_id,
    type: d.type,
    created_at: d.created_at,
    created_by: d.created_by,
    title: d.title,
    status: d.status,
    priority: d.priority,
    issue_type: d.issue_type,
  }));

  record.dependency_count = record.dependencies.length;
  record.dependent_count = record.dependents.length;
  const cc = db.prepare("SELECT COUNT(*) as cnt FROM task_comments WHERE task_id = ?").get(id) as { cnt: number };
  record.comment_count = cc.cnt;

  return record;
}

export function taskCreate(
  orgId: string,
  input: TaskCreateInput,
  namespaceId?: string
): TaskRecord {
  const db = getDb(namespaceId);
  const issueType = input.issue_type || "task";
  const id = generateId(db, orgId, issueType);
  const timestamp = now();

  // Workspace fallback: a child created without an explicit workspace inherits
  // its parent's workspace_id. This keeps generated/sub tasks from being
  // orphaned out of the workspace-scoped /tasks view (workspace_id NULL). Only
  // applied when the caller left workspace_id unset.
  let workspaceId = input.workspace_id;
  if (workspaceId === undefined && input.parent_id) {
    const parent = db.prepare("SELECT workspace_id FROM tasks WHERE id = ? AND org_id = ?")
      .get(input.parent_id, orgId) as { workspace_id: string | null } | undefined;
    if (parent?.workspace_id) workspaceId = parent.workspace_id;
  }

  // TODO(auto-run write boundary): stamp the workspace default here so no producer
  // has to remember. Every producer that creates a workspace-scoped task WITHOUT
  // setting metadata.auto_run -- decision plans (decision-resolution.ts:273), MCP
  // create_task (ops/tasks/route.ts:202), event-artifact follow-ups
  // (event-artifact-actions.ts:72), task-decision-link.ts:60 -- is born auto-run-less,
  // so a workspace-default-ON task (e.g. TASK-205) never admits. When workspaceId is
  // set, metadata.auto_run is absent, and issueType !== "epic", stamp:
  //   metadata.auto_run = resolveTaskAutoRunDefault({ namespaceId, orgId, workspacePath: workspaceId })
  // which makes all those producers no-ops.
  // The READ side is already the single source and MUST be reused (do NOT add a
  // second resolver): resolveAutoRunState() in lib/tasks/auto-run-state.ts is wired
  // into canAdmitAutoRun, getAutoRunCandidates, toTask, and the task header, and it
  // resolves-on-read for already-created tasks so no data migration is needed.

  db.prepare(`
    INSERT INTO tasks (id, org_id, workspace_id, title, description, status, priority,
      issue_type, owner, assignee, parent_id, labels, metadata,
      acceptance_criteria, design, notes, estimated_minutes, due_at,
      created_at, created_by, updated_at)
    VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, orgId,
    workspaceId ?? null,
    input.title,
    input.description ?? "",
    input.priority ?? 2,
    issueType,
    input.owner ?? "",
    input.assignee ?? null,
    input.parent_id ?? null,
    JSON.stringify(input.labels ?? []),
    JSON.stringify(input.metadata ?? {}),
    input.acceptance_criteria ?? null,
    input.design ?? null,
    input.notes ?? null,
    input.estimated_minutes ?? null,
    input.due_at ?? null,
    timestamp,
    input.created_by ?? "",
    timestamp,
  );

  return taskGet(orgId, id, namespaceId)!;
}

// Shared SET-clause builder for every field-level tasks write (taskUpdate and
// taskUpdateIfUnchanged use the same one so their handling cannot drift).
// Excludes updated_at / revision — callers add those per write semantics.
function buildTaskSetClause(fields: TaskUpdateFields, timestamp: string): {
  sets: string[];
  params: unknown[];
} {
  const sets: string[] = [];
  const params: unknown[] = [];

  if (fields.title !== undefined) { sets.push("title = ?"); params.push(fields.title); }
  if (fields.description !== undefined) { sets.push("description = ?"); params.push(fields.description); }
  if (fields.status !== undefined) {
    sets.push("status = ?"); params.push(fields.status);
    if (isTerminalTaskStatus(fields.status)) { sets.push("closed_at = ?"); params.push(timestamp); }
    else { sets.push("closed_at = NULL"); }
  }
  if (fields.priority !== undefined) { sets.push("priority = ?"); params.push(fields.priority); }
  if (fields.assignee !== undefined) { sets.push("assignee = ?"); params.push(fields.assignee); }
  if (fields.acceptance_criteria !== undefined) { sets.push("acceptance_criteria = ?"); params.push(fields.acceptance_criteria); }
  if (fields.design !== undefined) { sets.push("design = ?"); params.push(fields.design); }
  if (fields.notes !== undefined) { sets.push("notes = ?"); params.push(fields.notes); }
  if (fields.labels !== undefined) { sets.push("labels = ?"); params.push(JSON.stringify(fields.labels)); }
  if (fields.metadata !== undefined) { sets.push("metadata = ?"); params.push(JSON.stringify(fields.metadata)); }
  if (fields.estimated_minutes !== undefined) { sets.push("estimated_minutes = ?"); params.push(fields.estimated_minutes); }
  if (fields.due_at !== undefined) { sets.push("due_at = ?"); params.push(fields.due_at); }
  if (fields.workspace_id !== undefined) { sets.push("workspace_id = ?"); params.push(fields.workspace_id); }

  return { sets, params };
}

/**
 * Unconditional update retained for existing non-lifecycle callers.
 * @deprecated Migrate snapshot-based writes to taskUpdateIfUnchanged with the
 * revision that informed the change; use taskMutateMetadata for metadata
 * changes that can be recomputed safely on retry. Handle each failure reason.
 */
export function taskUpdate(
  orgId: string,
  id: string,
  fields: TaskUpdateFields,
  namespaceId?: string
): void {
  const db = getDb(namespaceId);
  const timestamp = now();
  const { sets, params } = buildTaskSetClause(fields, timestamp);

  params.push(id, orgId);
  // revision is bumped by the tasks_revision_bump trigger, not here: every
  // tasks-row UPDATE gets exactly one bump regardless of who wrote it.
  db.prepare(`
    UPDATE tasks
    SET updated_at = ?${sets.length ? ", " + sets.join(", ") : ""}
    WHERE id = ? AND org_id = ?
  `).run(timestamp, ...params);
}

/**
 * Compare-and-set field update for issue #141 (rule 5, one writer per record):
 * the write lands only if the row's revision still equals expectedRevision
 * (the revision the caller read). Returns a discriminated conflict or missing
 * result if the update cannot be applied.
 *
 * Guards on `revision`, not updated_at: now() has millisecond precision, so
 * two writes inside one millisecond produce identical updated_at strings and a
 * timestamp guard would let a stale write through. revision increments on
 * every tasks-row UPDATE via the tasks_revision_bump trigger (application
 * writers, raw SQL, startup repairs, old binaries during a rollout/rollback,
 * and the ON DELETE SET NULL child update alike), so it can never collide
 * across distinct writes.
 *
 * Callers should supply the revision of the snapshot on which their decision
 * was based, and either re-evaluate on conflict or record why they gave up.
 */
export type TaskWriteResult =
  | { ok: true; version: number; updatedAt: string }
  | { ok: false; reason: "conflict"; currentVersion: number }
  | { ok: false; reason: "not_found" };

export function taskUpdateIfUnchanged(
  orgId: string,
  id: string,
  expectedRevision: number,
  fields: TaskUpdateFields,
  namespaceId?: string
): TaskWriteResult {
  const db = getDb(namespaceId);
  const timestamp = now();
  const { sets, params } = buildTaskSetClause(fields, timestamp);

  params.push(id, orgId, expectedRevision);
  // The trigger bumps revision exactly once (see runMigrations).
  const result = db.prepare(`
    UPDATE tasks
    SET updated_at = ?${sets.length ? ", " + sets.join(", ") : ""}
    WHERE id = ? AND org_id = ? AND revision = ?
  `).run(timestamp, ...params);
  if (result.changes > 0) return { ok: true, version: expectedRevision + 1, updatedAt: timestamp };
  const current = db.prepare("SELECT revision FROM tasks WHERE id = ? AND org_id = ?").get(id, orgId) as { revision: number } | undefined;
  return current ? { ok: false, reason: "conflict", currentVersion: current.revision } : { ok: false, reason: "not_found" };
}

// taskMutateMetadata retry budget: default when maxAttempts is absent or
// invalid, and the hard ceiling a caller cannot raise.
const MUTATE_DEFAULT_ATTEMPTS = 3;
const MUTATE_MAX_ATTEMPTS = 10;

/**
 * Read-modify-write metadata loop for issue #141: reads the task, lets
 * `mutate(currentMetadata, task)` compute the new metadata (return null for
 * "no change wanted"), and writes it with taskUpdateIfUnchanged. On a lost
 * race (another writer bumped revision in between) it re-reads and calls
 * `mutate` again, up to maxAttempts. `mutate` must be pure with respect to
 * the store — no reads or writes of its own — or the retry loop cannot
 * reason about what changed.
 *
 * Guard coverage contract: the `task` passed to `mutate` carries ONLY fields
 * covered by the revision guard — the core tasks row (metadata included).
 * The dependency/comment-derived fields (dependencies, dependents,
 * dependency_count, dependent_count, comment_count) are stripped because
 * task_dependencies / task_comments writes do NOT bump the task's revision,
 * so decisions based on them could be stale even when the CAS lands. Do not
 * widen the guard to those tables; re-read them explicitly if needed.
 *
 * maxAttempts accepts a finite positive integer only, clamped to a hard
 * ceiling of 10: anything else (absent, NaN, Infinity, fractional, 0,
 * negative) falls back to the default of 3. The retry loop is therefore
 * always bounded.
 *
 * Returns { ok: true, task, version } after a landed write or a null/no-change
 * decision; failures distinguish a missing task from retry exhaustion. The
 * returned task holds the values THIS call wrote (read snapshot + new
 * metadata + the revision the write bumped to), NOT a re-read: another
 * writer or a delete may have landed since, and a re-read would return its
 * state (or nothing) rather than what we did. updated_at is the timestamp
 * actually written by the guarded update.
 */
export function taskMutateMetadata(
  orgId: string,
  id: string,
  mutate: (
    currentMetadata: Record<string, unknown>,
    task: TaskRecord
  ) => Record<string, unknown> | null,
  namespaceId?: string,
  options?: { maxAttempts?: number }
): { ok: true; task: TaskRecord; version: number } | { ok: false; reason: "not_found" | "retries_exhausted"; currentVersion?: number; task?: never } {
  const requested = options?.maxAttempts;
  const maxAttempts =
    typeof requested === "number" &&
    Number.isInteger(requested) &&
    Number.isFinite(requested) &&
    requested >= 1
      ? Math.min(requested, MUTATE_MAX_ATTEMPTS)
      : MUTATE_DEFAULT_ATTEMPTS;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const task = taskGet(orgId, id, namespaceId);
    if (!task || task.revision === undefined) return { ok: false, reason: "not_found" };

    // Strip fields the revision guard does not cover (see doc comment).
    const guarded: TaskRecord = { ...task };
    delete guarded.dependencies;
    delete guarded.dependents;
    delete guarded.dependency_count;
    delete guarded.dependent_count;
    delete guarded.comment_count;

    const next = mutate(task.metadata, guarded);
    if (next === null) return { ok: true, task: guarded, version: task.revision };

    const landed = taskUpdateIfUnchanged(
      orgId,
      id,
      task.revision,
      { metadata: next },
      namespaceId
    );
    if (landed.ok) {
      return { ok: true, task: { ...guarded, metadata: next, revision: landed.version, updated_at: landed.updatedAt }, version: landed.version };
    }
    if (landed.reason === "not_found") return landed;
  }
  return { ok: false, reason: "retries_exhausted", currentVersion: taskGet(orgId, id, namespaceId)?.revision };
}

export function taskClaimMetadataKeyIfUnset(
  orgId: string,
  id: string,
  key: string,
  metadata: Record<string, unknown>,
  namespaceId?: string,
  options?: {
    metadataNumberLessThan?: { key: string; value: number };
    expectedRevision?: number;
  },
): boolean {
  let claimed = false;
  let stale = false;
  const result = taskMutateMetadata(orgId, id, (current, task) => {
    claimed = false;
    stale = options?.expectedRevision !== undefined && task.revision !== options.expectedRevision;
    if (stale) return null;
    if (current[key] !== undefined && current[key] !== null) return null;
    if (options?.metadataNumberLessThan) {
      const value = current[options.metadataNumberLessThan.key];
      const number = typeof value === "boolean" ? Number(value)
        : typeof value === "number" ? Math.trunc(value)
          : parseInt(String(value), 10) || 0;
      if (number >= options.metadataNumberLessThan.value) return null;
    }
    claimed = true;
    return { ...current, ...metadata };
  }, namespaceId);
  if (!result.ok) {
    console.warn(`[task-claim] claim for task ${id} not applied: ${result.reason}`);
    return false;
  }
  if (stale) console.warn(`[task-claim] claim for task ${id} not applied: conflict`);
  return claimed;
}

/**
 * Read existing task metadata and merge with new fields.
 * Prevents the common bug where callers overwrite the entire metadata
 * column (losing chain_id, chain_name, etc.) when they only meant to
 * update run status fields.
 */
export function taskMergeMeta(
  orgId: string,
  id: string,
  fields: Record<string, unknown>,
  namespaceId?: string
): void {
  const result = taskMutateMetadata(orgId, id, (current) => ({
    ...current,
    ...fields,
  }), namespaceId);
  if (!result.ok) {
    console.error(`[taskMergeMeta] metadata update failed for task ${id}: ${result.reason}`);
  }
}

/** Apply run outcome fields only while the task still points to that run. */
export function taskMergeRunMeta(
  orgId: string, id: string, runId: string, fields: Record<string, unknown>,
  writer: string, namespaceId?: string,
): boolean {
  let superseded = false;
  const result = taskMutateMetadata(orgId, id, (current) => {
    superseded = current.last_run_id !== runId;
    return superseded ? null : { ...current, ...fields };
  }, namespaceId);
  if (!result.ok || superseded) {
    console.warn(`[${writer}] run metadata for task ${id} not applied: ${result.ok ? "run superseded" : result.reason}`);
    return false;
  }
  return true;
}

export function taskClose(
  orgId: string,
  id: string,
  _reason?: string,
  namespaceId?: string
): void {
  const db = getDb(namespaceId);
  const timestamp = now();
  db.prepare(
    "UPDATE tasks SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ? AND org_id = ?"
  ).run(timestamp, timestamp, id, orgId);
}

export function taskDelete(
  orgId: string,
  id: string,
  namespaceId?: string
): void {
  const db = getDb(namespaceId);
  const safeId = validateTaskId(id);
  const ns = namespaceId ?? "default";
  // FEAT-001/TASK-005: capture blob placement BEFORE the delete -- the FK
  // cascade wipes task_attachments rows (and their paths) together with the
  // task row, so the cleanup anchor must be fixed first. The table may not
  // exist in namespaces that never ran the attachment migration; treat that
  // as "no attachments".
  const namespaceRoot = join(config.globalRoot, "namespaces", ns);
  const blobDir = attachmentTaskBlobDir(namespaceRoot, orgId, safeId);
  let attachmentRows: Array<{ id: string; stored_filename: string }> = [];
  try {
    attachmentRows = db.prepare(
      "SELECT id, stored_filename FROM task_attachments WHERE task_id = ? AND org_id = ?"
    ).all(safeId, orgId) as Array<{ id: string; stored_filename: string }>;
  } catch {
    // task_attachments not migrated in this namespace -> nothing to clean
  }
  // remove dependencies first
  db.prepare("DELETE FROM task_dependencies WHERE task_id = ? OR depends_on_id = ?").run(safeId, safeId);
  // remove comments
  db.prepare("DELETE FROM task_comments WHERE task_id = ?").run(safeId);
  // remove the task (attachment rows go with it via ON DELETE CASCADE)
  db.prepare("DELETE FROM tasks WHERE id = ? AND org_id = ?").run(safeId, orgId);
  // AFTER the row is gone: drop the task's blob dir -- one anchor covers every
  // attachment. Failure is non-fatal; the sweep below retries it.
  if (attachmentRows.length > 0 || existsSync(blobDir)) {
    try {
      rmSync(blobDir, { recursive: true, force: true });
    } catch (err) {
      console.warn(`taskDelete: could not remove attachment blobs at ${blobDir}:`, err);
    }
  }
  // unconditional post-delete sweep: also reaps pre-existing orphans in this org
  sweepOrphanAttachmentBlobs(ns, orgId);
}

// ---------- attachment blob GC (FEAT-001/TASK-005) ----------

/** namespaces whose init-time orphan sweep already ran in this process */
const attachmentInitSwept = new Set<string>();

/** tree root for task attachment blobs, derived via the contract helpers only */
function taskAttachmentsTreeRoot(namespaceRoot: string, orgId?: string): string {
  // empty segments collapse inside attachmentTaskBlobDir, so this yields
  // {namespaceRoot}/data/task-attachments[/orgId]
  return orgId
    ? attachmentTaskBlobDir(namespaceRoot, orgId, "")
    : attachmentTaskBlobDir(namespaceRoot, "", "");
}

const TASK_ID_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/**
 * Remove attachment blob dirs whose task no longer exists. Returns the number
 * of orphaned task dirs removed. Entries that are not valid task ids are left
 * untouched (conservative: never delete what we cannot attribute).
 */
export function sweepOrphanAttachmentBlobs(namespaceId = "default", orgId?: string): number {
  const db = getDb(namespaceId);
  const namespaceRoot = join(config.globalRoot, "namespaces", namespaceId);
  const treeRoot = taskAttachmentsTreeRoot(namespaceRoot);
  if (!existsSync(treeRoot)) return 0;

  const hasTask = db.prepare("SELECT 1 FROM tasks WHERE id = ? LIMIT 1");
  let removed = 0;
  const orgDirs = orgId ? [orgId] : readdirSync(treeRoot);
  for (const org of orgDirs) {
    const orgDir = join(treeRoot, org);
    let taskDirs: string[];
    try {
      taskDirs = readdirSync(orgDir);
    } catch {
      continue; // org entry is not a listable dir
    }
    for (const taskId of taskDirs) {
      if (!TASK_ID_DIR_RE.test(taskId)) continue; // unattributable -- keep
      if (hasTask.get(taskId)) continue; // task still exists -- keep
      try {
        rmSync(join(orgDir, taskId), { recursive: true, force: true });
        removed++;
      } catch (err) {
        console.warn(`sweepOrphanAttachmentBlobs: could not remove ${join(orgDir, taskId)}:`, err);
      }
    }
  }
  return removed;
}

/**
 * Init-time orphan sweep, guarded to run at most once per namespace per
 * process. The portal dev server re-inits stores on hot reload; without the
 * guard every store construction would rescan the attachment tree.
 */
export function sweepOrphanAttachmentBlobsOnce(namespaceId = "default"): void {
  if (attachmentInitSwept.has(namespaceId)) return;
  attachmentInitSwept.add(namespaceId);
  try {
    sweepOrphanAttachmentBlobs(namespaceId);
  } catch {
    // init sweep is best-effort; post-delete sweeps remain the backstop
  }
}

// ---------- dependencies ----------

// ---------- dependencies ----------

/**
 * Typed error: the requested dependency edge would deadlock the task graph.
 * `reason: "self"` — a task cannot depend on itself.
 * `reason: "cycle"` — dependsOnId already (transitively) depends on taskId.
 */
export class TaskDependencyCycleError extends Error {
  readonly taskId: string;
  readonly dependsOnId: string;
  readonly reason: "self" | "cycle";
  constructor(taskId: string, dependsOnId: string, reason: "self" | "cycle") {
    super(
      reason === "self"
        ? `task ${taskId} cannot depend on itself`
        : `dependency ${taskId} -> ${dependsOnId} would create a cycle (${dependsOnId} already depends on ${taskId})`
    );
    this.name = "TaskDependencyCycleError";
    this.taskId = taskId;
    this.dependsOnId = dependsOnId;
    this.reason = reason;
  }
}

/**
 * Adding taskId -> dependsOnId closes a cycle iff taskId is already reachable
 * from dependsOnId through existing depends-on edges (org-scoped).
 * ponytail: iterative DFS over the edge list; a recursive CTE if graphs get deep.
 */
function dependencyCycleReason(
  db: Database.Database,
  orgId: string,
  taskId: string,
  dependsOnId: string,
): "self" | "cycle" | null {
  if (taskId === dependsOnId) return "self";
  const dependsOnOf = db.prepare(`
    SELECT d.depends_on_id
    FROM task_dependencies d
    JOIN tasks t ON t.id = d.task_id AND t.org_id = ?
    WHERE d.task_id = ?
  `);
  const visited = new Set<string>([dependsOnId]);
  const stack = [dependsOnId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === taskId) return "cycle";
    const rows = dependsOnOf.all(orgId, current) as Array<{ depends_on_id: string }>;
    for (const row of rows) {
      if (!visited.has(row.depends_on_id)) {
        visited.add(row.depends_on_id);
        stack.push(row.depends_on_id);
      }
    }
  }
  return null;
}

/** Read-only check: would taskAddDep(taskId, dependsOnId) reject as a cycle? */
export function taskDepWouldCycle(
  orgId: string,
  taskId: string,
  dependsOnId: string,
  namespaceId?: string
): boolean {
  return dependencyCycleReason(getDb(namespaceId), orgId, taskId, dependsOnId) !== null;
}

export function taskAddDep(
  orgId: string,
  taskId: string,
  dependsOnId: string,
  namespaceId?: string,
  workspaceId?: string
): void {
  const db = getDb(namespaceId);
  // ONE write transaction (BEGIN IMMEDIATE) around endpoint validation,
  // traversal and insert: two connections inserting A->B and B->A serialize
  // on the write lock and exactly one succeeds. Nested inside another
  // transaction (generated-task import) this degrades to a savepoint, which
  // is safe — the outer transaction already owns the write path.
  const addDependency = db.transaction((tid: string, did: string, wsId?: string) => {
    const t1 = db.prepare("SELECT id, workspace_id FROM tasks WHERE id = ? AND org_id = ?").get(tid, orgId) as { id: string; workspace_id: string | null } | undefined;
    const t2 = db.prepare("SELECT id, workspace_id FROM tasks WHERE id = ? AND org_id = ?").get(did, orgId) as { id: string; workspace_id: string | null } | undefined;
    if (!t1 || !t2) throw new Error("Task not found or org mismatch");
    if (wsId && (t1.workspace_id !== wsId || t2.workspace_id !== wsId)) {
      throw new Error("Task not found in workspace");
    }
    const reason = dependencyCycleReason(db, orgId, tid, did);
    if (reason) throw new TaskDependencyCycleError(tid, did, reason);
    db.prepare(
      "INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_id, type, created_at) VALUES (?, ?, 'blocks', ?)"
    ).run(tid, did, now());
  });
  addDependency.immediate(taskId, dependsOnId, workspaceId);
}

/**
 * Valid follow-up ids for a decision-blocked parent (issue #113): drop
 * empty/duplicate entries, the parent itself, ids that don't resolve in this
 * org, and any candidate the parent cannot wait on without deadlocking
 * (a task that already, directly or transitively, depends on the parent).
 * Both the live resolution path and the recovery path filter through this
 * BEFORE the lifecycle reducer runs, so followup_task_ids /
 * blocked_by_task_ids only ever list blockers that can complete.
 */
export function selectFollowUpTaskIds(input: {
  orgId: string;
  parentTaskId: string;
  candidates: readonly unknown[];
  namespaceId?: string;
}): string[] {
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const candidate of input.candidates) {
    if (typeof candidate !== "string" || candidate.length === 0) continue;
    if (candidate === input.parentTaskId || seen.has(candidate)) continue;
    seen.add(candidate);
    if (!taskGet(input.orgId, candidate, input.namespaceId)) continue;
    if (taskDepWouldCycle(input.orgId, input.parentTaskId, candidate, input.namespaceId)) continue;
    valid.push(candidate);
  }
  return valid;
}

export function taskRemoveDep(
  orgId: string,
  taskId: string,
  dependsOnId: string,
  namespaceId?: string
): void {
  const db = getDb(namespaceId);
  const t = db.prepare("SELECT id FROM tasks WHERE id = ? AND org_id = ?").get(taskId, orgId);
  if (!t) throw new Error("Task not found or org mismatch");

  db.prepare(
    "DELETE FROM task_dependencies WHERE task_id = ? AND depends_on_id = ?"
  ).run(taskId, dependsOnId);
}

export function taskGetAllDeps(
  orgId: string,
  namespaceId?: string
): Array<{ task_id: string; depends_on_id: string; type: string }> {
  const db = getDb(namespaceId);
  return db.prepare(`
    SELECT d.task_id, d.depends_on_id, d.type
    FROM task_dependencies d
    JOIN tasks t ON t.id = d.task_id AND t.org_id = ?
  `).all(orgId) as Array<{ task_id: string; depends_on_id: string; type: string }>;
}

export function taskDepsAllClosed(
  orgId: string,
  taskId: string,
  namespaceId?: string
): boolean {
  const db = getDb(namespaceId);
  const terminalPlaceholders = TERMINAL_TASK_STATUSES.map(() => "?").join(", ");
  const row = db.prepare(`
    SELECT COUNT(*) as cnt FROM task_dependencies d
    JOIN tasks t ON t.id = d.depends_on_id AND t.org_id = ?
    WHERE d.task_id = ? AND t.status NOT IN (${terminalPlaceholders})
  `).get(orgId, taskId, ...TERMINAL_TASK_STATUSES) as { cnt: number };
  return row.cnt === 0;
}

// ---------- comments ----------

export function taskGetComments(
  orgId: string,
  taskId: string,
  namespaceId?: string
): TaskComment[] {
  const db = getDb(namespaceId);
  const t = db.prepare("SELECT id FROM tasks WHERE id = ? AND org_id = ?").get(taskId, orgId);
  if (!t) return [];
  return db.prepare(
    "SELECT * FROM task_comments WHERE task_id = ? ORDER BY created_at ASC"
  ).all(taskId) as TaskComment[];
}

export function taskAddComment(
  orgId: string,
  taskId: string,
  author: string,
  text: string,
  namespaceId?: string
): void {
  const db = getDb(namespaceId);
  const t = db.prepare("SELECT id FROM tasks WHERE id = ? AND org_id = ?").get(taskId, orgId);
  if (!t) throw new Error("Task not found or org mismatch");
  db.prepare(
    "INSERT INTO task_comments (task_id, author, text, created_at) VALUES (?, ?, ?, ?)"
  ).run(taskId, author, text, now());
}

// ---------- activity ----------

export function taskGetActivity(
  orgId: string,
  sinceMs: number,
  workspaceId?: string,
  namespaceId?: string
): TaskRecord[] {
  const db = getDb(namespaceId);
  const sinceDate = new Date(sinceMs).toISOString();
  const conditions: string[] = ["org_id = ?", "updated_at >= ?"];
  const params: unknown[] = [orgId, sinceDate];

  if (workspaceId) {
    conditions.push("workspace_id = ?");
    params.push(workspaceId);
  }

  const sql = `SELECT * FROM tasks WHERE ${conditions.join(" AND ")} ORDER BY updated_at DESC LIMIT 500`;
  return (db.prepare(sql).all(...params) as RawTaskRow[]).map(rowToTaskRecord);
}

// ---------- validation ----------

const MAX_ID_LEN = 80;

export function validateTaskId(id: string): string {
  const trimmed = id.trim().slice(0, MAX_ID_LEN);
  // Accept native IDs (TASK-001) and imported/generated IDs used by task providers.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(trimmed)) {
    throw new Error("Invalid task ID format");
  }
  return trimmed;
}
