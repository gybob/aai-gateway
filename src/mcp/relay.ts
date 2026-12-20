import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

import { connectWorker } from './service.js';

type Id = string | number;
type Frame = {
  result?: { taskId?: string; structuredContent?: { data?: { taskId?: string; done?: boolean } } };
  method?: string;
  id?: Id;
  params?: Record<string, unknown>;
  error?: unknown;
};

function nameOf(msg: Frame): string | undefined {
  const meta = msg.params?._meta as Record<string, unknown> | undefined;
  const info = (msg.params?.clientInfo ?? meta?.['io.modelcontextprotocol/clientInfo']) as
    | { name?: unknown }
    | undefined;
  return typeof info?.name === 'string' ? info.name.trim() : undefined;
}
export function agentProfile(name: string): string {
  if (!name) throw Error('Missing MCP client name. Specify --connect NAME explicitly.');
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .slice(0, 15);
  return 'agent-' + slug + '-' + createHash('sha256').update(name).digest('hex').slice(0, 10);
}

// Keep the host stdio endpoint alive across worker loss. Only the legacy MCP
// handshake is safe to replay. In particular, never replay a tools/call.
export async function relay(explicit?: string): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Set<Id>();
  const known = new Set<string>();
  let socket: Socket | undefined;
  let connected: Promise<Socket> | undefined;
  let hello: Frame | undefined;
  let initialized = false;
  let closing = false;
  let profile = explicit;
  let owner: string | undefined;
  let losses: number[] = [];
  const output = (msg: unknown): void => {
    process.stdout.write(JSON.stringify(msg) + '\n');
  };
  const fail = (err: unknown): void => {
    process.stderr.write('AAI reconnect failed: ' + String(err) + '\n');
    process.exitCode = 1;
    lines.close();
    process.stdin.pause();
  };
  lines.once('close', () => {
    closing = true;
    socket?.destroy();
  });
  const open = async (recover: boolean): Promise<Socket> => {
    if (recover) await sleep(150);
    if (closing) throw Error('Client closed');
    if (!profile) throw Error('Missing worker name');
    const { dir, interruptedTasks } = await connectWorker(profile);
    if (recover) {
      for (const id of interruptedTasks)
        if (known.has(id))
          process.stderr.write(
            'AAI worker_interrupted ' + id + '; inspect turn/result before recovery.\n'
          );
      known.clear();
    }
    if (closing) throw Error('Client closed');
    const next = createConnection(join(dir, 'ipc'));
    socket = next;
    next.on('error', () => next.destroy());
    await once(next, 'connect');
    const responses = createInterface({ input: next, crlfDelay: Infinity });
    let replay = !!(recover && hello);
    let ready: () => void = () => {};
    let rejectHandshake: (e: Error) => void = () => {};
    const handshake = new Promise<void>((resolve, reject) => {
      ready = resolve;
      rejectHandshake = reject;
    });
    responses.on('line', (line) => {
      let msg: Frame;
      try {
        msg = JSON.parse(line);
      } catch {
        next.destroy();
        return;
      }
      if (msg.id !== undefined && !msg.method) {
        if (replay && msg.id === hello?.id) {
          if (msg.error) {
            rejectHandshake(Error('Worker rejected initialization'));
            return;
          }
          replay = false;
          if (initialized) next.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
          ready();
          return;
        }
        const task = msg.result?.structuredContent?.data;
        const id = task?.taskId ?? msg.result?.taskId;
        if (typeof id === 'string') {
          if (task?.done) known.delete(id);
          else known.add(id);
        }
        pending.delete(msg.id);
      }
      if (!process.stdout.write(line + '\n')) {
        next.pause();
        process.stdout.once('drain', () => next.resume());
      }
    });
    next.once('close', () => {
      if (closing) return;
      if (replay) {
        rejectHandshake(Error('Worker closed during initialization'));
        return;
      }
      for (const id of pending)
        output({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32000,
            message:
              'Worker disconnected. Inspect turn/list and turn/result before retrying. Recreate subscriptions.',
          },
        });
      pending.clear();
      losses = losses.filter((time) => Date.now() - time < 30000);
      if (losses.length >= 3) {
        fail('Repeated worker failures');
        return;
      }
      losses.push(Date.now());
      process.stderr.write(
        'AAI worker disconnected. Reconnecting ' +
          profile +
          '. Read turn/list for interrupted tasks and renew subscriptions.\n'
      );
      connected = open(true);
      void connected.catch((err) => {
        if (!closing) fail(err);
      });
    });
    if (replay) {
      const timer = setTimeout(() => rejectHandshake(Error('Reconnect timed out')), 10000);
      try {
        next.write(JSON.stringify(hello) + '\n');
        await handshake;
      } finally {
        clearTimeout(timer);
      }
    }
    return next;
  };
  for await (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line) as Frame;
    const identity = nameOf(msg);
    if (!profile) {
      owner = identity;
      profile = agentProfile(owner ?? '');
    }
    if (!explicit && identity && identity !== owner)
      throw Error('MCP client changed identity on an isolated connection');
    connected ??= open(false);
    let active = await connected;
    while (active.destroyed) {
      if (!active.closed) await once(active, 'close');
      else await sleep(1);
      if (closing) return;
      active = await connected;
    }
    if (msg.method === 'initialize') hello = msg;
    if (msg.method === 'notifications/initialized') initialized = true;
    if (msg.method && msg.id !== undefined) pending.add(msg.id);
    if (msg.method === 'notifications/cancelled') pending.delete(msg.params?.requestId as Id);
    if (!active.write(line + '\n') && !active.destroyed) {
      await new Promise<void>((resolve) => {
        const resume = (): void => {
          active.off('drain', resume);
          active.off('close', resume);
          resolve();
        };
        active.once('drain', resume);
        active.once('close', resume);
      });
    }
  }
}
