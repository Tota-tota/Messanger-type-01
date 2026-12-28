import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { io as client } from 'socket.io-client';
import { cleanText, createChatServer } from '../server.js';
import { openStorage } from '../storage.js';

test('cleanText trims and limits user input', () => {
  assert.equal(cleanText('  hello   world  '), 'hello  world');
  assert.equal(cleanText('abcdef', 3), 'abc');
  assert.equal(cleanText(null), '');
});

async function start() {
  const db = await openStorage(process.env.TEST_DATABASE_URL);
  const { httpServer, io } = createChatServer(db);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${httpServer.address().port}`,
    async close() {
      await io.close();
      await db.end();
    },
  };
}

async function account(url, action, credentials, cookie) {
  return fetch(`${url}/api/account/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(credentials),
  });
}

async function connect(url, cookie) {
  const socket = client(url, { extraHeaders: { Cookie: cookie }, reconnection: false, transports: ['websocket'] });
  try {
    await Promise.race([
      once(socket, 'connect'),
      once(socket, 'connect_error').then(([error]) => { throw error; }),
    ]);
    return socket;
  } catch (error) {
    socket.close();
    throw error;
  }
}

test('accounts and delivered messages survive a server restart', { timeout: 20000 }, async () => {
  const suffix = crypto.randomUUID().slice(0, 8);
  const alice = { name: `alice_${suffix}`, password: 'local-test-password' };
  const bob = { name: `bob_${suffix}`, password: 'local-test-password' };
  const first = await start();
  let aliceCookie;
  let messageId;
  let directId;
  let deletedId;
  try {
    assert.equal((await (await fetch(first.url + '/api/health')).json()).status, 'ok');
    assert.deepEqual((await (await fetch(first.url + '/api/rooms')).json()).map(({ id }) => id),
      ['general', 'random', 'product']);
    await assert.rejects(connect(first.url, ''), /Требуется вход/);
    const registration = await account(first.url, 'register', alice);
    assert.equal(registration.status, 200);
    const setCookie = registration.headers.get('set-cookie');
    assert.match(setCookie, /HttpOnly/i);
    aliceCookie = setCookie.split(';')[0];
    assert.equal((await account(first.url, 'register', alice)).status, 409);
    const bobRegistration = await account(first.url, 'register', bob);
    assert.equal(bobRegistration.status, 200);
    const sender = await connect(first.url, aliceCookie);
    const receiver = await connect(first.url, bobRegistration.headers.get('set-cookie').split(';')[0]);
    assert.equal((await sender.timeout(2000).emitWithAck('join', { room: 'general', name: bob.name })).ok, true);
    assert.equal((await receiver.timeout(2000).emitWithAck('join', { room: 'general' })).ok, true);
    const delivery = once(receiver, 'message');
    const ack = await sender.timeout(2000).emitWithAck('message', { text: 'Persistent test message' });
    assert.equal(ack.ok, true);
    messageId = ack.id;
    const [message] = await delivery;
    assert.equal(message.id, messageId);
    assert.equal(message.name, alice.name);
    const reaction = once(receiver, 'reaction');
    sender.emit('react', { messageId, emoji: '👍' });
    assert.equal((await reaction)[0].reactions['👍'], 1);
    const outsiderRegistration = await account(first.url, 'register', { ...alice, name: `other_${suffix}` });
    const outsider = await connect(first.url, outsiderRegistration.headers.get('set-cookie').split(';')[0]);
    const call = (socket, event, data = {}) => socket.timeout(2000).emitWithAck(event, data);
    assert.deepEqual((await call(sender, 'user:search', { query: bob.name.toUpperCase() })).names, [bob.name]);
    const opened = await call(sender, 'dialog:open', { peer: bob.name });
    assert.equal(opened.ok, true);
    assert.equal(opened.readThrough, '0');
    assert.equal((await call(outsider, 'join', { room: opened.room })).ok, false);
    assert.deepEqual((await call(outsider, 'dialog:open', { peer: bob.name })).messages, []);
    const listed = once(receiver, 'dialogs:changed');
    const sent = await call(sender, 'message', { text: 'Private restart check' });
    assert.equal(sent.ok, true);
    directId = sent.id;
    await listed;
    assert.deepEqual((await call(receiver, 'dialogs:list')).peers, [alice.name]);
    assert.deepEqual((await call(outsider, 'dialogs:list')).peers, []);
    assert.deepEqual((await call(receiver, 'dialogs:list')).dialogs, [{ peer: alice.name, unread: 1 }]);
    assert.deepEqual((await call(sender, 'dialogs:list')).dialogs, [{ peer: bob.name, unread: 0 }]);
    const receiptEvent = once(sender, 'dialog:receipt');
    const receivedHistory = await call(receiver, 'dialog:open', { peer: alice.name });
    assert.equal(receivedHistory.messages[0].id, directId);
    assert.deepEqual((await receiptEvent)[0], { room: opened.room, through: receivedHistory.messages[0].sequence });
    assert.equal((await call(receiver, 'dialogs:list')).dialogs[0].unread, 0);
    let leaked = false;
    outsider.on('message', () => { leaked = true; });
    const answer = once(sender, 'message');
    assert.equal((await call(receiver, 'message', { text: 'Private reply' })).ok, true);
    const [replyMessage] = await answer;
    assert.equal(replyMessage.text, 'Private reply');
    assert.equal((await call(sender, 'dialogs:list')).dialogs[0].unread, 1);
    assert.equal((await call(outsider, 'dialog:read', { room: opened.room, messageId: replyMessage.id })).ok, false);
    const liveReceipt = once(receiver, 'dialog:receipt');
    assert.equal((await call(sender, 'dialog:read', { room: opened.room, messageId: replyMessage.id })).ok, true);
    assert.deepEqual((await liveReceipt)[0], { room: opened.room, through: replyMessage.sequence });
    assert.equal((await call(sender, 'dialogs:list')).dialogs[0].unread, 0);
    assert.deepEqual((await call(outsider, 'dialog:open', { peer: bob.name })).messages, []);
    assert.equal(leaked, false);
    const sentIds = [directId, (await call(receiver, 'dialog:open', { peer: alice.name })).messages[1].id];
    for (let index = 0; index < 203; index++) {
      const sentPageMessage = await call(sender, 'message', { text: `History item ${index}` });
      assert.equal(sentPageMessage.ok, true);
      sentIds.push(sentPageMessage.id);
    }
    const recent = await call(receiver, 'dialog:open', { peer: alice.name });
    assert.deepEqual(recent.messages.map(({ id }) => id), sentIds.slice(105));
    const cursor = { room: recent.room, before: recent.nextCursor };
    assert.equal((await call(outsider, 'dialog:history', cursor)).ok, false);
    assert.equal((await call(receiver, 'dialog:history', { ...cursor, before: '9999999999999999999' })).ok, false);
    await call(sender, 'message', { text: 'New message between history requests' });
    const older = await call(receiver, 'dialog:history', cursor);
    assert.deepEqual(older.messages.map(({ id }) => id), sentIds.slice(5, 105));
    const oldest = await call(receiver, 'dialog:history', { ...cursor, before: older.nextCursor });
    assert.deepEqual(oldest.messages.map(({ id }) => id), sentIds.slice(0, 5));
    assert.equal(oldest.nextCursor, null);
    assert.equal((await call(outsider, 'message', { text: 'Cross-dialog quote', replyTo: directId })).ok, false);
    const liveQuote = once(sender, 'message');
    const quoted = await call(receiver, 'message', { text: 'Reply to an old message', replyTo: directId });
    assert.equal(quoted.ok, true);
    const [quoteMessage] = await liveQuote;
    assert.equal(quoteMessage.quote.id, directId);
    assert.equal(quoteMessage.quote.name, alice.name);
    const target = { room: opened.room, messageId: directId };
    assert.equal((await call(receiver, 'message:edit', { ...target, text: 'Forbidden edit' })).ok, false);
    assert.equal((await call(receiver, 'message:delete', target)).ok, false);
    const editEvent = once(receiver, 'message:edited');
    assert.equal((await call(sender, 'message:edit', { ...target, text: 'Edited private message' })).ok, true);
    assert.deepEqual((await editEvent)[0], { ...target, text: 'Edited private message', revision: 1 });
    const disposable = await call(sender, 'message', { text: 'Delete this draft' });
    assert.equal(disposable.ok, true);
    deletedId = disposable.id;
    assert.equal((await call(receiver, 'message', { text: 'Reply to message that will be deleted', replyTo: deletedId })).ok, true);
    const deleteEvent = once(receiver, 'message:deleted');
    assert.equal((await call(sender, 'message:delete', { ...target, messageId: deletedId })).ok, true);
    assert.deepEqual((await deleteEvent)[0], { room: opened.room, messageId: deletedId });
    assert.equal((await call(receiver, 'message', { text: 'Reply to deleted message', replyTo: deletedId })).ok, false);
  } finally {
    await first.close();
  }

  const second = await start();
  try {
    const session = await connect(second.url, aliceCookie);
    assert.equal((await session.timeout(2000).emitWithAck('dialogs:list', {})).dialogs[0].unread, 2);
    const direct = await session.timeout(2000).emitWithAck('dialog:open', { peer: bob.name });
    const older = await session.timeout(2000).emitWithAck('dialog:history', { room: direct.room, before: direct.nextCursor });
    const oldest = await session.timeout(2000).emitWithAck('dialog:history', { room: direct.room, before: older.nextCursor });
    assert.equal(oldest.messages[0].id, directId);
    assert.equal(oldest.messages[0].text, 'Edited private message');
    assert.equal(oldest.messages[0].revision, 1);
    assert.ok([...direct.messages, ...older.messages, ...oldest.messages].every(({ id }) => id !== deletedId));
    assert.equal(direct.messages.find(({ replyTo }) => replyTo === directId).quote.text, 'Edited private message');
    assert.equal(direct.messages.find(({ replyTo }) => replyTo === deletedId).quote, null);
    assert.ok(BigInt(direct.readThrough) >= BigInt(oldest.messages[0].sequence));
    const history = await session.timeout(2000).emitWithAck('join', { room: 'general' });
    assert.equal(history.messages.find(({ id }) => id === messageId).reactions['👍'], 1);
    assert.equal((await account(second.url, 'logout', {}, aliceCookie)).status, 200);
    await assert.rejects(connect(second.url, aliceCookie), /Требуется вход/);
    assert.equal((await account(second.url, 'login', { ...alice, password: 'wrong-password' })).status, 401);
    assert.equal((await account(second.url, 'login', alice)).status, 200);
  } finally {
    await second.close();
  }
});
