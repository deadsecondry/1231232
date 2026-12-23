'use strict';

/**
 * Мультиаккаунтный Discord selfbot с локальной веб-панелью.
 *
 * !!! ВНИМАНИЕ !!!
 * Использование selfbot (автоматизация пользовательского аккаунта) НАРУШАЕТ
 * Discord Terms of Service (https://discord.com/terms) и может привести
 * к блокировке аккаунтов. Код предоставлен исключительно в образовательных целях.
 *
 * Что и как используется из discord.js-selfbot-youtsuho-v13@3.7.8 (проверено по исходникам):
 *   - message.clickButton(customId) — нажатие кнопки СТРОГО по customId (не по label!),
 *     возвращает Promise<Message | Modal>; при отсутствии ответа за 5 секунд — reject.
 *   - Modal#components -> MessageActionRow[] -> TextInputComponent (label, customId, setValue()).
 *   - Modal#reply() — отправка модалки, возвращает Promise<Message | Modal>.
 *   - событие client 'interactionModalCreate' — приход открывшейся модалки.
 *   - прокси: ws.agent (ProxyAgent из proxy-agent@6, поддерживает http/https/socks4/socks5)
 *     + http.agent (строка/URL прокси для undici; undici понимает только http/https-прокси).
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const { Client } = require('discord.js-selfbot-youtsuho-v13');
const { ProxyAgent } = require('proxy-agent');
const { startWebServer } = require('./web');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const TOKENS_PATH = path.join(__dirname, 'tokens.txt');
const PROXIES_PATH = path.join(__dirname, 'proxies.txt');

const MAX_LOGS = 200;
const LOGIN_TIMEOUT_MS = 60_000; // сколько ждём логин одного аккаунта
const START_WAIT_MS = 60_000; // сколько ждём появления хотя бы одного online-аккаунта на старте цикла

// ---------------------------------------------------------------------------
// Состояние процесса
// ---------------------------------------------------------------------------

let config = null;
const accounts = [];
const logs = [];

let rotationIndex = 0; // индекс (0-based) следующего аккаунта для отправки
let cycleGeneration = 0; // "поколение" цикла: старые таймеры/тики игнорируются
let cycleTimer = null;
let nextSendAt = null; // timestamp (ms) следующей плановой отправки
let cycleRunning = false;
let webServer = null;

// ---------------------------------------------------------------------------
// Логирование (в памяти, максимум MAX_LOGS записей)
// ---------------------------------------------------------------------------

function timestamp(date = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

/**
 * Добавить запись в лог.
 * @param {number} tokenIndex 1-based индекс аккаунта; 0 — системные события.
 * @param {string} action SENT / BUTTON_CLICKED / MODAL_SUBMITTED / WEB_SENT / CONFIG_RELOADED / WAITING_NEXT / ERROR / ...
 * @param {string} detail
 */
function addLog(tokenIndex, action, detail) {
  const time = timestamp();
  const line = `[${time}][token#${tokenIndex}] ${action} -> ${detail}`;
  const entry = { time, token: tokenIndex, action, detail: String(detail ?? ''), line };
  logs.push(entry);
  if (logs.length > MAX_LOGS) logs.shift();
  console.log(line);
  return entry;
}

// ---------------------------------------------------------------------------
// Утилиты
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.round(Number(ms) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m < 60) return s ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return mm ? `${h}h ${mm}m` : `${h}h`;
}

function maskProxy(proxyUrl) {
  try {
    const u = new URL(proxyUrl);
    if (u.username || u.password) {
      u.username = '***';
      u.password = '***';
    }
    return u.toString().replace(/\/$/, '');
  } catch {
    return String(proxyUrl);
  }
}

/** "ip:port" -> "http://ip:port"; URL с протоколом оставляем как есть. */
function normalizeProxy(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  return `http://${value}`;
}

function readLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'));
}

// ---------------------------------------------------------------------------
// Конфигурация
// ---------------------------------------------------------------------------

/**
 * Проверяет и нормализует конфиг. Бросает Error с понятным текстом при ошибке.
 */
function validateAndNormalizeConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('config должен быть JSON-объектом');
  }
  if (!Array.isArray(raw.targets)) {
    throw new Error('"targets" должен быть массивом');
  }

  const targets = raw.targets.map((t, i) => {
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
      throw new Error(`targets[${i}] должен быть объектом`);
    }
    const channelId = String(t.channelId ?? '').trim();
    if (!channelId) throw new Error(`targets[${i}].channelId обязателен`);
    return {
      id: String(t.id ?? `target-${i + 1}`).trim() || `target-${i + 1}`,
      guildId: String(t.guildId ?? '').trim(),
      channelId,
      message: String(t.message ?? ''),
      useButton: Boolean(t.useButton),
      buttonLabel: String(t.buttonLabel ?? ''),
      modalInputLabel: String(t.modalInputLabel ?? ''),
      modalInputValue: String(t.modalInputValue ?? ''),
    };
  });

  const delay = Number(raw.delayBetweenAccountsMs);
  if (!Number.isFinite(delay) || delay < 0) {
    throw new Error('"delayBetweenAccountsMs" должен быть неотрицательным числом');
  }

  const webPort = Number(raw.webPort ?? 3000);
  if (!Number.isInteger(webPort) || webPort < 1 || webPort > 65535) {
    throw new Error('"webPort" должен быть целым числом от 1 до 65535');
  }

  return {
    targets,
    delayBetweenAccountsMs: Math.floor(delay),
    webPort,
  };
}

function loadConfigFromDisk() {
  if (!fs.existsSync(CONFIG_PATH)) {
    const def = { targets: [], delayBetweenAccountsMs: 1_200_000, webPort: 3000 };
    fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(def, null, 2)}\n`, 'utf8');
    return def;
  }
  const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`config.json: некорректный JSON (${err.message})`);
  }
  return validateAndNormalizeConfig(parsed);
}

/**
 * Сохранение конфига из веб-панели: валидация -> запись в config.json ->
 * горячая перезагрузка цикла ротации. Веб-сервер на новом порту перезапускает web.js.
 */
function handleConfigSave(raw) {
  let normalized;
  try {
    normalized = validateAndNormalizeConfig(raw);
  } catch (err) {
    err.statusCode = 400;
    throw err;
  }

  const prevPort = config.webPort;
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
  config = normalized;

  addLog(
    0,
    'CONFIG_RELOADED',
    `targets=${normalized.targets.length}, delay=${formatDuration(normalized.delayBetweenAccountsMs)} (${normalized.delayBetweenAccountsMs}ms), webPort=${normalized.webPort}`,
  );

  // Горячая перезагрузка: останавливаем текущий таймер и запускаем цикл заново.
  startCycle();

  return { config: normalized, portChanged: normalized.webPort !== prevPort };
}

// ---------------------------------------------------------------------------
// Клиенты и прокси
// ---------------------------------------------------------------------------

/**
 * Создаёт клиент. Прокси применяется так:
 *   - ws.agent:  ProxyAgent (proxy-agent@6) — прокси для WebSocket-шлюза (свой у каждого клиента);
 *   - http.agent: строка URL прокси — библиотека сама создаёт undici ProxyAgent для REST.
 *
 * ВНИМАНИЕ (особенность библиотеки 3.7.8): в src/rest/APIRequest.js undici-агент хранится
 * в модульной переменной и создаётся один раз на процесс. Поэтому при РАЗНЫХ прокси у
 * разных аккаунтов REST-запросы всех клиентов могут пойти через прокси того клиента,
 * который первым выполнил REST-запрос. WebSocket-соединение при этом у каждого клиента
 * идёт через свой прокси. Для полной изоляции REST по аккаунтам нужны отдельные процессы.
 */
function createClient(proxyUrl) {
  if (!proxyUrl) return new Client();

  const wsAgent = new ProxyAgent({ getProxyForUrl: () => proxyUrl });
  const options = { ws: { agent: wsAgent } };

  // undici (REST-слой библиотеки) умеет работать только с http/https-прокси.
  // Для socks4/socks5 передаём только ws.agent (gateway через прокси).
  if (/^https?:\/\//i.test(proxyUrl)) {
    options.http = { agent: proxyUrl };
  }

  return new Client(options);
}

/**
 * Проверяет прокси реальным HTTPS-запросом к Discord через него.
 * Поддерживаются http://, https://, socks4://, socks5:// (через proxy-agent).
 * @param {string} proxyUrl
 * @param {number} timeoutMs
 * @returns {Promise<boolean>} true — прокси работает, false — недоступен/ошибка
 */
function checkProxy(proxyUrl, timeoutMs = 7_000) {
  return new Promise(resolve => {
    let agent;
    try {
      agent = new ProxyAgent({ getProxyForUrl: () => proxyUrl });
    } catch {
      return resolve(false);
    }

    let done = false;
    const finish = ok => {
      if (done) return;
      done = true;
      try {
        agent.destroy();
      } catch {}
      resolve(ok);
    };

    const req = https.request(
      {
        host: 'discord.com',
        port: 443,
        path: '/api/v9/gateway',
        method: 'GET',
        agent,
        headers: { 'User-Agent': 'Mozilla/5.0' },
      },
      res => {
        res.resume();
        // Любой ответ < 500 означает, что прокси реально достучался до Discord.
        finish(Boolean(res.statusCode && res.statusCode < 500));
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', () => finish(false));
    req.end();
  });
}

/**
 * Сканирует список прокси и выдаёт каждому аккаунту свой рабочий прокси.
 * Нерабочие прокси пропускаются. Аккаунты, которым прокси не досталось,
 * остаются offline (цикл их пропускает).
 * @param {Array} list аккаунты
 * @param {string[]} proxyLines строки из proxies.txt
 */
async function assignWorkingProxies(list, proxyLines) {
  const queue = proxyLines.map(normalizeProxy).filter(Boolean);
  const pending = list.slice();
  const concurrency = 30;

  if (!queue.length || !pending.length) return;

  addLog(0, 'PROXY_SCAN', `проверяю прокси: всего ${queue.length}, нужно рабочих: ${pending.length} (параллельно ${concurrency})`);

  let checked = 0;
  let working = 0;
  let stopped = false;

  async function worker() {
    while (!stopped && pending.length) {
      const proxy = queue.shift();
      if (!proxy) {
        stopped = true;
        return;
      }

      const ok = await checkProxy(proxy);
      checked++;

      if (ok && pending.length) {
        working++;
        const acc = pending.shift();
        acc.proxy = proxy;
        addLog(acc.index, 'PROXY_CHECK', `рабочий прокси ${maskProxy(proxy)} назначен token#${acc.index} (проверено ${checked})`);
        if (!pending.length) {
          stopped = true;
          return;
        }
      }

      if (checked % 25 === 0) {
        addLog(0, 'PROXY_SCAN', `проверено ${checked}, рабочих ${working}, осталось аккаунтов ${pending.length}`);
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, () => worker());
  await Promise.all(workers);

  for (const acc of pending) {
    acc.online = false;
    acc.lastError = 'no working proxy';
    addLog(acc.index, 'ERROR', 'рабочий прокси не найден — аккаунт пропущен');
  }

  addLog(0, 'PROXY_SCAN', `готово: проверено ${checked}, рабочих ${working}, без прокси ${pending.length}`);
}

async function loginAccount(acc) {
  let client;
  try {
    client = createClient(acc.proxy);
  } catch (err) {
    acc.online = false;
    acc.lastError = `proxy error: ${err?.message || err}`;
    const mode = acc.proxy ? `proxy ${maskProxy(acc.proxy)}` : 'direct';
    addLog(acc.index, 'ERROR', `не удалось создать клиента (${mode}): ${acc.lastError}`);
    return;
  }

  acc.client = client;

  client.on('ready', () => {
    acc.online = true;
    acc.lastError = null;
    const name = client.user?.tag ?? client.user?.username ?? 'unknown';
    const mode = acc.proxy ? `proxy ${maskProxy(acc.proxy)}` : 'direct';
    addLog(acc.index, 'READY', `logged in as ${name} (${mode})`);
  });

  client.on('shardDisconnect', event => {
    acc.online = false;
    addLog(acc.index, 'ERROR', `gateway disconnected (code ${event?.code ?? '?'})`);
  });

  client.on('shardReconnecting', () => {
    acc.online = false;
  });

  client.on('shardResume', () => {
    acc.online = true;
    addLog(acc.index, 'READY', 'gateway session resumed');
  });

  client.on('error', err => {
    acc.lastError = err?.message || String(err);
    addLog(acc.index, 'ERROR', `client error: ${acc.lastError}`);
  });

  client.on('warn', msg => {
    addLog(acc.index, 'WARN', String(msg));
  });

  try {
    await withTimeout(client.login(acc.token), LOGIN_TIMEOUT_MS, `login timeout (${LOGIN_TIMEOUT_MS / 1000}s)`);
  } catch (err) {
    // Невалидный токен / ошибка прокси / таймаут — логируем и пропускаем аккаунт.
    acc.online = false;
    acc.lastError = err?.message || String(err);
    addLog(acc.index, 'ERROR', `login failed: ${acc.lastError}`);
  }
}

// ---------------------------------------------------------------------------
// Отправка сообщений, кнопки и модалки
// ---------------------------------------------------------------------------

async function getChannel(client, channelId) {
  let channel = client.channels.cache.get(channelId);
  if (!channel) {
    channel = await client.channels.fetch(channelId);
  }
  if (!channel) throw new Error(`канал ${channelId} не найден`);
  if (typeof channel.send !== 'function') throw new Error(`канал ${channelId} не поддерживает отправку сообщений`);
  return channel;
}

/** Рекурсивно собирает кнопки (включая Components V2: Container / Section). */
function collectButtons(components, out = []) {
  if (!Array.isArray(components)) return out;
  for (const component of components) {
    if (!component) continue;
    if (component.type === 'BUTTON') out.push(component);
    if (Array.isArray(component.components)) collectButtons(component.components, out);
    if (component.accessory) collectButtons([component.accessory], out);
  }
  return out;
}

/** Рекурсивно собирает текстовые поля модалки (TextInputComponent). */
function collectTextInputs(components, out = []) {
  if (!Array.isArray(components)) return out;
  for (const component of components) {
    if (!component) continue;
    if (component.type === 'TEXT_INPUT') out.push(component);
    if (Array.isArray(component.components)) collectTextInputs(component.components, out);
    if (component.accessory) collectTextInputs([component.accessory], out);
  }
  return out;
}

function findButtonInMessage(message, label) {
  const wanted = String(label ?? '').trim();
  const buttons = collectButtons(message.components);
  if (!wanted) return buttons.find(b => !b.disabled) || null;

  const exact = buttons.find(b => {
    if (b.disabled) return false;
    const text = String(b.label ?? '').trim();
    const customId = String(b.customId ?? b.custom_id ?? '');
    return text === wanted || customId === wanted;
  });
  if (exact) return exact;

  const lower = wanted.toLowerCase();
  return buttons.find(b => !b.disabled && String(b.label ?? '').trim().toLowerCase() === lower) || null;
}

async function findMessageWithButton(channel, buttonLabel) {
  const fetched = await channel.messages.fetch({ limit: 50 });
  const map = new Map();
  for (const msg of fetched.values()) map.set(msg.id, msg);
  if (channel.messages.cache) {
    for (const msg of channel.messages.cache.values()) {
      if (!map.has(msg.id)) map.set(msg.id, msg);
    }
  }
  const messages = [...map.values()].sort((a, b) => b.createdTimestamp - a.createdTimestamp);
  for (const message of messages) {
    const button = findButtonInMessage(message, buttonLabel);
    if (button) return { message, button };
  }
  return null;
}

/**
 * Заполняет и отправляет модалку.
 * Modal#components -> MessageActionRow[] -> TextInputComponent (label, customId, setValue).
 */
async function submitModal(acc, modal, target) {
  const inputs = collectTextInputs(modal.components);
  if (!inputs.length) {
    addLog(acc.index, 'ERROR', 'в модалке нет текстовых полей (TextInput)');
    return;
  }

  const wanted = String(target.modalInputLabel ?? '').trim();
  let field = null;
  if (wanted) {
    const lower = wanted.toLowerCase();
    field =
      inputs.find(i => String(i.label ?? '').trim() === wanted) ||
      inputs.find(i => String(i.customId ?? i.custom_id ?? '') === wanted) ||
      inputs.find(i => String(i.label ?? '').trim().toLowerCase() === lower) ||
      inputs.find(i => String(i.customId ?? i.custom_id ?? '').toLowerCase() === lower);
  } else {
    field = inputs[0];
  }

  if (!field) {
    const available = inputs.map(i => `${i.label ?? '?'} (${i.customId ?? i.custom_id ?? '?'})`).join(', ');
    addLog(acc.index, 'ERROR', `поле "${wanted}" не найдено в модалке; доступные: ${available}`);
    return;
  }

  try {
    field.setValue(String(target.modalInputValue ?? ''));
  } catch (err) {
    addLog(acc.index, 'ERROR', `не удалось заполнить поле модалки: ${err?.message || err}`);
    return;
  }

  let replyPromise;
  try {
    // Modal#reply() синхронно отправляет POST и возвращает Promise<Message | Modal>.
    replyPromise = modal.reply();
  } catch (err) {
    addLog(acc.index, 'ERROR', `modal submit failed: ${err?.message || err}`);
    return;
  }

  addLog(acc.index, 'MODAL_SUBMITTED', `field="${field.label ?? field.customId ?? '?'}", modal=${modal.customId ?? '?'}`);

  try {
    await replyPromise;
  } catch (err) {
    // Запрос уже отправлен; сюда попадаем, если Discord не подтвердил ответ за 5 секунд.
    addLog(acc.index, 'ERROR', `modal reply not confirmed: ${err?.message || err}`);
  }
}

/**
 * Находит сообщение с кнопкой buttonLabel в канале, нажимает кнопку и
 * (если открылась модалка) заполняет и отправляет её.
 *
 * ВАЖНО: Message#clickButton в этой версии библиотеки принимает customId кнопки,
 * поэтому сначала ищем кнопку по label, а затем передаём её customId.
 */
async function clickButtonAndSubmitModal(acc, channel, target) {
  const client = acc.client;
  const label = String(target.buttonLabel ?? '').trim();

  const found = await findMessageWithButton(channel, label);
  if (!found) {
    const buttonName = label || '(любая)';
    addLog(acc.index, 'ERROR', `button "${buttonName}" не найдена в канале ${channel.id}`);
    return;
  }

  const { message, button } = found;
  const customId = button.customId ?? button.custom_id;
  if (!customId) {
    addLog(acc.index, 'ERROR', `у кнопки "${button.label ?? ''}" отсутствует customId`);
    return;
  }

  // Модалка приходит либо как результат промиса clickButton (совпадение nonce),
  // либо событием interactionModalCreate. Ловим оба варианта.
  let modalFromEvent = null;
  const onModal = modal => {
    if (!modalFromEvent) modalFromEvent = modal;
  };
  client.on('interactionModalCreate', onModal);

  let result = null;
  let clickError = null;
  try {
    result = await message.clickButton(customId);
  } catch (err) {
    clickError = err;
  } finally {
    client.off('interactionModalCreate', onModal);
  }

  if (clickError) {
    addLog(acc.index, 'ERROR', `button click failed: ${clickError?.message || clickError}`);
  } else {
    addLog(acc.index, 'BUTTON_CLICKED', `label="${button.label ?? ''}", customId=${customId}, message=${message.id}`);
  }

  const modal = result && result.isMessage === false ? result : modalFromEvent;
  if (!modal) {
    if (!clickError) {
      const reason = result && result.isMessage ? 'в ответ пришло сообщение, а не модалка' : 'модалка не открылась за 5 секунд';
      addLog(acc.index, 'ERROR', `modal not opened: ${reason}`);
    }
    return;
  }

  await submitModal(acc, modal, target);
}

async function processTarget(acc, target) {
  const channelId = String(target.channelId ?? '').trim();
  if (!channelId) throw new Error('у target пустой channelId');

  const channel = await getChannel(acc.client, channelId);

  // 1. Обычное сообщение
  const sent = await channel.send(String(target.message ?? ''));
  addLog(acc.index, 'SENT', `channel ${channelId}, message id ${sent?.id ?? '?'}`);

  // 2. Кнопка + модалка (ошибки кнопки/модалки не должны ронять цикл)
  if (target.useButton) {
    try {
      await clickButtonAndSubmitModal(acc, channel, target);
    } catch (err) {
      addLog(acc.index, 'ERROR', `button/modal failed: ${err?.message || err}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Бесконечная ротация аккаунтов (round-robin)
// ---------------------------------------------------------------------------

function pickNextAccount() {
  const total = accounts.length;
  for (let i = 0; i < total; i++) {
    const idx = (rotationIndex + i) % total;
    const acc = accounts[idx];
    if (acc.online && acc.client) return { acc, idx };
  }
  return null;
}

async function waitForAnyOnline(gen, maxMs) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (gen !== cycleGeneration) return;
    if (accounts.some(a => a.online)) return;
    await sleep(500);
  }
  if (gen === cycleGeneration) {
    addLog(0, 'ERROR', `за ${Math.round(maxMs / 1000)}с ни один аккаунт не стал online`);
  }
}

function scheduleNext(gen, delay) {
  nextSendAt = Date.now() + delay;
  cycleTimer = setTimeout(() => {
    if (gen !== cycleGeneration) return;
    tick(gen).catch(err => addLog(0, 'ERROR', `tick crash: ${err?.stack || err}`));
  }, delay);
}

/**
 * Один шаг цикла: отправить сообщение со следующего online-аккаунта,
 * затем выдержать delayBetweenAccountsMs и запланировать следующий шаг.
 * При ошибке отправки — лог и всё равно ожидание delayBetweenAccountsMs.
 */
async function tick(gen) {
  cycleTimer = null;
  if (gen !== cycleGeneration) return;

  const delay = config.delayBetweenAccountsMs;

  if (!accounts.length) {
    addLog(0, 'ERROR', 'tokens.txt пуст — отправлять некому');
    scheduleNext(gen, delay);
    return;
  }
  if (!config.targets.length) {
    addLog(0, 'ERROR', 'в config.json нет targets');
    scheduleNext(gen, delay);
    return;
  }

  const picked = pickNextAccount();
  if (!picked) {
    addLog(0, 'ERROR', 'нет online-аккаунтов — пропускаю раунд');
    scheduleNext(gen, delay);
    return;
  }

  const { acc, idx } = picked;
  rotationIndex = (idx + 1) % accounts.length;

  try {
    for (const target of config.targets) {
      if (gen !== cycleGeneration) return; // конфиг перезагрузили во время отправки
      await processTarget(acc, target);
    }
  } catch (err) {
    addLog(acc.index, 'ERROR', `отправка не удалась: ${err?.message || err}`);
  }

  if (gen !== cycleGeneration) return;

  const nextDelay = config.delayBetweenAccountsMs;
  addLog(acc.index, 'WAITING_NEXT', `next in ${formatDuration(nextDelay)}`);
  scheduleNext(gen, nextDelay);
}

function stopCycle() {
  cycleGeneration++;
  if (cycleTimer) {
    clearTimeout(cycleTimer);
    cycleTimer = null;
  }
  nextSendAt = null;
  cycleRunning = false;
}

function startCycle() {
  stopCycle();
  const gen = cycleGeneration;
  cycleRunning = true;
  rotationIndex = 0;

  addLog(
    0,
    'CYCLE_STARTED',
    `accounts=${accounts.length}, targets=${config.targets.length}, delay=${formatDuration(config.delayBetweenAccountsMs)}`,
  );

  (async () => {
    await waitForAnyOnline(gen, START_WAIT_MS);
    if (gen !== cycleGeneration) return;
    await tick(gen);
  })().catch(err => addLog(0, 'ERROR', `cycle crash: ${err?.stack || err}`));
}

// ---------------------------------------------------------------------------
// Функции для веб-панели
// ---------------------------------------------------------------------------

function getStatus() {
  return {
    running: cycleRunning,
    accounts: accounts.map(a => ({
      index: a.index,
      online: a.online,
      username: a.client?.user?.username ?? null,
      tag: a.client?.user?.tag ?? null,
      proxy: a.proxy ? maskProxy(a.proxy) : null,
      lastError: a.lastError,
    })),
    currentIndex: accounts.length ? rotationIndex : null,
    currentAccount: accounts.length ? `token#${rotationIndex + 1}` : null,
    nextSendAt: nextSendAt ? new Date(nextSendAt).toISOString() : null,
    msUntilNext: nextSendAt ? Math.max(0, nextSendAt - Date.now()) : null,
    delayBetweenAccountsMs: config.delayBetweenAccountsMs,
    targetsCount: config.targets.length,
  };
}

/** Отправка обычного сообщения из веб-панели в канал первого target. */
async function sendFromWeb(text) {
  const value = String(text ?? '');
  if (!value.trim()) throw new Error('текст сообщения пуст');
  if (!config.targets.length) throw new Error('в config.json нет targets');

  const target = config.targets[0];
  const channelId = String(target.channelId ?? '').trim();
  if (!channelId) throw new Error('у первого target пустой channelId');

  const acc = accounts.find(a => a.online) || null;
  if (!acc) throw new Error('нет ни одного online-аккаунта');

  try {
    const channel = await getChannel(acc.client, channelId);
    const sent = await channel.send(value);
    addLog(acc.index, 'WEB_SENT', `channel ${channelId}, message id ${sent?.id ?? '?'}`);
    return { account: `token#${acc.index}`, messageId: sent?.id ?? null };
  } catch (err) {
    addLog(acc.index, 'ERROR', `web send failed: ${err?.message || err}`);
    throw err;
  }
}

function startWeb(port) {
  if (webServer) {
    try {
      webServer.close();
    } catch (err) {
      addLog(0, 'ERROR', `web server close: ${err?.message || err}`);
    }
    webServer = null;
  }
  webServer = startWebServer(port, webDeps);
}

const webDeps = {
  getConfig: () => config,
  getLogs: () => logs.slice(),
  getStatus,
  sendMessage: sendFromWeb,
  saveConfig: handleConfigSave,
  restartWeb: port => startWeb(port),
  log: addLog,
};

// ---------------------------------------------------------------------------
// Точка входа
// ---------------------------------------------------------------------------

async function main() {
  config = loadConfigFromDisk();
  const tokens = readLines(TOKENS_PATH);
  const proxyLines = readLines(PROXIES_PATH);

  addLog(
    0,
    'START',
    `tokens=${tokens.length}, proxies=${proxyLines.length}, targets=${config.targets.length}, webPort=${config.webPort}`,
  );

  for (let i = 0; i < tokens.length; i++) {
    accounts.push({
      index: i + 1,
      token: tokens[i],
      proxy: null,
      client: null,
      online: false,
      lastError: null,
    });
  }

  // Веб-панель поднимаем сразу, чтобы она была доступна даже при проблемах с логином.
  startWeb(config.webPort);

  // Если заданы прокси — сканируем их и выдаём каждому аккаунту свой рабочий.
  // Нерабочие прокси пропускаются, аккаунты без рабочего прокси не логинятся.
  if (proxyLines.length) {
    await assignWorkingProxies(accounts, proxyLines);
  }

  // Логин всех аккаунтов параллельно (ошибки каждого логируются внутри).
  for (const acc of accounts) {
    if (proxyLines.length && !acc.proxy) continue; // рабочий прокси не найден
    loginAccount(acc);
  }

  // Бесконечный цикл ротации. Живёт, пока жив процесс.
  startCycle();
}

process.on('unhandledRejection', reason => {
  addLog(0, 'ERROR', `unhandledRejection: ${reason?.message || reason}`);
});

process.on('uncaughtException', err => {
  addLog(0, 'ERROR', `uncaughtException: ${err?.stack || err}`);
});

main().catch(err => {
  addLog(0, 'ERROR', `fatal: ${err?.message || err}`);
  process.exitCode = 1;
});
