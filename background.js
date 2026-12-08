(() => {
  const { ZipBuilder, crcOfBlob } = DceZip;

  const MAX_PARALLEL = 16;
  const PENDING_SHOWN = 5;
  const PREVIEW_LEAD_MS = 900;
  const SHOW_DONE_MS = 1500;
  const FETCH_TRIES = 4;
  const REPORT_MS = 400;
  const MAX_THROTTLE = 10;
  const EARLY_MAX = 200;
  const LOST_LIMIT = 5;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // у файла своя пауза; если она не задана (null), действует общая пауза задания
  const isPaused = (f) => !!(f.paused ?? job?.paused);

  let job = null;

  const waiters = new Map();
  const early = new Map();
  const waitDownload = (id) =>
    early.has(id)
      ? Promise.resolve(early.get(id))
      : new Promise((resolve) => waiters.set(id, resolve));

  const toTab = (tabId, type, text, data) => {
    if (typeof tabId !== "number") return;
    browser.tabs
      .sendMessage(tabId, { type, text, data })
      .then(() => {
        if (job) job.lost = 0;
      })
      .catch(() => {
        // вкладку закрыли или перезагрузили: некому ждать результат
        if (job && ++job.lost >= LOST_LIMIT) job.stop = true;
      });
  };

  browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== "string") return;

    if (msg.type === "dce-find-download") {
      findChatDownload(msg)
        .then((id) => sendResponse({ id }))
        .catch(() => sendResponse({}));
      return true;
    }
    if (!/^dce-(zip|file)-/.test(msg.type)) return;

    if (msg.type === "dce-zip-attachments") {
      if (job) {
        sendResponse({ ok: false, busy: true });
        return;
      }
      sendResponse({ ok: true });
      runJob({ tabId: sender.tab && sender.tab.id, base: msg.base, items: msg.items, parallel: msg.parallel });
      return;
    }
    sendResponse({ ok: true });

    switch (msg.type) {
      case "dce-zip-add":
        job?.items.push(...(msg.items || []));
        break;
      case "dce-zip-end":
        if (job) job.closed = true;
        break;
      case "dce-zip-pause":
        if (!job) break;
        job.paused = !!msg.paused;
        for (const f of job.active.values()) {
          f.paused = null;
          if (job.paused) f.ctrl?.abort();
        }
        job.report?.();
        break;
      case "dce-file-pause": {
        const f = job?.active.get(msg.id);
        if (!f) break;
        f.paused = !!msg.paused;
        if (isPaused(f)) f.ctrl?.abort();
        job.report?.();
        break;
      }
      case "dce-zip-cancel":
        if (!job) break;
        job.stop = true;
        for (const f of job.active.values()) f.ctrl?.abort();
        break;
      case "dce-file-cancel": {
        const f = job?.active.get(msg.id);
        if (f) {
          f.skip = true;
          f.ctrl?.abort();
        } else if (job?.items[msg.id]) {
          job.items[msg.id].skip = true;
        }
        break;
      }
    }
  });

  browser.downloads.onChanged.addListener((delta) => {
    const state = delta.state && delta.state.current;
    if (state !== "complete" && state !== "interrupted") return;
    const w = waiters.get(delta.id);
    if (w) {
      waiters.delete(delta.id);
      w(state);
    } else if (job) {
      if (early.size >= EARLY_MAX) early.delete(early.keys().next().value);
      early.set(delta.id, state);
    }
  });

  async function findChatDownload({ base, ext, since }) {
    const esc = String(base || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp("(^|[\\\\/])" + esc + "( \\(\\d+\\))?\\." + ext + "$", "i");
    for (let i = 0; i < 12; i++) {
      const items = await browser.downloads.search({ orderBy: ["-startTime"], limit: 15 });
      const mine = items.filter(
        (d) =>
          !d.byExtensionId &&
          /^blob:https:\/\/discord\.com/.test(d.url || d.finalUrl || "") &&
          Date.parse(d.startTime) >= (since || 0) - 3000
      );
      const hit = mine.find((d) => re.test(d.filename || "")) || mine[0];
      if (hit) return hit.id;
      await sleep(300);
    }
    return null;
  }

  async function sleepInterruptible(ms, file) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms && !job.stop && !file.skip) await sleep(Math.min(200, ms));
  }

  async function waitResume(file) {
    while (isPaused(file) && !job.stop && !file.skip) await sleep(150);
    return !job.stop && !file.skip;
  }

  async function fetchBlob(file, url) {
    let chunks = [];
    let failures = 0;
    let throttled = 0;
    file.loaded = 0;
    file.total = 0;
    while (failures < FETCH_TRIES) {
      if (job.stop || file.skip) return null;
      if (isPaused(file)) {
        if (!(await waitResume(file))) return null;
        continue;
      }
      file.ctrl = new AbortController();
      try {
        const headers = file.loaded > 0 ? { Range: `bytes=${file.loaded}-` } : {};
        const r = await fetch(url, { signal: file.ctrl.signal, credentials: "omit", headers });
        if (r.status === 429) {
          if (++throttled > MAX_THROTTLE) return null;
          const wait = Math.min(30, Number(r.headers.get("retry-after")) || 2);
          await sleepInterruptible(wait * 1000, file);
          continue;
        }
        if (r.status === 416 && file.loaded > 0) {
          return new Blob(chunks, { type: file.type || "" });
        }
        if (!r.ok) {
          if (r.status >= 400 && r.status < 500) return null;
          throw new Error("HTTP " + r.status);
        }
        if (r.status === 206 && file.loaded > 0) {
          const m = /\/(\d+)\s*$/.exec(r.headers.get("content-range") || "");
          if (m) file.total = Number(m[1]);
        } else {
          chunks = [];
          file.loaded = 0;
          file.total = Number(r.headers.get("content-length")) || 0;
        }
        file.type = r.headers.get("content-type") || file.type || "";
        const reader = r.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          file.loaded += value.length;
        }
        return new Blob(chunks, { type: file.type || "" });
      } catch (e) {
        if (job.stop || file.skip) return null;
        if (isPaused(file)) continue;
        failures++;
        await sleep(800 * failures);
      }
    }
    return null;
  }

  async function runJob({ tabId, base, items, parallel }) {
    job = { stop: false, paused: false, closed: false, lost: 0, items, active: new Map(), recent: [], note: "", report: null };
    const workers = Math.min(MAX_PARALLEL, Math.max(1, Number(parallel) || 1));
    const tell = (type, text, data) => toTab(tabId, type, text, data);

    const used = new Set();
    const uniqueName = (name) => {
      const dot = name.lastIndexOf(".");
      const stem = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : "";
      let n = name;
      let i = 1;
      while (used.has(n.toLowerCase())) n = `${stem} (${++i})${ext}`;
      used.add(n.toLowerCase());
      return n;
    };

    let zip = new ZipBuilder();
    let processed = 0;
    let failed = 0;
    let skipped = 0;
    let next = 0;
    let inArchives = 0;
    let archives = 0;
    let saveFailed = false;
    const archiveIds = [];

    const upcoming = () => {
      const list = [];
      for (let k = next; k < job.items.length && list.length < PENDING_SHOWN; k++) {
        const it = job.items[k];
        if (it.skip) continue;
        list.push({ id: k, name: it.name, url: it.url, kind: it.kind, loaded: 0, total: 0, queued: true, pending: true });
      }
      return list;
    };
    const report = () => {
      const now = Date.now();
      job.recent = job.recent.filter((r) => now - r.at < SHOW_DONE_MS);
      const shown = (id, f, done) => ({
        id,
        name: f.name,
        url: f.url,
        kind: f.kind,
        loaded: f.loaded,
        total: f.total,
        skip: f.skip,
        queued: !!f.queued,
        paused: !f.queued && isPaused(f),
        done,
      });
      tell("dce-zip-progress", job.note || tr(`Скачиваю вложения: ${processed} из ${job.items.length}…`, `Downloading attachments: ${processed} of ${job.items.length}…`), {
        processed,
        total: job.items.length,
        failed,
        skipped,
        files: [
          ...job.recent.map((r) => shown(r.id, r.file, true)),
          ...[...job.active.entries()].map(([id, f]) => shown(id, f, false)),
          ...upcoming(),
        ],
      });
    };
    job.report = report;
    const ticker = setInterval(report, REPORT_MS);

    const flush = async () => {
      if (!zip.count) return true;
      const count = zip.count;
      const blob = zip.finish();
      zip = new ZipBuilder();
      const number = archives + 1;
      const file = number === 1 ? `${base}.zip` : `${base}_${tr("часть", "part")}${number}.zip`;
      const url = URL.createObjectURL(blob);
      try {
        job.note = tr("Сохраняю архив…", "Saving the archive…");
        report();
        const id = await browser.downloads.download({ url, filename: file, conflictAction: "uniquify", saveAs: false });
        const state = await waitDownload(id);
        early.delete(id);
        if (state !== "complete") return false;
        archives++;
        archiveIds.push(id);
        inArchives += count;
        return true;
      } catch (e) {
        return false;
      } finally {
        job.note = "";
        URL.revokeObjectURL(url);
      }
    };

    let chain = Promise.resolve();
    const serial = (fn) => {
      const run = chain.then(fn);
      chain = run.catch(() => {});
      return run;
    };

    const worker = async () => {
      while (!job.stop && !saveFailed) {
        if (job.paused) {
          await sleep(150);
          continue;
        }
        if (next >= job.items.length) {
          if (job.closed) break;
          await sleep(150);
          continue;
        }
        const i = next++;
        const it = job.items[i];
        if (it.skip) {
          processed++;
          skipped++;
          continue;
        }
        const file = { name: it.name, url: it.url, kind: it.kind, loaded: 0, total: 0, ctrl: null, skip: false, paused: null, queued: false, type: "" };
        job.active.set(i, file);
        file.queued = true;
        report();
        const t0 = Date.now();
        while (Date.now() - t0 < PREVIEW_LEAD_MS && !job.stop && !file.skip) await sleep(50);
        file.queued = false;
        report();
        const blob = await fetchBlob(file, it.url);
        job.active.delete(i);
        processed++;
        if (blob) job.recent.push({ id: i, file, at: Date.now() });
        report();

        if (!blob) {
          if (file.skip) skipped++;
          else if (!job.stop) failed++;
          continue;
        }
        if (!ZipBuilder.canStore(blob.size)) {
          failed++;
          continue;
        }
        try {
          await serial(async () => {
            if (saveFailed) return;
            if (!zip.fits(blob.size) && !(await flush())) {
              saveFailed = true;
              return;
            }
            const crc = await crcOfBlob(blob);
            zip.add(uniqueName(it.name), blob, crc, it.ts);
          });
        } catch {
          // один файл не лёг в архив: считаем его неудачным, остальные продолжают качаться
          failed++;
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: workers }, worker));
      await chain;

      if (!saveFailed && !(await flush())) saveFailed = true;

      const total = job.items.length;
      let text;
      let detail = "";
      if (job.stop) {
        text = tr("Скачивание остановлено.", "Download stopped.");
      } else if (saveFailed) {
        text = tr("Архив с вложениями не сохранён: скачивание было прервано.", "The attachments archive was not saved: the download was interrupted.");
      } else if (!inArchives) {
        text =
          skipped && skipped + failed >= total
            ? tr("Все вложения отменены или не скачались.", "All attachments were cancelled or failed to download.")
            : tr("Вложения скачать не удалось: Discord не отдал файлы.", "Could not download attachments: Discord did not return the files.");
      } else {
        const parts = [tr(`в архиве ${inArchives} из ${total}`, `in the archive ${inArchives} of ${total}`)];
        if (archives > 1) parts.push(tr(`архивов ${archives}`, `archives ${archives}`));
        if (skipped) parts.push(tr(`отменено ${skipped}`, `cancelled ${skipped}`));
        if (failed) parts.push(tr(`не скачалось ${failed}`, `failed ${failed}`));
        detail = parts.join(", ");
        text = tr(`Готово: ${detail}.`, `Done: ${detail}.`);
      }
      tell("dce-zip-done", text, { detail, ids: archiveIds });
    } catch (e) {
      tell("dce-zip-done", tr("Вложения скачать не удалось: ", "Could not download attachments: ") + ((e && e.message) || e), { detail: "" });
    } finally {
      clearInterval(ticker);
      early.clear();
      waiters.clear();
      job = null;
    }
  }
})();
