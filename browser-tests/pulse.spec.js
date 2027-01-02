import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

const password = 'local-browser-test-password';

async function register(page, username, path = '/') {
  await page.goto(path);
  await page.locator('#join-form').getByLabel('Логин', { exact: true }).fill(username);
  await page.locator('#join-form').getByLabel('Пароль', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Создать аккаунт', exact: true }).click();
  await expect(page.locator('#profile-name')).toHaveText(username);
}

test('an issuer creates a link and a guest can register through it', async ({ browser }) => {
  const host = await browser.newContext();
  const recipient = await browser.newContext();
  try {
    const issuer = await host.newPage();
    const guest = await recipient.newPage();
    const guestName = `invited_${randomUUID().slice(0, 8)}`;
    await register(issuer, process.env.PULSE_BROWSER_TEST_ISSUER);
    await issuer.getByRole('button', { name: 'Приглашения', exact: true }).click();
    await issuer.getByRole('button', { name: 'Создать ссылку', exact: true }).click();
    await expect(issuer.getByLabel('Новая ссылка')).toHaveValue(/\/#invite=[0-9a-f]{48}$/);
    const link = await issuer.getByLabel('Новая ссылка').inputValue();
    await register(guest, guestName, link);
    await expect(guest).toHaveURL('http://127.0.0.1:4173/');
    await issuer.getByRole('button', { name: 'Закрыть приглашения' }).click();
    await issuer.getByRole('button', { name: 'Приглашения', exact: true }).click();
    await expect(issuer.locator('#invite-list')).toContainText(`@${guestName}`);
  } finally {
    await host.close();
    await recipient.close();
  }
});

test('private messages survive connection loss, update live and link to quotes', async ({ browser }) => {
  const suffix = randomUUID().slice(0, 8);
  const alice = `alice_${suffix}`;
  const bob = `bob_${suffix}`;
  const sender = await browser.newContext();
  const receiver = await browser.newContext();
  try {
    const a = await sender.newPage();
    const b = await receiver.newPage();
    await register(a, alice);
    await register(b, bob);
    await a.getByRole('textbox', { name: 'Поиск по логину' }).fill(bob);
    await a.getByRole('button', { name: 'Найти', exact: true }).click();
    await a.locator('#search-results').getByRole('button', { name: `@${bob}`, exact: true }).click();
    await expect(a.locator('#room-title')).toHaveText(`@${bob}`);
    await receiver.setOffline(true);
    await a.getByRole('textbox', { name: 'Текст сообщения' }).fill('Браузерная проверка');
    await a.getByRole('button', { name: 'Отправить', exact: true }).click();
    await expect(a.getByText('Браузерная проверка', { exact: true })).toBeVisible();
    await receiver.setOffline(false);
    await b.reload();
    await b.locator('#dialogs').getByRole('button', { name: `@${alice}, непрочитанных: 1` }).click();
    const original = b.locator('.message').filter({ hasText: 'Браузерная проверка' });
    await expect(original).toBeVisible();
    await expect(a.getByText('Прочитано', { exact: true })).toBeVisible();
    await b.getByRole('button', { name: 'Поиск в чате', exact: true }).click();
    await b.getByRole('textbox', { name: 'Слово или фраза' }).fill('БРАУЗЕРНАЯ');
    await b.getByRole('dialog').getByRole('button', { name: 'Найти', exact: true }).click();
    await b.getByRole('dialog').getByRole('button', { name: /Браузерная проверка/ }).click();
    await expect(b.locator('.reply-highlight')).toContainText('Браузерная проверка');
    await original.getByRole('button', { name: 'Ответить', exact: true }).click();
    await expect(b.locator('#reply-preview')).toBeVisible();
    await b.getByRole('textbox', { name: 'Текст сообщения' }).fill('Ответ из браузера');
    await b.getByRole('button', { name: 'Отправить', exact: true }).click();
    const answer = a.locator('.message').filter({ hasText: 'Ответ из браузера' });
    await answer.locator('.message-quote').click();
    await expect(a.locator('.reply-highlight > div > p')).toHaveText('Браузерная проверка');
    await a.locator('.reply-highlight').getByRole('button', { name: 'Редактировать' }).click();
    await a.getByRole('dialog').getByLabel('Текст сообщения', { exact: true }).fill('Исправленное сообщение');
    await a.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(b.locator('.message-quote')).toContainText('Исправленное сообщение');
    const edited = a.locator('.message').filter({ has: a.getByRole('button', { name: 'Удалить', exact: true }) })
      .filter({ hasText: 'Исправленное сообщение' });
    await edited.getByRole('button', { name: 'Удалить', exact: true }).click();
    await a.getByRole('dialog').getByRole('button', { name: 'Удалить', exact: true }).click();
    await expect(b.locator('.message-quote')).toHaveText('Исходное сообщение удалено');
    await expect(b.locator('.message-quote')).toBeDisabled();
    await a.getByRole('button', { name: 'Заблокировать', exact: true }).click();
    await expect(a.getByRole('button', { name: 'Разблокировать', exact: true })).toBeVisible();
    await expect(b.getByRole('textbox', { name: 'Текст сообщения' })).toBeDisabled();
    await expect(b.locator('#dialog-block-status')).toHaveText('Отправка в этот диалог недоступна.');
    await expect(b.getByText('Ответ из браузера', { exact: true })).toBeVisible();
    await b.reload();
    await b.locator('#dialogs').getByRole('button', { name: `@${alice}`, exact: true }).click();
    await expect(b.getByRole('textbox', { name: 'Текст сообщения' })).toBeDisabled();
    await a.getByRole('button', { name: 'Разблокировать', exact: true }).click();
    await expect(b.getByRole('textbox', { name: 'Текст сообщения' })).toBeEnabled();
  } finally {
    await sender.close();
    await receiver.close();
  }
});

test('mobile account recovery keeps the new session usable', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    const page = await context.newPage();
    const name = `mobile_${randomUUID().slice(0, 8)}`;
    await register(page, name);
    await page.locator('#menu').click();
    await page.getByRole('button', { name: 'Настройки аккаунта' }).click();
    await page.getByLabel('Текущий пароль').fill(password);
    await page.getByRole('button', { name: 'Получить код восстановления' }).click();
    const codeField = page.getByLabel('Одноразовый код восстановления');
    await expect(codeField).toHaveValue(/^[0-9a-f]{48}$/);
    const code = await codeField.inputValue();
    await page.getByRole('button', { name: 'Закрыть', exact: true }).click();
    await page.getByRole('button', { name: 'Выйти', exact: true }).click();
    await page.getByRole('button', { name: 'Восстановить доступ', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Логин', { exact: true }).fill(name);
    await dialog.getByLabel('Код восстановления', { exact: true }).fill(code);
    await dialog.getByLabel('Новый пароль', { exact: true }).fill('browser-restored-password');
    await dialog.getByRole('button', { name: 'Восстановить доступ', exact: true }).click();
    await expect(page.locator('#profile-name')).toHaveText(name);
    await page.getByRole('textbox', { name: 'Текст сообщения' }).fill(`mobile check ${name}`);
    await page.getByRole('button', { name: 'Отправить', exact: true }).click();
    await expect(page.getByText(`mobile check ${name}`, { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  } finally {
    await context.close();
  }
});
