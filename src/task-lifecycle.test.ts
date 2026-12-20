import { describe, expect, it, vi } from 'vitest';

import { delivery, TaskEvents } from './core/task-events.js';
import { AcpExecutor } from './executors/acp.js';

describe('task lifecycle', () => {
  it('caps large deltas, exposes truncation and expires results', async () => {
    const acp = new AcpExecutor();
    Object.assign(acp, { sendRequest: vi.fn(() => new Promise(() => {})) });
    const { turnId } = (await acp['startPromptTurn']('agent', 'session', { messageId: 'm' })) as {
      turnId: string;
    };
    acp['completePromptTurn'](turnId, {
      stopReason: 'end_turn',
      content: [{ type: 'text', text: 'a'.repeat(200001) }],
    });
    expect(acp.snapshot(turnId, true)).toMatchObject({
      status: 'completed',
      state: 'completed',
      done: true,
      truncated: true,
      content: [{ text: 'a'.repeat(200000) }],
    });
    expect(acp.cleanupFinishedTurns(-1)).toBe(1);
    expect(acp.snapshot(turnId)).toBeUndefined();
  });
  it('prevents one app settling another agent’s request', () => {
    const acp = new AcpExecutor();
    const resolve = vi.fn();
    acp['pendingRequests'].set('1', {
      appId: 'agent',
      method: 'session/new',
      resolve,
      reject: vi.fn(),
    });
    const response = { jsonrpc: '2.0' as const, id: 1, result: {} };
    acp['dispatchMessage'](response, 'other');
    expect(resolve).not.toHaveBeenCalled();
    acp['dispatchMessage'](response, 'agent');
    expect(resolve).toHaveBeenCalledOnce();
  });
  it('rejects invalid delivery options and isolates subscriber failures', () => {
    expect(() => delivery({ mode: 'all' })).toThrow();
    expect(() => delivery({ events: ['typo'] })).toThrow();
    const events = new TaskEvents();
    events.subscribe(() => {
      throw new Error('test');
    });
    const receive = vi.fn();
    const off = events.subscribe(receive);
    const event = {
      kind: 'status',
      app: 'test',
      taskId: 'one',
      status: 'completed',
      sequence: 1,
      delivery: delivery({ mode: 'poll' }),
    } as const;
    events.emit(event);
    off();
    events.emit(event);
    expect(receive).toHaveBeenCalledOnce();
  });
});
