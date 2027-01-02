import express from 'express';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Server } from 'socket.io';
import helmet from 'helmet';
import { mountAuth, sessionAccount, sessionKey } from './auth.js';
import { openStorage, transaction } from './storage.js';
import { fixedWindow } from './limits.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MAX_MESSAGES = 100;
const MAX_SEQUENCE = 9223372036854775807n;
const messageIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const blockedMessage = { ok: false, code: 'dialog_unavailable', error: 'Отправка в этот диалог недоступна' };
const rooms = new Map([
  ['general', seed('general', 'Добро пожаловать в Pulse! Здесь начинается общение команды.')],
  ['random', seed('random', 'Место для идей, мемов и разговоров не по теме.')],
  ['product', seed('product', 'Обсуждаем продукт и следующие улучшения.')],
]);

function seed(room, text) {
  return [{ id: `welcome-${room}`, room, text, name: 'Pulse Bot', color: '#7c5cff', time: Date.now() - 60000, reactions: {} }];
}

export function cleanText(value, max = 1200) {
  return typeof value === 'string' ? value.trim().replace(/\s{3,}/g, '  ').slice(0, max) : '';
}

export async function publicRooms(db) {
  const { rows } = await db.query(
    'SELECT room, count(*)::integer AS count FROM pulse_messages WHERE room = ANY($1::text[]) GROUP BY room',
    [[...rooms.keys()]],
  );
  return [...rooms.keys()].map((id) => ({ id, count: 1 + (rows.find((row) => row.room === id)?.count ?? 0) }));
}

async function blockState(db, { name, peer }) {
  if (!peer) return { blockedByYou: false, canSend: true };
  const { rows } = await db.query(`
    SELECT blocker FROM pulse_blocks
    WHERE (blocker = $1 AND blocked = $2) OR (blocker = $2 AND blocked = $1)
  `, [name, peer]);
  return { blockedByYou: rows.some(({ blocker }) => blocker === name), canSend: rows.length === 0 };
}

async function lockPrivateDialog(db, room) {
  await db.query('SELECT room FROM pulse_dialogs WHERE room = $1 FOR UPDATE', [room]);
}

function writeToDialog(db, dialog, write) {
  if (!dialog.peer) return write(db);
  return transaction(db, async (client) => {
    await lockPrivateDialog(client, dialog.room);
    if (!(await blockState(client, dialog)).canSend) return null;
    return write(client);
  });
}

export function createChatServer(db) {
  const users = new Map();
  const app = express();
  const eventLimit = fixedWindow({ maxKeys: 12000 });
  const connectionLimit = fixedWindow();
  const connectionCounts = new Map();
  const allowedOrigin = (origin, host) => {
    try {
      const configured = process.env.PULSE_ORIGIN || process.env.RENDER_EXTERNAL_URL;
      const parsed = new URL(origin);
      return configured ? parsed.origin === new URL(configured).origin
        : ['http:', 'https:'].includes(parsed.protocol) && parsed.host === host;
    } catch {
      return false;
    }
  };
  const production = process.env.NODE_ENV === 'production' || process.env.RENDER === 'true';
  if (process.env.RENDER === 'true') app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet({
    strictTransportSecurity: production,
    contentSecurityPolicy: {
      directives: {
        'style-src': ["'self'"],
        'connect-src': ["'self'", ...(process.env.RENDER_EXTERNAL_HOSTNAME ? [`wss://${process.env.RENDER_EXTERNAL_HOSTNAME}`] : [])],
        'frame-ancestors': ["'none'"],
        'upgrade-insecure-requests': production ? [] : null,
      },
    },
    frameguard: { action: 'deny' },
  }));
  app.use(express.json({ limit: '4kb' }));
  app.use(express.static(join(__dirname, 'public')));
  const httpServer = createServer(app);
  const io = new Server(httpServer, { maxHttpBufferSize: 8192, serveClient: true });
  io.engine.use((req, _res, next) => {
    if (req._query?.sid) return next();
    if (req.headers.origin && !allowedOrigin(req.headers.origin, req.headers.host)) return next(new Error('Origin denied'));
    const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim();
    const ip = process.env.RENDER === 'true' && forwarded ? forwarded : req.socket.remoteAddress;
    if (io.engine.clientsCount >= 250 || !connectionLimit(ip, 45, 60000)) return next(new Error('Connection limit'));
    next();
  });
  mountAuth(app, db, (key) => io.in(`session:${key}`).disconnectSockets(true), allowedOrigin);
  let healthProbe;
  let healthExpires = 0;
  app.get('/api/health', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!healthProbe || Date.now() >= healthExpires) {
      healthExpires = Infinity;
      healthProbe = db.query('SELECT 1').finally(() => { healthExpires = Date.now() + 5000; });
    }
    await healthProbe;
    res.json({ status: 'ok', users: onlineCount(), rooms: rooms.size });
  });
  app.get('/api/rooms', async (_req, res) => res.json(await publicRooms(db)));
  app.use((error, _req, res, _next) => {
    if (error.status === 400 || error.status === 413) {
      return res.status(error.status).json({ error: 'Некорректный запрос' });
    }
    console.error('HTTP request failed:', error.code);
    res.status(503).json({ error: 'Сервис временно недоступен' });
  });

  io.use(async (socket, next) => {
    try {
      const origin = socket.handshake.headers.origin;
      if (origin && !allowedOrigin(origin, socket.handshake.headers.host)) {
        return next(new Error('Origin denied'));
      }
      const key = sessionKey(socket.handshake.headers);
      const account = await sessionAccount(db, key);
      if (!account) return next(new Error('Требуется вход'));
      if ((connectionCounts.get(account.name) ?? 0) >= 8) return next(new Error('Слишком много подключений'));
      socket.data.account = account;
      socket.data.sessionKey = key;
      next();
    } catch {
      next(new Error('Сервис временно недоступен'));
    }
  });

  const handle = (fn) => async (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    try {
      await fn(payload, reply);
    } catch (error) {
      console.error('Chat action failed:', error.code);
      reply({ ok: false, error: 'Сервис временно недоступен' });
    }
  };

  const onlineCount = () => new Set([...users.values()].map(({ name }) => name)).size;
  let lastOnline = -1;
  const sendPresence = () => {
    const online = onlineCount();
    if (online !== lastOnline) {
      lastOnline = online;
      io.emit('presence', { online });
    }
  };
  const budgets = new Map([
    ['message', 60], ['message:edit', 60], ['message:delete', 40], ['react', 60],
    ['user:search', 30], ['dialog:open', 40], ['dialog:history', 60], ['dialog:around', 30], ['dialog:search', 25],
    ['dialogs:list', 160], ['dialog:read', 120], ['typing', 160], ['join', 40],
    ['dialog:block-state', 120], ['dialog:set-block', 20],
  ]);

  io.on('connection', (socket) => {
    const name = socket.data.account.name;
    let joinVersion = 0;
    let joining = Promise.resolve();
    connectionCounts.set(name, (connectionCounts.get(name) ?? 0) + 1);
    socket.use(([event, ...args], next) => {
      if (budgets.has(event) && eventLimit(`${name}:all`, 450, 60000)
          && eventLimit(`${name}:${event}`, budgets.get(event), 60000)) return next();
      const ack = args.at(-1);
      if (typeof ack === 'function') ack({ ok: false, error: 'Слишком много действий. Подождите немного.' });
    });
    socket.join(`session:${socket.data.sessionKey}`);
    socket.join(`account:${name}`);
    const expires = setTimeout(() => socket.disconnect(true),
      Math.max(0, socket.data.account.expires_at.getTime() - Date.now()));
    expires.unref();
    async function markRead(room, through) {
      const { rows } = await db.query(`
        UPDATE pulse_dialogs d
        SET first_read = CASE WHEN d.first_name = $2 THEN m.sequence ELSE d.first_read END,
            second_read = CASE WHEN d.second_name = $2 THEN m.sequence ELSE d.second_read END
        FROM pulse_messages m
        WHERE d.room = $1 AND m.room = d.room AND m.id = $3
          AND ((d.first_name = $2 AND d.first_read < m.sequence)
            OR (d.second_name = $2 AND d.second_read < m.sequence))
        RETURNING m.sequence AS through,
          CASE WHEN d.first_name = $2 THEN d.second_name ELSE d.first_name END AS peer
      `, [room, name, through]);
      if (rows.length) {
        io.to(`account:${name}`).emit('dialogs:changed');
        io.to(`account:${rows[0].peer}`).emit('dialog:receipt', { room, through: rows[0].through });
      }
    }

    async function historyPage(room, before) {
      const { rows } = await db.query(
        `SELECT m.sequence, m.body,
           CASE WHEN original.id IS NOT NULL THEN jsonb_build_object(
             'id', original.id, 'name', original.body->>'name',
             'text', left(original.body->>'text', 160),
             'revision', COALESCE((original.body->>'revision')::integer, 0)
           ) END AS quote
         FROM pulse_messages m
         LEFT JOIN pulse_messages original
           ON original.room = m.room AND original.id = (m.body->>'replyTo')::uuid
         WHERE m.room = $1 AND ($2::bigint IS NULL OR m.sequence < $2)
         ORDER BY m.sequence DESC LIMIT $3`, [room, before, MAX_MESSAGES + 1],
      );
      const page = rows.slice(0, MAX_MESSAGES).reverse();
      return {
        messages: page.map(({ body, sequence, quote }) => room.startsWith('dm:') ? { ...body, sequence, quote } : body),
        nextCursor: rows.length > MAX_MESSAGES ? page[0].sequence : null,
      };
    }

    async function joinRoom(room, peer, version, reply) {
      const task = joining.then(async () => {
        if (!socket.connected || version !== joinVersion) return reply({ ok: false });
        await socket.join(room);
        try {
          await finishJoin(room, peer, version, reply);
        } finally {
          if (users.get(socket.id)?.room !== room) await socket.leave(room);
        }
      });
      joining = task.catch(() => {});
      return task;
    }

    async function finishJoin(room, peer, version, reply) {
      const page = await historyPage(room, null);
      if (!socket.connected || version !== joinVersion) return reply({ ok: false });
      const latest = page.messages.at(-1);
      if (peer && latest) await markRead(room, latest.id);
      let readThrough = null;
      if (peer) {
        const { rows } = await db.query(`
          SELECT CASE WHEN first_name = $2 THEN second_read ELSE first_read END AS through
          FROM pulse_dialogs WHERE room = $1
        `, [room, name]);
        readThrough = rows[0].through;
      }
      const permissions = await blockState(db, { name, peer });
      if (!socket.connected || version !== joinVersion) return reply({ ok: false });
      const previous = users.get(socket.id);
      if (previous && previous.room !== room) socket.leave(previous.room);
      users.set(socket.id, { name, room, peer });
      reply({
        ok: true, room, peer,
        messages: [...(rooms.get(room) ?? []), ...page.messages],
        nextCursor: page.nextCursor, readThrough, online: onlineCount(), ...permissions,
      });
      sendPresence();
    }

    socket.on('join', handle(async (payload, reply) => {
      const room = payload?.room ?? 'general';
      if (!rooms.has(room)) return reply({ ok: false, error: 'Канал не найден' });
      await joinRoom(room, null, ++joinVersion, reply);
    }));

    socket.on('user:search', handle(async (payload, reply) => {
      const query = cleanText(payload?.query, 24).toLowerCase();
      if (!/^[a-z0-9_]{2,24}$/.test(query)) return reply({ ok: true, names: [] });
      const { rows } = await db.query(
        'SELECT name FROM pulse_accounts WHERE name <> $1 AND starts_with(name, $2) ORDER BY name LIMIT 10',
        [name, query],
      );
      reply({ ok: true, names: rows.map((row) => row.name) });
    }));

    socket.on('dialogs:list', handle(async (_payload, reply) => {
      const { rows } = await db.query(`
        SELECT CASE WHEN d.first_name = $1 THEN d.second_name ELSE d.first_name END AS peer,
          (
            SELECT count(*)::integer FROM pulse_messages m
            WHERE m.room = d.room AND m.room LIKE 'dm:%' AND m.sequence >
              CASE WHEN d.first_name = $1 THEN d.first_read ELSE d.second_read END
              AND m.body->>'name' = CASE WHEN d.first_name = $1 THEN d.second_name ELSE d.first_name END
          ) AS unread
        FROM pulse_dialogs d
        JOIN LATERAL (
          SELECT sequence FROM pulse_messages WHERE room = d.room ORDER BY sequence DESC LIMIT 1
        ) latest ON true
        WHERE d.first_name = $1 OR d.second_name = $1
        ORDER BY latest.sequence DESC
      `, [name]);
      reply({ ok: true, peers: rows.map(({ peer }) => peer), dialogs: rows });
    }));

    socket.on('dialog:open', handle(async (payload, reply) => {
      const version = ++joinVersion;
      const peer = cleanText(payload?.peer, 24).toLowerCase();
      if (peer === name || !/^[a-z0-9_]{3,24}$/.test(peer)) {
        return reply({ ok: false, error: 'Пользователь не найден' });
      }
      const { rowCount } = await db.query('SELECT 1 FROM pulse_accounts WHERE name = $1', [peer]);
      if (!rowCount) return reply({ ok: false, error: 'Пользователь не найден' });
      const [first, second] = [name, peer].sort();
      const room = `dm:${first}:${second}`;
      await db.query(
        'INSERT INTO pulse_dialogs (room, first_name, second_name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [room, first, second],
      );
      await joinRoom(room, peer, version, reply);
    }));

    socket.on('dialog:block-state', handle(async (payload, reply) => {
      const dialog = users.get(socket.id);
      if (!dialog?.peer || payload?.room !== dialog.room) return reply({ ok: false });
      const permissions = await blockState(db, dialog);
      if (dialog !== users.get(socket.id)) return reply({ ok: false });
      reply({ ok: true, ...permissions });
    }));

    socket.on('dialog:set-block', handle(async (payload, reply) => {
      const dialog = users.get(socket.id);
      if (!dialog?.peer || payload?.room !== dialog.room || typeof payload.blocked !== 'boolean') {
        return reply({ ok: false, error: 'Откройте личный диалог' });
      }
      const applied = await transaction(db, async (client) => {
        await lockPrivateDialog(client, dialog.room);
        if (!socket.connected || dialog !== users.get(socket.id)) return false;
        if (payload.blocked) {
          await client.query('INSERT INTO pulse_blocks (blocker, blocked) VALUES ($1, $2) ON CONFLICT DO NOTHING',
            [name, dialog.peer]);
        } else {
          await client.query('DELETE FROM pulse_blocks WHERE blocker = $1 AND blocked = $2', [name, dialog.peer]);
        }
        return true;
      });
      if (!applied) return reply({ ok: false, error: 'Диалог изменился' });
      io.to(`account:${name}`).to(`account:${dialog.peer}`).emit('dialog:block-changed', { room: dialog.room });
      reply({ ok: true });
    }));

    socket.on('dialog:history', handle(async (payload, reply) => {
      const dialog = users.get(socket.id);
      const { room, before } = payload ?? {};
      if (!dialog || room !== dialog.room) {
        return reply({ ok: false, error: 'Откройте нужный диалог' });
      }
      if (typeof before !== 'string' || !/^[1-9][0-9]{0,18}$/.test(before) || BigInt(before) > MAX_SEQUENCE) {
        return reply({ ok: false, error: 'Некорректная позиция в истории' });
      }
      const page = await historyPage(dialog.room, before);
      if (dialog !== users.get(socket.id)) return reply({ ok: false });
      reply({ ok: true, ...page });
    }));

    socket.on('dialog:around', handle(async (payload, reply) => {
      const dialog = users.get(socket.id);
      const { room, messageId } = payload ?? {};
      if (!dialog?.peer || room !== dialog.room || typeof messageId !== 'string'
          || !messageIdPattern.test(messageId)) return reply({ ok: false, error: 'Сообщение недоступно' });
      const { rows } = await db.query('SELECT sequence FROM pulse_messages WHERE room = $1 AND id = $2', [room, messageId]);
      if (!rows.length) return reply({ ok: false, error: 'Исходное сообщение недоступно' });
      const page = await historyPage(room, (BigInt(rows[0].sequence) + 1n).toString());
      if (dialog !== users.get(socket.id) || !page.messages.some(({ id }) => id === messageId)) {
        return reply({ ok: false, error: 'Исходное сообщение недоступно' });
      }
      reply({ ok: true, ...page });
    }));

    socket.on('dialog:search', handle(async (payload, reply) => {
      const dialog = users.get(socket.id);
      const { room, before = null } = payload ?? {};
      const query = typeof payload?.query === 'string' ? payload.query.trim() : '';
      if (!dialog?.peer || room !== dialog.room) return reply({ ok: false, error: 'Откройте нужный диалог' });
      if (query.length < 2 || query.length > 120 || query.includes('\0') ||
          before !== null && (typeof before !== 'string' || !/^[1-9][0-9]{0,18}$/.test(before) || BigInt(before) > MAX_SEQUENCE)) {
        return reply({ ok: false, error: 'Введите от 2 до 120 символов' });
      }
      const { rows } = await db.query(`
        SELECT id, sequence, body->>'name' AS name, body->>'time' AS time,
          substr(body->>'text', greatest(1, strpos(lower(body->>'text'), lower($2)) - 48), 180) AS excerpt
        FROM pulse_messages
        WHERE room = $1 AND ($3::bigint IS NULL OR sequence < $3) AND strpos(lower(body->>'text'), lower($2)) > 0
        ORDER BY sequence DESC LIMIT 21
      `, [room, query, before]);
      if (dialog !== users.get(socket.id)) return reply({ ok: false });
      reply({ ok: true, matches: rows.slice(0, 20), nextCursor: rows.length > 20 ? rows[19].sequence : null });
    }));

    socket.on('dialog:read', handle(async (payload, reply) => {
      const dialog = users.get(socket.id);
      const { room, messageId } = payload ?? {};
      if (!dialog?.peer || room !== dialog.room || typeof messageId !== 'string'
          || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(messageId)) {
        return reply({ ok: false });
      }
      await markRead(room, messageId);
      reply({ ok: true });
    }));

    socket.on('message', handle(async (payload, reply) => {
      const { text, replyTo, requestId, room: destination } = payload ?? {};
      const user = users.get(socket.id);
      const safeText = cleanText(text);
      if (!user || !safeText) return reply({ ok: false, error: 'Пустое сообщение' });
      if (destination != null && destination !== user.room
          || requestId != null && (typeof requestId !== 'string' || !messageIdPattern.test(requestId))) {
        return reply({ ok: false, error: 'Проверьте получателя сообщения' });
      }
      if (requestId) {
        const { rows } = await db.query(
          'SELECT message_id, room FROM pulse_send_requests WHERE author = $1 AND request_id = $2', [name, requestId],
        );
        if (rows.length) return reply(rows[0].room === user.room
          ? { ok: true, id: rows[0].message_id }
          : { ok: false, error: 'Запрос уже использован в другом чате' });
      }
      const message = {
        id: crypto.randomUUID(), room: user.room, text: safeText, name: user.name,
        color: colorFor(user.name), time: Date.now(), reactions: {},
      };
      let quote = null;
      if (replyTo != null) {
        if (!user.peer || typeof replyTo !== 'string' || !messageIdPattern.test(replyTo)) {
          return reply({ ok: false, error: 'Сообщение для ответа недоступно' });
        }
        const { rows } = await db.query(`
          SELECT id, body->>'name' AS name, left(body->>'text', 160) AS text,
            COALESCE((body->>'revision')::integer, 0) AS revision
          FROM pulse_messages WHERE room = $1 AND id = $2
        `, [user.room, replyTo]);
        if (!rows.length || users.get(socket.id) !== user) {
          return reply({ ok: false, error: 'Сообщение для ответа недоступно' });
        }
        quote = rows[0];
        message.replyTo = quote.id;
      }
      if (!socket.connected || users.get(socket.id) !== user) return reply({ ok: false, error: 'Чат изменился' });
      const stored = await writeToDialog(db, user, async (client) => {
        if (!socket.connected || users.get(socket.id) !== user) return { moved: true };
        return requestId ? client.query(`
          WITH claim AS (
            INSERT INTO pulse_send_requests (author, request_id, message_id, room)
            VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING message_id
          )
          INSERT INTO pulse_messages (id, room, body)
          SELECT message_id, $4, $5 FROM claim RETURNING sequence
        `, [name, requestId, message.id, message.room, message])
        : client.query('INSERT INTO pulse_messages (id, room, body) VALUES ($1, $2, $3) RETURNING sequence',
          [message.id, message.room, message]);
      });
      if (!stored) return reply(blockedMessage);
      if (stored.moved) return reply({ ok: false, error: 'Чат изменился' });
      const { rows } = stored;
      if (!rows.length) {
        const retry = await db.query(
          'SELECT message_id FROM pulse_send_requests WHERE author = $1 AND request_id = $2 AND room = $3',
          [name, requestId, user.room],
        );
        return reply(retry.rows.length ? { ok: true, id: retry.rows[0].message_id }
          : { ok: false, error: 'Запрос уже использован в другом чате' });
      }
      io.to(user.room).emit('message', user.peer ? { ...message, quote, sequence: rows[0].sequence } : message);
      if (user.peer) io.to(`account:${name}`).to(`account:${user.peer}`).emit('dialogs:changed');
      reply({ ok: true, id: message.id });
    }));

    function ownMessageAction(action) {
      return handle(async (payload, reply) => {
        const dialog = users.get(socket.id);
        const { room, messageId, text } = payload ?? {};
        if (!dialog?.peer || room !== dialog.room || typeof messageId !== 'string'
            || !messageIdPattern.test(messageId)) {
          return reply({ ok: false, error: 'Сообщение недоступно' });
        }
        const changed = await action({ room, messageId, dialog, peer: dialog.peer, text: cleanText(text) });
        if (changed === null) return reply(blockedMessage);
        if (!changed) return reply({ ok: false, error: 'Сообщение недоступно или текст пуст' });
        reply({ ok: true });
      });
    }

    socket.on('message:edit', ownMessageAction(async ({ room, messageId, text, dialog }) => {
      if (!text) return false;
      const result = await writeToDialog(db, dialog, (client) => client.query(`
        UPDATE pulse_messages
        SET body = body || jsonb_build_object('text', $4::text,
          'revision', COALESCE((body->>'revision')::integer, 0) + 1)
        WHERE room = $1 AND id = $2 AND body->>'name' = $3
        RETURNING body->>'text' AS text, (body->>'revision')::integer AS revision
      `, [room, messageId, name, text]));
      if (!result) return null;
      const { rows } = result;
      if (!rows.length) return false;
      io.to(room).emit('message:edited', { room, messageId, ...rows[0] });
      return true;
    }));

    socket.on('message:delete', ownMessageAction(async ({ room, messageId, peer }) => {
      const { rows } = await db.query(`
        DELETE FROM pulse_messages
        WHERE room = $1 AND id = $2 AND body->>'name' = $3
        RETURNING room
      `, [room, messageId, name]);
      if (!rows.length) return false;
      io.to(room).emit('message:deleted', { room, messageId });
      io.to(`account:${name}`).to(`account:${peer}`).emit('dialogs:changed');
      return true;
    }));

    socket.on('typing', handle(async (active) => {
      const user = users.get(socket.id);
      if (!user || !(await blockState(db, user)).canSend || users.get(socket.id) !== user) return;
      socket.to(user.room).emit('typing', { room: user.room, name: user.name, active: Boolean(active) });
    }));

    socket.on('react', handle(async (payload, reply) => {
      const { messageId, emoji } = payload ?? {};
      const user = users.get(socket.id);
      if (!user || typeof messageId !== 'string' || !messageIdPattern.test(messageId)
          || !['👍', '❤️', '🔥'].includes(emoji)) return;
      const result = await writeToDialog(db, user, (client) => client.query(`
        WITH vote AS (
          INSERT INTO pulse_reaction_votes (message_id, author, emoji)
          SELECT id, $4, $3 FROM pulse_messages WHERE id = $1 AND room = $2
          ON CONFLICT DO NOTHING RETURNING message_id
        )
        UPDATE pulse_messages
        SET body = jsonb_set(body, ARRAY['reactions', $3],
          to_jsonb(COALESCE((body->'reactions'->>$3)::integer, 0) + 1))
        WHERE id IN (SELECT message_id FROM vote)
        RETURNING body->'reactions' AS reactions
      `, [messageId, user.room, emoji, name]));
      if (!result) return reply(blockedMessage);
      const { rows } = result;
      if (rows.length) io.to(user.room).emit('reaction', { room: user.room, messageId, reactions: rows[0].reactions });
      reply({ ok: true, applied: rows.length > 0 });
    }));

    socket.on('disconnect', () => {
      clearTimeout(expires);
      const remaining = connectionCounts.get(name) - 1;
      if (remaining) connectionCounts.set(name, remaining);
      else connectionCounts.delete(name);
      users.delete(socket.id);
      sendPresence();
    });
  });

  return { app, httpServer, io };
}

function colorFor(value) {
  const palette = ['#ff6b8a', '#45b7d1', '#ff9f43', '#21c7a8', '#a66cff'];
  const sum = [...value].reduce((total, char) => total + char.charCodeAt(0), 0);
  return palette[sum % palette.length];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const db = await openStorage(process.env.DATABASE_URL, { runMigrations: process.env.PULSE_SKIP_MIGRATIONS !== '1' });
  if (process.env.PULSE_INVITE_ONLY === '1') {
    try {
      const issuer = process.env.PULSE_INVITE_ADMIN?.trim().toLowerCase() ?? '';
      const account = await db.query('SELECT 1 FROM pulse_accounts WHERE name = $1', [issuer]);
      if (!account.rowCount) throw new Error('PULSE_INVITE_ADMIN must be an existing Pulse account');
    } catch (error) {
      await db.end();
      throw error;
    }
  }
  const { httpServer, io } = createChatServer(db);
  const clean = () => db.query(`
    DELETE FROM pulse_sessions WHERE expires_at <= now();
    DELETE FROM pulse_send_requests WHERE created_at < now() - interval '7 days';
  `).catch((error) => console.error('Maintenance failed:', error.code));
  void clean();
  const maintenance = setInterval(clean, 60 * 60 * 1000).unref();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => {
      clearInterval(maintenance);
      const deadline = setTimeout(() => process.exit(1), 10000).unref();
      try {
        await io.close();
        await db.end();
      } finally {
        clearTimeout(deadline);
      }
    });
  }
  const port = Number(process.env.PORT) || 3000;
  httpServer.listen(port, () => console.log(`Pulse is running at http://localhost:${port}`));
}
