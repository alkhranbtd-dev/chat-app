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

const webpush = require('web-push');
const kvGet = async k => { const { data } = await sb.from('kv').select('v').eq('k', k).maybeSingle(); return data ? data.v : null; };
const kvSet = (k, v) => sb.from('kv').upsert({ k, v });
const kvDel = k => sb.from('kv').delete().eq('k', k);
const kvList = async p => (await sb.from('kv').select('k,v').like('k', p + '%')).data || [];
const vapid = (async () => {
  let v = await kvGet('vapid');
  if (!v) { v = webpush.generateVAPIDKeys(); const { error } = await kvSet('vapid', v); if (error) return null; }
  webpush.setVapidDetails('mailto:admin@example.com', v.publicKey, v.privateKey);
  return v;
})().catch(() => null);
async function notify(convId, from, title, body) {
  if (!(await vapid)) return;
  const { data } = await sb.from('members').select('user_id').eq('conv_id', convId).neq('user_id', from);
  for (const { user_id: u } of data || []) {
    if (await kvGet(`mute:${u}:${convId}`) || await kvGet(`block:${u}:${from}`)) continue;
    for (const row of await kvList(`push:${u}:`)) webpush.sendNotification(row.v, JSON.stringify({ title, body, convId }))
      .catch(e => { if (e.statusCode === 404 || e.statusCode === 410) kvDel(row.k).then(() => {}); });
  }
}
async function blocked(convId, uid) {
  const { data: c } = await sb.from('conversations').select('kind').eq('id', convId).maybeSingle();
  if (!c || c.kind !== 'dm') return false;
  const { data } = await sb.from('members').select('user_id').eq('conv_id', convId).neq('user_id', uid).maybeSingle();
  return !!data && !!(await kvGet(`block:${data.user_id}:${uid}`) || await kvGet(`block:${uid}:${data.user_id}`));
}

const seal = m => {
  const x = m && String(m.body).match(/^⏳(\d+)\|/);
  return x && +x[1] > Date.now() ? { ...m, body: x[0] } : m;
};

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e6 });
app.use(express.json({ limit: '1mb' }));

const FILES = {
  '/': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css',
  '/manifest.json': 'manifest.json', '/sw.js': 'sw.js',
  '/ringtone.mp3': 'ringtone.mp3', '/ringtone2.mp3': 'ringtone2.mp3', '/ringtone3.mp3': 'ringtone3.mp3', '/ringtone4.mp3': 'ringtone4.mp3', '/ringtone5.mp3': 'ringtone5.mp3', '/card1.jpg': 'card1.jpg', '/card2.jpg': 'card2.jpg', '/card3.jpg': 'card3.jpg', '/card4.jpg': 'card4.jpg', '/card5.jpg': 'card5.jpg', '/card6.jpg': 'card6.jpg', '/icon-192.png': 'icon-192.png', '/icon-512.png': 'icon-512.png'
};
for (const [route, file] of Object.entries(FILES)) {
  app.get(route, (req, res) => res.sendFile(path.join(__dirname, file)));
}

app.set('trust proxy', 1);
app.disable('x-powered-by');
// رؤوس الحماية
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Strict-Transport-Security': 'max-age=31536000' });
  next();
});
// منع الملفات التي قد تحمل شفرة
app.use(['/api/upload', '/api/upload-url'], (req, res, next) => {
  const type = String((req.body && req.body.type) || req.headers['content-type'] || '') + ' ' + String(req.headers['x-file-type'] || '');
  if (/html|svg|xml(?!formats)|javascript/i.test(type)) return res.status(400).json({ error: 'نوع الملف غير مسموح' });
  next();
});
// قفل الدخول للبريد بعد محاولات خاطئة متكررة
const fails = new Map();
const lockout = (req, res, next) => {
  const email = String((req.body || {}).email || '').trim().toLowerCase(), f = fails.get(email);
  if (f && f.n >= 8 && Date.now() < f.until) return res.status(429).json({ error: 'الحساب مقفل مؤقتًا، حاول بعد ربع ساعة' });
  res.on('finish', () => {
    if (res.statusCode < 400) return fails.delete(email);
    const old = fails.get(email), live = old && Date.now() < old.until;
    if (fails.size > 5000) fails.clear();
    fails.set(email, { n: live ? old.n + 1 : 1, until: Date.now() + 15 * 60e3 });
  });
  next();
};
// رمز الدعوة: يعمل إذا أضفت INVITE_CODE في Render
const invited = (req, res, next) => !process.env.INVITE_CODE || String((req.body || {}).invite || '').trim() === process.env.INVITE_CODE.trim()
  ? next() : res.status(403).json({ error: 'رمز الدعوة غير صحيح' });
const hits = new Map();
const limit = (name, max) => (req, res, next) => {
  const k = name + req.ip, now = Date.now();
  let h = hits.get(k);
  if (!h || now > h.until) hits.set(k, h = { n: 0, until: now + 15 * 60e3 });
  if (++h.n > max) return res.status(429).json({ error: 'محاولات كثيرة، انتظر ربع ساعة' });
  next();
};
setInterval(() => { for (const [k, h] of hits) if (Date.now() > h.until) hits.delete(k); }, 60e3);
process.on('unhandledRejection', e => console.error(e));

const sign = u => jwt.sign({ id: u.id }, JWT_SECRET, { expiresIn: '180d' });
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function auth(req, res, next) {
  try {
    const t = (req.headers.authorization || '').replace('Bearer ', '');
    const p = jwt.verify(t, JWT_SECRET);
    const { data } = await sb.from('users').select('id,name,email').eq('id', p.id).maybeSingle();
    if (!data || p.iat < (await kvGet('logout:' + p.id) || 0)) return res.status(401).json({ error: 'انتهت الجلسة' });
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
app.post('/api/register', limit('reg', 10), invited, async (req, res) => {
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

app.post('/api/login', limit('login', 15), lockout, async (req, res) => {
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
    sb.from('conversations').select('id,kind,name,created_at,created_by').in('id', ids),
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
    return { id: c.id, kind: c.kind, name, members, last, admin: c.created_by, photo: sb.storage.from('media').getPublicUrl(c.kind === 'group' ? 'groups/' + c.id : 'avatars/' + (members.find(m => m.id !== uid) || {}).id).data.publicUrl, created_at: c.created_at };
  });
  const cleared = new Map((await kvList(`cleared:${uid}:`)).map(r => [r.k.split(':')[2], r.v]));
  for (let i = out.length - 1; i >= 0; i--) {
    const x = cleared.get(String(out[i].id));
    if (!x || (out[i].last && new Date(out[i].last.created_at) > new Date(x.at))) continue;
    if (x.hidden) out.splice(i, 1); else out[i].last = null;
  }
  out.forEach(x => { x.last = seal(x.last); });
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
  const k = `cleared:${req.user.id}:${c.id}`, gone = await kvGet(k);
  if (gone) await kvSet(k, { at: gone.at, hidden: false });
  res.json({ id: c.id });
});

const recentGroups = new Map();
app.post('/api/conversations/group', auth, async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 60);
  const emails = [...new Set((req.body.emails || []).map(e => String(e).trim().toLowerCase()).filter(e => EMAIL_RE.test(e)))];
  if (!name) return res.status(400).json({ error: 'اكتب اسم المجموعة' });
  const { data: found } = emails.length ? await sb.from('users').select('id,email').in('email', emails) : { data: [] };
  const ids = [...new Set([req.user.id, ...(found || []).map(u => u.id)])];
  if (Array.isArray(req.body.ids)) for (const i of req.body.ids.slice(0, 100)) if (!ids.includes(i)) ids.push(i);
  // منع تكرار المجموعة عند الضغط أكثر من مرة
  const dupKey = req.user.id + '|' + name, old = recentGroups.get(dupKey);
  if (old) return res.json({ id: await old, notFound: [] });
  let done; recentGroups.set(dupKey, new Promise(r => done = r)); setTimeout(() => recentGroups.delete(dupKey), 20000);
  const { data: c, error } = await sb.from('conversations').insert({ kind: 'group', name, created_by: req.user.id }).select('id').single();
  if (error) { recentGroups.delete(dupKey); done(null); return res.status(500).json({ error: 'تعذّر إنشاء المجموعة' }); }
  done(c.id);
  await sb.from('members').insert(ids.map(user_id => ({ conv_id: c.id, user_id })));
  joinAndNotify(c.id, ids);
  const got = new Set((found || []).map(u => u.email));
  res.json({ id: c.id, notFound: emails.filter(e => !got.has(e)) });
});

app.post('/api/conversations/:id/members', auth, async (req, res) => {
  const convId = req.params.id;
  if (!(await isMember(req.user.id, convId))) return res.status(403).json({ error: 'غير مسموح' });
  const { data: c } = await sb.from('conversations').select('kind,created_by').eq('id', convId).maybeSingle();
  if (!c || c.kind !== 'group') return res.status(400).json({ error: 'ليست مجموعة' });
  if (c.created_by !== req.user.id) return res.status(403).json({ error: 'الإضافة للمشرف فقط' });
  const email = String(req.body.email || '').trim().toLowerCase();
  const { data: u } = await sb.from('users').select('id,name').eq('email', email).maybeSingle();
  if (!u) return res.status(404).json({ error: 'لا يوجد حساب بهذا البريد' });
  await sb.from('members').upsert({ conv_id: convId, user_id: u.id });
  joinAndNotify(convId, [u.id]);
  io.to('conv:' + convId).emit('conv:changed', { id: convId });
  res.json({ ok: true, name: u.name });
});

async function group(req, res) {
  if (!(await isMember(req.user.id, req.params.id))) { res.status(403).json({ error: 'غير مسموح' }); return null; }
  const { data: c } = await sb.from('conversations').select('id,kind,created_by').eq('id', req.params.id).maybeSingle();
  if (!c || c.kind !== 'group') { res.status(400).json({ error: 'ليست مجموعة' }); return null; }
  return c;
}

app.patch('/api/conversations/:id', auth, async (req, res) => {
  const c = await group(req, res); if (!c) return;
  if (c.created_by !== req.user.id) return res.status(403).json({ error: 'للمشرف فقط' });
  const name = String(req.body.name || '').trim().slice(0, 60);
  if (!name) return res.status(400).json({ error: 'اكتب اسم المجموعة' });
  const { error } = await sb.from('conversations').update({ name }).eq('id', c.id);
  if (error) return res.status(500).json({ error: 'تعذّر الحفظ' });
  io.to('conv:' + c.id).emit('conv:changed', { id: c.id });
  res.json({ ok: true });
});

// حذف عضو، أو مغادرة المجموعة، أو نقل الإشراف
app.delete('/api/conversations/:id/members/:uid', auth, async (req, res) => {
  const c = await group(req, res); if (!c) return;
  const target = req.params.uid, self = target === req.user.id;
  if (!self && c.created_by !== req.user.id) return res.status(403).json({ error: 'للمشرف فقط' });
  const { error } = await sb.from('members').delete().eq('conv_id', c.id).eq('user_id', target);
  if (error) return res.status(500).json({ error: 'تعذّر التنفيذ' });
  if (target === c.created_by) {
    const { data } = await sb.from('members').select('user_id').eq('conv_id', c.id).limit(1);
    if (data && data[0]) await sb.from('conversations').update({ created_by: data[0].user_id }).eq('id', c.id);
  }
  const room = callRooms.get(c.id);
  if (room && room.delete(target)) for (const sid of room.values()) io.to(sid).emit('call:peer-left', { convId: c.id, userId: target });
  io.in('user:' + target).socketsLeave('conv:' + c.id);
  io.to('user:' + target).to('conv:' + c.id).emit('conv:changed', { id: c.id });
  res.json({ ok: true });
});

app.post('/api/conversations/:id/admin', auth, async (req, res) => {
  const c = await group(req, res); if (!c) return;
  if (c.created_by !== req.user.id || !(await isMember(req.body.userId, c.id))) return res.status(403).json({ error: 'غير مسموح' });
  await sb.from('conversations').update({ created_by: req.body.userId }).eq('id', c.id);
  io.to('conv:' + c.id).emit('conv:changed', { id: c.id });
  res.json({ ok: true });
});

async function ownMessage(req, res) {
  const { data: m } = await sb.from('messages').select('id,conv_id,sender_id,kind,body,media_url').eq('id', req.params.id).maybeSingle();
  if (!m || m.sender_id !== req.user.id || !(await isMember(req.user.id, m.conv_id))) { res.status(403).json({ error: 'غير مسموح' }); return null; }
  return m;
}
app.delete('/api/messages/:id', auth, async (req, res) => {
  const m = await ownMessage(req, res); if (!m) return;
  const { error } = await sb.from('messages').delete().eq('id', m.id);
  if (error) return res.status(500).json({ error: 'تعذّر الحذف' });
  io.to('conv:' + m.conv_id).emit('message:changed', { conv_id: m.conv_id }); res.json({ ok: true });
  if (m.body !== 'sticker') dropFile(m.media_url).catch(console.error);
});
app.patch('/api/messages/:id', auth, async (req, res) => {
  const m = await ownMessage(req, res); if (!m) return;
  const body = String(req.body.body || '').trim().slice(0, 4000);
  if (!body || m.kind !== 'text') return res.status(400).json({ error: 'لا يمكن التعديل' });
  const { error } = await sb.from('messages').update({ body }).eq('id', m.id);
  if (error) return res.status(500).json({ error: 'تعذّر التعديل' });
  io.to('conv:' + m.conv_id).emit('message:changed', { conv_id: m.conv_id }); res.json({ ok: true });
});

app.patch('/api/me', auth, limit('me', 20), async (req, res) => {
  const patch = {}, name = String(req.body.name || '').trim().slice(0, 50), pw = String(req.body.password || '');
  if (name) patch.name = name;
  if (pw) {
    const { data } = await sb.from('users').select('pass_hash').eq('id', req.user.id).single();
    if (pw.length < 6 || !data || !(await bcrypt.compare(String(req.body.old || ''), data.pass_hash))) return res.status(400).json({ error: 'كلمة السر الحالية خطأ أو الجديدة قصيرة' });
    patch.pass_hash = await bcrypt.hash(pw, 10);
  }
  const { error } = await sb.from('users').update(patch).eq('id', req.user.id);
  if (error) return res.status(500).json({ error: 'تعذّر الحفظ' });
  res.json({ ok: true });
});

app.post('/api/conversations/:id/invite', auth, async (req, res) => {
  const c = await group(req, res); if (!c) return;
  if (c.created_by !== req.user.id) return res.status(403).json({ error: 'للمشرف فقط' });
  res.json({ token: jwt.sign({ join: c.id }, JWT_SECRET, { expiresIn: '7d' }) });
});
app.post('/api/join', auth, async (req, res) => {
  let convId;
  try { convId = jwt.verify(req.body.token, JWT_SECRET).join; } catch (e) {}
  if (!convId) return res.status(400).json({ error: 'رابط الدعوة منتهٍ أو غير صحيح' });
  const { error } = await sb.from('members').upsert({ conv_id: convId, user_id: req.user.id });
  if (error) return res.status(500).json({ error: 'تعذّر الانضمام' });
  joinAndNotify(convId, [req.user.id]);
  io.to('conv:' + convId).emit('conv:changed', { id: convId });
  res.json({ id: convId });
});

app.post('/api/conversations/:id/photo', auth, limit('photo', 20), express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '5mb' }), async (req, res) => {
  const c = await group(req, res); if (!c) return;
  if (c.created_by !== req.user.id || !Buffer.isBuffer(req.body)) return res.status(400).json({ error: 'صورة غير مقبولة' });
  const { error } = await sb.storage.from('media').upload('groups/' + c.id, req.body, { contentType: req.headers['content-type'], upsert: true, cacheControl: '60' });
  if (error) return res.status(500).json({ error: 'تعذّر رفع الصورة' });
  io.to('conv:' + c.id).emit('conv:changed', { id: c.id }); res.json({ ok: true });
});

app.get('/api/conversations/:id/messages', auth, async (req, res) => {
  if (!(await isMember(req.user.id, req.params.id))) return res.status(403).json({ error: 'غير مسموح' });
  let q = sb.from('messages').select('id,conv_id,sender_id,kind,body,media_url,duration,created_at')
    .eq('conv_id', req.params.id).order('created_at', { ascending: false }).limit(60);
  if (req.query.before) q = q.lt('created_at', req.query.before);
  if (req.query.q) q = q.ilike('body', '%' + String(req.query.q).replace(/[\\%_]/g, '\\$&') + '%');
  const gone = await kvGet(`cleared:${req.user.id}:${req.params.id}`);
  if (gone) q = q.gt('created_at', gone.at);
  const { data } = await q;
  res.json((data || []).reverse().filter(m => !req.query.q || seal(m) === m).map(seal));
});

/* ---------- إضافات ---------- */
const member = async (req, res, next) => (await isMember(req.user.id, req.params.id)) ? next() : res.status(403).json({ error: 'غير مسموح' });
const saved = (res, r) => r.error ? res.status(500).json({ error: 'نفّذ ملف setup.sql في Supabase' }) : res.json({ ok: true });
const changed = id => io.to('conv:' + id).emit('state', { convId: id });

app.get('/api/conversations/:id/state', auth, member, async (req, res) => {
  const id = req.params.id, reactions = {}, seen = {};
  for (const r of await kvList(`react:${id}:`)) reactions[r.k.split(':')[2]] = r.v;
  for (const r of await kvList(`seen:${id}:`)) seen[r.k.split(':')[2]] = r.v;
  const cards = {};
  for (const r of await kvList(`card:${id}:`)) cards[r.k.split(':')[2]] = r.v;
  res.json({ pin: await kvGet('pin:' + id), cards, reactions, seen, muted: !!(await kvGet(`mute:${req.user.id}:${id}`)), call: callRooms.has(id) });
});
app.post('/api/conversations/:id/seen', auth, member, async (req, res) => {
  await kvSet(`seen:${req.params.id}:${req.user.id}`, new Date().toISOString()); changed(req.params.id); res.json({});
});
app.post('/api/conversations/:id/react', auth, member, async (req, res) => {
  const { data: m } = await sb.from('messages').select('id').eq('id', req.body.msg).eq('conv_id', req.params.id).maybeSingle();
  if (!m) return res.status(404).json({ error: 'الرسالة غير موجودة' });
  const k = `react:${req.params.id}:${m.id}`, v = await kvGet(k) || {};
  v[req.user.id] = String(req.body.emoji).slice(0, 4);
  const r = await kvSet(k, v); changed(req.params.id); saved(res, r);
});
app.post('/api/conversations/:id/mute', auth, member, async (req, res) => {
  const k = `mute:${req.user.id}:${req.params.id}`;
  saved(res, req.body.on ? await kvSet(k, true) : await kvDel(k));
});
app.post('/api/block', auth, async (req, res) => {
  const k = `block:${req.user.id}:${req.body.userId}`;
  saved(res, req.body.on ? await kvSet(k, true) : await kvDel(k));
});
app.post('/api/report', auth, async (req, res) =>
  saved(res, await kvSet(`report:${Date.now()}:${req.user.id}`, { target: req.body.userId, reason: String(req.body.reason || '').slice(0, 500) })));
app.get('/api/push', auth, async (req, res) => res.json({ key: (await vapid || {}).publicKey }));
app.post('/api/push', auth, async (req, res) => {
  const s = req.body.sub;
  if (!s || !String(s.endpoint).startsWith('https://')) return res.status(400).json({ error: 'طلب غير صحيح' });
  const h = crypto.createHash('sha1').update(s.endpoint).digest('hex');
  await sb.from('kv').delete().like('k', `push:%:${h}`);
  saved(res, await kvSet(`push:${req.user.id}:${h}`, s));
});
async function endSessions(id) {
  const r = await kvSet('logout:' + id, Math.floor(Date.now() / 1000) + 1);
  await sb.from('kv').delete().like('k', `push:${id}:%`);
  io.in('user:' + id).disconnectSockets();
  return r;
}
app.post('/api/logout-all', auth, async (req, res) => saved(res, await endSessions(req.user.id)));
app.delete('/api/me', auth, limit('del', 5), async (req, res) => {
  const id = req.user.id;
  const { data } = await sb.from('users').select('pass_hash').eq('id', id).single();
  if (!data || !(await bcrypt.compare(String(req.body.password || ''), data.pass_hash))) return res.status(400).json({ error: 'كلمة السر خطأ' });
  if ((await endSessions(id)).error) return res.status(500).json({ error: 'نفّذ ملف setup.sql في Supabase' });
  const { data: own } = await sb.from('conversations').select('id').eq('created_by', id).eq('kind', 'group');
  for (const c of own || []) {
    const { data: next } = await sb.from('members').select('user_id').eq('conv_id', c.id).neq('user_id', id).limit(1);
    if (next && next[0]) await sb.from('conversations').update({ created_by: next[0].user_id }).eq('id', c.id);
  }
  await sb.from('members').delete().eq('user_id', id);
  saved(res, await sb.from('users').update({ name: 'حساب محذوف', email: `${id}@deleted.invalid`, pass_hash: 'x' }).eq('id', id));
});

/* ---------- الحالات (24 ساعة) ---------- */
app.get('/api/statuses', auth, async (req, res) => {
  const me = req.user.id;
  const { data: mine } = await sb.from('members').select('conv_id').eq('user_id', me);
  const { data: all } = await sb.from('members').select('users(id,name)').in('conv_id', (mine || []).map(m => m.conv_id));
  const names = new Map((all || []).filter(m => m.users).map(m => [m.users.id, m.users.name]));
  names.set(me, req.user.name);
  const out = [];
  for (const r of await kvList('status:')) {
    const [, uid, at] = r.k.split(':');
    if (Date.now() - at > 864e5) { await kvDel(r.k); await dropFile(r.v.url); continue; }
    if (!names.has(uid) || await kvGet(`block:${uid}:${me}`) || await kvGet(`block:${me}:${uid}`)) continue;
    out.push({ ...r.v, uid, at: +at, name: names.get(uid) });
  }
  res.json(out.sort((a, b) => b.at - a.at));
});
app.post('/api/statuses', auth, limit('status', 30), async (req, res) => {
  const text = String(req.body.text || '').trim().slice(0, 300), url = String(req.body.url || '');
  if (url && !url.startsWith(`${SUPABASE_URL}/storage/v1/object/public/media/${req.user.id}/`)) return res.status(400).json({ error: 'رابط غير صحيح' });
  if (!text && !url) return res.status(400).json({ error: 'الحالة فارغة' });
  saved(res, await kvSet(`status:${req.user.id}:${Date.now()}`, { text, url, video: !!req.body.video }));
});
app.delete('/api/statuses/:at', auth, async (req, res) => {
  const k = `status:${req.user.id}:${req.params.at}`, old = await kvGet(k), r = await kvDel(k);
  if (old && !r.error) await dropFile(old.url);
  saved(res, r);
});

// حذف المحادثة من عندي، أو حذف المجموعة للجميع (المشرف)
app.delete('/api/conversations/:id', auth, member, async (req, res) => {
  const id = req.params.id;
  const { data: c } = await sb.from('conversations').select('kind,created_by').eq('id', id).maybeSingle();
  if (!c) return res.status(404).json({ error: 'غير موجودة' });
  if (c.kind === 'dm') {
    const r = await kvSet(`cleared:${req.user.id}:${id}`, { at: new Date().toISOString(), hidden: true });
    io.to('user:' + req.user.id).emit('conv:changed', { id });
    return saved(res, r);
  }
  if (c.created_by !== req.user.id) return res.status(403).json({ error: 'للمشرف فقط' });
  for (const [table, col] of [['messages', 'conv_id'], ['members', 'conv_id'], ['conversations', 'id']]) {
    const { error } = await sb.from(table).delete().eq(col, id);
    if (error) return res.status(500).json({ error: 'تعذّر حذف المجموعة' });
  }
  callRooms.delete(id);
  io.to('conv:' + id).emit('conv:changed', { id });
  io.in('conv:' + id).socketsLeave('conv:' + id);
  res.json({ ok: true });
});

// رفع مباشر إلى التخزين (أسرع)
app.post('/api/upload-url', auth, limit('up2', 60), async (req, res) => {
  const ext = String(req.body.type || '').split(';')[0].split('/')[1] || 'bin';
  const file = `${req.user.id}/${crypto.randomUUID()}.${ext.replace(/[^a-z0-9]/gi, '').slice(0, 8)}`;
  const { data, error } = await sb.storage.from('media').createSignedUploadUrl(file);
  if (error) return res.status(500).json({ error: 'تعذّر الرفع' });
  res.json({ put: data.signedUrl, url: sb.storage.from('media').getPublicUrl(file).data.publicUrl });
});
// مشاهدات الحالة
app.post('/api/statuses/view', auth, async (req, res) => {
  const { uid, at } = req.body;
  if (uid !== req.user.id && await kvGet(`status:${uid}:${at}`)) await kvSet(`view:${uid}:${at}:${req.user.id}`, { name: req.user.name });
  res.json({});
});
app.get('/api/statuses/:at/views', auth, async (req, res) => res.json((await kvList(`view:${req.user.id}:${req.params.at}:`)).map(r => r.v.name)));

app.post('/api/me/photo', auth, limit('avatar', 20), express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '5mb' }), async (req, res) => {
  if (!Buffer.isBuffer(req.body)) return res.status(400).json({ error: 'صورة غير مقبولة' });
  const { error } = await sb.storage.from('media').upload('avatars/' + req.user.id, req.body, { contentType: req.headers['content-type'], upsert: true, cacheControl: '60' });
  if (error) return res.status(500).json({ error: 'تعذّر رفع الصورة' });
  res.json({ ok: true });
});
app.get('/api/conversations/:id/last', auth, member, async (req, res) => {
  const { data } = await sb.from('members').select('user_id').eq('conv_id', req.params.id).neq('user_id', req.user.id).limit(1);
  res.json({ at: data && data[0] ? await kvGet('last:' + data[0].user_id) : null });
});
app.get('/api/calls', auth, async (req, res) => {
  const out = [];
  for (const c of await convList(req.user.id))
    for (const r of await kvList(`calls:${c.id}:`)) out.push({ ...r.v, chat: c.name, at: +r.k.split(':')[2] });
  res.json(out.sort((a, b) => b.at - a.at).slice(0, 50));
});
// استعادة كلمة السر برمز يحفظه المستخدم
app.post('/api/recovery-code', auth, limit('code', 10), async (req, res) => {
  const code = crypto.randomBytes(8).toString('hex');
  const r = await kvSet('recovery:' + req.user.id, await bcrypt.hash(code, 10));
  if (r.error) return saved(res, r);
  res.json({ code });
});
app.post('/api/recover', limit('recover', 8), async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase(), pw = String(req.body.password || '');
  if (pw.length < 6) return res.status(400).json({ error: 'كلمة السر قصيرة' });
  const { data: u } = await sb.from('users').select('id').eq('email', email).maybeSingle();
  const hash = u && await kvGet('recovery:' + u.id);
  if (!hash || !(await bcrypt.compare(String(req.body.code || '').trim(), hash))) return res.status(400).json({ error: 'البريد أو الرمز غير صحيح' });
  const { error } = await sb.from('users').update({ pass_hash: await bcrypt.hash(pw, 10) }).eq('id', u.id);
  if (error) return res.status(500).json({ error: 'تعذّر الحفظ' });
  await kvDel('recovery:' + u.id); await endSessions(u.id);
  res.json({ ok: true });
});

// الرسائل المؤقتة
async function sweep() {
  for (const r of await kvList('ttl:')) {
    const convId = r.k.slice(4), { sec, since } = r.v;
    const { data } = await sb.from('messages').delete().eq('conv_id', convId).gte('created_at', since)
      .lt('created_at', new Date(Date.now() - sec * 1000).toISOString()).select('id');
    if (data && data.length) io.to('conv:' + convId).emit('message:changed', { conv_id: /^\d+$/.test(convId) ? +convId : convId });
  }
}
setInterval(() => sweep().catch(console.error), 60e3);
app.get('/api/conversations/:id/ttl', auth, member, async (req, res) => res.json(await kvGet('ttl:' + req.params.id) || {}));
app.post('/api/conversations/:id/ttl', auth, member, async (req, res) => {
  const { data: c } = await sb.from('conversations').select('kind,created_by').eq('id', req.params.id).maybeSingle();
  if (!c || (c.kind === 'group' && c.created_by !== req.user.id)) return res.status(403).json({ error: 'للمشرف فقط' });
  const sec = [86400, 604800].includes(req.body.sec) ? req.body.sec : 0, k = 'ttl:' + req.params.id;
  saved(res, sec ? await kvSet(k, { sec, since: new Date().toISOString() }) : await kvDel(k));
});

// رسالة لمرة واحدة: تُحذف عند فتح المستلم لها
app.post('/api/messages/:id/opened', auth, async (req, res) => {
  const { data: m } = await sb.from('messages').select('id,conv_id,sender_id,body,media_url').eq('id', req.params.id).maybeSingle();
  if (!m || m.sender_id === req.user.id || !String(m.body).startsWith('🔒1:') || !(await isMember(req.user.id, m.conv_id))) return res.status(403).json({ error: 'فُتحت من قبل أو غير مسموح' });
  const { data: gone, error } = await sb.from('messages').delete().eq('id', m.id).select('id');
  if (error || !gone.length) return res.status(410).json({ error: 'فُتحت من قبل' });
  const file = String(m.media_url || '').split('/public/media/')[1];
  if (file && file.startsWith(m.sender_id + '/')) setTimeout(() => sb.storage.from('media').remove([file]), 10 * 60e3);
  setTimeout(() => io.to('conv:' + m.conv_id).emit('message:changed', { conv_id: m.conv_id }), 500);
  res.json({ ok: true });
});

// البطاقات التفاعلية
app.post('/api/conversations/:id/card', auth, member, async (req, res) => {
  const { msg, key, val } = req.body, id = req.params.id;
  const { data: m } = await sb.from('messages').select('id,body').eq('id', msg).eq('conv_id', id).maybeSingle();
  if (!m || !String(m.body).startsWith('🧩') || !(key === 'u:' + req.user.id || /^i:\d{1,2}$/.test(key))) return res.status(400).json({ error: 'غير مسموح' });
  const k = `card:${id}:${m.id}`, v = await kvGet(k) || {};
  v[key] = Array.isArray(val) ? val.slice(0, 40).map(Number) : !!val;
  const r = await kvSet(k, v); changed(id); saved(res, r);
});

// بحث بالاسم، وإضافة أعضاء بالاختيار، وتثبيت رسالة
app.get('/api/users', auth, limit('find', 120), async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 40).replace(/[\\%_]/g, '\\$&');
  if (q.length < 3) return res.json([]);
  const { data } = await sb.from('users').select('id,name').ilike('name', '%' + q + '%').neq('id', req.user.id).not('email', 'like', '%@deleted.invalid').limit(15);
  res.json(data || []);
});
app.post('/api/conversations/:id/add', auth, member, async (req, res) => {
  const c = await group(req, res); if (!c) return;
  if (c.created_by !== req.user.id) return res.status(403).json({ error: 'للمشرف فقط' });
  const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).slice(0, 100);
  const { error } = await sb.from('members').upsert(ids.map(user_id => ({ conv_id: c.id, user_id })));
  if (error) return res.status(500).json({ error: 'تعذّرت الإضافة' });
  joinAndNotify(c.id, ids); io.to('conv:' + c.id).emit('conv:changed', { id: c.id }); res.json({ ok: true });
});
app.post('/api/conversations/:id/pin', auth, member, async (req, res) => {
  const id = req.params.id, k = 'pin:' + id;
  if (!req.body.msg) { const r = await kvDel(k); changed(id); return saved(res, r); }
  const { data: m } = await sb.from('messages').select('id,body,kind').eq('id', req.body.msg).eq('conv_id', id).maybeSingle();
  if (!m) return res.status(404).json({ error: 'الرسالة غير موجودة' });
  const r = await kvSet(k, { id: m.id, text: m.kind === 'text' && !/^(🔒1:|⏳|🤫)/.test(m.body) ? m.body.slice(0, 100) : 'رسالة مثبتة' });
  changed(id); saved(res, r);
});

/* ---------- المنظف التلقائي ---------- */
// يحذف الملف من التخزين فقط إذا لم تعد تستعمله رسالة أو حالة
async function dropFile(url) {
  const file = String(url || '').split('/public/media/')[1];
  if (!file || /^(avatars|groups)\//.test(file)) return;
  const { data, error } = await sb.from('messages').select('id').eq('media_url', url).limit(1);
  if (error || (data && data.length) || (await kvList('status:')).some(r => r.v.url === url)) return;
  await sb.storage.from('media').remove([file]);
}
async function cleanup() {
  for (const r of await kvList('status:')) {
    if (Date.now() - r.k.split(':')[2] > 864e5) { await kvDel(r.k); await dropFile(r.v.url); }
  }
  const before = new Date(Date.now() - 90 * 864e5).toISOString();
  const { data } = await sb.from('messages').select('id,media_url').in('kind', ['video', 'audio']).lt('created_at', before).limit(200);
  for (const m of data || []) {
    const { error } = await sb.from('messages').update({ kind: 'text', media_url: null, body: '🗂️ حُذف الملف لأنه أقدم من 3 أشهر' }).eq('id', m.id);
    if (!error) await dropFile(m.media_url);
  }
}
setTimeout(() => cleanup().catch(console.error), 5 * 60e3);
setInterval(() => cleanup().catch(console.error), 6 * 3600e3);

/* ---------- رفع الملفات ---------- */
app.post('/api/upload', limit('up', 60), auth, express.raw({ type: () => true, limit: '30mb' }), async (req, res) => {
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
    if (!data || p.iat < (await kvGet('logout:' + p.id) || 0)) return next(new Error('auth'));
    socket.user = data;
    next();
  } catch (e) { next(new Error('auth')); }
});

io.on('connection', socket => {
  const uid = socket.user.id;
  const joined = new Set();
  // حماية من البيانات الفارغة أو الخاطئة
  socket.use((packet, next) => {
    if (!packet[1] || typeof packet[1] !== 'object') packet[1] = {};
    for (let i = packet.length - 1; i > 1; i--) if (typeof packet[i] !== 'function') packet.splice(i, 1);
    next();
  });

  socket.on('typing', ({ convId }) => {
    if (socket.rooms.has('conv:' + convId)) socket.to('conv:' + convId).emit('typing', { convId, name: socket.user.name });
  });
  socket.on('disconnect', () => { kvSet('last:' + uid, new Date().toISOString()).then(() => {}, () => {}); });
  socket.on('online', ({ id }, ack) => ack && ack(io.sockets.adapter.rooms.has('user:' + id)));

  socket.on('message:send', async (p, ack) => {
    try {
      p = p || {};
      if (!['text', 'audio', 'image', 'video', 'file'].includes(p.kind)) throw new Error('kind');
      if (!(await isMember(uid, p.convId))) throw new Error('member');
      if (await blocked(p.convId, uid)) throw new Error('blocked');
      const row = {
        conv_id: p.convId, sender_id: uid, kind: p.kind,
        body: String(p.body || '').slice(0, 4000) || null,
        media_url: null, duration: Math.max(0, parseInt(p.duration, 10) || 0) || null
      };
      if (p.kind === 'text') { if (!row.body) throw new Error('empty'); }
      else {
        if (!p.mediaUrl || !String(p.mediaUrl).startsWith(`${SUPABASE_URL}/storage/v1/object/public/media/`)) throw new Error('url');
        row.media_url = p.mediaUrl;
      }
      const { data, error } = await sb.from('messages').insert(row).select().single();
      if (error) throw error;
      io.to('conv:' + p.convId).emit('message:new', seal(data));
      if (ack) ack({ ok: true });
      notify(p.convId, uid, socket.user.name, String(row.body).startsWith('📳') ? '📳 نبضة' : String(row.body).startsWith('✍️') ? '✍️ رسالة بخط اليد' : String(row.body).startsWith('🤫') ? '🤫 همسة' : String(row.body).startsWith('🎡') ? '🎡 عجلة القرار' : String(row.body).startsWith('⏳') ? '⏳ كبسولة زمن' : String(row.body).startsWith('🧩') ? '🧩 بطاقة' : String(row.body).startsWith('🛡️') ? '🛡️ رسالة محمية' : String(row.body).startsWith('🔒1:') ? '👁️ لمرة واحدة' : row.body === 'sticker' ? '🌟 ملصق' : row.kind === 'text' ? row.body : ({ image: '🖼️ صورة', video: '🎞️ فيديو', audio: '🎤 رسالة صوتية', file: '📎 ملف' }[row.kind] || 'رسالة جديدة')).catch(console.error);
    } catch (e) { if (ack) ack({ ok: false }); }
  });

  socket.on('call:start', async ({ convId, video } = {}) => {
    if (!(await isMember(uid, convId)) || await blocked(convId, uid)) return;
    kvSet(`calls:${convId}:${Date.now()}`, { from: uid, name: socket.user.name, video: !!video }).then(() => {}, () => {});
    notify(convId, uid, socket.user.name, 'مكالمة واردة').catch(console.error);
    let rings = 0;
    const again = setInterval(() => {
      const room = callRooms.get(convId);
      if (++rings > 5 || !room || room.size !== 1 || !room.has(uid)) return clearInterval(again);
      notify(convId, uid, socket.user.name, 'مكالمة واردة').catch(console.error);
    }, 6000);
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
  // إنهاء المكالمة الثنائية عند الطرفين
  socket.on('call:end', async ({ convId }) => {
    const room = callRooms.get(convId);
    if (!(await isMember(uid, convId))) return;
    const { data: c } = await sb.from('conversations').select('kind').eq('id', convId).maybeSingle();
    if (!c || c.kind !== 'dm') return;
    if (room) callRooms.delete(convId);
    socket.to('conv:' + convId).emit('call:over', { convId });
  });
  socket.on('call:leave', ({ convId } = {}) => leave(convId));
  socket.on('call:decline', ({ convId } = {}) => {
    const room = callRooms.get(convId);
    if (room) for (const sid of room.values()) io.to(sid).emit('call:declined', { convId, userId: uid });
  });
  // مهلة قبل إنهاء المكالمة، فقد يقطع الهاتف الاتصال لحظيًا في الخلفية
  socket.on('disconnect', () => setTimeout(() => {
    for (const id of [...joined]) if (callRooms.get(id)?.get(uid) === socket.id) leave(id);
  }, 45000));
  socket.on('call:pending', async ack => {
    if (typeof ack !== 'function') return;
    for (const [convId, room] of callRooms) {
      if (room.has(uid) || !(await isMember(uid, convId))) continue;
      const { data: c } = await sb.from('conversations').select('name,kind').eq('id', convId).maybeSingle();
      const { data: u } = await sb.from('users').select('name').eq('id', [...room.keys()][0]).maybeSingle();
      const { data: last } = await sb.from('kv').select('v').like('k', `calls:${convId}:%`).order('k', { ascending: false }).limit(1);
      return ack({ convId, video: !!last?.[0]?.v.video, convName: c && c.kind === 'group' ? c.name : u?.name || 'مكالمة' });
    }
    ack(null);
  });

  // الانضمام لغرف المحادثات (بعد تسجيل الأحداث)
  socket.join('user:' + uid);
  sb.from('members').select('conv_id').eq('user_id', uid).then(({ data }) => {
    (data || []).forEach(m => socket.join('conv:' + m.conv_id));
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('يعمل على المنفذ ' + PORT));
