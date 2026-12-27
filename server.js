import express from 'express';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Server } from 'socket.io';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MAX_MESSAGES = 100;
const rooms = new Map([
  ['general', seed('general', 'Добро пожаловать в Pulse! Здесь начинается общение команды.')],
  ['random', seed('random', 'Место для идей, мемов и разговоров не по теме.')],
  ['product', seed('product', 'Обсуждаем продукт и следующие улучшения.')],
]);
const users = new Map();

function seed(room, text) {
  return [{ id: `welcome-${room}`, room, text, name: 'Pulse Bot', color: '#7c5cff', time: Date.now() - 60000, reactions: {} }];
}

export function cleanText(value, max = 1200) {
  return typeof value === 'string' ? value.trim().replace(/\s{3,}/g, '  ').slice(0, max) : '';
}

export function publicRooms() {
  return [...rooms.entries()].map(([id, messages]) => ({ id, count: messages.length }));
}

export function createApp() {
  const app = express();
  app.use(express.static(join(__dirname, 'public')));
  app.get('/api/health', (_req, res) => res.json({ status: 'ok', users: users.size, rooms: rooms.size }));
  app.get('/api/rooms', (_req, res) => res.json(publicRooms()));
  return app;
}

export function createChatServer() {
  const app = createApp();
  const httpServer = createServer(app);
  const io = new Server(httpServer, { cors: { origin: false }, maxHttpBufferSize: 8192 });

  const sendPresence = () => io.emit('presence', { online: users.size });

  io.on('connection', (socket) => {
    socket.on('join', (payload, ack) => {
      const { name, room: requestedRoom } = payload ?? {};
      const reply = typeof ack === 'function' ? ack : () => {};
      const room = rooms.has(requestedRoom) ? requestedRoom : 'general';
      const safeName = cleanText(name, 24) || 'Гость';
      const previous = users.get(socket.id);
      if (previous) socket.leave(previous.room);
      users.set(socket.id, { name: safeName, room });
      socket.join(room);
      reply({ ok: true, room, messages: rooms.get(room) });
      sendPresence();
    });

    socket.on('message', (payload, ack) => {
      const { text } = payload ?? {};
      const reply = typeof ack === 'function' ? ack : () => {};
      const user = users.get(socket.id);
      const safeText = cleanText(text);
      if (!user || !safeText) return reply({ ok: false, error: 'Пустое сообщение' });
      const message = {
        id: crypto.randomUUID(), room: user.room, text: safeText, name: user.name,
        color: colorFor(user.name), time: Date.now(), reactions: {},
      };
      const history = rooms.get(user.room);
      history.push(message);
      if (history.length > MAX_MESSAGES) history.shift();
      io.to(user.room).emit('message', message);
      reply({ ok: true, id: message.id });
    });

    socket.on('typing', (active) => {
      const user = users.get(socket.id);
      if (user) socket.to(user.room).emit('typing', { name: user.name, active: Boolean(active) });
    });

    socket.on('react', (payload) => {
      const { messageId, emoji } = payload ?? {};
      const user = users.get(socket.id);
      if (!user || !['👍', '❤️', '🔥'].includes(emoji)) return;
      const message = rooms.get(user.room).find((item) => item.id === messageId);
      if (!message) return;
      message.reactions[emoji] = (message.reactions[emoji] || 0) + 1;
      io.to(user.room).emit('reaction', { messageId, reactions: message.reactions });
    });

    socket.on('disconnect', () => { users.delete(socket.id); sendPresence(); });
  });

  return { app, httpServer, io };
}

function colorFor(value) {
  const palette = ['#ff6b8a', '#45b7d1', '#ff9f43', '#21c7a8', '#a66cff'];
  const sum = [...value].reduce((total, char) => total + char.charCodeAt(0), 0);
  return palette[sum % palette.length];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { httpServer } = createChatServer();
  const port = Number(process.env.PORT) || 3000;
  httpServer.listen(port, () => console.log(`Pulse is running at http://localhost:${port}`));
}
