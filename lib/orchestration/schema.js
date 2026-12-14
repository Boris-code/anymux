// 10-table SQLite schema for Anymux Multi-Agent Orchestration DAG, dispatches, mailbox, questions, and decision gates.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const ORCHESTRATION_TABLES = Object.freeze([
  'runs',
  'tasks',
  'task_edges',
  'leases',
  'artifacts',
  'events',
  'dispatches',
  'messages',
  'questions',
  'decision_gates',
]);

export function openOrchestrationDb(dbPath = ':memory:') {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(dbPath, { timeout: 3000 });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      root_cwd TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      agent_type TEXT NOT NULL DEFAULT 'codex',
      prompt TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      pane_id TEXT NOT NULL DEFAULT '',
      worktree_path TEXT NOT NULL DEFAULT '',
      output_summary TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_orch_tasks_run ON tasks(run_id, status);

    CREATE TABLE IF NOT EXISTS task_edges (
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      from_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      to_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      PRIMARY KEY (run_id, from_task_id, to_task_id)
    );

    CREATE TABLE IF NOT EXISTS leases (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      holder_id TEXT NOT NULL,
      acquired_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      heartbeat_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      kind TEXT NOT NULL DEFAULT 'note',
      path TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_orch_artifacts_run ON artifacts(run_id, task_id);

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_orch_events_run ON events(run_id, id DESC);

    CREATE TABLE IF NOT EXISTS dispatches (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL DEFAULT '',
      task_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '',
      parent_pane_id TEXT NOT NULL DEFAULT '',
      pane_id TEXT NOT NULL DEFAULT '',
      origin_window_id TEXT NOT NULL DEFAULT '',
      server_id TEXT NOT NULL DEFAULT 'local',
      worktree_path TEXT NOT NULL DEFAULT '',
      agent_type TEXT NOT NULL DEFAULT 'codex',
      model TEXT NOT NULL DEFAULT '',
      place_mode TEXT NOT NULL DEFAULT 'background',
      keep_open INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'starting',
      checkpoint_text TEXT NOT NULL DEFAULT '',
      checkpoint_status TEXT NOT NULL DEFAULT 'in-progress',
      unread_attention INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      settled_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_orch_dispatches_parent ON dispatches(parent_pane_id, state);
    CREATE INDEX IF NOT EXISTS idx_orch_dispatches_pane ON dispatches(pane_id, state);
    CREATE INDEX IF NOT EXISTS idx_orch_dispatches_run ON dispatches(run_id, state);

    CREATE TABLE IF NOT EXISTS messages (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      run_id TEXT NOT NULL DEFAULT '',
      thread_id TEXT NOT NULL DEFAULT '',
      reply_to TEXT NOT NULL DEFAULT '',
      from_addr TEXT NOT NULL,
      to_addr TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'status',
      priority TEXT NOT NULL DEFAULT 'normal',
      subject TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      pointer_stage TEXT,
      pointer_pane_id TEXT NOT NULL DEFAULT '',
      pointer_incarnation TEXT NOT NULL DEFAULT '',
      delivery_batch_id TEXT NOT NULL DEFAULT '',
      delivered_at INTEGER,
      read_at INTEGER,
      acked_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_orch_messages_to_unread ON messages(to_addr, read_at, sequence);
    CREATE INDEX IF NOT EXISTS idx_orch_messages_reply ON messages(reply_to);
    CREATE INDEX IF NOT EXISTS idx_orch_messages_run ON messages(run_id, sequence);

    CREATE TABLE IF NOT EXISTS questions (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL DEFAULT '',
      dispatch_id TEXT NOT NULL DEFAULT '',
      asker_addr TEXT NOT NULL,
      target_addr TEXT NOT NULL,
      question TEXT NOT NULL,
      options_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      answer_body TEXT NOT NULL DEFAULT '',
      answer_message_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      answered_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_orch_questions_status ON questions(status, created_at);

    CREATE TABLE IF NOT EXISTS decision_gates (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL DEFAULT '',
      task_id TEXT NOT NULL DEFAULT '',
      dispatch_id TEXT NOT NULL DEFAULT '',
      pane_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      question TEXT NOT NULL,
      options_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      chosen_option TEXT NOT NULL DEFAULT '',
      rationale TEXT NOT NULL DEFAULT '',
      resolved_by TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      resolved_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_orch_gates_status ON decision_gates(status, created_at);
  `);

  return {
    db,
    close() {
      try {
        db.close();
      } catch { /* already closed */ }
    },
  };
}
