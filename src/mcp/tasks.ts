import { randomUUID } from 'node:crypto';

import {
  CreateTaskResultV2Schema,
  GetTaskResultV2Schema,
  InputResponsesV2Schema,
  TaskStatusNotificationV2Schema,
  hasTaskClientCapabilityV2,
  readAcceptedTaskIdsV2,
} from '@modelcontextprotocol/ext-tasks/core/v2';
import {
  MissingRequiredClientCapabilityError,
  ProtocolError,
  type Server,
} from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod/v4';

import { shouldNotify, type TaskEvent } from '../core/task-events.js';
import { getAcpExecutor } from '../executors/acp.js';
import { audit } from '../utils/audit.js';

type Data = Record<string, unknown>;
type Message = Parameters<StdioServerTransport['send']>[0];
type Permission = {
  permissionId: string;
  title: string;
  description?: string;
  options: { id: string; label: string }[];
};
const subKey = 'io.modelcontextprotocol/subscriptionId';
const taskCapability = {
  requiredCapabilities: { extensions: { 'io.modelcontextprotocol/tasks': {} } },
};

function permissions(t: Data): Permission[] {
  return (t.permissionRequests as Permission[] | undefined) ?? [];
}
export function taskResult(t: Data): Data {
  const inputRequests = Object.fromEntries(
    permissions(t).map((p) => [
      p.permissionId,
      {
        method: 'elicitation/create',
        params: {
          mode: 'form',
          message: [p.title, p.description].filter(Boolean).join('\n'),
          requestedSchema: {
            type: 'object',
            properties: {
              optionId: {
                type: 'string',
                title: 'Decision',
                oneOf: p.options.map((o) => ({ const: o.id, title: o.label })),
              },
            },
            required: ['optionId'],
          },
        },
      },
    ])
  );
  const error = t.error as Data | undefined;
  const monitor = t.observed ? { watchId: t.taskId, observed: t.observed } : undefined;
  const result = {
    content: [{ type: 'text', text: JSON.stringify(monitor ?? t.content ?? []) }],
    structuredContent: monitor ?? {
      taskId: t.taskId,
      sessionId: t.sessionId,
      ...(t.content ? { content: t.content } : {}),
      ...(t.outputFallbackReason ? { outputFallbackReason: t.outputFallbackReason } : {}),
      stopReason: t.stopReason ?? null,
      truncated: t.truncated ?? false,
    },
  };
  return GetTaskResultV2Schema.parse({
    ...pickTask(t),
    resultType: 'complete',
    ...(t.status === 'completed' ? { result } : {}),
    ...(t.status === 'input_required' ? { inputRequests } : {}),
    ...(t.status === 'failed'
      ? { error: { code: -32603, message: error?.message ?? 'Task failed', data: error } }
      : {}),
  });
}
function pickTask(t: Data): Data {
  const { taskId, status, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs, statusMessage } = t;
  return {
    taskId,
    status,
    createdAt,
    lastUpdatedAt,
    ttlMs,
    pollIntervalMs,
    ...(statusMessage ? { statusMessage } : {}),
  };
}
export function installTasks(
  server: Server,
  transport: TaskTransport,
  execute: (app: string, tool: string, args: Data, env?: Data) => Promise<Data>
): void {
  server.use('tools/call', async (req, ctx, next) => {
    const response = await next(req, ctx);
    const args = req.params?.arguments as Data | undefined;
    if (
      req.params?.name !== 'aai:exec' ||
      !['turn/start', 'turn/resume', 'turn/watch'].includes(String(args?.tool)) ||
      !args ||
      (args.args as Data)?.background !== true ||
      !hasTaskClientCapabilityV2({ _meta: ctx.mcpReq.envelope })
    )
      return response;
    const t = (response.structuredContent as Data | undefined)?.data as Data | undefined;
    if (!t || typeof t.taskId !== 'string') return response;
    const current = getAcpExecutor().snapshot(t.taskId);
    if (!current) return response;
    if (args.tool === 'turn/watch' && t.watchMode === 'poll') {
      const until = (args.args as Data).until as string[] | undefined;
      const watch = transport.watch(current, until?.includes('input_required') ?? true);
      return CreateTaskResultV2Schema.parse({ ...pickTask(watch), resultType: 'task' });
    }
    if (t.reviewRoute === 'parent') return response;
    return CreateTaskResultV2Schema.parse({ ...pickTask(t), resultType: 'task' });
  });
  for (const method of ['tasks/get', 'tasks/update', 'tasks/cancel']) {
    server.setRequestHandler(
      method,
      { params: z.object({ taskId: z.string(), inputResponses: z.unknown().optional() }) },
      async (params, ctx) => {
        if (!hasTaskClientCapabilityV2({ _meta: ctx.mcpReq.envelope }))
          throw new MissingRequiredClientCapabilityError(taskCapability);
        const id = params.taskId;
        const watch = transport.watches.get(id);
        if (watch) {
          if (method === 'tasks/get') {
            const result = taskResult(watch);
            if (watch.status !== 'working' && !watch.read) {
              watch.read = true;
              transport.recordWatch(watch, 'watch_result_read');
            }
            return result;
          }
          if (method !== 'tasks/cancel' || watch.status !== 'working')
            throw new ProtocolError(-32602, 'Monitor does not accept this operation');
          watch.status = 'cancelled';
          watch.lastUpdatedAt = new Date().toISOString();
          transport.recordWatch(watch, 'watch_cancelled');
          await transport.notifyTask(id, watch);
          return { resultType: 'complete' };
        }
        const task = typeof id === 'string' ? getAcpExecutor().snapshot(id) : undefined;
        if (!task) throw new ProtocolError(-32602, 'Unknown task');
        const app = String(task.app);
        const current = await execute(app, 'turn/result', { turnId: id }, ctx.mcpReq.envelope);
        if (current.reviewRoute === 'parent' && method !== 'tasks/cancel')
          throw new ProtocolError(
            -32602,
            'Use turn/status and turn/respondPermission for parent review'
          );
        if (method === 'tasks/get') return taskResult(current);
        if (method === 'tasks/cancel') {
          if (current.done) throw new ProtocolError(-32602, 'Task already finished');
          await execute(app, 'turn/cancel', { turnId: id }, ctx.mcpReq.envelope);
        } else {
          const parsed = InputResponsesV2Schema.safeParse(
            params.inputResponses ?? ctx.mcpReq.inputResponses
          );
          if (!parsed.success || !Object.keys(parsed.data).length)
            throw new ProtocolError(-32602, 'Expected inputResponses');
          const responses = Object.entries(parsed.data).map(([permissionId, response]) => {
            const p = permissions(current).find((x) => x.permissionId === permissionId);
            const answer = response as { action?: string; content?: { optionId?: string } };
            const optionId = answer.content?.optionId;
            if (
              !p ||
              !['accept', 'decline', 'cancel'].includes(answer.action ?? '') ||
              (answer.action === 'accept' && !p.options.some((o) => o.id === optionId))
            )
              throw new ProtocolError(-32602, 'Unknown permission or option');
            return {
              permissionId,
              decision:
                answer.action === 'accept' ? { type: 'select', optionId } : { type: 'cancel' },
            };
          });
          for (const answer of responses) {
            const result = await execute(
              app,
              'turn/respondPermission',
              { turnId: id, ...answer },
              ctx.mcpReq.envelope
            );
            if (!result.accepted) throw new ProtocolError(-32602, 'Permission expired');
          }
        }
        return { resultType: 'complete' };
      }
    );
  }
}

// The SDK routes core list-change subscriptions. Extend its acknowledgement
// with just the task IDs accepted on this connection, preserving core filters.
export class TaskTransport extends StdioServerTransport {
  client = 'unknown';
  readonly connectionId = randomUUID();
  readonly watches = new Map<string, Data>();
  recordWatch(w: Data, event: string): void {
    audit('tasks', {
      event,
      watchId: w.taskId,
      taskId: w.source,
      sessionId: w.sessionId,
      app: w.app,
      client: w.client,
      connectionId: this.connectionId,
      status: w.status,
      observedStatus: (w.observed as Data | undefined)?.status,
    });
  }
  disposeWatches(): void {
    for (const w of this.watches.values())
      if (w.status === 'working') this.recordWatch(w, 'watch_disconnected');
    this.watches.clear();
  }
  watch(source: Data, input: boolean): Data {
    const now = new Date().toISOString();
    for (const [id, w] of this.watches)
      if (w.status !== 'working' && Date.now() - Date.parse(String(w.lastUpdatedAt)) > 3600000)
        this.watches.delete(id);
    if (this.watches.size >= 1024) throw new ProtocolError(-32602, 'Monitor limit reached');
    const taskId = randomUUID();
    const watch = {
      taskId,
      sessionId: source.sessionId,
      source: source.taskId,
      app: source.app,
      client: this.client,
      input,
      status: 'working',
      createdAt: now,
      lastUpdatedAt: now,
      ttlMs: 3600000,
      pollIntervalMs: 2000,
    };
    this.watches.set(taskId, watch);
    this.recordWatch(watch, 'watch_created');
    this.updateWatch(watch, source);
    return watch;
  }
  private updateWatch(w: Data, t: Data): boolean {
    if (
      w.status !== 'working' ||
      w.source !== t.taskId ||
      (!t.done && !(w.input && t.status === 'input_required'))
    )
      return false;
    const result = {
      taskId: t.taskId,
      app: t.app,
      status: t.status,
      sequence: t.sequence,
      next: t.done ? 'turn/result' : 'turn/status',
    };
    Object.assign(w, {
      status: 'completed',
      lastUpdatedAt: new Date().toISOString(),
      statusMessage: 'Observed ' + t.status,
      content: [{ type: 'text', text: JSON.stringify(result) }],
      observed: result,
    });
    this.recordWatch(w, 'watch_completed');
    return true;
  }
  private requested = new Map<string | number, string[]>();
  private subscriptions = new Map<string | number, string[]>();
  private owned = new Set<string>();
  private known = new Set<string>();
  allow(id: string): void {
    this.known.add(id);
  }
  private native = new Set<string>();
  track(taskId: string, background: boolean): void {
    this.allow(taskId);
    this.owned.add(taskId);
    if (background) this.native.add(taskId);
  }
  override async start(): Promise<void> {
    const forward = this.onmessage;
    this.onmessage = (msg): void => {
      if ('method' in msg) {
        const meta = msg.params?._meta as Data | undefined;
        const info = (msg.params?.clientInfo ?? meta?.['io.modelcontextprotocol/clientInfo']) as
          | Data
          | undefined;
        if (typeof info?.name === 'string') this.client = info.name.slice(0, 128);
      }
      if ('method' in msg && msg.method === 'subscriptions/listen' && 'id' in msg) {
        const ids = readAcceptedTaskIdsV2(msg.params);
        if (ids.length && !hasTaskClientCapabilityV2(msg.params)) {
          void this.send({
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32021,
              message: 'Missing required client capability',
              data: taskCapability,
            },
          });
          return;
        }
        if (ids.length)
          this.requested.set(
            msg.id,
            ids.filter(
              (id) =>
                this.watches.has(id) ||
                (this.known.has(id) &&
                  getAcpExecutor().snapshot(id) &&
                  getAcpExecutor().snapshot(id)?.reviewRoute !== 'parent')
            )
          );
      }
      if ('method' in msg && msg.method === 'notifications/cancelled') {
        const id = msg.params?.requestId as string | number;
        this.requested.delete(id);
        this.subscriptions.delete(id);
      }
      forward?.(msg);
    };
    await super.start();
  }
  override async send(msg: Message): Promise<void> {
    if (
      'method' in msg &&
      msg.method === 'notifications/subscriptions/acknowledged' &&
      msg.params
    ) {
      const id = (msg.params._meta as Data)?.[subKey] as string | number;
      const ids = this.requested.get(id);
      if (ids) {
        this.requested.delete(id);
        this.subscriptions.set(id, ids);
        msg.params.notifications = { ...(msg.params.notifications as Data), taskIds: ids };
      }
    }
    if ('id' in msg && 'error' in msg && msg.id != null) this.requested.delete(msg.id);
    await super.send(msg);
  }
  async deliver(event: TaskEvent): Promise<void> {
    const { taskId, status, sequence, eventId, app } = event;
    if (event.kind === 'status' && status !== 'working') {
      const observed = getAcpExecutor().snapshot(taskId);
      if (observed)
        for (const [id, w] of this.watches)
          if (this.updateWatch(w, observed)) await this.notifyTask(id, w);
    }
    if (
      event.kind === 'status' &&
      shouldNotify(event) &&
      this.owned.has(taskId) &&
      getAcpExecutor().notificationOwner(taskId) === this.connectionId &&
      process.env.AAI_CLAUDE_CHANNEL === '1' &&
      (event.delivery.mode === 'channel' ||
        (event.delivery.mode === 'auto' && !this.native.has(taskId)))
    ) {
      await this.send({
        jsonrpc: '2.0',
        method: 'notifications/claude/channel',
        params: {
          content: 'AAI task ' + status + '. Read turn/status or turn/result before acting.',
          meta: { task_id: taskId, event_id: eventId, sequence: String(sequence), app, status },
        },
      });
    }
    if (status === 'completed' || status === 'cancelled' || status === 'failed') {
      this.owned.delete(taskId);
      this.native.delete(taskId);
    }
    if ([...this.subscriptions.values()].some((ids) => ids.includes(taskId))) {
      const t = getAcpExecutor().snapshot(taskId, true);
      if (t && t.reviewRoute !== 'parent') await this.notifyTask(taskId, t);
    }
  }
  async notifyTask(taskId: string, t: Data): Promise<void> {
    for (const [id, ids] of this.subscriptions) {
      if (!ids.includes(taskId)) continue;

      const data = taskResult(t);
      delete data.resultType;
      const notification = TaskStatusNotificationV2Schema.parse({
        jsonrpc: '2.0',
        method: 'notifications/tasks',
        params: { ...data, _meta: { [subKey]: id } },
      });
      await this.send(notification);
      if (this.watches.has(taskId)) this.recordWatch(t, 'watch_notified');
    }
  }
}
