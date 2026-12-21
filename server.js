/**
 * شات — خادم المحادثات والمراسلات الحقيقي
 * Real-time chat server with authentication + Socket.io
 */

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const cors = require('cors');

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || require('crypto').randomBytes(32).toString('hex');
const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const CHATS_FILE = path.join(DATA_DIR, 'chats.json');
const MESSAGES_FILE = path.join(DATA_DIR, 'messages.json');

// ========== Storage helpers ==========
function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE, '[]');
  if (!fs.existsSync(CHATS_FILE)) fs.writeFileSync(CHATS_FILE, '[]');
  if (!fs.existsSync(MESSAGES_FILE)) fs.writeFileSync(MESSAGES_FILE, '{}');
}

function readJSON(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return file.endsWith('messages.json') ? {} : [];
  }
}

function writeJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

ensureDataDir();

// ========== Express + Socket.io ==========
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

app.use(cors());
app.use(express.json());
['index.html','app.js','style.css'].forEach(f => {
  app.get('/' + (f === 'index.html' ? '' : f), (req, res) => res.sendFile(path.join(__dirname, f)));
});

// Online users map: userId -> socketId
const onlineUsers = new Map();

// ========== Auth middleware ==========
function authMiddleware(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'غير مصرح' });
  }
  try {
    const token = header.slice(7);
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'انتهت صلاحية الجلسة' });
  }
}

function signToken(user) {
  return jwt.sign(
    { id: user.id, username: user.username, name: user.name },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
}

// ========== API Routes ==========

// تسجيل حساب جديد
app.post('/api/register', async (req, res) => {
  let { username, password, name } = req.body;
  username = (username || '').trim().toLowerCase();
  if (!username || !password || !name) {
    return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(username)) {
    return res.status(400).json({ error: 'أدخل بريدًا إلكترونيًا صحيحًا' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'كلمة المرور قصيرة جداً' });
  }

  const users = readJSON(USERS_FILE);
  if (users.find(u => u.username.toLowerCase() === username.toLowerCase())) {
    return res.status(400).json({ error: 'اسم المستخدم مستخدم مسبقاً' });
  }

  const hash = await bcrypt.hash(password, 10);
  const user = {
    id: uuidv4(),
    username: username.trim(),
    name: name.trim(),
    password: hash,
    avatar: name.trim().charAt(0),
    createdAt: new Date().toISOString()
  };
  users.push(user);
  writeJSON(USERS_FILE, users);

  const token = signToken(user);
  res.json({
    token,
    user: { id: user.id, username: user.username, name: user.name, avatar: user.avatar }
  });
});

// تسجيل الدخول
app.post('/api/login', async (req, res) => {
  const { password } = req.body;
  const username = (req.body.username || '').trim().toLowerCase();
  if (!username || !password) {
    return res.status(400).json({ error: 'أدخل اسم المستخدم وكلمة المرور' });
  }

  const users = readJSON(USERS_FILE);
  const user = users.find(u => u.username.toLowerCase() === username.toLowerCase());
  if (!user) {
    return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
  }

  const ok = await bcrypt.compare(password, user.password);
  if (!ok) {
    return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
  }

  const token = signToken(user);
  res.json({
    token,
    user: { id: user.id, username: user.username, name: user.name, avatar: user.avatar }
  });
});

// الملف الشخصي الحالي
app.get('/api/me', authMiddleware, (req, res) => {
  const users = readJSON(USERS_FILE);
  const user = users.find(u => u.id === req.user.id);
  if (!user) return res.status(404).json({ error: 'المستخدم غير موجود' });
  res.json({ id: user.id, username: user.username, name: user.name, avatar: user.avatar });
});

// البحث عن مستخدمين
app.get('/api/users/search', authMiddleware, (req, res) => {
  const q = (req.query.q || '').trim().toLowerCase();
  if (!q) return res.json([]);

  const users = readJSON(USERS_FILE);
  const results = users
    .filter(u => u.id !== req.user.id && (
      q.includes('@')
        ? u.username.toLowerCase() === q
        : u.name.toLowerCase().includes(q)
    ))
    .slice(0, 20)
    .map(u => ({
      id: u.id,
      username: u.username,
      name: u.name,
      avatar: u.avatar,
      online: onlineUsers.has(u.id)
    }));

  res.json(results);
});

// قائمة المحادثات
app.get('/api/chats', authMiddleware, (req, res) => {
  const chats = readJSON(CHATS_FILE);
  const messages = readJSON(MESSAGES_FILE);
  const users = readJSON(USERS_FILE);

  const myChats = chats
    .filter(c => c.members.includes(req.user.id))
    .map(c => {
      const otherId = c.members.find(m => m !== req.user.id);
      const other = users.find(u => u.id === otherId);
      const msgs = messages[c.id] || [];
      const last = msgs[msgs.length - 1];
      return {
        id: c.id,
        other: other ? {
          id: other.id,
          username: other.username,
          name: other.name,
          avatar: other.avatar,
          online: onlineUsers.has(other.id)
        } : { id: otherId, name: 'مستخدم محذوف', avatar: '?', username: '?' },
        lastMessage: last ? {
          text: last.text,
          time: last.time,
          senderId: last.senderId
        } : null,
        updatedAt: c.updatedAt
      };
    })
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));

  res.json(myChats);
});

// إنشاء محادثة أو جلبها إن وُجدت
app.post('/api/chats', authMiddleware, (req, res) => {
  const { userId } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId مطلوب' });
  if (userId === req.user.id) return res.status(400).json({ error: 'لا يمكن محادثة نفسك' });

  const users = readJSON(USERS_FILE);
  const other = users.find(u => u.id === userId);
  if (!other) return res.status(404).json({ error: 'المستخدم غير موجود' });

  const chats = readJSON(CHATS_FILE);
  let chat = chats.find(c =>
    c.members.includes(req.user.id) && c.members.includes(userId)
  );

  if (!chat) {
    chat = {
      id: uuidv4(),
      members: [req.user.id, userId],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    chats.push(chat);
    writeJSON(CHATS_FILE, chats);

    const messages = readJSON(MESSAGES_FILE);
    messages[chat.id] = [];
    writeJSON(MESSAGES_FILE, messages);
  }

  res.json({
    id: chat.id,
    other: {
      id: other.id,
      username: other.username,
      name: other.name,
      avatar: other.avatar,
      online: onlineUsers.has(other.id)
    }
  });
});

// رسائل محادثة
app.get('/api/chats/:chatId/messages', authMiddleware, (req, res) => {
  const chats = readJSON(CHATS_FILE);
  const chat = chats.find(c => c.id === req.params.chatId);
  if (!chat || !chat.members.includes(req.user.id)) {
    return res.status(403).json({ error: 'غير مسموح' });
  }

  const messages = readJSON(MESSAGES_FILE);
  res.json(messages[chat.id] || []);
});

// ========== Socket.io ==========
io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) return next(new Error('غير مصرح'));
  try {
    socket.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    next(new Error('انتهت صلاحية الجلسة'));
  }
});

io.on('connection', (socket) => {
  const userId = socket.user.id;
  onlineUsers.set(userId, socket.id);

  // إشعار الآخرين بأن المستخدم متصل
  socket.broadcast.emit('user:online', { userId });

  // الانضمام لغرف المحادثات الخاصة بالمستخدم
  const chats = readJSON(CHATS_FILE);
  chats
    .filter(c => c.members.includes(userId))
    .forEach(c => socket.join(c.id));

  // إرسال رسالة
  socket.on('message:send', (payload, callback) => {
    try {
      const { chatId, text } = payload;
      if (!chatId || !text || !text.trim()) {
        return callback?.({ error: 'بيانات غير صالحة' });
      }

      const chats = readJSON(CHATS_FILE);
      const chat = chats.find(c => c.id === chatId);
      if (!chat || !chat.members.includes(userId)) {
        return callback?.({ error: 'غير مسموح' });
      }

      const now = new Date();
      const msg = {
        id: uuidv4(),
        chatId,
        senderId: userId,
        text: text.trim(),
        time: now.toLocaleTimeString('ar-SA', { hour: '2-digit', minute: '2-digit' }),
        date: now.toLocaleDateString('ar-SA'),
        createdAt: now.toISOString()
      };

      const messages = readJSON(MESSAGES_FILE);
      if (!messages[chatId]) messages[chatId] = [];
      messages[chatId].push(msg);
      writeJSON(MESSAGES_FILE, messages);

      // تحديث وقت المحادثة
      chat.updatedAt = now.toISOString();
      writeJSON(CHATS_FILE, chats);

      // إرسال للجميع في الغرفة (بما فيهم المرسل)
      io.to(chatId).emit('message:new', msg);

      // إشعار الطرف الآخر إن لم يكن في الغرفة (للتحديث في القائمة)
      const otherId = chat.members.find(m => m !== userId);
      const otherSocketId = onlineUsers.get(otherId);
      if (otherSocketId) {
        io.to(otherSocketId).emit('chat:updated', {
          chatId,
          lastMessage: { text: msg.text, time: msg.time, senderId: msg.senderId }
        });
      }

      callback?.({ ok: true, message: msg });
    } catch (err) {
      console.error(err);
      callback?.({ error: 'حدث خطأ' });
    }
  });

  // الانضمام لمحادثة جديدة (بعد إنشائها)
  socket.on('chat:join', (chatId) => {
    const chats = readJSON(CHATS_FILE);
    const chat = chats.find(c => c.id === chatId);
    if (chat && chat.members.includes(userId)) {
      socket.join(chatId);
    }
  });

  // حالة الكتابة
  socket.on('typing:start', ({ chatId }) => {
    socket.to(chatId).emit('typing:start', { chatId, userId });
  });

  socket.on('typing:stop', ({ chatId }) => {
    socket.to(chatId).emit('typing:stop', { chatId, userId });
  });

  socket.on('disconnect', () => {
    onlineUsers.delete(userId);
    socket.broadcast.emit('user:offline', { userId });
  });
});

// ========== Start ==========
server.listen(PORT, () => {
  console.log('');
  console.log('═══════════════════════════════════════════');
  console.log('   شات — خادم المحادثات يعمل الآن');
  console.log('═══════════════════════════════════════════');
  console.log(`   الرابط:  http://localhost:${PORT}`);
  console.log(`   الشبكة:  http://<عنوان-جهازك>:${PORT}`);
  console.log('═══════════════════════════════════════════');
  console.log('');
});
