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
- Registration, sign-in and persistent channel history backed by PostgreSQL
- Search by login and reopen private conversations from the sidebar
- Load earlier private messages in batches of 100
- Per-dialog unread counters that reset when opening a conversation
- Read receipts on outgoing private messages
- Edit or delete your own private messages with live updates for both participants
- Reply to a private message and click the quote to jump to the original
- Search a private conversation and jump directly to a match
- Block or unblock an account from a private conversation
- Optional invite-only registration with expiring, single-use links

## Quick start

```bash
npm install
npm start
```

Set `DATABASE_URL` to a PostgreSQL connection string before starting. Pulse creates its tables on startup. Open [http://localhost:3000](http://localhost:3000), register, and use a private window to test with a second account.

## Development

```bash
npm run dev
npm test
```

Set `TEST_DATABASE_URL` to a separate test database before running `npm test`. The integration test creates accounts and messages in that database.

PostgreSQL keeps messages, reactions, accounts and sessions across app restarts. Each channel initially shows its latest 100 messages. Channels are shared by all registered users.

Run `npm run test:browser` for Chromium verification after `npx playwright install chromium`.
In account settings, generate a one-time recovery code and store it privately. The login screen accepts that code if a password is forgotten.

For Render, add `DATABASE_URL` to the web service environment. Use a dedicated PostgreSQL database and a TLS connection string for remote hosting.
See [operations](docs/operations.md) for free hosting, versioned migrations, backups, recovery checks and rollback.

## Architecture

```text
Browser UI  <-- Socket.IO -->  Node.js server
    |                               |
channels, typing, reactions     PostgreSQL history and accounts
```

REST endpoints:

- `GET /api/health` — server status
- `GET /api/rooms` — available rooms and message counts

## License

MIT
