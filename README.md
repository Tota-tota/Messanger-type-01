# Pulse — real-time messenger

A polished, lightweight team messenger built with Node.js, Express and Socket.IO. Open it in two browser tabs and messages appear instantly.

**[Try Pulse online](https://pulse-chat-tota.onrender.com)** — open the demo in two tabs and join the same channel to exchange messages. The free Render instance may take a moment to wake up after inactivity.

![Node.js](https://img.shields.io/badge/Node.js-20+-43853d?logo=node.js&logoColor=white)
![Socket.IO](https://img.shields.io/badge/Socket.IO-4.x-010101?logo=socket.io)
![License](https://img.shields.io/badge/license-MIT-8067ff)

## Features

- Real-time messages across multiple clients
- Three channels with isolated message history
- Live online counter and typing indicator
- Emoji reactions
- Responsive desktop and mobile UI
- Input validation and safe text rendering
- Health endpoint and automated integration tests
- Zero configuration: no database or API keys required

## Quick start

```bash
npm install
npm start
```

Open [http://localhost:3000](http://localhost:3000). To test real-time chat, open a second private window and use another name.

## Development

```bash
npm run dev
npm test
```

The server stores the latest 100 messages per channel in memory, so data resets when the process restarts. This keeps the demo easy to run and deploy. A database can be added later without changing the client protocol.

## Architecture

```text
Browser UI  <-- Socket.IO -->  Node.js server
    |                               |
channels, typing, reactions     in-memory room history
```

REST endpoints:

- `GET /api/health` — server status
- `GET /api/rooms` — available rooms and message counts

## License

MIT
