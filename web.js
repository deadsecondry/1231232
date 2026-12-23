'use strict';

/**
 * Веб-панель мультиаккаунтного selfbot'а (только localhost, без авторизации).
 *
 * API:
 *   GET  /              — HTML-страница (Логи / Отправить сообщение / Настройки)
 *   GET  /api/logs      — последние 200 логов (JSON)
 *   GET  /api/status    — статус клиентов и цикла
 *   GET  /api/config    — текущий config.json
 *   POST /api/send      — { "text": "..." } — отправить обычное сообщение в канал первого target
 *   POST /api/config    — сохранить config.json + горячая перезагрузка цикла
 *
 * deps:
 *   getConfig(), getLogs(), getStatus(), sendMessage(text), saveConfig(raw),
 *   restartWeb(port), log(tokenIndex, action, detail)
 */

const express = require('express');

// ---------------------------------------------------------------------------
// HTML-страница (минимальная, без фреймворков)
// ---------------------------------------------------------------------------

const PAGE_HTML = [
  '<!doctype html>',
  '<html lang="ru">',
  '<head>',
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<title>Discord Selfbot — панель</title>',
  '<style>',
  ':root { color-scheme: dark; }',
  '* { box-sizing: border-box; }',
  'body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: #14161a; color: #e6e8eb; }',
  'header { padding: 14px 20px; background: #1c1f24; border-bottom: 1px solid #2b2f36; display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }',
  'header h1 { font-size: 16px; margin: 0; font-weight: 600; }',
  '.warn { font-size: 12px; color: #ffb86b; }',
  'nav { display: flex; gap: 6px; padding: 10px 20px 0; background: #1c1f24; }',
  'nav button { background: transparent; border: 1px solid #2b2f36; border-bottom: none; color: #b9c0c9; padding: 8px 16px; border-radius: 6px 6px 0 0; cursor: pointer; font-size: 14px; }',
  'nav button.active { background: #14161a; color: #fff; border-color: #3a414b; }',
  'main { padding: 16px 20px 40px; }',
  'section[hidden] { display: none; }',
  'pre#logs { background: #0d0f12; border: 1px solid #2b2f36; border-radius: 8px; padding: 12px; height: 60vh; overflow: auto; white-space: pre-wrap; word-break: break-word; font: 12px/1.5 ui-monospace, SFMono-Regular, Consolas, monospace; margin: 8px 0 0; }',
  '.status { font-size: 13px; color: #9aa4b2; background: #1c1f24; border: 1px solid #2b2f36; border-radius: 8px; padding: 10px 12px; }',
  'textarea, input[type="text"], input[type="number"] { width: 100%; background: #0d0f12; color: #e6e8eb; border: 1px solid #2b2f36; border-radius: 6px; padding: 8px 10px; font: inherit; }',
  'textarea { min-height: 110px; resize: vertical; }',
  'button.primary { background: #5865f2; color: #fff; border: none; border-radius: 6px; padding: 9px 18px; cursor: pointer; font-size: 14px; }',
  'button.primary:hover { background: #4752c4; }',
  'button.secondary { background: #2b2f36; color: #e6e8eb; border: none; border-radius: 6px; padding: 9px 14px; cursor: pointer; font-size: 14px; }',
  'button.danger { background: #3b2224; color: #ff8a8a; border: none; border-radius: 6px; padding: 6px 10px; cursor: pointer; font-size: 13px; }',
  '.row { margin: 12px 0; }',
  '.row > label { display: block; font-size: 13px; color: #b9c0c9; margin-bottom: 4px; }',
  '.hint { font-size: 12px; color: #7d8794; margin-top: 4px; }',
  '.card { background: #1c1f24; border: 1px solid #2b2f36; border-radius: 8px; padding: 14px; margin-bottom: 14px; }',
  '.card h3 { margin: 0 0 10px; font-size: 14px; display: flex; justify-content: space-between; align-items: center; }',
  '.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 10px; }',
  '.check { display: flex; align-items: center; gap: 8px; font-size: 14px; margin: 10px 0; }',
  '.msg { margin-left: 10px; font-size: 13px; }',
  '.ok { color: #7ee787; }',
  '.err { color: #ff8a8a; }',
  '.actions { display: flex; gap: 10px; align-items: center; margin-top: 14px; flex-wrap: wrap; }',
  '</style>',
  '</head>',
  '<body>',
  '<header>',
  '<h1>Discord Selfbot — панель управления</h1>',
  '<span class="warn">Использование selfbot нарушает Discord ToS. Панель слушает только localhost, без авторизации.</span>',
  '</header>',
  '<nav>',
  '<button type="button" data-tab="logs" class="active">Логи</button>',
  '<button type="button" data-tab="send">Отправить сообщение</button>',
  '<button type="button" data-tab="settings">Настройки</button>',
  '</nav>',
  '<main>',
  '<section id="tab-logs">',
  '<div class="status" id="status">Загрузка статуса...</div>',
  '<pre id="logs">Логов пока нет...</pre>',
  '</section>',
  '<section id="tab-send" hidden>',
  '<div class="row">',
  '<label for="send-text">Текст сообщения (уйдёт как обычное сообщение в канал первого target)</label>',
  '<textarea id="send-text" placeholder="Введите сообщение..."></textarea>',
  '</div>',
  '<div class="actions">',
  '<button type="button" class="primary" id="send-btn">Отправить</button>',
  '<span class="msg" id="send-result"></span>',
  '</div>',
  '</section>',
  '<section id="tab-settings" hidden>',
  '<div id="targets"></div>',
  '<button type="button" class="secondary" id="add-target">Добавить target</button>',
  '<div class="row">',
  '<label for="delay">delayBetweenAccountsMs</label>',
  '<input id="delay" type="number" min="0" step="1000">',
  '<div class="hint">1200000 = 20 минут — интервал между отправками разных аккаунтов</div>',
  '</div>',
  '<div class="row">',
  '<label for="webport">webPort</label>',
  '<input id="webport" type="number" min="1" max="65535">',
  '<div class="hint">Порт веб-панели (localhost). При изменении сервер перезапустится на новом порту.</div>',
  '</div>',
  '<div class="actions">',
  '<button type="button" class="primary" id="save-btn">Сохранить</button>',
  '<span class="msg" id="save-result"></span>',
  '</div>',
  '</section>',
  '</main>',
  '<script>',
  '(function () {',
  "  'use strict';",
  '',
  '  var state = { config: null };',
  '',
  '  function byId(id) { return document.getElementById(id); }',
  '',
  '  function showTab(name) {',
  '    var buttons = document.querySelectorAll("nav button");',
  '    for (var i = 0; i < buttons.length; i++) {',
  '      buttons[i].classList.toggle("active", buttons[i].getAttribute("data-tab") === name);',
  '    }',
  '    var sections = ["logs", "send", "settings"];',
  '    for (var j = 0; j < sections.length; j++) {',
  '      byId("tab-" + sections[j]).hidden = sections[j] !== name;',
  '    }',
  '    if (name === "settings" && !state.config) loadConfig();',
  '  }',
  '',
  '  var navButtons = document.querySelectorAll("nav button");',
  '  for (var n = 0; n < navButtons.length; n++) {',
  '    navButtons[n].addEventListener("click", function () {',
  '      showTab(this.getAttribute("data-tab"));',
  '    });',
  '  }',
  '',
  '  function makeField(name, labelText, value) {',
  '    var wrap = document.createElement("div");',
  '    wrap.className = "row";',
  '    var label = document.createElement("label");',
  '    label.textContent = labelText;',
  '    var input = document.createElement("input");',
  '    input.type = "text";',
  '    input.setAttribute("data-field", name);',
  '    input.value = value == null ? "" : String(value);',
  '    wrap.appendChild(label);',
  '    wrap.appendChild(input);',
  '    return wrap;',
  '  }',
  '',
  '  function makeTargetCard(t, i) {',
  '    var card = document.createElement("div");',
  '    card.className = "card";',
  '    card.setAttribute("data-id", t.id || ("target-" + (i + 1)));',
  '',
  '    var head = document.createElement("h3");',
  '    var title = document.createElement("span");',
  '    title.textContent = "Target " + (i + 1) + (t.id ? " — " + t.id : "");',
  '    var del = document.createElement("button");',
  '    del.type = "button";',
  '    del.className = "danger";',
  '    del.textContent = "Удалить target";',
  '    del.addEventListener("click", function () { removeTarget(i); });',
  '    head.appendChild(title);',
  '    head.appendChild(del);',
  '    card.appendChild(head);',
  '',
  '    var grid = document.createElement("div");',
  '    grid.className = "grid";',
  '    grid.appendChild(makeField("guildId", "guildId (ID сервера)", t.guildId));',
  '    grid.appendChild(makeField("channelId", "channelId (ID канала)", t.channelId));',
  '    grid.appendChild(makeField("message", "message (текст сообщения)", t.message));',
  '    grid.appendChild(makeField("buttonLabel", "buttonLabel (текст кнопки)", t.buttonLabel));',
  '    grid.appendChild(makeField("modalInputLabel", "modalInputLabel (label или customId поля)", t.modalInputLabel));',
  '    grid.appendChild(makeField("modalInputValue", "modalInputValue (текст в модалке)", t.modalInputValue));',
  '    card.appendChild(grid);',
  '',
  '    var check = document.createElement("label");',
  '    check.className = "check";',
  '    var cb = document.createElement("input");',
  '    cb.type = "checkbox";',
  '    cb.setAttribute("data-field", "useButton");',
  '    cb.checked = !!t.useButton;',
  '    check.appendChild(cb);',
  '    check.appendChild(document.createTextNode(" useButton — после отправки нажать кнопку и отправить модалку"));',
  '    card.appendChild(check);',
  '',
  '    return card;',
  '  }',
  '',
  '  function renderTargets() {',
  '    var container = byId("targets");',
  '    container.textContent = "";',
  '    var targets = (state.config && state.config.targets) || [];',
  '    if (!targets.length) {',
  '      var empty = document.createElement("div");',
  '      empty.className = "hint";',
  '      empty.textContent = "Targets не настроены. Нажмите «Добавить target».";',
  '      container.appendChild(empty);',
  '      return;',
  '    }',
  '    for (var i = 0; i < targets.length; i++) {',
  '      container.appendChild(makeTargetCard(targets[i], i));',
  '    }',
  '  }',
  '',
  '  function collectTargets() {',
  '    var cards = byId("targets").querySelectorAll(".card");',
  '    var out = [];',
  '    for (var i = 0; i < cards.length; i++) {',
  '      var card = cards[i];',
  '      var get = function (name) {',
  '        var input = card.querySelector("[data-field=\"" + name + "\"]");',
  '        return input ? input.value : "";',
  '      };',
  '      var cb = card.querySelector("[data-field=\"useButton\"]");',
  '      out.push({',
  '        id: card.getAttribute("data-id") || ("target-" + (i + 1)),',
  '        guildId: get("guildId").trim(),',
  '        channelId: get("channelId").trim(),',
  '        message: get("message"),',
  '        useButton: !!(cb && cb.checked),',
  '        buttonLabel: get("buttonLabel"),',
  '        modalInputLabel: get("modalInputLabel"),',
  '        modalInputValue: get("modalInputValue")',
  '      });',
  '    }',
  '    return out;',
  '  }',
  '',
  '  function collectConfig() {',
  '    return {',
  '      targets: collectTargets(),',
  '      delayBetweenAccountsMs: Number(byId("delay").value),',
  '      webPort: Number(byId("webport").value)',
  '    };',
  '  }',
  '',
  '  function loadConfig() {',
  '    fetch("/api/config").then(function (r) { return r.json(); }).then(function (cfg) {',
  '      state.config = cfg;',
  '      byId("delay").value = cfg.delayBetweenAccountsMs;',
  '      byId("webport").value = cfg.webPort;',
  '      renderTargets();',
  '    }).catch(function (e) {',
  '      byId("targets").textContent = "Не удалось загрузить конфиг: " + e.message;',
  '    });',
  '  }',
  '',
  '  function removeTarget(index) {',
  '    if (!state.config) return;',
  '    state.config = collectConfig();',
  '    state.config.targets.splice(index, 1);',
  '    renderTargets();',
  '  }',
  '',
  '  byId("add-target").addEventListener("click", function () {',
  '    if (!state.config) {',
  '      state.config = { targets: [], delayBetweenAccountsMs: 1200000, webPort: 3000 };',
  '    } else {',
  '      state.config = collectConfig();',
  '    }',
  '    state.config.targets.push({',
  '      id: "target-" + Date.now(),',
  '      guildId: "",',
  '      channelId: "",',
  '      message: "",',
  '      useButton: false,',
  '      buttonLabel: "",',
  '      modalInputLabel: "",',
  '      modalInputValue: ""',
  '    });',
  '    renderTargets();',
  '  });',
  '',
  '  byId("save-btn").addEventListener("click", function () {',
  '    var out = byId("save-result");',
  '    var cfg = collectConfig();',
  '    out.className = "msg";',
  '    out.textContent = "Сохранение...";',
  '    fetch("/api/config", {',
  '      method: "POST",',
  '      headers: { "Content-Type": "application/json" },',
  '      body: JSON.stringify(cfg)',
  '    }).then(function (r) {',
  '      return r.json().then(function (data) { return { ok: r.ok, data: data }; });',
  '    }).then(function (res) {',
  '      if (res.ok && res.data.ok) {',
  '        state.config = res.data.config;',
  '        out.className = "msg ok";',
  '        if (res.data.portChanged) {',
  '          out.textContent = "Сохранено. " + (res.data.note || "");',
  '          var url = "http://localhost:" + res.data.config.webPort;',
  '          setTimeout(function () { window.location.href = url; }, 1500);',
  '        } else {',
  '          out.textContent = "Сохранено. Цикл перезапущен с новыми настройками.";',
  '        }',
  '      } else {',
  '        out.className = "msg err";',
  '        out.textContent = "Ошибка: " + (res.data.error || "неизвестно");',
  '      }',
  '    }).catch(function (e) {',
  '      out.className = "msg err";',
  '      out.textContent = "Ошибка сети: " + e.message;',
  '    });',
  '  });',
  '',
  '  byId("send-btn").addEventListener("click", function () {',
  '    var out = byId("send-result");',
  '    var text = byId("send-text").value;',
  '    out.className = "msg";',
  '    out.textContent = "Отправка...";',
  '    fetch("/api/send", {',
  '      method: "POST",',
  '      headers: { "Content-Type": "application/json" },',
  '      body: JSON.stringify({ text: text })',
  '    }).then(function (r) {',
  '      return r.json().then(function (data) { return { ok: r.ok, data: data }; });',
  '    }).then(function (res) {',
  '      if (res.ok && res.data.ok) {',
  '        out.className = "msg ok";',
  '        out.textContent = "Отправлено (" + (res.data.account || "ok") + ")";',
  '        byId("send-text").value = "";',
  '      } else {',
  '        out.className = "msg err";',
  '        out.textContent = "Ошибка: " + (res.data.error || "неизвестно");',
  '      }',
  '    }).catch(function (e) {',
  '      out.className = "msg err";',
  '      out.textContent = "Ошибка сети: " + e.message;',
  '    });',
  '  });',
  '',
  '  function pollLogs() {',
  '    fetch("/api/logs").then(function (r) { return r.json(); }).then(function (list) {',
  '      var pre = byId("logs");',
  '      var atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;',
  '      var lines = [];',
  '      for (var i = 0; i < list.length; i++) {',
  '        var l = list[i];',
  '        lines.push(l.line || ("[" + l.time + "][token#" + l.token + "] " + l.action + " -> " + l.detail));',
  '      }',
  '      pre.textContent = lines.length ? lines.join("\\n") : "Логов пока нет...";',
  '      if (atBottom) pre.scrollTop = pre.scrollHeight;',
  '    }).catch(function () {});',
  '  }',
  '',
  '  function pollStatus() {',
  '    fetch("/api/status").then(function (r) { return r.json(); }).then(function (s) {',
  '      var parts = [];',
  '      parts.push("Цикл: " + (s.running ? "запущен" : "остановлен"));',
  '      if (s.accounts && s.accounts.length) {',
  '        var accs = [];',
  '        for (var i = 0; i < s.accounts.length; i++) {',
  '          var a = s.accounts[i];',
  '          var label = "token#" + a.index + " " + (a.online ? "online" : "offline");',
  '          if (a.username) label += " (" + a.username + ")";',
  '          label += a.proxy ? "[proxy]" : "[direct]";',
  '          accs.push(label);',
  '        }',
  '        parts.push("Аккаунты: " + accs.join(", "));',
  '      } else {',
  '        parts.push("Аккаунты: нет (tokens.txt пуст)");',
  '      }',
  '      if (s.currentAccount) parts.push("Следующий: " + s.currentAccount);',
  '      if (typeof s.msUntilNext === "number") parts.push("До отправки: " + Math.ceil(s.msUntilNext / 1000) + " сек.");',
  '      parts.push("Задержка: " + s.delayBetweenAccountsMs + " мс");',
  '      byId("status").textContent = parts.join(" | ");',
  '    }).catch(function () {',
  '      byId("status").textContent = "Нет связи с сервером";',
  '    });',
  '  }',
  '',
  '  showTab("logs");',
  '  pollLogs();',
  '  pollStatus();',
  '  setInterval(pollLogs, 2000);',
  '  setInterval(pollStatus, 2000);',
  '})();',
  '</script>',
  '</body>',
  '</html>',
].join('\n');

// ---------------------------------------------------------------------------
// Express-приложение
// ---------------------------------------------------------------------------

function createApp(deps) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  // Главная страница
  app.get('/', (req, res) => {
    res.type('html').send(PAGE_HTML);
  });

  // Последние 200 логов (JSON)
  app.get('/api/logs', (req, res) => {
    res.json(deps.getLogs());
  });

  // Статус клиентов и цикла
  app.get('/api/status', (req, res) => {
    res.json(deps.getStatus());
  });

  // Текущий конфиг
  app.get('/api/config', (req, res) => {
    res.json(deps.getConfig());
  });

  // Отправить обычное сообщение в канал первого target
  app.post('/api/send', async (req, res) => {
    const text = req.body && typeof req.body.text === 'string' ? req.body.text : '';
    if (!text.trim()) {
      return res.status(400).json({ ok: false, error: 'Поле "text" обязательно и не может быть пустым' });
    }
    try {
      const result = await deps.sendMessage(text);
      return res.json({ ok: true, ...result });
    } catch (err) {
      deps.log?.(0, 'ERROR', `/api/send: ${err?.message || err}`);
      return res.status(502).json({ ok: false, error: err?.message || String(err) });
    }
  });

  // Сохранить конфиг + горячая перезагрузка цикла
  app.post('/api/config', (req, res) => {
    let result;
    try {
      result = deps.saveConfig(req.body);
    } catch (err) {
      const status = err && err.statusCode ? err.statusCode : 500;
      return res.status(status).json({ ok: false, error: err?.message || String(err) });
    }

    const note = result.portChanged
      ? `Веб-панель перезапускается на порту ${result.config.webPort}: http://localhost:${result.config.webPort}`
      : undefined;

    res.json({
      ok: true,
      config: result.config,
      portChanged: Boolean(result.portChanged),
      note,
    });

    // Перезапуск веб-сервера — после отправки ответа, иначе соединение оборвётся.
    if (result.portChanged) {
      setImmediate(() => {
        try {
          deps.restartWeb(result.config.webPort);
        } catch (err) {
          deps.log?.(0, 'ERROR', `web restart failed: ${err?.message || err}`);
        }
      });
    }
  });

  // 404 для неизвестных маршрутов
  app.use((req, res) => {
    res.status(404).json({ ok: false, error: 'Not found' });
  });

  // Единый обработчик ошибок (в т.ч. некорректный JSON в теле запроса -> 400)
  app.use((err, req, res, next) => {
    if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
      return res.status(400).json({ ok: false, error: 'Некорректный JSON в теле запроса' });
    }
    deps.log?.(0, 'ERROR', `web: ${err?.message || err}`);
    if (res.headersSent) return next(err);
    res.status(err && err.statusCode ? err.statusCode : 500).json({ ok: false, error: 'Внутренняя ошибка веб-сервера' });
  });

  return app;
}

/**
 * Запускает веб-сервер (только localhost).
 * @param {number} port
 * @param {object} deps
 * @returns {import('http').Server}
 */
function startWebServer(port, deps) {
  const app = createApp(deps);
  const server = app.listen(port, '127.0.0.1');

  server.on('listening', () => {
    deps.log?.(0, 'WEB_STARTED', `http://localhost:${port}`);
  });

  server.on('error', err => {
    // Ошибка веб-сервера не должна ронять бота.
    deps.log?.(0, 'ERROR', `web server: ${err?.message || err}`);
  });

  return server;
}

module.exports = { createApp, startWebServer, PAGE_HTML };
