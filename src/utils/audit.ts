import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

import { logger, logDir } from './logger.js';

export type Actor = { client: string; connectionId: string; via: 'tool' | 'form' };
export const actor = new AsyncLocalStorage<Actor>();
export function audit(stream: 'tasks' | 'approvals', data: Record<string, unknown>): void {
  try {
    appendFileSync(
      join(logDir, stream + '.jsonl'),
      JSON.stringify({ time: new Date().toISOString(), pid: process.pid, ...data }) + '\n',
      { mode: 0o600 }
    );
  } catch {
    logger.error({ stream }, 'Audit write failed');
  }
}
