#!/usr/bin/env node
const send = (o) => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
let prompt;
require('readline')
  .createInterface({ input: process.stdin })
  .on('line', (line) => {
    const { id, method, params, result } = JSON.parse(line);
    if (method === 'initialize')
      send({ id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: {} } } });
    else if (method === 'session/new')
      send({ id, result: { sessionId: require('node:crypto').randomUUID() } });
    else if (method === 'session/prompt') {
      prompt = id;
      const { sessionId } = params;
      const text = params.prompt[0].text;
      if (text === 'ask')
        return setTimeout(
          () =>
            send({
              id: 400,
              method: 'session/request_permission',
              params: {
                sessionId,
                toolCall: { title: 'test command' },
                options: [
                  { name: 'Yes', optionId: 'allow_once', kind: 'allow_once' },
                  { name: 'For session', optionId: 'allow_for_session', kind: 'allow_always' },
                  { name: 'No', optionId: 'reject_once' },
                ],
              },
            }),
          120
        );
      if (text === 'partial')
        return send({
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'partial result' },
            },
          },
        });
      if (text === 'long') return;
      if (text === 'reviewTimeout')
        return send({
          id,
          error: {
            code: -32603,
            message: 'Internal error',
            data: { message: 'automatic approval timed out' },
          },
        });
      if (text === 'fail')
        return send({ id, error: { code: -32603, message: 'error', data: { reason: 'test' } } });
      setTimeout(
        () =>
          send({
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'fixture ok' },
              },
            },
          }),
        100
      );
      setTimeout(() => send({ id, result: { stopReason: 'end_turn' } }), 400);
    } else if (id === 400)
      send({
        id: prompt,
        result: {
          stopReason: 'end_turn',
          content: [{ type: 'text', text: JSON.stringify(result) }],
        },
      });
    else if (id != null) send({ id, result: {} });
  });
