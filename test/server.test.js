import test from 'node:test';
import assert from 'node:assert/strict';
import { io as client } from 'socket.io-client';
import { cleanText, createChatServer, publicRooms } from '../server.js';

test('cleanText trims and limits user input', () => {
  assert.equal(cleanText('  hello   world  '), 'hello  world');
  assert.equal(cleanText('abcdef', 3), 'abc');
  assert.equal(cleanText(null), '');
});

test('default rooms are available', () => {
  assert.deepEqual(publicRooms().map(({ id }) => id), ['general', 'random', 'product']);
});

test('health endpoint reports a working server', async () => {
  const { httpServer } = createChatServer();
  await new Promise((resolve) => httpServer.listen(0, resolve));
  const { port } = httpServer.address();
  const response = await fetch(`http://127.0.0.1:${port}/api/health`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, 'ok');
  await new Promise((resolve) => httpServer.close(resolve));
});

test('two clients exchange a real-time message', async () => {
  const { httpServer } = createChatServer();
  await new Promise((resolve) => httpServer.listen(0, resolve));
  const { port } = httpServer.address();
  const alice = client(`http://127.0.0.1:${port}`);
  const bob = client(`http://127.0.0.1:${port}`);
  await Promise.all([alice, bob].map((socket) => new Promise((resolve) => socket.on('connect', resolve))));
  await Promise.all([
    new Promise((resolve) => alice.emit('join', { name: 'Alice', room: 'general' }, resolve)),
    new Promise((resolve) => bob.emit('join', { name: 'Bob', room: 'general' }, resolve)),
  ]);
  const received = new Promise((resolve) => bob.once('message', resolve));
  alice.emit('message', { text: 'Hello, Bob!' });
  assert.equal((await received).text, 'Hello, Bob!');
  alice.close(); bob.close();
  await new Promise((resolve) => httpServer.close(resolve));
});
