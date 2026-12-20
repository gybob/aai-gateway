import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  GetTaskResultV2Schema,
  TaskStatusNotificationV2Schema,
} from '@modelcontextprotocol/ext-tasks/core/v2';

const cli = resolve(process.env.AAI_TEST_CLI ?? 'dist/cli.js');
function fixture(t) {
  const root = mkdtempSync(
    join(process.platform === 'win32' ? process.env.TEMP : '/tmp', 'aai-test-')
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const apps = join(root, 'apps');
  for (const name of ['test-one', 'test-two']) {
    const dir = join(apps, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'aai.json'),
      JSON.stringify({
        schemaVersion: '2.0',
        version: '1.0.0',
        app: { name: { default: name } },
        access: {
          protocol: 'acp-agent',
          config: { command: process.execPath, args: [resolve('tests/agent.cjs')] },
        },
        exposure: { summary: 'Offline test agent' },
      })
    );
  }
  return {
    ...process.env,
    HOME: root,
    AAI_HOME: join(root, '.aai-gateway'),
    AAI_GATEWAY_APPS_DIR: apps,
    AAI_TASK_WEBHOOK_URL: '',
    AAI_TASK_WEBHOOK_TOKEN: '',
    AAI_CLAUDE_CHANNEL: '0',
  };
}
async function client(t, env, args = []) {
  const m = new Client({ name: 'offline', version: '1' });
  await m.connect(
    new StdioClientTransport({ command: process.execPath, args: [cli, ...args], env })
  );
  t.after(() => m.close());
  const raw = async (tool, args, app = 'test-one') =>
    m.callTool({ name: 'aai:exec', arguments: { app, tool, args } });
  const call = async (...args) => {
    const r = await raw(...args);
    assert.equal(r.structuredContent?.success, true, r.content[0].text);
    return r.structuredContent.data;
  };
  const start = async (text = 'ok', options = {}, app = 'test-one') => {
    const { sessionId } = await call('session/new', { cwd: env.HOME }, app);
    return call('turn/start', { sessionId, prompt: [{ type: 'text', text }], ...options }, app);
  };
  return { m, raw, call, start };
}
test('legacy MCP, concurrent clients of a turn, cross-app isolation, cancellation and replay', async (t) => {
  const { start, call, raw } = await client(t, fixture(t));
  const [a, b] = await Promise.all([start(), start('long', {}, 'test-two')]);
  assert.equal(a.state, 'running');
  assert.equal(a.status, 'working');
  const taskId = a.taskId;
  assert.equal((await raw('turn/result', { taskId }, 'test-two')).structuredContent.success, false);
  assert.equal((await call('turn/list', {})).tasks.length, 1);
  const [p, q, w] = await Promise.all([
    call('turn/poll', { taskId, cursor: 0 }),
    call('turn/poll', { taskId, cursor: 0 }),
    call('turn/wait', { taskId }),
  ]);
  assert.deepEqual(p.content, q.content);
  assert.equal(w.status, 'completed');
  assert.equal((await call('turn/poll', { taskId })).content[0].text, 'fixture ok');
  assert.deepEqual((await call('turn/poll', { taskId })).content, []);
  assert.deepEqual((await call('turn/poll', { taskId, cursor: p.cursor })).content, []);
  for (let i = 0; i < 2; i++)
    assert.equal((await call('turn/result', { taskId })).result.content[0].text, 'fixture ok');
  assert.equal(
    (await call('turn/wait', { taskId: b.taskId, timeoutMs: 1 }, 'test-two')).status,
    'working'
  );
  assert.equal((await call('turn/cancel', { taskId: b.taskId }, 'test-two')).status, 'cancelled');
  const failed = await start('fail');
  assert.equal((await call('turn/wait', { taskId: failed.taskId })).error.data.reason, 'test');
});
test('skill import preserves original bytes and guides both routes on every read', async (t) => {
  const env = fixture(t);
  const { raw, m } = await client(t, env);
  const dir = join(env.HOME, 'sample');
  mkdirSync(dir);
  const source =
    '---\nname: sample\ndescription: A sample\n---\n# Usage\nUse mcp__example__create and native_tool.\n';
  writeFileSync(join(dir, 'SKILL.md'), source);
  const r = await raw('skill:import', { path: dir, enableScope: 'all' }, 'gateway');
  const text = r.content[0].text;
  assert.match(text, /directly installed MCP/);
  const app = text.match(/App ID: (.+)/)[1];
  assert.equal(
    readFileSync(join(env.AAI_GATEWAY_APPS_DIR, app, 'skill', 'SKILL.md'), 'utf8'),
    source
  );
  assert.match(
    (await m.callTool({ name: 'app:' + app, arguments: {} })).content[0].text,
    /one route per action/
  );
  for (let i = 0; i < 2; i++) {
    const body = (await raw('read', {}, app)).content[0].text;
    assert.ok(body.endsWith(source));
    assert.match(body, /aai:exec/);
    assert.match(body, /native tool/);
  }
  assert.equal((await raw('read', { raw: true }, app)).content[0].text, source);
});
test('webhook retries only sanitized events without consuming results', async (t) => {
  const events = [];
  const http = createServer(async (req, res) => {
    let s = '';
    for await (const chunk of req) s += chunk;
    events.push(JSON.parse(s));
    res.writeHead(events.length === 1 ? 503 : 200);
    res.end();
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => http.close());
  const { call, start } = await client(t, {
    ...fixture(t),
    AAI_TASK_WEBHOOK_URL: 'http://127.0.0.1:' + http.address().port,
  });
  const { taskId } = await start('ok', { notification: { mode: 'webhook' } });
  await call('turn/wait', { taskId });
  for (let i = 0; i < 40 && events.length < 2; i++) await sleep(50);
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], events[1]);
  assert.equal(events[0].status, 'completed');
  assert.equal(events[0].content, undefined);
  assert.equal((await call('turn/result', { taskId })).content[0].text, 'fixture ok');
});
test('modern Tasks negotiation, subscription, input, failure, cancellation and channel', async (t) => {
  const env = fixture(t);
  env.AAI_CLAUDE_CHANNEL = '1';
  const p = spawn(process.execPath, [cli], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => p.kill());
  const pending = new Map();
  const timer = setTimeout(() => p.kill(), 15000);
  t.after(() => clearTimeout(timer));
  p.once('exit', () => {
    for (const resolve of pending.values()) resolve({ error: { message: 'Test server exited' } });
  });
  let id = 0;
  const notifications = [];
  createInterface({ input: p.stdout }).on('line', (line) => {
    const m = JSON.parse(line);
    if (m.method) notifications.push(m);
    const key =
      m.id ??
      (m.method === 'notifications/subscriptions/acknowledged'
        ? m.params._meta['io.modelcontextprotocol/subscriptionId']
        : undefined);
    pending.get(key)?.(m.result ?? m);
    pending.delete(key);
  });
  const req = (method, params = {}, capable = true) =>
    new Promise((r) => {
      pending.set(++id, r);
      p.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          params: {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': { name: 'offline', version: '1' },
              'io.modelcontextprotocol/clientCapabilities': {
                extensions: capable ? { 'io.modelcontextprotocol/tasks': {} } : {},
                elicitation: { form: {} },
              },
            },
          },
        }) + '\n'
      );
    });
  const call = (tool, args) =>
    req('tools/call', { name: 'aai:exec', arguments: { app: 'test-one', tool, args } });
  assert.ok(
    (await req('server/discover')).capabilities.extensions['io.modelcontextprotocol/tasks']
  );
  const start = async (text, background = true) => {
    const { sessionId } = (await call('session/new', { cwd: env.HOME })).structuredContent.data;
    return call('turn/start', { sessionId, background, prompt: [{ type: 'text', text }] });
  };
  const { taskId, resultType } = await start('ask');
  assert.equal(resultType, 'task');
  const missing = await req(
    'subscriptions/listen',
    { notifications: { taskIds: [taskId] } },
    false
  );
  assert.equal(missing.error.code, -32021);
  assert.ok(missing.error.data.requiredCapabilities.extensions['io.modelcontextprotocol/tasks']);
  const ack = await req('subscriptions/listen', { notifications: { taskIds: [taskId] } });
  assert.deepEqual(ack.params.notifications.taskIds, [taskId]);
  await call('turn/wait', { taskId });
  const get = async (id) => GetTaskResultV2Schema.parse(await req('tasks/get', { taskId: id }));
  const t1 = await get(taskId);
  assert.equal(t1.status, 'input_required');
  const permissionId = Object.keys(t1.inputRequests)[0];
  assert.equal(
    (
      await req('tasks/update', {
        taskId,
        inputResponses: {
          [permissionId]: { action: 'accept', content: { optionId: 'allow_once' } },
        },
      })
    ).resultType,
    'complete'
  );
  await call('turn/wait', { taskId });
  assert.equal((await get(taskId)).status, 'completed');
  assert.deepEqual(
    notifications
      .filter((n) => n.method === 'notifications/tasks')
      .map((n) => TaskStatusNotificationV2Schema.parse(n).params.status),
    ['input_required', 'working', 'completed']
  );
  const other = await start('long');
  await req('tasks/cancel', { taskId: other.taskId });
  assert.equal((await get(other.taskId)).status, 'cancelled');
  const failed = await start('fail');
  await call('turn/wait', { taskId: failed.taskId });
  assert.equal((await get(failed.taskId)).status, 'failed');
  const manual = (await start('ok', false)).structuredContent.data;
  await call('turn/wait', { taskId: manual.taskId });
  assert.equal(
    notifications.find((n) => n.method === 'notifications/claude/channel')?.params.meta.task_id,
    manual.taskId
  );
});
test(
  'worker retains jobs after detach, restores terminal state and marks interrupted work failed',
  {
    skip:
      process.platform === 'win32' ||
      parseInt(process.versions.node) < 22 ||
      /^22\.([0-9]|1[012])\./.test(process.versions.node),
  },
  async (t) => {
    const env = fixture(t);
    const socket = join(env.HOME, '.aai-gateway/workers/check/ipc');
    const launch = async () => {
      const p = spawn(process.execPath, [cli, '--daemon', 'check'], {
        env,
        stdio: ['ignore', 'ignore', 'inherit'],
      });
      t.after(() => p.kill());
      for (let i = 0; i < 80 && !existsSync(socket); i++) await sleep(50);
      assert.ok(existsSync(socket));
      await sleep(300);
      return p;
    };
    const connect = () => client(t, env, ['--attach', 'check']);
    const worker = await launch();
    const a = await connect();
    const { taskId } = await a.start();
    await a.m.close();
    const b = await connect();
    assert.equal((await b.call('turn/wait', { taskId })).status, 'completed');
    const incomplete = await b.start('long');
    await b.m.close();
    worker.kill('SIGKILL');
    await once(worker, 'exit');
    await launch();
    const c = await connect();
    assert.equal((await c.call('turn/result', { taskId })).content[0].text, 'fixture ok');
    assert.equal(
      (await c.call('turn/status', { taskId: incomplete.taskId })).error.code,
      'worker_interrupted'
    );
    await c.m.close();
  }
);

test('approval timeout fails closed, preserves status and never executes a queued cancellation', async (t) => {
  const { start, call } = await client(t, { ...fixture(t), AAI_PERMISSION_MS: '400' });
  const a = await start('ask');
  const b = await call('turn/start', {
    sessionId: a.sessionId,
    prompt: [{ type: 'text', text: 'ok' }],
  });
  assert.equal(b.phase, 'queued');
  assert.equal((await call('turn/cancel', { taskId: b.taskId })).status, 'cancelled');
  const input = await call('turn/wait', { taskId: a.taskId });
  assert.equal(input.status, 'input_required');
  const repeated = await call('turn/poll', { taskId: a.taskId, timeoutMs: 0 });
  assert.deepEqual(repeated.permissionRequests, input.permissionRequests);
  await sleep(650);
  const final = await call('turn/result', { taskId: a.taskId });
  assert.equal(final.status, 'failed');
  assert.equal(final.error.code, 'permission_timeout');
  assert.equal((await call('turn/result', { taskId: b.taskId })).content.length, 0);
});
