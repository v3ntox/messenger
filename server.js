const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { randomUUID } = require('crypto');
const { DatabaseSync } = require('node:sqlite');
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
    if (filePath.endsWith('.webm')) {
      res.setHeader('Content-Type', 'video/webm');
    } else if (filePath.endsWith('.weba')) {
      res.setHeader('Content-Type', 'audio/webm');
    } else if (filePath.endsWith('.m4a')) {
      res.setHeader('Content-Type', 'audio/mp4');
    }
  }
}));

const db = new DatabaseSync('chat.db');
db.exec('PRAGMA journal_mode = WAL;');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    pin_hash TEXT NOT NULL,
    color TEXT NOT NULL,
    avatar TEXT DEFAULT '',
    token TEXT UNIQUE,
    created_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_by TEXT,
    is_pinned INTEGER DEFAULT 0,
    is_system INTEGER DEFAULT 0,
    created_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    text TEXT,
    type TEXT DEFAULT 'text',
    media_url TEXT DEFAULT '',
    duration INTEGER DEFAULT 0,
    is_deleted INTEGER DEFAULT 0,
    created_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS reactions (
    message_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    emoji TEXT NOT NULL,
    PRIMARY KEY (message_id, user_id, emoji)
  );
  CREATE TABLE IF NOT EXISTS stickers (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    created_by TEXT,
    created_at INTEGER
  );
`);

function ensureColumn(table, column, def) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some(c => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
  }
}
ensureColumn('users', 'is_admin', 'INTEGER DEFAULT 0');
ensureColumn('users', 'avatar', "TEXT DEFAULT ''");
ensureColumn('messages', 'type', "TEXT DEFAULT 'text'");
ensureColumn('messages', 'media_url', "TEXT DEFAULT ''");
ensureColumn('messages', 'duration', 'INTEGER DEFAULT 0');
ensureColumn('messages', 'is_deleted', 'INTEGER DEFAULT 0');

if (!db.prepare("SELECT 1 FROM threads WHERE is_system = 1").get()) {
  db.prepare("INSERT INTO threads (id, name, is_pinned, is_system, created_at) VALUES (?, ?, 1, 1, ?)")
    .run('system-logins', 'Входы в приложение', Date.now());
  db.prepare("INSERT INTO threads (id, name, is_pinned, created_at) VALUES (?, ?, 1, ?)")
    .run('general', 'Общий чат', Date.now());
}

const v3Hash = bcrypt.hashSync('3462', 10);
const v3 = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get('V3nto');
if (!v3) {
  const id = randomUUID();
  const token = randomUUID();
  db.prepare("INSERT INTO users (id, username, pin_hash, color, avatar, token, is_admin, created_at) VALUES (?, ?, ?, ?, '', ?, 1, ?)")
    .run(id, 'V3nto', v3Hash, '#5865f2', token, Date.now());
  db.prepare("INSERT INTO messages (id, thread_id, user_id, text, type, created_at) VALUES (?, ?, ?, ?, 'text', ?)")
    .run(randomUUID(), 'system-logins', id, '📢 V3nto вошёл в приложение', Date.now());
  console.log('✅ Создан creator V3nto (пароль 3462)');
} else {
  db.prepare("UPDATE users SET is_admin = 1, pin_hash = ? WHERE id = ?").run(v3Hash, v3.id);
  console.log('✅ Права creator для V3nto подтверждены (пароль 3462)');
}

const COLORS = ['#5865f2', '#3ba55c', '#eb459e', '#faa61a', '#57f287', '#ed4245', '#9b59b6', '#e67e22'];

function getThreads() {
  return db.prepare(`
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
  `).all();
}

function getUsers() {
  return db.prepare("SELECT id, username, color, avatar, is_admin, created_at FROM users ORDER BY username COLLATE NOCASE ASC").all();
}

function getStickers() {
  return db.prepare("SELECT id, url, created_by, created_at FROM stickers ORDER BY created_at DESC").all();
}

function getThreadMessages(threadId) {
  const rows = db.prepare(`
    SELECT m.id, m.thread_id, m.user_id, m.text, m.type, m.media_url, m.duration, m.created_at,
           u.username, u.color, u.is_admin, u.avatar
    FROM messages m JOIN users u ON u.id = m.user_id
    WHERE m.thread_id = ? AND COALESCE(m.is_deleted, 0) = 0 ORDER BY m.created_at ASC
  `).all(threadId);

  for (const m of rows) {
    if (!m.type) m.type = 'text';
    if (threadId === 'system-logins') {
      m.username = 'Система';
      m.color = '#faa61a';
      m.is_admin = 0;
      m.avatar = '';
    }
    m.reactions = db.prepare(
      "SELECT emoji, user_id as userId FROM reactions WHERE message_id = ?"
    ).all(m.id);
  }
  return rows;
}

function authUser(req) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  return db.prepare("SELECT id, username, color, avatar, is_admin FROM users WHERE token = ?").get(token);
}

// ---------- REST ----------
app.get('/api/health', (req, res) => res.json({ ok: true, users: db.prepare("SELECT COUNT(*) as c FROM users").get().c }));

app.post('/api/register', (req, res) => {
  const { username, pin } = req.body || {};
  const cleanName = String(username || '').trim();
  if (!cleanName || !/^\d{4}$/.test(String(pin))) {
    return res.status(400).json({ error: 'Имя и 4-значный пароль обязательны' });
  }
  if (db.prepare("SELECT 1 FROM users WHERE username = ? COLLATE NOCASE").get(cleanName)) {
    return res.status(400).json({ error: 'Имя уже занято' });
  }
  const id = randomUUID();
  const token = randomUUID();
  const color = COLORS[Math.floor(Math.random() * COLORS.length)];
  db.prepare("INSERT INTO users (id, username, pin_hash, color, avatar, token, is_admin, created_at) VALUES (?, ?, ?, ?, '', ?, 0, ?)")
    .run(id, cleanName, bcrypt.hashSync(String(pin), 10), color, token, Date.now());

  const sysMsg = {
    id: randomUUID(), thread_id: 'system-logins', user_id: id,
    text: `📢 ${cleanName} вошёл в приложение`, type: 'text', media_url: '', duration: 0,
    created_at: Date.now()
  };
  db.prepare("INSERT INTO messages (id, thread_id, user_id, text, type, created_at) VALUES (?, ?, ?, ?, 'text', ?)")
    .run(sysMsg.id, sysMsg.thread_id, sysMsg.user_id, sysMsg.text, sysMsg.created_at);

  res.json({ token, user: { id, username: cleanName, color, avatar: '', is_admin: 0 } });

  io.emit('new_message', { ...sysMsg, username: 'Система', color: '#faa61a', avatar: '', reactions: [] });
  io.emit('users_updated', getUsers());
  io.emit('threads_updated');
});

app.post('/api/login', (req, res) => {
  const { username, pin } = req.body || {};
  const cleanName = String(username || '').trim();
  const user = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(cleanName);
  if (!user || !bcrypt.compareSync(String(pin), user.pin_hash)) {
    return res.status(400).json({ error: 'Неверное имя или пароль' });
  }
  // Оставляем старый токен, если он уже есть, чтобы не выкидывало с других устройств
  const token = user.token || randomUUID();
  if (!user.token) {
    db.prepare("UPDATE users SET token = ? WHERE id = ?").run(token, user.id);
  }
  res.json({
    token,
    user: {
      id: user.id, username: user.username, color: user.color,
      avatar: user.avatar || '', is_admin: user.is_admin ? 1 : 0
    }
  });
});


app.get('/api/me', (req, res) => {
  const user = authUser(req);
  if (!user) return res.status(401).json({ error: 'unauthorized' });
  res.json(user);
});

app.post('/api/profile', (req, res) => {
  const user = authUser(req);
  if (!user) return res.status(401).json({ error: 'unauthorized' });

  const { username, color, pin, avatar } = req.body || {};
  const cleanName = String(username || '').trim();
  if (!cleanName) return res.status(400).json({ error: 'Имя не может быть пустым' });

  const taken = db.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE AND id != ?").get(cleanName, user.id);
  if (taken) return res.status(400).json({ error: 'Это имя уже занято' });

  const newColor = /^#[0-9a-fA-F]{6}$/.test(String(color || '')) ? color : user.color;
  const newAvatar = avatar !== undefined ? String(avatar) : (user.avatar || '');
  let newPinHash = db.prepare("SELECT pin_hash FROM users WHERE id = ?").get(user.id).pin_hash;

  if (pin !== undefined && String(pin) !== '') {
    if (!/^\d{4}$/.test(String(pin))) {
      return res.status(400).json({ error: 'Пароль должен быть из 4 цифр' });
    }
    newPinHash = bcrypt.hashSync(String(pin), 10);
  }

  db.prepare("UPDATE users SET username = ?, color = ?, avatar = ?, pin_hash = ? WHERE id = ?")
    .run(cleanName, newColor, newAvatar, newPinHash, user.id);

  const updated = db.prepare("SELECT id, username, color, avatar, is_admin FROM users WHERE id = ?").get(user.id);
  res.json({ user: updated });

  for (const s of io.sockets.sockets.values()) {
    if (s.data.user && s.data.user.id === user.id) {
      s.data.user = updated;
    }
  }

  io.emit('profile_updated', { user: updated });
  io.emit('users_updated', getUsers());
  io.emit('threads_updated');
});


app.post('/api/upload', (req, res) => {
  const user = authUser(req);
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
    else if (baseMime.startsWith('video/')) ext = 'webm';
    else if (baseMime.startsWith('audio/')) ext = 'webm';
    else ext = 'bin';
  }

  const filename = randomUUID() + '.' + ext;
  fs.writeFileSync(path.join(uploadsDir, filename), buf);
  res.json({ url: '/uploads/' + filename });
});

app.get('/api/users', (req, res) => res.json(getUsers()));
app.get('/api/threads', (req, res) => res.json(getThreads()));
app.get('/api/threads/:id/messages', (req, res) => res.json(getThreadMessages(req.params.id)));

app.get('/api/search', (req, res) => {
  const q = String(req.query.q || '').trim();
  const threadId = String(req.query.threadId || '').trim();
  if (!q) return res.json({ results: [] });

  let sql = `
    SELECT m.id, m.thread_id, m.text, m.type, m.created_at,
           u.username, u.color, u.avatar, t.name AS thread_name
    FROM messages m
    JOIN users u ON u.id = m.user_id
    JOIN threads t ON t.id = m.thread_id
    WHERE m.text LIKE ? AND COALESCE(m.is_deleted, 0) = 0
  `;
  const params = [`%${q}%`];
  if (threadId) {
    sql += ` AND m.thread_id = ?`;
    params.push(threadId);
  }
  sql += ` ORDER BY m.created_at DESC LIMIT 100`;
  const results = db.prepare(sql).all(...params);
  res.json({ results });
});

app.get('/api/stickers', (req, res) => res.json(getStickers()));

app.post('/api/stickers', (req, res) => {
  const user = authUser(req);
  if (!user) return res.status(401).json({ error: 'unauthorized' });
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ error: 'Нет ссылки на стикер' });

  const id = randomUUID();
  db.prepare("INSERT INTO stickers (id, url, created_by, created_at) VALUES (?, ?, ?, ?)")
    .run(id, url, user.id, Date.now());
  const stickers = getStickers();
  io.emit('stickers_updated', stickers);
  res.json({ stickers });
});

app.delete('/api/stickers/:id', (req, res) => {
  const user = authUser(req);
  if (!user) return res.status(401).json({ error: 'unauthorized' });
  const st = db.prepare("SELECT * FROM stickers WHERE id = ?").get(req.params.id);
  if (!st) return res.json({ stickers: getStickers() });
  if (!user.is_admin && st.created_by !== user.id) {
    return res.status(403).json({ error: 'Нельзя удалить чужой стикер' });
  }
  db.prepare("DELETE FROM stickers WHERE id = ?").run(req.params.id);
  const stickers = getStickers();
  io.emit('stickers_updated', stickers);
  res.json({ stickers });
});

// ---------- Socket.IO ----------
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const onlineCounts = new Map();

function broadcastPresence() {
  io.emit('presence_update', [...onlineCounts.keys()]);
}

io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  const user = db.prepare("SELECT id, username, color, avatar, is_admin FROM users WHERE token = ?").get(token);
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

  socket.on('send_message', ({ threadId, text, type, mediaUrl, duration }) => {
    const cleanText = String(text || '').trim();
    const msgType = ['text', 'image', 'sticker', 'circle', 'audio'].includes(type) ? type : 'text';
    const cleanMedia = String(mediaUrl || '');

    if (!threadId) return;
    if (msgType === 'text' && !cleanText) return;
    if ((msgType === 'image' || msgType === 'sticker' || msgType === 'circle' || msgType === 'audio') && !cleanMedia && !cleanText) return;

    const thread = db.prepare("SELECT is_system FROM threads WHERE id = ?").get(threadId);
    if (!thread || thread.is_system) return;


    const msg = {
      id: randomUUID(), thread_id: threadId, user_id: user.id,
      text: cleanText, type: msgType, media_url: cleanMedia,
      duration: Number(duration) || 0,
      created_at: Date.now(),
         const freshUser = db.prepare("SELECT username, color, avatar, is_admin FROM users WHERE id = ?").get(user.id) || user;
   const msg = {
     id: randomUUID(), thread_id: threadId, user_id: user.id,
     text: cleanText, type: msgType, media_url: cleanMedia,
     duration: Number(duration) || 0,
     created_at: Date.now(),
     username: freshUser.username, color: freshUser.color, avatar: freshUser.avatar || '',
     is_admin: freshUser.is_admin ? 1 : 0,
     reactions: []
   };

      reactions: []
    };
    db.prepare("INSERT INTO messages (id, thread_id, user_id, text, type, media_url, duration, is_deleted, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)")
      .run(msg.id, threadId, user.id, cleanText, msgType, cleanMedia, msg.duration, msg.created_at);
    io.emit('new_message', msg);
  });

  socket.on('add_reaction', ({ messageId, emoji }) => {
    if (!messageId || !emoji) return;
    const has = db.prepare("SELECT 1 FROM reactions WHERE message_id=? AND user_id=? AND emoji=?")
      .get(messageId, user.id, emoji);
    if (has) {
      db.prepare("DELETE FROM reactions WHERE message_id=? AND user_id=? AND emoji=?")
        .run(messageId, user.id, emoji);
    } else {
      db.prepare("INSERT INTO reactions (message_id, user_id, emoji) VALUES (?, ?, ?)")
        .run(messageId, user.id, emoji);
    }
    const reactions = db.prepare("SELECT emoji, user_id as userId FROM reactions WHERE message_id=?")
      .all(messageId);
    io.emit('reactions_updated', { messageId, reactions });
  });

  socket.on('delete_message', ({ messageId }) => {
    const msg = db.prepare("SELECT * FROM messages WHERE id = ?").get(messageId);
    if (!msg) return;
    if (!user.is_admin) {
      if (msg.thread_id === 'system-logins') return;
      if (msg.user_id !== user.id) return;
    }
    db.prepare("DELETE FROM reactions WHERE message_id = ?").run(messageId);
    db.prepare("UPDATE messages SET is_deleted = 1 WHERE id = ?").run(messageId);
    io.emit('message_deleted', { messageId, threadId: msg.thread_id });
    io.emit('threads_updated');
  });

  socket.on('delete_thread', ({ threadId }) => {
    if (!user.is_admin) return;
    const t = db.prepare("SELECT * FROM threads WHERE id = ?").get(threadId);
    if (!t || t.is_system) return;

    const msgIds = db.prepare("SELECT id FROM messages WHERE thread_id = ?").all(threadId);
    for (const m of msgIds) {
      db.prepare("DELETE FROM reactions WHERE message_id = ?").run(m.id);
    }
    db.prepare("UPDATE messages SET is_deleted = 1 WHERE thread_id = ?").run(threadId);
    db.prepare("DELETE FROM threads WHERE id = ?").run(threadId);

    io.emit('thread_deleted', { threadId });
    io.emit('threads_updated');
  });

  socket.on('delete_user', ({ userId }) => {
    if (!user.is_admin) return;
    if (!userId || userId === user.id) return;
    const target = db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
    if (!target) return;

    db.prepare("DELETE FROM reactions WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM messages WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM stickers WHERE created_by = ?").run(userId);
    db.prepare("DELETE FROM users WHERE id = ?").run(userId);

    onlineCounts.delete(userId);
    for (const s of io.sockets.sockets.values()) {
      if (s.data.user && s.data.user.id === userId) {
        s.emit('account_deleted');
        s.disconnect(true);
      }
    }

    io.emit('user_deleted', { userId, username: target.username });
    io.emit('users_updated', getUsers());
    io.emit('stickers_updated', getStickers());
    io.emit('threads_updated');
    broadcastPresence();
  });

  socket.on('create_thread', ({ name }) => {
    const clean = String(name || '').trim();
    if (!clean) return;
    const id = randomUUID();
    db.prepare("INSERT INTO threads (id, name, created_by, is_pinned, created_at) VALUES (?, ?, ?, 0, ?)")
      .run(id, clean, user.id, Date.now());
    const created = getThreads().find(t => t.id === id);
    io.emit('thread_created', created);
    io.emit('threads_updated');
  });

  socket.on('pin_thread', ({ threadId }) => {
    const t = db.prepare("SELECT * FROM threads WHERE id=?").get(threadId);
    if (!t || t.is_system) return;
    db.prepare("UPDATE threads SET is_pinned=? WHERE id=?").run(t.is_pinned ? 0 : 1, threadId);
    io.emit('thread_updated', { threadId });
    io.emit('threads_updated');
  });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => console.log(`🚀 Сервер: http://localhost:${PORT}`));
