const socket = io({ autoConnect: false });
const $ = (selector) => document.querySelector(selector);
const welcome = $('#welcome');
const app = $('#app');
const messages = $('#messages');
const input = $('#message-input');
const searchDialog = $('#dialog-search');
const invitationDialog = $('#invite-dialog');
const fragment = new URLSearchParams(location.hash.slice(1));
const rawInvite = fragment.get('invite') || '';
let inviteCode = /^[0-9a-f]{48}$/i.test(rawInvite) ? rawInvite : null;
let inviteOnly = false;
let currentRoom = 'general';
let currentPeer = null;
let canSend = true;
let blockedByYou = false;
let blockRequest = 0;
let blockPending = false;
const blockButton = $('#toggle-dialog-block');
let navigation = 0;
let opening = false;
let bufferedEvents = [];
let historicalView = false;
const latestButton = $('#latest-messages');
let pendingSend = null;
let sending = false;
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
function time(value) { return new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' }).format(value); }
function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function createMessageElement(message) {
  if (visibleMessages.has(message.id)) return;
  const change = messageChanges.get(message.id);
  if (change?.deleted) return;
  if (change?.revision > (message.revision ?? 0)) message = { ...message, ...change };
  visibleMessages.add(message.id);
  const element = node('article', 'message');
  element.dataset.id = message.id;
  element.dataset.revision = message.revision ?? 0;
  const avatar = node('div', 'message-avatar', initials(message.name));
  if (/^#[0-9a-f]{6}$/i.test(message.color)) avatar.style.backgroundColor = message.color;
  const content = node('div');
  const head = node('div', 'message-head');
  head.append(node('strong', null, message.name), node('time', null, time(message.time)));
  const reactions = node('div', 'reactions');
  reactions.append(...reactionButtons(message.reactions));
  content.append(head, node('p', null, message.text), reactions);
  element.append(avatar, content);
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
  for (const button of element.querySelectorAll('[data-reply], [data-message-action="edit"], .reaction')) {
    button.disabled = !canSend;
  }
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
  return ['👍', '❤️', '🔥'].map((emoji) => {
    const count = Number(reactions[emoji]) || 0;
    const button = node('button', count ? 'reaction' : 'reaction empty', count ? `${emoji} ${count}` : emoji);
    button.type = 'button';
    button.dataset.emoji = emoji;
    button.disabled = !canSend;
    return button;
  });
}

function join(room, peer = null) {
  const request = ++navigation;
  opening = true;
  bufferedEvents = [];
  olderButton.disabled = true;
  socket.timeout(8000).emit(peer ? 'dialog:open' : 'join', peer ? { peer } : { room }, (error, result) => {
    if (request !== navigation) return;
    opening = false;
    olderButton.disabled = false;
    const queued = bufferedEvents;
    bufferedEvents = [];
    if (error || !result?.ok) {
      queued.forEach((apply) => apply());
      return toast(result?.error || 'Не удалось открыть переписку');
    }
    if (currentRoom !== result.room) {
      messageChanges.clear();
      setReplyDraft(null);
      if (messageManagement.open) messageManagement.close();
      if (searchDialog.open) searchDialog.close();
      input.value = '';
      input.style.height = 'auto';
      $('#counter').textContent = '0 / 1200';
      pendingSend = null;
    }
    currentRoom = result.room;
    currentPeer = result.peer;
    applyDialogPermissions(result);
    $('#open-dialog-search').hidden = !currentPeer;
    if (currentPeer && result.readThrough !== null) saveReceipt(currentRoom, result.readThrough);
    pendingRead = null;
    historyCursor = result.nextCursor;
    historicalView = false;
    latestButton.hidden = true;
    olderButton.hidden = !historyCursor;
    visibleMessages.clear();
    messages.replaceChildren();
    result.messages.forEach(drawMessage);
    queued.forEach((apply) => apply());
    messages.scrollTop = messages.scrollHeight;
    $('#room-title').textContent = currentPeer ? `@${currentPeer}` : currentRoom;
    $('#room-description').textContent = currentPeer ? 'Личная переписка' : descriptions[currentRoom];
    $('#typing').textContent = '';
    $('#online').textContent = result.online;
    input.placeholder = currentPeer ? `Сообщение для @${currentPeer}` : `Сообщение в #${currentRoom}`;
    document.querySelectorAll('.room').forEach((button) => {
      button.classList.toggle('active', button.dataset.room === currentRoom || Boolean(currentPeer && button.dataset.peer === currentPeer));
    });
    $('.sidebar').classList.remove('open');
    if (currentPeer) {
      refreshDialogs();
      void refreshBlockState();
    }
  });
}

function applyDialogPermissions(permissions) {
  blockedByYou = Boolean(permissions.blockedByYou);
  canSend = permissions.canSend !== false;
  $('#dialog-block-controls').hidden = !currentPeer;
  blockButton.textContent = blockedByYou ? 'Разблокировать' : 'Заблокировать';
  blockButton.disabled = blockPending;
  $('#dialog-block-status').textContent = blockedByYou ? 'Вы заблокировали этого пользователя.'
    : !canSend ? 'Отправка в этот диалог недоступна.' : '';
  input.disabled = !canSend;
  $('#message-form .send').disabled = !canSend;
  if (!canSend) {
    setReplyDraft(null);
    $('#typing').textContent = '';
  }
  for (const button of messages.querySelectorAll('[data-reply], [data-message-action="edit"], .reaction')) {
    button.disabled = !canSend;
  }
}

async function refreshBlockState() {
  if (!currentPeer || opening || !socket.connected) return;
  const request = ++blockRequest;
  const room = currentRoom;
  const version = navigation;
  try {
    const result = await socket.timeout(8000).emitWithAck('dialog:block-state', { room });
    if (result?.ok && request === blockRequest && version === navigation && room === currentRoom) {
      applyDialogPermissions(result);
    }
  } catch {
    // Reopening the conversation refreshes this state. The server still authorizes every write.
  }
}

blockButton.addEventListener('click', async () => {
  if (!currentPeer || opening || blockPending || !socket.connected) return;
  const version = navigation;
  blockPending = true;
  blockButton.disabled = true;
  try {
    const result = await socket.timeout(8000).emitWithAck('dialog:set-block', {
      room: currentRoom, blocked: !blockedByYou,
    });
    if (!result?.ok) throw new Error(result?.error || 'Не удалось изменить блокировку');
  } catch (error) {
    if (version === navigation) toast(error.message);
  } finally {
    blockPending = false;
    blockButton.disabled = false;
    await refreshBlockState();
  }
});
socket.on('dialog:block-changed', ({ room }) => {
  if (room === currentRoom) void refreshBlockState();
});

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
latestButton.addEventListener('click', () => join(currentRoom, currentPeer));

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
  if (replyButton && currentPeer && canSend && !opening) {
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
  if (quote && !quote.disabled) await jumpToMessage(quote.dataset.original);
});

async function jumpToMessage(messageId) {
  if (!currentPeer || opening || olderButton.disabled) return;
  const request = navigation;
  const jump = ++jumpRequest;
  const selector = `[data-id="${CSS.escape(messageId)}"]`;
  let original = messages.querySelector(selector);
  if (!original) {
    olderButton.disabled = true;
    try {
      const result = await socket.timeout(8000).emitWithAck('dialog:around', { room: currentRoom, messageId });
      if (request !== navigation || jump !== jumpRequest) return;
      if (!result?.ok) return toast(result?.error || 'Исходное сообщение недоступно');
      historicalView = true;
      latestButton.hidden = false;
      visibleMessages.clear();
      messages.replaceChildren(...result.messages.map(createMessageElement).filter(Boolean));
      historyCursor = result.nextCursor;
      olderButton.hidden = !historyCursor;
      original = messages.querySelector(selector);
    } catch {
      return toast('Не удалось найти исходное сообщение');
    } finally {
      if (request === navigation && jump === jumpRequest) olderButton.disabled = false;
    }
  }
  if (!original) return toast('Исходное сообщение недоступно');
  highlightedMessage?.classList.remove('reply-highlight');
  highlightedMessage = original;
  original.classList.add('reply-highlight');
  original.tabIndex = -1;
  original.focus({ preventScroll: true });
  original.scrollIntoView({ block: 'center' });
}

let searchRequest = 0;
let searchedQuery = '';
let searchCursor = null;
const searchMatches = $('#dialog-search-matches');
const searchStatus = $('#dialog-search-status');
const moreMatches = $('#dialog-search-more');
$('#open-dialog-search').addEventListener('click', () => {
  if (!currentPeer || opening) return;
  searchedQuery = '';
  searchCursor = null;
  $('#dialog-query').value = '';
  searchMatches.replaceChildren();
  searchStatus.textContent = '';
  moreMatches.hidden = true;
  searchDialog.showModal();
  $('#dialog-query').focus();
});
searchDialog.addEventListener('close', () => { searchRequest++; });

async function searchConversation(append = false) {
  if (!currentPeer || !socket.connected || opening || append && !searchCursor) return;
  const query = append ? searchedQuery : $('#dialog-query').value.trim();
  if (query.length < 2) {
    searchStatus.textContent = 'Введите хотя бы два символа';
    return;
  }
  const request = ++searchRequest;
  const room = currentRoom;
  const before = append ? searchCursor : null;
  if (!append) {
    searchMatches.replaceChildren();
    searchCursor = null;
  }
  moreMatches.hidden = true;
  searchStatus.textContent = 'Ищем…';
  try {
    const result = await socket.timeout(8000).emitWithAck('dialog:search', { room, query, before });
    if (request !== searchRequest || !searchDialog.open || room !== currentRoom) return;
    if (!result?.ok) throw new Error(result?.error || 'Поиск недоступен');
    searchedQuery = query;
    searchCursor = result.nextCursor;
    for (const match of result.matches) {
      const item = node('li');
      const resultButton = node('button', 'secondary-button feature-result');
      resultButton.type = 'button';
      resultButton.dataset.searchMessage = match.id;
      resultButton.append(node('small', null, `@${match.name} · ${time(Number(match.time))}`), node('span', null, match.excerpt));
      item.append(resultButton);
      searchMatches.append(item);
    }
    searchStatus.textContent = searchMatches.children.length ? '' : 'Сообщения не найдены';
  } catch (error) {
    if (request === searchRequest) searchStatus.textContent = error.message;
  } finally {
    if (request === searchRequest) moreMatches.hidden = !searchCursor;
  }
}

$('#dialog-search-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void searchConversation();
});
moreMatches.addEventListener('click', () => searchConversation(true));
searchMatches.addEventListener('click', (event) => {
  const item = event.target.closest('[data-search-message]');
  if (!item) return;
  searchDialog.close();
  void jumpToMessage(item.dataset.searchMessage);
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

function enter(canInvite = false) {
  welcome.classList.add('hidden'); app.classList.remove('hidden');
  $('#open-invites').hidden = !canInvite;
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

function showRegistration() {
  $('#register-account').hidden = inviteOnly && !inviteCode;
  $('#welcome-intro').textContent = inviteCode
    ? 'У вас есть приглашение. Выберите логин и пароль для нового аккаунта.'
    : inviteOnly ? 'Войдите в Pulse. Для создания аккаунта нужна ссылка-приглашение.'
      : 'Войдите или создайте аккаунт, чтобы присоединиться к чату.';
}

const inviteStatus = $('#invite-status');
const inviteLink = $('#invite-link');
let inviteBusy = false;
function setInviteBusy(value) {
  inviteBusy = value;
  invitationDialog.querySelectorAll('#create-invite, [data-revoke-invite]').forEach((button) => { button.disabled = value; });
}

async function loadInvites() {
  const { invites } = await accountRequest('invite-list', {});
  if (!invitationDialog.open) return;
  const labels = { active: 'Действует', used: 'Использовано', revoked: 'Отозвано', expired: 'Истекло' };
  const date = new Intl.DateTimeFormat('ru', { dateStyle: 'short', timeStyle: 'short' });
  $('#invite-list').replaceChildren(...invites.map((invite) => {
    const row = node('li', 'invite-item');
    const summary = node('div');
    summary.append(node('div', null, labels[invite.status]),
      node('small', null, invite.usedBy ? `Аккаунт @${invite.usedBy}` : `До ${date.format(new Date(invite.expiresAt))}`));
    row.append(summary);
    if (invite.status === 'active') {
      const revoke = node('button', 'secondary-button', 'Отозвать');
      revoke.type = 'button';
      revoke.dataset.revokeInvite = invite.id;
      row.append(revoke);
    }
    return row;
  }));
}

async function manageInvites(work) {
  if (inviteBusy) return;
  setInviteBusy(true);
  inviteStatus.textContent = '';
  try {
    await work();
    await loadInvites();
  } catch (error) {
    inviteStatus.textContent = error.message;
  } finally {
    setInviteBusy(false);
  }
}

$('#open-invites').addEventListener('click', () => {
  invitationDialog.showModal();
  $('#invite-list').replaceChildren();
  void manageInvites(async () => {});
});
invitationDialog.addEventListener('close', () => {
  inviteLink.value = '';
  $('#invite-link-panel').hidden = true;
});
$('#create-invite').addEventListener('click', () => manageInvites(async () => {
  const { inviteCode: issued } = await accountRequest('invite-create', {});
  if (!invitationDialog.open) return;
  const link = new URL('/', location.origin);
  link.hash = new URLSearchParams({ invite: issued }).toString();
  inviteLink.value = link.href;
  $('#invite-link-panel').hidden = false;
}));
$('#copy-invite').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(inviteLink.value);
    inviteStatus.textContent = 'Ссылка скопирована';
  } catch {
    inviteLink.focus();
    inviteLink.select();
    inviteStatus.textContent = 'Скопируйте выделенную ссылку';
  }
});
$('#invite-list').addEventListener('click', (event) => {
  const item = event.target.closest('[data-revoke-invite]');
  if (!item) return;
  void manageInvites(async () => {
    await accountRequest('invite-revoke', { id: item.dataset.revokeInvite });
    inviteLink.value = '';
    $('#invite-link-panel').hidden = true;
  });
});

const accountDialog = $('#account-dialog');
let recoveryMode = false;
let accountSaving = false;

function showAccountDialog(recovering) {
  recoveryMode = recovering;
  $('#account-dialog-title').textContent = recovering ? 'Восстановить доступ' : 'Настройки аккаунта';
  $('#recover-name-field').hidden = !recovering;
  $('#recover-code-field').hidden = !recovering;
  $('#current-password-field').hidden = recovering;
  $('#issue-recovery-code').hidden = recovering;
  $('#save-account').textContent = recovering ? 'Восстановить доступ' : 'Сменить пароль';
  $('#recover-name').value = recovering ? $('#name').value : '';
  for (const id of ['#recover-code', '#current-password', '#new-password', '#issued-code-value']) $(id).value = '';
  $('#issued-code').hidden = true;
  $('#account-dialog-status').textContent = '';
  accountDialog.showModal();
  $(recovering ? '#recover-name' : '#current-password').focus();
}

$('#recover-account').addEventListener('click', () => showAccountDialog(true));
$('#account-settings').addEventListener('click', () => showAccountDialog(false));
$('#close-account-dialog').addEventListener('click', () => accountDialog.close());
accountDialog.addEventListener('close', () => {
  for (const id of ['#recover-code', '#current-password', '#new-password', '#issued-code-value']) $(id).value = '';
  $('#issued-code').hidden = true;
});

async function updateAccount(action, data) {
  if (accountSaving) return;
  accountSaving = true;
  const controls = [$('#issue-recovery-code'), $('#save-account'), $('#close-account-dialog')];
  controls.forEach((control) => { control.disabled = true; });
  const status = $('#account-dialog-status');
  status.textContent = '';
  try {
    const result = await accountRequest(action, data);
    if (result.recoveryCode && accountDialog.open) {
      $('#issued-code-value').value = result.recoveryCode;
      $('#issued-code').hidden = false;
      $('#current-password').value = '';
      $('#issued-code-value').focus();
      $('#issued-code-value').select();
    } else if (!result.recoveryCode) {
      location.reload();
    }
  } catch (error) {
    status.textContent = error.message;
  } finally {
    accountSaving = false;
    controls.forEach((control) => { control.disabled = false; });
  }
}

accountDialog.addEventListener('cancel', (event) => {
  if (accountSaving) event.preventDefault();
});
$('#issue-recovery-code').addEventListener('click', () => {
  if (!$('#current-password').value) {
    $('#account-dialog-status').textContent = 'Введите текущий пароль';
    return;
  }
  updateAccount('recovery-code', { password: $('#current-password').value });
});
$('#account-settings-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const newPassword = $('#new-password').value;
  if (newPassword.length < 12) {
    $('#account-dialog-status').textContent = 'Новый пароль должен содержать хотя бы 12 символов';
    return;
  }
  if (recoveryMode) {
    updateAccount('reset', { name: $('#recover-name').value, recoveryCode: $('#recover-code').value, newPassword });
  } else {
    updateAccount('password', { password: $('#current-password').value, newPassword });
  }
});

$('#join-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const buttons = [...event.currentTarget.querySelectorAll('button')];
  buttons.forEach((button) => { button.disabled = true; });
  const status = $('#account-status');
  status.textContent = '';
  try {
    const action = event.submitter?.value || 'login';
    const result = await accountRequest(action, {
      name: $('#name').value, password: $('#password').value,
      ...(action === 'register' && inviteCode ? { inviteCode } : {}),
    });
    currentName = result.name;
    $('#password').value = '';
    if (action === 'register' && inviteCode) {
      inviteCode = null;
      history.replaceState(null, '', location.pathname + location.search);
      showRegistration();
    }
    enter(result.canInvite);
  } catch (error) {
    status.textContent = error.message;
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
  }
});

$('#message-form').addEventListener('submit', (event) => {
  event.preventDefault(); const text = input.value.trim(); if (!text) return;
  if (opening || !socket.connected) return toast('Дождитесь подключения к переписке');
  if (!canSend) return toast('Отправка в этот диалог недоступна');
  if (sending) return;
  const draft = input.value;
  const destination = currentRoom;
  const reply = replyDraft;
  const replyTo = reply?.id ?? null;
  if (!pendingSend || pendingSend.room !== destination || pendingSend.text !== text || pendingSend.replyTo !== replyTo) {
    pendingSend = { room: destination, text, replyTo, requestId: crypto.randomUUID() };
  }
  const payload = pendingSend;
  sending = true;
  socket.timeout(8000).emit('message', payload, (error, result) => {
    sending = false;
    if (error || !result?.ok) {
      if (result?.code === 'dialog_unavailable') void refreshBlockState();
      return toast(result?.error || 'Отправка не подтверждена. Можно повторить.');
    }
    if (pendingSend === payload) pendingSend = null;
    if (currentRoom !== destination || input.value !== draft) return;
    if (replyDraft === reply) setReplyDraft(null);
    input.value = '';
    input.style.height = 'auto';
    $('#counter').textContent = '0 / 1200';
    socket.emit('typing', false);
    if (historicalView) join(currentRoom, currentPeer);
  });
});

input.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); $('#message-form').requestSubmit(); } });
let typingSentAt = 0;
input.addEventListener('input', () => {
  input.style.height = 'auto'; input.style.height = `${input.scrollHeight}px`; $('#counter').textContent = `${input.value.length} / 1200`;
  if (Date.now() - typingSentAt >= 900) {
    socket.emit('typing', true);
    typingSentAt = Date.now();
  }
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => {
    typingSentAt = 0;
    socket.emit('typing', false);
  }, 900);
});

$('#rooms').addEventListener('click', (event) => { const button = event.target.closest('.room'); if (button) join(button.dataset.room); });
messages.addEventListener('click', (event) => { const button = event.target.closest('.reaction'); if (button && canSend) socket.emit('react', { messageId: button.closest('.message').dataset.id, emoji: button.dataset.emoji }); });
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

function onRoomEvent(event, apply) {
  socket.on(event, (payload) => {
    if (opening) {
      if (bufferedEvents.length < 1000) bufferedEvents.push(() => apply(payload));
      return;
    }
    apply(payload);
  });
}

onRoomEvent('message', (message) => {
  if (message.room !== currentRoom) return;
  if (historicalView) return;
  drawMessage(message);
  if (currentPeer && message.name !== currentName) {
    pendingRead = message.id;
    markVisibleMessagesRead();
  }
});
socket.on('dialogs:changed', refreshDialogs);
onRoomEvent('message:edited', ({ room, messageId, text, revision }) => {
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
onRoomEvent('message:deleted', ({ room, messageId }) => {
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
socket.on('typing', ({ room, name, active }) => {
  if (room === currentRoom) $('#typing').textContent = active ? `${name} печатает…` : '';
});
onRoomEvent('reaction', ({ room, messageId, reactions }) => {
  if (room !== currentRoom) return;
  const target = messages.querySelector(`[data-id="${CSS.escape(messageId)}"] .reactions`);
  if (target) target.replaceChildren(...reactionButtons(reactions));
});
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
  if (reason === 'io server disconnect' && !accountSaving) location.reload();
});

fetch('/api/account').then(async (response) => {
  if (!response.ok) throw new Error('Сервис временно недоступен');
  const account = await response.json();
  inviteOnly = account.inviteOnly;
  showRegistration();
  if (account.name) {
    currentName = account.name;
    enter(account.canInvite);
  }
}).catch(() => toast('Не удалось проверить сессию'));

function toast(text) { const node = $('#toast'); node.textContent = text; node.classList.add('show'); setTimeout(() => node.classList.remove('show'), 2400); }
