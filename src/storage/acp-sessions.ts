import type { DatabaseSync } from 'node:sqlite';

export interface SessionRecord {
  app: string;
  sessionId: string;
  cwd: string;
  createdAt: string;
  lastUsedAt: string;
  modeId?: string;
  approvalPolicy?: string;
  recovery: 'resume' | 'load' | 'unsupported' | 'external_config';
  missing?: boolean;
}

export function recoveryMethod(init?: Record<string, unknown>): SessionRecord['recovery'] {
  const caps = init?.agentCapabilities as
    | { sessionCapabilities?: { resume?: unknown }; loadSession?: boolean }
    | undefined;
  if (caps?.sessionCapabilities?.resume) return 'resume';
  return caps?.loadSession === true ? 'load' : 'unsupported';
}

// The worker database is already profile-scoped. Never serialize session/new arguments.
export class SessionRegistry {
  private records = new Map<string, SessionRecord>();
  private db?: DatabaseSync;
  attach(db: DatabaseSync): void {
    db.exec('CREATE TABLE IF NOT EXISTS acp_sessions(id TEXT PRIMARY KEY, body TEXT)');
    for (const row of db.prepare('SELECT body FROM acp_sessions').all()) {
      const record = JSON.parse(String(row.body)) as SessionRecord;
      this.records.set(record.sessionId, record);
    }
    this.db = db;
  }
  detach(): void {
    this.db = undefined;
  }
  get(id: string): SessionRecord | undefined {
    return this.records.get(id);
  }
  list(app: string): SessionRecord[] {
    return [...this.records.values()]
      .filter((s) => s.app === app)
      .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  }
  save(record: SessionRecord): void {
    this.db
      ?.prepare('INSERT OR REPLACE INTO acp_sessions VALUES (?,?)')
      .run(record.sessionId, JSON.stringify(record));
    this.records.set(record.sessionId, record);
  }
  forget(id: string): void {
    this.db?.prepare('DELETE FROM acp_sessions WHERE id=?').run(id);
    this.records.delete(id);
  }
}
