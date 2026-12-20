import { randomUUID } from 'node:crypto';

import { logger } from '../utils/logger.js';

export const statuses = ['working', 'input_required', 'completed', 'failed', 'cancelled'] as const;
export type TaskStatus = (typeof statuses)[number];
export const terminal = (s: TaskStatus): boolean => s !== 'working' && s !== 'input_required';
export const legacy = (s: TaskStatus): string =>
  s === 'working' ? 'running' : s === 'input_required' ? 'waiting_permission' : s;
export const retentionMs = 7 * 86400000;
export interface TaskEvent {
  taskId: string;
  app: string;
  status: TaskStatus;
  sequence: number;
  eventId: string;
  kind: 'created' | 'started' | 'progress' | 'status';
  delivery: Delivery;
}
export type Delivery = { mode: 'auto' | 'poll' | 'channel' | 'webhook'; events?: TaskStatus[] };
export function delivery(value: unknown): Delivery {
  const { mode = 'auto', events } = (value ?? {}) as Delivery;
  if (
    (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) ||
    !['auto', 'poll', 'channel', 'webhook'].includes(mode) ||
    (events !== undefined && (!Array.isArray(events) || events.some((s) => !statuses.includes(s))))
  ) {
    throw new Error('Invalid notification mode or events');
  }
  if (mode === 'channel' && process.env.AAI_CLAUDE_CHANNEL !== '1')
    throw new Error('Claude channel is not configured');
  if (mode === 'webhook') webhookUrl();
  return { mode, events };
}
type Listener = (event: TaskEvent) => void | Promise<void>;
export class TaskEvents {
  private listeners = new Set<Listener>();
  subscribe(handler: Listener): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }
  emit(event: Omit<TaskEvent, 'eventId'>): void {
    const e = { ...event, eventId: randomUUID() };
    for (const listener of this.listeners) {
      try {
        Promise.resolve(listener(e)).catch(report);
      } catch (error) {
        report(error);
      }
    }
    if (shouldNotify(e) && e.delivery.mode === 'webhook') void postEvent(e).catch(report);
  }
}
function report(error: unknown): void {
  logger.warn(
    { error: error instanceof Error ? error.name : 'Unknown' },
    'Task event delivery failed'
  );
}
export function shouldNotify(e: TaskEvent): boolean {
  return (
    e.kind === 'status' &&
    e.status !== 'working' &&
    e.delivery.mode !== 'poll' &&
    (!e.delivery.events || e.delivery.events.includes(e.status))
  );
}
// Never accept destinations, credentials or arbitrary headers from model input.
function webhookUrl(): URL {
  const url = new URL(process.env.AAI_TASK_WEBHOOK_URL ?? '');
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  )
    throw new Error('Webhook requires HTTPS or loopback');
  return url;
}
async function postEvent(e: TaskEvent): Promise<void> {
  const url = webhookUrl();
  const token = process.env.AAI_TASK_WEBHOOK_TOKEN;
  const { eventId, taskId, sequence, status, app } = e;
  for (const delay of [0, 500, 2000]) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    try {
      const res = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: 'Bearer ' + token } : {}),
        },
        body: JSON.stringify({ eventId, taskId, sequence, status, app }),
      });
      await res.body?.cancel();
      if (res.ok) return;
      if (res.status < 500 && res.status !== 429) break;
    } catch {
      /* retry transport failures with the same event id */
    }
  }
  throw new Error('Webhook unavailable');
}
