/**
 * شات — واجهة العميل
 */

const API = '';
let token = localStorage.getItem('chat_token');
let me = null;
let socket = null;
let chats = [];
let activeChatId = null;
let activeOther = null;
let typingTimeout = null;

// ========== Helpers ==========
function $(id) { return document.getElementById(id); }

function escapeHtml(text) {
  const d = document.createElement('div');
  d.textContent = text;
  return d.innerHTML;
}

async function api(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(API + path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'حدث خطأ');
  return data;
}

// ========== Auth ==========
function showAuth() {
  $('authScreen').style.display = 'flex';
  $('app').style.display = 'none';
}

function showApp() {
  $('authScreen').style.display = 'none';
  $('app').style.display = 'flex';
  $('myAvatar').textContent = me.avatar;
  $('myName').textContent = me.name;
  $('myUsername').textContent = me.username;
}

async function tryAutoLogin() {
  if (!token) return showAuth();
  try {
    me = await api('/api/me');
    showApp();
    connectSocket();
    loadChats();
  } catch {
    token = null;
    localStorage.removeItem('chat_token');
    showAuth();
  }
}

// Tabs
document.querySelectorAll('.auth-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.auth-tab').forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    const isLogin = tab.dataset.tab === 'login';
    $('loginForm').style.display = isLogin ? 'block' : 'none';
    $('registerForm').style.display = isLogin ? 'none' : 'block';
    $('loginError').textContent = '';
    $('registerError').textContent = '';
  });
});

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('loginError').textContent = '';
  try {
    const data = await api('/api/login', {
      method: 'POST',
      body: JSON.stringify({
        username: $('loginUsername').value.trim(),
        password: $('loginPassword').value
      })
    });
    token = data.token;
    me = data.user;
    localStorage.setItem('chat_token', token);
    showApp();
    connectSocket();
    loadChats();
  } catch (err) {
    $('loginError').textContent = err.message;
  }
});

$('registerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('registerError').textContent = '';
  try {
    const data = await api('/api/register', {
      method: 'POST',
      body: JSON.stringify({
        name: $('regName').value.trim(),
        username: $('regUsername').value.trim(),
        password: $('regPassword').value
      })
    });
    token = data.token;
    me = data.user;
    localStorage.setItem('chat_token', token);
    showApp();
    connectSocket();
    loadChats();
  } catch (err) {
    $('registerError').textContent = err.message;
  }
});

$('logoutBtn').addEventListener('click', () => {
  if (socket) socket.disconnect();
  token = null;
  me = null;
  localStorage.removeItem('chat_token');
  showAuth();
});

// ========== Socket ==========
function connectSocket() {
  if (socket) socket.disconnect();
  socket = io({ auth: { token } });

  socket.on('connect', () => console.log('متصل بالخادم'));

  socket.on('message:new', (msg) => {
    if (msg.chatId === activeChatId) {
      appendMessage(msg);
    }
    // تحديث القائمة
    loadChats();
  });

  socket.on('chat:updated', () => loadChats());

  socket.on('user:online', ({ userId }) => {
    if (activeOther && activeOther.id === userId) {
      $('headerStatus').textContent = 'متصل الآن';
      $('headerAvatar').classList.add('online');
    }
    loadChats();
  });

  socket.on('user:offline', ({ userId }) => {
    if (activeOther && activeOther.id === userId) {
      $('headerStatus').textContent = 'غير متصل';
      $('headerAvatar').classList.remove('online');
    }
    loadChats();
  });

  socket.on('typing:start', ({ chatId }) => {
    if (chatId === activeChatId) $('typingIndicator').classList.add('show');
  });

  socket.on('typing:stop', ({ chatId }) => {
    if (chatId === activeChatId) $('typingIndicator').classList.remove('show');
  });
}

// ========== Chats ==========
async function loadChats() {
  try {
    chats = await api('/api/chats');
    renderChatList();
  } catch (err) {
    console.error(err);
  }
}

function renderChatList() {
  const list = $('chatList');
  if (!chats.length) {
    list.innerHTML = `<div style="padding:40px 20px;text-align:center;color:var(--text-muted)">لا توجد محادثات بعد<br><small>ابحث عن شخص للبدء</small></div>`;
    return;
  }

  list.innerHTML = chats.map(c => {
    const preview = c.lastMessage
      ? (c.lastMessage.senderId === me.id ? 'أنت: ' : '') + c.lastMessage.text
      : 'ابدأ المحادثة';
    const time = c.lastMessage ? c.lastMessage.time : '';
    return `
      <div class="chat-item ${c.id === activeChatId ? 'active' : ''}" data-id="${c.id}">
        <div class="avatar ${c.other.online ? 'online' : ''}">${escapeHtml(c.other.avatar)}</div>
        <div class="chat-info">
          <div class="chat-top">
            <span class="chat-name">${escapeHtml(c.other.name)}</span>
            <span class="chat-time">${time}</span>
          </div>
          <div class="chat-preview">${escapeHtml(preview)}</div>
        </div>
      </div>
    `;
  }).join('');

  list.querySelectorAll('.chat-item').forEach(el => {
    el.addEventListener('click', () => openChat(el.dataset.id));
  });
}

async function openChat(chatId) {
  const chat = chats.find(c => c.id === chatId);
  if (!chat) return;

  activeChatId = chatId;
  activeOther = chat.other;

  $('emptyState').style.display = 'none';
  $('activeChat').style.display = 'flex';
  $('chatArea').classList.remove('empty');

  $('headerAvatar').textContent = chat.other.avatar;
  $('headerAvatar').className = 'avatar' + (chat.other.online ? ' online' : '');
  $('headerName').textContent = chat.other.name;
  $('headerStatus').textContent = chat.other.online ? 'متصل الآن' : 'غير متصل';

  if (window.innerWidth <= 768) $('sidebar').classList.add('hidden');

  try {
    const messages = await api(`/api/chats/${chatId}/messages`);
    renderMessages(messages);
  } catch (err) {
    console.error(err);
  }

  if (socket) socket.emit('chat:join', chatId);
  renderChatList();
  $('messageInput').focus();
}

function renderMessages(messages) {
  const container = $('messagesContainer');
  let html = '';
  let lastDate = null;

  messages.forEach(msg => {
    if (msg.date !== lastDate) {
      html += `<div class="date-separator"><span>${escapeHtml(msg.date)}</span></div>`;
      lastDate = msg.date;
    }
    const outgoing = msg.senderId === me.id;
    html += `
      <div class="message ${outgoing ? 'outgoing' : 'incoming'}">
        <div class="bubble">
          <div class="bubble-text">${escapeHtml(msg.text)}</div>
          <div class="bubble-meta">
            <span>${escapeHtml(msg.time)}</span>
            ${outgoing ? '<span class="check-marks">✓✓</span>' : ''}
          </div>
        </div>
      </div>
    `;
  });

  container.innerHTML = html;
  container.scrollTop = container.scrollHeight;
}

function appendMessage(msg) {
  const container = $('messagesContainer');
  const outgoing = msg.senderId === me.id;
  const div = document.createElement('div');
  div.className = `message ${outgoing ? 'outgoing' : 'incoming'}`;
  div.innerHTML = `
    <div class="bubble">
      <div class="bubble-text">${escapeHtml(msg.text)}</div>
      <div class="bubble-meta">
        <span>${escapeHtml(msg.time)}</span>
        ${outgoing ? '<span class="check-marks">✓✓</span>' : ''}
      </div>
    </div>
  `;
  container.appendChild(div);
  container.scrollTop = container.scrollHeight;
}

// ========== Send ==========
function sendMessage() {
  const input = $('messageInput');
  const text = input.value.trim();
  if (!text || !activeChatId || !socket) return;

  socket.emit('message:send', { chatId: activeChatId, text }, (res) => {
    if (res?.error) console.error(res.error);
  });

  input.value = '';
  input.style.height = 'auto';
  socket.emit('typing:stop', { chatId: activeChatId });
}

$('sendBtn').addEventListener('click', sendMessage);

$('messageInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
});

$('messageInput').addEventListener('input', function () {
  this.style.height = 'auto';
  this.style.height = Math.min(this.scrollHeight, 120) + 'px';

  if (activeChatId && socket) {
    socket.emit('typing:start', { chatId: activeChatId });
    clearTimeout(typingTimeout);
    typingTimeout = setTimeout(() => {
      socket.emit('typing:stop', { chatId: activeChatId });
    }, 1500);
  }
});

// ========== Search users ==========
let searchTimer = null;
$('searchInput').addEventListener('input', (e) => {
  const q = e.target.value.trim();
  clearTimeout(searchTimer);

  if (!q) {
    $('searchResults').style.display = 'none';
    $('chatList').style.display = 'block';
    return;
  }

  searchTimer = setTimeout(async () => {
    try {
      const users = await api('/api/users/search?q=' + encodeURIComponent(q));
      const box = $('searchResults');
      if (!users.length) {
        box.innerHTML = `<div style="padding:16px;text-align:center;color:var(--text-muted)">لا توجد نتائج</div>`;
      } else {
        box.innerHTML = users.map(u => `
          <div class="search-result-item" data-id="${u.id}">
            <div class="avatar ${u.online ? 'online' : ''}">${escapeHtml(u.avatar)}</div>
            <div>
              <div class="chat-name">${escapeHtml(u.name)}</div>
              <div style="font-size:0.8rem;color:var(--text-muted)">${escapeHtml(u.username)}</div>
            </div>
          </div>
        `).join('');
        box.querySelectorAll('.search-result-item').forEach(el => {
          el.addEventListener('click', () => startChatWith(el.dataset.id));
        });
      }
      box.style.display = 'block';
      $('chatList').style.display = 'none';
    } catch (err) {
      console.error(err);
    }
  }, 300);
});

async function startChatWith(userId) {
  try {
    const chat = await api('/api/chats', {
      method: 'POST',
      body: JSON.stringify({ userId })
    });
    $('searchInput').value = '';
    $('searchResults').style.display = 'none';
    $('chatList').style.display = 'block';
    await loadChats();
    if (socket) socket.emit('chat:join', chat.id);
    openChat(chat.id);
  } catch (err) {
    alert(err.message);
  }
}

// ========== Mobile back ==========
$('backBtn').addEventListener('click', () => {
  $('sidebar').classList.remove('hidden');
  activeChatId = null;
  activeOther = null;
  $('activeChat').style.display = 'none';
  $('emptyState').style.display = 'block';
  $('chatArea').classList.add('empty');
  renderChatList();
});

// ========== Start ==========
tryAutoLogin();
