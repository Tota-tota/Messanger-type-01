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
    db,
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
    assert.equal((await sender.timeout(2000).emitWithAck('react', { messageId, emoji: '👍' })).applied, true);
    assert.equal((await reaction)[0].reactions['👍'], 1);
    assert.equal((await sender.timeout(2000).emitWithAck('react', { messageId, emoji: '👍' })).applied, false);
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
    const { rows: fixtures } = await first.db.query(`
      WITH fixture AS (
        SELECT n, gen_random_uuid() AS id FROM generate_series(1, 203) n
      ), saved AS (
        INSERT INTO pulse_messages (id, room, body)
        SELECT id, $1, jsonb_build_object('id', id, 'room', $1::text, 'name', $2::text,
          'text', 'History item ' || n, 'color', '#8067ff', 'time', 1700000000000::bigint, 'reactions', '{}'::jsonb)
        FROM fixture ORDER BY n RETURNING id, sequence
      ) SELECT id FROM saved ORDER BY sequence
    `, [opened.room, alice.name]);
    sentIds.push(...fixtures.map(({ id }) => id));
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
    const around = await call(receiver, 'dialog:around', { room: recent.room, messageId: directId });
    assert.ok(around.ok);
    assert.equal(around.messages.at(-1).id, directId);
    assert.equal((await call(outsider, 'dialog:around', { room: recent.room, messageId: directId })).ok, false);
    const found = await call(receiver, 'dialog:search', { room: recent.room, query: 'HISTORY ITEM' });
    assert.equal(found.matches.length, 20);
    assert.ok(found.nextCursor);
    const nextMatches = await call(receiver, 'dialog:search', { room: recent.room, query: 'history item', before: found.nextCursor });
    assert.equal(new Set([...found.matches, ...nextMatches.matches].map(({ id }) => id)).size, 40);
    assert.equal((await call(outsider, 'dialog:search', { room: recent.room, query: 'history item' })).ok, false);
    const oldMessage = await call(receiver, 'dialog:search', { room: recent.room, query: 'Private restart check' });
    assert.deepEqual(oldMessage.matches.map(({ id }) => id), [directId]);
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
    const draft = { room: opened.room, text: 'Delete this draft', requestId: crypto.randomUUID() };
    const [disposable, retry] = await Promise.all([
      call(sender, 'message', draft), call(sender, 'message', draft),
    ]);
    assert.equal(disposable.ok, true);
    assert.deepEqual(retry, disposable);
    const copies = await first.db.query('SELECT id FROM pulse_messages WHERE id = $1', [disposable.id]);
    assert.equal(copies.rowCount, 1);
    deletedId = disposable.id;
    assert.equal((await call(receiver, 'message', { text: 'Reply to message that will be deleted', replyTo: deletedId })).ok, true);
    const deleteEvent = once(receiver, 'message:deleted');
    assert.equal((await call(sender, 'message:delete', { ...target, messageId: deletedId })).ok, true);
    assert.deepEqual((await deleteEvent)[0], { room: opened.room, messageId: deletedId });
    assert.deepEqual(await call(sender, 'message', draft), disposable);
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

test('invite-only registration authorizes the configured issuer and spends a code once', { timeout: 20000 }, async () => {
  const originalMode = process.env.PULSE_INVITE_ONLY;
  const originalAdmin = process.env.PULSE_INVITE_ADMIN;
  const suffix = crypto.randomUUID().slice(0, 8);
  const issuer = { name: `issuer_${suffix}`, password: 'invitation-check-password' };
  const other = { name: `other_${suffix}`, password: 'invitation-check-password' };
  delete process.env.PULSE_INVITE_ONLY;
  delete process.env.PULSE_INVITE_ADMIN;
  let bootstrap;
  let server;
  try {
    bootstrap = await start();
    const issuedAccount = await account(bootstrap.url, 'register', issuer);
    const otherAccount = await account(bootstrap.url, 'register', other);
    assert.equal(issuedAccount.status, 200);
    assert.equal(otherAccount.status, 200);
    const issuerCookie = issuedAccount.headers.get('set-cookie').split(';')[0];
    const otherCookie = otherAccount.headers.get('set-cookie').split(';')[0];
    await bootstrap.close();
    bootstrap = null;
    process.env.PULSE_INVITE_ONLY = '1';
    process.env.PULSE_INVITE_ADMIN = issuer.name;
    server = await start();
    assert.equal((await account(server.url, 'register', { ...other, name: `new_${suffix}` })).status, 403);
    assert.equal((await account(server.url, 'invite-create', {}, otherCookie)).status, 403);
    const issue = () => account(server.url, 'invite-create', {}, issuerCookie);
    const created = await issue();
    assert.equal(created.status, 201);
    const { inviteCode } = await created.json();
    assert.match(inviteCode, /^[0-9a-f]{48}$/);
    const tryRegister = (prefix, candidate) => account(server.url, 'register', {
      name: `${prefix}_${suffix}`, password: issuer.password, inviteCode: candidate,
    });
    const draws = await Promise.all([tryRegister('first', inviteCode), tryRegister('second', inviteCode)]);
    assert.deepEqual(draws.map(({ status }) => status).sort(), [200, 403]);
    const listed = async () => (await (await account(server.url, 'invite-list', {}, issuerCookie)).json()).invites;
    assert.equal((await listed())[0].status, 'used');
    assert.equal((await server.db.query('SELECT 1 FROM pulse_invites WHERE token_hash = $1', [inviteCode])).rowCount, 0);
    const toRevoke = await (await issue()).json();
    const active = (await listed()).find(({ status }) => status === 'active');
    assert.equal((await account(server.url, 'invite-revoke', { id: active.id }, issuerCookie)).status, 200);
    assert.equal((await tryRegister('revoked', toRevoke.inviteCode)).status, 403);
    assert.equal((await listed()).find(({ id }) => id === active.id).status, 'revoked');
    assert.equal((await account(server.url, 'login', other)).status, 200);
  } finally {
    if (bootstrap) await bootstrap.close();
    if (server) await server.close();
    if (originalMode === undefined) delete process.env.PULSE_INVITE_ONLY; else process.env.PULSE_INVITE_ONLY = originalMode;
    if (originalAdmin === undefined) delete process.env.PULSE_INVITE_ADMIN; else process.env.PULSE_INVITE_ADMIN = originalAdmin;
  }
});

test('security headers, account recovery, and revocation', { timeout: 20000 }, async () => {
  const server = await start();
  try {
    const homepage = await fetch(server.url);
    assert.match(homepage.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(homepage.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(homepage.headers.get('x-powered-by'), null);
    const credentials = { name: `recover_${crypto.randomUUID().slice(0, 8)}`, password: 'initial-password-1' };
    const registration = await account(server.url, 'register', credentials);
    assert.equal(registration.status, 200);
    const cookie = registration.headers.get('set-cookie').split(';')[0];
    const socket = await connect(server.url, cookie);
    const issued = await account(server.url, 'recovery-code', { password: credentials.password }, cookie);
    const { recoveryCode } = await issued.json();
    assert.match(recoveryCode, /^[0-9a-f]{48}$/);
    assert.equal(issued.headers.get('cache-control'), 'no-store');
    const change = { name: credentials.name, recoveryCode, newPassword: 'updated-password-2' };
    const disconnected = once(socket, 'disconnect');
    assert.equal((await account(server.url, 'reset', change)).status, 200);
    await disconnected;
    assert.equal((await account(server.url, 'reset', change)).status, 401);
    assert.equal((await account(server.url, 'login', credentials)).status, 401);
    const current = await account(server.url, 'login', { ...credentials, password: change.newPassword });
    assert.equal(current.status, 200);
    const currentCookie = current.headers.get('set-cookie').split(';')[0];
    const changed = await account(server.url, 'password',
      { password: change.newPassword, newPassword: 'another-password-3' }, currentCookie);
    assert.equal(changed.status, 200);
    assert.equal((await account(server.url, 'login', { ...credentials, password: 'another-password-3' })).status, 200);
    await assert.rejects(connect(server.url, currentCookie), /Требуется вход/);
  } finally {
    await server.close();
  }
});

test('a message sent between the history snapshot and join acknowledgement is delivered', { timeout: 15000 }, async () => {
  const server = await start();
  const query = server.db.query.bind(server.db);
  let resume;
  try {
    const suffix = crypto.randomUUID().slice(0, 8);
    const names = [`race_a_${suffix}`, `race_b_${suffix}`];
    const sockets = [];
    for (const name of names) {
      const response = await account(server.url, 'register', { name, password: 'browser-race-password' });
      assert.equal(response.status, 200);
      sockets.push(await connect(server.url, response.headers.get('set-cookie').split(';')[0]));
    }
    const [sender, receiver] = sockets;
    const call = (socket, event, data = {}) => socket.timeout(4000).emitWithAck(event, data);
    const join = await call(sender, 'dialog:open', { peer: names[1] });
    let captured;
    const snapshot = new Promise((resolve) => { captured = resolve; });
    const held = new Promise((resolve) => { resume = resolve; });
    server.db.query = async (sql, args) => {
      const result = await query(sql, args);
      if (sql.includes('SELECT m.sequence, m.body') && args[0] === join.room) {
        captured();
        await held;
      }
      return result;
    };
    const pendingJoin = call(receiver, 'dialog:open', { peer: names[0] });
    await snapshot;
    const arriving = once(receiver, 'message');
    const sent = await call(sender, 'message', { text: 'Arrived during history loading', room: join.room });
    const [message] = await arriving;
    resume();
    assert.equal((await pendingJoin).messages.length, 0);
    assert.equal(message.id, sent.id);
    for (let index = 0; index < 30; index++) {
      assert.equal((await call(sender, 'user:search', { query: names[1] })).ok, true);
    }
    assert.equal((await call(sender, 'user:search', { query: names[1] })).ok, false);
  } finally {
    resume?.();
    server.db.query = query;
    await server.close();
  }
});

test('private blocks stop new contact, preserve history, and persist after restart', { timeout: 20000 }, async () => {
  const suffix = crypto.randomUUID().slice(0, 8);
  const accounts = [`block_a_${suffix}`, `block_b_${suffix}`];
  const first = await start();
  const cookies = [];
  const call = (socket, event, data = {}) => socket.timeout(4000).emitWithAck(event, data);
  let room;
  let messageId;
  try {
    const sockets = [];
    for (const name of accounts) {
      const registered = await account(first.url, 'register', { name, password: 'blocking-test-password' });
      assert.equal(registered.status, 200);
      const cookie = registered.headers.get('set-cookie').split(';')[0];
      cookies.push(cookie);
      sockets.push(await connect(first.url, cookie));
    }
    const [a, b] = sockets;
    const opened = await call(a, 'dialog:open', { peer: accounts[1] });
    assert.equal(opened.canSend, true);
    room = opened.room;
    assert.equal((await call(b, 'dialog:open', { peer: accounts[0] })).ok, true);
    const initial = await call(b, 'message', { room, text: 'Earlier retained history' });
    assert.equal(initial.ok, true);
    messageId = initial.id;
    const change = once(b, 'dialog:block-changed');
    assert.equal((await call(a, 'dialog:set-block', { room, blocked: true })).ok, true);
    assert.equal((await change)[0].room, room);
    assert.deepEqual(await call(a, 'dialog:block-state', { room }), { ok: true, blockedByYou: true, canSend: false });
    assert.deepEqual(await call(b, 'dialog:block-state', { room }), { ok: true, blockedByYou: false, canSend: false });
    assert.equal((await call(b, 'message', { room, text: 'Blocked message' })).code, 'dialog_unavailable');
    assert.equal((await call(b, 'message', { room, text: 'Blocked reply', replyTo: messageId })).code, 'dialog_unavailable');
    assert.equal((await call(b, 'message:edit', { room, messageId, text: 'Blocked edit' })).code, 'dialog_unavailable');
    assert.equal((await call(a, 'react', { messageId, emoji: '👍' })).code, 'dialog_unavailable');
    assert.equal((await call(b, 'dialog:set-block', { room, blocked: false })).ok, true);
    assert.equal((await call(b, 'dialog:block-state', { room })).canSend, false);
    const stored = await first.db.query('SELECT id FROM pulse_messages WHERE room = $1', [room]);
    assert.deepEqual(stored.rows, [{ id: messageId }]);
    assert.equal((await call(b, 'join', { room: 'general' })).ok, true);
    assert.equal((await call(b, 'message', { room: 'general', text: 'Public channel remains available' })).ok, true);
  } finally {
    await first.close();
  }

  const second = await start();
  try {
    const a = await connect(second.url, cookies[0]);
    const b = await connect(second.url, cookies[1]);
    const restored = await call(a, 'dialog:open', { peer: accounts[1] });
    assert.equal(restored.blockedByYou, true);
    assert.equal(restored.messages[0].id, messageId);
    assert.equal(restored.messages[0].text, 'Earlier retained history');
    assert.equal((await call(b, 'dialog:open', { peer: accounts[0] })).canSend, false);
    assert.equal((await call(b, 'dialog:set-block', { room, blocked: true })).ok, true);
    assert.equal((await call(a, 'dialog:set-block', { room, blocked: false })).ok, true);
    assert.equal((await call(a, 'dialog:block-state', { room })).canSend, false);
    assert.equal((await call(b, 'dialog:set-block', { room, blocked: false })).ok, true);
    const delivered = once(a, 'message');
    const result = await call(b, 'message', { room, text: 'Allowed after unblocking' });
    assert.equal(result.ok, true);
    assert.equal((await delivered)[0].id, result.id);
  } finally {
    await second.close();
  }
});
