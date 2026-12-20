import { describe, it, expect, vi } from 'vitest';

import { descriptor } from './discovery/descriptors/codex-agent.js';
import { AcpExecutor } from './executors/acp.js';
import { unit } from './mcp/service.js';
import * as audit from './utils/audit.js';

describe('service startup files', () => {
  it('escapes both service formats and keeps the executable path intact', () => {
    const args = ['/home/user', '/bin/node', '/a & b/<cli> %.js', '/usr/bin:/bin'] as const;
    expect(unit('work', 'darwin', ...args).body).toContain('/a &amp; b/&lt;cli&gt; %.js');
    expect(unit('work', 'linux', ...args).body).toContain(
      'ExecStart="/bin/node" "/a & b/<cli> %%.js" "--daemon" "work"'
    );
    expect(() => unit('work', 'linux', '/tmp', '/bin/node', '/tmp\nfoo', '')).toThrow();
  });
});
describe('Codex review events', () => {
  it('acknowledges policy before sending a background prompt and refuses changes during a turn', async () => {
    const e = new AcpExecutor();
    const send = vi
      .fn()
      .mockResolvedValueOnce({ sessionId: 'idle' })
      .mockResolvedValueOnce({})
      .mockImplementation(() => new Promise(() => {}));
    Object.assign(e, { ensureInitialized: vi.fn(), sendRequest: send });
    const run = (op: string, args: Record<string, unknown>): ReturnType<AcpExecutor['execute']> =>
      e.execute('codex', descriptor.access.config, op, args);
    await run('session/new', { cwd: '/tmp' });
    const args = {
      sessionId: 'idle',
      prompt: [{ type: 'text', text: 'hi' }],
      background: true,
      approvalPolicy: 'parent',
    };
    const t = await run('turn/start', args);
    expect(t).toMatchObject({ success: true, data: { reviewRoute: 'parent' } });
    expect(send.mock.calls.map((c) => c[1])).toEqual([
      'session/new',
      'session/set_mode',
      'session/prompt',
    ]);
    expect((await run('turn/start', { ...args, approvalPolicy: 'auto' })).success).toBe(false);
    e['completePromptTurn']((t.data as { taskId: string }).taskId, {
      stopReason: 'end_turn',
      content: [{ type: 'text', text: 'done' }],
    });
    e.stopAll();
  });

  it('correlates timed out Guardian reviews with retries and keeps raw inputs out of the audit', async () => {
    const spy = vi.spyOn(audit, 'audit').mockImplementation(() => {});
    const e = new AcpExecutor();
    try {
      const send = vi
        .fn()
        .mockResolvedValueOnce({ sessionId: 'test' })
        .mockResolvedValueOnce({})
        .mockImplementation(() => new Promise(() => {}));
      Object.assign(e, { ensureInitialized: vi.fn(), sendRequest: send });
      const run = (op: string, args: Record<string, unknown>): ReturnType<AcpExecutor['execute']> =>
        e.execute('codex', descriptor.access.config, op, args);
      await run('session/new', { cwd: '/tmp', approvalPolicy: 'parent' });
      const turn = await run('turn/start', {
        sessionId: 'test',
        background: true,
        prompt: [{ type: 'text', text: 'not-for-audit' }],
      });
      expect(turn).toMatchObject({ success: true, data: { reviewRoute: 'parent' } });
      const { taskId } = turn.data as { taskId: string };
      const sendReview = (reviewId: string, status: string): void => {
        const start = status === 'inProgress';
        e['capturePromptUpdate']('test', {
          update: {
            sessionUpdate: start ? 'tool_call' : 'tool_call_update',
            toolCallId: 'guardian_assessment:' + reviewId,
            [start ? 'rawInput' : 'rawOutput']: {
              reviewId,
              action: { command: 'hidden-action' },
              review: { status, rationale: 'private-reason' },
            },
          },
        });
      };
      sendReview('a', 'inProgress');
      sendReview('a', 'timedOut');
      sendReview('a', 'timedOut');
      sendReview('b', 'inProgress');
      sendReview('b', 'approved');
      expect(e.snapshot(taskId)).toMatchObject({
        reviewTimeouts: 1,
        diagnostic: 'downstream_review_timeout_reported',
        status: 'working',
      });
      const rows = spy.mock.calls.filter(([k]) => k === 'approvals').map(([, r]) => r);
      expect(rows).toHaveLength(4);
      expect(rows[3]).toMatchObject({
        decision: 'approved',
        attempt: 2,
        reviewer: 'auto',
        durationMs: expect.any(Number),
      });
      expect(JSON.stringify(spy.mock.calls)).not.toMatch(
        /hidden-action|private-reason|not-for-audit/
      );
      expect(send).toHaveBeenCalledTimes(3);
      e['completePromptTurn'](taskId, {
        stopReason: 'end_turn',
        content: [{ type: 'text', text: 'done' }],
      });
    } finally {
      e.stopAll();
      spy.mockRestore();
    }
  });
});
