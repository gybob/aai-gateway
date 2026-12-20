import type { DatabaseSync } from 'node:sqlite';

import { retentionMs, terminal, type TaskStatus } from '../core/task-events.js';
import type { AcpExecutor } from '../executors/acp.js';
import { audit } from '../utils/audit.js';

// The daemon owns this database exclusively. A worker restart invalidates ACP
// session handles: preserve partial results and never replay a side effect.
export function startJournal(db: DatabaseSync, executor: AcpExecutor): () => void {
  db.exec(`CREATE TABLE IF NOT EXISTS snapshots(id TEXT PRIMARY KEY, changed INTEGER, body TEXT);
 CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, task TEXT, body TEXT);
 CREATE INDEX IF NOT EXISTS by_task ON events(task);`);
  executor.sessions.attach(db);
  const save = db.prepare('INSERT OR REPLACE INTO snapshots VALUES (?,?,?)');
  const append = db.prepare('INSERT INTO events VALUES (?,?,?)');
  const prune = (): void => {
    db.prepare("DELETE FROM snapshots WHERE changed < ? AND json_extract(body,'$.done') = 1").run(
      Date.now() - retentionMs
    );
    db.exec('DELETE FROM events WHERE task NOT IN (SELECT id FROM snapshots)');
  };
  prune();
  for (const row of db.prepare('SELECT body FROM snapshots').all()) {
    const t = JSON.parse(String(row.body));
    if (!terminal(t.status as TaskStatus)) {
      const now = Date.now();
      delete t.permissionRequests;
      Object.assign(t, {
        status: 'failed',
        state: 'failed',
        phase: 'finished',
        done: true,
        sequence: t.sequence + 1,
        lastUpdatedAt: new Date(now).toISOString(),
        message: 'Worker interrupted',
        statusMessage: 'Worker interrupted',
        error: {
          code: 'worker_interrupted',
          message: 'Worker restarted. Verify side effects before resubmitting.',
        },
      });
      save.run(t.taskId, now, JSON.stringify(t));
      audit('tasks', {
        event: 'worker_interrupted',
        taskId: t.taskId,
        sessionId: t.sessionId,
        app: t.app,
        status: t.status,
        sequence: t.sequence,
        errorCode: t.error.code,
      });
    }
    executor.recovered.set(t.taskId, t);
  }
  const unsubscribe = executor.events.subscribe((event) => {
    const snapshot = executor.checkpoint(event.taskId);
    if (!snapshot) return;
    db.exec('BEGIN');
    try {
      save.run(event.taskId, Date.now(), JSON.stringify(snapshot));
      append.run(event.eventId, event.taskId, JSON.stringify(event));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  });
  const timer = setInterval(prune, 3600000);
  timer.unref();
  return () => {
    clearInterval(timer);
    unsubscribe();
    executor.sessions.detach();
    db.close();
  };
}
