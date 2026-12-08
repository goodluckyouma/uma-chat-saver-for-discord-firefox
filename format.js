(() => {
  const pad = (n) => String(n).padStart(2, "0");
  const isoDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const fmtDate = (d) => `${isoDay(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const fileStamp = (d) => `${isoDay(d)}_${pad(d.getHours())}-${pad(d.getMinutes())}`;
  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const safeUrl = (u) => (/^https?:\/\//i.test(u || "") ? u : "");
  const DISCORD_EPOCH = 1420070400000n;
  const idToDate = (id) => new Date(Number((BigInt(id) >> 22n) + DISCORD_EPOCH));
  const cmpId = (a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
  const idFromDate = (ms) => {
    const t = BigInt(ms) - DISCORD_EPOCH;
    return String((t > 0n ? t : 0n) << 22n);
  };
  const safeName = (s, max = 80) => {
    const clean = String(s).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").replace(/^\.+|[.\s]+$/g, "").trim();
    if (clean.length <= max) return clean || "discord";
    const dot = clean.lastIndexOf(".");
    const ext = dot > 0 && clean.length - dot <= 10 ? clean.slice(dot) : "";
    const stem = clean.slice(0, max - ext.length).replace(/[\uD800-\uDBFF]$/, "").trim();
    return stem + ext || "discord";
  };
  const nameOf = (u) => (u && (u.global_name || u.username)) || null;

  const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp|avif|heic|heif|tiff?|svg)$/i;
  const VID_EXT = /\.(mp4|m4v|mov|webm|mkv|avi|wmv|flv|mpe?g|3gp|ogv)$/i;
  const attachKind = (a) => {
    const t = String((a && a.type) || "").toLowerCase();
    const n = String((a && a.name) || "");
    if (t.startsWith("image/") || IMG_EXT.test(n)) return "photo";
    if (t.startsWith("video/") || VID_EXT.test(n)) return "video";
    return "file";
  };

  const SYSTEM = {
    1: tr("добавлен участник", "member added"), 2: tr("удалён участник", "member removed"), 3: tr("звонок", "call"),
    4: tr("изменено название канала", "channel name changed"),
    5: tr("изменена иконка канала", "channel icon changed"), 6: tr("закреплено сообщение", "message pinned"),
    7: tr("присоединился к серверу", "joined the server"),
    8: tr("буст сервера", "server boost"), 9: tr("буст сервера (уровень 1)", "server boost (level 1)"),
    10: tr("буст сервера (уровень 2)", "server boost (level 2)"), 11: tr("буст сервера (уровень 3)", "server boost (level 3)"),
    18: tr("создана ветка", "thread created"), 21: tr("начало ветки", "thread started"),
    24: tr("действие автомодерации", "automod action"), 46: tr("результат опроса", "poll result"),
  };
  const NORMAL = [0, 19, 20, 23];

  function cleanContent(m) {
    const users = new Map((m.mentions || []).map((u) => [u.id, nameOf(u)]));
    return String(m.content || "")
      .replace(/<@!?(\d+)>/g, (_, id) => "@" + (users.get(id) || tr("пользователь", "user")))
      .replace(/<@&\d+>/g, tr("@роль", "@role"))
      .replace(/<#\d+>/g, tr("#канал", "#channel"))
      .replace(/<a?:(\w+):\d+>/g, ":$1:")
      .replace(/<t:(\d+)(?::[a-zA-Z])?>/g, (_, t) => fmtDate(new Date(Number(t) * 1000)));
  }

  function fromApi(m) {
    const type = m.type ?? 0;
    const ref = m.referenced_message;
    return {
      id: m.id,
      date: m.timestamp ? new Date(m.timestamp) : idToDate(m.id),
      author: nameOf(m.author) || tr("Неизвестно", "Unknown"),
      authorId: (m.author && m.author.id) || null,
      bot: !!(m.author && m.author.bot),
      content: cleanContent(m),
      system: NORMAL.includes(type) ? null : SYSTEM[type] || tr(`тип ${type}`, `type ${type}`),
      edited: m.edited_timestamp ? new Date(m.edited_timestamp) : null,
      replyTo: ref ? `${nameOf(ref.author) || "?"}: ${cleanContent(ref).replace(/\s+/g, " ").slice(0, 200)}` : null,
      attachments: (m.attachments || []).map((a) => ({
        name: a.filename, url: a.url, size: a.size ?? null, type: a.content_type || "",
      })),
      embeds: (m.embeds || []).map((e) => ({
        title: e.title || "", description: e.description || "", url: e.url || "",
        image: (e.image && e.image.url) || (e.thumbnail && e.thumbnail.url) || "",
      })),
      reactions: (m.reactions || []).map((r) => ({
        emoji: r.emoji && r.emoji.id ? `:${r.emoji.name}:` : (r.emoji && r.emoji.name) || "",
        count: r.count,
      })),
      stickers: (m.sticker_items || []).map((s) => s.name),
      poll: m.poll
        ? {
            question: (m.poll.question && m.poll.question.text) || "",
            answers: (m.poll.answers || []).map((a) => (a.poll_media && a.poll_media.text) || ""),
          }
        : null,
      pinned: !!m.pinned,
    };
  }

  const sortById = (list) => list.sort((a, b) => cmpId(a.id, b.id));

  function toJSON(list, title) {
    return JSON.stringify(
      {
        channel: title,
        exportedAt: new Date().toISOString(),
        count: list.length,
        messages: list.map((r) => ({
          id: r.id, timestamp: r.date.toISOString(), author: r.author, authorId: r.authorId, bot: r.bot,
          content: r.content, system: r.system, edited: r.edited ? r.edited.toISOString() : null,
          replyTo: r.replyTo, pinned: r.pinned, attachments: r.attachments, embeds: r.embeds,
          reactions: r.reactions, stickers: r.stickers, poll: r.poll,
        })),
      },
      null,
      2
    );
  }

  function toTXT(list, title) {
    const lines = list.map((r) => {
      const reply = r.replyTo ? tr(` (в ответ на «${r.replyTo}»)`, ` (reply to “${r.replyTo}”)`) : "";
      const head = `[${fmtDate(r.date)}] ${r.author}${reply}: ${r.system ? `[${r.system}] ` : ""}`;
      const edited = r.edited ? tr(" (изменено)", " (edited)") : "";
      const extra = [
        ...r.attachments.map((a) => `${tr("вложение", "attachment")}: ${a.name} — ${a.url}`),
        ...r.embeds
          .filter((e) => e.title || e.description)
          .map((e) => `embed: ${[e.title, e.description].filter(Boolean).join(" — ")}`),
        ...r.stickers.map((n) => `${tr("стикер", "sticker")}: ${n}`),
        ...(r.poll ? [`${tr("опрос", "poll")}: ${r.poll.question} [${r.poll.answers.join(" | ")}]`] : []),
        ...(r.reactions.length ? [`${tr("реакции", "reactions")}: ${r.reactions.map((x) => `${x.emoji} ${x.count}`).join(", ")}`] : []),
      ];
      return [head + r.content + edited, ...extra.map((line) => `    ${line}`)].join("\n");
    });
    return `${title}\n${tr("Сообщений", "Messages")}: ${list.length}\n\n${lines.join("\n")}`;
  }

  function toCSV(list) {
    const q = (v) => {
      const s = String(v ?? "");
      return `"${(/^[=+\-@\t\r]/.test(s) ? "'" + s : s).replace(/"/g, '""')}"`;
    };
    const rows = ["id,timestamp,author,content,system,edited,reply_to,attachments,reactions,embeds"];
    list.forEach((r) =>
      rows.push(
        [
          r.id, r.date.toISOString(), r.author, r.content, r.system, r.edited ? r.edited.toISOString() : "",
          r.replyTo, r.attachments.map((a) => a.url).join(" "),
          r.reactions.map((x) => `${x.emoji} ${x.count}`).join(" "),
          r.embeds.map((e) => e.title || e.url).filter(Boolean).join(" | "),
        ].map(q).join(",")
      )
    );
    return "\uFEFF" + rows.join("\r\n");
  }

  const HTML_STYLE = `body{background:#0a0e1a;color:#e8ecf8;font:15px/1.45 system-ui,sans-serif;max-width:880px;margin:0 auto;padding:28px}
h1{font-size:22px;color:#fff;border-bottom:2px solid #ff3b5c;padding-bottom:8px}.m{padding:10px 0;border-bottom:1px solid rgba(255,255,255,0.08)}.h span{color:#8aa0c4;font-size:12px;margin-left:6px}
.h i{background:rgba(255,59,92,0.25);color:#ff758c;border-radius:3px;padding:1px 5px;font-size:11px;font-style:normal}
.r,.s{color:#8aa0c4;font-size:13px}.c{white-space:pre-wrap;word-break:break-word}.x{color:#f2b866;font-size:13px;margin-top:4px}
.a img,.e img{max-width:380px;max-height:320px;margin-top:6px;border-radius:6px;display:block}
.e{border-left:3px solid #ff3b5c;padding:6px 12px;margin-top:6px;background:rgba(20,28,46,0.7);border-radius:0 6px 6px 0}
a{color:#ff6b8b;text-decoration:none}a:hover{text-decoration:underline}`;

  const link = (url, text) => `<a href="${esc(url)}">${esc(text)}</a>`;
  const img = (url, alt) => `<img src="${esc(url)}" loading="lazy" alt="${esc(alt)}">`;

  function htmlAttachment(a, embedPhotos) {
    const url = safeUrl(a.url);
    if (!url) return esc(a.name);
    return embedPhotos && attachKind(a) === "photo" ? `<a href="${esc(url)}">${img(url, a.name)}</a>` : link(url, a.name);
  }

  function htmlEmbed(e, embedPhotos) {
    const url = safeUrl(e.url);
    const image = safeUrl(e.image);
    const title = e.title ? `<b>${url ? link(url, e.title) : esc(e.title)}</b>` : "";
    const description = e.description ? `<div>${esc(e.description)}</div>` : "";
    return `<div class="e">${title}${description}${embedPhotos && image ? img(image, "") : ""}</div>`;
  }

  function htmlMessage(r, embedPhotos) {
    const attachments = r.attachments.map((a) => htmlAttachment(a, embedPhotos)).join("<br>");
    const meta = fmtDate(r.date) + (r.edited ? tr(" · изменено", " · edited") : "") + (r.pinned ? tr(" · закреплено", " · pinned") : "");
    const poll = r.poll
      ? `<div class="e"><b>${tr("Опрос", "Poll")}: ${esc(r.poll.question)}</b><div>${r.poll.answers.map((a) => esc(a)).join("<br>")}</div></div>`
      : "";
    return [
      `<div class="m"><div class="h"><b>${esc(r.author)}</b>${r.bot ? ` <i>${tr("бот", "bot")}</i>` : ""} <span>${meta}</span></div>`,
      r.replyTo ? `<div class="r">↪ ${esc(r.replyTo)}</div>` : "",
      r.system ? `<div class="s">${esc(r.system)}</div>` : "",
      r.content ? `<div class="c">${esc(r.content)}</div>` : "",
      attachments ? `<div class="a">${attachments}</div>` : "",
      r.embeds.map((e) => htmlEmbed(e, embedPhotos)).join(""),
      poll,
      r.stickers.length ? `<div class="s">${tr("стикер", "sticker")}: ${esc(r.stickers.join(", "))}</div>` : "",
      r.reactions.length ? `<div class="x">${r.reactions.map((x) => `${esc(x.emoji)} ${x.count}`).join("&nbsp;&nbsp;")}</div>` : "",
      "</div>",
    ].join("");
  }

  function toHTML(list, title, embedPhotos = false) {
    const items = list.map((r) => htmlMessage(r, embedPhotos)).join("\n");
    return `<!doctype html><html lang="${DCE_LANG}"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>${HTML_STYLE}</style></head><body><h1>${esc(title)}</h1><p style="color:#8aa0c4">${tr("Сообщений", "Messages")}: ${list.length}</p>\n${items}</body></html>`;
  }

  globalThis.DCE = { isoDay, fmtDate, fileStamp, idToDate, idFromDate, cmpId, safeName, attachKind, fromApi, sortById, toJSON, toTXT, toCSV, toHTML };
})();