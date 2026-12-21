const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');
const { createClient } = require('@supabase/supabase-js');

let { SUPABASE_URL, SUPABASE_SERVICE_KEY, JWT_SECRET } = process.env;
SUPABASE_URL = (SUPABASE_URL || '').trim().replace(/\/+$/, '');
if (SUPABASE_URL && !/^https?:\/\//.test(SUPABASE_URL)) SUPABASE_URL = 'https://' + SUPABASE_URL;
SUPABASE_SERVICE_KEY = (SUPABASE_SERVICE_KEY || '').trim();
if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY || !JWT_SECRET) {
  console.error('ناقص: SUPABASE_URL أو SUPABASE_SERVICE_KEY أو JWT_SECRET في Environment');
  process.exit(1);
}
const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false }
});

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e6 });
app.use(express.json({ limit: '1mb' }));

const FILES = {
  '/': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css',
  '/manifest.json': 'manifest.json', '/sw.js': 'sw.js',
  '/icon-192.png': 'icon-192.png', '/icon-512.png': 'icon-512.png'
};
for (const [route, file] of Object.entries(FILES)) {
  app.get(route, (req, res) => res.sendFile(path.join(__dirname, file)));
}

const sign = u => jwt.sign({ id: u.id }, JWT_SECRET, { expiresIn: '180d' });
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function auth(req, res, next) {
  try {
    const t = (req.headers.authorization || '').replace('Bearer ', '');
    const p = jwt.verify(t, JWT_SECRET);
    const { data } = await sb.from('users').select('id,name,email').eq('id', p.id).maybeSingle();
    if (!data) return res.status(401).json({ error: 'انتهت الجلسة' });
    req.user = data;
    next();
  } catch (e) {
    res.status(401).json({ error: 'انتهت الجلسة' });
  }
}

async function isMember(uid, convId) {
  if (!convId) return false;
  const { data } = await sb.from('members').select('user_id')
    .eq('conv_id', convId).eq('user_id', uid).maybeSingle();
  return !!data;
}

function joinAndNotify(convId, userIds) {
  for (const uid of userIds) {
    io.in('user:' + uid).socketsJoin('conv:' + convId);
    io.to('user:' + uid).emit('conv:new', { id: convId });
  }
}

/* ---------- الحسابات ---------- */
app.post('/api/register', async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 50);
  const email = String(req.body.email || '').trim().toLowerCase();
  const pw = String(req.body.password || '');
  if (!name || !EMAIL_RE.test(email)) return res.status(400).json({ error: 'أدخل اسمك وبريدًا إلكترونيًا صحيحًا' });
  if (pw.length < 6) return res.status(400).json({ error: 'كلمة السر يجب أن تكون 6 أحرف على الأقل' });
  const pass_hash = await bcrypt.hash(pw, 10);
  const { data, error } = await sb.from('users').insert({ name, email, pass_hash })
    .select('id,name,email').single();
  if (error) console.error('REGISTER DB ERROR:', error);
  if (error) return res.status(400).json({ error: error.code === '23505' ? 'هذا البريد مسجَّل من قبل' : 'تعذّر إنشاء الحساب' });
  res.json({ token: sign(data), user: data });
});

app.post('/api/login', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const pw = String(req.body.password || '');
  const { data, error: dbErr } = await sb.from('users').select('id,name,email,pass_hash').eq('email', email).maybeSingle();
  if (dbErr) { console.error('LOGIN DB ERROR:', dbErr); return res.status(500).json({ error: 'تعذّر الاتصال بقاعدة البيانات، راجع إعدادات Supabase' }); }
  if (!data || !(await bcrypt.compare(pw, data.pass_hash))) return res.status(400).json({ error: 'البريد أو كلمة السر غير صحيحة' });
  res.json({ token: sign(data), user: { id: data.id, name: data.name, email: data.email } });
});

app.get('/api/health', async (req, res) => {
  const { error } = await sb.from('users').select('id').limit(1);
  if (error) console.error('HEALTH DB ERROR:', error);
  res.json({ ok: !error, supabaseUrl: SUPABASE_URL, code: error ? error.code : null, message: error ? error.message : null });
});

app.get('/api/me', auth, (req, res) => res.json(req.user));

app.get('/api/config', (req, res) => {
  let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }];
  try { if (process.env.ICE_SERVERS) iceServers = iceServers.concat(JSON.parse(process.env.ICE_SERVERS)); } catch (e) {}
  res.json({ iceServers });
});

app.get('/api/users/search', auth, async (req, res) => {
  const email = String(req.query.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email === req.user.email) return res.json([]);
  const { data } = await sb.from('users').select('id,name').eq('email', email);
  res.json(data || []);
});

/* ---------- المحادثات ---------- */
async function convList(uid) {
  const { data: mem } = await sb.from('members').select('conv_id').eq('user_id', uid);
  const ids = (mem || []).map(m => m.conv_id);
  if (!ids.length) return [];
  const [{ data: convs }, { data: allm }] = await Promise.all([
    sb.from('conversations').select('id,kind,name,created_at').in('id', ids),
    sb.from('members').select('conv_id,users(id,name)').in('conv_id', ids)
  ]);
  const lasts = await Promise.all(ids.map(id =>
    sb.from('messages').select('kind,body,sender_id,created_at').eq('conv_id', id)
      .order('created_at', { ascending: false }).limit(1)));
  const out = (convs || []).map(c => {
    const members = (allm || []).filter(m => m.conv_id === c.id && m.users).map(m => m.users);
    const last = (lasts[ids.indexOf(c.id)].data || [])[0] || null;
    let name = c.name;
    if (c.kind === 'dm') { const o = members.find(u => u.id !== uid); name = o ? o.name : 'محادثة'; }
    return { id: c.id, kind: c.kind, name, members, last, created_at: c.created_at };
  });
  out.sort((a, b) => new Date((b.last || b).created_at) - new Date((a.last || a).created_at));
  return out;
}

app.get('/api/conversations', auth, async (req, res) => res.json(await convList(req.user.id)));

app.post('/api/conversations/dm', auth, async (req, res) => {
  const other = req.body.userId;
  if (!other || other === req.user.id) return res.status(400).json({ error: 'طلب غير صحيح' });
  const { data: ou } = await sb.from('users').select('id').eq('id', other).maybeSingle();
  if (!ou) return res.status(404).json({ error: 'المستخدم غير موجود' });
  const key = [req.user.id, other].sort().join('_');
  let { data: c } = await sb.from('conversations').select('id').eq('dm_key', key).maybeSingle();
  if (!c) {
    const r = await sb.from('conversations').insert({ kind: 'dm', dm_key: key, created_by: req.user.id }).select('id').single();
    c = r.data;
    if (!c) {
      const again = await sb.from('conversations').select('id').eq('dm_key', key).maybeSingle();
      c = again.data;
      if (!c) return res.status(500).json({ error: 'تعذّر إنشاء المحادثة' });
    } else {
      await sb.from('members').insert([{ conv_id: c.id, user_id: req.user.id }, { conv_id: c.id, user_id: other }]);
      joinAndNotify(c.id, [req.user.id, other]);
    }
  }
  res.json({ id: c.id });
});

app.post('/api/conversations/group', auth, async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 60);
  const emails = [...new Set((req.body.emails || []).map(e => String(e).trim().toLowerCase()).filter(e => EMAIL_RE.test(e)))];
  if (!name) return res.status(400).json({ error: 'اكتب اسم المجموعة' });
  const { data: found } = emails.length ? await sb.from('users').select('id,email').in('email', emails) : { data: [] };
  const ids = [...new Set([req.user.id, ...(found || []).map(u => u.id)])];
  const { data: c, error } = await sb.from('conversations').insert({ kind: 'group', name, created_by: req.user.id }).select('id').single();
  if (error) return res.status(500).json({ error: 'تعذّر إنشاء المجموعة' });
  await sb.from('members').insert(ids.map(user_id => ({ conv_id: c.id, user_id })));
  joinAndNotify(c.id, ids);
  const got = new Set((found || []).map(u => u.email));
  res.json({ id: c.id, notFound: emails.filter(e => !got.has(e)) });
});

app.post('/api/conversations/:id/members', auth, async (req, res) => {
  const convId = req.params.id;
  if (!(await isMember(req.user.id, convId))) return res.status(403).json({ error: 'غير مسموح' });
  const { data: c } = await sb.from('conversations').select('kind').eq('id', convId).maybeSingle();
  if (!c || c.kind !== 'group') return res.status(400).json({ error: 'ليست مجموعة' });
  const email = String(req.body.email || '').trim().toLowerCase();
  const { data: u } = await sb.from('users').select('id,name').eq('email', email).maybeSingle();
  if (!u) return res.status(404).json({ error: 'لا يوجد حساب بهذا البريد' });
  await sb.from('members').upsert({ conv_id: convId, user_id: u.id });
  joinAndNotify(convId, [u.id]);
  io.to('conv:' + convId).emit('conv:changed', { id: convId });
  res.json({ ok: true, name: u.name });
});

app.get('/api/conversations/:id/messages', auth, async (req, res) => {
  if (!(await isMember(req.user.id, req.params.id))) return res.status(403).json({ error: 'غير مسموح' });
  let q = sb.from('messages').select('id,conv_id,sender_id,kind,body,media_url,duration,created_at')
    .eq('conv_id', req.params.id).order('created_at', { ascending: false }).limit(60);
  if (req.query.before) q = q.lt('created_at', req.query.before);
  const { data } = await q;
  res.json((data || []).reverse());
});

/* ---------- رفع الملفات ---------- */
app.post('/api/upload', auth, express.raw({ type: () => true, limit: '30mb' }), async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'ملف فارغ' });
  const type = String(req.headers['content-type'] || 'application/octet-stream').split(';')[0].trim();
  const ext = (type.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'bin';
  const file = `${req.user.id}/${crypto.randomUUID()}.${ext}`;
  const { error } = await sb.storage.from('media').upload(file, req.body, { contentType: type });
  if (error) return res.status(500).json({ error: 'تعذّر رفع الملف' });
  res.json({ url: sb.storage.from('media').getPublicUrl(file).data.publicUrl });
});

/* ---------- الاتصال اللحظي ---------- */
const callRooms = new Map(); // convId -> Map(userId -> socketId)

io.use(async (socket, next) => {
  try {
    const p = jwt.verify(socket.handshake.auth.token, JWT_SECRET);
    const { data } = await sb.from('users').select('id,name').eq('id', p.id).maybeSingle();
    if (!data) return next(new Error('auth'));
    socket.user = data;
    next();
  } catch (e) { next(new Error('auth')); }
});

io.on('connection', socket => {
  const uid = socket.user.id;
  const joined = new Set();

  socket.on('message:send', async (p, ack) => {
    try {
      p = p || {};
      if (!['text', 'audio', 'image', 'video', 'file'].includes(p.kind)) throw new Error('kind');
      if (!(await isMember(uid, p.convId))) throw new Error('member');
      const row = {
        conv_id: p.convId, sender_id: uid, kind: p.kind,
        body: String(p.body || '').slice(0, 4000) || null,
        media_url: null, duration: Math.max(0, parseInt(p.duration, 10) || 0) || null
      };
      if (p.kind === 'text') { if (!row.body) throw new Error('empty'); }
      else {
        if (!p.mediaUrl || !String(p.mediaUrl).startsWith(SUPABASE_URL)) throw new Error('url');
        row.media_url = p.mediaUrl;
      }
      const { data, error } = await sb.from('messages').insert(row).select().single();
      if (error) throw error;
      io.to('conv:' + p.convId).emit('message:new', data);
      if (ack) ack({ ok: true });
    } catch (e) { if (ack) ack({ ok: false }); }
  });

  socket.on('call:start', async ({ convId, video } = {}) => {
    if (!(await isMember(uid, convId))) return;
    const { data: c } = await sb.from('conversations').select('name,kind').eq('id', convId).maybeSingle();
    socket.to('conv:' + convId).emit('call:incoming', {
      convId, video: !!video, from: { id: uid, name: socket.user.name },
      convName: c && c.kind === 'group' ? c.name : socket.user.name
    });
  });

  socket.on('call:join', async ({ convId } = {}, ack) => {
    if (!(await isMember(uid, convId))) return ack && ack({ peers: [] });
    let room = callRooms.get(convId);
    if (!room) { room = new Map(); callRooms.set(convId, room); }
    const peers = [...room.keys()].filter(id => id !== uid);
    room.set(uid, socket.id);
    joined.add(convId);
    if (ack) ack({ peers });
  });

  socket.on('call:signal', ({ convId, to, data } = {}) => {
    const room = callRooms.get(convId);
    if (!room || !room.has(uid)) return;
    const sid = room.get(to);
    if (sid) io.to(sid).emit('call:signal', { convId, from: uid, data });
  });

  function leave(convId) {
    const room = callRooms.get(convId);
    if (!room || !room.has(uid)) return;
    room.delete(uid);
    joined.delete(convId);
    for (const sid of room.values()) io.to(sid).emit('call:peer-left', { convId, userId: uid });
    if (!room.size) {
      callRooms.delete(convId);
      io.to('conv:' + convId).emit('call:ended', { convId });
    }
  }
  socket.on('call:leave', ({ convId } = {}) => leave(convId));
  socket.on('call:decline', ({ convId } = {}) => {
    const room = callRooms.get(convId);
    if (room) for (const sid of room.values()) io.to(sid).emit('call:declined', { convId, userId: uid });
  });
  socket.on('disconnect', () => { for (const id of [...joined]) leave(id); });

  // الانضمام لغرف المحادثات (بعد تسجيل الأحداث)
  socket.join('user:' + uid);
  sb.from('members').select('conv_id').eq('user_id', uid).then(({ data }) => {
    (data || []).forEach(m => socket.join('conv:' + m.conv_id));
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('يعمل على المنفذ ' + PORT));
