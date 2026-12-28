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
const messageChanges = new Map();
const messageManagement = $('#message-management');
let managementTarget = null;
const olderButton = $('#older-messages');
let historyCursor = null;
let replyDraft = null;
let highlightedMessage = null;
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
  const change = messageChanges.get(message.id);
  if (change?.deleted) return;
  if (change?.revision > (message.revision ?? 0)) message = { ...message, ...change };
  visibleMessages.add(message.id);
  const element = document.createElement('article');
  element.className = 'message';
  element.dataset.id = message.id;
  element.dataset.revision = message.revision ?? 0;
  element.innerHTML = `<div class="message-avatar" style="background:${safe(message.color)}">${safe(initials(message.name))}</div><div><div class="message-head"><strong>${safe(message.name)}</strong><time>${time(message.time)}</time></div><p>${safe(message.text)}</p><div class="reactions">${reactionButtons(message.reactions)}</div></div>`;
  if (currentPeer && message.replyTo) {
    const quote = document.createElement('button');
    quote.type = 'button';
    quote.className = 'message-quote';
    quote.dataset.original = message.replyTo;
    const originalChange = messageChanges.get(message.replyTo);
    const original = !originalChange?.deleted && message.quote;
    const latest = originalChange?.revision > (original?.revision ?? 0)
      ? { ...original, text: originalChange.text }
      : original;
    quote.disabled = !original;
    const author = document.createElement('strong');
    author.textContent = original ? `@${original.name}` : 'Исходное сообщение удалено';
    const excerpt = document.createElement('span');
    excerpt.textContent = original ? quoteExcerpt(latest.text) : '';
    quote.append(author, excerpt);
    element.querySelector('p').before(quote);
  }
  if (currentPeer && message.sequence) {
    const tools = document.createElement('div');
    tools.className = 'message-tools';
    const replyButton = document.createElement('button');
    replyButton.type = 'button';
    replyButton.dataset.reply = message.id;
    replyButton.textContent = 'Ответить';
    tools.append(replyButton);
    element.lastElementChild.append(tools);
  }
  if (currentPeer && message.name === currentName && message.sequence) {
    const receipt = document.createElement('small');
    receipt.className = 'read-receipt';
    receipt.dataset.sequence = message.sequence;
    receipt.textContent = 'Прочитано';
    receipt.hidden = BigInt(message.sequence) > (readReceipts.get(currentRoom) ?? 0n);
    element.querySelector('.message-head').append(receipt);
    const tools = element.querySelector('.message-tools');
    for (const [action, label] of [['edit', 'Редактировать'], ['delete', 'Удалить']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.messageAction = action;
      button.textContent = label;
      tools.append(button);
    }
  }
  if (message.revision) showEditedLabel(element);
  return element;
}

function showEditedLabel(element) {
  if (element.querySelector('.edited-label')) return;
  const label = document.createElement('small');
  label.className = 'edited-label';
  label.textContent = 'Изменено';
  element.querySelector('.message-head').append(label);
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
      messageChanges.clear();
      setReplyDraft(null);
      if (messageManagement.open) messageManagement.close();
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

async function loadEarlier() {
  if (!historyCursor || opening || olderButton.disabled || !socket.connected) return false;
  const request = navigation;
  olderButton.disabled = true;
  try {
    const result = await socket.timeout(8000).emitWithAck('dialog:history', { room: currentRoom, before: historyCursor });
    if (request !== navigation) return false;
    if (!result?.ok) throw new Error(result?.error || 'Не удалось загрузить историю');
    const previousHeight = messages.scrollHeight;
    const previousTop = messages.scrollTop;
    const elements = result.messages.map(createMessageElement).filter(Boolean);
    messages.prepend(...elements);
    historyCursor = result.nextCursor;
    olderButton.hidden = !historyCursor;
    messages.scrollTop = previousTop + messages.scrollHeight - previousHeight;
    return true;
  } catch (error) {
    if (request === navigation) toast(error.message || 'Не удалось загрузить историю');
    return false;
  } finally {
    if (request === navigation) olderButton.disabled = false;
  }
}

olderButton.addEventListener('click', loadEarlier);

function quoteExcerpt(text) {
  return Array.from(text).slice(0, 160).join('');
}

function setReplyDraft(draft) {
  replyDraft = draft;
  $('#reply-preview').hidden = !draft;
  $('#reply-author').textContent = draft ? `Ответ для @${draft.name}` : '';
  $('#reply-excerpt').textContent = draft ? quoteExcerpt(draft.text) : '';
}

$('#cancel-reply').addEventListener('click', () => {
  setReplyDraft(null);
  input.focus();
});

let jumpRequest = 0;
messages.addEventListener('click', async (event) => {
  const replyButton = event.target.closest('[data-reply]');
  if (replyButton && currentPeer && !opening) {
    const element = replyButton.closest('.message');
    setReplyDraft({
      id: replyButton.dataset.reply,
      name: element.querySelector('.message-head strong').textContent,
      text: element.querySelector('p').textContent,
    });
    input.focus();
    return;
  }
  const quote = event.target.closest('.message-quote');
  if (!quote || quote.disabled || opening || olderButton.disabled) return;
  const request = navigation;
  const jump = ++jumpRequest;
  const selector = `[data-id="${CSS.escape(quote.dataset.original)}"]`;
  let original = messages.querySelector(selector);
  while (!original && historyCursor) {
    if (!await loadEarlier() || request !== navigation || jump !== jumpRequest || quote.disabled) return;
    original = messages.querySelector(selector);
  }
  if (!original) return toast('Исходное сообщение недоступно');
  highlightedMessage?.classList.remove('reply-highlight');
  highlightedMessage = original;
  original.classList.add('reply-highlight');
  original.tabIndex = -1;
  original.focus({ preventScroll: true });
  original.scrollIntoView({ block: 'center' });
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
  const reply = replyDraft;
  socket.timeout(8000).emit('message', { text, replyTo: reply?.id }, (error, result) => {
    if (error || !result?.ok) return toast(result?.error || 'Отправка не подтверждена');
    if (currentRoom !== destination || input.value !== draft) return;
    if (replyDraft === reply) setReplyDraft(null);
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
messages.addEventListener('click', (event) => {
  const button = event.target.closest('[data-message-action]');
  if (!button || !currentPeer || opening) return;
  const element = button.closest('.message');
  const action = button.dataset.messageAction;
  const editing = action === 'edit';
  managementTarget = { action, room: currentRoom, messageId: element.dataset.id };
  $('#management-title').textContent = editing ? 'Редактировать сообщение' : 'Удалить сообщение?';
  $('#edit-message-field').hidden = !editing;
  $('#delete-message-description').hidden = editing;
  $('#edit-message-text').value = editing ? element.querySelector('p').textContent : '';
  $('#management-confirm').textContent = editing ? 'Сохранить' : 'Удалить';
  $('#management-confirm').disabled = false;
  $('#management-error').textContent = '';
  messageManagement.showModal();
  if (editing) $('#edit-message-text').focus();
});

$('#management-cancel').addEventListener('click', () => messageManagement.close());
$('#message-management-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const target = managementTarget;
  if (!target || opening || target.room !== currentRoom || !socket.connected) return;
  const text = $('#edit-message-text').value.trim();
  if (target.action === 'edit' && !text) {
    $('#management-error').textContent = 'Введите текст сообщения';
    return;
  }
  $('#management-confirm').disabled = true;
  socket.timeout(8000).emit(`message:${target.action}`, { ...target, text }, (error, result) => {
    if (managementTarget !== target) return;
    $('#management-confirm').disabled = false;
    if (error || !result?.ok) {
      $('#management-error').textContent = result?.error || 'Изменение не подтверждено';
      return;
    }
    messageManagement.close();
  });
});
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
socket.on('message:edited', ({ room, messageId, text, revision }) => {
  if (room !== currentRoom) return;
  const previous = messageChanges.get(messageId);
  if (previous?.deleted || previous?.revision >= revision) return;
  messageChanges.set(messageId, { text, revision });
  for (const excerpt of messages.querySelectorAll(`.message-quote[data-original="${CSS.escape(messageId)}"] > span`)) {
    excerpt.textContent = quoteExcerpt(text);
  }
  if (replyDraft?.id === messageId) setReplyDraft({ ...replyDraft, text });
  const element = messages.querySelector(`[data-id="${CSS.escape(messageId)}"]`);
  if (!element || Number(element.dataset.revision) >= revision) return;
  element.dataset.revision = revision;
  element.querySelector('p').textContent = text;
  showEditedLabel(element);
});
socket.on('message:deleted', ({ room, messageId }) => {
  if (room !== currentRoom) return;
  messageChanges.set(messageId, { deleted: true });
  for (const quote of messages.querySelectorAll(`.message-quote[data-original="${CSS.escape(messageId)}"]`)) {
    quote.disabled = true;
    quote.querySelector('strong').textContent = 'Исходное сообщение удалено';
    quote.querySelector('span').textContent = '';
  }
  if (replyDraft?.id === messageId) setReplyDraft(null);
  messages.querySelector(`[data-id="${CSS.escape(messageId)}"]`)?.remove();
  if (pendingRead === messageId) pendingRead = null;
});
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
