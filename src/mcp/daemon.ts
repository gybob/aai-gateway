import { lstat, unlink } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { join } from 'node:path';

import { getAcpExecutor } from '../executors/acp.js';
import { startJournal } from '../storage/task-journal.js';

import { createGatewayServer } from './server.js';
import { workerDir, controlServer } from './service.js';
import { TaskTransport } from './tasks.js';

// A named, owner-only Unix socket is one trust boundary. All attached
// clients in this profile intentionally share the same task namespace.
export async function daemon(profile: string, attach: boolean): Promise<void> {
  const dir = await workerDir(profile);
  const path = join(dir, 'ipc');
  if (Buffer.byteLength(path) > 100) throw new Error('Profile socket path is too long');
  if (attach) {
    const socket = createConnection(path);
    socket.once('error', () => {
      process.stderr.write('Cannot connect to the requested AAI worker\n');
      process.exitCode = 1;
      socket.destroy();
    });
    socket.once('close', () => {
      process.stdin.unpipe(socket);
      process.stdin.pause();
    });
    socket.pipe(process.stdout);
    process.stdin.pipe(socket);
    return;
  }
  process.umask(0o077);
  const { DatabaseSync } = await import('node:sqlite');
  // Serialize stale socket cleanup and bind, including concurrent cold starts.
  const lock = new DatabaseSync(join(dir, 'startup.sqlite'));
  lock.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
  const service = await createGatewayServer();
  const server = createServer({ pauseOnConnect: true });
  // Remove a stale socket only after the OS confirms there is no listener.
  const stale = await new Promise<boolean>((resolve, reject) => {
    const check = createConnection(path);
    check.once('connect', () => {
      check.destroy();
      reject(new Error('Worker already running'));
    });
    check.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED')
        resolve(err.code === 'ECONNREFUSED');
      else reject(err);
    });
  });
  if (stale && (await lstat(path)).isSocket()) await unlink(path);
  const pending = new Set<import('node:net').Socket>();
  const hold = (s: import('node:net').Socket): void => {
    pending.add(s);
    s.once('close', () => pending.delete(s));
  };
  server.on('connection', hold);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  lock.exec('COMMIT');
  lock.close();
  const closeJournal = startJournal(new DatabaseSync(join(dir, 'tasks.sqlite')), getAcpExecutor());
  await service.initialize();
  const clients = new Map<Socket, TaskTransport>();
  const accept = (socket: import('node:net').Socket): void => {
    const transport = new TaskTransport(socket, socket);
    clients.set(socket, transport);
    socket.once('close', () => {
      clients.delete(socket);
      void transport.close();
    });
    socket.on('error', () => socket.destroy());
    service.attach(transport);
    socket.resume();
  };
  server.off('connection', hold);
  server.on('connection', accept);
  for (const socket of pending) accept(socket);
  pending.clear();
  process.once('exit', closeJournal);
  const control = await controlServer(
    dir,
    profile,
    () => ({
      connections: clients.size,
      clients: [...clients.values()].map((t) => ({
        connectionId: t.connectionId,
        client: t.client,
      })),
      ...getAcpExecutor().counts(),
    }),
    () => {
      server.close();
      return (): void => void service.shutdown('service stop');
    }
  );
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
    process.once(sig, () => {
      control.close();
      server.close();
      void service.shutdown(sig);
    });
}
