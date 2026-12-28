const socket = io({ autoConnect: false });
const $ = (selector) => document.querySelector(selector);
const welcome = $('#welcome');
const app = $('#app');
const messages = $('#messages');
const input = $('#message-input');
let currentRoom = 'general';
let currentName = '';
let typingTimer;
const descriptions = { general: 'Главный канал команды', product: 'Продукт, идеи и планы', random: 'Разговоры не по теме' };

$('#name').value = localStorage.getItem('pulse-name') || '';

function initials(name) { return name.split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase(); }
function safe(value) { const node = document.createElement('span'); node.textContent = value; return node.innerHTML; }
function time(value) { return new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' }).format(value); }

function drawMessage(message) {
  const element = document.createElement('article');
  element.className = 'message';
  element.dataset.id = message.id;
  element.innerHTML = `<div class="message-avatar" style="background:${safe(message.color)}">${safe(initials(message.name))}</div><div><div class="message-head"><strong>${safe(message.name)}</strong><time>${time(message.time)}</time></div><p>${safe(message.text)}</p><div class="reactions">${reactionButtons(message.reactions)}</div></div>`;
  messages.append(element);
  messages.scrollTop = messages.scrollHeight;
}

function reactionButtons(reactions = {}) {
  return ['👍', '❤️', '🔥'].map((emoji) => `<button class="reaction ${reactions[emoji] ? '' : 'empty'}" data-emoji="${emoji}">${emoji}${reactions[emoji] ? ` ${reactions[emoji]}` : ''}</button>`).join('');
}

function join(room) {
  socket.emit('join', { room }, (result) => {
    if (!result.ok) return toast('Не удалось войти в канал');
    currentRoom = result.room;
    messages.replaceChildren();
    result.messages.forEach(drawMessage);
    $('#room-title').textContent = currentRoom;
    $('#room-description').textContent = descriptions[currentRoom];
    input.placeholder = `Сообщение в #${currentRoom}`;
    document.querySelectorAll('.room').forEach((button) => button.classList.toggle('active', button.dataset.room === currentRoom));
    $('.sidebar').classList.remove('open');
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
  const draft = input.value;
  socket.timeout(5000).emit('message', { text }, (error, result) => {
    if (error || !result.ok) return toast(result?.error || 'Отправка не подтверждена');
    if (input.value !== draft) return;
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

socket.on('message', drawMessage);
socket.on('presence', ({ online }) => $('#online').textContent = online);
socket.on('typing', ({ name, active }) => { $('#typing').textContent = active ? `${name} печатает…` : ''; });
socket.on('reaction', ({ messageId, reactions }) => { const target = messages.querySelector(`[data-id="${CSS.escape(messageId)}"] .reactions`); if (target) target.innerHTML = reactionButtons(reactions); });
socket.on('disconnect', () => toast('Связь потеряна. Переподключаемся…'));
socket.on('connect', () => { if (!welcome.classList.contains('hidden')) return; join(currentRoom); });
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
