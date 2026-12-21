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
  socket.on('connect', () => { loadConvs(); if (cur) loadMessages(); });
  socket.on('connect_error', e => { if (e.message === 'auth') logout(); });
  socket.on('conv:new', () => loadConvs());
  socket.on('conv:changed', () => loadConvs());
  socket.on('message:new', onMessage);
  socket.on('call:incoming', onIncoming);
  socket.on('call:ended', ({ convId }) => { if (incData && incData.convId === convId) hideIncoming(); });
  socket.on('call:signal', onSignal);
  socket.on('call:peer-left', ({ convId, userId }) => { if (call && call.convId === convId) removePeer(userId); });
  socket.on('call:declined', ({ convId }) => { const c = convs.find(x => x.id === convId); if (call && call.convId === convId && c && c.kind === 'dm') { toast('تم رفض المكالمة'); hangUp(); } });
}

/* ---------- قائمة المحادثات ---------- */
async function loadConvs() {
  try { convs = await api('/api/conversations'); } catch (e) { return; }
  renderConvs();
  if (cur) { const c = convs.find(x => x.id === cur.id); if (c) { cur = c; $('chName').textContent = c.name; } }
}
function renderConvs() {
  const box = $('convs'); box.textContent = '';
  $('emptyList').hidden = convs.length > 0;
  convs.forEach(c => {
    const row = el('div', 'conv' + (cur && cur.id === c.id ? ' sel' : ''));
    row.append(el('span', 'av', initial(c.name)));
    const m = el('div', 'm'), n = el('div', 'n');
    n.append(el('b', '', (c.kind === 'group' ? '👥 ' : '') + c.name));
    if (c.last) n.append(el('span', 't', hm(c.last.created_at)));
    const l = el('div', 'l', lastText(c.last));
    if (unread[c.id]) l.append(el('span', 'badge', unread[c.id]));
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
async function loadMessages() {
  const id = cur.id;
  try {
    const list = await api('/api/conversations/' + id + '/messages');
    if (!cur || cur.id !== id) return;
    $('msgs').textContent = ''; seen = new Set();
    list.forEach(addMsg); scrollDown();
  } catch (e) { toast(e.message); }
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
  else if (m.kind === 'video') { const v = el('video'); v.controls = true; v.playsInline = true; v.preload = 'metadata'; v.src = m.media_url; b.append(v); }
  else { const a = el('a', '', '📎 ' + (m.body || 'ملف')); a.href = m.media_url; a.target = '_blank'; a.rel = 'noopener'; b.append(a); }
  b.append(el('div', 'tm', hm(m.created_at)));
  $('msgs').append(b);
}
function onMessage(m) {
  if (cur && cur.id === m.conv_id) {
    const near = $('msgs').scrollHeight - $('msgs').scrollTop - $('msgs').clientHeight < 200;
    addMsg(m); if (near || m.sender_id === me.id) scrollDown();
  } else if (m.sender_id !== me.id) unread[m.conv_id] = (unread[m.conv_id] || 0) + 1;
  const c = convs.find(x => x.id === m.conv_id);
  if (c) { c.last = m; convs.sort((a, b) => new Date((b.last || b).created_at) - new Date((a.last || a).created_at)); renderConvs(); } else loadConvs();
}
function send(p) { return new Promise(res => socket.emit('message:send', { convId: cur.id, ...p }, r => { if (!r || !r.ok) toast('تعذّر الإرسال'); res(r); })); }

/* الكتابة */
const txt = $('txt');
function syncBtns() { const has = txt.value.trim().length > 0; $('btnSend').hidden = !has; $('btnMic').hidden = has; }
txt.addEventListener('input', () => { txt.style.height = 'auto'; txt.style.height = Math.min(txt.scrollHeight, 120) + 'px'; syncBtns(); });
async function sendText() { const t = txt.value.trim(); if (!t) return; txt.value = ''; txt.style.height = 'auto'; syncBtns(); await send({ kind: 'text', body: t }); }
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
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  toast('جارٍ الرفع…', 60000);
  const url = await upload(f); $('toast').hidden = true; if (!url) return;
  const kind = f.type.startsWith('image/') ? 'image' : f.type.startsWith('video/') ? 'video' : f.type.startsWith('audio/') ? 'audio' : 'file';
  await send({ kind, body: kind === 'file' ? f.name : null, mediaUrl: url });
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
  openModal(b => {
    b.append(el('h3', '', cur.name));
    cur.members.forEach(m => b.append(el('div', 'mem', m.name + (m.id === me.id ? ' (أنت)' : ''))));
    if (cur.kind === 'group') {
      const i = el('input'); i.type = 'email'; i.placeholder = 'إيميل عضو جديد'; i.dir = 'ltr';
      const go = el('button', 'primary', 'إضافة');
      go.onclick = async () => { try { const r = await api('/api/conversations/' + cur.id + '/members', { method: 'POST', body: JSON.stringify({ email: i.value }) }); toast('أُضيف ' + r.name); closeModal(); loadConvs(); } catch (e) { toast(e.message); } };
      b.append(i, go);
    }
  });
};

/* ---------- المكالمات ---------- */
function ring(on) {
  clearInterval(ringTimer); if (!on) return;
  const beep = () => { try { ring.ctx = ring.ctx || new (window.AudioContext || window.webkitAudioContext)(); const o = ring.ctx.createOscillator(), g = ring.ctx.createGain(); o.frequency.value = 520; g.gain.value = .15; o.connect(g); g.connect(ring.ctx.destination); o.start(); o.stop(ring.ctx.currentTime + .4); if (navigator.vibrate) navigator.vibrate([300, 150, 300]); } catch (e) {} };
  beep(); ringTimer = setInterval(beep, 1800);
}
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
  try { local = await navigator.mediaDevices.getUserMedia({ audio: true, video: video ? { facingMode: 'user' } : false }); }
  catch (e) { toast('اسمح للمتصفح باستخدام المايك' + (video ? ' والكاميرا' : '')); return false; }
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
  pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') toast('تعذّر الاتصال بـ ' + nameOf(uid) + ' (قد تحتاج شبكة أخرى)'); };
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
  socket.emit('call:leave', { convId: call.convId });
  call.peers.forEach(p => p.pc.close()); call.local.getTracks().forEach(t => t.stop());
  call = null; $('callView').hidden = true; $('tiles').textContent = '';
}
$('cEnd').onclick = hangUp;
$('cMute').onclick = () => { const t = call.local.getAudioTracks()[0]; t.enabled = !t.enabled; $('cMute').classList.toggle('off', !t.enabled); };
$('cCam').onclick = () => { const t = call.local.getVideoTracks()[0]; if (!t) return; t.enabled = !t.enabled; $('cCam').classList.toggle('off', !t.enabled); };

/* ---------- تشغيل ---------- */
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
let deferredInstall = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredInstall = e; $('btnInstall').hidden = false; });
$('btnInstall').onclick = async () => { if (!deferredInstall) return; deferredInstall.prompt(); await deferredInstall.userChoice; deferredInstall = null; $('btnInstall').hidden = true; };
window.addEventListener('appinstalled', () => { $('btnInstall').hidden = true; });
if (token) start(); else { $('splash').hidden = true; $('auth').hidden = false; }
})();
