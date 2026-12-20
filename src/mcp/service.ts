import { spawn, execFileSync } from 'node:child_process';
import { realpathSync, existsSync } from 'node:fs';
import { lstat, mkdir, unlink, writeFile, readFile, readdir } from 'node:fs/promises';
import { createConnection, createServer, type Server } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { getAaiHomeDir } from '../utils/config.js';
import { AAI_GATEWAY_VERSION as version } from '../version.js';

function printLine(line: string): void {
  process.stdout.write(line + '\n');
}
type State = {
  profile: string;
  running: boolean;
  version?: string;
  pid?: number;
  connections?: number;
  active?: number;
  tasks?: number;
  interruptedTasks?: string[];
  error?: string;
};
export async function workerDir(profile: string): Promise<string> {
  if (process.platform === 'win32' || !/^([a-zA-Z0-9_-]{1,32})$/.test(profile))
    throw Error('Expected a Unix worker name (1–32 letters, numbers, _ or -)');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) throw Error('Worker requires Node 22.13+');
  const dir = join(homedir(), '.aai-gateway', 'workers', profile);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw Error('Worker directory must be private and owned by this user');
  if (Buffer.byteLength(join(dir, 'ctl')) > 100) throw Error('Profile socket path is too long');
  return dir;
}

export async function controlServer(
  dir: string,
  profile: string,
  counts: () => Pick<State, 'connections' | 'active' | 'tasks'>,
  stop: () => () => void
): Promise<Server> {
  const path = join(dir, 'ctl');
  if (existsSync(path)) {
    if (!(await lstat(path)).isSocket()) throw Error('Unsafe control path');
    await unlink(path);
  }
  let stopping = false;
  const server = createServer((socket) => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(3000, () => socket.destroy());
    let command = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      command += chunk;
      if (command.length > 16) socket.destroy();
      if (!command.endsWith('\n') || command.length > 16) return;
      socket.removeAllListeners('data');
      const state: State = { profile, version, pid: process.pid, running: true, ...counts() };
      if (command === 'stop\n') {
        if (state.active || state.connections || stopping)
          state.error = 'Worker busy. Finish tasks and detach clients first.';
        else {
          stopping = true;
          server.close();
          const finish = stop();
          socket.once('close', finish);
          socket.end(JSON.stringify({ ...state, running: false }), () => socket.destroy());
          return;
        }
      }
      socket.end(JSON.stringify(state));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  return server;
}

async function request(dir: string, profile: string, cmd = 'status'): Promise<State> {
  const result = await new Promise<State>((resolve, reject) => {
    const s = createConnection(join(dir, 'ctl'), () => s.write(cmd + '\n'));
    let body = '';
    s.setTimeout(3000, () => s.destroy(Error('Worker did not respond')));
    s.on('data', (d) => (body += d));
    s.on('end', () => {
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(Error('Invalid worker response'));
      }
    });
    s.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED')
        resolve({ profile, running: false });
      else reject(err);
    });
  });
  if (result.error) throw Error(result.error);
  return result;
}

async function ensure(dir: string, profile: string): Promise<State> {
  const current = await request(dir, profile);
  if (current.running) return current;
  const child = spawn(process.execPath, [realpathSync(process.argv[1]), '--daemon', profile], {
    detached: true,
    stdio: 'ignore',
    cwd: homedir(),
    env: process.env,
  });
  let failure: Error | undefined;
  child.on('error', (e) => {
    failure = e;
  });
  child.unref();
  for (let i = 0; i < 150; i++) {
    await sleep(100);
    const status = await request(dir, profile);
    if (status.running) return status;
    if (failure) throw failure;
    if (child.exitCode !== null && i > 30) break;
  }
  throw Error(
    'Worker startup failed. Check profile logs and any older daemon using the same name.'
  );
}

export function unit(
  profile: string,
  platform: string,
  home: string,
  node: string,
  cli: string,
  path: string
): { label: string; file: string; body: string } {
  if (!['darwin', 'linux'].includes(platform)) throw Error('Login startup requires macOS or Linux');
  const label = 'io.github.gybob.aai-gateway.' + profile;
  const xml = (s: string): string =>
    s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const quote = (s: string): string =>
    '"' +
    s
      .replaceAll('\\', '\\\\')
      .replaceAll('"', '\\"')
      .replaceAll('%', '%%')
      .replaceAll('$', '$$$$') +
    '"';
  const args = [node, cli, '--daemon', profile];
  if (args.concat(path).some((s) => /[\r\n]/.test(s))) throw Error('Invalid service path');
  if (platform === 'darwin')
    return {
      label,
      file: join(home, 'Library/LaunchAgents', label + '.plist'),
      body:
        '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>' +
        label +
        '</string><key>ProgramArguments</key><array>' +
        args.map((x) => '<string>' + xml(x) + '</string>').join('') +
        '</array><key>EnvironmentVariables</key><dict><key>PATH</key><string>' +
        xml(path) +
        '</string></dict><key>RunAtLoad</key><true/></dict></plist>\n',
    };
  return {
    label,
    file: join(home, '.config/systemd/user', label + '.service'),
    body:
      '[Unit]\nDescription=' +
      label +
      '\n[Service]\nEnvironment=' +
      quote('PATH=' + path) +
      '\nExecStart=' +
      args.map(quote).join(' ') +
      '\n[Install]\nWantedBy=default.target\n',
  };
}

async function login(profile: string, action: string, preview: boolean): Promise<void> {
  const cli = realpathSync(process.argv[1]);
  const { label, file, body } = unit(
    profile,
    process.platform,
    homedir(),
    process.execPath,
    cli,
    process.env.PATH ?? ''
  );
  if (preview) {
    printLine(body);
    return;
  }
  if (action === 'install') {
    if (cli.includes('/_npx/'))
      throw Error('Install from a stable path, e.g. npm install -g aai-gateway');
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, body, { mode: 0o600, flag: 'wx' });
    if (process.platform === 'linux') {
      try {
        execFileSync('systemctl', ['--user', 'enable', label + '.service']);
      } catch (err) {
        await unlink(file);
        throw err;
      }
    }
  } else {
    if (!(await readFile(file, 'utf8')).includes(label)) throw Error('Unrecognized service file');
    if (process.platform === 'linux')
      execFileSync('systemctl', ['--user', 'disable', label + '.service']);
    await unlink(file);
  }
  printLine(JSON.stringify({ profile, file, action, effective: 'next login' }));
}

export async function manage(args: string[]): Promise<void> {
  const [cmd, profile = 'work', ...flags] = args[1]?.startsWith('--')
    ? [args[0], 'work', ...args.slice(1)]
    : args;
  if ((cmd === 'install' || cmd === 'uninstall') && flags.some((f) => f !== '--dry-run'))
    throw Error('Unknown startup option');
  if (cmd === 'list') {
    const root = join(homedir(), '.aai-gateway', 'workers');
    const workers: State[] = [];
    if (existsSync(root))
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !existsSync(join(root, entry.name, 'ctl'))) continue;
        try {
          const state = await request(await workerDir(entry.name), entry.name);
          if (state.running) workers.push(state);
        } catch {
          workers.push({ profile: entry.name, running: false, error: 'unavailable' });
        }
      }
    printLine(JSON.stringify(workers));
    return;
  }
  const dir = await workerDir(profile);
  if (cmd === 'install' || cmd === 'uninstall')
    return login(profile, cmd, flags.includes('--dry-run'));
  if (cmd === 'logs') {
    const filters = flags.map((s) => s.split('='));
    if (
      filters.some(
        ([k, v]) => !['taskId', 'watchId', 'sessionId', 'client', 'connectionId'].includes(k) || !v
      )
    )
      throw Error('Expected taskId=, watchId=, sessionId=, client= or connectionId=');
    const rows = [];
    for (const name of ['tasks', 'approvals']) {
      const file = join(getAaiHomeDir(), 'logs', profile, name + '.jsonl');
      if (!existsSync(file)) continue;
      for (const line of (await readFile(file, 'utf8')).split('\n')) {
        if (!line) continue;
        const row = JSON.parse(line);
        if (filters.every(([k, v]) => row[k] === v)) rows.push(row);
      }
    }
    for (const row of rows.sort((a, b) => a.time.localeCompare(b.time)))
      printLine(JSON.stringify(row));
    return;
  }
  if (!['start', 'stop', 'status', 'restart', 'upgrade'].includes(cmd) || flags.length)
    throw Error('Invalid service command or arguments');
  let state = await request(dir, profile);
  if (!state.running && ['status', 'stop'].includes(cmd) && existsSync(join(dir, 'ipc'))) {
    const alive = await new Promise<boolean>((resolve, reject) => {
      const probe = createConnection(join(dir, 'ipc'), () => {
        probe.destroy();
        resolve(true);
      });
      probe.once('error', (e: NodeJS.ErrnoException) => {
        if (e.code === 'ECONNREFUSED' || e.code === 'ENOENT') resolve(false);
        else reject(e);
      });
    });
    if (alive)
      throw Error(
        'An unmanaged or starting worker is listening. Retry status or use --attach. No process was stopped.'
      );
  }
  if (['stop', 'restart', 'upgrade'].includes(cmd) && state.running) {
    state = await request(dir, profile, 'stop');
    for (let i = 0; existsSync(join(dir, 'ipc')); i++) {
      if (i >= 100) throw Error('Worker shutdown timed out');
      await sleep(50);
    }
  }
  if (!['status', 'stop'].includes(cmd)) state = await ensure(dir, profile);
  printLine(
    JSON.stringify({
      ...state,
      cliVersion: version,
      versionMismatch: state.running && version !== state.version,
    })
  );
}

export async function connectWorker(
  profile: string
): Promise<{ dir: string; interruptedTasks: string[] }> {
  const dir = await workerDir(profile);
  const state = await ensure(dir, profile);
  if (state.version !== version)
    process.stderr.write(
      'Worker ' +
        state.version +
        ' differs from CLI ' +
        version +
        '. Use service upgrade when idle.\n'
    );
  return { dir, interruptedTasks: state.interruptedTasks ?? [] };
}
