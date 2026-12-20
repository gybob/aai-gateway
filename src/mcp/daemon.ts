import { lstat, mkdir, unlink } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { getAcpExecutor } from '../executors/acp.js';
import { startJournal } from '../storage/task-journal.js';

import { createGatewayServer } from './server.js';
import { TaskTransport } from './tasks.js';

// A named, owner-only Unix socket is one trust boundary. All attached
// clients in this profile intentionally share the same task namespace.
export async function daemon(profile: string, attach: boolean): Promise<void> {
  if (process.platform === 'win32') throw new Error('Daemon mode requires Unix domain sockets');
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(profile))
    throw new Error('Expected a short alphanumeric profile name');
  const dir = join(homedir(), '.aai-gateway', 'workers', profile);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error('Worker directory must be private and owned by this user');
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
  const closeJournal = startJournal(new DatabaseSync(join(dir, 'tasks.sqlite')), getAcpExecutor());
  await service.initialize();
  const accept = (socket: import('node:net').Socket): void => {
    service.attach(new TaskTransport(socket, socket));
    socket.resume();
  };
  server.off('connection', hold);
  server.on('connection', accept);
  for (const socket of pending) accept(socket);
  pending.clear();
  process.once('exit', closeJournal);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
    process.once(sig, () => {
      server.close();
      void service.shutdown(sig);
    });
}
