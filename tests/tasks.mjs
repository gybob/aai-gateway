import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
async function client(t, env, args = [], name = 'offline') {
  const m = new Client({ name, version: '1' });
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
  const invalid = await call('turn/start', {
    sessionId: 'previous-worker',
    background: true,
    prompt: [{ type: 'text', text: 'must not execute' }],
  });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.structuredContent.code, 'session_not_found');
  assert.notEqual(invalid.resultType, 'task');
  assert.equal(invalid.taskId, undefined);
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
  const session = (await call('session/new', { cwd: env.HOME })).structuredContent.data;
  const parent = (
    await call('turn/start', {
      sessionId: session.sessionId,
      background: true,
      reviewRoute: 'parent',
      prompt: [{ type: 'text', text: 'ask' }],
    })
  ).structuredContent.data;
  assert.equal(parent.reviewRoute, 'parent');
  const pid = parent.taskId;
  const monitor = await call('turn/watch', { taskId: pid, background: true });
  assert.equal(monitor.resultType, 'task', JSON.stringify(monitor));
  assert.notEqual(monitor.taskId, pid);
  const ackWatch = await req('subscriptions/listen', {
    notifications: { taskIds: [monitor.taskId] },
  });
  assert.deepEqual(ackWatch.params.notifications.taskIds, [monitor.taskId]);
  const prompt = (await call('turn/wait', { taskId: pid })).structuredContent.data;
  assert.equal(prompt.waitReason, 'input_required');
  const observed = await get(monitor.taskId);
  assert.equal(observed.status, 'completed');
  assert.equal(observed.taskId, monitor.taskId);
  assert.equal(observed.result.structuredContent.watchId, monitor.taskId);
  assert.equal(observed.result.structuredContent.taskId, undefined);
  assert.equal(observed.result.structuredContent.sessionId, undefined);
  assert.deepEqual(JSON.parse(observed.result.content[0].text), observed.result.structuredContent);
  await get(monitor.taskId);
  assert.equal(observed.result.structuredContent.observed.status, 'input_required');
  assert.equal(observed.result.structuredContent.observed.taskId, pid);
  assert.ok(!observed.inputRequests);
  assert.ok(
    notifications.some(
      (n) =>
        n.method === 'notifications/tasks' &&
        n.params.taskId === monitor.taskId &&
        n.params.status === 'completed'
    )
  );
  const finalWatch = await call('turn/watch', {
    taskId: pid,
    background: true,
    until: ['completed'],
  });
  const cancelledWatch = await call('turn/watch', {
    taskId: pid,
    background: true,
    until: ['failed'],
  });
  await req('tasks/cancel', { taskId: cancelledWatch.taskId });
  assert.equal((await get(cancelledWatch.taskId)).status, 'cancelled');
  assert.equal(
    (await call('turn/status', { taskId: pid })).structuredContent.data.status,
    'input_required'
  );
  assert.ok(
    prompt.permissionRequests[0].options.some(
      (o) => o.id === 'allow_for_session' && o.kind === 'allow_always'
    )
  );
  assert.ok(
    notifications.some(
      (n) =>
        n.method === 'notifications/claude/channel' &&
        n.params.meta.task_id === pid &&
        n.params.meta.status === 'input_required'
    )
  );
  assert.ok((await req('tasks/get', { taskId: pid })).error);
  await call('turn/respondPermission', {
    taskId: pid,
    permissionId: prompt.permissionRequests[0].permissionId,
    decision: { type: 'select', optionId: 'reject_once' },
  });
  assert.equal(
    (await call('turn/wait', { taskId: pid })).structuredContent.data.waitReason,
    'terminal'
  );
  assert.equal(
    (await get(finalWatch.taskId)).result.structuredContent.observed.status,
    'completed'
  );
  for (const outputMode of ['none', 'final']) {
    const sessionId = (await call('session/new', { cwd: env.HOME })).structuredContent.data
      .sessionId;
    const native = await call('turn/start', {
      sessionId,
      background: true,
      outputMode,
      prompt: [{ type: 'text', text: 'messages' }],
    });
    await call('turn/wait', { taskId: native.taskId, outputMode: 'none' });
    const reply = await get(native.taskId);
    assert.equal(reply.status, 'completed');
    assert.equal(
      reply.result.structuredContent.content?.[0].text,
      outputMode === 'final' ? 'Final answer' : undefined
    );
    assert.doesNotMatch(JSON.stringify(reply), /Working/);
  }
  const late = await call('turn/watch', { taskId: pid, background: true });
  assert.equal((await get(late.taskId)).status, 'completed');
  for (const [background, capable, reason] of [
    [false, true, 'background_not_requested'],
    [true, false, 'tasks_capability_missing'],
  ]) {
    const fallback = await req(
      'tools/call',
      {
        name: 'aai:exec',
        arguments: { app: 'test-one', tool: 'turn/watch', args: { taskId: pid, background } },
      },
      capable
    );
    assert.equal(fallback.structuredContent.data.watchMode, 'poll');
    assert.equal(fallback.structuredContent.data.watchFallbackReason, reason);
    assert.deepEqual(JSON.parse(fallback.content[0].text), fallback.structuredContent);
  }
  const rows = readFileSync(join(env.AAI_HOME, 'logs', 'stdio-' + p.pid, 'tasks.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse)
    .filter((r) => r.watchId);
  assert.ok(
    rows.every((r) => r.taskId === pid && r.connectionId && r.client === 'offline' && !r.prompt)
  );
  const events = (id) => rows.filter((r) => r.watchId === id).map((r) => r.event);
  assert.deepEqual(events(monitor.taskId), [
    'watch_created',
    'watch_completed',
    'watch_notified',
    'watch_result_read',
  ]);
  assert.deepEqual(events(cancelledWatch.taskId), [
    'watch_created',
    'watch_cancelled',
    'watch_result_read',
  ]);
  assert.deepEqual(events(late.taskId), ['watch_created', 'watch_completed', 'watch_result_read']);
  assert.equal(
    rows.find((r) => r.watchId === monitor.taskId && r.event === 'watch_completed').observedStatus,
    'input_required'
  );
  assert.ok(
    notifications.some(
      (n) =>
        n.method === 'notifications/claude/channel' &&
        n.params.meta.task_id === pid &&
        n.params.meta.status === 'completed'
    )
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
    const incomplete = await b.start('partial');
    assert.equal(
      (await b.call('turn/poll', { taskId: incomplete.taskId, cursor: 0 })).content[0].text,
      'partial result'
    );
    await b.m.close();
    worker.kill('SIGKILL');
    await once(worker, 'exit');
    const second = await launch();
    const c = await connect();
    const interrupted = () =>
      JSON.parse(
        spawnSync(process.execPath, [cli, 'service', 'status', 'check'], { env, encoding: 'utf8' })
          .stdout
      ).interruptedTasks;
    assert.deepEqual(interrupted(), [incomplete.taskId]);
    const stale = await c.raw('turn/start', {
      sessionId: incomplete.sessionId,
      background: true,
      prompt: [{ type: 'text', text: 'must not execute' }],
    });
    assert.equal(stale.isError, true);
    assert.equal(stale.structuredContent.success, false);
    assert.equal(stale.structuredContent.code, 'session_not_found');
    assert.match(stale.structuredContent.error, /session\/new/);
    assert.equal(stale.structuredContent.data, undefined);
    assert.equal((await c.call('turn/list', {})).tasks.length, 2);
    assert.equal((await c.call('turn/result', { taskId })).content[0].text, 'fixture ok');
    assert.equal(
      (await c.call('turn/status', { taskId: incomplete.taskId })).error.code,
      'worker_interrupted'
    );
    assert.equal(
      (await c.call('turn/result', { taskId: incomplete.taskId })).content[0].text,
      'partial result'
    );
    const args = {
      taskId: incomplete.taskId,
      sessionId: (await c.call('session/new', { cwd: env.HOME })).sessionId,
      prompt: [{ type: 'text', text: 'check partial progress' }],
    };
    const invalid = await c.raw('turn/resume', args);
    assert.equal(invalid.isError, true);
    assert.equal(invalid.structuredContent.success, false);
    assert.match(invalid.structuredContent.error, /reviewed=true/);
    assert.doesNotMatch(
      invalid.content[0].text,
      /schema|validationErrors|check partial progress|[一-龥]/
    );
    assert.deepEqual(interrupted(), [incomplete.taskId]);
    const next = await c.call('turn/resume', { ...args, reviewed: true });
    assert.equal(next.resumedFrom, incomplete.taskId);
    assert.deepEqual(interrupted(), []);
    assert.equal((await c.call('turn/wait', { taskId: next.taskId })).status, 'completed');
    assert.equal(
      (await c.raw('turn/resume', { ...args, reviewed: true })).structuredContent.success,
      false
    );
    assert.equal((await c.call('turn/wait', { taskId: incomplete.taskId })).waitReason, 'terminal');
    await c.m.close();
    second.kill('SIGKILL');
    await once(second, 'exit');
    await launch();
    const d = await connect();
    assert.deepEqual(interrupted(), []);
    assert.equal(
      (await d.call('turn/result', { taskId: incomplete.taskId })).error.code,
      'worker_interrupted'
    );
    const logs = readFileSync(join(env.AAI_HOME, 'logs', 'check', 'tasks.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(JSON.parse)
      .filter((r) => r.taskId === incomplete.taskId);
    assert.equal(logs.filter((r) => r.event === 'worker_interrupted').length, 1);
    assert.equal(logs.find((r) => r.event === 'task_resumed').resumedBy, next.taskId);
    await d.m.close();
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
  assert.equal(final.diagnostic, 'gateway_permission_timeout');
  assert.equal((await call('turn/result', { taskId: b.taskId })).content.length, 0);
});
test('wait ignores output, reports timeout and preserves downstream review errors', async (t) => {
  const { call, start } = await client(t, fixture(t));
  const { taskId } = await start();
  const wait = await call('turn/wait', { taskId, timeoutMs: 220 });
  assert.equal(wait.waitReason, 'timeout');
  assert.ok(wait.waitedMs >= 200);
  assert.equal(wait.content[0].text, 'fixture ok');
  assert.equal((await call('turn/wait', { taskId })).waitReason, 'terminal');
  const failure = await start('reviewTimeout');
  const result = await call('turn/wait', { taskId: failure.taskId });
  assert.equal(result.diagnostic, 'downstream_review_timeout_reported');
  assert.equal(result.error.data.message, 'automatic approval timed out');
});
test(
  'concurrent auto-start, takeover, audit, busy guards and safe upgrade',
  {
    skip:
      process.platform === 'win32' ||
      parseInt(process.versions.node) < 22 ||
      /^22\.([0-9]|1[012])\./.test(process.versions.node),
    timeout: 45000,
  },
  async (t) => {
    const env = fixture(t);
    const run = (cmd, ...args) =>
      spawnSync(process.execPath, [cli, 'service', cmd, 'shared', ...args], {
        env,
        encoding: 'utf8',
        timeout: 10000,
      });
    const service = (cmd) => {
      const r = run(cmd);
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    };
    assert.equal(service('status').running, false);
    t.after(() => {
      run('stop');
    });
    const [a, b] = await Promise.all([
      client(t, env, ['--connect', 'shared']),
      client(t, env, ['--connect', 'shared']),
    ]);
    const first = service('status');
    assert.equal(first.connections, 2);
    assert.equal(service('start').pid, first.pid);
    assert.equal(first.versionMismatch, false);
    assert.match(run('restart').stderr, /busy/);
    const { taskId } = await a.start('ask', { background: true, reviewRoute: 'parent' });
    const input = await a.call('turn/wait', { taskId });
    assert.equal(input.status, 'input_required');
    assert.equal((await b.call('turn/takeover', { taskId })).permissionRequests.length, 1);
    const answer = {
      taskId,
      permissionId: input.permissionRequests[0].permissionId,
      decision: { type: 'select', optionId: 'allow_once' },
    };
    assert.equal((await a.raw('turn/respondPermission', answer)).structuredContent.success, false);
    assert.ok((await b.call('turn/respondPermission', answer)).accepted);
    assert.equal((await b.call('turn/wait', { taskId })).status, 'completed');
    const log = run('logs', 'taskId=' + taskId);
    assert.equal(log.status, 0, log.stderr);
    assert.doesNotMatch(log.stdout, /test command|fixture ok/);
    const records = log.stdout.trim().split('\n').map(JSON.parse);
    const approved = records.find((e) => e.decision === 'allow_once');
    assert.ok(approved.durationMs >= 0);
    assert.equal(approved.reviewer, 'parent');
    assert.equal(approved.optionKind, 'allow_once');
    assert.notEqual(approved.connectionId, records[0].connectionId);
    assert.equal(approved.connectionId, records.find((e) => e.event === 'takeover').connectionId);
    const long = await a.start('long');
    await a.m.close();
    await b.m.close();
    const detached = service('status');
    assert.equal(detached.connections, 0);
    assert.equal(detached.active, 1);
    assert.match(run('stop').stderr, /busy/);
    const c = await client(t, env, ['--connect', 'shared']);
    await c.call('turn/cancel', { taskId: long.taskId });
    await c.m.close();
    const restarted = service('upgrade');
    assert.notEqual(first.pid, restarted.pid);
    assert.equal(restarted.tasks, 2);
    assert.equal(service('stop').running, false);
    assert.equal(service('status').running, false);
    const preview = run('install', '--dry-run');
    assert.match(preview.stdout, /--daemon/);
    if (process.platform === 'darwin') {
      const plist = spawnSync('plutil', ['-lint', '-'], {
        input: preview.stdout,
        encoding: 'utf8',
      });
      assert.equal(plist.status, 0, plist.stdout);
      const startup = service('install');
      assert.ok(startup.file.startsWith(env.HOME + '/'));
      assert.ok(existsSync(startup.file));
      service('uninstall');
      assert.ok(!existsSync(startup.file));
    }
  }
);

test(
  'isolated clients survive sibling SIGKILL and reconnect without replay',
  {
    skip:
      process.platform === 'win32' ||
      parseInt(process.versions.node) < 22 ||
      /^22\.([0-9]|1[012])\./.test(process.versions.node),
    timeout: 30000,
  },
  async (t) => {
    const env = fixture(t);
    const service = (...args) => {
      const out = spawnSync(process.execPath, [cli, 'service', ...args], {
        env,
        encoding: 'utf8',
        timeout: 6000,
      });
      assert.equal(out.status, 0, out.stderr);
      return JSON.parse(out.stdout);
    };
    const list = () => service('list');
    const clients = [];
    try {
      for (const name of ['Alpha', 'Beta', 'Alpha'])
        clients.push(await client(t, env, ['--connect'], name));
      const [a, b, another] = clients;
      const failed = await a.start('partial');
      const sibling = await b.start('ask', { reviewRoute: 'parent' });
      const fallback = await b.call('turn/watch', { taskId: sibling.taskId, background: true });
      assert.equal(fallback.watchMode, 'poll');
      assert.equal(fallback.watchFallbackReason, 'legacy_handshake');
      const input = await b.call('turn/wait', { taskId: sibling.taskId });
      assert.equal(
        (await another.call('turn/status', { taskId: failed.taskId })).status,
        'working'
      );
      assert.equal(
        (await b.raw('turn/status', { taskId: failed.taskId })).structuredContent.success,
        false
      );
      const workers = list();
      assert.equal(workers.length, 2);
      const alpha = workers.find((w) => w.clients.some((c) => c.client === 'Alpha'));
      const beta = workers.find((w) => w.clients.some((c) => c.client === 'Beta'));
      assert.notEqual(alpha.pid, beta.pid);
      assert.equal(alpha.connections, 2);
      assert.equal(alpha.activeTasks[0].taskId, failed.taskId);
      assert.equal(beta.activeTasks[0].taskId, sibling.taskId);
      const pending = a.call('turn/wait', { taskId: failed.taskId, timeoutMs: 15000 });
      const check = assert.rejects(pending, /Worker disconnected/);
      await sleep(120);
      process.kill(alpha.pid, 'SIGKILL');
      await check;
      await b.call('turn/respondPermission', {
        taskId: sibling.taskId,
        permissionId: input.permissionRequests[0].permissionId,
        decision: { type: 'select', optionId: 'reject_once' },
      });
      assert.equal((await b.call('turn/wait', { taskId: sibling.taskId })).status, 'completed');
      const interrupted = await a.call('turn/result', { taskId: failed.taskId });
      assert.equal(interrupted.error.code, 'worker_interrupted');
      assert.equal((await another.call('turn/list', {})).tasks.length, 1);
      const next = await a.start();
      assert.equal((await a.call('turn/wait', { taskId: next.taskId })).status, 'completed');
      const after = list();
      assert.equal(after.find((w) => w.profile === beta.profile).pid, beta.pid);
      assert.notEqual(after.find((w) => w.profile === alpha.profile).pid, alpha.pid);
      assert.deepEqual(after.find((w) => w.profile === alpha.profile).interruptedTasks, [
        failed.taskId,
      ]);
    } finally {
      for (const c of clients) await c.m.close();
      for (const w of list()) {
        if (w.active === 0 && w.connections === 0) service('stop', w.profile);
        else if (w.pid) process.kill(w.pid, 'SIGTERM');
      }
    }
  }
);

test('output selection keeps the full replay and does not invent missing message boundaries', async (t) => {
  const { start, call, raw } = await client(t, fixture(t));
  const { taskId } = await start('ok');
  const waiting = await call('turn/wait', { taskId, outputMode: 'none', timeoutMs: 0 });
  assert.equal(waiting.content, undefined);
  assert.equal(waiting.result, undefined);
  assert.deepEqual((await call('turn/result', { taskId, outputMode: 'final' })).content, []);
  await call('turn/wait', { taskId });
  const result = await call('turn/result', { taskId, outputMode: 'final' });
  assert.equal(result.outputFallbackReason, 'message_boundaries_unavailable');
  assert.equal(result.content[0].text, 'fixture ok');
  assert.equal(result.result, undefined);
  assert.equal(
    (await raw('turn/result', { taskId, outputMode: 'invalid' })).structuredContent.success,
    false
  );
  assert.equal((await call('turn/poll', { taskId, cursor: 0 })).content[0].text, 'fixture ok');
});
for (const method of ['resume', 'load'])
  test(
    'worker restores once via ' +
      method +
      ' before a new turn, retains selected output and forgets idle sessions',
    {
      skip:
        process.platform === 'win32' ||
        parseInt(process.versions.node) < 22 ||
        /^22\.([0-9]|1[012])\./.test(process.versions.node),
    },
    async (t) => {
      const env = { ...fixture(t), MOCK_RESTORE: method };
      const service = (cmd) => {
        const r = spawnSync(process.execPath, [cli, 'service', cmd, 'recover'], {
          env,
          encoding: 'utf8',
        });
        assert.equal(r.status, 0, r.stderr);
        return JSON.parse(r.stdout);
      };
      const connect = () => client(t, env, ['--connect', 'recover']);
      const a = await connect();
      try {
        const { sessionId, taskId } = await a.start('messages', { outputMode: 'final' });
        const reply = await a.call('turn/wait', { taskId });
        assert.equal(reply.content[0].text, 'Final answer');
        assert.equal(reply.result, undefined);
        assert.equal(
          (await a.call('turn/result', { taskId, outputMode: 'full' })).content[0].text,
          'Working...Final answer'
        );
        assert.equal((await a.call('session/status', { sessionId })).status, 'online');
        await a.m.close();
        assert.equal(service('stop').running, false);
        const b = await connect();
        try {
          assert.equal((await b.call('session/list', {})).sessions[0].status, 'recoverable');
          assert.equal((await b.call('turn/result', { taskId })).content[0].text, 'Final answer');
          assert.equal((await b.call('session/list', {}, 'test-two')).sessions.length, 0);
          assert.equal(
            (await b.raw('session/resume', { sessionId }, 'test-two')).structuredContent.success,
            false
          );
          const [next, restored] = await Promise.all([
            b.call('turn/start', { sessionId, prompt: [{ type: 'text', text: 'ok' }] }),
            b.call('session/resume', { sessionId }),
          ]);
          assert.equal(restored.status, 'online');
          assert.equal(readFileSync(join(env.HOME, 'opened'), 'utf8'), 'session/' + method + '\n');
          assert.equal(
            (await b.raw('session/forget', { sessionId })).structuredContent.success,
            false
          );
          assert.equal(
            (await b.call('turn/wait', { taskId: next.taskId })).content[0].text,
            'fixture ok'
          );
          assert.equal((await b.call('session/forget', { sessionId })).forgotten, true);
          assert.equal(
            (await b.raw('turn/start', { sessionId, prompt: [{ type: 'text', text: 'ok' }] }))
              .structuredContent.code,
            'session_not_found'
          );
          assert.equal((await b.call('turn/list', {})).tasks.length, 2);
        } finally {
          await b.m.close();
        }
      } finally {
        await a.m.close();
        service('stop');
      }
    }
  );
