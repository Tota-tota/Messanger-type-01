const socket = io({ autoConnect: false });
const $ = (selector) => document.querySelector(selector);
const welcome = $('#welcome');
const app = $('#app');
const messages = $('#messages');
const input = $('#message-input');
let currentRoom = 'general';
let currentPeer = null;
let navigation = 0;
let opening = false;
const visibleMessages = new Set();
const olderButton = $('#older-messages');
let historyCursor = null;
let dialogsRequest = 0;
let pendingRead = null;
const readReceipts = new Map();
let currentName = '';
let typingTimer;
const descriptions = { general: 'Главный канал команды', product: 'Продукт, идеи и планы', random: 'Разговоры не по теме' };

$('#name').value = localStorage.getItem('pulse-name') || '';

function initials(name) { return name.split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase(); }
function safe(value) { const node = document.createElement('span'); node.textContent = value; return node.innerHTML; }
function time(value) { return new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' }).format(value); }

function createMessageElement(message) {
  if (visibleMessages.has(message.id)) return;
  visibleMessages.add(message.id);
  const element = document.createElement('article');
  element.className = 'message';
  element.dataset.id = message.id;
  element.innerHTML = `<div class="message-avatar" style="background:${safe(message.color)}">${safe(initials(message.name))}</div><div><div class="message-head"><strong>${safe(message.name)}</strong><time>${time(message.time)}</time></div><p>${safe(message.text)}</p><div class="reactions">${reactionButtons(message.reactions)}</div></div>`;
  if (currentPeer && message.name === currentName && message.sequence) {
    const receipt = document.createElement('small');
    receipt.className = 'read-receipt';
    receipt.dataset.sequence = message.sequence;
    receipt.textContent = 'Прочитано';
    receipt.hidden = BigInt(message.sequence) > (readReceipts.get(currentRoom) ?? 0n);
    element.querySelector('.message-head').append(receipt);
  }
  return element;
}

function drawMessage(message) {
  const element = createMessageElement(message);
  if (!element) return;
  const atBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 32;
  messages.append(element);
  if (atBottom) messages.scrollTop = messages.scrollHeight;
}

function reactionButtons(reactions = {}) {
  return ['👍', '❤️', '🔥'].map((emoji) => `<button class="reaction ${reactions[emoji] ? '' : 'empty'}" data-emoji="${emoji}">${emoji}${reactions[emoji] ? ` ${reactions[emoji]}` : ''}</button>`).join('');
}

function join(room, peer = null) {
  const request = ++navigation;
  opening = true;
  olderButton.disabled = true;
  socket.timeout(8000).emit(peer ? 'dialog:open' : 'join', peer ? { peer } : { room }, (error, result) => {
    if (request !== navigation) return;
    opening = false;
    olderButton.disabled = false;
    if (error || !result?.ok) return toast(result?.error || 'Не удалось открыть переписку');
    if (currentRoom !== result.room) {
      input.value = '';
      input.style.height = 'auto';
      $('#counter').textContent = '0 / 1200';
    }
    currentRoom = result.room;
    currentPeer = result.peer;
    if (currentPeer && result.readThrough !== null) saveReceipt(currentRoom, result.readThrough);
    pendingRead = null;
    historyCursor = result.nextCursor;
    olderButton.hidden = !historyCursor;
    visibleMessages.clear();
    messages.replaceChildren();
    result.messages.forEach(drawMessage);
    messages.scrollTop = messages.scrollHeight;
    $('#room-title').textContent = currentPeer ? `@${currentPeer}` : currentRoom;
    $('#room-description').textContent = currentPeer ? 'Личная переписка' : descriptions[currentRoom];
    $('#typing').textContent = '';
    input.placeholder = currentPeer ? `Сообщение для @${currentPeer}` : `Сообщение в #${currentRoom}`;
    document.querySelectorAll('.room').forEach((button) => {
      button.classList.toggle('active', button.dataset.room === currentRoom || Boolean(currentPeer && button.dataset.peer === currentPeer));
    });
    $('.sidebar').classList.remove('open');
    if (currentPeer) refreshDialogs();
  });
}

function saveReceipt(room, through) {
  const sequence = BigInt(through);
  if (sequence > (readReceipts.get(room) ?? 0n)) readReceipts.set(room, sequence);
}

olderButton.addEventListener('click', () => {
  if (!historyCursor || opening || !socket.connected) return;
  const request = navigation;
  const before = historyCursor;
  olderButton.disabled = true;
  socket.timeout(8000).emit('dialog:history', { room: currentRoom, before }, (error, result) => {
    if (request !== navigation) return;
    olderButton.disabled = false;
    if (error || !result?.ok) return toast(result?.error || 'Не удалось загрузить историю');
    const previousHeight = messages.scrollHeight;
    const previousTop = messages.scrollTop;
    const elements = result.messages.map(createMessageElement).filter(Boolean);
    messages.prepend(...elements);
    historyCursor = result.nextCursor;
    olderButton.hidden = !historyCursor;
    messages.scrollTop = previousTop + messages.scrollHeight - previousHeight;
  });
});

function showPeers(container, names, unreadByPeer = new Map()) {
  container.replaceChildren(...names.map((name) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'room';
    button.dataset.peer = name;
    button.textContent = `@${name}`;
    const unread = unreadByPeer.get(name);
    if (unread > 0) {
      const badge = document.createElement('span');
      badge.className = 'unread-badge';
      badge.textContent = unread;
      button.append(badge);
      button.setAttribute('aria-label', `@${name}, непрочитанных: ${unread}`);
    }
    button.classList.toggle('active', name === currentPeer);
    return button;
  }));
}

function refreshDialogs() {
  const request = ++dialogsRequest;
  socket.timeout(8000).emit('dialogs:list', {}, (error, result) => {
    if (!error && result?.ok && request === dialogsRequest) {
      showPeers($('#dialogs'), result.peers, new Map(result.dialogs.map(({ peer, unread }) => [peer, unread])));
    }
  });
}

function markVisibleMessagesRead() {
  if (!pendingRead || opening || document.hidden || !socket.connected) return;
  socket.emit('dialog:read', { room: currentRoom, messageId: pendingRead });
  pendingRead = null;
}

document.addEventListener('visibilitychange', markVisibleMessagesRead);

$('#user-search').addEventListener('submit', (event) => {
  event.preventDefault();
  const query = $('#user-query').value.trim();
  const results = $('#search-results');
  results.textContent = 'Поиск…';
  socket.timeout(8000).emit('user:search', { query }, (error, result) => {
    if (query !== $('#user-query').value.trim()) return;
    if (error || !result?.ok) {
      results.textContent = 'Поиск недоступен';
      return;
    }
    showPeers(results, result.names);
    if (!result.names.length) results.textContent = 'Пользователи не найдены';
  });
});

for (const container of [$('#search-results'), $('#dialogs')]) {
  container.addEventListener('click', (event) => {
    const peer = event.target.closest('[data-peer]')?.dataset.peer;
    if (peer) join(null, peer);
  });
}

function enter() {
  welcome.classList.add('hidden'); app.classList.remove('hidden');
  $('#profile-name').textContent = currentName; $('#avatar').textContent = initials(currentName);
  socket.connect();
  input.focus();
}

async function accountRequest(action, payload) {
  const response = await fetch(`/api/account/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Запрос не выполнен');
  return result;
}

$('#join-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const buttons = [...event.currentTarget.querySelectorAll('button')];
  buttons.forEach((button) => { button.disabled = true; });
  const status = $('#account-status');
  status.textContent = '';
  try {
    const result = await accountRequest(event.submitter?.value || 'login', {
      name: $('#name').value, password: $('#password').value,
    });
    currentName = result.name;
    $('#password').value = '';
    enter();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
  }
});

$('#message-form').addEventListener('submit', (event) => {
  event.preventDefault(); const text = input.value.trim(); if (!text) return;
  if (opening || !socket.connected) return toast('Дождитесь подключения к переписке');
  const draft = input.value;
  const destination = currentRoom;
  socket.timeout(5000).emit('message', { text }, (error, result) => {
    if (error || !result.ok) return toast(result?.error || 'Отправка не подтверждена');
    if (currentRoom !== destination || input.value !== draft) return;
    input.value = '';
    input.style.height = 'auto';
    $('#counter').textContent = '0 / 1200';
    socket.emit('typing', false);
  });
});

input.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); $('#message-form').requestSubmit(); } });
input.addEventListener('input', () => {
  input.style.height = 'auto'; input.style.height = `${input.scrollHeight}px`; $('#counter').textContent = `${input.value.length} / 1200`;
  socket.emit('typing', true); clearTimeout(typingTimer); typingTimer = setTimeout(() => socket.emit('typing', false), 900);
});

$('#rooms').addEventListener('click', (event) => { const button = event.target.closest('.room'); if (button) join(button.dataset.room); });
messages.addEventListener('click', (event) => { const button = event.target.closest('.reaction'); if (button) socket.emit('react', { messageId: button.closest('.message').dataset.id, emoji: button.dataset.emoji }); });
$('#menu').addEventListener('click', () => $('.sidebar').classList.toggle('open'));
$('#logout').addEventListener('click', async () => {
  try {
    await accountRequest('logout', {});
    location.reload();
  } catch (error) {
    toast(error.message);
  }
});

socket.on('message', (message) => {
  if (message.room !== currentRoom) return;
  drawMessage(message);
  if (currentPeer && message.name !== currentName) {
    pendingRead = message.id;
    markVisibleMessagesRead();
  }
});
socket.on('dialogs:changed', refreshDialogs);
socket.on('dialog:receipt', ({ room, through }) => {
  saveReceipt(room, through);
  if (room !== currentRoom) return;
  for (const receipt of messages.querySelectorAll('.read-receipt[hidden]')) {
    if (BigInt(receipt.dataset.sequence) <= readReceipts.get(room)) receipt.hidden = false;
  }
});
socket.on('presence', ({ online }) => $('#online').textContent = online);
socket.on('typing', ({ name, active }) => { $('#typing').textContent = active ? `${name} печатает…` : ''; });
socket.on('reaction', ({ messageId, reactions }) => { const target = messages.querySelector(`[data-id="${CSS.escape(messageId)}"] .reactions`); if (target) target.innerHTML = reactionButtons(reactions); });
socket.on('disconnect', () => toast('Связь потеряна. Переподключаемся…'));
socket.on('connect', () => {
  if (!welcome.classList.contains('hidden')) return;
  join(currentRoom, currentPeer);
  refreshDialogs();
});
socket.on('connect_error', (error) => {
  if (error.message === 'Требуется вход') {
    app.classList.add('hidden');
    welcome.classList.remove('hidden');
    $('#account-status').textContent = 'Войдите снова.';
  } else {
    toast(error.message);
  }
});
socket.on('disconnect', (reason) => {
  if (reason === 'io server disconnect') location.reload();
});

fetch('/api/account').then(async (response) => {
  if (!response.ok) throw new Error('Сервис временно недоступен');
  const account = await response.json();
  if (account.name) {
    currentName = account.name;
    enter();
  }
}).catch(() => toast('Не удалось проверить сессию'));

function toast(text) { const node = $('#toast'); node.textContent = text; node.classList.add('show'); setTimeout(() => node.classList.remove('show'), 2400); }
