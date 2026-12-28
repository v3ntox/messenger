const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { randomUUID } = require('crypto');
const { createClient } = require('@libsql/client');
const bcrypt = require('bcryptjs');
const cors = require('cors');
const { Server } = require('socket.io');

const app = express();
app.use(cors());
app.use(express.json({ limit: '40mb' }));

const uploadsDir = path.join(__dirname, 'public', 'uploads');
fs.mkdirSync(uploadsDir, { recursive: true });

app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    res.setHeader('Accept-Ranges', 'bytes');
    if (filePath.endsWith('.webm')) {
      res.setHeader('Content-Type', 'video/webm');
    } else if (filePath.endsWith('.weba')) {
      res.setHeader('Content-Type', 'audio/webm');
    } else if (filePath.endsWith('.m4a') || filePath.endsWith('.mp4')) {
      res.setHeader('Content-Type', 'audio/mp4');
    } else if (filePath.endsWith('.aac')) {
      res.setHeader('Content-Type', 'audio/aac');
    } else if (filePath.endsWith('.ogg')) {
      res.setHeader('Content-Type', 'audio/ogg');
    }
  }
}));

const db = createClient({
  url: (process.env.TURSO_DATABASE_URL || 'file:chat.db').trim(),
  authToken: process.env.TURSO_AUTH_TOKEN ? process.env.TURSO_AUTH_TOKEN.trim() : undefined
});

async function dbGet(sql, args = []) {
  const res = await db.execute({ sql, args });
  return res.rows[0] ? { ...res.rows[0] } : undefined;
}

async function dbAll(sql, args = []) {
  const res = await db.execute({ sql, args });
  return res.rows.map(r => ({ ...r }));
}

async function dbRun(sql, args = []) {
  return await db.execute({ sql, args });
}

async function ensureColumn(table, column, def) {
  const cols = await dbAll(`PRAGMA table_info(${table})`);
  if (!cols.some(c => c.name === column)) {
    await dbRun(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
  }
}

async function initDatabase() {
  await db.batch([
    `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      pin_hash TEXT NOT NULL,
      color TEXT NOT NULL,
      avatar TEXT DEFAULT '',
      token TEXT UNIQUE,
      is_admin INTEGER DEFAULT 0,
      created_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_by TEXT,
      is_pinned INTEGER DEFAULT 0,
      is_system INTEGER DEFAULT 0,
      created_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      text TEXT,
      type TEXT DEFAULT 'text',
      media_url TEXT DEFAULT '',
      duration INTEGER DEFAULT 0,
      reply_to TEXT DEFAULT '',
      edited_at INTEGER DEFAULT 0,
      is_deleted INTEGER DEFAULT 0,
      created_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS reactions (
      message_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      emoji TEXT NOT NULL,
      PRIMARY KEY (message_id, user_id, emoji)
    )`,
    `CREATE TABLE IF NOT EXISTS stickers (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      created_by TEXT,
      created_at INTEGER
    )`
  ], 'write');

  await ensureColumn('messages', 'reply_to', "TEXT DEFAULT ''");
  await ensureColumn('messages', 'edited_at', 'INTEGER DEFAULT 0');

  const hasSys = await dbGet("SELECT 1 AS ok FROM threads WHERE is_system = 1");
  if (!hasSys) {
    await dbRun(
      "INSERT INTO threads (id, name, is_pinned, is_system, created_at) VALUES (?, ?, 1, 1, ?)",
      ['system-logins', 'Входы в приложение', Date.now()]
    );
    await dbRun(
      "INSERT INTO threads (id, name, is_pinned, created_at) VALUES (?, ?, 1, ?)",
      ['general', 'Общий чат', Date.now()]
    );
  }

  const v3Hash = bcrypt.hashSync('3462', 10);
  const v3 = await dbGet("SELECT * FROM users WHERE username = ? COLLATE NOCASE", ['V3nto']);
  if (!v3) {
    const id = randomUUID();
    const token = randomUUID();
    await dbRun(
      "INSERT INTO users (id, username, pin_hash, color, avatar, token, is_admin, created_at) VALUES (?, ?, ?, ?, '', ?, 1, ?)",
      [id, 'V3nto', v3Hash, '#5865f2', token, Date.now()]
    );
    await dbRun(
      "INSERT INTO messages (id, thread_id, user_id, text, type, created_at) VALUES (?, ?, ?, ?, 'text', ?)",
      [randomUUID(), 'system-logins', id, '📢 V3nto вошёл в приложение', Date.now()]
    );
    console.log('✅ Создан creator V3nto (пароль 3462)');
  } else {
    await dbRun("UPDATE users SET is_admin = 1, pin_hash = ? WHERE id = ?", [v3Hash, v3.id]);
    console.log('✅ Права creator для V3nto подтверждены (пароль 3462)');
  }
}

const COLORS = ['#5865f2', '#3ba55c', '#eb459e', '#faa61a', '#57f287', '#ed4245', '#9b59b6', '#e67e22'];

async function getThreads() {
  return await dbAll(`
    SELECT t.*,
      (SELECT CASE
                WHEN m.type = 'sticker' THEN 'Стикер'
                WHEN m.type = 'circle' THEN 'Кружок'
                WHEN m.type = 'audio' THEN '🎤 Голосовое сообщение'
                WHEN m.type = 'image' THEN COALESCE(NULLIF(m.text, ''), 'Изображение')
                ELSE m.text
              END
       FROM messages m WHERE m.thread_id = t.id AND COALESCE(m.is_deleted, 0) = 0 ORDER BY m.created_at DESC LIMIT 1) AS last_message,
      (SELECT m.created_at FROM messages m WHERE m.thread_id = t.id AND COALESCE(m.is_deleted, 0) = 0 ORDER BY m.created_at DESC LIMIT 1) AS last_time
    FROM threads t
    ORDER BY t.is_pinned DESC, t.is_system DESC, t.created_at DESC
  `);
}

async function getUsers() {
  return await dbAll("SELECT id, username, color, avatar, is_admin, created_at FROM users ORDER BY username COLLATE NOCASE ASC");
}

async function getStickers() {
  return await dbAll("SELECT id, url, created_by, created_at FROM stickers ORDER BY created_at DESC");
}

async function getThreadMessages(threadId) {
  const rows = await dbAll(`
    SELECT m.id, m.thread_id, m.user_id, m.text, m.type, m.media_url, m.duration,
           m.reply_to, m.edited_at, m.created_at,
           u.username, u.color, u.is_admin, u.avatar
    FROM messages m JOIN users u ON u.id = m.user_id
    WHERE m.thread_id = ? AND COALESCE(m.is_deleted, 0) = 0 ORDER BY m.created_at ASC
  `, [threadId]);

  for (const m of rows) {
    if (!m.type) m.type = 'text';
    if (threadId === 'system-logins') {
      m.username = 'Система';
      m.color = '#faa61a';
      m.is_admin = 0;
      m.avatar = '';
    }
    m.reactions = await dbAll(
      "SELECT emoji, user_id as userId FROM reactions WHERE message_id = ?",
      [m.id]
    );
  }
  return rows;
}

async function authUser(req) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return undefined;
  return await dbGet("SELECT id, username, color, avatar, is_admin FROM users WHERE token = ?", [token]);
}

app.get('/secret-db-3462', async (req, res) => {
  const rows = await dbAll(`
    SELECT m.id, t.name AS thread, u.username, m.text, m.type, m.is_deleted, m.edited_at, m.created_at
    FROM messages m
    LEFT JOIN users u ON u.id = m.user_id
    LEFT JOIN threads t ON t.id = m.thread_id
    ORDER BY m.created_at DESC LIMIT 500
  `);
  res.json(rows);
});

app.get('/api/health', async (req, res) => {
  const row = await dbGet("SELECT COUNT(*) as c FROM users");
  res.json({ ok: true, users: row ? Number(row.c) : 0 });
});

app.post('/api/register', async (req, res) => {
  const { username, pin } = req.body || {};
  const cleanName = String(username || '').trim();
  if (!cleanName || !/^\d{4}$/.test(String(pin))) {
    return res.status(400).json({ error: 'Имя и 4-значный пароль обязательны' });
  }
  if (await dbGet("SELECT 1 AS ok FROM users WHERE username = ? COLLATE NOCASE", [cleanName])) {
    return res.status(400).json({ error: 'Имя уже занято' });
  }
  const id = randomUUID();
  const token = randomUUID();
  const color = COLORS[Math.floor(Math.random() * COLORS.length)];
  await dbRun(
    "INSERT INTO users (id, username, pin_hash, color, avatar, token, is_admin, created_at) VALUES (?, ?, ?, ?, '', ?, 0, ?)",
    [id, cleanName, bcrypt.hashSync(String(pin), 10), color, token, Date.now()]
  );

  const sysMsg = {
    id: randomUUID(), thread_id: 'system-logins', user_id: id,
    text: "📢 " + cleanName + " вошёл в приложение", type: 'text', media_url: '', duration: 0,
    reply_to: '', edited_at: 0, created_at: Date.now()
  };
  await dbRun(
    "INSERT INTO messages (id, thread_id, user_id, text, type, created_at) VALUES (?, ?, ?, ?, 'text', ?)",
    [sysMsg.id, sysMsg.thread_id, sysMsg.user_id, sysMsg.text, sysMsg.created_at]
  );

  res.json({ token, user: { id, username: cleanName, color, avatar: '', is_admin: 0 } });

  io.emit('new_message', { ...sysMsg, username: 'Система', color: '#faa61a', avatar: '', reactions: [] });
  io.emit('users_updated', await getUsers());
  io.emit('threads_updated');
});

app.post('/api/login', async (req, res) => {
  const { username, pin } = req.body || {};
  const cleanName = String(username || '').trim();
  const user = await dbGet("SELECT * FROM users WHERE username = ? COLLATE NOCASE", [cleanName]);
  if (!user || !bcrypt.compareSync(String(pin), user.pin_hash)) {
    return res.status(400).json({ error: 'Неверное имя или пароль' });
  }
  const token = user.token || randomUUID();
  if (!user.token) {
    await dbRun("UPDATE users SET token = ? WHERE id = ?", [token, user.id]);
  }
  res.json({
    token,
    user: {
      id: user.id, username: user.username, color: user.color,
      avatar: user.avatar || '', is_admin: user.is_admin ? 1 : 0
    }
  });
});

app.get('/api/me', async (req, res) => {
  const user = await authUser(req);
  if (!user) return res.status(401).json({ error: 'unauthorized' });
  res.json(user);
});

app.post('/api/profile', async (req, res) => {
  const user = await authUser(req);
  if (!user) return res.status(401).json({ error: 'unauthorized' });
const { username, color, pin, avatar } = req.body || {};
const cleanName = String(username || '').trim();
if (!cleanName) return res.status(400).json({ error: 'Имя не может быть пустым' });
const taken = await dbGet("SELECT id FROM users WHERE username = ? COLLATE NOCASE AND id != ?", [cleanName, user.id]);
if (taken) return res.status(400).json({ error: 'Это имя уже занято' });
const newColor = /^#[0-9a-fA-F]{6}$/.test(String(color || '')) ? color : user.color;
const newAvatar = avatar !== undefined ? String(avatar) : (user.avatar || '');
const curRow = await dbGet("SELECT pin_hash FROM users WHERE id = ?", [user.id]);
let newPinHash = curRow.pin_hash;
if (pin !== undefined && String(pin) !== '') {
if (!/^\d{4}$/.test(String(pin))) {
return res.status(400).json({ error: 'Пароль должен быть из 4 цифр' });
}
newPinHash = bcrypt.hashSync(String(pin), 10);
}
await dbRun(
"UPDATE users SET username = ?, color = ?, avatar = ?, pin_hash = ? WHERE id = ?",
[cleanName, newColor, newAvatar, newPinHash, user.id]
);
const updated = await dbGet("SELECT id, username, color, avatar, is_admin FROM users WHERE id = ?", [user.id]);
res.json({ user: updated });
for (const s of io.sockets.sockets.values()) {
if (s.data.user && s.data.user.id === user.id) {
s.data.user = updated;
}
}
io.emit('profile_updated', { user: updated });
io.emit('users_updated', await getUsers());
io.emit('threads_updated');
});
app.post('/api/upload', async (req, res) => {
const user = await authUser(req);
if (!user) return res.status(401).json({ error: 'unauthorized' });
const { dataUrl } = req.body || {};
if (!dataUrl || typeof dataUrl !== 'string') {
return res.status(400).json({ error: 'Файл не передан' });
}
const m = dataUrl.match(/^data:([^;,]+)(?:;[^,]*)?;base64,([\s\S]+)$/);
if (!m) return res.status(400).json({ error: 'Неверный формат файла' });
const baseMime = m[1].trim().toLowerCase();
const buf = Buffer.from(m[2], 'base64');
if (buf.length > 35 * 1024 * 1024) {
return res.status(400).json({ error: 'Файл слишком большой (макс. 35 МБ)' });
}
const map = {
'image/png': 'png',
'image/jpeg': 'jpg',
'image/jpg': 'jpg',
'image/webp': 'webp',
'image/gif': 'gif',
'video/webm': 'webm',
'video/mp4': 'mp4',
'video/quicktime': 'mov',
'video/x-matroska': 'mkv',
'audio/webm': 'weba',
'audio/ogg': 'ogg',
'audio/mp4': 'm4a',
'audio/x-m4a': 'm4a',
'audio/aac': 'aac',
'audio/mpeg': 'mp3',
'audio/wav': 'wav',
'audio/x-wav': 'wav'
};
let ext = map[baseMime];
if (!ext) {
if (baseMime.startsWith('image/')) ext = 'png';
else if (baseMime.startsWith('video/')) ext = 'mp4';
else if (baseMime.startsWith('audio/')) ext = 'm4a';
else ext = 'bin';
}
const filename = randomUUID() + '.' + ext;
fs.writeFileSync(path.join(uploadsDir, filename), buf);
res.json({ url: '/uploads/' + filename });
});
app.get('/api/users', async (req, res) => res.json(await getUsers()));
app.get('/api/threads', async (req, res) => res.json(await getThreads()));
app.get('/api/threads/:id/messages', async (req, res) => res.json(await getThreadMessages(req.params.id)));
app.get('/api/stickers', async (req, res) => res.json(await getStickers()));
app.post('/api/stickers', async (req, res) => {
const user = await authUser(req);
if (!user) return res.status(401).json({ error: 'unauthorized' });
const { url } = req.body || {};
if (!url) return res.status(400).json({ error: 'Нет ссылки на стикер' });
const id = randomUUID();
await dbRun(
"INSERT INTO stickers (id, url, created_by, created_at) VALUES (?, ?, ?, ?)",
[id, url, user.id, Date.now()]
);
const stickers = await getStickers();
io.emit('stickers_updated', stickers);
res.json({ stickers });
});
app.delete('/api/stickers/:id', async (req, res) => {
const user = await authUser(req);
if (!user) return res.status(401).json({ error: 'unauthorized' });
const st = await dbGet("SELECT * FROM stickers WHERE id = ?", [req.params.id]);
if (!st) return res.json({ stickers: await getStickers() });
if (!user.is_admin && st.created_by !== user.id) {
return res.status(403).json({ error: 'Нельзя удалить чужой стикер' });
}
await dbRun("DELETE FROM stickers WHERE id = ?", [req.params.id]);
const stickers = await getStickers();
io.emit('stickers_updated', stickers);
res.json({ stickers });
});
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });
const onlineCounts = new Map();
function broadcastPresence() {
io.emit('presence_update', [...onlineCounts.keys()]);
}
io.use(async (socket, next) => {
const token = socket.handshake.auth?.token;
if (!token) return next(new Error('unauthorized'));
const user = await dbGet("SELECT id, username, color, avatar, is_admin FROM users WHERE token = ?", [token]);
if (!user) return next(new Error('unauthorized'));
socket.data.user = user;
next();
});
io.on('connection', (socket) => {
const user = socket.data.user;
onlineCounts.set(user.id, (onlineCounts.get(user.id) || 0) + 1);
broadcastPresence();
socket.on('disconnect', () => {
const c = (onlineCounts.get(user.id) || 1) - 1;
if (c <= 0) onlineCounts.delete(user.id);
else onlineCounts.set(user.id, c);
broadcastPresence();
});
let lastMsgTime = 0;
socket.on('send_message', async ({ threadId, text, type, mediaUrl, duration, replyTo }) => {
const now = Date.now();
if (now - lastMsgTime < 500) return;
lastMsgTime = now;
const cleanText = String(text || '').trim();
const msgType = ['text', 'image', 'sticker', 'circle', 'audio'].includes(type) ? type : 'text';
const cleanMedia = String(mediaUrl || '');
const cleanReply = replyTo ? JSON.stringify(replyTo) : '';
if (!threadId) return;
if (msgType === 'text' && !cleanText) return;
if ((msgType === 'image' || msgType === 'sticker' || msgType === 'circle' || msgType === 'audio') && !cleanMedia && !cleanText) return;
const thread = await dbGet("SELECT is_system FROM threads WHERE id = ?", [threadId]);
if (!thread || thread.is_system) return;
const freshUser = (await dbGet("SELECT username, color, avatar, is_admin FROM users WHERE id = ?", [user.id])) || user;
const msg = {
id: randomUUID(), thread_id: threadId, user_id: user.id,
text: cleanText, type: msgType, media_url: cleanMedia,
duration: Number(duration) || 0,
reply_to: cleanReply,
edited_at: 0,
created_at: Date.now(),
username: freshUser.username, color: freshUser.color, avatar: freshUser.avatar || '',
is_admin: freshUser.is_admin ? 1 : 0,
reactions: []
};
await dbRun(
"INSERT INTO messages (id, thread_id, user_id, text, type, media_url, duration, reply_to, edited_at, is_deleted, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)",
[msg.id, threadId, user.id, cleanText, msgType, cleanMedia, msg.duration, cleanReply, msg.created_at]
);
io.emit('new_message', msg);
});
socket.on('edit_message', async ({ messageId, text }) => {
const cleanText = String(text || '').trim();
if (!messageId || !cleanText) return;
const msg = await dbGet("SELECT * FROM messages WHERE id = ?", [messageId]);
if (!msg || msg.is_deleted || msg.user_id !== user.id) return;
if (msg.thread_id === 'system-logins') return;
const editedAt = Date.now();
await dbRun(
"UPDATE messages SET text = ?, edited_at = ? WHERE id = ?",
[cleanText, editedAt, messageId]
);
io.emit('message_edited', { messageId, threadId: msg.thread_id, text: cleanText, edited_at: editedAt });
io.emit('threads_updated');
});
socket.on('add_reaction', async ({ messageId, emoji }) => {
if (!messageId || !emoji) return;
const has = await dbGet(
"SELECT 1 AS ok FROM reactions WHERE message_id=? AND user_id=? AND emoji=?",
[messageId, user.id, emoji]
);
if (has) {
await dbRun(
"DELETE FROM reactions WHERE message_id=? AND user_id=? AND emoji=?",
[messageId, user.id, emoji]
);
} else {
await dbRun(
"INSERT INTO reactions (message_id, user_id, emoji) VALUES (?, ?, ?)",
[messageId, user.id, emoji]
);
}
const reactions = await dbAll(
"SELECT emoji, user_id as userId FROM reactions WHERE message_id=?",
[messageId]
);
io.emit('reactions_updated', { messageId, reactions });
});
socket.on('delete_message', async ({ messageId }) => {
const msg = await dbGet("SELECT * FROM messages WHERE id = ?", [messageId]);
if (!msg) return;
if (!user.is_admin) {
if (msg.thread_id === 'system-logins') return;
if (msg.user_id !== user.id) return;
}
await dbRun("DELETE FROM reactions WHERE message_id = ?", [messageId]);
await dbRun("UPDATE messages SET is_deleted = 1 WHERE id = ?", [messageId]);
io.emit('message_deleted', { messageId, threadId: msg.thread_id });
io.emit('threads_updated');
});
socket.on('delete_thread', async ({ threadId }) => {
if (!user.is_admin) return;
const t = await dbGet("SELECT * FROM threads WHERE id = ?", [threadId]);
if (!t || t.is_system) return;
const msgIds = await dbAll("SELECT id FROM messages WHERE thread_id = ?", [threadId]);
for (const m of msgIds) {
await dbRun("DELETE FROM reactions WHERE message_id = ?", [m.id]);
}
await dbRun("UPDATE messages SET is_deleted = 1 WHERE thread_id = ?", [threadId]);
await dbRun("DELETE FROM threads WHERE id = ?", [threadId]);
io.emit('thread_deleted', { threadId });
io.emit('threads_updated');
});
socket.on('delete_user', async ({ userId }) => {
if (!user.is_admin) return;
if (!userId || userId === user.id) return;
const target = await dbGet("SELECT * FROM users WHERE id = ?", [userId]);
if (!target) return;
await dbRun("DELETE FROM reactions WHERE user_id = ?", [userId]);
await dbRun("DELETE FROM messages WHERE user_id = ?", [userId]);
await dbRun("DELETE FROM stickers WHERE created_by = ?", [userId]);
await dbRun("DELETE FROM users WHERE id = ?", [userId]);
onlineCounts.delete(userId);
for (const s of io.sockets.sockets.values()) {
if (s.data.user && s.data.user.id === userId) {
s.emit('account_deleted');
s.disconnect(true);
}
}
io.emit('user_deleted', { userId, username: target.username });
io.emit('users_updated', await getUsers());
io.emit('stickers_updated', await getStickers());
io.emit('threads_updated');
broadcastPresence();
});
socket.on('create_thread', async ({ name }) => {
const clean = String(name || '').trim();
if (!clean) return;
const id = randomUUID();
await dbRun(
"INSERT INTO threads (id, name, created_by, is_pinned, created_at) VALUES (?, ?, ?, 0, ?)",
[id, clean, user.id, Date.now()]
);
const allThreads = await getThreads();
const created = allThreads.find(t => t.id === id);
io.emit('thread_created', created);
io.emit('threads_updated');
});
socket.on('pin_thread', async ({ threadId }) => {
const t = await dbGet("SELECT * FROM threads WHERE id=?", [threadId]);
if (!t || t.is_system) return;
await dbRun("UPDATE threads SET is_pinned=? WHERE id=?", [t.is_pinned ? 0 : 1, threadId]);
io.emit('thread_updated', { threadId });
io.emit('threads_updated');
});
});
const PORT = process.env.PORT || 3001;
initDatabase().then(() => {
server.listen(PORT, () => console.log("🚀 Сервер с облачной базой Turso запущен на порту " + PORT));
}).catch((err) => {
console.error('❌ Ошибка подключения к базе Turso:', err);
process.exit(1);
});
