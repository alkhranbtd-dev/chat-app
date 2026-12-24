(() => {
const $ = id => document.getElementById(id);
let token = localStorage.getItem('tk') || '';
let me = null, socket = null, ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
let convs = [], cur = null, unread = {}, seen = new Set(), call = null, ringTimer = null, incData = null;

/* ---------- أدوات ---------- */
function toast(t, ms = 3000) { const e = $('toast'); e.textContent = t; e.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => e.hidden = true, ms); }
async function api(path, opt = {}) {
  const r = await fetch(path, { ...opt, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, ...(opt.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && token) { logout(); throw new Error('انتهت الجلسة'); }
  if (!r.ok) throw new Error(j.error || 'حدث خطأ');
  return j;
}
const initial = n => (n || '?').trim().charAt(0).toUpperCase();
const hm = d => new Date(d).toLocaleTimeString('ar', { hour: '2-digit', minute: '2-digit' });
const nameOf = id => { if (id === me.id) return me.name; for (const c of convs) { const u = c.members.find(m => m.id === id); if (u) return u.name; } return 'مشارك'; };
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
function openModal(build) { const b = $('modalBox'); b.textContent = ''; build(b); $('modal').hidden = false; }
function closeModal() { $('modal').hidden = true; }
$('modal').addEventListener('click', e => { if (e.target === $('modal')) closeModal(); });
const lastText = l => !l ? 'ابدأ المحادثة' : l.kind === 'text' ? l.body : { audio: '🎤 رسالة صوتية', image: '🖼️ صورة', video: '🎞️ فيديو', file: '📎 ملف' }[l.kind];

/* ---------- الدخول ---------- */
let regMode = false;
function setMode(r) {
  regMode = r; $('tabLogin').classList.toggle('on', !r); $('tabReg').classList.toggle('on', r);
  $('aName').hidden = !r; $('aGo').textContent = r ? 'إنشاء حساب' : 'دخول'; $('aErr').textContent = '';
  $('aPass').autocomplete = r ? 'new-password' : 'current-password';
}
$('tabLogin').onclick = () => setMode(false); $('tabReg').onclick = () => setMode(true);
$('aGo').onclick = async () => {
  $('aErr').textContent = '';
  try {
    const body = { email: $('aEmail').value, password: $('aPass').value, name: $('aName').value };
    const j = await api(regMode ? '/api/register' : '/api/login', { method: 'POST', body: JSON.stringify(body) });
    token = j.token; localStorage.setItem('tk', token); start();
  } catch (e) { $('aErr').textContent = e.message; }
};
[$('aEmail'), $('aPass'), $('aName')].forEach(i => i.addEventListener('keydown', e => e.key === 'Enter' && $('aGo').click()));
function logout() {
  localStorage.removeItem('tk'); token = ''; if (socket) socket.disconnect(); socket = null;
  $('splash').hidden = true; $('app').hidden = true; $('auth').hidden = false; $('app').classList.remove('in-chat'); cur = null;
}
$('btnOut').onclick = () => { if (confirm('تسجيل الخروج؟')) logout(); };

/* ---------- البدء ---------- */
async function start() {
  $('splash').hidden = false; $('auth').hidden = true;
  // عرض المحادثات المحفوظة فورًا ثم تحديثها من الخادم
  let saved = null; try { saved = token && JSON.parse(localStorage.getItem('cache')); } catch (e) {}
  if (saved && saved.me && !socket) {
    me = saved.me; convs = saved.convs || [];
    $('meName').textContent = me.name; $('meAv').textContent = initial(me.name);
    $('app').hidden = false; renderConvs();
    setTimeout(() => $('splash').hidden = true, 900);
    try { mediaBase = localStorage.getItem('media') || ''; statuses = (JSON.parse(localStorage.getItem('st')) || []).filter(s => Date.now() - s.at < 864e5); paintRings(); } catch (e) {}
  }
  const slow = setTimeout(() => { $('splashMsg').textContent = 'الخادم يستيقظ… قد يستغرق دقيقة'; }, 4000);
  try { me = await api('/api/me'); }
  catch (e) {
    clearTimeout(slow);
    if (token) { $('splashMsg').textContent = 'تعذّر الاتصال… جارٍ إعادة المحاولة'; setTimeout(start, 4000); return; }
    $('splash').hidden = true; $('auth').hidden = false; return;
  }
  clearTimeout(slow);
  try { const c = await fetch('/api/config').then(r => r.json()); ICE = c.iceServers || ICE; } catch (e) {}
  $('splash').hidden = true; $('auth').hidden = true; $('app').hidden = false;
  $('meName').textContent = me.name; $('meAv').textContent = initial(me.name);
  connectSocket(); await loadConvs();
}
function connectSocket() {
  if (socket) socket.disconnect();
  socket = io({ auth: { token } });
  socket.on('connect', () => {
    loadConvs(); if (cur) loadMessages();
    if (call) socket.emit('call:join', { convId: call.convId }, () => {});
    else socket.emit('call:pending', d => d && onIncoming(d));
  });
  socket.on('connect_error', e => { if (e.message === 'auth') logout(); });
  socket.on('conv:new', () => loadConvs());
  socket.on('conv:changed', () => loadConvs());
  socket.on('message:new', onMessage); bindExtra(socket);
  socket.on('call:incoming', onIncoming);
  socket.on('call:ended', ({ convId }) => { if (incData && incData.convId === convId) hideIncoming(); });
  socket.on('call:signal', onSignal);
  socket.on('call:peer-left', ({ convId, userId }) => { if (call && call.convId === convId) removePeer(userId); });
  socket.on('call:declined', ({ convId }) => { const c = convs.find(x => x.id === convId); if (call && call.convId === convId && c && c.kind === 'dm') { toast('تم رفض المكالمة'); hangUp(); } });
}

/* ---------- قائمة المحادثات ---------- */
async function loadConvs() {
  try { convs = await api('/api/conversations'); } catch (e) { return; }
  try { localStorage.setItem('cache', JSON.stringify({ me, convs })); } catch (e) {}
  renderConvs();
  if (cur) { const c = convs.find(x => x.id === cur.id); if (c) { cur = c; $('chName').textContent = c.name; $('chAv').textContent = initial(c.name); delete $('chAv').dataset.c; }
    else { if (call && call.convId === cur.id) hangUp(); closeModal(); $('btnBack').click(); } }
}
function renderConvs() {
  const box = $('convs'); box.textContent = '';
  $('emptyList').hidden = convs.length > 0;
  convs.forEach(c => {
    const row = el('div', 'conv' + (cur && cur.id === c.id ? ' sel' : ''));
    row.append(avatar(c));
    const m = el('div', 'm'), n = el('div', 'n');
    n.append(el('b', '', (c.kind === 'group' ? '👥 ' : '') + c.name));
    if (c.last) n.append(el('span', 't', hm(c.last.created_at)));
    const l = el('div', 'l', lastText(c.last));
    if (cur && cur.id === c.id && c.last) localStorage.setItem('r' + c.id, c.last.created_at);
    const fresh = c.last && c.last.sender_id !== me.id && c.last.created_at > (localStorage.getItem('r' + c.id) || '');
    if (unread[c.id] || fresh) l.append(el('span', 'badge', unread[c.id] || '●'));
    m.append(n, l); row.append(m); row.onclick = () => openConv(c.id); box.append(row);
  });
}

/* ---------- المحادثة ---------- */
async function openConv(id) {
  const c = convs.find(x => x.id === id); if (!c) return;
  cur = c; unread[id] = 0; renderConvs();
  $('noChat').hidden = true; $('chatBox').hidden = false; $('app').classList.add('in-chat');
  $('chName').textContent = c.name; $('chAv').textContent = initial(c.name);
  await loadMessages();
}
$('btnBack').onclick = () => { $('app').classList.remove('in-chat'); cur = null; $('chatBox').hidden = true; $('noChat').hidden = false; renderConvs(); };
const history_ = new Map();
let shown = null;
function cached(id) {
  if (history_.has(id)) return history_.get(id);
  try { return JSON.parse(localStorage.getItem('m:' + id)); } catch (e) { return null; }
}
function draw(id, list) {
  $('msgs').textContent = ''; seen = new Set();
  list.forEach(addMsg); scrollDown(); if (list.length === 60) olderButton(id, list[0].created_at);
}
async function loadMessages() {
  const id = cur.id, old = cached(id);
  if (shown !== id) {
    // امسح المحادثة السابقة فورًا حتى لا تظهر عند شخص آخر
    shown = id; replyTo = ''; $('msgs').textContent = ''; seen = new Set();
    if (old) draw(id, old); else $('msgs').append(el('div', 'mem', 'جارٍ التحميل…'));
  }
  try {
    const list = await api('/api/conversations/' + id + '/messages');
    if (!cur || cur.id !== id) return;
    history_.set(id, list);
    try { localStorage.setItem('m:' + id, JSON.stringify(list.slice(-30).filter(m => !String(m.body).startsWith('🔒1:')))); } catch (e) {}
    draw(id, list); markSeen();
  } catch (e) { if (cur && cur.id === id) toast(e.message); }
}
function olderButton(id, before) {
  const btn = el('button', 'opt', 'رسائل أقدم');
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      const list = await api('/api/conversations/' + id + '/messages?before=' + encodeURIComponent(before));
      if (!cur || cur.id !== id) return;
      const box = $('msgs'), height = box.scrollHeight, top = box.scrollTop, count = box.children.length;
      btn.remove(); list.forEach(addMsg);
      box.prepend(...[...box.children].slice(count - 1));
      if (list.length === 60) olderButton(id, list[0].created_at);
      box.scrollTop = top + box.scrollHeight - height;
    } catch (e) { btn.disabled = false; toast(e.message); }
  };
  $('msgs').prepend(btn);
}
function scrollDown() { const m = $('msgs'); m.scrollTop = m.scrollHeight; }
function addMsg(m) {
  if (seen.has(m.id)) return; seen.add(m.id);
  const mine = m.sender_id === me.id;
  const b = el('div', 'msg' + (mine ? ' me' : ''));
  if (!mine && cur && cur.kind === 'group') b.append(el('div', 'who', nameOf(m.sender_id)));
  if (m.kind === 'text') b.append(el('div', '', m.body));
  else if (m.kind === 'audio') { const a = el('audio'); a.controls = true; a.preload = 'metadata'; a.src = m.media_url; b.append(a); }
  else if (m.kind === 'image') { const i = el('img'); i.src = m.media_url; i.loading = 'lazy'; i.onclick = () => window.open(m.media_url, '_blank'); b.append(i); }
  else if (m.kind === 'video') { const v = el('video'); v.controls = true; v.playsInline = true; v.preload = 'metadata'; v.src = m.media_url + '#t=0.1'; b.append(v); }
  else { const a = el('a', '', '📎 ' + (m.body || 'ملف')); a.href = m.media_url; a.target = '_blank'; a.rel = 'noopener'; b.append(a); }
  b.append(el('div', 'tm', hm(m.created_at)));
  if (m.body && m.body.includes('@' + me.name)) b.style.outline = '2px solid #d4af5a';
  b.onclick = e => { if (!e.target.closest('a,audio,video,img')) msgMenu(m); };
  if (m.body === 'sticker' && m.kind === 'image') {
    b.classList.add('sticker');
    b.querySelector('img').onclick = () => openModal(() => {
      option('⭐ حفظ في ملصقاتي', () => { keep(m.media_url); closeModal(); toast('حُفظ'); });
      option('خيارات الرسالة', () => msgMenu({ ...m }));
    });
  }
  decorate(m, b);
  b.dataset.id = m.id; b.dataset.at = m.created_at;
  $('msgs').append(b);
}
function onMessage(m) {
  if (cur && cur.id === m.conv_id) {
    const near = $('msgs').scrollHeight - $('msgs').scrollTop - $('msgs').clientHeight < 200;
    addMsg(m); if (near || m.sender_id === me.id) scrollDown(); if (m.sender_id !== me.id) markSeen(); else loadState();
  } else if (m.sender_id !== me.id) unread[m.conv_id] = (unread[m.conv_id] || 0) + 1;
  const c = convs.find(x => x.id === m.conv_id);
  if (c) { c.last = m; convs.sort((a, b) => new Date((b.last || b).created_at) - new Date((a.last || a).created_at)); renderConvs(); } else loadConvs();
}
function send(p) { return new Promise(res => socket.timeout(15000).emit('message:send', { convId: cur && cur.id, ...p }, (err, r) => { if (err || !r || !r.ok) toast('تعذّر الإرسال'); res(r); })); }

/* الكتابة */
const txt = $('txt');
function syncBtns() { const has = txt.value.trim().length > 0; $('btnSend').hidden = !has; $('btnMic').hidden = has; }
txt.addEventListener('input', () => { txt.style.height = 'auto'; txt.style.height = Math.min(txt.scrollHeight, 120) + 'px'; syncBtns(); });
async function sendText() { const t = txt.value.trim(); if (!t) return; txt.value = ''; txt.style.height = 'auto'; syncBtns(); const q = replyTo; replyTo = ''; txt.placeholder = 'رسالة…';
  const r = await send({ kind: 'text', body: q + t }); if ((!r || !r.ok) && !txt.value) { txt.value = t; syncBtns(); } }
$('btnSend').onclick = sendText;
txt.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && window.innerWidth > 820) { e.preventDefault(); sendText(); } });

/* رفع الملفات */
async function upload(blob) {
  if (blob.size > 30 * 1024 * 1024) { toast('الملف أكبر من 30 ميغابايت'); return null; }
  const r = await fetch('/api/upload', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': blob.type || 'application/octet-stream' }, body: blob });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { toast(j.error || 'تعذّر الرفع'); return null; }
  return j.url;
}
$('btnAttach').onclick = () => $('fileIn').click();
$('fileIn').onchange = async e => {
  let f = e.target.files[0]; e.target.value = ''; if (!f || !confirm('إرسال «' + f.name + '»؟')) return;
  const name = f.name; f = await shrink(f);
  toast('جارٍ الرفع…', 60000);
  const url = await upload(f); $('toast').hidden = true; if (!url) return;
  const kind = f.type.startsWith('image/') ? 'image' : f.type.startsWith('video/') ? 'video' : f.type.startsWith('audio/') ? 'audio' : 'file';
  await send({ kind, body: kind === 'file' ? name : null, mediaUrl: url });
};

/* التسجيل الصوتي */
let rec = null, chunks = [], recStream = null, recStart = 0, recTick = null;
$('btnMic').onclick = async () => {
  try { recStream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch (e) { return toast('اسمح للمتصفح باستخدام المايك'); }
  const mt = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
  rec = new MediaRecorder(recStream, mt ? { mimeType: mt } : {}); chunks = [];
  rec.ondataavailable = e => e.data.size && chunks.push(e.data);
  rec.start(); recStart = Date.now();
  $('composer').hidden = true; $('recBar').hidden = false;
  recTick = setInterval(() => { const s = Math.floor((Date.now() - recStart) / 1000); $('recTime').textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }, 300);
};
function endRec(sendIt) {
  if (!rec) return; clearInterval(recTick);
  const dur = Math.round((Date.now() - recStart) / 1000), r = rec; rec = null;
  r.onstop = async () => {
    recStream.getTracks().forEach(t => t.stop());
    if (!sendIt || !chunks.length || dur < 1) return;
    toast('جارٍ إرسال التسجيل…', 60000);
    const url = await upload(new Blob(chunks, { type: r.mimeType || 'audio/webm' })); $('toast').hidden = true;
    if (url) send({ kind: 'audio', mediaUrl: url, duration: dur });
  };
  r.stop(); $('recBar').hidden = true; $('composer').hidden = false; $('recTime').textContent = '0:00';
}
$('recCancel').onclick = () => endRec(false); $('recSend').onclick = () => endRec(true);

/* ---------- نوافذ: جديد / معلومات ---------- */
$('btnNew').onclick = () => openModal(b => {
  b.append(el('h3', '', 'جديد'));
  const a = el('button', 'opt', '✉️ محادثة جديدة بالإيميل'), g = el('button', 'opt', '👥 إنشاء مجموعة');
  a.onclick = newChatModal; g.onclick = newGroupModal; b.append(a, g);
});
function newChatModal() {
  openModal(b => {
    b.append(el('h3', '', 'محادثة جديدة'));
    const i = el('input'); i.type = 'email'; i.placeholder = 'اكتب إيميل الشخص كاملًا'; i.dir = 'ltr';
    const go = el('button', 'primary', 'بحث'), out = el('div');
    go.onclick = async () => {
      out.textContent = '';
      try {
        const r = await api('/api/users/search?email=' + encodeURIComponent(i.value.trim()));
        if (!r.length) return out.append(el('p', 'hint', 'لا يوجد حساب بهذا البريد'));
        r.forEach(u => {
          const row = el('button', 'res'); row.append(el('span', 'av', initial(u.name)), el('b', '', u.name));
          row.onclick = async () => { const c = await api('/api/conversations/dm', { method: 'POST', body: JSON.stringify({ userId: u.id }) }); await loadConvs(); closeModal(); openConv(c.id); };
          out.append(row);
        });
      } catch (e) { toast(e.message); }
    };
    b.append(i, go, out);
  });
}
function newGroupModal() {
  openModal(b => {
    b.append(el('h3', '', 'مجموعة جديدة'));
    const n = el('input'); n.placeholder = 'اسم المجموعة';
    const t = el('textarea'); t.rows = 4; t.placeholder = 'إيميلات الأعضاء (واحد في كل سطر)'; t.dir = 'ltr';
    const go = el('button', 'primary', 'إنشاء');
    go.onclick = async () => {
      try {
        const emails = t.value.split(/[\s,;،]+/).filter(Boolean);
        const r = await api('/api/conversations/group', { method: 'POST', body: JSON.stringify({ name: n.value, emails }) });
        await loadConvs(); closeModal(); openConv(r.id);
        if (r.notFound.length) toast('لا حساب لهؤلاء: ' + r.notFound.join('، '), 6000);
      } catch (e) { toast(e.message); }
    };
    b.append(n, t, go);
  });
}
$('chatTitle').onclick = () => {
  if (!cur) return;
  const c = cur, base = '/api/conversations/' + c.id, group = c.kind === 'group', boss = group && c.admin === me.id;
  const act = async (path, method, body) => {
    try { await api(base + path, { method, body: body && JSON.stringify(body) }); closeModal(); await loadConvs(); }
    catch (e) { toast(e.message); }
  };
  const button = (box, label, fn) => { const x = el('button', 'opt', label); x.onclick = fn; box.append(x); };
  openModal(b => {
    b.append(el('h3', '', c.name));
    c.members.forEach(m => {
      b.append(el('div', 'mem', m.name + (m.id === me.id ? ' (أنت)' : '') + (group && m.id === c.admin ? ' ⭐ المشرف' : '')));
      if (!boss || m.id === me.id) return;
      button(b, 'إزالة ' + m.name, () => confirm('إزالة ' + m.name + '؟') && act('/members/' + m.id, 'DELETE'));
      button(b, 'تعيين ' + m.name + ' مشرفًا', () => confirm('ستنقل الإشراف إليه. متأكد؟') && act('/admin', 'POST', { userId: m.id }));
    });
    if (!group) return;
    if (boss) {
      const n = el('input'); n.value = c.name; b.append(n); button(b, 'حفظ الاسم', () => act('', 'PATCH', { name: n.value }));
      const i = el('input'); i.type = 'email'; i.placeholder = 'إيميل عضو جديد'; i.dir = 'ltr'; b.append(i);
      button(b, 'إضافة عضو', () => act('/members', 'POST', { email: i.value }));
    }
    button(b, 'مغادرة المجموعة', () => confirm('مغادرة المجموعة؟') && act('/members/' + me.id, 'DELETE'));
  });
};

/* ---------- المكالمات ---------- */
const tone = new Audio('/ringtone.mp3'); tone.loop = true;
function ring(on) {
  clearInterval(ringTimer); tone.pause(); if (navigator.vibrate) navigator.vibrate(0); if (!on) return;
  const beep = () => { try { ring.ctx = ring.ctx || new (window.AudioContext || window.webkitAudioContext)(); ring.ctx.resume(); const o = ring.ctx.createOscillator(), g = ring.ctx.createGain(); o.frequency.value = 520; g.gain.value = .15; o.connect(g); g.connect(ring.ctx.destination); o.start(); o.stop(ring.ctx.currentTime + .4); } catch (e) {} };
  const buzz = () => { if (incData && navigator.vibrate) navigator.vibrate([300, 150, 300]); };
  buzz(); tone.currentTime = 0;
  const mine = ringTimer = setInterval(buzz, 1800);
  tone.play().catch(() => { if (ringTimer !== mine) return; clearInterval(mine); ringTimer = setInterval(() => { beep(); buzz(); }, 1800); beep(); });
}
// المتصفح لا يشغّل الصوت قبل أول لمسة
document.addEventListener('click', () => { tone.muted = true; tone.play().then(() => { if (!incData && !ring.out) tone.pause(); tone.muted = false; }).catch(() => { tone.muted = false; }); }, { once: true, capture: true });
function hideIncoming() { $('incoming').hidden = true; ring(false); clearTimeout(hideIncoming.t); incData = null; }
function onIncoming(d) {
  if (call || incData) return;
  incData = d; $('incName').textContent = d.convName; $('incAv').textContent = initial(d.convName);
  $('incType').textContent = d.video ? 'مكالمة فيديو واردة' : 'مكالمة صوتية واردة';
  $('incoming').hidden = false; ring(true);
  hideIncoming.t = setTimeout(hideIncoming, 45000);
}
$('incNo').onclick = () => { socket.emit('call:decline', { convId: incData.convId }); hideIncoming(); };
$('incYes').onclick = async () => { const d = incData; hideIncoming(); await openConv(d.convId); joinCall(d.convId, d.video); };

$('btnVoice').onclick = () => startCall(false); $('btnVideo').onclick = () => startCall(true);
async function startCall(video) { if (call || !cur) return; const ok = await joinCall(cur.id, video); if (ok) socket.emit('call:start', { convId: cur.id, video }); }
async function joinCall(convId, video) {
  if (call) return false;
  let local;
  const ask = v => navigator.mediaDevices.getUserMedia({ audio: true, video: v ? { facingMode: 'user' } : false });
  try {
    try { local = await ask(video); }
    catch (e) { if (!video) throw e; local = await ask(false); video = false; toast('تعذّر تشغيل الكاميرا (' + e.name + ')، المكالمة صوتية', 9000); }
  } catch (e) {
    const why = { NotAllowedError: 'الإذن مرفوض، اسمح بالمايك من إعدادات الموقع', NotReadableError: 'المايك مشغول بتطبيق آخر، أعد تشغيل الهاتف', NotFoundError: 'لم يُعثر على مايك' }[e.name] || 'تعذّر تشغيل المايك';
    toast(why + ' (' + e.name + ')', 10000); return false;
  }
  call = { convId, video, local, peers: new Map(), pend: new Map() };
  $('tiles').textContent = ''; $('callView').hidden = false;
  $('cCam').hidden = !video; $('cMute').classList.remove('off'); $('cCam').classList.remove('off');
  addTile('me', me.name + ' (أنت)', local, true);
  socket.emit('call:join', { convId }, async res => { for (const uid of (res && res.peers) || []) await makePeer(uid, true); });
  return true;
}
async function makePeer(uid, init) {
  const pc = new RTCPeerConnection({ iceServers: ICE });
  const p = { pc, queue: [], remote: false };
  p.queue = call.pend.get(uid) || []; call.pend.delete(uid); call.peers.set(uid, p);
  call.local.getTracks().forEach(t => pc.addTrack(t, call.local));
  pc.onicecandidate = e => e.candidate && socket.emit('call:signal', { convId: call.convId, to: uid, data: { ice: e.candidate } });
  pc.ontrack = e => addTile(uid, nameOf(uid), e.streams[0], false);
  pc.onconnectionstatechange = () => {
    clearTimeout(p.drop); clearTimeout(p.fix);
    if (pc.connectionState === 'connected') return;
    if (!['disconnected', 'failed'].includes(pc.connectionState)) return;
    toast('الشبكة ضعيفة، جارٍ إعادة الاتصال…', 4000);
    if (init) p.fix = setTimeout(async () => {
      if (!call || call.peers.get(uid) !== p || pc.connectionState === 'connected') return;
      try { const o = await pc.createOffer({ iceRestart: true }); await pc.setLocalDescription(o); socket.emit('call:signal', { convId: call.convId, to: uid, data: { sdp: pc.localDescription } }); } catch (e) {}
    }, 2000);
    p.drop = setTimeout(() => { if (call && call.peers.get(uid) === p && pc.connectionState !== 'connected') removePeer(uid); }, 60000);
  };
  if (init) { const o = await pc.createOffer(); await pc.setLocalDescription(o); socket.emit('call:signal', { convId: call.convId, to: uid, data: { sdp: pc.localDescription } }); }
  return p;
}
async function onSignal({ convId, from, data }) {
  if (!call || call.convId !== convId) return;
  try {
    let p = call.peers.get(from);
    if (data.sdp) {
      if (!p) p = await makePeer(from, false);
      await p.pc.setRemoteDescription(data.sdp); p.remote = true;
      for (const c of p.queue) await p.pc.addIceCandidate(c); p.queue = [];
      if (data.sdp.type === 'offer') { const a = await p.pc.createAnswer(); await p.pc.setLocalDescription(a); socket.emit('call:signal', { convId, to: from, data: { sdp: p.pc.localDescription } }); }
    } else if (data.ice) {
      if (!p) { if (!call.pend.has(from)) call.pend.set(from, []); call.pend.get(from).push(data.ice); }
      else if (p.remote) await p.pc.addIceCandidate(data.ice); else p.queue.push(data.ice);
    }
  } catch (e) { console.error(e); }
}
function addTile(id, label, stream, mine) {
  let t = document.getElementById('tile-' + id);
  if (!t) { t = el('div', 'tile' + (mine ? ' mine' : '')); t.id = 'tile-' + id; t.append(el('span', 'av big', initial(label)), el('video'), el('span', 'lb', label)); $('tiles').append(t); }
  const v = t.querySelector('video'); v.autoplay = true; v.playsInline = true; v.muted = mine; v.srcObject = stream;
  const hasVideo = stream.getVideoTracks().length > 0; v.style.display = hasVideo ? '' : 'none';
  v.play().catch(() => {});
}
function removePeer(uid) {
  const p = call.peers.get(uid); if (p) { p.pc.close(); call.peers.delete(uid); }
  const t = document.getElementById('tile-' + uid); if (t) t.remove();
  const c = convs.find(x => x.id === call.convId);
  if (!call.peers.size && c && c.kind === 'dm') { toast('انتهت المكالمة'); hangUp(); }
}
function hangUp() {
  if (!call) return;
  socket.emit('call:leave', { convId: call.convId }); socket.emit('call:end', { convId: call.convId });
  closeCall();
}
function closeCall() {
  if (!call) return;
  call.peers.forEach(p => p.pc.close()); call.local.getTracks().forEach(t => t.stop());
  call = null; $('callView').hidden = true; $('tiles').textContent = '';
}
$('cEnd').onclick = hangUp;
$('cMute').onclick = () => { const t = call.local.getAudioTracks()[0]; t.enabled = !t.enabled; $('cMute').classList.toggle('off', !t.enabled); };
$('cCam').onclick = () => { const t = call.local.getVideoTracks()[0]; if (!t) return; t.enabled = !t.enabled; $('cCam').classList.toggle('off', !t.enabled); };

/* ---------- إضافات ---------- */
let replyTo = '', typedAt = 0;
function option(label, fn, box = $('modalBox')) { const x = el('button', 'opt', label); x.onclick = fn; box.append(x); return x; }
const attempt = async fn => { try { await fn(); } catch (e) { toast(e.message); } };
function avatar(c) {
  const a = el('span', 'av', initial(c.name));
  if (c.photo) { const i = el('img', 'ph'); i.onerror = () => i.remove(); i.src = c.photo + '?v=' + Math.floor(Date.now() / 60000); a.append(i); }
  return a;
}
function msgMenu(m) {
  openModal(() => {
    if (m.body) {
      option('↩️ رد', () => { replyTo = '↩️ ' + nameOf(m.sender_id) + ': ' + m.body.split('\n').pop().slice(0, 60) + '\n'; txt.placeholder = 'ردّك على ' + nameOf(m.sender_id); closeModal(); txt.focus(); });
      option('📋 نسخ', () => { navigator.clipboard.writeText(m.body); closeModal(); });
    }
    option('➡️ إعادة توجيه', () => openModal(() => convs.forEach(c => option(c.name, async () => {
      closeModal(); const r = await send({ convId: c.id, kind: m.kind, body: m.body, mediaUrl: m.media_url, duration: m.duration }); if (r && r.ok) toast('تم الإرسال');
    }))));
    if (m.sender_id !== me.id) return;
    if (m.kind === 'text') option('✏️ تعديل', () => { const body = prompt('تعديل الرسالة', m.body); if (body) attempt(async () => { await api('/api/messages/' + m.id, { method: 'PATCH', body: JSON.stringify({ body }) }); closeModal(); }); });
    option('🗑️ حذف للجميع', () => confirm('حذف الرسالة؟') && attempt(async () => { await api('/api/messages/' + m.id, { method: 'DELETE' }); closeModal(); }));
  });
}
function bindExtra(s) {
  s.on('call:over', ({ convId }) => {
    if (incData && incData.convId === convId) hideIncoming();
    if (call && call.convId === convId) { toast('انتهت المكالمة'); closeCall(); }
  });
  s.on('state', ({ convId }) => { if (cur && cur.id === convId) loadState(); });
  s.on('message:changed', m => { if (cur && cur.id === m.conv_id) loadMessages(); loadConvs(); });
  s.on('typing', ({ convId, name }) => {
    if (!cur || cur.id !== convId) return;
    $('chName').textContent = name + ' يكتب…';
    clearTimeout(bindExtra.t); bindExtra.t = setTimeout(() => cur && ($('chName').textContent = cur.name), 2500);
  });
}
txt.addEventListener('input', () => { if (cur && socket && Date.now() - typedAt > 1500) { typedAt = Date.now(); socket.emit('typing', { convId: cur.id }); } });
setInterval(() => {
  if (!cur || !socket || cur.kind !== 'dm') return;
  const c = cur, other = c.members.find(m => m.id !== me.id);
  if (other) socket.emit('online', { id: other.id }, on => { if (cur && cur.id === c.id && !$('chName').textContent.includes('يكتب')) $('chName').textContent = c.name + (on ? ' 🟢' : ''); });
}, 5000);

const find = el('input'); find.placeholder = 'بحث في المحادثات'; $('convs').before(find);
find.oninput = () => [...$('convs').children].forEach(r => r.hidden = !r.textContent.includes(find.value.trim()));

const groupInfo = $('chatTitle').onclick;
$('chatTitle').onclick = () => {
  if (!cur) return;
  groupInfo();
  const c = cur, base = '/api/conversations/' + c.id;
  option('🔎 بحث في الرسائل', () => {
    const q = prompt('ابحث عن'); if (!q) return;
    attempt(async () => {
      const list = await api(base + '/messages?q=' + encodeURIComponent(q));
      openModal(b => { b.append(el('h3', '', list.length ? 'النتائج' : 'لا توجد نتائج')); list.forEach(m => b.append(el('div', 'mem', nameOf(m.sender_id) + ': ' + m.body))); });
    });
  });
  if (c.kind !== 'group') return;
  option('@ إشارة إلى عضو', () => openModal(() => c.members.filter(m => m.id !== me.id).forEach(m => option(m.name, () => { txt.value += '@' + m.name + ' '; syncBtns(); closeModal(); txt.focus(); }))));
  if (c.admin !== me.id) return;
  option('🔗 رابط دعوة (7 أيام)', () => attempt(async () => {
    const { token: t } = await api(base + '/invite', { method: 'POST' });
    const link = location.origin + '/?join=' + t;
    openModal(b => { const i = el('input'); i.value = link; i.readOnly = true; i.dir = 'ltr'; b.append(i); option('نسخ الرابط', () => { navigator.clipboard.writeText(link); toast('نُسخ'); }); });
  }));
  const pick = el('input'); pick.type = 'file'; pick.accept = 'image/*';
  pick.onchange = () => attempt(async () => {
    const f = await shrink(pick.files[0]);
    await api(base + '/photo', { method: 'POST', headers: { 'Content-Type': f.type }, body: f }); closeModal(); toast('تغيّرت الصورة');
  });
  $('modalBox').append(el('div', 'mem', 'صورة المجموعة'), pick);
};

document.querySelector('#listView .me').onclick = () => openModal(b => {
  const input = (hint, type) => { const i = el('input'); i.placeholder = hint; i.type = type; b.append(i); return i; };
  b.append(el('h3', '', 'حسابي'));
  const n = input('الاسم', 'text'), old = input('كلمة السر الحالية', 'password'), pw = input('كلمة سر جديدة (اختياري)', 'password');
  n.value = me.name;
  option('حفظ', () => attempt(async () => {
    await api('/api/me', { method: 'PATCH', body: JSON.stringify({ name: n.value, old: old.value, password: pw.value }) });
    me.name = n.value.trim() || me.name; $('meName').textContent = me.name; $('meAv').textContent = initial(me.name); closeModal(); toast('حُفظ');
  }));
});

async function shrink(f) {
  if (!/^image\/(jpeg|png|webp)$/.test(f.type) || f.size < 250000) return f;
  try {
    const img = await createImageBitmap(f), k = Math.min(1, 1280 / Math.max(img.width, img.height)), cv = el('canvas');
    cv.width = img.width * k; cv.height = img.height * k; cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
    return await new Promise(res => cv.toBlob(x => res(x || f), 'image/jpeg', .8));
  } catch (e) { return f; }
}

const flip = el('button', '', '🔄'); $('cEnd').before(flip);
let facing = 'user';
flip.onclick = () => attempt(async () => {
  if (!call || !call.video) return;
  facing = facing === 'user' ? 'environment' : 'user';
  call.local.getVideoTracks().forEach(t => { t.stop(); call.local.removeTrack(t); });
  const t = (await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing } })).getVideoTracks()[0];
  call.local.addTrack(t);
  call.peers.forEach(p => { const s = p.pc.getSenders().find(x => x.track && x.track.kind === 'video'); if (s) s.replaceTrack(t); });
  addTile('me', me.name + ' (أنت)', call.local, true);
});

const invite = new URLSearchParams(location.search).get('join');
if (invite) { localStorage.setItem('join', invite); history.replaceState(null, '', '/'); }
setInterval(() => {
  const t = localStorage.getItem('join'); if (!t || !me || !token) return;
  localStorage.removeItem('join');
  attempt(async () => { const r = await api('/api/join', { method: 'POST', body: JSON.stringify({ token: t }) }); await loadConvs(); openConv(r.id); });
}, 1500);

let state = { reactions: {}, seen: {} };
const post = (path, body, method = 'POST') => api(path, { method, body: JSON.stringify(body || {}) });
function markSeen() { if (cur && !document.hidden) post('/api/conversations/' + cur.id + '/seen').catch(() => {}); loadState(); }
document.addEventListener('visibilitychange', () => { if (!document.hidden && cur) markSeen(); });
const joinBtn = el('button', 'primary', '📞 انضم إلى المكالمة الجارية'); joinBtn.hidden = true; $('msgs').before(joinBtn);
joinBtn.onclick = () => { joinBtn.hidden = true; joinCall(cur.id, confirm('تشغيل الكاميرا؟')); };
async function loadState() {
  const c = cur; if (!c) return;
  try { const s = await api('/api/conversations/' + c.id + '/state'); if (cur !== c && (!cur || cur.id !== c.id)) return; state = s; } catch (e) { return; }
  joinBtn.hidden = !state.call || !!call;
  paintCards();
  const others = c.members.filter(m => m.id !== me.id);
  $('msgs').querySelectorAll('.msg').forEach(b => {
    b.querySelectorAll('.rx').forEach(x => x.remove());
    const r = Object.values(state.reactions[b.dataset.id] || {}).join('');
    if (r) b.append(el('div', 'rx', r));
    if (b.classList.contains('me')) {
      const read = others.length && others.every(m => state.seen[m.id] >= b.dataset.at);
      b.querySelector('.tm').append(el('span', 'rx', read ? ' ✓✓' : ' ✓'));
    }
  });
}
const baseMenu = msgMenu;
msgMenu = m => {
  baseMenu(m);
  const row = el('div');
  ['❤️', '👍', '😂', '😮', '😢', '🤲'].forEach(emoji => option(emoji, () => attempt(async () => { await post('/api/conversations/' + m.conv_id + '/react', { msg: m.id, emoji }); closeModal(); }), row));
  row.style.display = 'flex'; $('modalBox').prepend(row);
};
const baseInfo = $('chatTitle').onclick;
$('chatTitle').onclick = () => {
  if (!cur) return;
  baseInfo();
  const c = cur, run = (path, body) => attempt(async () => { await post(path, body); closeModal(); toast('تم'); loadState(); });
  option(state.muted ? '🔔 إلغاء الكتم' : '🔕 كتم الإشعارات', () => run('/api/conversations/' + c.id + '/mute', { on: !state.muted }));
  const other = c.kind === 'dm' && c.members.find(m => m.id !== me.id);
  if (!other) return;
  option('⛔ حظر', () => confirm('حظر ' + other.name + '؟') && run('/api/block', { userId: other.id, on: true }));
  option('إلغاء الحظر', () => run('/api/block', { userId: other.id }));
  option('🚩 إبلاغ', () => { const reason = prompt('سبب الإبلاغ'); if (reason) run('/api/report', { userId: other.id, reason }); });
};
const baseAccount = document.querySelector('#listView .me').onclick;
document.querySelector('#listView .me').onclick = () => {
  baseAccount();
  option('🔔 تفعيل الإشعارات', () => attempt(async () => {
    if (!('PushManager' in window) || await Notification.requestPermission() !== 'granted') throw new Error('الإشعارات غير مسموحة على هذا الجهاز');
    const { key } = await api('/api/push'); if (!key) throw new Error('نفّذ ملف setup.sql ثم أعد تشغيل الخادم');
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await post('/api/push', { sub }); closeModal(); toast('تم تفعيل الإشعارات');
  }));
  option('الخروج من كل الأجهزة', () => confirm('متأكد؟') && attempt(async () => { await post('/api/logout-all'); closeModal(); logout(); }));
  option('حذف حسابي نهائيًا', () => { const password = prompt('اكتب كلمة السر لتأكيد حذف الحساب'); if (password) attempt(async () => { await post('/api/me', { password }, 'DELETE'); closeModal(); logout(); }); });
};
const baseLogout = logout;
logout = () => {
  if (window.caches) { caches.delete('athar'); caches.delete('athar-img'); }
  if ('serviceWorker' in navigator) navigator.serviceWorker.ready.then(r => r.pushManager && r.pushManager.getSubscription()).then(s => s && s.unsubscribe()).catch(() => {});
  baseLogout();
};

/* ---------- الحالات والملصقات و GIF ---------- */
function pickFile(accept, multiple) {
  return new Promise(res => { const i = el('input'); i.type = 'file'; i.accept = accept; i.multiple = !!multiple; i.onchange = () => res([...i.files]); i.click(); });
}
const media = (url, video) => { const m = el(video ? 'video' : 'img', 'view'); m.src = url; if (video) { m.controls = true; m.playsInline = true; } return m; };

async function addStatus(withFile) {
  let url = '', video = false;
  if (withFile) {
    let [f] = await pickFile('image/*,video/*'); if (!f) return;
    video = f.type.startsWith('video/'); f = await shrink(f);
    toast('جارٍ الرفع…', 60000); url = await upload(f); $('toast').hidden = true; if (!url) return;
  }
  const text = prompt(withFile ? 'تعليق (اختياري)' : 'اكتب حالتك');
  if (!url && !text) return;
  await post('/api/statuses', { text, url, video }); closeModal(); toast('نُشرت الحالة لمدة 24 ساعة');
}
function showStatus(s) {
  openModal(b => {
    b.append(el('h3', '', s.name + ' · ' + hm(s.at)));
    if (s.url) b.append(media(s.url, s.video));
    if (s.text) b.append(el('div', 'status-text', s.text));
    if (s.uid === me.id) option('🗑️ حذف الحالة', () => attempt(async () => { await api('/api/statuses/' + s.at, { method: 'DELETE' }); closeModal(); }));
    option('رجوع', statusList);
  });
}
function statusList() {
  attempt(async () => {
    const list = await api('/api/statuses');
    openModal(b => {
      b.append(el('h3', '', 'الحالات'));
      option('✍️ حالة نصية', () => attempt(() => addStatus(false)));
      option('📷 حالة صورة أو فيديو', () => attempt(() => addStatus(true)));
      list.forEach(s => option((s.uid === me.id ? 'حالتي' : s.name) + ' · ' + hm(s.at), () => showStatus(s)));
    });
  });
}
const statusBtn = el('button', '', '⭕'); statusBtn.title = 'الحالات'; statusBtn.onclick = statusList; $('btnNew').before(statusBtn);

const stickers = () => { try { return JSON.parse(localStorage.getItem('stickers')) || []; } catch (e) { return []; } };
const keep = url => localStorage.setItem('stickers', JSON.stringify([url, ...stickers().filter(x => x !== url)].slice(0, 60)));
const sendSticker = url => send({ kind: 'image', body: 'sticker', mediaUrl: url });

function caption(ctx, text, w, h) {
  if (!text) return;
  const size = Math.round(w / 9);
  ctx.font = 'bold ' + size + 'px sans-serif'; ctx.textAlign = 'center'; ctx.direction = 'rtl';
  ctx.lineWidth = size / 5; ctx.lineJoin = 'round'; ctx.strokeStyle = '#000'; ctx.fillStyle = '#fff';
  ctx.strokeText(text, w / 2, h - size / 2, w - 20); ctx.fillText(text, w / 2, h - size / 2, w - 20);
}
function cover(ctx, img, iw, ih, w, h) { const k = Math.max(w / iw, h / ih); ctx.drawImage(img, (w - iw * k) / 2, (h - ih * k) / 2, iw * k, ih * k); }

async function makeSticker() {
  const [f] = await pickFile('image/*'); if (!f) return;
  const img = await createImageBitmap(f), cv = el('canvas'); cv.width = cv.height = 512;
  const x = cv.getContext('2d'), round = confirm('ملصق دائري؟ (إلغاء = مربع)');
  x.save(); x.beginPath(); round ? x.arc(256, 256, 256, 0, 7) : x.rect(0, 0, 512, 512); x.clip(); cover(x, img, img.width, img.height, 512, 512); x.restore();
  caption(x, prompt('اكتب نصًا على الملصق (اختياري)'), 512, 512);
  const url = await upload(await new Promise(r => cv.toBlob(r, 'image/webp', .85))); if (!url) return;
  keep(url); closeModal(); await sendSticker(url);
}
async function makeGif(fromVideo) {
  const files = await pickFile(fromVideo ? 'video/*' : 'image/*', !fromVideo); if (!files.length) return;
  if (!fromVideo && files.length < 2) return toast('اختر صورتين على الأقل');
  const text = prompt('نص على الصورة المتحركة (اختياري)');
  toast('جارٍ صنع GIF…', 60000);
  const { GIFEncoder, quantize, applyPalette } = await import('https://cdn.jsdelivr.net/npm/gifenc@1.0.3/+esm');
  const gif = GIFEncoder(), cv = el('canvas'); cv.width = cv.height = 320;
  const x = cv.getContext('2d', { willReadFrequently: true });
  const frame = (src, w, h, delay) => {
    cover(x, src, w, h, 320, 320); caption(x, text, 320, 320);
    const data = x.getImageData(0, 0, 320, 320).data, palette = quantize(data, 256);
    gif.writeFrame(applyPalette(data, palette), 320, 320, { palette, delay });
  };
  if (fromVideo) {
    const v = el('video'); v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = URL.createObjectURL(files[0]);
    await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error('تعذّرت قراءة الفيديو')); });
    for (let t = .05; t < Math.min(v.duration, 3); t += .125) {
      await new Promise(res => { v.onseeked = res; v.currentTime = t; });
      frame(v, v.videoWidth, v.videoHeight, 125);
    }
    URL.revokeObjectURL(v.src);
  } else for (const f of files.slice(0, 20)) { const i = await createImageBitmap(f); frame(i, i.width, i.height, 500); }
  gif.finish();
  const url = await upload(new Blob([gif.bytes()], { type: 'image/gif' })); $('toast').hidden = true;
  if (url) { closeModal(); await send({ kind: 'image', mediaUrl: url }); }
}
const funBtn = el('button', '', '😀'); funBtn.title = 'ملصقات و GIF'; $('btnAttach').before(funBtn);
funBtn.onclick = () => openModal(b => {
  b.append(el('h3', '', 'ملصقات و GIF'));
  option('✂️ اصنع ملصقًا من صورة', () => attempt(makeSticker));
  option('🎞️ GIF من عدة صور', () => attempt(() => makeGif(false)));
  option('🎬 GIF من فيديو (أول 3 ثوانٍ)', () => attempt(() => makeGif(true)));
  const grid = el('div', 'stickers');
  stickers().forEach(url => { const i = el('img'); i.src = url; i.onclick = () => { closeModal(); sendSticker(url); }; grid.append(i); });
  b.append(grid);
});

const infoBeforeDelete = $('chatTitle').onclick;
$('chatTitle').onclick = () => {
  if (!cur) return;
  infoBeforeDelete();
  const c = cur, dm = c.kind === 'dm';
  if (!dm && c.admin !== me.id) return;
  option(dm ? '🗑️ حذف المحادثة من عندي' : '🗑️ حذف المجموعة للجميع', () => confirm(dm ? 'تُحذف من عندك فقط. متابعة؟' : 'تُحذف المجموعة ورسائلها عند الجميع ولا يمكن استرجاعها. متأكد؟') && attempt(async () => {
    await api('/api/conversations/' + c.id, { method: 'DELETE' }); closeModal(); await loadConvs();
  }));
};

if (navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia && !/Android|iPhone|iPad/i.test(navigator.userAgent)) {
  const share = el('button', '', '🖥️'); $('cEnd').before(share);
  share.onclick = () => attempt(async () => {
    if (!call || !call.video) return toast('مشاركة الشاشة تعمل في مكالمة الفيديو');
    const screen = (await navigator.mediaDevices.getDisplayMedia({ video: true })).getVideoTracks()[0];
    const swap = t => call && call.peers.forEach(p => { const s = p.pc.getSenders().find(x => x.track && x.track.kind === 'video'); if (s) s.replaceTrack(t); });
    swap(screen); screen.onended = () => call && swap(call.local.getVideoTracks()[0]);
  });
}

// رنين الانتظار عند المتصل
function stopOut() { if (!ring.out) return; clearTimeout(ring.out); ring.out = 0; ring(false); }
const baseStart = startCall, baseClose = closeCall, baseTile = addTile;
startCall = async video => {
  if (call || !cur) return;
  await baseStart(video);
  if (call && !call.peers.size) { ring(true); ring.out = setTimeout(stopOut, 45000); }
};
closeCall = () => { stopOut(); baseClose(); };
addTile = (id, label, stream, mine) => { if (!mine) stopOut(); baseTile(id, label, stream, mine); };

// رفع أسرع مع نسبة التقدم
const baseUpload = upload;
upload = async blob => {
  if (blob.size > 30 * 1024 * 1024) return baseUpload(blob);
  try {
    const type = blob.type || 'application/octet-stream';
    const j = await post('/api/upload-url', { type });
    await new Promise((res, rej) => {
      const x = new XMLHttpRequest(); x.open('PUT', j.put);
      x.setRequestHeader('Content-Type', type); x.setRequestHeader('Cache-Control', 'max-age=31536000');
      x.upload.onprogress = e => e.lengthComputable && toast('جارٍ الإرسال ' + Math.round(e.loaded / e.total * 100) + '%', 60000);
      x.onload = () => x.status < 300 ? res() : rej(new Error('upload')); x.onerror = rej; x.send(blob);
    });
    $('toast').hidden = true; return j.url;
  } catch (e) { return baseUpload(blob); }
};

// من شاهد الحالة، وتحميل مسبق للصور
const baseShow = showStatus;
showStatus = s => {
  baseShow(s);
  if (s.uid !== me.id) return post('/api/statuses/view', { uid: s.uid, at: s.at }).catch(() => {});
  const box = el('div', 'mem', '👁️ …'); $('modalBox').append(box);
  api('/api/statuses/' + s.at + '/views').then(v => box.textContent = '👁️ ' + v.length + (v.length ? ' · ' + v.join('، ') : '')).catch(() => box.remove());
};
statusBtn.addEventListener('click', () => api('/api/statuses').then(l => l.filter(s => s.url && !s.video).slice(0, 10).forEach(s => { new Image().src = s.url; })).catch(() => {}));

// صوت الرسالة الجديدة
function ding() {
  try {
    const c = ring.ctx = ring.ctx || new (window.AudioContext || window.webkitAudioContext)(); c.resume();
    [[880, 0], [1320, .12]].forEach(([f, t]) => {
      const o = c.createOscillator(), g = c.createGain(); o.frequency.value = f;
      g.gain.setValueAtTime(.2, c.currentTime + t); g.gain.exponentialRampToValueAtTime(.001, c.currentTime + t + .3);
      o.connect(g); g.connect(c.destination); o.start(c.currentTime + t); o.stop(c.currentTime + t + .3);
    });
  } catch (e) {}
}
const baseBind = bindExtra;
bindExtra = s => { baseBind(s); s.on('message:new', m => { if (me && m.sender_id !== me.id && !call) ding(); }); };

// زر الرجوع في الهاتف: لا يخرج من التطبيق إلى شاشة سوداء
const trap = () => { if (!history.state) history.pushState({ a: 1 }, ''); };
document.addEventListener('click', trap, true);
document.addEventListener('touchend', trap, true);
addEventListener('popstate', () => {
  if (headPanel) closeHead();
  else if (viewer) closeViewer();
  else if (!$('modal').hidden) closeModal();
  else if (call && !$('callView').hidden) minimize();
  else if (cur) $('btnBack').click();
  history.pushState({ a: 1 }, '');
});

// صورتي، رمز الاستعادة، آخر ظهور، الرد على الحالة، سجل المكالمات
const accountBefore = document.querySelector('#listView .me').onclick;
document.querySelector('#listView .me').onclick = () => {
  accountBefore();
  option('🖼️ تغيير صورتي', () => attempt(async () => {
    let [f] = await pickFile('image/*'); if (!f) return;
    f = await shrink(f);
    await api('/api/me/photo', { method: 'POST', headers: { 'Content-Type': f.type }, body: f }); closeModal(); toast('تغيّرت صورتك'); loadConvs();
  }));
  option('🔑 رمز استعادة كلمة السر', () => attempt(async () => {
    const { code } = await post('/api/recovery-code');
    prompt('انسخ الرمز واحفظه في مكان آمن، فلن يظهر مرة أخرى', code);
  }));
};
const forgot = el('button', 'opt', 'نسيت كلمة السر؟'); forgot.type = 'button'; $('auth').append(forgot);
forgot.onclick = () => {
  const email = prompt('بريدك'), code = email && prompt('رمز الاستعادة'), password = code && prompt('كلمة السر الجديدة');
  if (password) attempt(async () => { await post('/api/recover', { email, code, password }); toast('تغيّرت كلمة السر، سجّل الدخول'); });
};
const infoBeforeLast = $('chatTitle').onclick;
$('chatTitle').onclick = () => {
  if (!cur) return;
  infoBeforeLast();
  if (cur.kind !== 'dm') return;
  const box = el('div', 'mem', ''); $('modalBox').prepend(box);
  api('/api/conversations/' + cur.id + '/last').then(r => { if (r.at) box.textContent = 'آخر ظهور: ' + new Date(r.at).toLocaleString('ar'); }).catch(() => {});
};
const stateBefore = loadState;
loadState = async () => {
  const c = cur;
  if (c && c.photo && $('chAv').dataset.c !== String(c.id)) { $('chAv').dataset.c = c.id; $('chAv').textContent = ''; $('chAv').append(...avatar(c).childNodes); }
  await stateBefore();
};
const showBefore = showStatus;
showStatus = s => {
  showBefore(s);
  if (s.uid === me.id) return;
  option('↩️ رد على الحالة', () => {
    const c = convs.find(x => x.kind === 'dm' && x.members.some(m => m.id === s.uid));
    if (!c) return toast('ابدأ محادثة معه أولًا');
    const t = prompt('ردّك'); if (!t) return;
    send({ convId: c.id, kind: 'text', body: '↩️ على حالتك «' + (s.text || 'صورة أو فيديو').slice(0, 40) + '»\n' + t }); closeModal(); toast('أُرسل الرد');
  });
};
const logBtn = el('button', '', '📞'); logBtn.title = 'سجل المكالمات'; $('btnNew').before(logBtn);
logBtn.onclick = () => attempt(async () => {
  const list = await api('/api/calls');
  openModal(b => {
    b.append(el('h3', '', list.length ? 'سجل المكالمات' : 'لا توجد مكالمات بعد'));
    list.forEach(x => b.append(el('div', 'mem', (x.video ? '🎥 ' : '📞 ') + (x.from === me.id ? 'صادرة · ' : 'واردة · ') + x.chat + ' · ' + x.name + ' · ' + new Date(x.at).toLocaleString('ar'))));
  });
});

// تصغير المكالمة للتصفح أثناءها
const backToCall = el('button', '', '📞 أنت في مكالمة، اضغط للعودة'); backToCall.id = 'backToCall'; backToCall.hidden = true; document.body.append(backToCall);
function minimize() { $('callView').hidden = true; backToCall.hidden = false; }
backToCall.onclick = () => { backToCall.hidden = true; $('callView').hidden = false; };
const mini = el('button', '', '💬'); mini.title = 'تصغير المكالمة'; mini.onclick = minimize; $('cEnd').before(mini);
const closeBeforeMini = closeCall;
closeCall = () => { backToCall.hidden = true; closeBeforeMini(); };

const sendReady = send, callReady = startCall, logoutReady = logout;
send = p => socket ? sendReady(p) : (toast('جارٍ الاتصال… أعد المحاولة بعد لحظات'), Promise.resolve(null));
startCall = video => socket ? callReady(video) : toast('جارٍ الاتصال…');
logout = () => { localStorage.removeItem('cache'); logoutReady(); };

// عرض الصور الشخصية بحجم كبير
let mediaBase = '';
async function myPhoto() {
  if (!mediaBase) mediaBase = (await api('/api/health')).supabaseUrl + '/storage/v1/object/public/media/';
  return mediaBase + 'avatars/' + me.id;
}
async function paintMine() {
  if (!me) return;
  try {
    const i = el('img'); i.onload = () => { $('meAv').textContent = ''; $('meAv').append(i); }; i.src = await myPhoto() + '?v=' + Date.now();
  } catch (e) {}
}
function viewPhoto(url, title, mine) {
  openModal(b => {
    b.append(el('h3', '', title));
    const i = el('img', 'view'); i.onerror = () => i.replaceWith(el('div', 'mem', 'لا توجد صورة بعد'));
    i.src = url + '?v=' + Date.now(); b.append(i);
    if (mine) option('🖼️ تغيير الصورة', () => attempt(async () => {
      let [f] = await pickFile('image/*'); if (!f) return;
      f = await shrink(f);
      await api('/api/me/photo', { method: 'POST', headers: { 'Content-Type': f.type }, body: f });
      toast('تغيّرت صورتك'); paintMine(); viewPhoto(url, title, true);
    }));
    option('إغلاق', closeModal);
  });
}
$('meAv').addEventListener('click', e => { e.stopPropagation(); attempt(async () => viewPhoto(await myPhoto(), 'صورتي', true)); });
$('chAv').addEventListener('click', e => { if (!cur || !cur.photo) return; e.stopPropagation(); viewPhoto(cur.photo, cur.name); });
setTimeout(paintMine, 2000);
const nameSaved = document.querySelector('#listView .me').onclick;
document.querySelector('#listView .me').onclick = () => {
  nameSaved();
  option('👁️ عرض صورتي', () => attempt(async () => viewPhoto(await myPhoto(), 'صورتي', true)));
};

// نغمات متعددة بالتناوب
let tones = [];
Promise.all(['', 2, 3, 4, 5].map(n => fetch('/ringtone' + n + '.mp3', { method: 'HEAD' }).then(r => r.ok && '/ringtone' + n + '.mp3').catch(() => false))).then(l => tones = l.filter(Boolean));
const ringOne = ring;
ring = on => {
  if (on && tones.length) { const k = +localStorage.getItem('tone') || 0; tone.src = tones[k % tones.length]; localStorage.setItem('tone', k + 1); }
  ringOne(on);
};

// خلفية المحادثة (على هذا الهاتف)
function paintWall() {
  const w = (cur && localStorage.getItem('wall:' + cur.id)) || localStorage.getItem('wall');
  Object.assign($('msgs').style, { backgroundImage: w ? 'url(' + w + ')' : '', backgroundSize: 'cover', backgroundPosition: 'center' });
}
async function chooseWall(key) {
  const [f] = await pickFile('image/*'); if (!f) return;
  const img = await createImageBitmap(f), k = Math.min(1, 1000 / Math.max(img.width, img.height)), cv = el('canvas');
  cv.width = img.width * k; cv.height = img.height * k; cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
  try { localStorage.setItem(key, cv.toDataURL('image/jpeg', .7)); } catch (e) { throw new Error('الصورة كبيرة جدًا'); }
  paintWall(); closeModal();
}
const stateWall = loadState;
loadState = () => { paintWall(); return stateWall(); };

// الإعدادات
$('btnOut').style.display = 'none';
const gear = el('button', '', '⚙️'); gear.title = 'الإعدادات'; $('btnOut').before(gear);
gear.onclick = () => openModal(b => {
  b.append(el('h3', '', 'الإعدادات'));
  option('👤 حسابي', () => document.querySelector('#listView .me').click());
  option('🖼️ خلفية المحادثات', () => attempt(() => chooseWall('wall')));
  option('↩️ الخلفية الأصلية', () => { Object.keys(localStorage).filter(k => k.startsWith('wall')).forEach(k => localStorage.removeItem(k)); paintWall(); closeModal(); });
  option('🚪 تسجيل الخروج', () => confirm('تسجيل الخروج؟') && (closeModal(), logout()));
});
const infoBeforeExtra = $('chatTitle').onclick;
$('chatTitle').onclick = () => {
  if (!cur) return;
  infoBeforeExtra();
  const c = cur;
  option('🖼️ خلفية هذه المحادثة', () => attempt(() => chooseWall('wall:' + c.id)));
  if (c.kind === 'group' && c.admin !== me.id) return;
  option('⏱️ الرسائل المؤقتة', () => attempt(async () => {
    const now = await api('/api/conversations/' + c.id + '/ttl');
    openModal(b => {
      b.append(el('h3', '', 'الرسائل المؤقتة'));
      [['إيقاف', 0], ['تختفي بعد 24 ساعة', 86400], ['تختفي بعد 7 أيام', 604800]].forEach(([name, sec]) =>
        option(((now.sec || 0) === sec ? '✔ ' : '') + name, () => attempt(async () => { await post('/api/conversations/' + c.id + '/ttl', { sec }); closeModal(); toast('تم'); })));
    });
  }));
};

/* عارض ملء الشاشة */
let viewer = null;
function closeViewer() { if (viewer) { viewer.remove(); viewer = null; } }
function openViewer(...nodes) {
  closeViewer(); $('modal').hidden = true; viewer = el('div', 'viewer');
  const x = el('button', 'x', '✕'); x.onclick = closeViewer; viewer.append(x, ...nodes); document.body.append(viewer);
}
async function download(url) {
  try {
    const blob = await (await fetch(url)).blob(), a = el('a');
    a.href = URL.createObjectURL(blob); a.download = url.split('/').pop(); document.body.append(a); a.click(); a.remove();
  } catch (e) { toast('تعذّر التنزيل'); }
}
const saveBtn = url => { const d = el('button', 'opt', '⬇️ تنزيل'); d.onclick = () => download(url); return d; };

/* النجمة */
const stars = () => { try { return JSON.parse(localStorage.getItem('stars')) || []; } catch (e) { return []; } };
const setStars = l => localStorage.setItem('stars', JSON.stringify(l.slice(0, 200)));
const menuStar = msgMenu;
msgMenu = m => {
  if (String(m.body).startsWith('🔒1:')) {
    return openModal(() => { if (m.sender_id === me.id) option('🗑️ حذف للجميع', () => attempt(async () => { await api('/api/messages/' + m.id, { method: 'DELETE' }); closeModal(); })); });
  }
  menuStar(m);
  const has = stars().some(s => s.id === m.id);
  option(has ? '☆ إزالة النجمة' : '⭐ تمييز بنجمة', () => {
    setStars(has ? stars().filter(s => s.id !== m.id) : [{ id: m.id, who: nameOf(m.sender_id), text: m.body, url: m.media_url, at: m.created_at }, ...stars()]); closeModal();
  });
  option('☑️ تحديد عدة رسائل', () => { closeModal(); startSelect(m.id); });
};

/* تحديد وحذف عدة رسائل */
const picked = new Set();
const selBar = el('div'); selBar.id = 'selBar'; selBar.hidden = true; document.body.append(selBar);
const delSel = el('button', '', ''), noSel = el('button', '', 'إلغاء'); selBar.append(delSel, noSel);
let selecting = false;
function paintSel() {
  $('msgs').querySelectorAll('.msg').forEach(b => b.classList.toggle('picked', picked.has(b.dataset.id)));
  delSel.textContent = '🗑️ حذف (' + picked.size + ')';
}
function startSelect(id) { selecting = true; picked.clear(); picked.add(String(id)); selBar.hidden = false; paintSel(); }
function endSelect() { selecting = false; picked.clear(); selBar.hidden = true; paintSel(); }
noSel.onclick = endSelect;
delSel.onclick = () => confirm('حذف الرسائل المحددة للجميع؟') && attempt(async () => {
  for (const id of picked) await api('/api/messages/' + id, { method: 'DELETE' });
  endSelect();
});
$('msgs').addEventListener('click', e => {
  if (!selecting) return;
  e.stopPropagation(); e.preventDefault();
  const b = e.target.closest('.msg'); if (!b || !b.classList.contains('me')) return toast('تحذف رسائلك فقط');
  picked.has(b.dataset.id) ? picked.delete(b.dataset.id) : picked.add(b.dataset.id); paintSel();
}, true);
$('btnBack').addEventListener('click', endSelect);

/* شكل كل رسالة */
function decorate(m, b) {
  b.addEventListener('contextmenu', e => { e.preventDefault(); msgMenu(m); });
  const dots = el('button', 'dots', '⋮'); dots.onclick = e => { e.stopPropagation(); msgMenu(m); };
  if (String(m.body).startsWith('🔒1:')) {
    [...b.children].forEach(c => { if (!c.classList.contains('tm') && !c.classList.contains('who')) c.remove(); });
    const open = el('button', 'opt', m.sender_id === me.id ? '👁️ أُرسلت لمرة واحدة' : '👁️ اضغط للعرض مرة واحدة');
    open.onclick = e => {
      e.stopPropagation(); if (m.sender_id === me.id) return;
      attempt(async () => {
        await post('/api/messages/' + m.id + '/opened'); open.remove();
        if (m.kind === 'text') return openViewer(el('div', 'status-text', m.body.slice(3)));
        const x = el(m.kind === 'image' ? 'img' : m.kind, 'view'); x.src = m.media_url; if (m.kind !== 'image') { x.controls = true; x.autoplay = true; }
        openViewer(x);
      });
    };
    b.prepend(open); b.append(dots); return;
  }
  const img = b.querySelector(':scope > img');
  if (img && m.body !== 'sticker') img.onclick = () => { if (!selecting) openViewer(media(m.media_url), saveBtn(m.media_url)); };
  if (m.kind === 'video') { const full = el('button', 'dots', '⛶'); full.onclick = e => { e.stopPropagation(); openViewer(media(m.media_url, true), saveBtn(m.media_url)); }; b.append(full); }
  const a = b.querySelector('audio');
  if (a) {
    const sp = el('button', 'dots', '1×');
    sp.onclick = e => { e.stopPropagation(); const r = a.playbackRate === 1 ? 1.5 : a.playbackRate === 1.5 ? 2 : 1; a.playbackRate = a.defaultPlaybackRate = r; sp.textContent = r + '×'; };
    b.append(sp);
  }
  b.append(dots);
}

/* الإرسال لمرة واحدة */
let once = false;
const onceBtn = el('button', '', '①'); onceBtn.title = 'لمرة واحدة'; $('btnAttach').before(onceBtn);
function setOnce(v) { once = v; onceBtn.classList.toggle('on', v); }
onceBtn.onclick = () => { if (!cur || cur.kind !== 'dm') return toast('لمرة واحدة في المحادثات الثنائية فقط'); setOnce(!once); toast(once ? 'رسالتك القادمة تُعرض مرة واحدة' : 'إرسال عادي'); };
const sendPlain = send;
send = p => {
  if (!once || p.convId || !cur || cur.kind !== 'dm' || p.body === 'sticker' || p.kind === 'file') return sendPlain(p);
  setOnce(false); return sendPlain({ ...p, body: '🔒1:' + (p.kind === 'text' ? p.body : '') });
};
$('btnBack').addEventListener('click', () => setOnce(false));

/* دوائر الحالات */
const ringsBar = el('div'); ringsBar.id = 'rings'; $('convs').before(ringsBar);
const seenAt = uid => +localStorage.getItem('sv:' + uid) || 0;
let statuses = [];
function circle(label, photo, cls, fn) {
  const d = el('button', 'ring ' + cls), av = avatar({ name: label, photo });
  d.append(av, el('small', '', label)); d.onclick = fn; ringsBar.append(d);
}
function paintRings() {
  const groups = new Map();
  [...statuses].reverse().forEach(s => (groups.get(s.uid) || groups.set(s.uid, []).get(s.uid)).push(s));
  const url = uid => mediaBase && mediaBase + 'avatars/' + uid;
  ringsBar.textContent = '';
  circle('أضف حالة', url(me.id), 'add', () => openModal(() => {
    option('✍️ حالة نصية', () => attempt(async () => { await addStatus(false); loadRings(); }));
    option('📷 صورة أو فيديو', () => attempt(async () => { await addStatus(true); loadRings(); }));
  }));
  [...groups].forEach(([uid, list]) => circle(uid === me.id ? 'حالتي' : list[0].name, url(uid), list[list.length - 1].at > seenAt(uid) ? 'new' : 'old', () => {
    const i = list.findIndex(s => s.at > seenAt(uid)); play(list, i < 0 ? 0 : i);
  }));
}
function play(list, i) {
  const s = list[i]; if (!s) { closeViewer(); return paintRings(); }
  const mine = s.uid === me.id, nodes = [el('h3', '', s.name + ' · ' + hm(s.at))];
  if (s.url) nodes.push(media(s.url, s.video));
  if (s.text) nodes.push(el('div', 'status-text', s.text));
  const btn = (label, fn) => { const x = el('button', 'opt', label); x.onclick = fn; nodes.push(x); return x; };
  btn(i + 1 < list.length ? 'التالي ◀' : 'إغلاق', () => play(list, i + 1));
  if (mine) {
    const views = el('div', 'mem', '👁️ …'); nodes.push(views);
    api('/api/statuses/' + s.at + '/views').then(v => views.textContent = '👁️ ' + v.length + ' ' + v.join('، ')).catch(() => views.remove());
    btn('🗑️ حذف', () => attempt(async () => { await api('/api/statuses/' + s.at, { method: 'DELETE' }); closeViewer(); loadRings(); }));
  } else {
    post('/api/statuses/view', { uid: s.uid, at: s.at }).catch(() => {});
    if (s.at > seenAt(s.uid)) localStorage.setItem('sv:' + s.uid, s.at);
    btn('↩️ رد', () => {
      const c = convs.find(x => x.kind === 'dm' && x.members.some(m => m.id === s.uid)); if (!c) return toast('ابدأ محادثة معه أولًا');
      const t = prompt('ردّك'); if (t) { sendPlain({ convId: c.id, kind: 'text', body: '↩️ على حالتك «' + (s.text || 'صورة أو فيديو').slice(0, 40) + '»\n' + t }); toast('أُرسل الرد'); }
    });
  }
  openViewer(...nodes); paintRings();
}
async function loadRings() {
  if (!me || !token) return;
  try {
    if (!mediaBase) paintRings();
    statuses = await api('/api/statuses'); localStorage.setItem('st', JSON.stringify(statuses)); paintRings();
    await myPhoto(); localStorage.setItem('media', mediaBase); paintRings();
  } catch (e) {}
}
statusBtn.hidden = true; statusBtn.style.display = 'none';
setTimeout(loadRings, 100); setInterval(() => { if (!document.hidden) loadRings(); }, 30000);

/* تثبيت المحادثات وأرشفتها (ضغط مطوّل) */
const ids = key => { try { return JSON.parse(localStorage.getItem(key)) || []; } catch (e) { return []; } };
const flipId = (key, id) => localStorage.setItem(key, JSON.stringify(ids(key).includes(id) ? ids(key).filter(x => x !== id) : [...ids(key), id]));
let showArchive = false;
const renderPlain = renderConvs;
renderConvs = () => {
  renderPlain();
  const box = $('convs'), rows = [...box.children], pins = ids('pins'), arch = ids('arch');
  if (rows.length !== convs.length) return;
  convs.forEach((c, i) => {
    rows[i].oncontextmenu = e => {
      e.preventDefault();
      openModal(() => {
        option(pins.includes(c.id) ? 'إلغاء التثبيت' : '📌 تثبيت', () => { flipId('pins', c.id); closeModal(); renderConvs(); });
        option(arch.includes(c.id) ? 'إلغاء الأرشفة' : '🗄️ أرشفة', () => { flipId('arch', c.id); closeModal(); renderConvs(); });
      });
    };
    rows[i].hidden = arch.includes(c.id) !== showArchive;
    if (pins.includes(c.id)) rows[i].classList.add('pinned');
  });
  [...rows].reverse().forEach((r, i) => { if (r.classList.contains('pinned')) box.prepend(r); });
  if (arch.length) { const t = el('button', 'opt', showArchive ? '⬅️ رجوع للمحادثات' : '🗄️ المؤرشفة (' + arch.length + ')'); t.onclick = () => { showArchive = !showArchive; renderConvs(); }; box.append(t); }
};
const gearMenu = gear.onclick;
gear.onclick = () => {
  gearMenu();
  option('⭐ الرسائل المميزة', () => openModal(b => {
    b.append(el('h3', '', stars().length ? 'المميزة' : 'لا توجد رسائل مميزة'));
    stars().forEach(s => option(s.who + ': ' + (s.text || 'وسائط'), () => { if (s.url) openViewer(el('div', 'status-text', s.who), saveBtn(s.url)); else openViewer(el('div', 'status-text', s.text)); closeModal(); }));
  }));
};

// تقليل اللاج: دمج طلبات تحديث حالة المحادثة
const stateNow = loadState; let stateTimer = 0;
loadState = () => { clearTimeout(stateTimer); stateTimer = setTimeout(stateNow, 300); };
const logoutClean = logout;
logout = () => { history_.clear(); shown = null; statuses = []; localStorage.removeItem('st'); Object.keys(localStorage).filter(k => k.startsWith('m:')).forEach(k => localStorage.removeItem(k)); logoutClean(); };

/* علامات داخل التسجيل */
let marks = [];
const markBtn = el('button', '', '🔖'); markBtn.title = 'علامة'; $('recSend').before(markBtn);
markBtn.onclick = () => { marks.push(Math.floor((Date.now() - recStart) / 1000)); toast('علامة ' + marks.length, 1200); };
$('btnMic').addEventListener('click', () => marks = []);
const sendMarks = send;
send = p => { if (p.kind === 'audio' && !p.body && !p.convId && marks.length) { p = { ...p, body: '🔖' + marks.join(',') }; marks = []; } return sendMarks(p); };

/* رسائل محمية وبطاقات */
const special = body => String(body).startsWith('📳') ? '📳 نبضة' : String(body).startsWith('✍️') ? '✍️ رسالة بخط اليد' : String(body).startsWith('🤫') ? '🤫 همسة' : String(body).startsWith('🎡') ? '🎡 عجلة القرار' : String(body).startsWith('⏳') ? '⏳ كبسولة زمن' : String(body).startsWith('🧩') ? '🧩 بطاقة' : String(body).startsWith('🛡️') ? '🛡️ رسالة محمية' : String(body).startsWith('🔒1:') ? '👁️ لمرة واحدة' : null;
const renderMask = renderConvs;
renderConvs = () => { convs.forEach(c => { const t = c.last && special(c.last.body); if (t) c.last = { ...c.last, body: t }; }); renderMask(); };
const decoratePlain = decorate;
decorate = (m, b) => {
  decoratePlain(m, b);
  const body = String(m.body || '');
  if (m.kind === 'audio' && body.startsWith('🔖')) {
    const a = b.querySelector('audio');
    body.slice(2).split(',').map(Number).forEach((s, i) => {
      const x = el('button', 'dots', '🔖' + (i + 1) + ' · ' + Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'));
      x.onclick = e => { e.stopPropagation(); a.currentTime = s; a.play(); }; b.append(x);
    });
  }
  if (m.kind !== 'text') return;
  const box = [...b.children].find(x => x.textContent === body); if (!box) return;
  if (body.startsWith('🛡️')) { box.textContent = '🛡️ ' + body.slice(3); b.classList.add('locked'); b.dataset.wm = nameOf(m.sender_id); }
  if (body.startsWith('🧩')) { try { b.card = JSON.parse(body.slice(2)); box.className = 'card'; box.textContent = b.card.title; b.dataset.card = m.id; } catch (e) {} }
};
function paintCards() {
  $('msgs').querySelectorAll('[data-card]').forEach(b => {
    const d = b.card, v = (state.cards || {})[b.dataset.card] || {}, box = b.querySelector('.card'), mine = v['u:' + me.id] || [], conv = cur.id;
    const set = (key, val) => attempt(async () => { await post('/api/conversations/' + conv + '/card', { msg: b.dataset.card, key, val }); loadState(); });
    const users = Object.keys(v).filter(k => k.startsWith('u:'));
    box.textContent = ''; box.append(el('b', '', d.title));
    d.items.forEach((item, i) => {
      const who = users.filter(k => v[k].includes(i)), done = d.t === 'list' && v['i:' + i];
      let label = item.n;
      if (d.t === 'bill') label += ' · ' + item.p + (who.length ? ' (' + who.map(k => nameOf(k.slice(2))).join('، ') + ')' : '');
      if (d.t === 'time') label += ' · ' + who.length + ' 👤';
      const x = el('button', 'opt', (d.t === 'list' ? (done ? '✅ ' : '⬜ ') : (mine.includes(i) ? '✔ ' : '')) + label);
      if (done) x.style.textDecoration = 'line-through';
      if (d.t === 'time' && users.length > 1 && who.length === users.length) x.style.background = '#1f8a5d';
      x.onclick = e => { e.stopPropagation(); d.t === 'list' ? set('i:' + i, !done) : set('u:' + me.id, mine.includes(i) ? mine.filter(n => n !== i) : [...mine, i]); };
      box.append(x);
    });
    if (d.t === 'bill') users.forEach(k => {
      const sum = v[k].reduce((t, i) => t + (d.items[i] ? d.items[i].p / users.filter(u => v[u].includes(i)).length : 0), 0);
      box.append(el('div', '', nameOf(k.slice(2)) + ': ' + sum.toFixed(2)));
    });
  });
}
const menuSpecial = msgMenu;
msgMenu = m => {
  const body = String(m.body || '');
  if (body.startsWith('🛡️') || body.startsWith('🧩')) return openModal(() => { if (m.sender_id === me.id) option('🗑️ حذف للجميع', () => attempt(async () => { await api('/api/messages/' + m.id, { method: 'DELETE' }); closeModal(); })); });
  menuSpecial(m);
  if (m.kind === 'text' && !body.startsWith('🔒1:')) option('🎨 تحويل إلى بطاقة', () => { closeModal(); attempt(() => designCard(body)); });
};
const FONTS = [['أميري', 'Amiri'], ['رقعة', 'Aref Ruqaa'], ['كوفي', 'Reem Kufi'], ['نستعليق', 'Noto Nastaliq Urdu'], ['شهرزاد', 'Scheherazade New'], ['لطيف', 'Lateef'], ['القاهرة', 'Cairo'], ['مرح', 'Marhey']];
const THEMES = [['زمردي', '#14603f', '#06241a', '#f7ecd0', '#d4af5a'], ['ليلي', '#1b2a52', '#070b1c', '#f2f4ff', '#c9b47a'], ['ورقي', '#fbf5e6', '#efe3c4', '#3b2a18', '#9a6b2f'], ['وردي', '#fdeef0', '#f5d5dc', '#5a2033', '#b8647a'], ['عنابي', '#6d1730', '#2a0611', '#fbe9d3', '#e0b36a'], ['أبيض', '#ffffff', '#ffffff', '#1d1d1f', '#8a8a8e'], ['غروب', '#f39a63', '#5b2a6e', '#fff8ee', '#ffe0a3'], ['أسود', '#161616', '#000000', '#f3f3f3', '#d4af5a']];
const STYLES = ['إطار مزدوج', 'نجوم الأركان', 'محراب', 'شبكة هندسية', 'بسيط', '🌸 إكليل ملون', '🌿 غصن أبيض', '🌺 ورد أرجواني', '🌼 دائرة ذهبية', '🦋 حديقة وفراشة', '🖤 ليلي مزهر'];
// الصور الحقيقية: [مركز الكتابة أفقيًا، عموديًا، العرض، الارتفاع، لون الحبر]
const PHOTOS = [[565, 675, 600, 540, '#3b2a3a'], [600, 760, 520, 600, '#24402a'], [545, 690, 470, 460, '#3d1740'], [505, 580, 610, 460, '#2f3d1c'], [540, 560, 440, 500, '#2c2450'], [540, 675, 500, 360, '#f7ecd0']];
const photoCache = [];
const fontCss = el('link'); fontCss.rel = 'stylesheet';
fontCss.href = 'https://fonts.googleapis.com/css2?' + FONTS.map(f => 'family=' + f[1].replace(/ /g, '+')).join('&') + '&display=swap';
document.head.append(fontCss);

function star(x, cx, cy, r) {
  x.beginPath();
  for (let i = 0; i <= 16; i++) { const a = i * Math.PI / 8, q = i % 2 ? r * .7 : r; x.lineTo(cx + q * Math.cos(a), cy + q * Math.sin(a)); }
  x.stroke();
}
function ornament(x, style, color) {
  x.strokeStyle = x.fillStyle = color; x.lineWidth = 4;
  if (style === 0) { x.strokeRect(50, 50, 980, 1250); x.lineWidth = 2; x.strokeRect(70, 70, 940, 1210); [[70, 70], [1010, 70], [70, 1280], [1010, 1280]].forEach(([a, b]) => { x.save(); x.translate(a, b); x.rotate(Math.PI / 4); x.fillRect(-14, -14, 28, 28); x.restore(); }); }
  if (style === 1) { [[120, 120], [960, 120], [120, 1230], [960, 1230]].forEach(([a, b]) => { star(x, a, b, 70); star(x, a, b, 38); }); x.lineWidth = 2; [[210, 120, 870, 120], [210, 1230, 870, 1230], [120, 210, 120, 1140], [960, 210, 960, 1140]].forEach(([a, b, c, d]) => { x.beginPath(); x.moveTo(a, b); x.lineTo(c, d); x.stroke(); }); }
  if (style === 2) [0, 22].forEach(o => { x.beginPath(); x.moveTo(80 + o, 1280 - o); x.lineTo(80 + o, 430); x.quadraticCurveTo(90 + o, 180 + o, 540, 60 + o * 1.5); x.quadraticCurveTo(990 - o, 180 + o, 1000 - o, 430); x.lineTo(1000 - o, 1280 - o); x.closePath(); x.stroke(); });
  if (style === 3) { x.lineWidth = 2; x.globalAlpha = .18; for (let a = 0; a <= 1080; a += 135) for (let b = 0; b <= 1350; b += 135) star(x, a, b, 66); x.globalAlpha = 1; }
  if (style === 4) { x.fillRect(440, 130, 200, 4); x.fillRect(440, 1216, 200, 4); }
  if (style !== 4) { star(x, 540, 1185, 26); [480, 600].forEach(a => { x.beginPath(); x.arc(a, 1185, 6, 0, 7); x.fill(); }); }
}
// رسم فوري على لوحة صغيرة، بلا انتظار، حتى لا يعلق آيباد
function paintCard(cv, text, o) {
  const font = FONTS[o.font][1], [, top, bottom, themeInk, accent] = THEMES[o.theme], photo = PHOTOS[o.style - 5];
  const x = cv.getContext('2d'); x.setTransform(cv.width / 1080, 0, 0, cv.width / 1080, 0, 0);
  let cx = 540, cy = 690, w = 800, hMax = 800, ink = themeInk;
  if (photo) {
    [cx, cy, w, hMax, ink] = photo;
    x.fillStyle = o.style === 10 ? '#000' : '#fff'; x.fillRect(0, 0, 1080, 1350);
    let img = photoCache[o.style];
    if (!img) { img = photoCache[o.style] = new Image(); img.src = '/card' + (o.style - 4) + '.jpg'; }
    if (img.complete && img.naturalWidth) x.drawImage(img, 0, 0, 1080, 1350);
    else img.addEventListener('load', () => { if (cv.isConnected) paintCard(cv, text, o); }, { once: true });
  } else {
    const g = x.createLinearGradient(0, 0, 0, 1350); g.addColorStop(0, top); g.addColorStop(1, bottom); x.fillStyle = g; x.fillRect(0, 0, 1080, 1350);
    ornament(x, o.style, accent);
  }
  x.fillStyle = ink; x.textAlign = 'center'; x.textBaseline = 'middle'; x.direction = 'rtl';
  const tall = font.includes('Nastaliq') ? 2.6 : 1.8;
  let size = 84, lines;
  for (;;) {
    x.font = size + 'px "' + font + '", serif'; lines = [];
    text.slice(0, 700).split('\n').forEach(par => { let l = ''; par.split(' ').forEach(word => { if (l && x.measureText(l + ' ' + word).width > w) { lines.push(l); l = word; } else l = l ? l + ' ' + word : word; }); lines.push(l); });
    if (lines.length * size * tall <= hMax || size <= 22) break;
    size -= 6;
  }
  const h = size * tall; lines.forEach((l, i) => x.fillText(l, cx, cy - (lines.length - 1) * h / 2 + i * h, w + 30));
}
function designCard(text) {
  const o = { font: 0, theme: 0, style: 0 };
  const cv = el('canvas', 'view'); cv.width = 720; cv.height = 900;
  const render = () => {
    try {
      paintCard(cv, text, o);
      // إذا تأخر الخط نعيد الرسم عند وصوله
      const want = o.font;
      document.fonts.load('40px "' + FONTS[want][1] + '"', text).then(() => { if (cv.isConnected && o.font === want) paintCard(cv, text, o); }).catch(() => {});
    } catch (e) { toast('تعذّر الرسم: ' + e.message); }
  };
  const row = (list, key) => {
    const d = el('div', 'picks');
    list.forEach((name, i) => {
      const b = el('button', o[key] === i ? 'on' : '', name);
      b.onclick = () => { o[key] = i; [...d.children].forEach(c => c.classList.toggle('on', c === b)); render(); };
      d.append(b);
    });
    return d;
  };
  const toBlob = async () => (await fetch(cv.toDataURL('image/jpeg', .9))).blob();
  const go = el('button', 'opt', '📤 إرسال'); go.onclick = () => attempt(async () => { const blob = await toBlob(); closeViewer(); const url = await upload(blob); if (url) await send({ kind: 'image', mediaUrl: url }); });
  const save = el('button', 'opt', '⬇️ تنزيل'); save.onclick = () => { const a = el('a'); a.href = cv.toDataURL('image/jpeg', .9); a.download = 'athar-card.jpg'; document.body.append(a); a.click(); a.remove(); };
  const story = el('button', 'opt', '⭕ انشرها حالة'); story.onclick = () => attempt(async () => { const blob = await toBlob(); closeViewer(); const url = await upload(blob); if (url) { await post('/api/statuses', { url }); toast('نُشرت حالتك'); loadRings(); } });
  openViewer(cv, story, row(STYLES, 'style'), row(FONTS.map(f => f[0]), 'font'), row(THEMES.map(t => t[0]), 'theme'), go, save, el('small', '', 'إصدار البطاقات 3'));
  render();
}
function newCard(t) {
  const title = prompt('العنوان'); if (!title) return;
  const raw = prompt(t === 'bill' ? 'الأصناف وأسعارها، مثل: بيتزا 30، عصير 10' : t === 'time' ? 'الأوقات، مثل: الخميس 8، الجمعة 5' : 'الأغراض، مثل: خبز، حليب'); if (!raw) return;
  const ar = s => s.replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
  const items = raw.split(/[،,\n]/).map(s => s.trim()).filter(Boolean).slice(0, 20).map(s => { if (t !== 'bill') return { n: s }; const f = ar(s).match(/^(.*?)\s*(\d+(?:\.\d+)?)$/); return f ? { n: f[1] || 'صنف', p: +f[2] } : null; }).filter(Boolean);
  if (!items.length) return toast('لم أفهم الأصناف، اكتب السعر بعد كل صنف');
  closeModal(); sendMarks({ kind: 'text', body: '🧩' + JSON.stringify({ t, title, items }) });
}
const plus = el('button', '', '➕'); $('btnAttach').before(plus);
plus.onclick = () => openModal(() => {
  option('🧾 تقسيم الفاتورة', () => newCard('bill'));
  option('🗓️ الاتفاق على وقت', () => newCard('time'));
  option('🛒 قائمة مشتركة', () => newCard('list'));
  option('🛡️ رسالة محمية من التوجيه والنسخ', () => { const t = prompt('اكتب الرسالة'); if (t) { closeModal(); sendMarks({ kind: 'text', body: '🛡️' + t }); } });
  option('🎨 بطاقة من نص أو شعر', () => { const t = prompt('اكتب النص'); if (t) { closeModal(); attempt(() => designCard(t)); } });
  ['كل عام وأنتم بخير، أعاده الله عليكم باليمن والبركات', 'مبارك لكم، وأتمّ الله فرحتكم على خير', 'تقبّل الله منا ومنكم صالح الأعمال'].forEach(t => option('💌 ' + t.split('،')[0], () => { closeModal(); attempt(() => designCard(t)); }));
});

/* كبسولة الزمن */
const decorateCap = decorate;
decorate = (m, b) => {
  decorateCap(m, b);
  const x = String(m.body || '').match(/^⏳(\d+)\|/); if (!x || m.kind !== 'text') return;
  const at = +x[1], box = [...b.children].find(c => c.textContent === m.body); if (!box) return;
  box.className = 'capsule';
  let timer = 0;
  const tick = () => {
    if (timer && !box.isConnected) return clearInterval(timer);
    const left = Math.ceil((at - Date.now()) / 1000);
    if (left <= 0) {
      clearInterval(timer);
      const text = m.body.slice(x[0].length);
      if (text) { box.textContent = '💌 ' + text; return; }
      box.textContent = '🎁 حان الموعد، اضغط لفتح الكبسولة';
      box.onclick = e => { e.stopPropagation(); history_.delete(cur.id); shown = null; loadMessages(); };
      return;
    }
    const d = Math.floor(left / 86400), h = Math.floor(left / 3600) % 24, min = Math.floor(left / 60) % 60;
    box.textContent = '⏳ كبسولة مختومة · تُفتح بعد ' + (d ? d + ' يوم و' : '') + h + ':' + String(min).padStart(2, '0') + ':' + String(left % 60).padStart(2, '0');
  };
  tick(); if (at > Date.now()) timer = setInterval(tick, 1000);
};
const menuCap = msgMenu;
msgMenu = m => {
  if (!String(m.body).startsWith('⏳')) return menuCap(m);
  openModal(() => { if (m.sender_id === me.id) option('🗑️ حذف الكبسولة', () => attempt(async () => { await api('/api/messages/' + m.id, { method: 'DELETE' }); closeModal(); })); });
};
function newCapsule() {
  openModal(b => {
    b.append(el('h3', '', '⏳ كبسولة الزمن'));
    const text = el('textarea'); text.placeholder = 'رسالتك التي ستبقى مختومة';
    const when = el('input'); when.type = 'datetime-local';
    b.append(text, el('div', 'mem', 'متى تُفتح؟'), when);
    option('🔒 اختم وأرسل', () => {
      const at = new Date(when.value).getTime();
      if (!text.value.trim() || !(at > Date.now())) return toast('اكتب الرسالة واختر موعدًا قادمًا');
      closeModal(); sendMarks({ kind: 'text', body: '⏳' + at + '|' + text.value.trim() });
    });
  });
}
const plusBefore = plus.onclick;
plus.onclick = () => { plusBefore(); option('⏳ كبسولة الزمن', newCapsule); };

/* نبضة الإيقاع، الخط الحي، الهمسة، عجلة القرار */
const MAGIC = ['📳', '✍️', '🤫', '🎡'];
const sendMagic = body => { closeModal(); closeViewer(); sendMarks({ kind: 'text', body }); };
const pts = s => (s.match(/.{4}/g) || []).map(p => [parseInt(p.slice(0, 2), 36), parseInt(p.slice(2), 36)]);
function replay(cv, strokes) {
  const x = cv.getContext('2d'), all = strokes.flatMap((s, n) => pts(s).map((p, i) => [p, i, n]));
  x.clearRect(0, 0, 300, 300); x.strokeStyle = '#e0b252'; x.lineWidth = 4; x.lineCap = x.lineJoin = 'round';
  let k = 0, last;
  clearInterval(cv.timer);
  cv.timer = setInterval(() => {
    const item = all[k++]; if (!item) return clearInterval(cv.timer);
    const [p, i] = item; x.beginPath(); x.moveTo(...(i ? last : p)); x.lineTo(p[0] + .1, p[1]); x.stroke(); last = p;
  }, 16);
}
const decorateMagic = decorate;
decorate = (m, b) => {
  decorateMagic(m, b);
  const body = String(m.body || ''), kind = MAGIC.find(k => body.startsWith(k));
  if (!kind || m.kind !== 'text') return;
  const box = [...b.children].find(c => c.textContent === body); if (!box) return;
  const data = body.slice(kind.length); box.textContent = ''; box.className = 'magic';
  const button = (label, fn) => { const x = el('button', 'opt', label); x.onclick = e => { e.stopPropagation(); fn(x); }; box.append(x); return x; };
  if (kind === '📳') {
    const beat = data.split(',').map(n => Math.min(2000, +n || 0)).slice(0, 60);
    button('💓 اضغط لتشعر بالنبضة', x => {
      if (navigator.vibrate) navigator.vibrate(beat);
      let t = 0; beat.forEach((ms, i) => { if (i % 2 === 0) { setTimeout(() => x.classList.add('beat'), t); setTimeout(() => x.classList.remove('beat'), t + ms); } t += ms; });
    });
  }
  if (kind === '✍️') { const cv = el('canvas'); cv.width = cv.height = 300; box.append(cv); const s = data.split(';'); replay(cv, s); button('🔁 أعد الكتابة', () => replay(cv, s)); }
  if (kind === '🤫') {
    const t = el('div', 'whisper', data); box.append(t, el('small', '', 'اضغط مطولًا على الزر لتقرأ'));
    const hold = button('🤫 اكشف', () => {}); const hide = () => t.classList.remove('show');
    hold.onpointerdown = () => t.classList.add('show'); hold.onpointerup = hold.onpointerleave = hold.onpointercancel = hide; hold.oncontextmenu = e => { e.preventDefault(); e.stopPropagation(); };
  }
  if (kind === '🎡') {
    const list = data.split('|'), win = [...String(m.id)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % list.length;
    const out = el('div', 'wheel', '🎡 ' + list.join(' · ')); box.append(out);
    button('أدِر العجلة', x => {
      let i = 0; x.disabled = true;
      const spin = () => { out.textContent = list[i % list.length]; if (i >= list.length * 3 && i % list.length === win) { out.textContent = '🎉 ' + list[win]; x.disabled = false; return; } i++; setTimeout(spin, 60 + i * 6); };
      spin();
    });
  }
};
const menuMagic = msgMenu;
msgMenu = m => {
  if (!MAGIC.some(k => String(m.body).startsWith(k))) return menuMagic(m);
  openModal(() => { if (m.sender_id === me.id) option('🗑️ حذف للجميع', () => attempt(async () => { await api('/api/messages/' + m.id, { method: 'DELETE' }); closeModal(); })); });
};
function newBeat() {
  const beat = []; let down = 0, up = 0;
  const pad = el('button', 'pad', '💓'), info = el('div', '', 'اطرق على القلب بإيقاعك');
  pad.onpointerdown = () => { const now = Date.now(); if (up) beat.push(Math.min(2000, now - up)); down = now; pad.classList.add('beat'); if (navigator.vibrate) navigator.vibrate(60); };
  pad.onpointerup = pad.onpointercancel = () => { if (!down) return; up = Date.now(); beat.push(Math.min(2000, up - down)); down = 0; pad.classList.remove('beat'); };
  pad.oncontextmenu = e => e.preventDefault();
  const go = el('button', 'opt', '📤 إرسال النبضة'); go.onclick = () => beat.length ? sendMagic('📳' + beat.slice(0, 59).join(',')) : toast('اطرق على القلب أولًا');
  openViewer(info, pad, go);
}
function newInk() {
  const cv = el('canvas', 'ink'); cv.width = cv.height = 300;
  const x = cv.getContext('2d'); x.strokeStyle = '#e0b252'; x.lineWidth = 4; x.lineCap = 'round';
  const strokes = []; let line = null, last, total = 0;
  const at = e => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top].map(v => Math.max(0, Math.min(299, Math.round(v * 300 / r.width)))); };
  const add = p => { if (total >= 800) return toast('امتلأت الصفحة'); line.push(p.map(v => v.toString(36).padStart(2, '0')).join('')); total++; x.beginPath(); x.moveTo(...(last || p)); x.lineTo(p[0] + .1, p[1]); x.stroke(); last = p; };
  cv.onpointerdown = e => { cv.setPointerCapture(e.pointerId); line = []; strokes.push(line); last = null; add(at(e)); };
  cv.onpointermove = e => { if (!line) return; const p = at(e); if (Math.hypot(p[0] - last[0], p[1] - last[1]) >= 4) add(p); };
  cv.onpointerup = cv.onpointercancel = () => line = null;
  const go = el('button', 'opt', '📤 إرسال'); go.onclick = () => total ? sendMagic('✍️' + strokes.map(s => s.join('')).join(';')) : toast('اكتب أولًا');
  const clear = el('button', 'opt', '🧽 مسح'); clear.onclick = newInk;
  openViewer(el('div', '', 'اكتب أو ارسم بإصبعك'), cv, go, clear);
}
const plusMagic = plus.onclick;
plus.onclick = () => {
  plusMagic();
  option('💓 نبضة الإيقاع', newBeat);
  option('✍️ الخط الحي', newInk);
  option('🤫 همسة مخفية', () => { const t = prompt('اكتب همستك'); if (t) sendMagic('🤫' + t); });
  option('🎡 عجلة القرار', () => { const t = prompt('الخيارات، مثل: برجر، شاورما، بيتزا'); if (!t) return; const l = t.split(/[،,\n]/).map(s => s.trim().replace(/\|/g, '')).filter(Boolean).slice(0, 12); l.length > 1 ? sendMagic('🎡' + l.join('|')) : toast('اكتب خيارين على الأقل'); });
};

/* ===== الشاشة الرئيسية: تحية وتاريخ، تصفية، ستار الخصوصية، مهامي ===== */
const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) || d; } catch (e) { return d; } };
const write = (k, v) => localStorage.setItem(k, JSON.stringify(v));
const hello = el('div'); hello.id = 'hello'; const chips = el('div', 'picks'); chips.id = 'chips'; ringsBar.before(hello); ringsBar.after(chips);
function greet() {
  const d = new Date(), part = d.getHours() < 12 ? 'صباح الخير' : 'مساء الخير';
  let hijri = ''; try { hijri = new Intl.DateTimeFormat('ar-SA-u-ca-islamic-umalqura', { weekday: 'long', day: 'numeric', month: 'long' }).format(d); } catch (e) {}
  hello.textContent = part + (me ? ' يا ' + me.name.split(' ')[0] : '') + ' · ' + hijri;
}
setTimeout(greet, 200); setInterval(greet, 60000);
let filter = 'all';
const unreadConv = c => unread[c.id] || (c.last && c.last.sender_id !== me.id && c.last.created_at > (localStorage.getItem('r' + c.id) || ''));
const renderFilter = renderConvs;
renderConvs = () => {
  const all = convs;
  if (filter === 'unread') convs = all.filter(unreadConv);
  if (filter === 'group') convs = all.filter(c => c.kind === 'group');
  try { renderFilter(); } finally { convs = all; }
};
[['الكل', 'all'], ['غير المقروءة', 'unread'], ['المجموعات', 'group']].forEach(([name, key]) => {
  const x = el('button', key === 'all' ? 'on' : '', name);
  x.onclick = () => { filter = key; [...chips.children].forEach(c => c.classList.toggle('on', c === x)); renderConvs(); };
  chips.append(x);
});
const veil = el('button', '', '🙈 خصوصية'); veil.onclick = () => veil.classList.toggle('on', document.body.classList.toggle('privacy')); chips.append(veil);
function tasks() {
  const list = read('tasks', []), save = l => { write('tasks', l); tasks(); };
  openModal(b => {
    b.append(el('h3', '', '✅ مهامي'));
    list.forEach((t, i) => { const x = option((t.done ? '✅ ' : '⬜ ') + t.text, () => save(list.map((y, j) => j === i ? { ...y, done: !y.done } : y))); if (t.done) x.style.textDecoration = 'line-through'; });
    const input = el('input'); input.placeholder = 'مهمة جديدة'; b.append(input);
    option('➕ أضف', () => input.value.trim() && save([...list, { text: input.value.trim() }]));
    option('🧹 احذف المنجزة', () => save(list.filter(t => !t.done)));
  });
}
const todo = el('button', '', '✅ مهامي'); todo.onclick = tasks; chips.append(todo);

/* ===== صورة الحساب: إطار مزخرف، وبطاقة تعريف ===== */
const circlePhoto = (x, img, cx, cy, r) => { x.save(); x.beginPath(); x.arc(cx, cy, r, 0, 7); x.clip(); cover(x, img, img.width, img.height, 2 * r, 2 * r); x.restore(); };
async function framePhoto() {
  const [f] = await pickFile('image/*'); if (!f) return;
  const img = await createImageBitmap(f), cv = el('canvas', 'view'); cv.width = cv.height = 512;
  const x = cv.getContext('2d');
  const paint = colors => {
    x.clearRect(0, 0, 512, 512); cover(x, img, img.width, img.height, 512, 512);
    const g = x.createLinearGradient(0, 0, 512, 512); colors.forEach((c, i) => g.addColorStop(i / (colors.length - 1), c));
    x.strokeStyle = g; x.lineWidth = 30; x.beginPath(); x.arc(256, 256, 241, 0, 7); x.stroke();
    x.lineWidth = 4; x.beginPath(); x.arc(256, 256, 214, 0, 7); x.stroke();
  };
  const row = el('div', 'picks');
  [['ذهبي', '#8a6a1f', '#ffe9a8', '#b8892c'], ['زمردي', '#0b4d33', '#4fd39b'], ['وردي', '#c4567a', '#ffd1dc'], ['قوس قزح', '#e5484d', '#f5a524', '#30a46c', '#3b82f6', '#8e4ec6']].forEach(([name, ...c]) => { const b = el('button', '', name); b.onclick = () => paint(c); row.append(b); });
  paint(['#8a6a1f', '#ffe9a8', '#b8892c']);
  const go = el('button', 'opt', '✔ اجعلها صورتي'); go.onclick = () => attempt(async () => {
    const blob = await (await fetch(cv.toDataURL('image/jpeg', .9))).blob();
    await api('/api/me/photo', { method: 'POST', headers: { 'Content-Type': blob.type }, body: blob }); closeViewer(); toast('تغيّرت صورتك'); paintMine();
  });
  openViewer(cv, row, go);
}
async function myCard() {
  await designCard(me.name + '\nراسلني على أثر\n' + (me.email || '') + '\n' + location.host);
}
const accountTen = document.querySelector('#listView .me').onclick;
document.querySelector('#listView .me').onclick = () => {
  accountTen();
  option('💍 إطار لصورتي', () => attempt(framePhoto));
  option('🪪 بطاقة تعريفي للمشاركة', () => { closeModal(); attempt(myCard); });
};

/* ===== القصص: تفاعل سريع وحفظ ===== */
const playPlain = play;
play = (list, i) => {
  playPlain(list, i);
  const s = list[i]; if (!s || !viewer) return;
  if (s.url) viewer.append(saveBtn(s.url));
  if (s.uid === me.id) return;
  const row = el('div', 'picks');
  ['❤️', '👏', '😂', '😮', '🤲', '🔥'].forEach(emoji => {
    const b = el('button', '', emoji);
    b.onclick = () => { const c = convs.find(y => y.kind === 'dm' && y.members.some(m => m.id === s.uid)); if (!c) return toast('ابدأ محادثة معه أولًا'); sendPlain({ convId: c.id, kind: 'text', body: emoji + ' على حالتك' }); toast('أُرسل ' + emoji); };
    row.append(b);
  });
  viewer.append(row);
};

/* ===== الرسائل: قراءة بصوت، وذكّرني ===== */
if (window.speechSynthesis) speechSynthesis.getVoices(); // تجهيز قائمة الأصوات
const menuTen = msgMenu;
msgMenu = m => {
  menuTen(m);
  if (m.kind !== 'text' || /^(🔒1:|⏳|🤫|📳|✍️|🎡|🧩|🛡️)/.test(m.body)) return;
  option('🔊 اقرأها لي', () => { if (!window.speechSynthesis) return toast('جهازك لا يدعم القراءة'); speechSynthesis.cancel(); const u = new SpeechSynthesisUtterance(m.body), voices = speechSynthesis.getVoices(), arabic = voices.find(v => /^ar/i.test(v.lang));
    if (voices.length && !arabic) return toast('لا يوجد صوت عربي في هاتفك، ثبّته من إعدادات «تحويل النص إلى كلام»', 9000);
    u.lang = arabic ? arabic.lang : 'ar-SA'; if (arabic) u.voice = arabic; speechSynthesis.speak(u); closeModal(); });
  option('⏰ ذكّرني بها', () => openModal(b => {
    b.append(el('h3', '', 'ذكّرني بعد'));
    [['ساعة', 1], ['3 ساعات', 3], ['يوم', 24]].forEach(([name, h]) => option(name, () => { write('rem', [...read('rem', []), { at: Date.now() + h * 36e5, text: m.body.slice(0, 200) }]); closeModal(); toast('سأذكّرك عندما يكون التطبيق مفتوحًا'); }));
  }));
};
setInterval(() => {
  const list = read('rem', []), due = list.find(r => r.at <= Date.now());
  if (!due || !me || call || viewer) return;
  write('rem', list.filter(r => r !== due)); ding(); openViewer(el('h3', '', '⏰ تذكير'), el('div', 'status-text', due.text));
}, 20000);

/* ===== حجم الخط ===== */
const zoom = () => document.body.style.setProperty('--zoom', localStorage.getItem('zoom') || 1); zoom();
const gearTen = gear.onclick;
gear.onclick = () => {
  gearTen();
  option('🔠 حجم خط الرسائل', () => openModal(() => [['صغير', .85], ['عادي', 1], ['كبير', 1.25], ['كبير جدًا', 1.5]].forEach(([name, z]) => option(name, () => { localStorage.setItem('zoom', z); zoom(); closeModal(); }))));
};

/* جهات الاتصال: اختيار دون كتابة إيميل */
const contacts = () => [...new Map(convs.flatMap(c => c.members).filter(p => p.id !== me.id).map(p => [p.id, p])).values()];
function pickPeople(title, list, withName, done) {
  openModal(b => {
    b.append(el('h3', '', title)); const chosen = new Set(), name = el('input');
    if (withName) { name.placeholder = 'اسم المجموعة'; b.append(name); }
    list.forEach(p => { const x = option('⬜ ' + p.name, () => { chosen.has(p.id) ? chosen.delete(p.id) : chosen.add(p.id); x.textContent = (chosen.has(p.id) ? '✅ ' : '⬜ ') + p.name; }); });
    if (!list.length) b.append(el('div', 'mem', 'لا توجد جهات بعد، ابحث بالاسم أولًا'));
    const go = option('تم', () => { if (!chosen.size) return toast('اختر شخصًا'); if (withName && !name.value.trim()) return toast('اكتب اسم المجموعة'); go.disabled = true; attempt(async () => { await done([...chosen], name.value.trim()); closeModal(); }).finally(() => go.disabled = false); });
  });
}
const newByEmail = $('btnNew').onclick;
$('btnNew').onclick = () => openModal(b => {
  b.append(el('h3', '', 'محادثة جديدة'));
  const q = el('input'), found = el('div'); q.placeholder = '🔎 ابحث بالاسم (3 أحرف)'; b.append(q, found);
  let timer;
  q.oninput = () => { clearTimeout(timer); timer = setTimeout(() => attempt(async () => {
    const value = q.value.trim(), list = await api('/api/users?q=' + encodeURIComponent(value)); if (q.value.trim() !== value) return;
    found.textContent = '';
    list.forEach(p => option('💬 ' + p.name, () => attempt(async () => { const r = await post('/api/conversations/dm', { userId: p.id }); closeModal(); await loadConvs(); openConv(r.id); }), found));
    if (!list.length && value.length > 2) found.append(el('div', 'mem', 'لا نتائج'));
  }), 400); };
  option('👥 مجموعة من جهاتي', () => pickPeople('مجموعة جديدة', contacts(), true, async (ids, name) => { const r = await post('/api/conversations/group', { name, ids }); await loadConvs(); openConv(r.id); }));
  option('✉️ بالإيميل', newByEmail);
});
const infoPick = $('chatTitle').onclick;
$('chatTitle').onclick = () => {
  if (!cur) return; infoPick(); const c = cur;
  if (c.kind === 'group' && c.admin === me.id) option('➕ أضف من جهاتي', () => pickPeople('إضافة أعضاء', contacts().filter(p => !c.members.some(m => m.id === p.id)), false, async ids => { await post('/api/conversations/' + c.id + '/add', { ids }); await loadConvs(); toast('تمت الإضافة'); }));
  option('🖼️ الوسائط والروابط', () => attempt(async () => {
    const list = await api('/api/conversations/' + c.id + '/messages');
    openViewer(el('h3', '', 'آخر الوسائط والروابط'), ...list.reverse().flatMap(m => {
      if (String(m.body).startsWith('🔒1:')) return [];
      if (m.kind === 'image' || m.kind === 'video') return [media(m.media_url, m.kind === 'video')];
      return (String(m.body || '').match(/https?:\/\/\S+/g) || []).map(u => link(u));
    }));
  }));
  option('📄 تصدير المحادثة', () => attempt(async () => {
    const list = await api('/api/conversations/' + c.id + '/messages'), a = el('a');
    const text = list.filter(m => m.kind === 'text' && !/^(🔒1:|⏳|🤫|📳|✍️|🎡|🧩)/.test(m.body)).map(m => new Date(m.created_at).toLocaleString('ar') + ' - ' + nameOf(m.sender_id) + ': ' + m.body).join('\n');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' })); a.download = 'athar-chat.txt'; document.body.append(a); a.click(); a.remove();
  }));
};

/* تثبيت رسالة */
const pinBar = el('div'); pinBar.id = 'pinBar'; pinBar.hidden = true; $('msgs').before(pinBar);
function paintPin() {
  const p = state.pin; pinBar.hidden = !p; if (!p) return; pinBar.textContent = '';
  const t = el('button', '', '📌 ' + p.text), x = el('button', '', '✕'), c = cur.id;
  t.onclick = () => { const n = [...$('msgs').querySelectorAll('.msg')].find(n => n.dataset.id === String(p.id)); n ? n.scrollIntoView({ block: 'center' }) : toast('الرسالة أقدم من المعروض'); };
  x.onclick = () => attempt(async () => { await post('/api/conversations/' + c + '/pin', {}); loadState(); });
  pinBar.append(t, x);
}
const cardsAndPin = paintCards;
paintCards = () => { cardsAndPin(); paintPin(); };
const menuPin = msgMenu;
msgMenu = m => { menuPin(m); option('📌 تثبيت الرسالة', () => attempt(async () => { await post('/api/conversations/' + m.conv_id + '/pin', { msg: m.id }); closeModal(); loadState(); })); };
$('btnBack').addEventListener('click', () => pinBar.hidden = true);

/* مؤشر الكتابة داخل المحادثة */
const typing = el('div'); typing.id = 'typing'; typing.hidden = true; $('msgs').after(typing);
let typingOff;
const bindTyping = bindExtra;
bindExtra = s => { bindTyping(s); s.on('typing', ({ convId, name }) => { if (!cur || cur.id !== convId) return; typing.textContent = name + ' يكتب ●●●'; typing.hidden = false; clearTimeout(typingOff); typingOff = setTimeout(() => typing.hidden = true, 2500); }); };

/* روابط قابلة للضغط، وفواصل الأيام */
function link(u) { const a = el('a', 'lnk', u); a.href = u; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.onclick = e => e.stopPropagation(); return a; }
const decorateLinks = decorate;
decorate = (m, b) => {
  decorateLinks(m, b);
  const day = new Date(m.created_at).toLocaleDateString('ar', { weekday: 'long', day: 'numeric', month: 'long' }), prev = [...$('msgs').querySelectorAll('.msg')].pop();
  b.dataset.day = day; if (!prev || prev.dataset.day !== day) b.dataset.sep = day;
  if (m.kind !== 'text' || !/https?:\/\//.test(m.body)) return;
  const box = [...b.children].find(c => c.textContent === m.body); if (!box) return;
  box.textContent = ''; box.append(...m.body.split(/(https?:\/\/\S+)/).map((part, i) => i % 2 ? link(part) : document.createTextNode(part)));
};

/* النزول للأسفل، والمسودات، وإرسال الموقع */
const down = el('button', '', '⬇️'); down.id = 'down'; down.hidden = true; document.body.append(down);
down.onclick = scrollDown;
$('msgs').addEventListener('scroll', () => { const m = $('msgs'); down.hidden = !cur || m.scrollHeight - m.scrollTop - m.clientHeight < 400; });
$('btnBack').addEventListener('click', () => down.hidden = true);
txt.addEventListener('input', () => cur && localStorage.setItem('draft:' + cur.id, txt.value));
const openDraft = loadMessages;
let draftFor = null;
loadMessages = () => {
  if (cur && draftFor !== cur.id) { draftFor = cur.id; txt.value = localStorage.getItem('draft:' + cur.id) || ''; syncBtns(); }
  return openDraft();
};
const sendDraft = send;
send = p => { const id = cur && cur.id; return sendDraft(p).then(r => { if (r && r.ok && p.kind === 'text' && !p.convId && id) localStorage.removeItem('draft:' + id); return r; }); };
const plusPlace = plus.onclick;
plus.onclick = () => { plusPlace(); option('📍 إرسال موقعي', () => { if (!navigator.geolocation) return toast('جهازك لا يدعم الموقع'); closeModal(); const id = cur.id; navigator.geolocation.getCurrentPosition(g => cur && cur.id === id && send({ kind: 'text', body: '📍 موقعي: https://maps.google.com/?q=' + g.coords.latitude + ',' + g.coords.longitude }), () => toast('اسمح بالوصول إلى الموقع'), { enableHighAccuracy: true, timeout: 15000 }); }); };

/* المكالمة: عداد المدة وإبقاء الشاشة مضاءة */
const clock = el('div'); clock.id = 'callClock'; $('callView').prepend(clock);
let lock = null, began = 0;
setInterval(async () => {
  if (!call) { began = 0; clock.textContent = ''; if (lock) { lock.release(); lock = null; } return; }
  if (call.peers.size && !began) began = Date.now();
  if (began) { const t = Math.floor((Date.now() - began) / 1000); clock.textContent = Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); }
  if ((!lock || lock.released) && navigator.wakeLock && !document.hidden) try { lock = await navigator.wakeLock.request('screen'); } catch (e) {}
}, 1000);

/* ===== قفل التطبيق برمز ===== */
const hashPin = async p => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('athar:' + p)))].map(x => x.toString(16).padStart(2, '0')).join('');
let lockScreen = null, hiddenAt = 0;
function lockApp() {
  if (lockScreen || !localStorage.getItem('pinlock') || !token) return;
  lockScreen = el('div', 'viewer lock');
  const i = el('input'); i.type = 'password'; i.inputMode = 'numeric'; i.placeholder = 'رمز القفل';
  const open = el('button', 'opt', '🔓 فتح'), forgot = el('button', 'opt', 'نسيت الرمز (تسجيل الخروج)');
  const unlock = () => { lockScreen.remove(); lockScreen = null; };
  open.onclick = async () => (await hashPin(i.value)) === localStorage.getItem('pinlock') ? unlock() : (i.value = '', toast('رمز خاطئ'));
  forgot.onclick = () => { if (confirm('سيتم تسجيل الخروج. متأكد؟')) { localStorage.removeItem('pinlock'); unlock(); logout(); } };
  lockScreen.append(el('h3', '', '🔒 أثر مقفل'), i, open, forgot); document.body.append(lockScreen);
}
document.addEventListener('visibilitychange', () => { if (document.hidden) hiddenAt = Date.now(); else if (hiddenAt && Date.now() - hiddenAt > 30000 && !call) lockApp(); });
setTimeout(lockApp, 0);
async function setLock() {
  if (localStorage.getItem('pinlock')) { const old = prompt('الرمز الحالي لإلغاء القفل'); if (old && await hashPin(old) === localStorage.getItem('pinlock')) { localStorage.removeItem('pinlock'); toast('أُلغي القفل'); } else if (old) toast('رمز خاطئ'); return; }
  const p = prompt('اختر رمزًا من 4 أرقام أو أكثر'); if (!p) return;
  if (p.length < 4 || prompt('أعد كتابة الرمز') !== p) return toast('الرمز قصير أو غير متطابق');
  localStorage.setItem('pinlock', await hashPin(p)); toast('فُعّل القفل');
}

/* ===== ردود سريعة ===== */
function quickReplies() {
  const list = read('quick', ['السلام عليكم', 'أنا في الطريق', 'سأتصل بك لاحقًا', 'جزاك الله خيرًا']);
  openModal(b => {
    b.append(el('h3', '', '⚡ ردود سريعة'));
    list.forEach(t => option(t, () => { txt.value = t; syncBtns(); closeModal(); }));
    option('➕ أضف ردًا', () => { const t = prompt('الرد الجديد'); if (t) { write('quick', [...list, t]); quickReplies(); } });
    option('🗑️ احذف آخر رد', () => { write('quick', list.slice(0, -1)); quickReplies(); });
  });
}

/* ===== رسالة لعدة أشخاص دفعة واحدة ===== */
function broadcast() {
  pickPeople('إرسال إلى عدة محادثات', convs.map(c => ({ id: c.id, name: c.name })), false, async ids => {
    const t = prompt('اكتب الرسالة'); if (!t) return;
    let done = 0; for (const id of ids) { const r = await sendPlain({ convId: id, kind: 'text', body: t }); if (r && r.ok) done++; }
    toast('أُرسلت إلى ' + done + ' من ' + ids.length);
  });
}

/* ===== رسالة مجدولة ===== */
function schedule() {
  const conv = cur.id, pending = read('later', []).filter(x => x.conv === conv);
  openModal(b => {
    b.append(el('h3', '', '🕰️ أرسل لاحقًا'), el('div', 'mem', 'تُرسل والتطبيق مفتوح'));
    const t = el('textarea'), w = el('input'); t.placeholder = 'الرسالة'; w.type = 'datetime-local'; b.append(t, w);
    option('جدولة', () => { const at = new Date(w.value).getTime(); if (!t.value.trim() || !(at > Date.now())) return toast('اكتب الرسالة واختر وقتًا قادمًا'); write('later', [...read('later', []), { at, conv, body: t.value.trim() }]); closeModal(); toast('جُدولت'); });
    pending.forEach(p => option('✕ ' + new Date(p.at).toLocaleString('ar') + ' · ' + p.body.slice(0, 30), () => { write('later', read('later', []).filter(x => x.at !== p.at)); closeModal(); }));
  });
}
let sendingLater = false;
setInterval(async () => {
  if (sendingLater || !socket || !socket.connected || !me) return;
  const due = read('later', []).find(x => x.at <= Date.now()); if (!due) return;
  sendingLater = true;
  const r = await sendPlain({ convId: due.conv, kind: 'text', body: due.body });
  if (r && r.ok) { write('later', read('later', []).filter(x => x.at !== due.at)); toast('أُرسلت رسالتك المجدولة'); }
  sendingLater = false;
}, 15000);

/* ===== الرسم والكتابة على صورة قبل إرسالها ===== */
async function paintOnPhoto() {
  const [f] = await pickFile('image/*'); if (!f) return;
  const img = await createImageBitmap(f), k = Math.min(1, 1000 / Math.max(img.width, img.height)), cv = el('canvas', 'view draw');
  cv.width = img.width * k; cv.height = img.height * k; const x = cv.getContext('2d'); x.drawImage(img, 0, 0, cv.width, cv.height);
  let color = '#e5484d', last = null;
  const at = e => { const r = cv.getBoundingClientRect(); return [(e.clientX - r.left) * cv.width / r.width, (e.clientY - r.top) * cv.height / r.height]; };
  cv.onpointerdown = e => { cv.setPointerCapture(e.pointerId); last = at(e); };
  cv.onpointermove = e => { if (!last) return; const p = at(e); x.strokeStyle = color; x.lineWidth = cv.width / 120; x.lineCap = 'round'; x.beginPath(); x.moveTo(...last); x.lineTo(...p); x.stroke(); last = p; };
  cv.onpointerup = cv.onpointercancel = () => last = null;
  const row = el('div', 'picks');
  ['#e5484d', '#f5c542', '#30a46c', '#3b82f6', '#ffffff', '#000000'].forEach(c => { const b = el('button', '', '●'); b.style.color = c; b.onclick = () => color = c; row.append(b); });
  const words = el('button', 'opt', '🔤 أضف كتابة'); words.onclick = () => { const t = prompt('النص'); if (!t) return; const size = cv.width / 14; x.font = 'bold ' + size + 'px sans-serif'; x.textAlign = 'center'; x.direction = 'rtl'; x.lineWidth = size / 6; x.strokeStyle = '#000'; x.fillStyle = color; x.strokeText(t, cv.width / 2, cv.height - size, cv.width - 20); x.fillText(t, cv.width / 2, cv.height - size, cv.width - 20); };
  const go = el('button', 'opt', '📤 إرسال'); const conv = cur.id;
  go.onclick = () => attempt(async () => { const blob = await (await fetch(cv.toDataURL('image/jpeg', .85))).blob(); closeViewer(); const url = await upload(blob); if (url) await send({ convId: conv, kind: 'image', mediaUrl: url }); });
  openViewer(cv, row, words, go);
}

/* ===== الوضع الهادئ، وقراءة الكل ===== */
const dingLoud = ding;
ding = () => { if (localStorage.getItem('quiet') !== '1') dingLoud(); };

const plusSeven = plus.onclick;
plus.onclick = () => {
  plusSeven();
  option('⚡ ردود سريعة', quickReplies);
  option('🕰️ أرسل لاحقًا', schedule);
  option('🖌️ ارسم على صورة', () => attempt(paintOnPhoto));
};
const gearSeven = gear.onclick;
gear.onclick = () => {
  gearSeven();
  option(localStorage.getItem('pinlock') ? '🔓 إلغاء قفل التطبيق' : '🔒 قفل التطبيق برمز', () => { closeModal(); attempt(setLock); });
  option('📣 رسالة لعدة أشخاص', broadcast);
  option(localStorage.getItem('quiet') === '1' ? '🔔 تشغيل أصوات الرسائل' : '🌙 الوضع الهادئ', () => { localStorage.setItem('quiet', localStorage.getItem('quiet') === '1' ? '0' : '1'); closeModal(); toast('تم'); });
  option('✅ تعليم الكل كمقروء', () => { convs.forEach(c => { if (c.last) localStorage.setItem('r' + c.id, c.last.created_at); delete unread[c.id]; }); closeModal(); renderConvs(); });
};

// رمز الدعوة عند إنشاء حساب جديد
const plainFetch = window.fetch.bind(window);
window.fetch = async (url, opts) => {
  if (url !== '/api/register' || !opts) return plainFetch(url, opts);
  const send_ = invite => plainFetch(url, { ...opts, body: JSON.stringify({ ...JSON.parse(opts.body), invite }) });
  const first = await send_('');
  if (first.status !== 403) return first;
  return send_(prompt('أدخل رمز الدعوة') || '');
};

/* ===== صندوق الانتظار: تُحفظ الرسالة دون اتصال وتُرسل عند عودته ===== */
const linked = () => navigator.onLine && socket && socket.connected;
function paintPending() {
  $('msgs').querySelectorAll('.pending').forEach(n => n.remove());
  if (!cur) return;
  read('outbox', []).filter(x => x.conv === cur.id).forEach(x => {
    const d = el('div', 'pending', x.body + '  🕓');
    d.onclick = () => { if (confirm('إلغاء إرسال هذه الرسالة؟')) { write('outbox', read('outbox', []).filter(y => y.key !== x.key)); paintPending(); } };
    $('msgs').append(d);
  });
}
const sendOnline = send;
send = p => {
  if (linked() || p.kind !== 'text' || once) return sendOnline(p);
  const conv = p.convId || (cur && cur.id); if (!conv) return sendOnline(p);
  write('outbox', [...read('outbox', []), { conv, body: p.body, key: Date.now() + Math.random() }]);
  if (!p.convId) localStorage.removeItem('draft:' + conv);
  paintPending(); scrollDown(); toast('لا يوجد اتصال، ستُرسل عند عودته 🕓');
  return Promise.resolve({ ok: true });
};
let flushing = false;
async function flush() {
  if (flushing || !linked() || !me) return;
  flushing = true;
  for (const x of read('outbox', [])) {
    if (!linked()) break;
    const r = await new Promise(res => socket.timeout(15000).emit('message:send', { convId: x.conv, kind: 'text', body: x.body }, (err, r) => res(err ? null : r)));
    if (!r) break;
    write('outbox', read('outbox', []).filter(y => y.key !== x.key));
    if (!r.ok) toast('تعذّر إرسال رسالة منتظرة', 6000);
    paintPending();
  }
  flushing = false;
}
setInterval(flush, 5000); addEventListener('online', () => setTimeout(flush, 1500));
const drawPlain = draw;
draw = (id, list) => { drawPlain(id, list); paintPending(); scrollDown(); };

/* ===== إخبارك بأن الطرف الآخر غير متصل ===== */
const away = el('div'); away.id = 'away'; away.hidden = true; $('msgs').before(away);
const peerOf = c => c && c.kind === 'dm' && c.members.find(m => m.id !== me.id);
function checkPeer(done) {
  const c = cur, other = peerOf(c);
  if (!other) { away.hidden = true; return; }
  if (!linked()) { away.textContent = '📵 أنت غير متصل بالإنترنت'; away.hidden = false; return; }
  socket.timeout(5000).emit('online', { id: other.id }, (err, on) => {
    if (err || !cur || cur.id !== c.id) return;
    away.textContent = '⚪ ' + other.name + ' غير متصل الآن، قد لا يكون لديه إنترنت'; away.hidden = !!on;
    if (done) done(on);
  });
}
setInterval(() => { if (cur && !document.hidden) checkPeer(); else away.hidden = true; }, 7000);
const openPeer = loadMessages;
loadMessages = () => { away.hidden = true; setTimeout(checkPeer, 600); return openPeer(); };
$('btnBack').addEventListener('click', () => away.hidden = true);
const callPeer = startCall;
startCall = video => {
  if (!linked()) return toast('لا يوجد اتصال بالإنترنت');
  checkPeer(on => { if (!on) toast('الطرف الآخر غير متصل الآن، وقد لا يرن هاتفه', 8000); });
  return callPeer(video);
};

/* ===== فقاعة المحادثة (اختيارية) ===== */
let headPanel = null, headConv = null, headCount = 0;
const bubble = el('button'); bubble.id = 'head'; bubble.hidden = true;
const drop = el('div', '', '✕'); drop.id = 'headDrop'; drop.hidden = true; document.body.append(bubble, drop);
const headOn = () => localStorage.getItem('heads') === '1';
const headConvInfo = () => convs.find(c => c.id === headConv);
function paintHead() {
  const c = headConvInfo(); bubble.textContent = ''; if (!c) return;
  bubble.append(avatar(c)); if (headCount) bubble.append(el('b', '', headCount));
}
function removeHead() { closeHead(); bubble.hidden = true; headConv = null; headCount = 0; }
function closeHead() { if (!headPanel) return; headPanel.remove(); headPanel = null; bubble.hidden = !headConv; }
async function fillHead() {
  const id = headConv, box = headPanel && headPanel.querySelector('.list'); if (!box) return;
  const list = await api('/api/conversations/' + id + '/messages'); if (!headPanel || headConv !== id) return;
  box.textContent = '';
  list.slice(-15).forEach(m => box.append(el('div', m.sender_id === me.id ? 'mine' : '', special(m.body) || (m.kind === 'text' ? m.body : m.kind === 'audio' ? '🎤 رسالة صوتية' : '📎 وسائط'))));
  box.scrollTop = box.scrollHeight;
  localStorage.setItem('r' + id, list.length ? list[list.length - 1].created_at : ''); delete unread[id]; renderConvs();
  post('/api/conversations/' + id + '/seen').catch(() => {});
}
function openHead() {
  const c = headConvInfo(); if (!c) return removeHead();
  headCount = 0; paintHead(); bubble.hidden = true;
  headPanel = el('div'); headPanel.id = 'headPanel';
  const top = el('header'), full = el('button', '', '⤢ فتح المحادثة'), min = el('button', '', '—');
  top.append(el('b', '', c.name), full, min);
  const list = el('div', 'list'), bottom = el('footer'), input = el('input'), go = el('button', '', 'إرسال'); input.placeholder = 'رد سريع…';
  bottom.append(input, go); headPanel.append(top, list, bottom); document.body.append(headPanel);
  min.onclick = closeHead;
  full.onclick = () => { const id = headConv; removeHead(); openConv(id); };
  go.onclick = async () => {
    const t = input.value.trim(); if (!t) return; input.value = '';
    const r = await send({ convId: headConv, kind: 'text', body: t });
    if (!r || !r.ok) input.value = t; else setTimeout(() => attempt(fillHead), 300);
  };
  attempt(fillHead);
}
let grab = null;
bubble.onpointerdown = e => { bubble.setPointerCapture(e.pointerId); const r = bubble.getBoundingClientRect(); grab = { x: e.clientX, y: e.clientY, dx: e.clientX - r.left, dy: e.clientY - r.top, moved: false }; };
const overDrop = () => { const a = bubble.getBoundingClientRect(), b = drop.getBoundingClientRect(); return Math.hypot(a.left + a.width / 2 - b.left - b.width / 2, a.top + a.height / 2 - b.top - b.height / 2) < 70; };
bubble.onpointermove = e => {
  if (!grab) return;
  if (!grab.moved && Math.hypot(e.clientX - grab.x, e.clientY - grab.y) < 8) return;
  grab.moved = true; drop.hidden = false;
  bubble.style.left = Math.max(0, Math.min(innerWidth - 62, e.clientX - grab.dx)) + 'px';
  bubble.style.top = Math.max(0, Math.min(innerHeight - 62, e.clientY - grab.dy)) + 'px';
  drop.classList.toggle('hot', overDrop());
};
bubble.onpointerup = () => { if (!grab) return; const moved = grab.moved; grab = null; if (moved && overDrop()) removeHead(); else if (!moved) openHead(); drop.hidden = true; };
bubble.onpointercancel = () => { grab = null; drop.hidden = true; };
const bindHead = bindExtra;
bindExtra = s => {
  bindHead(s);
  s.on('message:new', m => {
    if (!headOn() || !me || m.sender_id === me.id || (cur && cur.id === m.conv_id)) return;
    if (headPanel) { if (headConv === m.conv_id) attempt(fillHead); return; }
    headCount = headConv === m.conv_id ? headCount + 1 : 1; headConv = m.conv_id;
    setTimeout(() => { if (headConv && !headPanel) { paintHead(); bubble.hidden = false; } }, 300);
  });
};
const openForHead = loadMessages;
loadMessages = () => { if (cur && cur.id === headConv) removeHead(); return openForHead(); };
const logoutHead = logout;
logout = () => { removeHead(); logoutHead(); };
const gearHead = gear.onclick;
gear.onclick = () => {
  gearHead();
  option(headOn() ? '💭 فقاعة المحادثة: مفعّلة' : '💭 فقاعة المحادثة: متوقفة', () => { localStorage.setItem('heads', headOn() ? '0' : '1'); if (!headOn()) removeHead(); closeModal(); toast(headOn() ? 'فُعّلت الفقاعة' : 'أُوقفت الفقاعة'); });
};

/* ---------- تشغيل ---------- */
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
let deferredInstall = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredInstall = e; $('btnInstall').hidden = false; });
$('btnInstall').onclick = async () => { if (!deferredInstall) return; deferredInstall.prompt(); await deferredInstall.userChoice; deferredInstall = null; $('btnInstall').hidden = true; };
window.addEventListener('appinstalled', () => { $('btnInstall').hidden = true; });
if (token) start(); else { $('splash').hidden = true; $('auth').hidden = false; }
})();
