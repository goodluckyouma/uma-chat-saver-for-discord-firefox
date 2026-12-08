(() => {
  if (window.__dceLoaded) return;
  window.__dceLoaded = true;

  const PAGE_SIZE = 100;
  const PAGE_PAUSE = 400;
  const MAX_RETRIES = 5;
  const DONE_AUTOCLOSE_MS = 30000;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function waitFor(fn, ms, step = 100) {
    const t0 = Date.now();
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() - t0 >= ms) return null;
      await sleep(step);
    }
  }

  let running = false;
  let stopRequested = false;
  let tokenReady = false;
  let runSeq = 0;
  let paused = false;
  let chatPaused = null;
  let chatStop = false;
  let dismissTimer = null;
  let zipWaiter = null;
  let zipPromise = null;
  const freshState = () => ({
    phase: "idle",
    stage: "",
    text: "",
    scan: { count: 0, day: "", active: false, pct: 0, doneAt: 0 },
    done: 0,
    total: 0,
    files: [],
    range: null,
    attachOnly: false,
    paused: false,
    doneAt: 0,
    jobTitle: "",
    results: { chat: null, archives: [], zipName: "", detail: "" },
  });
  const state = freshState();
  const resetState = () => Object.assign(state, freshState());

  let rpcSeq = 0;
  const pending = new Map();

  window.addEventListener("message", (ev) => {
    const d = ev.data;
    if (ev.source !== window || !d) return;
    if (d.source === "dce-hook" && d.type === "token-ready") {
      tokenReady = true;
    } else if (d.source === "dce-rpc-result" && pending.has(d.id)) {
      const done = pending.get(d.id);
      pending.delete(d.id);
      done(d);
    }
  });

  function rpc(path, timeout = 30000) {
    return new Promise((resolve) => {
      const id = ++rpcSeq;
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ error: "timeout" });
      }, timeout);
      pending.set(id, (d) => {
        clearTimeout(timer);
        resolve(d);
      });
      window.postMessage({ source: "dce-rpc", id, path }, window.location.origin);
    });
  }

  window.postMessage({ source: "dce-rpc", type: "probe" }, window.location.origin);

  const currentChannelId = () => {
    const p = location.pathname;
    const thread = p.match(/^\/channels\/[^/]+\/\d+\/threads\/(\d+)/);
    if (thread) return thread[1];
    const m = p.match(/^\/channels\/[^/]+\/(\d+)/);
    return m ? m[1] : null;
  };
  const channelTitle = () =>
    document.title
      .replace(/^\(\d+\)\s*/, "")
      .replace(/^Discord\s*[|\-–]\s*/i, "")
      .replace(/\s*[|\-–]\s*Discord$/i, "")
      .trim() || "discord";

  const progress = (text, data) => {
    state.text = text;
    if (data) {
      state.done = data.processed || 0;
      state.total = data.total || 0;
      state.files = data.files || [];
    }
  };

  const apiError = (code, message) => Object.assign(new Error(message), { code });

  async function sleepStoppable(ms) {
    const t0 = Date.now();
    while (!stopRequested && !chatStop && Date.now() - t0 < ms) await sleep(Math.min(200, ms));
  }

  // у чата может быть своя пауза; если не задана (null), действует общая
  const isChatPaused = () => (chatPaused === null ? paused : chatPaused);
  const stopReason = () =>
    chatStop && !stopRequested ? tr("загрузка чата отменена", "chat loading cancelled") : tr("остановлено вручную", "stopped manually");

  async function waitWhilePaused() {
    while (isChatPaused() && !stopRequested && !chatStop) await sleep(150);
  }

  async function fetchPage(channelId, before) {
    const q = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (before) q.set("before", before);
    const path = `/api/v9/channels/${channelId}/messages?${q}`;

    let failures = 0;
    let throttled = 0;
    for (;;) {
      await waitWhilePaused();
      if (stopRequested || chatStop) return null;
      const r = await rpc(path);

      if (r.error === "no-token") throw apiError("no-token", tr("Нет токена", "No token"));
      if (r.error === "bad-path") throw apiError("bad-path", tr("Запрос отклонён мостом", "Request rejected by the bridge"));

      if (r.error) {
        if (++failures > MAX_RETRIES) throw apiError("network", r.message || tr("сеть недоступна", "network unavailable"));
        progress(tr(`Сеть отвечает с ошибкой, повтор ${failures}/${MAX_RETRIES}…`, `Network error, retry ${failures}/${MAX_RETRIES}…`));
        await sleepStoppable(2000 * failures);
        continue;
      }
      if (r.status === 429) {
        throttled++;
        const wait = Math.ceil(Number(r.body && r.body.retry_after) || Number(r.retryAfter) || 5);
        progress(tr(`Discord просит подождать ${wait} с… (${throttled})`, `Discord asks to wait ${wait} s… (${throttled})`));
        await sleepStoppable(wait * 1000 + 250);
        continue;
      }
      if (r.status >= 500) {
        if (++failures > MAX_RETRIES) throw apiError("http", tr(`Discord ответил ${r.status}`, `Discord responded ${r.status}`));
        progress(tr(`Discord ответил ${r.status}, повтор ${failures}/${MAX_RETRIES}…`, `Discord responded ${r.status}, retry ${failures}/${MAX_RETRIES}…`));
        await sleepStoppable(2000 * failures);
        continue;
      }
      if (r.status === 401) throw apiError("auth", tr("Discord отклонил токен (401)", "Discord rejected the token (401)"));
      if (r.status === 403) throw apiError("forbidden", tr("Нет доступа к истории канала (403)", "No access to the channel history (403)"));
      if (r.status === 404) throw apiError("missing", tr("Канал не найден (404)", "Channel not found (404)"));
      if (r.status !== 200 || !Array.isArray(r.body)) {
        throw apiError("http", tr(`Неожиданный ответ Discord (${r.status})`, `Unexpected response from Discord (${r.status})`));
      }

      if (r.remaining === "0") {
        const reset = Number(r.resetAfter);
        if (reset > 0) await sleepStoppable(reset * 1000 + 100);
      }
      return r.body;
    }
  }

  const ERROR_HINTS = {
    "no-token": tr(
      "Нет данных для входа. Нажмите F5 на вкладке Discord и повторите.",
      "No login data. Press F5 on the Discord tab and try again."
    ),
    auth: tr(
      "Discord отклонил запрос (401). Обновите страницу (F5) или войдите в аккаунт заново.",
      "Discord rejected the request (401). Refresh the page (F5) or log in again."
    ),
    forbidden: tr("Нет доступа к истории этого канала (403).", "No access to this channel’s history (403)."),
    missing: tr("Канал не найден (404). Откройте чат заново.", "Channel not found (404). Reopen the chat."),
  };
  const explain = (e) => ERROR_HINTS[e.code] || tr(`Ошибка загрузки: ${e.message}`, `Download error: ${e.message}`);

  function saveText(text, filename, mime) {
    const url = URL.createObjectURL(new Blob([text], { type: mime }));
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 15000);
  }

  function toBackground(type, payload) {
    try {
      return browser.runtime.sendMessage({ type, ...payload });
    } catch (e) {
      return Promise.reject(e);
    }
  }

  function requestStop() {
    stopRequested = true;
    chatPaused = null;
    setPaused(false);
    if (zipWaiter) toBackground("dce-zip-cancel").catch(() => {});
  }

  function setPaused(flag) {
    paused = !!flag;
    chatPaused = null;
    state.paused = paused;
    if (zipWaiter) toBackground("dce-zip-pause", { paused }).catch(() => {});
  }

  function startZip(items, base, parallel) {
    zipPromise = new Promise((resolve) => {
      zipWaiter = resolve;
    });
    state.stage = "files";
    const first = items.slice(0, parallel).map((it, i) => ({
      id: i,
      name: it.name,
      url: it.url,
      kind: it.kind,
      loaded: 0,
      total: 0,
      queued: true,
    }));
    progress(tr(`Скачиваю вложения: 0 из ${items.length}…`, `Downloading attachments: 0 of ${items.length}…`), { processed: 0, total: items.length, files: first });
    const fail = (text) => {
      const done = zipWaiter;
      zipWaiter = null;
      if (done) done({ text, detail: "" });
    };
    toBackground("dce-zip-attachments", { base, items, parallel })
      .then((res) => {
        if (!res || !res.ok) fail(tr("Вложения скачать не удалось: другая загрузка ещё идёт.", "Could not download attachments: another download is still running."));
      })
      .catch(() => fail(tr("Вложения скачать не удалось: перезагрузите страницу (F5) и повторите.", "Could not download attachments: reload the page (F5) and try again.")));
  }
  const addZip = (items) => toBackground("dce-zip-add", { items }).catch(() => {});
  const closeZip = () => toBackground("dce-zip-end").catch(() => {});

  async function run(opts) {
    running = true;
    stopRequested = false;
    const runId = ++runSeq;
    paused = false;
    chatPaused = null;
    chatStop = false;
    clearTimeout(dismissTimer);
    resetState();
    state.phase = "running";
    state.stage = "messages";
    state.scan.active = true;
    state.attachOnly = opts.format === "none";
    zipPromise = null;
    const finish = (text) => {
      state.phase = "done";
      state.stage = "done";
      state.text = text;
      state.files = [];
      state.paused = false;
      state.scan.active = false;
      state.doneAt = Date.now();
      paused = false;
      chatPaused = null;
      running = false;
      clearTimeout(dismissTimer);
      dismissTimer = setTimeout(() => {
        if (!running && state.phase === "done") resetState();
      }, DONE_AUTOCLOSE_MS);
    };

    try {
      progress(tr("Запуск…", "Starting…"));
      const cid = currentChannelId();
      if (!cid) return finish(tr("Откройте канал или личный чат.", "Open a channel or a direct message."));
      const title = channelTitle();
      state.jobTitle = title;

      if (!tokenReady) await waitFor(() => tokenReady, 6000, 200);
      if (!tokenReady) return finish(ERROR_HINTS["no-token"]);

      const attachOnly = opts.format === "none";
      state.range = { from: localDate(opts.since), to: localDate(opts.until) };

      // opts.since / opts.until уже проверены в checkDates; «до» включает весь последний день
      const since = new Date(opts.since + "T00:00:00");
      const until = new Date(opts.until + "T00:00:00");
      until.setDate(until.getDate() + 1);
      const inRange = (id) => {
        const d = DCE.idToDate(id);
        return d >= since && d < until;
      };

      const att = opts.attach || {};
      const want = { photo: !!att.photos, video: !!att.videos, file: !!att.files };
      const wantAny = want.photo || want.video || want.file;
      if (attachOnly && !wantAny) return finish(tr("Отметьте, что скачать: Фото, Видео или Файлы.", "Choose what to download: Photos, Videos or Files."));
      const base = DCE.safeName(title);
      const parallel = Math.min(16, Math.max(1, Number(opts.parallel) || 1));
      let found = 0;

      const store = new Map();
      let oldest = null;
      let before = DCE.idFromDate(until.getTime());
      let reason = "";
      let failure = null;
      const upperMs = until.getTime();
      const lowerMs = Math.max(since.getTime(), DCE.idToDate(cid).getTime());
      const scanPct = (id) => {
        const span = upperMs - lowerMs;
        if (span <= 0) return 0;
        return Math.max(0, Math.min(1, (upperMs - DCE.idToDate(id).getTime()) / span));
      };

      try {
        for (;;) {
          const batch = await fetchPage(cid, before);
          if (batch === null) {
            reason = stopReason();
            break;
          }
          if (!batch.length) {
            reason = tr("дошёл до начала чата", "reached the start of the chat");
            break;
          }

          const fresh = [];
          for (const m of batch) {
            if (!m || !m.id) continue;
            if (!store.has(m.id)) {
              const rec = DCE.fromApi(m);
              store.set(m.id, rec);
              if (wantAny && inRange(rec.id)) {
                rec.attachments.forEach((a) => {
                  const kind = DCE.attachKind(a);
                  if (!want[kind]) return;
                  fresh.push({
                    url: a.url,
                    kind,
                    name: `${DCE.fileStamp(rec.date)}_${DCE.safeName(a.name)}`,
                    ts: rec.date.getTime(),
                  });
                });
              }
            }
            if (oldest === null || DCE.cmpId(m.id, oldest) < 0) oldest = m.id;
          }
          before = oldest;

          if (fresh.length && !stopRequested) {
            found += fresh.length;
            if (!zipPromise) {
              startZip(fresh, base, parallel);
              if (paused) toBackground("dce-zip-pause", { paused: true }).catch(() => {});
            } else if (zipWaiter) await addZip(fresh);
          }

          const day = DCE.isoDay(DCE.idToDate(oldest));
          state.scan = { count: store.size, day, active: true, pct: scanPct(oldest) };
          if (!zipWaiter) {
            progress(
              attachOnly
                ? tr(`Ищу вложения · дошёл до ${day}`, `Searching for attachments · reached ${day}`)
                : tr(`Загружено сообщений: ${store.size} · дошёл до ${day}`, `Messages loaded: ${store.size} · reached ${day}`)
            );
          }

          if (DCE.idToDate(oldest) < since) break;
          await sleepStoppable(PAGE_PAUSE);
          await waitWhilePaused();
          if (stopRequested || chatStop) {
            reason = stopReason();
            break;
          }
        }
      } catch (e) {
        failure = e;
        reason = explain(e);
      }

      state.scan.active = false;
      state.scan.doneAt = Date.now();
      if (!chatStop && !stopRequested && !failure) state.scan.pct = 1;

      let list = DCE.sortById([...store.values()]);
      const loaded = list.length;
      list = list.filter((r) => inRange(r.id));

      // Чат сохраняем сразу, а не после вложений: он готов, как только прочитана история.
      if (!attachOnly && list.length) {
        const fmt = ["json", "txt", "csv"].includes(opts.format) ? opts.format : "html";
        const t0 = Date.now();
        if (fmt === "json") saveText(DCE.toJSON(list, title), `${base}.json`, "application/json");
        else if (fmt === "txt") saveText(DCE.toTXT(list, title), `${base}.txt`, "text/plain");
        else if (fmt === "csv") saveText(DCE.toCSV(list), `${base}.csv`, "text/csv");
        else saveText(DCE.toHTML(list, title, want.photo), `${base}.html`, "text/html");
        state.results.chat = { id: null, ext: fmt, name: `${base}.${fmt}`, count: list.length };
        toBackground("dce-find-download", { base, ext: fmt, since: t0 })
          .then((res) => {
            if (res && typeof res.id === "number" && runId === runSeq && state.results.chat) state.results.chat.id = res.id;
          })
          .catch(() => {});
      }

      let zipResult = null;
      if (zipPromise) {
        if (zipWaiter) await closeZip();
        zipResult = await zipPromise;
        if (zipResult && zipResult.ids) {
          state.results.archives = zipResult.ids;
          state.results.zipName = base;
          state.results.detail = zipResult.detail || "";
        }
      }
      const stoppedByUser = stopRequested;

      if (failure && !store.size) return finish(stoppedByUser ? tr("Скачивание остановлено.", "Download stopped.") : explain(failure));

      if (!list.length) {
        if (stoppedByUser) return finish(tr("Скачивание остановлено.", "Download stopped."));
        if (chatStop && zipResult) return finish(tr("Загрузка чата отменена.", "Chat loading cancelled.") + (zipResult.detail ? tr(` Вложения: ${zipResult.detail}.`, ` Attachments: ${zipResult.detail}.`) : ""));
        return finish(
          loaded
            ? tr(`В выбранном диапазоне сообщений нет${reason ? ` (${reason})` : ""}.`, `No messages in the selected range${reason ? ` (${reason})` : ""}.`)
            : tr("В этом чате нет сообщений.", "There are no messages in this chat.")
        );
      }

      if (stoppedByUser) return finish(tr("Скачивание остановлено.", "Download stopped."));

      if (attachOnly) {
        if (!found) return finish(tr("Вложений выбранного типа в этом диапазоне нет.", "No attachments of the selected type in this range."));
        return finish(zipResult && zipResult.detail ? tr(`Готово: ${zipResult.detail}.`, `Done: ${zipResult.detail}.`) : (zipResult && zipResult.text) || tr("Готово.", "Done."));
      }

      let extra = "";
      if (wantAny) {
        if (!found) extra = tr(" Вложений выбранного типа в этом диапазоне нет.", " No attachments of the selected type in this range.");
        else if (zipResult) extra = zipResult.detail ? tr(` Вложения: ${zipResult.detail}.`, ` Attachments: ${zipResult.detail}.`) : ` ${zipResult.text}`;
      }

      const head = failure ? tr("Сохранено частично", "Partially saved") : tr("Готово", "Done");
      finish(`${head}: ${tr("сообщений", "messages")} ${list.length}${reason ? ` (${reason})` : ""}.${extra}`);
    } catch (e) {
      finish(`${tr("Ошибка", "Error")}: ${(e && e.message) || e}`);
    }
  }

  function checkDates(opts) {
    const today = DCE.isoDay(new Date());
    const ok = (s) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || "");
      if (!m) return false;
      const d = new Date(+m[1], +m[2] - 1, +m[3]);
      return d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3];
    };
    if (!opts.since || !opts.until) return tr("Укажите обе даты: «От» и «До».", "Set both dates: From and To.");
    if (!ok(opts.since) || !ok(opts.until)) return tr("Некорректная дата. Выберите её в календаре.", "Invalid date. Pick it in the calendar.");
    if (opts.since > today || opts.until > today) return tr("Даты не могут быть в будущем.", "Dates cannot be in the future.");
    if (opts.since > opts.until) return tr("Дата «От» не может быть позже даты «До».", "The “From” date cannot be later than the “To” date.");
    return "";
  }

  function startExport(opts) {
    if (!currentChannelId()) return { ok: false, error: tr("Откройте канал или личный чат.", "Open a channel or a direct message.") };
    const dateErr = checkDates(opts);
    if (dateErr) return { ok: false, error: dateErr };
    run(opts);
    return { ok: true };
  }

  function snapshot() {
    const cid = currentChannelId();
    return {
      ok: true,
      hook: document.documentElement.getAttribute("data-dce-hook") === "1",
      tokenReady,
      channelId: cid,
      title: channelTitle(),
      running,
      phase: state.phase,
      stage: state.stage,
      text: state.text,
      done: state.done,
      total: state.total,
      files: state.files,
      range: state.range,
      scan: { ...state.scan, paused: isChatPaused(), cancelled: chatStop },
      doneAt: state.doneAt,
      jobTitle: state.jobTitle,
      attachOnly: state.attachOnly,
      paused: state.paused,
      results: state.results,
    };
  }

  browser.runtime.onMessage.addListener((msg, _sender, send) => {
    if (!msg) return;
    switch (msg.type) {
      case "dce-status":
        send(snapshot());
        break;
      case "dce-stop":
        requestStop();
        send({ ok: true });
        break;
      case "dce-pause":
        if (running) setPaused(!!msg.paused);
        send({ ok: true });
        break;
      case "dce-chat-pause":
        if (running) chatPaused = !!msg.paused;
        send({ ok: true });
        break;
      case "dce-chat-cancel":
        if (running) {
          chatStop = true;
          chatPaused = null;
        }
        send({ ok: true });
        break;
      case "dce-zip-progress":
        if (zipWaiter) progress(msg.text, msg.data);
        send({ ok: true });
        break;
      case "dce-zip-done": {
        const done = zipWaiter;
        zipWaiter = null;
        if (done) done({ text: msg.text, detail: msg.data?.detail || "", ids: msg.data?.ids || [] });
        send({ ok: true });
        break;
      }
      case "dce-dismiss":
        if (!running) {
          clearTimeout(dismissTimer);
          resetState();
        }
        send({ ok: true });
        break;
      case "dce-start":
        send(running ? { ok: false, error: tr("Экспорт уже идёт.", "An export is already running.") } : startExport(msg.options || {}));
        break;
    }
  });
})();
