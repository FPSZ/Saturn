import { expect, it } from 'vitest';
import { connect, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { once } from 'node:events';
import { maxFrameBytes } from '@saturn-universe/protocol';
import type { ProtocolReply } from '@saturn-universe/protocol';
import { receiveCommands, ReplyWriter } from '../apps/runtime-host/src/ipc.js';

async function exchange(serve: (socket: Socket) => void, send: (socket: Socket) => void) {
  const peers = new Set<Socket>();
  const server = createServer((socket) => {
    peers.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => peers.delete(socket));
    serve(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address !== 'object') throw new Error('Missing TCP address');
  const socket = connect(address.port, '127.0.0.1');
  let text = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    text += String(chunk);
  });
  try {
    const ended = once(socket, 'end');
    await once(socket, 'connect');
    send(socket);
    await ended;
    return text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as ProtocolReply);
  } finally {
    socket.destroy();
    for (const peer of peers) peer.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const command = (requestId: string) =>
  JSON.stringify({
    protocolVersion: 1,
    requestId,
    commandId: requestId,
    command: { type: 'host.status' },
  }) + '\n';
const failure = (requestId: string): ProtocolReply => ({
  requestId,
  ok: false,
  error: { code: 'INVALID_COMMAND', message: 'invalid', retryable: false },
});

it('drains accepted replies before the byte-limit terminal error and rejects later writes', async () => {
  const payload = 'x'.repeat(maxFrameBytes - 1024);
  const replies = await exchange(
    (socket) => {
      const writer = new ReplyWriter(socket);
      expect(writer.write({ requestId: 'one', ok: true, result: payload })).toBe(true);
      expect(writer.write({ requestId: 'two', ok: true, result: payload })).toBe(true);
      expect(writer.write({ requestId: 'overflow', ok: true, result: payload })).toBe(false);
      expect(writer.write({ requestId: 'late', ok: true, result: null })).toBe(false);
    },
    () => {},
  );
  expect(replies.map((reply) => reply.requestId)).toEqual(['one', 'two', 'overflow']);
  expect(replies.slice(0, 2).every((reply) => reply.ok && reply.result === payload)).toBe(true);
  expect(replies[2]).toMatchObject({ ok: false, error: { code: 'HOST_BUSY' } });
}, 15000);

it.each([false, true])(
  'rejects an oversized frame once after earlier commands finish (newline=%s)',
  async (newline) => {
    const handled: string[] = [];
    const replies = await exchange(
      (socket) => {
        const writer = new ReplyWriter(socket);
        receiveCommands(
          socket,
          writer,
          async (request) => {
            handled.push(request.requestId);
            await new Promise((resolve) => setTimeout(resolve, 20));
            return { requestId: request.requestId, ok: true, result: 'accepted' };
          },
          failure,
        );
      },
      (socket) => {
        socket.write(command('first'));
        socket.write('x'.repeat(maxFrameBytes + 1) + (newline ? '\n' : ''));
        socket.write(command('after-invalid'));
      },
    );
    expect(handled).toEqual(['first']);
    expect(replies).toEqual([
      { requestId: 'first', ok: true, result: 'accepted' },
      {
        requestId: 'unknown',
        ok: false,
        error: {
          code: 'INVALID_COMMAND',
          message: 'frame too large',
          retryable: false,
        },
      },
    ]);
  },
  15000,
);

it('limits each frame instead of rejecting a chunk containing several valid frames', async () => {
  const padding = ' '.repeat(maxFrameBytes / 2);
  const replies = await exchange(
    (socket) => {
      const writer = new ReplyWriter(socket);
      let received = 0;
      receiveCommands(
        socket,
        writer,
        async (request) => {
          if (++received === 2) setImmediate(() => writer.end());
          return { requestId: request.requestId, ok: true, result: null };
        },
        failure,
      );
    },
    (socket) => socket.write(padding + command('one') + padding + command('two')),
  );
  expect(replies.map((reply) => reply.requestId)).toEqual(['one', 'two']);
}, 15000);
