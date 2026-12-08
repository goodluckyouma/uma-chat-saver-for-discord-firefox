const $ = (id) => document.getElementById(id);

function h(tag, props, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props || {});
  node.append(...children);
  return node;
}

if (DCE_LANG !== "ru") {
  document.documentElement.lang = "en";
  document.querySelectorAll("[data-en]").forEach((el) => (el.textContent = el.dataset.en));
  document.querySelectorAll("[data-en-label]").forEach((el) => el.setAttribute("aria-label", el.dataset.enLabel));
}

const DONE_AUTOCLOSE_S = 30;
const OTHER_TABS_SCAN_MS = 1500;
const ICON_PAUSE = "❚❚";
const ICON_PLAY = "▶";

let mode = "setup"; // setup | run | done
let stopping = false;
let doneSince = null;
let paused = false;
let ctlTab = null; // вкладка Discord, которой сейчас управляет popup
let otherTabId = null; // вкладка, где идёт задание, если это не активная
let lastOtherScan = 0;
let refreshing = false;
let resSig = "";
let calTarget = null;
let view = new Date();
view.setDate(1);

const SETTINGS_KEY = "dce-settings";
const FIELDS = {
  format: "value",
  since: "value",
  until: "value",
  attPhotos: "checked",
  attVideos: "checked",
  attFiles: "checked",
  parallel: "value",
};

const pad2 = (n) => String(n).padStart(2, "0");
const toIso = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const todayIso = () => toIso(new Date());
const MIN_ISO = "2015-01-01";
const parseIso = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
  return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
};
const validIso = (iso) => {
  const d = parseIso(iso);
  return !!d && toIso(d) === iso;
};
const yearAgoIso = () => {
  const t = new Date();
  const y = t.getFullYear() - 1, m = t.getMonth();
  const last = new Date(y, m + 1, 0).getDate();
  return toIso(new Date(y, m, Math.min(t.getDate(), last)));
};

// Проверка дат. Возвращает текст ошибки и какие поля подсветить.
function dateCheck() {
  const a = $("since").value, b = $("until").value, t = todayIso();
  const r = { msg: "", since: false, until: false };
  const fail = (msg, s, u) => {
    if (!r.msg) r.msg = msg;
    r.since = r.since || s;
    r.until = r.until || u;
  };
  if (!a) fail(tr("Укажите дату «От».", "Set the “From” date."), true, false);
  else if (!validIso(a)) fail(tr("Дата «От» некорректна. Выберите её в календаре.", "The “From” date is invalid. Pick it in the calendar."), true, false);
  if (!b) fail(tr("Укажите дату «До».", "Set the “To” date."), false, true);
  else if (!validIso(b)) fail(tr("Дата «До» некорректна. Выберите её в календаре.", "The “To” date is invalid. Pick it in the calendar."), false, true);
  if (r.msg) return r;
  if (a < MIN_ISO) fail(tr(`Дата «От» не может быть раньше ${localDate(MIN_ISO)}: Discord тогда ещё не существовал.`, `The “From” date cannot be before ${localDate(MIN_ISO)}: Discord did not exist yet.`), true, false);
  if (a > t) fail(tr("Дата «От» ещё не наступила.", "The “From” date is in the future."), true, false);
  if (b > t) fail(tr(`Дата «До» ещё не наступила. Максимум - сегодня (${localDate(t)}).`, `The “To” date is in the future. The latest is today (${localDate(t)}).`), false, true);
  if (a > b) fail(tr("Дата «От» не может быть позже даты «До». Они стоят наоборот.", "The “From” date cannot be later than the “To” date. They are reversed."), true, true);
  return r;
}

function resetDates() {
  $("since").value = yearAgoIso();
  $("until").value = todayIso();
  $("until").dispatchEvent(new Event("change"));
}

const PARALLEL_VALUES = [...document.querySelectorAll("#parSeg .seg-b")].map((b) => b.dataset.v);

async function loadSettings() {
  try {
    const stored = await browser.storage.local.get(SETTINGS_KEY);
    const saved = stored && stored[SETTINGS_KEY];
    if (!saved) return;
    for (const [id, prop] of Object.entries(FIELDS)) {
      if (!(id in saved)) continue;
      if ((id === "since" || id === "until") && saved.sinceDay !== todayIso()) continue;
      const el = $(id);
      if (prop === "checked") el.checked = !!saved[id];
      else if (id === "parallel") el.value = PARALLEL_VALUES.includes(String(saved[id])) ? String(saved[id]) : "1";
      else if (id !== "format" || [...el.options].some((o) => o.value === saved[id])) el.value = saved[id] || "";
    }
  } catch {
  }
}

function saveSettings() {
  const data = {};
  for (const [id, prop] of Object.entries(FIELDS)) data[id] = $(id)[prop];
  data.sinceDay = todayIso();
  browser.storage.local.set({ [SETTINGS_KEY]: data }).catch(() => {});
}

for (const id of Object.keys(FIELDS)) {
  $(id).addEventListener("change", saveSettings);
}

function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

function showConn(level, title, info = "") {
  $("conn").dataset.level = level;
  setText($("connTitle"), title);
  setText($("connInfo"), info);
}

function setStatus(text) {
  const el = $("status");
  if (el.textContent === text) return;
  el.classList.remove("show");
  void el.offsetWidth;
  el.textContent = text;
  el.classList.toggle("show", !!text);
}

const START_LABEL = tr("Старт", "Start");
const CLOSE_LABEL = tr("Закрыть", "Close");

function renderParallel() {
  const v = $("parallel").value || "1";
  document.querySelectorAll("#parSeg .seg-b").forEach((b) => b.classList.toggle("on", b.dataset.v === v));
}
document.querySelectorAll("#parSeg .seg-b").forEach((b) =>
  b.addEventListener("click", () => {
    $("parallel").value = b.dataset.v;
    $("parallel").dispatchEvent(new Event("change"));
    renderParallel();
  })
);

function setMode(next) {
  mode = next;
  doneSince = next === "done" ? Date.now() : null;
  if (next !== "done") {
    $("resList").hidden = true;
    $("openErr").hidden = true;
  }
  if (mode !== "run") stopping = false;
  $("panel").hidden = mode !== "setup";
  $("run").hidden = mode === "setup";
  $("status").hidden = mode !== "setup";
  if (mode !== "setup") closeCal();
  const btn = $("start");
  btn.hidden = mode === "run";
  setText(btn.querySelector(".btn-text"), mode === "done" ? CLOSE_LABEL : START_LABEL);
  btn.disabled = mode === "setup" && !!dateCheck().msg;
  $("runBtns").hidden = mode !== "run";
  $("finish").disabled = stopping;
  setText($("finish").querySelector(".btn-text"), stopping ? tr("Завершаю…", "Finishing…") : tr("Закончить", "Finish"));
  renderPauseBtn();
}

function renderPauseBtn() {
  const b = $("pause");
  setText(b.querySelector(".btn-text"), paused ? tr("Продолжить", "Resume") : tr("Пауза", "Pause"));
  b.disabled = stopping;
}

const fmtSize = (n) => {
  const KB = tr("КБ", "KB"), MB = tr("МБ", "MB"), GB = tr("ГБ", "GB");
  if (!n) return "0 " + KB;
  if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + " " + KB;
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0) + " " + MB;
  return (n / 1024 / 1024 / 1024).toFixed(2) + " " + GB;
};

function fillThumb(box, f) {
  const ext = ((/\.([a-z0-9]{1,5})$/i.exec(f.name || "") || [])[1] || "file").toUpperCase();
  const fallback = () => {
    box.textContent = "";
    box.classList.add("plain");
    box.dataset.ext = ext;
  };
  if (f.kind === "photo" && f.url) {
    const img = document.createElement("img");
    img.alt = "";
    img.decoding = "async";
    img.onerror = fallback;
    img.src = f.url;
    box.appendChild(img);
  } else if (f.kind === "video" && f.url) {
    const v = document.createElement("video");
    v.muted = true;
    v.preload = "metadata";
    v.playsInline = true;
    v.onerror = fallback;
    v.src = f.url + (f.url.includes("#") ? "" : "#t=0.1");
    box.appendChild(v);
    box.classList.add("video");
  } else {
    fallback();
  }
}

function createFileRow(id) {
  const pauseLabel = tr("Пауза для этого файла", "Pause this file");
  const cancelLabel = tr("Отменить этот файл", "Cancel this file");
  const pauseBtn = h("button", { type: "button", className: "f-p", title: pauseLabel, textContent: ICON_PAUSE });
  const cancelBtn = h("button", { type: "button", className: "f-x", title: cancelLabel, textContent: "✕" });
  pauseBtn.setAttribute("aria-label", pauseLabel);
  cancelBtn.setAttribute("aria-label", cancelLabel);
  const li = h(
    "li",
    {},
    h("div", { className: "f-thumb" }),
    h(
      "div",
      { className: "f-main" },
      h("div", { className: "f-name" }),
      h("div", { className: "f-meta" }),
      h("div", { className: "f-bar" }, h("i"))
    ),
    h("div", { className: "f-btns" }, pauseBtn, cancelBtn)
  );
  li.dataset.id = id;
  cancelBtn.addEventListener("click", () => cancelFile(id, li));
  pauseBtn.addEventListener("click", () => toggleFilePause(id, li));
  return li;
}

function renderFiles(list) {
  const ul = $("files");
  const ids = new Set(list.map((f) => String(f.id)));
  [...ul.children].forEach((li) => {
    if (!ids.has(li.dataset.id)) li.remove();
  });
  for (const f of list) {
    let li = ul.querySelector(`li[data-id="${f.id}"]`);
    if (!li) {
      li = createFileRow(f.id);
      ul.appendChild(li);
    }
    const thumb = li.querySelector(".f-thumb");
    if (!thumb.dataset.ready) {
      thumb.dataset.ready = "1";
      fillThumb(thumb, f);
    }
    const name = li.querySelector(".f-name");
    setText(name, f.name);
    name.title = f.name;
    const known = f.total > 0;
    let meta;
    const of = tr("из", "of");
    const sizeText = known ? `${fmtSize(f.loaded)} ${of} ${fmtSize(f.total)}` : fmtSize(f.loaded);
    if (f.skip) meta = tr("Отменяю…", "Cancelling…");
    else if (f.done) meta = tr("Готово", "Done") + ` · ${fmtSize(known ? f.total : f.loaded)}`;
    else if (f.pending) meta = tr("В очереди", "In queue");
    else if (f.queued) meta = tr("Ожидает…", "Waiting…");
    else if (f.paused) meta = sizeText + tr(" · пауза", " · paused");
    else meta = sizeText;
    setText(li.querySelector(".f-meta"), meta);
    const bar = li.querySelector(".f-bar");
    const filePaused = !!f.paused && !f.done;
    const active = !f.skip && !f.done && !filePaused && !f.queued && !f.pending;
    bar.classList.toggle("indet", !known && active);
    bar.classList.toggle("live", known && active);
    li.querySelector(".f-bar i").style.width = f.done ? "100%" : known ? Math.min(100, (f.loaded / f.total) * 100) + "%" : "";
    li.classList.toggle("cancelling", !!f.skip);
    li.classList.toggle("paused", filePaused);
    li.classList.toggle("finished", !!f.done);
    const pb = li.querySelector(".f-p");
    pb.hidden = !!f.done;
    pb.dataset.paused = f.paused ? "1" : "";
    setText(pb, f.paused ? ICON_PLAY : ICON_PAUSE);
    pb.title = f.paused ? tr("Продолжить этот файл", "Resume this file") : tr("Пауза для этого файла", "Pause this file");
    pb.disabled = !!f.skip || !!f.queued;
    li.querySelector(".f-x").hidden = !!f.done;
  }
  ul.hidden = !list.length;
}

async function toggleFilePause(id, li) {
  const pb = li.querySelector(".f-p");
  const next = pb.dataset.paused !== "1";
  pb.dataset.paused = next ? "1" : "";
  setText(pb, next ? ICON_PLAY : ICON_PAUSE);
  try {
    await browser.runtime.sendMessage({ type: "dce-file-pause", id, paused: next });
  } catch {}
}

async function cancelFile(id, li) {
  li.classList.add("cancelling");
  li.querySelector(".f-x").disabled = true;
  try {
    await browser.runtime.sendMessage({ type: "dce-file-cancel", id });
  } catch {}
}

function renderRun(s) {
  const done = mode === "done";
  const idleTitle = s.attachOnly ? tr("Ищу вложения", "Searching for attachments") : tr("Загружаю чат", "Loading the chat");
  setText($("runTitle"), done ? tr("Результат:", "Result:") : s.stage === "files" ? tr("Скачиваю вложения", "Downloading attachments") : idleTitle);
  const rg = done ? null : s.range;
  $("runRange").hidden = !rg;
  paused = !!s.paused && !done;
  renderPauseBtn();
  if (rg) setText($("runRange"), tr(`От: ${rg.from} · До: ${rg.to}`, `From: ${rg.from} · To: ${rg.to}`));
  const files = s.stage === "files" && s.total > 0;
  setText($("runCount"), !done && files ? `${s.done} ${tr("из", "of")} ${s.total}` : "");
  const bar = $("bar");
  bar.hidden = done || !files;
  bar.classList.toggle("full", done);
  $("barFill").style.width = done ? "100%" : files ? Math.min(100, (s.done / s.total) * 100) + "%" : "";
  setText(
    $("runText"),
    stopping && !done ? tr("Останавливаю и сохраняю…", "Stopping and saving…") : paused ? tr("Пауза. Нажмите «Продолжить».", "Paused. Press “Resume”.") : s.text || ""
  );
  const sc = s.scan || {};
  // Когда чат дочитан, а вложения ещё качаются: показываем «Готово» и 10 секунд отсчёта, потом строку убираем.
  const CHAT_HIDE_S = 10;
  const chatLeft = !sc.active && sc.doneAt ? CHAT_HIDE_S - Math.floor((Date.now() - sc.doneAt) / 1000) : null;
  const showChat = !done && s.stage !== "" && !s.attachOnly && (chatLeft === null || chatLeft > 0);
  $("chatRow").hidden = !showChat;
  if (showChat) {
    const chatPaused = !!sc.paused && !!sc.active;
    const ao = !!s.attachOnly;
    const label = ao ? tr("Поиск вложений", "Searching attachments") : tr("Чат", "Chat");
    let state;
    if (sc.cancelled && !sc.active) state = tr("отменён", "cancelled");
    else if (!sc.active) state = tr("готово", "done");
    else if (chatPaused) state = tr("пауза", "paused");
    else state = ao ? tr("идёт", "in progress") : tr("загружаю", "loading");
    setText($("chatLabel"), `${label}: ${state}`);
    // В режиме «только вложения» чат никуда не сохраняется, поэтому счётчик сообщений не показываем.
    setText(
      $("chatInfo"),
      ao
        ? sc.active && sc.day ? tr(`дошёл до ${sc.day}`, `reached ${sc.day}`) : ""
        : !sc.active && chatLeft !== null
          ? tr(`скроется через ${chatLeft} с`, `hides in ${chatLeft}s`)
          : `${sc.count || 0} ${tr("сообщ.", "msgs")}` + (sc.active && sc.day ? ` · ${sc.day}` : "")
    );
    const pct = sc.active || sc.cancelled ? Math.round((sc.pct || 0) * 1000) / 10 : 100;
    $("chatFill").style.width = (sc.active && pct < 3 ? 3 : pct) + "%";
    $("chatBar").classList.toggle("live", !!sc.active && !chatPaused);
    $("chatBar").classList.toggle("full", !sc.active && !sc.cancelled);
    $("chatRow").classList.toggle("paused", chatPaused);
    $("chatRow").classList.toggle("cancelled", !!sc.cancelled && !sc.active);
    const cp = $("chatPause");
    cp.dataset.paused = chatPaused ? "1" : "";
    setText(cp, chatPaused ? ICON_PLAY : ICON_PAUSE);
    cp.title = chatPaused
      ? ao ? tr("Продолжить поиск вложений", "Resume searching") : tr("Продолжить загрузку чата", "Resume chat loading")
      : ao ? tr("Пауза для поиска вложений", "Pause searching") : tr("Пауза для загрузки чата", "Pause chat loading");
    cp.disabled = !sc.active || stopping;
    $("chatCancel").title = ao ? tr("Остановить поиск вложений", "Stop searching") : tr("Отменить загрузку чата", "Cancel chat loading");
    $("chatCancel").disabled = !sc.active || stopping;
  }
  renderFiles(done ? [] : s.files || []);

  renderResults(done ? s.results || {} : null);
}

function renderResults(res) {
  const list = $("resList");
  if (!res) {
    resSig = "";
    list.textContent = "";
    list.hidden = true;
    return;
  }
  const rows = [];
  if (res.chat) {
    rows.push({
      id: res.chat.id,
      ext: res.chat.ext.toUpperCase(),
      name: res.chat.name,
      meta: tr(`Чат · сообщений: ${res.chat.count}`, `Chat · messages: ${res.chat.count}`),
    });
  }
  const arch = res.archives || [];
  arch.forEach((id, i) => {
    const base = res.zipName || "attachments";
    rows.push({
      id,
      ext: "ZIP",
      name: arch.length > 1 ? `${base}_${tr("часть", "part")}${i + 1}.zip` : `${base}.zip`,
      meta: tr("Вложения", "Attachments") + (i === 0 && res.detail ? ` · ${res.detail}` : ""),
    });
  });
  const sig = JSON.stringify(rows);
  if (sig === resSig) return;
  resSig = sig;
  list.textContent = "";
  for (const r of rows) {
    const li = document.createElement("li");
    li.className = "finished";
    const fill = h("i");
    fill.style.width = "100%";
    li.append(
      h("div", { className: "f-thumb plain" }),
      h(
        "div",
        { className: "f-main" },
        h("div", { className: "f-name" }),
        h("div", { className: "f-meta" }),
        h("div", { className: "f-bar" }, fill)
      ),
      h("button", { type: "button", className: "res-open" })
    );
    li.querySelector(".f-thumb").dataset.ext = r.ext;
    li.querySelector(".f-name").textContent = r.name;
    li.querySelector(".f-name").title = r.name;
    li.querySelector(".f-meta").textContent = r.meta;
    const btn = li.querySelector(".res-open");
    btn.textContent = tr("Открыть", "Open");
    btn.disabled = typeof r.id !== "number";
    btn.addEventListener("click", () => openDownload(r.id));
    list.appendChild(li);
  }
  list.hidden = !rows.length;
}

async function discordTab() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  return tab && tab.url && tab.url.startsWith("https://discord.com/") ? tab : null;
}

async function tabStatus(id) {
  try {
    return await browser.tabs.sendMessage(id, { type: "dce-status" });
  } catch {
    return null;
  }
}

async function findJobTab(activeTab, activeStatus) {
  if (activeStatus && activeStatus.running) return { tab: activeTab, s: activeStatus };
  let best = activeStatus && activeStatus.phase === "done" ? { tab: activeTab, s: activeStatus } : null;

  // Вкладку с чужим заданием опрашиваем каждый тик, остальные вкладки Discord - реже.
  if (otherTabId !== null && !(activeTab && activeTab.id === otherTabId)) {
    const st = await tabStatus(otherTabId);
    if (st && st.running) return { tab: { id: otherTabId }, s: st };
    if (st && st.phase === "done") best = best || { tab: { id: otherTabId }, s: st };
    else otherTabId = null;
  }
  if (Date.now() - lastOtherScan < OTHER_TABS_SCAN_MS) return best;
  lastOtherScan = Date.now();

  let tabs = [];
  try {
    tabs = await browser.tabs.query({ url: "https://discord.com/*" });
  } catch {}
  for (const t of tabs) {
    if (activeTab && t.id === activeTab.id) continue;
    const st = await tabStatus(t.id);
    if (!st) continue;
    if (st.running) {
      otherTabId = t.id;
      return { tab: t, s: st };
    }
    if (st.phase === "done" && !best) {
      otherTabId = t.id;
      best = { tab: t, s: st };
    }
  }
  return best;
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    await refreshOnce();
  } finally {
    refreshing = false;
  }
}

async function refreshOnce() {
  const active = await discordTab();
  const activeStatus = active ? await tabStatus(active.id) : null;
  const job = await findJobTab(active, activeStatus);
  const elsewhere = !!job && (!active || job.tab.id !== active.id);

  if (!job && !activeStatus) {
    ctlTab = null;
    setMode("setup");
    const hint = active
      ? tr("Нажмите F5 на вкладке Discord и откройте окно расширения снова.", "Press F5 on the Discord tab and open the extension again.")
      : tr("Откройте нужный чат на discord.com в этой вкладке.", "Open the chat you need on discord.com in this tab.");
    showConn("bad", tr("Не вижу страницу Discord", "Can’t see a Discord page"), hint);
    return;
  }

  const s = job ? job.s : activeStatus;
  ctlTab = job ? job.tab : active;

  const next = s.running ? "run" : s.phase === "done" ? "done" : "setup";
  if (next !== mode) setMode(next);
  if (mode !== "setup") renderRun(s);
  if (mode === "done") {
    const left = DONE_AUTOCLOSE_S - Math.floor((Date.now() - (s.doneAt || doneSince || Date.now())) / 1000);
    if (left <= 0) {
      await closeResult(ctlTab);
      return;
    }
    setText($("start").querySelector(".btn-text"), `${CLOSE_LABEL} (${left})`);
  }

  if (elsewhere && mode !== "setup") {
    showConn("ok", tr("Загрузка идёт в другой вкладке", "Download is running in another tab"), s.jobTitle || "");
  } else if (!s.channelId) showConn("warn", tr("Вижу страницу Discord", "Discord page found"), tr("Откройте канал или личный чат.", "Open a channel or a direct message."));
  else if (!s.hook) showConn("warn", tr("Вижу страницу Discord", "Discord page found"), tr("Нажмите F5 на вкладке Discord.", "Press F5 on the Discord tab."));
  else if (!s.tokenReady) showConn("warn", tr("Вижу страницу Discord", "Discord page found"), tr("Жду ответ Discord. Если долго - нажмите F5.", "Waiting for Discord. If it takes long, press F5."));
  else showConn("ok", tr("Вижу страницу Discord", "Discord page found"), s.title);
}

async function closeResult(tab) {
  try {
    await browser.tabs.sendMessage(tab.id, { type: "dce-dismiss" });
  } catch {}
  setStatus("");
  setMode("setup");
}

async function openDownload(id) {
  const err = $("openErr");
  err.hidden = true;
  try {
    await browser.downloads.open(id);
  } catch {
    try {
      await browser.downloads.show(id);
    } catch {
      setText(err, tr("Файл не найден: возможно, его переместили или удалили.", "File not found: it may have been moved or deleted."));
      err.hidden = false;
    }
  }
}
$("chatPause").addEventListener("click", async () => {
  if (!ctlTab || mode !== "run") return;
  const next = $("chatPause").dataset.paused !== "1";
  $("chatPause").dataset.paused = next ? "1" : "";
  try {
    await browser.tabs.sendMessage(ctlTab.id, { type: "dce-chat-pause", paused: next });
  } catch {}
  refresh();
});
$("chatCancel").addEventListener("click", async () => {
  if (!ctlTab || mode !== "run") return;
  $("chatCancel").disabled = true;
  try {
    await browser.tabs.sendMessage(ctlTab.id, { type: "dce-chat-cancel" });
  } catch {}
  refresh();
});
$("start").addEventListener("click", async () => {
  if (mode === "done" && ctlTab) {
    await closeResult(ctlTab);
    refresh();
    return;
  }
  const tab = await discordTab();
  if (!tab) {
    if (mode === "setup") setStatus(tr("Откройте вкладку с Discord (discord.com).", "Open a tab with Discord (discord.com)."));
    return;
  }
  try {
    if (mode === "done") {
      await closeResult(tab);
      return;
    }
    const options = {
      format: $("format").value,
      since: $("since").value,
      until: $("until").value,
      parallel: Math.min(16, Math.max(1, Number($("parallel").value) || 1)),
      attach: {
        photos: $("attPhotos").checked,
        videos: $("attVideos").checked,
        files: $("attFiles").checked,
      },
    };
    const chk = dateCheck();
    if (chk.msg) {
      setStatus(chk.msg);
      renderDateButtons();
      return;
    }
    const a = options.attach;
    if (options.format === "none" && !(a.photos || a.videos || a.files)) {
      setStatus(tr("Отметьте, что скачать: Фото, Видео или Файлы.", "Choose what to download: Photos, Videos or Files."));
      return;
    }
    const res = await browser.tabs.sendMessage(tab.id, { type: "dce-start", options });
    if (res && res.ok) {
      setStatus("");
      paused = false;
      setMode("run");
      setText($("runText"), tr("Запускаю…", "Starting…"));
      setText($("runTitle"), options.format === "none" ? tr("Ищу вложения", "Searching for attachments") : tr("Загружаю чат", "Loading the chat"));
    } else {
      setStatus((res && res.error) || tr("Не удалось запустить.", "Could not start."));
    }
  } catch {
    setStatus(tr("Нет связи со страницей. Нажмите F5 на вкладке Discord.", "No connection to the page. Press F5 on the Discord tab."));
  }
  refresh();
});

$("finish").addEventListener("click", async () => {
  const tab = ctlTab;
  if (!tab || mode !== "run") return;
  stopping = true;
  setMode("run");
  setText($("runText"), tr("Останавливаю и сохраняю…", "Stopping and saving…"));
  try {
    await browser.tabs.sendMessage(tab.id, { type: "dce-stop" });
  } catch {
    setStatus(tr("Нет связи со страницей. Нажмите F5 на вкладке Discord.", "No connection to the page. Press F5 on the Discord tab."));
  }
  refresh();
});

$("pause").addEventListener("click", async () => {
  const tab = ctlTab;
  if (!tab || mode !== "run" || stopping) return;
  paused = !paused;
  renderPauseBtn();
  try {
    await browser.tabs.sendMessage(tab.id, { type: "dce-pause", paused });
  } catch {}
  refresh();
});

const fmtSel = $("format");
const fmtDd = $("fmtDd");
function renderFormat() {
  const cur = fmtSel.value;
  setText($("fmtLabel"), fmtSel.options[fmtSel.selectedIndex].text);
  [...$("fmtList").children].forEach((li) => li.classList.toggle("sel", li.dataset.v === cur));
}
[...fmtSel.options].forEach((o) => {
  const li = document.createElement("li");
  li.dataset.v = o.value;
  li.setAttribute("role", "option");
  li.textContent = o.text;
  li.addEventListener("click", () => {
    fmtSel.value = o.value;
    fmtSel.dispatchEvent(new Event("change"));
    renderFormat();
    toggleFmt(false);
  });
  $("fmtList").appendChild(li);
});
function toggleFmt(open) {
  if (open) closeCal();
  fmtDd.classList.toggle("open", open);
  $("fmtBtn").setAttribute("aria-expanded", String(open));
}
$("fmtBtn").addEventListener("click", () => toggleFmt(!fmtDd.classList.contains("open")));

const MONTHS = tr(
  ["Январь","Февраль","Март","Апрель","Май","Июнь","Июль","Август","Сентябрь","Октябрь","Ноябрь","Декабрь"],
  ["January","February","March","April","May","June","July","August","September","October","November","December"]
);
const cal = $("cal");

// Допустимый диапазон дат для поля, которое сейчас выбирают в календаре.
function allowedRange(target) {
  const t = todayIso(), a = $("since").value, b = $("until").value;
  if (target === "since") return { min: MIN_ISO, max: validIso(b) && b < t ? b : t };
  return { min: validIso(a) && a > MIN_ISO ? a : MIN_ISO, max: t };
}
const monthStart = (iso) => {
  const d = parseIso(iso);
  return new Date(d.getFullYear(), d.getMonth(), 1);
};
function clampView(d, r) {
  const lo = monthStart(r.min), hi = monthStart(r.max);
  return d < lo ? lo : d > hi ? hi : d;
}

function renderDateButtons() {
  const chk = dateCheck();
  for (const id of ["since", "until"]) {
    const v = $(id).value;
    const span = $(id + "Btn").querySelector(".v");
    setText(span, v && validIso(v) ? localDate(v) : tr("дд.мм.гггг", "yyyy-mm-dd"));
    span.classList.toggle("ph", !v);
    $(id + "Btn").classList.toggle("active", calTarget === id && cal.classList.contains("open"));
    $(id + "Btn").classList.toggle("invalid", chk[id]);
  }
  const note = $("dateNote");
  note.classList.toggle("err", !!chk.msg);
  setText(note, chk.msg);
  if (mode === "setup") $("start").disabled = !!chk.msg;
}

function renderCal() {
  const y = view.getFullYear(), m = view.getMonth();
  setText($("calTitle"), `${MONTHS[m]} ${y}`);
  const first = new Date(y, m, 1);
  const offset = (first.getDay() + 6) % 7;
  const days = new Date(y, m + 1, 0).getDate();
  const rows = Math.ceil((offset + days) / 7);
  const today = todayIso(), a = $("since").value, b = $("until").value;
  const rng = allowedRange(calTarget || "until");
  const grid = $("calGrid");
  grid.textContent = "";
  for (let i = 0; i < rows * 7; i++) {
    const d = new Date(y, m, 1 - offset + i);
    const iso = toIso(d);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "day";
    btn.textContent = d.getDate();
    btn.dataset.iso = iso;
    if (iso < rng.min || iso > rng.max) btn.disabled = true;
    if (d.getMonth() !== m) btn.classList.add("out");
    if (iso === today) btn.classList.add("today");
    if (a && b && iso > a && iso < b) btn.classList.add("in-range");
    if (iso === a) btn.classList.add("sel", "start");
    if (iso === b) btn.classList.add("sel", "end");
    grid.appendChild(btn);
  }
  document.querySelectorAll(".cal .nav").forEach((n) => {
    const next = clampView(new Date(y, m + Number(n.dataset.nav), 1), rng);
    n.disabled = next.getTime() === view.getTime();
  });
  $("calToday").disabled = today < rng.min || today > rng.max;
}

function openCal(target) {
  toggleFmt(false);
  if (cal.classList.contains("open") && calTarget === target) return closeCal();
  calTarget = target;
  const cur = parseIso($(target).value) || parseIso(todayIso());
  view = clampView(new Date(cur.getFullYear(), cur.getMonth(), 1), allowedRange(target));
  renderCal();
  cal.classList.add("open");
  cal.setAttribute("aria-hidden", "false");
  renderDateButtons();
}
function closeCal() {
  cal.classList.remove("open");
  cal.setAttribute("aria-hidden", "true");
  calTarget = null;
  renderDateButtons();
}
function setDate(id, iso) {
  const r = allowedRange(id);
  if (!validIso(iso) || iso < r.min || iso > r.max) return false;
  $(id).value = iso;
  $(id).dispatchEvent(new Event("change"));
  renderDateButtons();
  return true;
}

document.querySelectorAll(".date-btn").forEach((b) =>
  b.addEventListener("click", () => openCal(b.dataset.target))
);
document.querySelectorAll(".cal .nav").forEach((b) =>
  b.addEventListener("click", () => {
    if (!calTarget) return;
    view = clampView(new Date(view.getFullYear(), view.getMonth() + Number(b.dataset.nav), 1), allowedRange(calTarget));
    renderCal();
  })
);
$("calGrid").addEventListener("click", (e) => {
  const d = e.target.closest(".day");
  if (!d || d.disabled || !calTarget) return;
  if (setDate(calTarget, d.dataset.iso)) closeCal();
});
$("calToday").addEventListener("click", () => {
  if (!calTarget) return;
  if (setDate(calTarget, todayIso())) closeCal();
});
$("calClear").addEventListener("click", () => {
  resetDates();
  closeCal();
});
document.addEventListener("click", (e) => {
  if (!e.target.closest(".dd")) toggleFmt(false);
  if (!e.target.closest(".cal") && !e.target.closest(".date-btn")) closeCal();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    toggleFmt(false);
    closeCal();
  }
});

$("since").value = yearAgoIso();
$("until").value = todayIso();
// страница скрыта (opacity: 0), пока не загрузятся настройки и состояние вкладки
Promise.all([loadSettings(), refresh().catch(() => {})]).then(() => {
  if (dateCheck().msg) resetDates();
  renderFormat();
  renderParallel();
  renderDateButtons();
  requestAnimationFrame(() => document.body.classList.add("ready"));
});
setInterval(refresh, 300);
setInterval(() => {
  if (mode === "setup") renderDateButtons();
}, 1000);
