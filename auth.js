import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { fixedWindow } from './limits.js';
import { transaction } from './storage.js';

const deriveKey = promisify(scrypt);
const cookieName = 'pulse_session';
const sessionAge = 7 * 24 * 60 * 60 * 1000;
const modernScrypt = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const digest = (value) => createHash('sha256').update(value).digest('hex');
const validName = (name) => /^[a-z0-9_]{3,24}$/.test(name);
const validPassword = (value, min = 12) => typeof value === 'string' && value.length >= min && value.length <= 128;
const canonicalName = (value) => typeof value === 'string' ? value.trim().toLowerCase() : '';
const code = (value) => typeof value === 'string' && /^[0-9a-f]{48}$/i.test(value.trim()) ? value.trim().toLowerCase() : null;
const inviteFailure = 'Нужно действующее одноразовое приглашение.';
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function equalHex(a, b) {
  if (!/^[0-9a-f]+$/.test(a) || !/^[0-9a-f]+$/.test(b) || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = await deriveKey(password, salt, 64, modernScrypt);
  return `scrypt-v1:${salt}:${hash.toString('hex')}`;
}

async function checkPassword(password, stored) {
  const versioned = !stored || stored.startsWith('scrypt-v1:');
  const [salt, hash] = stored?.replace(/^scrypt-v1:/, '').split(':') ?? ['0'.repeat(32), '0'.repeat(128)];
  const candidate = await deriveKey(password, salt, 64, versioned ? modernScrypt : {});
  return Boolean(stored && equalHex(candidate.toString('hex'), hash));
}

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

export function mountAuth(app, db, disconnectSession, allowedOrigin) {
  const cookie = { httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production' };
  const limitIP = fixedWindow();
  const limitAccount = fixedWindow();
  const inviteOnly = process.env.PULSE_INVITE_ONLY === '1';
  const inviteAdmin = canonicalName(process.env.PULSE_INVITE_ADMIN);
  if (inviteOnly && !validName(inviteAdmin)) throw new Error('PULSE_INVITE_ADMIN must be set in invite-only mode');
  const canInvite = (name) => validName(inviteAdmin) && inviteAdmin === name;
  let hashing = 0;
  const limited = (res) => res.status(429).set('Retry-After', '60').json({ error: 'Слишком много попыток. Подождите минуту.' });
  const invalid = (res) => res.status(401).json({ error: 'Неверные данные для входа или восстановления' });

  app.get('/api/account', async (req, res) => {
    const account = await sessionAccount(db, sessionKey(req.headers));
    res.set('Cache-Control', 'no-store').json({ name: account?.name ?? null, inviteOnly, canInvite: canInvite(account?.name) });
  });

  app.post('/api/account/:action', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (req.headers.origin && !allowedOrigin(req.headers.origin, req.headers.host)) {
      return res.status(403).json({ error: 'Запрос с другого сайта отклонён' });
    }
    if (!req.is('application/json')) return res.status(415).json({ error: 'Ожидается JSON' });
    const { action } = req.params;
    const previous = sessionKey(req.headers);
    if (!limitIP(req.ip, 24, 60000)) return limited(res);
    if (action === 'logout') {
      if (previous) {
        await db.query('DELETE FROM pulse_sessions WHERE token_hash = $1', [previous]);
        disconnectSession(previous);
      }
      return res.clearCookie(cookieName, cookie).json({ ok: true });
    }

    if (['invite-list', 'invite-create', 'invite-revoke'].includes(action)) {
      const account = await sessionAccount(db, previous);
      if (!canInvite(account?.name)) return res.status(403).json({ error: 'Нет права управлять приглашениями' });
      if (!limitAccount(`${account.name}:${action}`, 12, 60000)) return limited(res);
      if (action === 'invite-list') {
        const { rows } = await db.query(`
          SELECT id, expires_at AS "expiresAt", used_by AS "usedBy",
            CASE WHEN used_at IS NOT NULL THEN 'used' WHEN revoked_at IS NOT NULL THEN 'revoked'
                 WHEN expires_at <= now() THEN 'expired' ELSE 'active' END AS status
          FROM pulse_invites WHERE issued_by = $1 ORDER BY issued_at DESC, id DESC LIMIT 25
        `, [account.name]);
        return res.json({ invites: rows });
      }
      if (action === 'invite-revoke') {
        const id = req.body?.id;
        if (typeof id !== 'string' || !uuidPattern.test(id)) return res.status(400).json({ error: 'Приглашение не найдено' });
        const { rowCount } = await db.query(`
          UPDATE pulse_invites SET revoked_at = now()
          WHERE id = $1 AND issued_by = $2 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()
        `, [id, account.name]);
        if (!rowCount) return res.status(409).json({ error: 'Приглашение уже неактивно' });
        return res.json({ ok: true });
      }
      const token = randomBytes(24).toString('hex');
      const { rows } = await db.query(`
        INSERT INTO pulse_invites (id, token_hash, issued_by) VALUES ($1, $2, $3)
        RETURNING expires_at AS "expiresAt"
      `, [crypto.randomUUID(), digest(token), account.name]);
      return res.status(201).json({ inviteCode: token, ...rows[0] });
    }

    if (!['register', 'login', 'password', 'recovery-code', 'reset'].includes(action)) return res.sendStatus(404);
    const session = ['password', 'recovery-code'].includes(action) ? await sessionAccount(db, previous) : null;
    if (['password', 'recovery-code'].includes(action) && !session) return invalid(res);
    const name = session?.name ?? canonicalName(req.body?.name);
    const { password, newPassword, recoveryCode } = req.body ?? {};
    const inviteCode = action === 'register' ? code(req.body?.inviteCode) : null;
    const needsInvite = action === 'register' && (inviteOnly || req.body?.inviteCode != null);
    if (needsInvite && !inviteCode) return res.status(403).json({ error: inviteFailure });
    if (!validName(name)) return res.status(400).json({ error: 'Логин: 3–24 латинские буквы, цифры или _.' });
    if (action !== 'reset' && !validPassword(password, action === 'register' ? 12 : 8)
        || ['password', 'reset'].includes(action) && !validPassword(newPassword)) {
      return res.status(400).json({ error: 'Новый пароль должен содержать 12–128 символов.' });
    }
    if (action === 'reset' && (typeof recoveryCode !== 'string' || !/^[0-9a-f]{48}$/i.test(recoveryCode.trim()))) {
      return invalid(res);
    }
    if (!limitAccount(`${name}:${action}`, 12, 60000) || hashing >= 2) return limited(res);

    hashing++;
    try {
      const { rows } = await db.query('SELECT password_hash, recovery_hash FROM pulse_accounts WHERE name = $1', [name]);
      const stored = rows[0];
      if (action === 'register' && stored) return res.status(409).json({ error: 'Этот логин уже занят' });
      if (action === 'reset') {
        const candidate = digest(recoveryCode.trim().toLowerCase());
        if (!equalHex(candidate, stored?.recovery_hash ?? '0'.repeat(64)) || !stored?.recovery_hash) return invalid(res);
      } else if (action !== 'register' && !await checkPassword(password, stored?.password_hash)) {
        return invalid(res);
      }

      const replacement = action === 'register' ? await hashPassword(password)
        : ['password', 'reset'].includes(action) ? await hashPassword(newPassword)
        : action === 'login' && !stored.password_hash.startsWith('scrypt-v1:') ? await hashPassword(password)
        : null;
      const issuedCode = action === 'recovery-code' ? randomBytes(24).toString('hex') : null;
      const token = randomBytes(32).toString('hex');
      const result = await transaction(db, async (client) => {
        if (action === 'register') {
          let invitation;
          if (needsInvite) {
            const { rows: available } = await client.query(`
              SELECT id FROM pulse_invites WHERE token_hash = $1 AND expires_at > now()
                AND used_at IS NULL AND revoked_at IS NULL FOR UPDATE
            `, [digest(inviteCode)]);
            invitation = available[0];
            if (!invitation) return { invalidInvite: true };
          }
          const inserted = await client.query(
            'INSERT INTO pulse_accounts (name, password_hash) VALUES ($1, $2) ON CONFLICT DO NOTHING',
            [name, replacement],
          );
          if (!inserted.rowCount) return { conflict: true };
          if (invitation) {
            await client.query('UPDATE pulse_invites SET used_at = now(), used_by = $2 WHERE id = $1', [invitation.id, name]);
          }
        } else {
          const locked = await client.query('SELECT password_hash, recovery_hash FROM pulse_accounts WHERE name = $1 FOR UPDATE', [name]);
          const current = locked.rows[0];
          if (!current || current.password_hash !== stored.password_hash
              || action === 'reset' && current.recovery_hash !== stored.recovery_hash) return null;
          if (session && !await sessionAccount(client, previous)) return null;
          if (issuedCode) {
            await client.query('UPDATE pulse_accounts SET recovery_hash = $2 WHERE name = $1', [name, digest(issuedCode)]);
            return { recoveryCode: issuedCode };
          }
          if (replacement) {
            await client.query(`UPDATE pulse_accounts SET password_hash = $2,
              recovery_hash = CASE WHEN $3 THEN NULL ELSE recovery_hash END WHERE name = $1`,
            [name, replacement, action === 'reset' || action === 'password']);
          }
        }
        const revokeAll = ['password', 'reset'].includes(action);
        const revoked = revokeAll
          ? await client.query('DELETE FROM pulse_sessions WHERE name = $1 RETURNING token_hash', [name])
          : await client.query('DELETE FROM pulse_sessions WHERE token_hash = $1 RETURNING token_hash', [previous]);
        await client.query('INSERT INTO pulse_sessions (token_hash, name) VALUES ($1, $2)', [digest(token), name]);
        return { revoked: revoked.rows };
      });
      if (!result) return invalid(res);
      if (result.invalidInvite) return res.status(403).json({ error: inviteFailure });
      if (result.conflict) return res.status(409).json({ error: 'Этот логин уже занят' });
      if (result.recoveryCode) return res.json({ recoveryCode: result.recoveryCode });
      for (const { token_hash: key } of result.revoked) disconnectSession(key);
      return res.cookie(cookieName, token, { ...cookie, maxAge: sessionAge }).json({ name, canInvite: canInvite(name) });
    } finally {
      hashing--;
    }
  });
}
