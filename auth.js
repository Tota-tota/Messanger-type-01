import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const deriveKey = promisify(scrypt);
const cookieName = 'pulse_session';
const sessionAge = 7 * 24 * 60 * 60 * 1000;
const digest = (value) => createHash('sha256').update(value).digest('hex');

export function sessionKey(headers) {
  const token = headers.cookie?.match(/(?:^|;\s*)pulse_session=([a-f0-9]{64})(?:;|$)/)?.[1];
  return token ? digest(token) : null;
}

export async function sessionAccount(db, key) {
  if (!key) return undefined;
  const { rows } = await db.query(
    'SELECT name, expires_at FROM pulse_sessions WHERE token_hash = $1 AND expires_at > now()', [key],
  );
  return rows[0];
}

export function mountAuth(app, db, disconnectSession) {
  const cookie = { httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production' };
  const attempts = new Map();
  const limit = (req, res, next) => {
    const now = Date.now();
    for (const [ip, entry] of attempts) if (entry.until <= now) attempts.delete(ip);
    const entry = attempts.get(req.ip) ?? { count: 0, until: now + 60000 };
    if (entry.count >= 12 || attempts.size >= 5000 && !attempts.has(req.ip)) {
      return res.status(429).json({ error: 'Слишком много попыток. Подождите минуту.' });
    }
    entry.count++;
    attempts.set(req.ip, entry);
    next();
  };

  app.get('/api/account', async (req, res) => {
    const account = await sessionAccount(db, sessionKey(req.headers));
    res.set('Cache-Control', 'no-store').json({ name: account?.name ?? null });
  });

  app.post('/api/account/:action', (req, res, next) => {
    if (!req.is('application/json')) return res.status(415).json({ error: 'Ожидается JSON' });
    next();
  }, async (req, res, next) => {
    if (req.params.action !== 'logout') return next();
    const key = sessionKey(req.headers);
    if (key) {
      await db.query('DELETE FROM pulse_sessions WHERE token_hash = $1', [key]);
      disconnectSession(key);
    }
    res.clearCookie(cookieName, cookie).json({ ok: true });
  }, limit, async (req, res) => {
    const { action } = req.params;
    if (action !== 'register' && action !== 'login') return res.sendStatus(404);
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().toLowerCase() : '';
    const password = req.body?.password;
    if (!/^[a-z0-9_]{3,24}$/.test(name) || typeof password !== 'string' || password.length < 8 || password.length > 128) {
      return res.status(400).json({ error: 'Логин: 3–24 латинские буквы, цифры или _. Пароль: 8–128 символов.' });
    }
    if (action === 'register') {
      const salt = randomBytes(16).toString('hex');
      const hash = await deriveKey(password, salt, 64);
      const result = await db.query('INSERT INTO pulse_accounts VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [name, `${salt}:${hash.toString('hex')}`]);
      if (!result.rowCount) return res.status(409).json({ error: 'Этот логин уже занят' });
    } else {
      const { rows } = await db.query('SELECT password_hash FROM pulse_accounts WHERE name = $1', [name]);
      const stored = rows[0]?.password_hash;
      const [salt, hash] = stored?.split(':') ?? ['0'.repeat(32), '0'.repeat(128)];
      const candidate = await deriveKey(password, salt, 64);
      if (!timingSafeEqual(candidate, Buffer.from(hash, 'hex')) || !stored) {
        return res.status(401).json({ error: 'Неверный логин или пароль' });
      }
    }
    const previous = sessionKey(req.headers);
    const token = randomBytes(32).toString('hex');
    await db.query('INSERT INTO pulse_sessions (token_hash, name) VALUES ($1, $2)', [digest(token), name]);
    if (previous) {
      await db.query('DELETE FROM pulse_sessions WHERE token_hash = $1', [previous]);
      disconnectSession(previous);
    }
    res.cookie(cookieName, token, { ...cookie, maxAge: sessionAge }).json({ name });
  });
}
