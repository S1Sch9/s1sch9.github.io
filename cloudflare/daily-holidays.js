import { handleSocialUpdate, processQueuedSocialPhotos } from "./social-publisher.js";

// Deploy trigger: refined editorial illustration style, topic-relevant Commons art, and evidence-based image text adjudication.

const API = "https://api.telegram.org/bot";
const CHANNEL = "@dvizhenieschool9";
const TEXT_MODEL = "@cf/google/gemma-4-26b-a4b-it";
const TEXT_MODEL_FALLBACK = "@cf/qwen/qwen3.8-27b";
const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
const AI_TIMEOUT_MS = 60000;
const POLL_CRON = "* * * * *";
const DAILY_DRAFT_HOUR = 17;
const REQUEST_TIMEOUT_MS = 25000;

export function holidayGreetingConfig(value) {
  const mode = ["morning", "day", "evening"].includes(String(value || "")) ? String(value) : "morning";
  if (mode === "day") return { mode, opening: "Добрый день ☀️", closing: "Желаем хорошего настроения! 😊" };
  if (mode === "evening") return { mode, opening: "Добрый вечер 🌙", closing: "Желаем хорошего настроения! 😊" };
  return { mode: "morning", opening: "Доброе утро ✨", closing: "Желаем вам отличного дня! 😊" };
}

export function replaceHolidayGreetingHtml(html, mode) {
  const greeting = holidayGreetingConfig(mode);
  let result = String(html || "");
  for (const opening of ["Доброе утро! ☀️", "Доброе утро ✨", "Добрый день! ☀️", "Добрый день ☀️", "Добрый вечер! 🌙", "Добрый вечер 🌙"]) {
    if (result.includes(escapeHtml(opening))) {
      result = result.replace(escapeHtml(opening), escapeHtml(greeting.opening));
      break;
    }
  }
  for (const closing of ["Желаем вам отличного дня! 😊", "Желаем хорошего настроения! 😊"]) {
    if (result.includes(escapeHtml(closing))) {
      result = result.replace(escapeHtml(closing), escapeHtml(greeting.closing));
      break;
    }
  }
  return result;
}

async function getHolidayGreeting(env) {
  const saved = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = 'holiday_greeting'").first();
  return holidayGreetingConfig(saved && saved.value);
}

function dailyMenuMarkup() {
  return {
    keyboard: [
      [{ text: "📝 Создать черновик" }],
      [{ text: "🛑 Отменить генерацию" }],
      [{ text: "✍️ Публикация" }],
      [{ text: "📊 Проверить статус" }],
      [{ text: "🌤 Приветствие" }],
      [{ text: "🖼 Загрузить зимний шаблон" }],
    ],
    resize_keyboard: true,
    is_persistent: true,
    input_field_placeholder: "Выбери действие"
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS, label = "Запрос") {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) throw new Error(label + ": превышено время ожидания (" + Math.round(timeoutMs / 1000) + " сек.).");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function withTimeout(promise, timeoutMs, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + ": превышено время ожидания (" + Math.round(timeoutMs / 1000) + " сек.).")), timeoutMs); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function withProgressHeartbeat(promise, onProgress, phase, intervalMs = 15000) {
  if (typeof onProgress !== "function") return promise;
  let elapsed = intervalMs;
  let finished = false;
  let timer = null;
  const schedule = () => {
    timer = setTimeout(async () => {
      if (finished) return;
      try { await onProgress(phase + "-wait-" + Math.round(elapsed / 1000) + "s"); } catch {}
      elapsed += intervalMs;
      schedule();
    }, intervalMs);
  };
  schedule();
  try { return await promise; }
  finally { finished = true; if (timer !== null) clearTimeout(timer); }
}

async function tg(env, method, payload) {
  const response = await fetchWithTimeout(API + env.SOVETTG_BOT_TOKEN + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload || {})
  }, REQUEST_TIMEOUT_MS, "Telegram " + method);
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error("Telegram " + method + " failed: " + String(result.description || response.status).slice(0, 180));
  return result.result;
}

async function tables(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS daily_holiday_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS daily_holiday_drafts (date TEXT PRIMARY KEY, chat_id TEXT NOT NULL, message_id INTEGER, status TEXT NOT NULL, holiday_title TEXT NOT NULL DEFAULT '', source_url TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, published_at INTEGER)").run();
  try { await env.DB.prepare("ALTER TABLE daily_holiday_drafts ADD COLUMN published_at INTEGER").run(); } catch {}
  try { await env.DB.prepare("ALTER TABLE daily_holiday_drafts ADD COLUMN scheduled_publish_at INTEGER").run(); } catch {}
  try { await env.DB.prepare("ALTER TABLE daily_holiday_drafts ADD COLUMN last_error TEXT").run(); } catch {}
  try { await env.DB.prepare("ALTER TABLE daily_holiday_drafts ADD COLUMN last_stage TEXT").run(); } catch {}
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS daily_holiday_updates (update_id INTEGER PRIMARY KEY, created_at INTEGER NOT NULL)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS daily_holiday_assets (key TEXT PRIMARY KEY, mime_type TEXT NOT NULL, file_name TEXT NOT NULL, content_base64 TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
}

function localDate() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date());
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return p.year + "-" + p.month + "-" + p.day;
}

function moscowTimestamp(date, hour, minute = 0) {
  const [year, month, day] = date.split("-").map(Number);
  return Math.floor(Date.UTC(year, month - 1, day, hour - 3, minute, 0) / 1000);
}

function moscowTimeParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(now);
  return Object.fromEntries(parts.map(part => [part.type, part.value]));
}

function shiftDate(date, days) {
  const [year, month, day] = date.split("-").map(Number);
  const value = new Date(Date.UTC(year, month - 1, day + days));
  return value.getUTCFullYear() + "-" +
    String(value.getUTCMonth() + 1).padStart(2, "0") + "-" +
    String(value.getUTCDate()).padStart(2, "0");
}

function validIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
}

function parseDateInput(value) {
  const input = String(value || "").trim();
  let match = input.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) {
    const date = match[1] + "-" + match[2].padStart(2, "0") + "-" + match[3].padStart(2, "0");
    return validIsoDate(date) ? date : null;
  }
  match = input.match(/^(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{4})$/);
  if (!match) return null;
  const date = match[3] + "-" + match[2].padStart(2, "0") + "-" + match[1].padStart(2, "0");
  return validIsoDate(date) ? date : null;
}

function formatHolidayDate(date) {
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow", day: "numeric", month: "long", year: "numeric"
  }).format(new Date(date + "T12:00:00+03:00"));
}

async function queueManualDraft(env, adminId, date) {
  await tables(env);
  if (!validIsoDate(date)) {
    await tg(env, "sendMessage", {
      chat_id: adminId,
      text: "⚠️ Можно выбрать сегодняшнюю или будущую дату. Проверь дату и попробуй ещё раз.",
      reply_markup: dailyMenuMarkup()
    });
    return { ok: false, reason: "invalid-date" };
  }
  const existing = await env.DB.prepare("SELECT status FROM daily_holiday_drafts WHERE date = ?").bind(date).first();
  if (existing && existing.status === "publishing") {
    await tg(env, "sendMessage", {
      chat_id: adminId,
      text: "ℹ️ На " + formatHolidayDate(date) + " публикация уже размещена или сейчас публикуется. Повторная генерация не запущена.",
      reply_markup: dailyMenuMarkup()
    });
    return { ok: false, reason: "already-published" };
  }
  await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES ('manual_draft_last_date', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(date).run();
  const lock = await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES ('manual_draft_requested', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE daily_holiday_state.value = ''")
    .bind(date).run();
  if (!lock.meta || !lock.meta.changes) {
    await tg(env, "sendMessage", {
      chat_id: adminId,
      text: "⏳ Сейчас уже обрабатывается другой запрос. Дождись готового черновика, затем можно выбрать следующую дату.",
      reply_markup: dailyMenuMarkup()
    });
    return { ok: false, reason: "busy" };
  }
  const modeRow = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = 'manual_draft_mode'").first();
  const draftMode = String(modeRow && modeRow.value || "image");
  const statusMessage = await tg(env, "sendMessage", {
    chat_id: adminId,
    text: "⚙️ Бот работает · «Праздник каждый день»\n\n▱▱▱▱▱▱▱▱▱▱ 2%\n⏳ Запрос принят, готовлю календарную проверку " + (draftMode === "text" ? "текстовый " : "") + "черновик на " + formatHolidayDate(date) + "…\n\nЯ буду обновлять это сообщение по мере выполнения. В канал пост попадёт только после твоего нажатия «Опубликовать».",
    // Do not attach ReplyKeyboardMarkup to this status message: Telegram only permits
    // InlineKeyboardMarkup on editMessageText, and otherwise every progress edit fails.
  });
  if (statusMessage && statusMessage.message_id) {
    await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES ('manual_draft_status_message_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(String(statusMessage.message_id)).run();
  }
  return { ok: true, date };
}

function plain(html) {
  return String(html || "").replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'").replace(/&mdash;/gi, "—").replace(/&ndash;/gi, "–")
    .replace(/&laquo;/gi, "«").replace(/&raquo;/gi, "»")
    .replace(/\s+/g, " ").trim();
}

// Calend.ru places the article inside .maintext. Reading every <p> on the page
// also collects the date timeline, unrelated holidays, captions and footer.
export function holidayArticleParagraphs(html) {
  const source = String(html || "");
  const maintext = source.match(/<div\b[^>]*class=["'][^"']*\bmaintext\b[^"']*["'][^>]*>/i);
  let articleHtml = "";
  if (maintext) {
    // The article body contains nested ad <div>s. A non-greedy </div> match
    // stops at the first ad container and silently truncates the source.
    // Walk opening/closing div tags so extraction ends at the matching wrapper.
    const divTags = /<\/?div\b[^>]*>/gi;
    divTags.lastIndex = maintext.index + maintext[0].length;
    let depth = 1;
    let tag;
    while ((tag = divTags.exec(source))) {
      if (/^<\//.test(tag[0])) depth--;
      else if (!/\/\s*>$/.test(tag[0])) depth++;
      if (depth === 0) {
        articleHtml = source.slice(maintext.index + maintext[0].length, tag.index);
        break;
      }
    }
  }
  if (!articleHtml) {
    const article = source.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
    articleHtml = article ? article[1] : "";
  }
  if (!articleHtml) return [];
  return Array.from(articleHtml.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi))
    .filter(match => !/<img\b/i.test(match[1]) && !/<sup\b/i.test(match[1]))
    .map(match => cleanHolidaySourceText(plain(match[1])))
    .filter(value => value.length >= 40 &&
      !/материалы по теме|другие праздники|подписывайтесь|открытка|адрес страницы|регистрация|комментарии/i.test(value))
    .slice(0, 14);
}

export function holidayPostQualityIssue(value) {
  const body = cleanHolidayPostBody(value);
  const paragraphs = body.split(/\n+/).map(value => value.trim()).filter(Boolean);
  if (paragraphs.length !== 3) return "нужно ровно три отдельных абзаца, сейчас: " + paragraphs.length;
  if (body.length < 260) return "текст слишком короткий (" + body.length + " символов); раскрой только подтверждённые источниками сведения, не добавляя новых фактов";
  if (body.length > 1100) return "текст слишком длинный (" + body.length + " символов); сократи повторы и оставь главное";
  const banned = /\.\.\.а также еще|адрес страницы|именины|день работника|по лицензии|фото:|calend\.ru|cookie|регистрация|подписывайтесь|\/?holidays?\/|эта тема объясняет|в справочном материале отмечается|дополнительная деталь:|праздник помогает узнать больше о людях/i;
  if (banned.test(body)) return "в тексте остались посторонние фрагменты сайта или служебные подписи";
  const seen = new Set();
  let totalSentences = 0;
  for (let index = 0; index < paragraphs.length; index++) {
    const sentences = (paragraphs[index].match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [])
      .map(sentence => sentence.trim()).filter(Boolean);
    if (sentences.length < 1 || sentences.length > 3) {
      return "в абзаце " + (index + 1) + " должно быть от одного до трёх законченных предложений, сейчас: " + sentences.length;
    }
    totalSentences += sentences.length;
    for (const sentence of sentences) {
      const key = sentence.normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/g, " ").trim().toLocaleLowerCase("ru");
      if (!key || seen.has(key)) return "обнаружено пустое или повторяющееся предложение; переформулируй мысль";
      seen.add(key);
    }
  }
  if (totalSentences < 4) return "нужно не менее четырёх содержательных предложений; не заполняй объём общими фразами";
  return "";
}

export function isQualityHolidayPostBody(value) {
  return !holidayPostQualityIssue(value);
}

// Quota-safe fallback: publish only validated source paragraphs, never invented facts.
export function sourceBackedHolidayFallback(sourceText) {
  const candidates = String(sourceText || "").split(/\n\s*\n/)
    .map(value => cleanHolidaySourceText(value))
    .filter(value => value.length >= 100 && (value.match(/[.!?](?:\s|$)/g) || []).length >= 2)
    .filter(value => !/calend\.ru|подписывайтесь|реклама|комментарии|регистрация/i.test(value));
  for (let start = 0; start + 2 < candidates.length; start++) {
    const body = candidates.slice(start, start + 3).join("\n\n");
    if (isQualityHolidayPostBody(body)) return body;
  }
  return "";
}

async function candidatesFor(date) {
  const response = await fetchWithTimeout("https://www.calend.ru/holidays/" + date + "/", {
    headers: { "Accept": "text/html", "Accept-Language": "ru-RU,ru;q=0.9" }
  }, REQUEST_TIMEOUT_MS, "Календарь");
  if (!response.ok) throw new Error("Calendar source unavailable");
  const html = await response.text();
  const re = /<div class="caption">\s*<span class="title">\s*<a href="([^"]+)">([\s\S]*?)<\/a>[\s\S]*?<p class="descr descrFixed">\s*<a href="[^"]+">([\s\S]*?)<\/a>/g;
  const list = [];
  for (const m of html.matchAll(re)) {
    const title = normalizeHolidayTitle(plain(m[2]));
    const description = cleanHolidaySourceText(plain(m[3])).slice(0, 450);
    if (!title || title.length < 5 || /именины|налоговых органов|лунного цикла/i.test(title)) continue;
    list.push({ title, description, url: new URL(m[1], "https://www.calend.ru").toString() });
    if (list.length === 10) break;
  }
  return list;
}


async function sendHolidayChoicesFromStored(env, adminId, date, choices) {
  const rows = [];
  for (let n = 0; n < choices.length; n += 2) {
    const row = [{ text: (n + 1) + ". " + choices[n].title.slice(0, 48), callback_data: "holidaypick:" + date + ":" + n }];
    if (choices[n + 1]) row.push({ text: (n + 2) + ". " + choices[n + 1].title.slice(0, 48), callback_data: "holidaypick:" + date + ":" + (n + 1) });
    rows.push(row);
  }
  rows.push([{ text: "↩️ Отмена", callback_data: "holidaycancel:" + date }]);
  const dateLabel = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", day: "numeric", month: "long", year: "numeric" })
    .format(new Date(date + "T12:00:00+03:00"));
  await tg(env, "sendMessage", {
    chat_id: adminId,
    text: "📅 Праздники на " + dateLabel + "\n\nВыбери, о каком именно празднике подготовить пост. Бот не будет выбирать за тебя:",
    reply_markup: { inline_keyboard: rows }
  });
}

async function holidaySourceDetails(item) {
  let detailText = cleanHolidaySourceText(item.description || "");
  try {
    const response = await fetchWithTimeout(item.url, {
      headers: { "Accept": "text/html", "Accept-Language": "ru-RU,ru;q=0.9" }
    }, REQUEST_TIMEOUT_MS, "Страница праздника");
    if (response.ok) {
      const html = await response.text();
      const meta = html.match(/<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]+content=["']([^"']+)["']/i);
      const paragraphs = Array.from(html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi))
        .map(m => cleanHolidaySourceText(plain(m[1])))
        .filter(p => p.length >= 40 && !/читать далее|поделиться|комментар|реклама|подпис|войдите|зарегистр/i.test(p))
        .slice(0, 6);
      const expanded = cleanHolidaySourceText([meta ? plain(meta[1]) : "", ...paragraphs].join(" "));
      if (expanded.length > detailText.length) detailText = expanded;
    }
  } catch (error) {
    console.warn("Holiday details preview source failed:", error && error.message ? error.message : "unknown error");
  }
  return detailText.slice(0, 900);
}

async function showHolidayChoices(env, adminId, date) {
  await tables(env);
  if (!validIsoDate(date)) {
    await tg(env, "sendMessage", { chat_id: adminId, text: "⚠️ Некорректная дата. Выбери дату заново.", reply_markup: dailyMenuMarkup() });
    return;
  }
  try {
    const response = await fetchWithTimeout("https://www.calend.ru/holidays/" + date + "/", {
      headers: { "Accept": "text/html", "Accept-Language": "ru-RU,ru;q=0.9" }
    }, REQUEST_TIMEOUT_MS, "Проверка даты календаря");
    if (!response.ok) throw new Error("Не удалось открыть календарь на выбранную дату.");
    const html = await response.text();
    const heading = html.match(/<meta property="og:title" content="([^"]+)"/i);
    const expected = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", day: "numeric", month: "long" })
      .format(new Date(date + "T12:00:00+03:00")).toLocaleLowerCase("ru");
    if (!heading || !heading[1].toLocaleLowerCase("ru").includes(expected)) {
      throw new Error("Календарь не подтвердил выбранную дату. Попробуй ещё раз позже.");
    }
    const all = await candidatesFor(date);
    const safe = all.filter(item =>
      !/войск|артиллер|оруж|военн|войн|трагед|смерт|болезн|медицин|курен|туалет|алкогол|вин[оа]|наркот|террор/i.test(item.title + " " + item.description)
    );
    if (!safe.length) throw new Error("На эту дату календарь не нашёл подходящих праздников для школьной рубрики.");
    await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind("holiday_choices:" + date, JSON.stringify(safe)).run();
    await sendHolidayChoicesFromStored(env, adminId, date, safe);
  } catch (error) {
    await tg(env, "sendMessage", {
      chat_id: adminId,
      text: "⚠️ Не удалось загрузить список праздников: " + String(error && error.message || "ошибка календаря").slice(0, 180),
      reply_markup: dailyMenuMarkup()
    });
  }
}

async function supplementaryHolidaySources(title, description = "") {
  const clean = value => String(value || "").replace(/\s+/g, " ").trim();
  const normalizedTitle = clean(title).toLocaleLowerCase("ru");
  const significantTerms = normalizedTitle
    .replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/)
    .filter(word => word.length >= 5 && !/^(всемирный|международный|национальный|российский|день|праздник|памяти|работников|работник|сотрудников|сотрудник)$/i.test(word));
  const queries = [
    { language: "ru", query: clean(title) },
    { language: "en", query: clean(title) }
  ];
  const collected = [];
  const seen = new Set();
  for (const item of queries) {
    try {
      const params = new URLSearchParams({
        action: "query",
        generator: "search",
        gsrsearch: item.query,
        gsrnamespace: "0",
        gsrlimit: "8",
        prop: "extracts|info",
        explaintext: "1",
        exchars: "3200",
        inprop: "url",
        format: "json"
      });
      const endpoint = "https://" + item.language + ".wikipedia.org/w/api.php?" + params.toString();
      const response = await fetchWithTimeout(endpoint, {
        headers: {
          "Accept": "application/json",
          "Accept-Language": item.language === "ru" ? "ru,en;q=0.8" : "en,ru;q=0.8",
          "User-Agent": "S1Sch9DailyHolidayBot/1.0 (holiday editorial research)"
        }
      }, REQUEST_TIMEOUT_MS, "Резервный поиск сведений о празднике");
      if (!response.ok) continue;
      const payload = await response.json();
      const pages = Object.values(payload && payload.query && payload.query.pages || {});
      const ranked = pages.map(page => {
        const pageTitle = clean(page.title).toLocaleLowerCase("ru");
        const extract = clean(page.extract);
        const haystack = (pageTitle + " " + extract).toLocaleLowerCase("ru");
        const overlap = significantTerms.filter(term => haystack.includes(term)).length;
        const titleOverlap = significantTerms.filter(term => pageTitle.includes(term)).length;
        const exactTitleMatch = pageTitle === normalizedTitle || pageTitle.includes(normalizedTitle) || normalizedTitle.includes(pageTitle);
        return { page, extract, score: titleOverlap * 5 + overlap, exactTitleMatch };
      }).filter(item =>
        item.extract.length >= 280 &&
        (item.exactTitleMatch || (significantTerms.length > 0 && item.score >= Math.min(5, significantTerms.length * 2)))
      ).sort((a, b) => Number(b.exactTitleMatch) - Number(a.exactTitleMatch) || b.score - a.score);
      for (const result of ranked.slice(0, 2)) {
        const url = String(result.page.fullurl || "");
        const key = url || String(result.page.title || "");
        if (!key || seen.has(key)) continue;
        seen.add(key);
        collected.push({
          title: clean(result.page.title),
          text: result.extract.slice(0, 2800),
          url,
          language: item.language
        });
      }
      if (collected.length >= 2) break;
    } catch (error) {
      console.warn("Supplementary holiday source unavailable (" + item.language + "):",
        error && error.message ? error.message : "unknown error");
    }
  }
  return collected.slice(0, 2);
}

export function cleanHolidaySourceText(value) {
  const raw = String(value || "").replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'").replace(/&mdash;/gi, "—").replace(/&ndash;/gi, "–")
    .replace(/\s+/g, " ").trim();
  const junk = /лунн(?:ый|ого)\s+день|день\s+лунного\s+цикла|лунного\s+цикла|данные\s+приведены\s+для\s+временн|не\s+забудьте\s+сделать\s+поправку|установите\s+на\s+вашем\s+сайте|информер|на\s+вашу\s+почту|письмо\s+со\s+ссылкой\s+подтверждения|папку\s+спам|свяжитесь\s+с\s+нами|адрес\s+страницы|подписк|войти\s+на\s+сайт|регистрац|cookie|javascript|именины|holidays?\/\d+|день\s+работника\s+налоговых\s+органов|налоговых\s+органов\s+российской\s+федерации/i;
  return (raw.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [raw]).map(part => part.trim())
    .filter(part => part.length >= 28 && !junk.test(part))
    .join(" ").replace(/\s+/g, " ").trim();
}

export function cleanHolidayPostBody(value) {
  const raw = String(value || "")
    .replace(/\r\n|\n|\r/g, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'").replace(/&mdash;/gi, "—").replace(/&ndash;/gi, "–")
    .replace(/[ \t]+/g, " ")
    .replace(/^\s*(?:(?:вот|ниже|предлагаю)\s+(?:текст|статья|вариант)[^\n]*\n+)?/i, "")
    .replace(/^\s*(?:\*\*|#{1,3})?\s*(?:абзац\s*[1-3]|параграф\s*[1-3])\s*[:.)-]?\s*/gim, "")
    .trim();
  const seen = new Set();
  let paragraphs = raw.split(/\n+/).map(paragraph => {
    const sentences = paragraph.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [paragraph];
    const unique = [];
    for (const sentence of sentences) {
      const normalized = sentence.normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/g, " ").trim().toLocaleLowerCase("ru");
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      unique.push(sentence.trim());
    }
    return unique.join(" ").replace(/\s+/g, " ").trim();
  }).filter(Boolean);
  const sentenceCounts = paragraphs.map(paragraph => (paragraph.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || []).length);
  const validParagraphLayout = paragraphs.length === 3 && sentenceCounts.every(count => count >= 1 && count <= 3);
  // Models may return one sentence per line, headings, or uneven paragraph breaks.
  // Reflow 4–9 genuine sentence units into three balanced paragraphs without padding.
  if (!validParagraphLayout) {
    const sentences = paragraphs.flatMap(paragraph =>
      (paragraph.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || []).map(sentence => sentence.trim()).filter(Boolean)
    );
    if (sentences.length >= 4 && sentences.length <= 9) {
      const grouped = [];
      const baseSize = Math.floor(sentences.length / 3);
      const extra = sentences.length % 3;
      let offset = 0;
      for (let index = 0; index < 3; index++) {
        const size = baseSize + (index < extra ? 1 : 0);
        grouped.push(sentences.slice(offset, offset + size).join(" "));
        offset += size;
      }
      paragraphs = grouped;
    }
  }
  return paragraphs.join("\n\n");
}

export function normalizeHolidayTitle(value) {
  return String(value || "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ").trim()
    .replace(/(?:https?:\/\/)?(?:www\.)?calend\.ru\S*/gi, " ")
    .replace(/\/?holidays?\/\d+(?:\/\d+){0,5}\/?/gi, " ")
    .split(/(?:именины|день работника налоговых органов)/i)[0]
    .replace(/[|•,;\s]+$/g, "").replace(/\s+/g, " ").trim();
}

export function childDayBody() {
  return "Всемирный день ребёнка посвящён защите прав детей, их безопасности и благополучию. Эта дата связана с международными документами, закрепившими право каждого ребёнка на заботу, образование и защиту. Она напоминает, что детство должно проходить в атмосфере уважения и поддержки.\n\nОсобое внимание в этот день уделяют тому, чтобы дети могли учиться, дружить, развиваться, быть услышанными и чувствовать поддержку взрослых. В разных странах проходят просветительские мероприятия и акции, посвящённые благополучию детей и соблюдению их прав.\n\nСегодня этот праздник — повод задуматься о том, какую роль взрослые и общество играют в жизни подрастающего поколения. Поддержка интересов детей и уважение к их правам помогают создавать более справедливое и доброе будущее.";
}

export function fitTelegramCaptionBody(value, maxLength) {
  const input = String(value || "").trim();
  const limit = Math.max(0, Number(maxLength) || 0);
  if (input.length <= limit) return input;
  if (limit < 80) throw new Error("Слишком длинное название праздника для подписи Telegram.");
  const clipped = input.slice(0, limit);
  const paragraphEnd = clipped.lastIndexOf("\n\n");
  if (paragraphEnd >= Math.floor(limit * 0.55)) return clipped.slice(0, paragraphEnd).trim();
  const sentenceEnd = Math.max(clipped.lastIndexOf(". "), clipped.lastIndexOf("! "), clipped.lastIndexOf("? "));
  if (sentenceEnd >= Math.floor(limit * 0.55)) return clipped.slice(0, sentenceEnd + 1).trim();
  const wordEnd = clipped.lastIndexOf(" ");
  return clipped.slice(0, wordEnd > 0 ? wordEnd : limit).trim().replace(/[,:;—-]+$/, "") + "…";
}
export function modelText(result) {
  const seen = new Set();
  const visit = (value, depth = 0) => {
    if (depth > 10 || value == null) return "";
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      return value.map(item => visit(item, depth + 1)).filter(Boolean).join("\n");
    }
    if (typeof value !== "object" || seen.has(value)) return "";
    seen.add(value);
    // Prefer actual generated text fields over serializing wrapper metadata.
    for (const key of ["text", "output_text", "generated_text", "content", "response", "result", "completion"]) {
      if (value[key] != null) {
        const found = visit(value[key], depth + 1);
        if (found) return found;
      }
    }
    if (Array.isArray(value.choices)) {
      const found = visit(value.choices, depth + 1);
      if (found) return found;
    }
    if (Array.isArray(value.output)) {
      const found = visit(value.output, depth + 1);
      if (found) return found;
    }
    if (value.message) {
      const found = visit(value.message, depth + 1);
      if (found) return found;
    }
    // Some providers return the requested JSON object as the response itself.
    if ("selected_index" in value || "body" in value || "image_prompt" in value) {
      try { return JSON.stringify(value); } catch {}
    }
    return "";
  };
  return visit(result).trim();
}

// Normalize plain text and JSON-wrapped article responses from Workers AI.
export function holidayArticleText(result) {
  let candidate = modelText(result).trim();
  for (let depth = 0; depth < 3 && candidate; depth++) {
    const cleaned = candidate.replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/, "").trim();
    if (cleaned.startsWith("{") && cleaned.endsWith("}")) {
      try {
        const parsed = JSON.parse(cleaned);
        const nested = parsed.body ?? parsed.article ?? parsed.text ?? parsed.content ?? parsed.response ?? parsed.output_text;
        if (typeof nested === "string" && nested.trim()) { candidate = nested.trim(); continue; }
      } catch {}
    }
    candidate = cleaned;
    break;
  }
  // Some Workers AI providers double-encode paragraph separators inside JSON string fields.
  // Decode those separators before paragraph validation and card rendering.
  candidate = candidate.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n").replace(/\\r/g, "\n");
  return cleanHolidayPostBody(candidate);
}
function parseObject(value) {
  const s = String(value || "").replace(/^\s*\x60{3}(?:json)?/i, "").replace(/\x60{3}\s*$/, "").trim();
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("AI JSON missing");
  return JSON.parse(s.slice(a, b + 1));
}

// Independent pre-send fact check: compare every factual claim with collected
// source material. A failed or ambiguous check blocks the draft.
export async function verifyHolidayArticleFacts(env, title, body, sources) {
  const sourceText = String(sources || "").trim();
  if (sourceText.length < 500) {
    return { ok: false, reason: "Недостаточно исходных материалов для проверки фактов." };
  }
  const answer = await withTimeout(env.AI.run(TEXT_MODEL_FALLBACK, {
    messages: [
      {
        role: "system",
        content: "Ты независимый фактчекер и выпускающий редактор. Ты НЕ автор текста. Проверяй каждое утверждение только по переданным источникам. Не считай правдоподобие доказательством. Не добавляй сведения из памяти. Если подтверждения нет, отметь claim как unsupported. Если источники расходятся — contradiction. Выявляй бессмысленные, бессвязные, выдуманные, чрезмерно обобщённые и не относящиеся к теме фразы. Верни строго JSON без Markdown с ключами decision, unsupported_claims, contradictions, nonsense_or_irrelevant и reason. decision должен быть PASS или REJECT. PASS разрешён только если ВСЕ фактические утверждения подтверждаются источниками, нет противоречий, бессмыслицы и выдуманных деталей. При любом сомнении — REJECT."
      },
      {
        role: "user",
        content: "ТЕМА: " + title + "\n\nИСТОЧНИКИ (единственная допустимая база проверки):\n" + sourceText.slice(0, 9000) + "\n\nТЕКСТ ДЛЯ ПРОВЕРКИ:\n" + body + "\n\nПроверь каждое конкретное утверждение: даты, имена, места, происхождение, статистику, традиции, причинно-следственные связи и современные сведения. Не засчитывай утверждение только потому, что оно звучит убедительно."
      }
    ],
    chat_template_kwargs: { enable_thinking: false, clear_thinking: true },
    max_tokens: 900,
    temperature: 0
  }), AI_TIMEOUT_MS, "Независимая проверка достоверности статьи");
  const result = parseObject(modelText(answer));
  const decision = String(result.decision || "").toUpperCase();
  const issues = []
    .concat(Array.isArray(result.unsupported_claims) ? result.unsupported_claims : [])
    .concat(Array.isArray(result.contradictions) ? result.contradictions : [])
    .concat(Array.isArray(result.nonsense_or_irrelevant) ? result.nonsense_or_irrelevant : []);
  if (decision !== "PASS" || issues.length) {
    return {
      ok: false,
      reason: String(result.reason || "Обнаружены неподтверждённые или сомнительные утверждения.").slice(0, 500),
      issues: issues.slice(0, 8).map(value => String(value).slice(0, 180))
    };
  }
  return { ok: true, reason: "Все проверенные утверждения подтверждены переданными материалами." };
}


const ROBOTO_BLACK_WIDTHS = {
  А:.681,Б:.625,В:.645,Г:.558,Д:.742,Е:.560,Ё:.560,Ж:1.043,З:.629,И:.693,Й:.693,
  К:.647,Л:.705,М:.876,Н:.703,О:.690,П:.704,Р:.651,С:.656,Т:.631,У:.633,Ф:.838,
  Х:.639,Ц:.772,Ч:.699,Ш:.966,Щ:1.046,Ъ:.779,Ы:.872,Ь:.623,Э:.636,Ю:.972,Я:.572,
  " ":.249,"-":.450
};
function robotoBlackWidth(value, fontSize) {
  return Array.from(String(value || "")).reduce((sum, char) => sum + (ROBOTO_BLACK_WIDTHS[char] || .62) * fontSize, 0);
}
function wrapHolidayTitle(value, maxWidth = 430, fontSize = 76) {
  const words = String(value || "").toLocaleUpperCase("ru").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    if (robotoBlackWidth(word, fontSize) > maxWidth) {
      if (line) { lines.push(line); line = ""; }
      let chunk = "";
      for (const char of Array.from(word)) {
        const candidate = chunk + char;
        if (chunk && robotoBlackWidth(candidate + "-", fontSize) > maxWidth) {
          lines.push(chunk + "-");
          chunk = char;
        } else chunk = candidate;
      }
      line = chunk;
      continue;
    }
    const next = line ? line + " " + word : word;
    if (line && robotoBlackWidth(next, fontSize) > maxWidth) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}
function fitHolidayTitle(value, maxWidth = 690) {
  for (let fontSize = 58; fontSize >= 34; fontSize -= 2) {
    const lines = wrapHolidayTitle(value, maxWidth, fontSize);
    if (lines.length <= 4) return { lines, fontSize };
  }
  throw new Error("Название праздника слишком длинное для исходного шаблона. Черновик не отправлен.");
}

function holidayIllustration(title) {
  const t = String(title || "").toLocaleLowerCase("ru");
  if (/космос|космонавт|астрон/.test(t)) return '<g stroke="#21105f" stroke-width="9" stroke-linejoin="round"><path d="M132 28 C92 70 90 145 132 188 C174 145 172 70 132 28Z" fill="#ffcf55"/><path d="M132 45 L132 180" stroke="#fff"/><path d="M94 122 L56 157 L108 165 M170 122 L208 157 L156 165" fill="#ef6b59"/><circle cx="132" cy="100" r="22" fill="#65b9d4"/><path d="M110 180 L90 218 L132 202 L174 218 L154 180" fill="#ef6b59"/></g>';
  if (/наук|математ|физик|хим|изобрет/.test(t)) return '<g stroke="#21105f" stroke-width="9" fill="none"><ellipse cx="132" cy="128" rx="96" ry="42"/><ellipse cx="132" cy="128" rx="96" ry="42" transform="rotate(60 132 128)"/><ellipse cx="132" cy="128" rx="96" ry="42" transform="rotate(120 132 128)"/><circle cx="132" cy="128" r="18" fill="#ffcf55"/><circle cx="48" cy="128" r="12" fill="#ef6b59"/><circle cx="178" cy="45" r="12" fill="#65b9d4"/></g>';
  if (/музык|песн|композ|танц/.test(t)) return '<g stroke="#21105f" stroke-width="9" stroke-linejoin="round"><path d="M112 42 V160 C92 145 54 154 50 180 C46 215 104 221 112 187 V88 L208 65 V145 C188 130 150 140 146 166 C142 201 200 207 208 173 V34Z" fill="#ef6b59"/><path d="M112 88 L208 65" stroke="#fff" stroke-width="7"/></g>';
  if (/эколог|природ|лес|земл|вод|живот|птиц|растен/.test(t)) return '<g stroke="#21105f" stroke-width="9" stroke-linejoin="round"><path d="M132 218 C36 160 54 58 210 36 C214 142 176 196 132 218Z" fill="#75bd82"/><path d="M132 218 C128 154 146 100 194 55" fill="none" stroke="#fff" stroke-width="8"/><path d="M130 160 L90 120 M151 126 L184 111" fill="none" stroke="#fff" stroke-width="7"/></g>';
  if (/книг|чтен|писател|поэз|литератур|школ|учител/.test(t)) return '<g stroke="#21105f" stroke-width="9" stroke-linejoin="round"><path d="M28 60 Q82 38 132 72 V210 Q82 176 28 194Z" fill="#65b9d4"/><path d="M236 60 Q182 38 132 72 V210 Q182 176 236 194Z" fill="#ef6b59"/><path d="M132 72 V210" fill="none" stroke="#fff"/><path d="M52 92 Q84 82 106 98 M52 124 Q84 114 106 130 M158 98 Q184 82 212 92 M158 130 Q184 114 212 124" fill="none" stroke="#fff" stroke-width="7"/></g>';
  return '<g stroke="#21105f" stroke-width="9" stroke-linejoin="round"><path d="M44 100 L132 48 L220 100 V212 H44Z" fill="#65b9d4"/><path d="M44 100 L132 154 L220 100" fill="#ef6b59"/><path d="M132 48 V154" fill="none" stroke="#fff"/><path d="M132 20 L145 45 L173 49 L153 69 L158 98 L132 84 L106 98 L111 69 L91 49 L119 45Z" fill="#ffcf55"/></g>';
}


export function fallbackHolidayIllustrationSubject(title, description = "", body = "") {
  const clean = value => String(value || "").replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ").trim();
  const holiday = clean(title).slice(0, 110);
  const meaning = clean(description).slice(0, 180);
  return "Create one unmistakable, literal emblematic drawing for the exact holiday “" +
    holiday + "”. Choose the single best-known object or symbol directly associated with this holiday" +
    (meaning ? "; its verified meaning is: " + meaning : "") +
    ". Do not illustrate article paragraphs, unrelated examples, generic celebration imagery or incidental words. Use one main subject and at most one small supporting symbol.";
}

export function holidayIllustrationSubjectForTitle(title, description = "", body = "", aiSubject = "") {
  const clean = value => String(value || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  const name = clean(title).toLocaleLowerCase("ru");

  // Match the holiday title first. Do not let article text or a model-suggested
  // image prompt override the actual holiday being illustrated.
  if (/день\s+спасател|спасател\s+российской\s+федерац/.test(name)) {
    return "One clearly recognizable professional Russian emergency rescuer, shown as a single adult waist-up figure in a clean orange-and-deep-navy rescue uniform and a bright orange protective helmet. The rescuer is the dominant subject, with one small red emergency-rescue shield emblem without letters. Calm, capable, reassuring expression; no action scene, danger, flames, rubble, or injured people. No flags, no flagpoles, no coat of arms, no gifts, no sun, no unrelated people or objects.";
  }
  if (/риэлтор|риелтор|недвижим|агентств[оа]\\s+недвижим/.test(name)) {
    return "One unmistakable real-estate symbol: a large elegant silver house key with no key ring or loop, placed beside a small clean architectural model of a modern apartment building; both objects clearly visible, no people. No flags, no flagpoles, no village cottages, no wooden kiosks, no signs, no labels, no writing.";
  }
  if (/риэлтор|риелтор|недвижим|агентств[оа]\\s+недвижим/.test(name)) {
    return [
      "Create one square, refined hand-drawn editorial illustration for a school holiday calendar about REAL ESTATE AGENTS. The subject must be unmistakable: one large elegant silver house key with no key ring or loop in the foreground, beside a small precise architectural model of a modern apartment building. The key and building model must dominate the image and be instantly recognizable at thumbnail size.",
      "Carefully crafted picture-book artwork, delicate coloured-pencil contours, fine pencil hatching, soft watercolor and gouache shading, tasteful natural stone, warm wood and muted burgundy accents; polished, coherent and professionally illustrated.",
      "Pure flat solid white background edge to edge. One isolated composition, centered, no scene.",
      "Absolutely no text of any kind: no letters, words, pseudo-writing, captions, labels, signs, numbers, logos, watermark or signature. Do not write the holiday name.",
      "No flags of any country, no flagpoles, no village, no cottage, no wooden kiosk, no shop, no cabin, no landscape, no people, no faces, no extra props, no poster, no card, no border, no frame, no shadow or gradient."
    ].join(" ");
  }
  if (/день\\s+лохматых/.test(name)) {
    return "One single large, unmistakable playful tuft of tousled, fluffy human hair, with clearly visible loose curls and flyaway strands; hair itself only. No birds, animals, gifts, presents, boxes, ribbons, balloons, people, faces, combs, or unrelated objects.";
  }
  if (/день\s+ча[яю]|чай/.test(name)) {
    return "One elegant traditional ceramic teapot with one matching teacup and two or three loose tea leaves; unmistakably tea, no other food or drink.";
  }
  if (/карамел/.test(name)) {
    return "Several clearly recognizable caramel candies: glossy translucent amber-golden hard caramel sweets, with one piece broken open to show the solid caramel texture. The candies are the only main subject; no chocolate, lollipops, candy canes, wrappers, flags, national symbols, Christmas decorations, trees, gifts, people, or scenery.";
  }
  if (/день\s+прав\w*\s+человек|прав\w*\s+человек/.test(name)) {
    return "One small white dove holding an olive sprig, beside a simple balanced blue scale symbol; peaceful civic symbolism, restrained blue accent, no text or emblem.";
  }
  if (/день\s+реб[её]нка|прав\w*\s+реб[её]нка|детств/.test(name)) {
    return "Two or three children standing together, clearly recognizable as children; one warm, simple symbol of childhood.";
  }
  if (/худож|живопис|искусств|рисован|картин/.test(name)) {
    return "One wooden artist's palette with a few distinct paint colours and one paintbrush; unmistakably painting and visual art.";
  }
  if (/геро[ея]в?\s+отечества|геро[ея]\s+россии|день\s+героя/.test(name)) {
    return "One unmistakable Gold Star medal of the Hero of the Russian Federation: a large, clean five-point polished gold star, attached by a small suspension ring to a compact rectangular red moire-ribbon mount. Show the complete award front-facing, with the star clearly larger than the ribbon mount. Accurate real medal proportions; no extra decorations.";
  }
  if (/гиннесс|рекорд/.test(name)) {
    return "One golden trophy beside one closed, unlettered record book; unmistakably world records.";
  }
  if (/семь|семейн|родител|матер|отц/.test(name)) {
    return "A small family group of parents and children standing close together; instantly recognizable as family.";
  }
  if (/волонт|добровол/.test(name)) {
    return "Two hands passing a small helping hand or a simple parcel; clearly recognizable as volunteering and helping others.";
  }
  if (/учител|педагог|наставник/.test(name)) {
    return "One open book beside a simple wooden pointer; unmistakably teaching and education.";
  }
  if (/книг|чтен|литератур|писател|поэз|библиотек/.test(name)) {
    return "One open book with blank pages and a small bookmark; unmistakably reading and literature.";
  }
  if (/музык|песн|мелод|композ|оркестр/.test(name)) {
    return "One violin with its bow; unmistakably music, no notes or lettering.";
  }
  if (/танц|хореограф|балет/.test(name)) {
    return "One graceful dancer in a clear mid-dance pose; unmistakably dance.";
  }
  if (/эколог|природ|лес|дерев|растен|цвет|земл|сад/.test(name)) {
    return "One small green seedling with visible leaves growing from a little patch of soil; unmistakably nature and the environment.";
  }
  if (/наук|физик|математ|технолог|робот|изобрет|астроном|хим/.test(name)) {
    return "One classic laboratory microscope; unmistakably science and discovery.";
  }
  if (/космос|космонавт|планет/.test(name)) {
    return "One clearly recognizable astronaut in a spacesuit beside one small planet; unmistakably space exploration.";
  }
  if (/спорт|футбол|олимп|атлет|соревнован/.test(name)) {
    return "One clearly recognizable sports ball; unmistakably sport.";
  }
  if (/живот|питом|кош|собак|птиц|зоол/.test(name)) {
    return "One accurately drawn animal directly named by the holiday title; no other animals or props.";
  }

  // Never reuse article text or an unverified AI-generated subject as the image
  // brief. For less familiar dates, derive a restrained visual from the title
  // and its short official description only.
  return fallbackHolidayIllustrationSubject(title, description);
}

export function buildHolidayIllustrationPrompt(title, description, subject) {
  const holiday = String(title || "").replace(/\s+/g, " ").trim().slice(0, 110);
  const name = holiday.toLocaleLowerCase("ru");
  const heroHoliday = /геро[ея]в?\s+отечества|геро[ея]\s+россии|день\s+героя/.test(name);
  const visual = String(subject || "").replace(/\\s+/g, " ").trim().slice(0, 240);

  if (/день\s+спасател|спасател\s+российской\s+федерац/.test(name)) {
    return [
      "Create one square, refined hand-drawn editorial illustration for the Day of the Rescuer of the Russian Federation. Show exactly ONE professional adult emergency rescuer from the waist up, wearing a clearly recognizable orange protective rescue helmet and a carefully drawn orange-and-deep-navy rescue uniform. The rescuer must be large and central, filling about 78 percent of the square; face and helmet clearly visible, confident calm expression.",
      "High-quality hand-drawn 2D picture-book editorial art matching the established school calendar series: delicate coloured-pencil contours, fine pencil hatching, layered soft watercolor and gouache shading, carefully finished fabric and helmet details, restrained orange, deep navy and burgundy accents.",
      "Pure flat solid white background edge to edge. One isolated centered portrait, not an action scene.",
      "Absolutely no text, letters, numbers, labels, signs, logos, watermark, signature or pseudo-writing. No Russian flag or any other flag, no flagpole, no coat of arms, no gifts, no presents, no sun, no Christmas decorations, no extra people, no vehicles, no fire, no smoke, no rubble, no danger, no injured people, no scenery, no poster, no card, no border, no frame, no shadow or gradient."
    ].join(" ");
  }

  if (/риэлтор|риелтор|недвижим/.test(name)) {
    return [
      "Create one square, refined hand-drawn editorial illustration for a school holiday calendar about real-estate agents. The unmistakable main subject is one large elegant silver house key with no key ring or loop in the foreground, beside one small, clearly recognizable architectural scale model of a modern apartment building. The key and miniature building model must both be fully visible, centered, and large enough to recognize at thumbnail size.",
      "Use the established calendar series style: delicate coloured-pencil contours, fine pencil hatching, layered soft watercolor and gouache shading, carefully finished picture-book artwork; restrained burgundy, warm stone, muted red and soft blue accents.",
      "Pure flat solid white background edge to edge. Isolated centered composition; the miniature building is an object, not a background scene.",
      "No text of any kind: no letters, words, pseudo-writing, captions, labels, signs, numbers, logos, watermark or signature. No flags, flagpoles, cottages, village houses, kiosks, shops, people, faces, streets, landscapes, rooms, extra props, collage, poster, card, border, frame, shadow or gradient."
    ].join(" ");
  }

  if (/день\\s+лохматых/.test(name)) {
    return [
      "Create one square refined hand-drawn school-calendar illustration of a single abundant tousled fluffy hairstyle: clearly recognizable messy hair with loose curls and flyaway strands. Hair only, centered and large.",
      "Established series style: delicate coloured-pencil contours, fine pencil hatching, soft watercolor and gouache shading, carefully finished, tasteful burgundy, warm brown and muted natural accents.",
      "Pure solid white background edge to edge.",
      "Absolutely no text, letters, words, captions, labels, handwriting, logos, watermark, signature or numbers.",
      "Absolutely no birds, feathers, animals, gifts, presents, gift boxes, ribbons, bows, balloons, packages, people, faces, combs, brushes, hats, flowers, unrelated objects, poster, greeting card, frame, border, shadow or gradient."
    ].join(" ");
  }
  if (/день\s+ча[яю]|чай/.test(name)) {
    return [
      "Create a single square fine-art illustration of ONLY one elegant traditional ceramic teapot and one matching teacup, with at most three small tea leaves. The teapot and cup are the only subjects and fill the center of the image.",
      "Hand-drawn school-calendar picture-book artwork, delicate coloured-pencil contours, fine pencil hatching, soft watercolor and gouache shading, refined and carefully finished, restrained burgundy, warm tea-brown, muted green and soft blue accents.",
      "Completely blank pure white background, edge to edge. No scene, no decorations around the objects.",
      "The image must contain absolutely ZERO text of any kind: no words, no letters, no calligraphy, no handwriting, no labels, no logos, no watermark, no numbers, no signatures, no symbols resembling writing. Do not write the holiday name. Do not draw a poster, greeting card, packaging or a label.",
      "No church, cathedral, building, airplane, vehicle, landscape, people, unrelated objects, food, coffee, flags, frame, border, paper texture, shadow or gradient."
    ].join(" ");
  }

  if (/карамел/.test(name)) {
    return [
      "Create one square, unmistakable fine-art illustration of caramel candies ONLY: several large glossy translucent amber-golden hard caramel sweets, with one piece broken open so its solid caramel interior is clearly visible. The candies must dominate the center and be immediately recognizable at thumbnail size.",
      "Refined hand-drawn school-calendar picture-book artwork, delicate coloured-pencil contours, fine pencil hatching, soft watercolor and gouache shading; rich honey, amber and warm golden-brown caramel tones, carefully finished.",
      "Completely blank pure white background edge to edge. Isolated centered confectionery still life, not a celebration scene.",
      "Absolutely zero text: no letters, words, numbers, labels, logos, wrappers with writing, watermark or signature. No flags, Russian flag, coat of arms, national symbols, Christmas tree, ornaments, garlands, gifts, candy canes, chocolate, lollipops, people, faces, shops, scenery, poster, greeting card, frame, border, shadow or gradient."
    ].join(" ");
  }

  // Neutral visual wording avoids false-positive prompt safety classification.
  if (/день\s+прав\w*\s+человек|прав\s+человек/.test(name)) {
    return [
      "Create one square editorial illustration only, not a poster, greeting card, flyer, page or collage. Show one large, unmistakable white dove carrying an olive branch beside one simple balanced blue justice scale. The dove and scales must be the main artwork, large and prominent, together filling about 78 percent of the square and clearly recognizable at thumbnail size.",
      "Refined hand-drawn 2D picture-book illustration for a high-quality school holiday calendar: confident dark-blue pencil contours, delicate coloured-pencil hatching, layered soft watercolor and gouache shading, clean professional drawing, balanced composition and carefully finished details.",
      "Pure solid white background edge to edge, centered artwork and only a narrow clean white margin.",
      "Absolutely no text, letters, numbers, captions, labels, typography, watermark, logos, flags, pink or coloured rectangle, inset panel, paper, poster layout, card design, border, frame, shadow, gradient, scenery or extra objects."
    ].join(" ");
  }

  // FLUX Schnell follows short, concrete composition instructions more reliably; avoid narrative scene prompts.
  // than long prose. Keep the hero-day brief deliberately literal: one medal,
  // no people, no landscape, and no background beyond white.
  if (heroHoliday) {
    return [
      "A historically accurate Gold Star medal of the Hero of the Russian Federation, not a generic badge: one large, unmistakable five-point polished gold star attached by a small suspension ring to a compact rectangular red moire-ribbon mount. The five-point star is the dominant shape; the red ribbon mount is clearly visible directly beneath it. Show the complete award front-facing, centered, with clean recognizable medal proportions; the award fills about 84 percent of the square.",
      "Match the established holiday-card artwork: delicate coloured-pencil contours, gentle watercolor and gouache shading, subtle hand-drawn texture, restrained realistic gold and deep red; elegant, calm, respectful, visually coherent with a refined school calendar illustration.",
      "Flat pure white #FFFFFF background, evenly lit and empty. No scene, no scenery, no village, no buildings, no people, no flowers, no extra props, no collage.",
      "No central portrait, no emblem inside the star, no extra stars, no medal collection, no text, letters, numbers, labels, logos, watermark, outer border, frame, drop shadow, gradient or paper texture. Square composition; the Gold Star award must be immediately recognizable."
    ].join(" ");
  }

  return [
    "Draw one simple, unmistakable hand-drawn school-calendar illustration for the holiday: " + holiday + ".",
    "No text, letters, numbers, signs, logos or watermark.",
    "no flags of any country, village, landscape, room, buildings, scenery.",
    "SUBJECT: " + visual + ". Show exactly ONE main subject and at most ONE small directly related supporting element. No people or scenery unless a person is essential to the holiday symbol.",
    "Clearly hand-drawn 2D storybook illustration, NOT a photograph, NOT photorealistic, NOT 3D, NOT glossy digital clipart. fine coloured-pencil outlines, soft watercolour and gouache shading. Artist-made coloured-pencil linework with slightly organic imperfect contours, visible pencil hatching, layered translucent watercolor washes and gouache highlights; tactile illustrated-book finish. Simple elegant shapes, carefully painted details, restrained burgundy, muted red, golden ochre, leaf green and soft blue palette. The handmade drawing technique must be unmistakable at first glance.",
    "Background must be pure flat solid white #FFFFFF only, edge to edge. Isolated subject, large and centered.",
    "Absolutely no flags of any country, national flags, flagpoles, random tricolours, village, landscape, room, buildings, scenery, background objects, unrelated people, extra props, collage, text, letters, numbers, signs, logos, watermark, frame, border, gradient, paper texture or shadow."
  ].join(" ").slice(0, 1200);
}
export function guinnessIllustrationSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 500">
    <defs>
      <linearGradient id="gold" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff0a6"/><stop offset=".42" stop-color="#e7a928"/><stop offset="1" stop-color="#a96812"/></linearGradient>
      <linearGradient id="page" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fffef9"/><stop offset="1" stop-color="#e9e5d9"/></linearGradient>
      <linearGradient id="cover" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#283b66"/><stop offset="1" stop-color="#101b3f"/></linearGradient>
    </defs>
    <g stroke="#21145f" stroke-width="8" stroke-linejoin="round" stroke-linecap="round">
      <path d="M76 335 Q250 300 424 335 L398 410 Q250 448 102 410Z" fill="url(#cover)"/>
      <path d="M91 333 Q166 298 249 329 Q333 298 409 333 L390 387 Q319 370 250 399 Q181 370 110 387Z" fill="url(#page)"/>
      <path d="M250 329 Q250 364 250 399" fill="none"/>
      <path d="M178 113 Q134 104 129 145 Q125 188 193 207 L207 181 Q164 164 165 143 Q166 132 181 139Z" fill="url(#gold)"/>
      <path d="M322 113 Q366 104 371 145 Q375 188 307 207 L293 181 Q336 164 335 143 Q334 132 319 139Z" fill="url(#gold)"/>
      <path d="M178 91 Q250 111 322 91 L305 190 Q250 230 195 190Z" fill="url(#gold)"/>
      <path d="M205 110 Q250 124 295 110 L286 171 Q250 194 214 171Z" fill="#f8d56b" stroke-width="5"/>
      <path d="M250 119 L260 143 L286 145 L267 163 L272 188 L250 175 L228 188 L233 163 L214 145 L240 143Z" fill="#fff2b4" stroke-width="5"/>
      <path d="M220 197 Q250 211 280 197 L276 232 Q250 247 224 232Z" fill="url(#gold)"/>
      <path d="M211 231 Q250 244 289 231 L299 259 Q250 278 201 259Z" fill="url(#gold)"/>
      <path d="M197 260 Q250 280 303 260 L310 282 Q250 306 190 282Z" fill="url(#gold)"/>
      <path d="M215 282 L285 282 L276 310 L224 310Z" fill="url(#gold)"/>
      <path d="M183 310 Q250 326 317 310 L328 330 Q250 352 172 330Z" fill="url(#gold)"/>
    </g>
  </svg>`;
}

function holidaySvgDataUrl(svg) {
  const bytes = new TextEncoder().encode(svg);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return "data:image/svg+xml;base64," + btoa(binary);
}

async function findCommonsHolidayIllustration(env, title, description, subject) {
  const holidayName = String(title || "").toLocaleLowerCase("ru");
  const artHoliday = /худож|живопис|искусств|рисован|картин/.test(holidayName);
  const heroHoliday = /геро[ея]в?\s+отечества|геро[ея]\s+россии|день\s+героя/i.test(holidayName);
  const query = heroHoliday
    ? "Hero Russia medal Gold Star"
    : /гиннесс|рекорд/i.test(holidayName)
      ? "Guinness World Records trophy book"
      : artHoliday
        ? "artist painter painting canvas easel paintbrush palette art studio"
        : /день\s+реб[её]нка|прав\w*\s+реб[её]нка|детств/i.test(holidayName)
          ? "World Children's Day children playing together friends school"
          : [title, subject, description, "hand-painted editorial illustration watercolor gouache"].filter(Boolean).join(" ").replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").slice(0, 190);
  const api = "https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrlimit=20&gsrsearch=" +
    encodeURIComponent(query) + "&prop=imageinfo&iiprop=url|size|mime|extmetadata&iiurlwidth=1600&format=json";
  try {
    const response = await fetchWithTimeout(api, { headers: { Accept: "application/json" } }, REQUEST_TIMEOUT_MS, "Поиск иллюстрации в Wikimedia Commons");
    if (!response.ok) return null;
    const payload = await response.json();
    const pages = Object.values(payload && payload.query && payload.query.pages || {});
    const rankedPages = pages.map(page => {
      const info = page.imageinfo && page.imageinfo[0];
      const metadata = info && info.extmetadata || {};
      const descriptionText = String(metadata.ImageDescription && metadata.ImageDescription.value || "").replace(/<[^>]*>/g, " ");
      const objectName = String(metadata.ObjectName && metadata.ObjectName.value || "");
      const label = [page.title, objectName, descriptionText].join(" ").toLocaleLowerCase("en");
      let score = 0;
      if (/illustration|illustrated|watercolou?r|gouache|digital painting|hand.?drawn|painted|artwork|drawing|storybook|editorial art/i.test(label)) score += 3;
      if (/photograph|photography|photo of|camera|real photo/i.test(label)) score -= 2;
      if (!heroHoliday && /vector|clip.?art|icon|logo|diagram|infographic|symbol|cartoon|3d render|computer generated/i.test(label)) score -= 9;
      if (heroHoliday) {
        if (/medal|medallion|decoration|order of|award|honou?r|hero|star of|laurel|ribbon|george cross|hero of russia|геро|медал|орден|награда/i.test(label)) score += 8;
        if (/food|nut|hazelnut|walnut|peanut|dessert|candy|logo|clip.?art|diagram|poster|weapon|gun|rifle|battle|explosion/i.test(label)) score -= 12;
        // A rendered medal can be a faithful, detailed illustration; do not reject it only for being a 3D render.
        if (/photograph|photography|photo of|close.?up|museum object|award medal/i.test(label)) score += 5;
        if (/russia|russian|fatherland|homeland|military award/i.test(label)) score += 3;
      } else if (artHoliday) {
        if (/artist|painter|painting|artwork|paintbrush|easel|canvas|palette|art studio|drawing|fine art|portrait|museum|gallery/.test(label)) score += 5;
        if (/earth|globe|planet|world map|flag|logo|icon|clip.?art|diagram|poster/.test(label)) score -= 8;
      } else {
        if (/children|child|childhood|kids|play|school|friend/.test(label)) score += 5;
        if (/world.?children.?s.?day/.test(label)) score += 8;
        if (/planet|earth|globe|space/.test(label) && /день\s+реб[её]нка|детств/i.test(holidayName)) score -= 8;
      }
      if (!heroHoliday && !artHoliday) {
        const topicTerms = [String(title || ""), String(subject || "")].join(" ").toLocaleLowerCase("ru")
          .split(/[^\p{L}\p{N}]+/u).filter(word => word.length >= 5)
          .filter(word => !/международный|всемирный|национальный|российский|праздник|день|сегодня|иллюстрация|рисунок|красивый/i.test(word));
        if (topicTerms.some(word => label.includes(word))) score += 6;
      }
      return { page, score, info };
    }).sort((a, b) => b.score - a.score);
    for (const { page, score, info } of rankedPages.slice(0, 20)) {
      if (heroHoliday && score < 5) continue;
      if (artHoliday && score < 5) continue;
      if (!heroHoliday && !artHoliday && score < 6) continue;
      if (!info || !info.thumburl) continue;
      if (Number(info.thumbwidth || info.width || 0) < 500 || Number(info.thumbheight || info.height || 0) < 500) continue;
      if (Number(info.size || 0) > 20000000) continue;
      const metadata = info.extmetadata || {};
      const license = String(metadata.LicenseShortName && metadata.LicenseShortName.value || "").toLowerCase();
      if (!/(public domain|cc0|creative commons zero)/i.test(license)) continue;
      const imageResponse = await fetchWithTimeout(info.thumburl, {}, REQUEST_TIMEOUT_MS, "Загрузка иллюстрации Wikimedia Commons");
      if (!imageResponse.ok) continue;
      const contentType = String(imageResponse.headers.get("content-type") || info.thumbmime || info.mime || "");
      if (!/^image\\/(png|jpeg|webp)/i.test(contentType)) continue;
      const bytes = new Uint8Array(await imageResponse.arrayBuffer());
      if (!bytes.length || bytes.length > 5000000) continue;
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      const dataUrl = "data:" + contentType.split(";")[0] + ";base64," + btoa(binary);
      // Commons topic/style relevance, dimensions and public-domain/CC0 license are checked above.
      return dataUrl;
    }
  } catch (error) {
    console.warn("Wikimedia Commons illustration search unavailable; using local illustrated fallback:", error && error.message ? error.message : "unknown error");
  }
  return null;
}

export function holidayQuotaFallbackSvg(title, description = "", subject = "") {
  const text = [title, description, subject].join(" ").toLocaleLowerCase("ru");
  let artwork = "";
  if (/геро[ея]в?\s+отечества|геро[ея]\s+россии|день\s+героя/.test(text)) {
    artwork = '<defs>' +
      '<linearGradient id="heroGold" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff9d8"/><stop offset=".18" stop-color="#f4d77d"/><stop offset=".42" stop-color="#b77b22"/><stop offset=".62" stop-color="#f9e6a1"/><stop offset=".82" stop-color="#c28a2e"/><stop offset="1" stop-color="#76501b"/></linearGradient>' +
      '<linearGradient id="heroRibbon" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#650d20"/><stop offset=".22" stop-color="#c51e3a"/><stop offset=".5" stop-color="#f04b5c"/><stop offset=".78" stop-color="#b31332"/><stop offset="1" stop-color="#56091b"/></linearGradient>' +
      '<radialGradient id="heroBg"><stop offset="0" stop-color="#fffdf7"/><stop offset="1" stop-color="#eee9df"/></radialGradient>' +
      '<filter id="heroShadow" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="13"/></filter>' +
      '<filter id="heroMetal"><feGaussianBlur stdDeviation="1.2"/></filter>' +
      '</defs>' +
      '<rect width="500" height="500" rx="34" fill="url(#heroBg)"/>' +
      '<ellipse cx="250" cy="414" rx="145" ry="25" fill="#47351f" opacity=".18" filter="url(#heroShadow)"/>' +
      '<g fill="none" stroke="#355b3d" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M92 393 C38 322 66 192 147 115 C125 191 131 293 206 365" stroke-width="13"/>' +
        '<path d="M408 393 C462 322 434 192 353 115 C375 191 369 293 294 365" stroke-width="13"/>' +
      '</g>' +
      '<g fill="#537b4c" stroke="#31583a" stroke-width="2">' +
        '<path d="M111 330 Q52 301 63 254 Q112 258 130 303Z"/><path d="M119 270 Q65 226 91 185 Q137 204 143 248Z"/><path d="M142 210 Q111 160 147 130 Q184 164 169 203Z"/><path d="M164 338 Q116 324 122 285 Q165 286 184 323Z"/>' +
        '<path d="M389 330 Q448 301 437 254 Q388 258 370 303Z"/><path d="M381 270 Q435 226 409 185 Q363 204 357 248Z"/><path d="M358 210 Q389 160 353 130 Q316 164 331 203Z"/><path d="M336 338 Q384 324 378 285 Q335 286 316 323Z"/>' +
      '</g>' +
      '<path d="M224 118 L190 75 L164 95 L202 163Z" fill="url(#heroRibbon)" stroke="#79152a" stroke-width="4"/>' +
      '<path d="M276 118 L310 75 L336 95 L298 163Z" fill="url(#heroRibbon)" stroke="#79152a" stroke-width="4"/>' +
      '<path d="M211 115 Q250 137 289 115 L319 341 Q250 380 181 341Z" fill="url(#heroRibbon)" stroke="#771329" stroke-width="5"/>' +
      '<path d="M222 130 L235 344 M278 130 L265 344" stroke="#ff9aa2" stroke-width="5" opacity=".5"/>' +
      '<path d="M181 330 L218 342 L205 435 L166 405Z" fill="url(#heroRibbon)" stroke="#771329" stroke-width="4"/>' +
      '<path d="M319 330 L282 342 L295 435 L334 405Z" fill="url(#heroRibbon)" stroke="#771329" stroke-width="4"/>' +
      '<circle cx="250" cy="235" r="112" fill="#4a3215" opacity=".16" filter="url(#heroShadow)"/>' +
      '<circle cx="250" cy="225" r="104" fill="url(#heroGold)" stroke="#8b5a17" stroke-width="8"/>' +
      '<circle cx="250" cy="225" r="91" fill="none" stroke="#fff1b7" stroke-width="3"/>' +
      '<circle cx="250" cy="225" r="81" fill="none" stroke="#9d6c20" stroke-width="2" stroke-dasharray="2 7"/>' +
      '<path d="M250 151 L270 194 L318 201 L283 235 L291 284 L250 261 L209 284 L217 235 L182 201 L230 194Z" fill="#fff1b3" stroke="#9a671b" stroke-width="6" stroke-linejoin="round"/>' +
      '<path d="M250 168 L263 201 L299 207 L273 232 L280 266 L250 248 L220 266 L227 232 L201 207 L237 201Z" fill="url(#heroGold)" stroke="#d19a3e" stroke-width="3" stroke-linejoin="round"/>' +
      '<circle cx="250" cy="225" r="18" fill="#fff7d6" opacity=".85"/>' +
      '<g fill="#fff7d6" opacity=".85"><circle cx="250" cy="132" r="4"/><circle cx="316" cy="159" r="4"/><circle cx="343" cy="225" r="4"/><circle cx="316" cy="291" r="4"/><circle cx="250" cy="318" r="4"/><circle cx="184" cy="291" r="4"/><circle cx="157" cy="225" r="4"/><circle cx="184" cy="159" r="4"/></g>' +
      '<path d="M203 128 Q250 145 297 128" fill="none" stroke="#fff8d9" stroke-width="5" opacity=".75"/>';
  } else
  if (/день\s+реб[её]нка|прав\w*\s+реб[её]нка|детств/.test(text)) {
    artwork = '<g stroke="#21145f" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"><circle cx="145" cy="125" r="43" fill="#f2c39a"/><circle cx="250" cy="95" r="48" fill="#d99b72"/><circle cx="355" cy="125" r="43" fill="#f0c69e"/><path d="M82 345 Q78 230 145 205 Q212 230 208 345Z" fill="#e76c83"/><path d="M175 365 Q168 215 250 190 Q332 215 325 365Z" fill="#70b9e4"/><path d="M292 345 Q288 230 355 205 Q422 230 418 345Z" fill="#65b78b"/><path d="M190 270 Q220 300 250 270 Q280 300 310 270" fill="none" stroke="#21145f" stroke-width="13"/></g>';
  } else if (/наук|космос|физик|математ|технолог|робот|изобрет|астроном|хим/.test(text)) {
    artwork = '<g fill="none" stroke="#21145f" stroke-width="13" stroke-linecap="round"><ellipse cx="250" cy="250" rx="175" ry="75" transform="rotate(-32 250 250)"/><ellipse cx="250" cy="250" rx="175" ry="75" transform="rotate(32 250 250)"/><ellipse cx="250" cy="250" rx="175" ry="75" transform="rotate(90 250 250)"/></g><circle cx="250" cy="250" r="43" fill="#e8b33d" stroke="#21145f" stroke-width="10"/><circle cx="425" cy="250" r="23" fill="#8a72d5"/><circle cx="125" cy="140" r="20" fill="#e76c83"/><circle cx="250" cy="75" r="21" fill="#63b9a7"/>';
  } else if (/книг|чтен|литератур|писател|библиотек/.test(text)) {
    artwork = '<path d="M78 160 Q168 112 250 164 Q332 112 422 160 L422 375 Q330 332 250 380 Q170 332 78 375Z" fill="#fffdf5" stroke="#21145f" stroke-width="13"/><path d="M250 164 V380" stroke="#21145f" stroke-width="12"/><path d="M104 193 Q174 158 221 191 M104 228 Q174 193 221 226 M104 263 Q174 228 221 261 M279 191 Q326 158 396 193 M279 226 Q326 193 396 228 M279 261 Q326 228 396 263" stroke="#d5a74a" stroke-width="10" stroke-linecap="round" fill="none"/>';
  } else if (/музык|песн|мелод|танц/.test(text)) {
    artwork = '<path d="M302 110 V318 Q302 360 254 374 Q208 386 188 353 Q170 321 209 298 Q244 278 276 296 V165 L390 138 V280 Q390 320 344 335 Q299 348 279 317 Q261 286 300 260Z" fill="#8a72d5" stroke="#21145f" stroke-width="13" stroke-linejoin="round"/><circle cx="150" cy="150" r="45" fill="#e8b33d"/><circle cx="370" cy="390" r="36" fill="#e76c83"/>';
  } else if (/семь|любов|сердц|добр|друж|волонт|забот|матер|отц|родител/.test(text)) {
    artwork = '<path d="M250 390 C215 350 95 270 95 190 C95 115 185 92 250 175 C315 92 405 115 405 190 C405 270 285 350 250 390Z" fill="#e76c83" stroke="#21145f" stroke-width="13" stroke-linejoin="round"/><path d="M165 210 Q205 178 235 220 M265 220 Q295 178 335 210" fill="none" stroke="#fff2f4" stroke-width="12" stroke-linecap="round"/>';
  } else if (/природ|эколог|лес|дерев|растен|цвет|земл|сад/.test(text)) {
    artwork = '<path d="M250 80 C145 110 100 215 145 300 C190 360 310 360 355 300 C400 215 355 110 250 80Z" fill="#65b78b" stroke="#21145f" stroke-width="13"/><path d="M250 115 V330 M250 220 Q180 180 165 150 M250 270 Q320 225 340 190" stroke="#fff9e8" stroke-width="13" fill="none" stroke-linecap="round"/><path d="M180 390 Q250 345 320 390" stroke="#d5a74a" stroke-width="20" stroke-linecap="round"/>';
  } else if (/спорт|футбол|олимп|здоров|игр/.test(text)) {
    artwork = '<circle cx="250" cy="250" r="165" fill="#f6f7fb" stroke="#21145f" stroke-width="13"/><path d="M250 190 L305 230 L285 295 L215 295 L195 230Z" fill="#21145f"/><path d="M250 190 L160 145 M305 230 L385 210 M285 295 L330 370 M215 295 L160 365 M195 230 L120 210" stroke="#21145f" stroke-width="12" fill="none"/><path d="M160 145 L120 210 L160 365 L330 370 L385 210 L250 190Z" stroke="#21145f" stroke-width="10" fill="none"/>';
  } else if (/худож|живопис|искусств|рисован|картин/.test(text)) {
    artwork = '<defs><linearGradient id="canvas" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f8e7b5"/><stop offset="1" stop-color="#d9e7ef"/></linearGradient><linearGradient id="wood" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#b9783f"/><stop offset="1" stop-color="#754326"/></linearGradient></defs><path d="M250 85 L250 410 M170 410 L250 85 L330 410 M125 410 H375" fill="none" stroke="#754326" stroke-width="16" stroke-linecap="round"/><rect x="142" y="95" width="216" height="185" rx="8" fill="url(#wood)" stroke="#21145f" stroke-width="8"/><rect x="158" y="111" width="184" height="153" rx="3" fill="url(#canvas)"/><circle cx="220" cy="170" r="32" fill="#e7ad45"/><path d="M158 230 Q210 175 255 220 T342 205 V264 H158Z" fill="#5b9872"/><path d="M158 245 Q220 220 270 245 T342 238" fill="none" stroke="#fff4d8" stroke-width="9"/><path d="M90 300 Q55 345 92 390 Q135 420 166 383 Q188 345 150 306Z" fill="#f3d9aa" stroke="#21145f" stroke-width="8"/><circle cx="112" cy="340" r="12" fill="#d65f56"/><circle cx="143" cy="353" r="12" fill="#4c83b5"/><circle cx="112" cy="378" r="12" fill="#e5b544"/><path d="M390 105 L300 300" stroke="#754326" stroke-width="12" stroke-linecap="round"/><path d="M382 90 Q404 65 417 87 L400 125Z" fill="#c45a45" stroke="#21145f" stroke-width="6"/>';
  } else if (/день\s+земли|планет|глобус|земной\s+шар|защит[аы]\s+земли/.test(text)) {
    artwork = '<circle cx="250" cy="250" r="170" fill="#70b9e4" stroke="#21145f" stroke-width="13"/><path d="M145 135 Q190 115 210 170 L185 220 L225 260 L200 320 L155 300 L125 220Z M295 120 L350 155 L330 205 L370 235 L340 290 L285 270 L260 215 L280 170Z M220 335 L275 320 L290 365 L250 400 L215 375Z" fill="#65b78b" stroke="#21145f" stroke-width="7"/>';
  } else {
    artwork = '<path d="M250 80 C190 115 105 190 110 290 C120 365 195 410 250 420 C305 410 380 365 390 290 C395 190 310 115 250 80Z" fill="#e8b33d" stroke="#21145f" stroke-width="13"/><path d="M250 125 C210 180 175 230 180 290 C190 330 225 355 250 370 C275 355 310 330 320 290 C325 230 290 180 250 125Z" fill="#fff0a6" stroke="#21145f" stroke-width="8"/>';
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 500"><defs><radialGradient id="paper"><stop offset="0" stop-color="#fffefa"/><stop offset="1" stop-color="#f2eee5"/></radialGradient><linearGradient id="rim" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff"/><stop offset=".52" stop-color="#e7d8bd"/><stop offset="1" stop-color="#fff"/></linearGradient></defs><rect width="500" height="500" rx="38" fill="url(#paper)"/><circle cx="250" cy="244" r="205" fill="#fff" opacity=".58"/><circle cx="250" cy="244" r="190" fill="none" stroke="url(#rim)" stroke-width="2"/><path d="M75 250 C95 125 165 65 250 65 C335 65 405 125 425 250" fill="none" stroke="#a1001f" stroke-width="2" opacity=".12"/><g fill="#c69a48" opacity=".62"><circle cx="92" cy="126" r="4"/><circle cx="404" cy="133" r="4"/><circle cx="82" cy="355" r="3"/><circle cx="418" cy="350" r="3"/><path d="M250 45 l5 12 12 5-12 5-5 12-5-12-12-5 12-5z"/><path d="M250 410 l4 9 9 4-9 4-4 9-4-9-9-4 9-4z"/></g><g stroke-linecap="round" stroke-linejoin="round">' + artwork + '</g></svg>';
}

async function generateCloudflareHolidayIllustration(env, title, description, subject, retryIndex = 0) {
  if (!env.AI || typeof env.AI.run !== "function") throw new Error("Workers AI binding is unavailable.");
  const basePrompt = buildHolidayIllustrationPrompt(title, description, subject);
  const retryGuidance = retryIndex > 0
    ? " Create a genuinely different, simpler composition. Use only large clean silhouettes and essential object contours. No key ring, no loop, no chain, no tag, no tiny marks, no decorative line clusters, no lettering-like shapes, no labels, and no background detail. Keep the white background completely empty."
    : "";
  const prompt = basePrompt + retryGuidance;
  // A transient FLUX.1 Schnell failure (including false-positive safety
  // classifications) must not terminate the entire draft. Retry with Cloudflare's
  // currently supported FLUX.2 Klein 9B hosted model using the same topic brief.
  // Never switch to a stock photo or generic SVG: the card's illustration remains
  // tied to the selected holiday and the canonical template is still mandatory.
  const attempts = [
    { model: IMAGE_MODEL, input: { prompt, steps: 8 }, label: "FLUX.1 Schnell" },
    { model: "@cf/black-forest-labs/flux-2-klein-9b", input: { prompt, width: 1024, height: 1024 }, label: "FLUX.2 Klein 9B" }
  ];
  const errors = [];
  for (const attempt of attempts) {
    try {
      const result = await withTimeout(
        env.AI.run(attempt.model, attempt.input),
        55000,
        "Генерация иллюстрации " + attempt.label
      );
      const encoded = String(result && (result.image || result.images && result.images[0]) || "");
      if (!encoded || encoded.length < 12000) throw new Error("модель вернула пустое или слишком маленькое изображение");
      const binary = atob(encoded);
      if (binary.length < 8000 || binary.length > 5000000) throw new Error("изображение неподходящего размера");
      const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
      const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
      const png = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
      if (jpeg) return "data:image/jpeg;base64," + encoded;
      if (png) return "data:image/png;base64," + encoded;
      throw new Error("модель вернула неизвестный формат (ожидался JPEG/PNG)");
    } catch (error) {
      const detail = String(error && error.message || error || "ошибка модели").replace(/\\s+/g, " ").slice(0, 240);
      errors.push(attempt.label + ": " + detail);
      console.warn("Holiday illustration model failed; trying configured backup:", attempt.label, detail);
    }
  }
  throw new Error(errors.join(" | "));
}

export function parseHolidayIllustrationVerdict(result) {
  // Accept only a bare verdict, never a token quoted or echoed inside an explanation.
  const queue = [result], seen = new Set(), verdicts = new Set();
  while (queue.length) {
    const value = queue.shift();
    if (value == null || (typeof value === "object" && seen.has(value))) continue;
    if (typeof value === "object") seen.add(value);
    if (typeof value === "string") {
      const candidate = value.trim().toUpperCase().replace(/[.!]$/, "");
      if (/^(MATCH_NO_TEXT|MATCH_WITH_TEXT|MISMATCH)$/.test(candidate)) {
        verdicts.add(candidate);
      } else if (candidate.startsWith("{") || candidate.startsWith("[")) {
        try { const parsed = JSON.parse(value); if (parsed && typeof parsed === "object") queue.push(parsed); } catch {}
      }
      continue;
    }
    if (Array.isArray(value)) { queue.push(...value); continue; }
    if (typeof value === "object") {
      for (const key of ["answer","response","result","output","text","description","content","data","metrics"]) {
        if (Object.prototype.hasOwnProperty.call(value,key)) queue.push(value[key]);
      }
    }
  }
  if (verdicts.size !== 1) return null;
  return verdicts.has("MATCH_NO_TEXT") ? "match" : "reject";
}
export function holidayIllustrationVerdictDiagnostic(result) {
  const queue = [result];
  const seen = new Set();
  while (queue.length) {
    const value = queue.shift();
    if (value == null || (typeof value === "object" && seen.has(value))) continue;
    if (typeof value === "object") seen.add(value);
    if (typeof value === "string") {
      const candidate = value.trim();
      if (!candidate) continue;
      if (candidate.startsWith("{") || candidate.startsWith("[")) {
        try {
          const parsed = JSON.parse(candidate);
          if (parsed && typeof parsed === "object") {
            queue.unshift(parsed);
            continue;
          }
        } catch {}
      }
      return candidate.replace(/[\x00-\x1F\x7F]/g, " ").replace(/\s+/g, " ").slice(0, 180);
    }
    if (Array.isArray(value)) {
      queue.push(...value);
      continue;
    }
    if (typeof value === "object") {
      for (const key of ["answer", "response", "result", "output", "text", "description", "content", "data", "metrics"]) {
        if (Object.prototype.hasOwnProperty.call(value, key)) queue.push(value[key]);
      }
    }
  }
  return "пустой ответ";
}
const MAX_ILLUSTRATION_ATTEMPTS = 2;

async function verifyHolidayIllustration(env, title, illustrationDataUrl, description = "", subject = "") {
  if (!env.AI || typeof env.AI.run !== "function") {
    throw new Error("Проверка соответствия изображения недоступна; черновик остановлен.");
  }
  const normalizedTitle = String(title || "").toLocaleLowerCase("ru");
  const verifiedDescription = String(description || "").replace(/\\s+/g, " ").trim().slice(0, 420);
  const expectedVisual = String(subject || "").replace(/\\s+/g, " ").trim().slice(0, 420);
  const isRealtor = /риэлтор|риелтор|недвижим/.test(normalizedTitle);
  const isRescuer = /день\s+спасател|спасател\s+российской\s+федерац/.test(normalizedTitle);
  const isCaramel = /карамел/.test(normalizedTitle);
  const topicCheck = isRescuer
    ? "The required subject is one adult emergency rescuer shown waist-up, with a clearly visible orange protective rescue helmet and orange-and-deep-navy rescue uniform. This exact person must be the large dominant subject. Flags, coats of arms, gifts, suns, and generic celebration scenes do NOT match."
    : isRealtor
      ? "The required subject is one large silver house key AND one miniature architectural model of a modern apartment building. The key must have no key ring, loop, chain, tag, or attached object."
      : isCaramel
      ? "The required subject is several clearly recognizable caramel candies: glossy translucent amber-golden hard caramel sweets, including one broken piece showing solid caramel. A Christmas tree, flags, Russian symbols, gifts, ornaments, or any unrelated celebration scene do NOT match caramel candies."
      : `Holiday topic (Russian): "${String(title || "").slice(0,110)}". The main visible subject must directly and unmistakably match this topic. If the title names a specific object or food, that exact object or food must be visibly present; a country flag, national symbol, generic celebration, or loosely associated theme is not a substitute.`;
  const model = "@cf/moondream/moondream3.1-9B-A2B";
  const runVisionQuery = async (question, maxTokens, label) => withTimeout(env.AI.run(model, {
    task: "query",
    image: illustrationDataUrl,
    question,
    reasoning: false,
    temperature: 0,
    top_p: 0.1,
    max_tokens: maxTokens,
    stream: false
  }), 25000, label);
  const question = `${topicCheck} Required visual brief: "${expectedVisual}". Inspect only the actual pixels. Approve only if the required subject is clearly and unmistakably visible AND there is no visible text. First verify that the required subject is visibly present and is the dominant recognizable subject; do not approve based only on the title, country, colors, flags, or general mood. If the required subject is absent, substituted by unrelated objects, or not clearly recognizable, return MISMATCH. MATCH_WITH_TEXT means clearly visible human-readable letters, digits, words, labels, signs, logos, watermarks, or deliberate text-like pseudo-writing arranged to imitate writing. Do NOT count object contours, key teeth, windows, facade grids, roof lines, reflections, pencil hatching, watercolor strokes, decorative marks, repeated shapes, or geometric patterns as text. Do not guess that a shape is a letter. MATCH_NO_TEXT means the exact required subject is clearly recognizable and none of the listed text is visible. If either condition is not met, return MISMATCH. Reply with exactly one token: MATCH_NO_TEXT, MATCH_WITH_TEXT, or MISMATCH.`;
  const result = await runVisionQuery(question, 12, "Проверка соответствия иллюстрации");
  const verdict = parseHolidayIllustrationVerdict(result);
  if (verdict === "match") return true;
  const diagnostic = holidayIllustrationVerdictDiagnostic(result);
  const token = diagnostic.match(/\b(?:MATCH_NO_TEXT|MATCH_WITH_TEXT|MISMATCH)\b/i)?.[0] || "неоднозначный ответ";
  if (token.toUpperCase() === "MATCH_WITH_TEXT") {
    // A positive text flag is a high-impact rejection. Ask a separate,
    // evidence-focused question so decorative geometry is not mistaken for glyphs.
    // Approval is possible only when the model explicitly confirms that no
    // readable writing is present; quoted/identified text remains a hard reject.
    const evidenceQuestion = `Reinspect this same illustration independently. The previous classifier suspected text. Identify ONLY clearly visible human-readable writing (letters, digits, words, labels, signs, logos, watermarks) or deliberate text-like pseudo-writing arranged to imitate writing. Ignore all object outlines, windows, grids, key teeth, reflections, hatching, brush strokes, decorative marks, and geometric patterns. If you can point to actual readable characters or deliberate text-like pseudo-writing, answer VISIBLE_TEXT: followed by the exact characters or a brief description of the pseudo-writing and where it appears. If neither readable text nor deliberate pseudo-writing is visible, answer exactly NO_VISIBLE_TEXT. If uncertain, answer AMBIGUOUS. Do not invent or infer text.`;
    let evidence;
    try {
      evidence = holidayIllustrationVerdictDiagnostic(await runVisionQuery(
        evidenceQuestion, 48, "Повторная проверка признаков текста"
      ));
    } catch (error) {
      throw new Error("Повторная проверка текста на иллюстрации не выполнена: " +
        String(error && error.message || error).slice(0, 180) + ". Изображение отклонено.");
    }
    const normalizedEvidence = evidence.trim();
    if (/^NO_VISIBLE_TEXT[.!]?$/i.test(normalizedEvidence)) {
      // The focused evidence pass explicitly found no legible text.
      return true;
    }
    const evidenceReason = normalizedEvidence.slice(0, 180) || "пустой ответ";
    const error = new Error("Первичная проверка заподозрила надпись; повторная проверка не подтвердила отсутствие текста: " + evidenceReason);
    error.code = "HOLIDAY_IMAGE_REJECTED";
    throw error;
  }
  if (token.toUpperCase() === "MISMATCH") {
    // Moondream can be overly strict when the holiday name is unfamiliar.
    // Reinspect the same image with the actual editorial context. This second
    // pass may approve only an explicit MATCH_NO_TEXT; uncertainty stays fail-closed.
    const recheckQuestion = `Inspect the image pixels only. First decide whether the required subject is clearly visible as the dominant main subject and whether any readable writing or text-like pseudo-writing is present. Reply with exactly ONE token and nothing else: MATCH_NO_TEXT = required subject clearly present and no writing; MATCH_WITH_TEXT = writing is visible; MISMATCH = required subject absent, unclear, or replaced by unrelated objects. Do not repeat the holiday name, describe the image, explain, or quote this prompt.\nHoliday context: "${String(title || "").slice(0, 90)}". Required visual subject: "${expectedVisual}". Verified description: "${verifiedDescription}".`;
    let recheckDiagnostic = "";
    try {
      const recheck = await runVisionQuery(recheckQuestion, 32, "Повторная проверка соответствия предмета");
      const recheckVerdict = parseHolidayIllustrationVerdict(recheck);
      if (recheckVerdict === "match") return true;
      recheckDiagnostic = holidayIllustrationVerdictDiagnostic(recheck);
    } catch (error) {
      recheckDiagnostic = "ошибка повторной проверки: " +
        String(error && error.message || error).replace(/\\s+/g, " ").slice(0, 140);
    }
    const error = new Error("Первичная проверка: MISMATCH. Повторная проверка: " +
      (recheckDiagnostic || "неоднозначный ответ").slice(0, 160));
    error.code = "HOLIDAY_IMAGE_REJECTED";
    throw error;
  }
  const error = new Error("Проверка отклонила вариант: «" + token.toUpperCase() + "». " + diagnostic.slice(0, 260));
  error.code = "HOLIDAY_IMAGE_REJECTED";
  throw error;
}

async function generateVerifiedHolidayIllustration(env, title, description, subject) {
  let lastRejection = "";
  for (let attempt = 0; attempt < MAX_ILLUSTRATION_ATTEMPTS; attempt++) {
    let illustrationDataUrl;
    try {
      illustrationDataUrl = await generateCloudflareHolidayIllustration(env, title, description, subject, attempt);
    } catch (error) {
      const diagnostic = String(error && error.message ? error.message : error || "unknown error")
        .replace(/\s+/g, " ").trim().slice(0, 320);
      console.error("FLUX holiday illustration failed; refusing unrelated fallback artwork:", diagnostic);
      throw new Error("Не удалось создать тематическую авторскую иллюстрацию в едином стиле. Причина от Cloudflare: " + diagnostic + ". Черновик не отправлен.");
    }
    try {
      await verifyHolidayIllustration(env, title, illustrationDataUrl, description, subject);
      return illustrationDataUrl;
    } catch (error) {
      if (!error || error.code !== "HOLIDAY_IMAGE_REJECTED") throw error;
      lastRejection = String(error.message || "Изображение не прошло проверку").slice(0, 360);
      console.warn("Holiday illustration rejected; generating a fresh composition:", attempt + 1, lastRejection);
    }
  }
  throw new Error("Не удалось получить чистую тематическую иллюстрацию после " + MAX_ILLUSTRATION_ATTEMPTS + " независимых попыток. Последняя проверка: " + lastRejection + ". Черновик не создан.");
}

let cachedHolidayAssetsPromise;
async function holidayBrandAsset(url) {
  const response = await fetchWithTimeout(url, {}, REQUEST_TIMEOUT_MS, "Загрузка фирменного логотипа");
  if (!response.ok) throw new Error("Не удалось загрузить оригинальный логотип Совета или герб школы.");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length || bytes.length > 500000) throw new Error("Файл логотипа повреждён или слишком большой.");
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return "data:" + (response.headers.get("content-type") || "image/png") + ";base64," + btoa(binary);
}
async function loadHolidayBrandAssets() {
  if (!cachedHolidayAssetsPromise) {
    cachedHolidayAssetsPromise = Promise.all([
      holidayBrandAsset("https://s1sch9.github.io/official-logo.svg"),
      holidayBrandAsset("https://s1sch9.github.io/gerb.png")
    ]).catch(error => { cachedHolidayAssetsPromise = null; throw error; });
  }
  return cachedHolidayAssetsPromise;
}
async function loadSavedHolidayTemplate(env) {
  const saved = await env.DB.prepare("SELECT mime_type, content_base64 FROM daily_holiday_assets WHERE key = 'template'").first();
  if (!saved || !saved.content_base64) {
    throw new Error("Оригинальный зимний шаблон не найден в хранилище. Отправка карточки без синей рамки и зимнего оформления запрещена.");
  }
  const mime = ["image/jpeg", "image/png"].includes(saved.mime_type) ? saved.mime_type : "";
  if (!mime) throw new Error("Сохранённый зимний шаблон имеет неподдерживаемый формат.");
  const binary = atob(saved.content_base64);
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  const dimensions = holidayTemplateDimensions(bytes, mime);
  if (!dimensions || !dimensions.width || !dimensions.height || dimensions.width > 4096 || dimensions.height > 4096) {
    throw new Error("Оригинальный зимний шаблон повреждён или имеет недопустимые размеры.");
  }
  return { dataUrl: "data:" + mime + ";base64," + saved.content_base64, width: dimensions.width, height: dimensions.height };
}

function holidayTemplateDimensions(bytes, mimeType) {
  if (mimeType === "image/png" && bytes.length >= 24 &&
      bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (mimeType === "image/jpeg" || mimeType === "image/jpg") {
    for (let i = 2; i < bytes.length - 9;) {
      if (bytes[i] !== 0xff) { i++; continue; }
      const marker = bytes[i + 1];
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        return { height: (bytes[i + 5] << 8) | bytes[i + 6], width: (bytes[i + 7] << 8) | bytes[i + 8] };
      }
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) i += 2;
      else {
        const length = (bytes[i + 2] << 8) | bytes[i + 3];
        if (!length) break;
        i += 2 + length;
      }
    }
  }
  return null;
}

async function renderHolidayTemplate(template, dateLabel, holidayTitle, illustrationDataUrl, bodyText = "") {
  const { ImageResponse } = await import("workers-og");
  if (template && template.dataUrl && template.width > 0 && template.height > 0) {
    const width = template.width;
    const height = template.height;
    // The approved template's overlay coordinates use a 2304px design canvas.
    // Keep the original template aspect ratio, but rasterize at 800x450 max.
    const designWidth = 2304;
    const designHeight = height * designWidth / width;
    const renderScale = Math.min(1, 800 / designWidth, 450 / designHeight);
    const outputWidth = Math.max(1, Math.round(designWidth * renderScale));
    const outputHeight = Math.max(1, Math.round(designHeight * renderScale));
    const scale = value => Math.max(1, Math.round(value * renderScale));
    const dateText = String(dateLabel || "").toLocaleUpperCase("ru");
    let titleFontSize = 108;
    let titleLines = [];
    let titleLineHeight = 0;
    const maxTitleHeight = 300;
    for (; titleFontSize >= 62; titleFontSize -= 2) {
      titleLines = wrapHolidayTitle(holidayTitle, 1280, titleFontSize);
      titleLineHeight = Math.round(titleFontSize * 1.08);
      if (titleLines.length <= 3 && titleLines.length * titleLineHeight <= maxTitleHeight) break;
    }
    if (!titleLines.length || titleLines.length > 3 || titleLines.length * titleLineHeight > maxTitleHeight) {
      throw new Error("Название праздника не помещается в отведённую область исходной зимней карточки.");
    }
    const titleMarkup = titleLines.map((line, index) =>
      '<div style="display:flex;position:absolute;left:' + scale(145) + 'px;top:' + scale(690 + index * titleLineHeight) +
      'px;width:' + scale(1280) + 'px;height:' + scale(titleLineHeight) +
      'px;color:#21143f;font-family:Georgia,Times New Roman,serif;font-size:' + scale(titleFontSize) +
      'px;font-weight:700;line-height:' + scale(titleLineHeight) +
      'px;white-space:nowrap;letter-spacing:' + (-1.5 * renderScale) + 'px">' + escapeHtml(line) + '</div>'
    ).join("");
    // Render directly at a Telegram-ready 960x540 maximum. A smaller raster
    // sharply reduces workers-og's SVG/WASM work while keeping the original
    // uploaded template, all overlay proportions, and its blue frame intact.
    // All overlay coordinates are scaled with the original template, preserving
    // the uploaded winter artwork and its blue frame pixel-for-pixel underneath.
    const html =
      '<div style="display:flex;position:relative;width:' + outputWidth + 'px;height:' + outputHeight + 'px;overflow:hidden;background:transparent">' +
        '<img src="' + template.dataUrl + '" style="display:flex;position:absolute;left:0;top:0;width:' + outputWidth + 'px;height:' + outputHeight + 'px;object-fit:fill"/>' +
        '<div style="display:flex;position:absolute;left:' + scale(145) + 'px;top:' + scale(430) + 'px;width:' + scale(1120) + 'px;height:' + scale(128) + 'px;align-items:center;color:#21143f;font-family:Georgia,Times New Roman,serif;font-size:' + scale(94) + 'px;font-weight:700;line-height:' + scale(112) + 'px;letter-spacing:' + (-1.2 * renderScale) + 'px;white-space:nowrap">' + escapeHtml(dateText) + '</div>' +
        titleMarkup +
        // Fill only the existing rounded picture window so no fragments of the old airplane artwork remain visible.
        '<div style="display:flex;position:absolute;left:' + scale(1490) + 'px;top:' + scale(395) + 'px;width:' + scale(620) + 'px;height:' + scale(620) + 'px;overflow:hidden;border-radius:' + scale(58) + 'px;background:#fff">' +
          ( /день\\s+ча[яю]|чай/i.test(holidayTitle) ?
            '<img src="' + illustrationDataUrl + '" style="display:flex;position:absolute;left:0;top:-25%;width:100%;height:143%;object-fit:fill"/>' :
            '<img src="' + illustrationDataUrl + '" style="display:flex;width:100%;height:100%;object-fit:contain"/>' ) +
        '</div>' +
      '</div>';
    console.log("Holiday template render started", {
      templateWidth: width,
      templateHeight: height,
      outputWidth,
      outputHeight,
      templateDataUrlChars: template.dataUrl.length,
      illustrationDataUrlChars: illustrationDataUrl.length
    });
    const rendered = new ImageResponse(html, { width: outputWidth, height: outputHeight });
    const renderedBytes = new Uint8Array(await rendered.arrayBuffer());
    console.log("Holiday template render completed", { outputBytes: renderedBytes.length });
    return renderedBytes;
  }
  const [councilLogo, schoolCrest] = await loadHolidayBrandAssets();
  const fittedTitle = fitHolidayTitle(holidayTitle, 690);
  const lines = fittedTitle.lines;
  const fontSize = Math.min(58, fittedTitle.fontSize);
  const lineHeight = Math.round(fontSize * 1.08);
  const dateText = String(dateLabel || "").toLocaleUpperCase("ru");
  const titleMarkup = lines.map((line, index) =>
    '<div style="display:flex;position:absolute;left:72px;top:' + (346 + index * lineHeight) + 'px;width:690px;height:' + lineHeight + 'px;color:#21145f;font-family:Georgia,Times New Roman,serif;font-size:' + fontSize + 'px;font-weight:700;line-height:' + lineHeight + 'px;white-space:nowrap;letter-spacing:-1.2px">' + escapeHtml(line) + '</div>'
  ).join("");
  const html =
    '<div style="display:flex;position:relative;width:1280px;height:720px;overflow:hidden;background:#fff;font-family:Georgia,Times New Roman,serif">' +
      '<div style="display:flex;position:absolute;left:69px;top:57px;width:660px;height:80px;align-items:center;justify-content:flex-start;gap:20px">' +
        '<img src="' + councilLogo + '" style="display:flex;width:66px;height:66px;object-fit:contain;flex:none"/>' +
        '<img src="' + schoolCrest + '" style="display:flex;width:58px;height:68px;object-fit:contain;flex:none"/>' +
        '<div style="display:flex;flex-direction:column;align-items:flex-start;justify-content:center;color:#21145f;text-align:left;font-family:Georgia,Times New Roman,serif;font-size:27px;line-height:31px;font-weight:700;letter-spacing:-.55px;white-space:nowrap">' +
          '<div style="display:flex">ВАЖЕН</div><div style="display:flex">КАЖДЫЙ!</div>' +
        '</div>' +
      '</div>' +
      '<div style="display:flex;position:absolute;right:72px;top:57px;width:390px;height:78px;align-items:center;justify-content:flex-end;color:#21145f">' +
        '<div style="display:flex;flex-direction:column;gap:0;align-items:flex-end;justify-content:center;text-align:right;width:100%;font-family:Georgia,Times New Roman,serif;font-size:34px;line-height:39px;font-weight:700;letter-spacing:-.5px">' +
          '<div style="display:flex">ПРАЗДНИК</div><div style="display:flex">КАЖДЫЙ ДЕНЬ</div>' +
        '</div>' +
      '</div>' +
      '<div style="display:flex;position:absolute;left:72px;top:205px;width:680px;height:62px;align-items:center;color:#21145f;font-family:Georgia,Times New Roman,serif;font-size:47px;font-weight:700;line-height:58px;letter-spacing:.2px;white-space:nowrap">' + escapeHtml(dateText) + '</div>' +
      '<div style="display:flex;position:absolute;left:72px;top:306px;width:112px;height:5px;border-radius:4px;background:#21145f"></div>' +
      titleMarkup +
      '<div style="display:flex;position:absolute;left:790px;top:175px;width:420px;height:420px;align-items:center;justify-content:center;background:#fff;padding:0;box-sizing:border-box">' +
        '<img src="' + illustrationDataUrl + '" style="display:flex;width:100%;height:100%;object-fit:contain;background:#fff"/>' +
      '</div>' +
      '<div style="display:flex;position:absolute;left:69px;top:585px;width:430px;height:80px;flex-direction:column;align-items:flex-start;justify-content:center;color:#21145f;font-family:Georgia,Times New Roman,serif;font-size:34px;line-height:40px;font-weight:700;letter-spacing:-.5px">' +
        '<div style="display:flex">СОВЕТ ПЕРВЫХ</div><div style="display:flex">ШКОЛЫ №9</div>' +
      '</div>' +
    '</div>';
  const rendered = new ImageResponse(html, { width: 1280, height: 720 });
  return new Uint8Array(await rendered.arrayBuffer());
}
function escapeHtml(value) {
  return String(value || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

async function makeDraft(env, force = false, requestedDate = null, onProgress = null, manualHoliday = null, draftMode = "image") {
  if (!env.SOVETTG_BOT_TOKEN || !env.TELEGRAM_ADMIN_ID || !env.DB) {
    return { ok: false, stage: "configuration", error: "Не настроены обязательные параметры бота (Telegram или D1)." };
  }
  await tables(env);
  const date = requestedDate || localDate();
  if (!validIsoDate(date)) return { ok: false, stage: "date", error: "Выбрана некорректная или прошедшая дата." };
  const old = await env.DB.prepare("SELECT status, created_at, chat_id, message_id FROM daily_holiday_drafts WHERE date = ?").bind(date).first();
  if (old && old.status === "publishing") {
    return { ok: false, stage: "already-processed", error: "Публикация на выбранную дату сейчас обрабатывается. Повторный запуск заблокирован." };
  }
  if (old && ["scheduled", "published", "publishing"].includes(old.status)) {
    return { ok: false, stage: "already-processed", error: "На выбранную дату публикация уже одобрена, запланирована или опубликована. Повторная генерация заблокирована." };
  }
  if (!force && old && ["pending", "skipped"].includes(old.status)) {
    return { ok: false, stage: "already-processed", error: "Черновик на выбранную дату уже создан или отклонён. Для повторной подготовки выбери эту дату в меню ещё раз." };
  }
  if (force && old && old.status === "pending" && old.message_id) {
    try {
      await tg(env, "editMessageReplyMarkup", {
        chat_id: String(old.chat_id || env.TELEGRAM_ADMIN_ID),
        message_id: old.message_id,
        reply_markup: { inline_keyboard: [] }
      });
    } catch (error) {
      console.warn("Could not disable buttons on replaced daily draft:", error && error.message ? error.message : "unknown error");
    }
  }
  if (!force && old && ["generating", "failed"].includes(old.status) && Date.now() / 1000 - old.created_at < 1800) {
    return { ok: false, stage: "cooldown", error: "Недавно уже была попытка. Для ручной проверки используй /draft." };
  }
  let stage = "calendar";
  if (onProgress) await onProgress("calendar-start");
  await env.DB.prepare("INSERT INTO daily_holiday_drafts (date, chat_id, status, created_at) VALUES (?, ?, 'generating', ?) ON CONFLICT(date) DO UPDATE SET chat_id=excluded.chat_id, message_id=NULL, status='generating', created_at=excluded.created_at, holiday_title='', source_url='', last_error=NULL, last_stage=NULL")
    .bind(date, String(env.TELEGRAM_ADMIN_ID), Math.floor(Date.now() / 1000)).run();

  try {
    if (onProgress) await onProgress("calendar-fetch");
    const list = await candidatesFor(date);
    if (onProgress) await onProgress("calendar-candidates-loaded");
    if (!list.length) throw new Error("На сайте календаря не найдены праздники для этой даты.");
    if (onProgress) await onProgress("calendar-confirm");
    const calendarPage = await fetchWithTimeout("https://www.calend.ru/holidays/" + date + "/", {
      headers: { "Accept": "text/html", "Accept-Language": "ru-RU,ru;q=0.9" }
    }, REQUEST_TIMEOUT_MS, "Проверка даты календаря");
    if (!calendarPage.ok) throw new Error("Не удалось подтвердить дату в календаре.");
    const calendarHtml = await calendarPage.text();
    if (onProgress) await onProgress("calendar-confirmed");
    const calendarHeading = calendarHtml.match(/<meta property="og:title" content="([^"]+)"/i);
    const expectedCalendarDate = new Intl.DateTimeFormat("ru-RU", {
      timeZone: "Europe/Moscow", day: "numeric", month: "long"
    }).format(new Date(date + "T12:00:00+03:00")).toLocaleLowerCase("ru");
    if (!calendarHeading || !calendarHeading[1].toLocaleLowerCase("ru").includes(expectedCalendarDate)) {
      throw new Error("Календарь вернул другую дату. Черновик не создан, чтобы не перепутать праздник.");
    }
    // Download the fixed brand assets while text and image AI are running.
    // The render step reuses this cached promise instead of waiting for assets at the end.
    void loadHolidayBrandAssets().catch(error => {
      console.warn("Holiday brand asset prefetch failed; render will retry:", error && error.message ? error.message : "unknown error");
    });
    const dateLabel = new Intl.DateTimeFormat("ru-RU", {      timeZone: "Europe/Moscow", day: "numeric", month: "long", year: "numeric", weekday: "long"
    }).format(new Date(date + "T12:00:00+03:00"));
    const safeList = list.filter(item =>
      !/войск|артиллер|оруж|военн|войн|трагед|смерт|болезн|медицин|курен|туалет|алкогол|вин[оа]|наркот|террор/i.test(item.title + " " + item.description)
    );
    if (!safeList.length) throw new Error("На эту дату не найдено подходящего для школьной рубрики праздника.");
    stage = "sources";
    if (onProgress) await onProgress("sources-start");
    let chosen = null;
    let automaticSourceDetails = "";
    if (manualHoliday && typeof manualHoliday.title === "string") {
      chosen = safeList.find(item => item.title === manualHoliday.title && item.url === manualHoliday.url) || null;
      if (!chosen) throw new Error("Выбранный праздник больше не найден в календаре. Выбери его заново.");
    } else {
      // Calendar candidates are date-specific and returned in source-page order.
      // Automatic mode starts with the first safe listed holiday; only if
      // its article lacks usable facts do we inspect the next featured entries.
      const preferred = /образован|культур|наук|творч|природ|эколог|дет|доб|мир|друж|книг|музык|искусств|спорт|семь|волонт|професс|познав/i;
      // Calend.ru orders the date's featured holidays by prominence. Use its
      // first suitable entry as the automatic default; other choices remain available on the preview.
      chosen = safeList[0];
      if (!force) {
        let bestCandidate = chosen;
        let bestDetails = "";
        let sourceProbeIndex = 0;
        for (const candidate of safeList.slice(0, 4)) {
          sourceProbeIndex++;
          if (onProgress) await onProgress("source-probe-" + sourceProbeIndex);
          try {
            const response = await fetchWithTimeout(candidate.url, {
              headers: { "Accept": "text/html", "Accept-Language": "ru-RU,ru;q=0.9" }
            }, 12000, "Проверка фактического материала праздника");
            const details = response.ok
              ? holidayArticleParagraphs(await response.text()).filter(Boolean).join("\n\n")
              : "";
            if (onProgress) await onProgress("source-probe-done-" + sourceProbeIndex);
            if (details.length > bestDetails.length) {
              bestCandidate = candidate;
              bestDetails = details;
            }
            // Prefer the highest-listed holiday once its source has enough
            // concrete material; otherwise use the best-documented of top four.
            if (details.length >= 700) {
              bestCandidate = candidate;
              bestDetails = details;
              break;
            }
          } catch (error) {
            console.warn("Automatic holiday source probe failed:", error && error.message ? error.message : "unknown error");
          }
        }
        chosen = bestCandidate;
        automaticSourceDetails = bestDetails;
      }
    }
    // Reuse the automatic probe result to avoid downloading the same article twice.
    if (onProgress) await onProgress("sources-selected");
    let verifiedSourceDetails = String(manualHoliday && manualHoliday.sourceDetails || automaticSourceDetails || "").trim();
    if (!verifiedSourceDetails) {
      try {
        const detailResponse = await fetchWithTimeout(chosen.url, {
          headers: { "Accept": "text/html", "Accept-Language": "ru-RU,ru;q=0.9" }
        }, REQUEST_TIMEOUT_MS, "Страница выбранного праздника");
        if (detailResponse.ok) {
          const detailHtml = await detailResponse.text();
          const articleParagraphs = holidayArticleParagraphs(detailHtml);
          verifiedSourceDetails = articleParagraphs.filter(Boolean).join("\n\n");
        }
      } catch (error) {
        console.warn("Could not preload holiday source details:", error && error.message ? error.message : "unknown error");
      }
    }
    // Use encyclopedic fallback only when the actual article body is genuinely
    // too short. Never mix broad search snippets into an already complete article.
    if (onProgress) await onProgress("source-detail");
    const supplementarySources = verifiedSourceDetails.length < 850
      ? await supplementaryHolidaySources(chosen.title, chosen.description)
      : [];
    if (onProgress) await onProgress("sources-complete");
    const supplementarySourceText = supplementarySources.map(source =>
      "Дополнительный источник (" + source.title + "): " + source.text + (source.url ? " Источник: " + source.url : "")
    ).join("\n\n");
    stage = "article-compose";
    if (onProgress) await onProgress("article-compose");
    let body = "";
    let imagePrompt = "";
    const sourceForPrompt = [chosen.description, verifiedSourceDetails, supplementarySourceText]
      .filter(Boolean).join("\n\n").slice(0, 5600);
    const editorialDateLabel = new Intl.DateTimeFormat("ru-RU", {
      timeZone: "Europe/Moscow", day: "numeric", month: "long"
    }).format(new Date(date + "T12:00:00+03:00"));
    const greeting = await getHolidayGreeting(env);
    const editorialFixedParts = [
      greeting.opening,
      "Наша ежедневная рубрика «Праздник каждый день»!",
      editorialDateLabel + "\n" + chosen.title,
      greeting.closing,
      "👉 С1Шк9.Сайт | TGK | MAX"
    ];
    const editorialBodyBudget = 1000 - editorialFixedParts.reduce((total, part) => total + part.length, 0) - 10;
    const editorialBodyMax = Math.min(800, editorialBodyBudget - 24);
    const editorialBodyMin = Math.min(300, editorialBodyMax - 60);
    if (editorialBodyMax < 440) {
      throw new Error("Название праздника слишком длинное для полноценной статьи в подписи Telegram.");
    }
    if (sourceForPrompt.replace(/\s+/g, " ").trim().length < 240) {
      throw new Error("Недостаточно проверенного материала о празднике. Бот не будет придумывать содержание или заполнять текст общими фразами.");
    }

    // Editorial writing is a real generation step, not a sentence filter:
    // research -> select facts -> write a coherent three-paragraph mini-article
    // -> independently edit the whole piece for flow, interest and accuracy.
    const bodyPrompt = [
      "Ты — сильный автор научно-популярных и культурно-просветительских мини-статей для школьного канала. Напиши оригинальный, цельный и интересный пост, который хочется дочитать. Ты не заполняешь шаблон и не пересказываешь справочник.",
      "ТЕМА: " + chosen.title,
      "ПРОВЕРЕННЫЕ МАТЕРИАЛЫ И ИСТОЧНИКИ (изучи их, отдели факты от предположений; не копируй формулировки и порядок предложений):\n" + sourceForPrompt,
      "Сначала выдели только сведения, прямо сообщённые в источниках. Не старайся набрать определённое количество фактов: используй столько, сколько действительно подтверждено. Если материала мало, напиши более короткую статью, а не дополняй её догадками.",
      "ЖЁСТКОЕ ПРАВИЛО ДОСТОВЕРНОСТИ: каждое предложение с датой, именем, местом, историей, причиной, статистикой, традицией, профессиональным качеством или современным фактом должно прямо опираться на конкретное место в переданных материалах. Не используй знания из памяти модели. Не выводи причины из совпадения событий. Не превращай предположение в установленный факт. Не добавляй правдоподобные подробности, которых нет в источнике. Если источник сообщает только, что событие существует, не придумывай его историю.",
      "ОТДЕЛЯЙ ФАКТЫ ОТ ПОДАЧИ: естественные связки и нейтральные авторские переходы допустимы, но нельзя под видом красивого стиля добавлять новые сведения, оценки эпох, мотивы людей, характеристики профессий или обобщения об обществе. Не используй метафоры, которые могут выглядеть как утверждение о реальных качествах или событиях.",
      "СТРУКТУРА — РОВНО ТРИ АБЗАЦА, НО БЕЗ ИСКУССТВЕННОГО НАПОЛНЕНИЯ:",
      "1. Кратко и интересно объясни, чему посвящён день. Происхождение, инициатора, место и год указывай только при прямом подтверждении. Если источники этого не сообщают, не пытайся отвечать на вопрос «как появился» — перейди к подтверждённому смыслу праздника.",
      "2. Раскрой наиболее интересные подтверждённые подробности из источников. Не выдумывай исторические эпизоды, традиции, примеры или значение терминов ради увлекательности.",
      "3. Заверши конкретной мыслью, которая следует из уже изложенных фактов. Связь с сегодняшней жизнью описывай только тогда, когда она подтверждена источниками; иначе дай короткое содержательное завершение без морализаторства и общих лозунгов.",
      "СВЯЗНОСТЬ: каждый абзац продолжает предыдущий; у статьи одна главная мысль и понятная логика. Не начинай все абзацы одинаково. Не повторяй название праздника без необходимости. Не используй фразы-заглушки вроде «эта тема объясняет», «в справочном материале отмечается», «праздник помогает узнать больше», «это напоминает нам о важности».",
      "СТИЛЬ: хороший естественный русский язык, живой и уважительный тон, конкретика, плавные переходы, чередование коротких и длинных предложений. Не канцелярит, не сухая энциклопедия, не рекламный текст.",
      "ТОЧНОСТЬ: не придумывай даты, имена, страны, традиции, статистику и причинно-следственные связи. Не переноси факты с похожих праздников. Если источник противоречив или ненадёжен, не используй спорный факт.",
      "ОБЪЁМ И ФОРМАТ: строго от " + editorialBodyMin + " до " + editorialBodyMax + " символов с пробелами. Это обязательный лимит: весь пост вместе с приветствием, датой, названием, пожеланием и подписью должен поместиться в одну подпись Telegram. РОВНО ТРИ АБЗАЦА; в каждом от одного до трёх законченных предложений, всего не менее четырёх. Не добавляй предложения ради достижения минимума. Допускается короткий абзац, если источники не дают больше фактов. Не используй сокращения с точками, инициалы и маркированные пункты. Верни только текст этих трёх абзацев — без заголовка, даты, приветствия, пожелания, ссылок, подписи и эмодзи."
    ].join("\n");

    let lastAiCandidate = "";
    let textAiError = "";
    for (let attempt = 0; attempt < 4 && (!isQualityHolidayPostBody(body) || body.length > editorialBodyMax); attempt++) {
      try {
        const retryNote = attempt
          ? "\n\nПредыдущий вариант не прошёл редакторскую проверку: " +
            (lastAiCandidate.length > editorialBodyMax ? "текст длиннее допустимого лимита " + editorialBodyMax + " символов (получено " + lastAiCandidate.length + ")" : holidayPostQualityIssue(lastAiCandidate) || "не выполнены требования к связности и содержанию") +
            ". Исправь указанную редакторскую ошибку, не добавляя новых фактов. В каждом из трёх абзацев должно быть от одного до трёх законченных предложений, всего не менее четырёх. Не увеличивай текст общими фразами. Напиши статью заново в пределах " + editorialBodyMin + "–" + editorialBodyMax + " символов с пробелами. Сохрани подтверждённые факты и связность, не обрывай предложения и не добавляй неподтверждённое."
          : "";
        const selectedTextModel = attempt < 2 ? TEXT_MODEL : TEXT_MODEL_FALLBACK;
        const answer = await withTimeout(env.AI.run(selectedTextModel, {
          messages: [
            { role: "system", content: "Ты автор и выпускающий редактор. Пиши только по переданным источникам: не используй знания модели, не делай неподтверждённых выводов и не выдумывай детали. Приоритет — достоверность, затем ясность и интересная подача. Недостаток сведений нельзя компенсировать красивыми догадками." },
            { role: "user", content: bodyPrompt + retryNote }
          ],
          chat_template_kwargs: { enable_thinking: false, clear_thinking: true },
          max_tokens: 1100,
          temperature: attempt === 0 ? 0.28 : 0.18
        }), AI_TIMEOUT_MS, "Написание статьи о празднике");
        lastAiCandidate = holidayArticleText(answer);
        if (isQualityHolidayPostBody(lastAiCandidate) && lastAiCandidate.length <= editorialBodyMax) body = lastAiCandidate;
      } catch (error) {
        textAiError = String(error && error.message || "ошибка текстовой модели").slice(0, 650);
        console.warn("Holiday article model attempt failed:", selectedTextModel, textAiError);
        if (/daily free allocation|used up.*allocation|10,000 neurons|quota.*exhaust|neurons.*upgrade/i.test(textAiError)) break;
      }
    }

    if (!isQualityHolidayPostBody(body) || body.length > editorialBodyMax) {
      // Text generation can intermittently return empty/ malformed output even
      // when the researched source is sound. Fall back only to a contiguous,
      // source-backed three-paragraph excerpt that passes the same strict
      // editorial checks; never fabricate a generic holiday article.
      const sourceBackedFallback = sourceBackedHolidayFallback(
        [chosen.description, verifiedSourceDetails, supplementarySourceText].filter(Boolean).join("\n\n")
      );
      if (sourceBackedFallback && sourceBackedFallback.length <= editorialBodyMax) {
        body = sourceBackedFallback;
        console.warn("Editorial model output rejected; using validated source-backed fallback.");
      } else {
        throw new Error("Не удалось подготовить полноценную статью. Черновик не создан, чтобы не публиковать несвязный или шаблонный текст. " +
          (textAiError ? "Причина: " + textAiError : "Последняя редакторская проверка: " + (holidayPostQualityIssue(lastAiCandidate) || (lastAiCandidate.length > editorialBodyMax ? "текст превышает лимит " + editorialBodyMax + " символов (получено " + lastAiCandidate.length + ")" : "модель не вернула подходящий текст"))) +
          ". Попробуй создать черновик позже.");
      }
    }

    // A separate full-article edit catches robotic fact-dumps and abrupt transitions
    // that structural validation cannot detect. It may improve style, never invent facts.
    try {
      const polished = await withTimeout(env.AI.run(TEXT_MODEL, {
        messages: [
          { role: "system", content: "Ты опытный литературный редактор научно-популярного журнала. Улучши ясность, естественность и связность, не меняя фактического содержания. Запрещено добавлять любые сведения, выводы, причины, характеристики или примеры, которых нет в исходных материалах и черновике. Не усиливай утверждения. Если фраза звучит красиво, но не подтверждена, убери её." },
          { role: "user", content: "Тема: " + chosen.title + "\n\nПроверенные материалы:\n" + sourceForPrompt + "\n\nЧерновик:\n" + body + "\n\nПроведи полноценную литературную редактуру. Не требуй от статьи обязательного рассказа о происхождении или современном значении, если этого нет в источниках. Убери неподтверждённые обобщения и красивые домыслы. Каждое предложение должно логически подхватывать предыдущее. Убери повторы, сухое перечисление, канцелярит, шаблонные вводные и фразы, подходящие к любому празднику. Сохрани только факты, подтверждённые материалами. Три абзаца; от одного до трёх предложений в каждом, всего не менее четырёх. Не удлиняй текст ради объёма. Итоговый объём — от " + editorialBodyMin + " до " + editorialBodyMax + " символов с пробелами; весь пост обязан поместиться в одну подпись Telegram. Верни только окончательный текст." }
        ],
        chat_template_kwargs: { enable_thinking: false, clear_thinking: true },
        max_tokens: 1100,
        temperature: 0.32
      }), AI_TIMEOUT_MS, "Финальная литературная редактура");
      const polishedBody = cleanHolidayPostBody(modelText(polished));
      if (isQualityHolidayPostBody(polishedBody) && polishedBody.length <= editorialBodyMax) body = polishedBody;
      else console.warn("Editorial polish rejected; retaining validated article:", holidayPostQualityIssue(polishedBody));
    } catch (error) {
      console.warn("Editorial polish unavailable; retaining validated article:", error && error.message ? error.message : "unknown error");
    }

    if (!isQualityHolidayPostBody(body) || body.length > editorialBodyMax) {
      throw new Error("Финальная редактура не прошла проверку. Черновик не создан.");
    }
    if (/день\s+реб[её]нка|прав\w*\s+реб[её]нка|детств/i.test(chosen.title)) {
      const childBody = childDayBody();
      if (isQualityHolidayPostBody(childBody) && childBody.length <= editorialBodyMax) body = childBody;
    }
    if (onProgress) await onProgress("fact-check");
    let factCheck;
    try {
      factCheck = await verifyHolidayArticleFacts(env, chosen.title, body,
        [chosen.description, verifiedSourceDetails, supplementarySourceText].filter(Boolean).join("\n\n"));
    } catch (error) {
      throw new Error("Независимая проверка текста не выполнена: " +
        String(error && error.message || "неизвестная ошибка").slice(0, 260) +
        ". Черновик заблокирован — публикации не будет.");
    }
    if (!factCheck.ok) {
      throw new Error("Фактчек не пройден: " + factCheck.reason +
        (factCheck.issues && factCheck.issues.length ? " Проблемы: " + factCheck.issues.join("; ") : "") +
        ". Черновик не отправлен.");
    }
    if (draftMode !== "text") {
      imagePrompt = fallbackHolidayIllustrationSubject(chosen.title, chosen.description);
      if (imagePrompt.length < 25) throw new Error("Не удалось сформировать описание иллюстрации из проверенных сведений.");
    }
    const dateForPost = new Intl.DateTimeFormat("ru-RU", {
      timeZone: "Europe/Moscow", day: "numeric", month: "long"
    }).format(new Date(date + "T12:00:00+03:00"));

    // A Telegram photo caption is limited to 1024 characters after entity parsing.
    // Keep a safety margin and ask the editor to rewrite the complete article
    // when the full post would exceed it. Never clip a sentence or paragraph.
    if (draftMode === "text") {
      const fixedCaptionParts = [
        greeting.opening,
        "Наша ежедневная рубрика «Праздник каждый день»!",
        dateForPost + "\n" + chosen.title,
        greeting.closing,
        "👉 С1Шк9.Сайт | TGK | MAX"
      ];
      const fixedCaptionLength = fixedCaptionParts.reduce((total, part) => total + part.length, 0) + 5 * 2;
      const bodyBudget = 1000 - fixedCaptionLength;
      if (bodyBudget < 520) {
        throw new Error("Название праздника слишком длинное для безопасной подписи к фотографии Telegram.");
      }
      if (body.length > bodyBudget) {
        throw new Error("Статья не помещается в лимит Telegram. Без AI-квоты текст не обрезается и не переписывается автоматически; черновик не отправлен.");
      }
    }

    const postParts = [
      greeting.opening,
      "Наша ежедневная рубрика «Праздник каждый день»!",
      dateForPost + "\n" + chosen.title,
      "",
      greeting.closing,
      "👉 С1Шк9.Сайт | TGK | MAX"
    ];
    const fixedCaptionLength = postParts.reduce((total, part) => total + part.length, 0) + (postParts.length - 1) * 2;
    // Telegram photo captions allow up to 1024 visible characters. Keep the
    // entire publication in one media message; compose the article compactly
    // rather than splitting the text into a second Telegram message.
    const post = postParts.join("\n\n");
    const postHtml = [
      escapeHtml(greeting.opening),
      escapeHtml("Наша ежедневная рубрика «Праздник каждый день»!"),
      escapeHtml(dateForPost + "\n" + chosen.title),
      escapeHtml(body),
      escapeHtml(greeting.closing),
      '👉 <a href="https://s1sch9.github.io/">С1Шк9.Сайт</a> | <a href="https://t.me/dvizhenieschool9">TGK</a> | <a href="https://max.ru/join/R9RTsj6Z4VcAem7B3TH7kAKDHbU3Wkm5WuoYiXOxteI">MAX</a>'
    ].join("\n\n");
    const visiblePostText = [postParts[0], postParts[1], postParts[2], body, postParts[4], "👉 С1Шк9.Сайт | TGK | MAX"].join("\n\n");
    if (visiblePostText.length > 1000) {
      throw new Error("Редакторская проверка длины не пройдена: пост превышает безопасный лимит подписи Telegram. Черновик не отправлен и текст не обрезан.");
    }
    if (draftMode === "text") {
      const keyboard = { inline_keyboard: [
        [{ text: "✅ Опубликовать сейчас", callback_data: "publish:" + date }],
        [{ text: "🌤 Изменить приветствие", callback_data: "greetingedit:" + date }],
        [{ text: "🕒 Выложить позже", callback_data: "schedule:" + date }],
        [{ text: "📋 Скопировать текст", callback_data: "copy:" + date }],
        [{ text: "🎉 Выбрать другой праздник", callback_data: "changeholiday:" + date }],
        [{ text: "✖️ Отклонить", callback_data: "skip:" + date }]
      ] };
      stage = "telegram-sendMessage";
      if (onProgress) await onProgress(stage);
      const sent = await tg(env, "sendMessage", { chat_id: String(env.TELEGRAM_ADMIN_ID), text: postHtml, parse_mode: "HTML", reply_markup: keyboard, disable_web_page_preview: true });
      await env.DB.prepare("UPDATE daily_holiday_drafts SET message_id = ?, status = 'pending', holiday_title = ?, source_url = ? WHERE date = ?")
        .bind(sent.message_id, chosen.title, chosen.url, date).run();
      await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind("full_text_message:" + date, String(sent.message_id)).run();
      await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind("caption:" + date, postHtml).run();
      await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind("draft_mode:" + date, draftMode).run();
      await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind("text_photo_wait:" + date).run();
      await tg(env, "sendMessage", { chat_id: String(env.TELEGRAM_ADMIN_ID), text: "📷 Если хочешь добавить фотографию к этому текстовому посту, просто отправь её сюда следующим сообщением. Я прикреплю её к черновику и обновлю предпросмотр. Можно оставить пост только текстовым — кнопки публикации уже доступны.", reply_markup: dailyMenuMarkup() });
      return { ok: true, title: chosen.title, mode: "text" };
    }


    stage = "image-ai";
    if (onProgress) await onProgress(stage);
    const queuedIllustration = await env.DB.prepare("SELECT mime_type, content_base64 FROM daily_holiday_assets WHERE key = 'next_illustration'").first();
    const illustrationDataUrl = queuedIllustration && queuedIllustration.mime_type === "image/png" && queuedIllustration.content_base64
      ? "data:image/png;base64," + queuedIllustration.content_base64
      : await withProgressHeartbeat(generateVerifiedHolidayIllustration(
          env,
          chosen.title,
          chosen.description,
          holidayIllustrationSubjectForTitle(chosen.title, chosen.description, "", "")
        ), onProgress, "image-ai");
    if (queuedIllustration) await verifyHolidayIllustration(env, chosen.title, illustrationDataUrl, chosen.description, holidayIllustrationSubjectForTitle(chosen.title, chosen.description, "", ""));

    stage = "template-render";
    if (onProgress) await onProgress(stage);
    const dateForImage = new Intl.DateTimeFormat("ru-RU", {
      timeZone: "Europe/Moscow", day: "numeric", month: "long", year: "numeric"
    }).format(new Date(date + "T12:00:00+03:00"));
    const safeTemplate = await loadSavedHolidayTemplate(env);
    const bytes = await withProgressHeartbeat(
      withTimeout(
        renderHolidayTemplate(safeTemplate, dateForImage, chosen.title, illustrationDataUrl, body),
        75000,
        "Сборка изображения"
      ),
      onProgress,
      "template-render",
      8000
    );
    const keyboard = { inline_keyboard: [
      [{ text: "✅ Опубликовать сейчас", callback_data: "publish:" + date }],
      [{ text: "🌤 Изменить приветствие", callback_data: "greetingedit:" + date }],
      [{ text: "🕒 Выложить позже", callback_data: "schedule:" + date }],
      [{ text: "🔄 Переделать картинку", callback_data: "redoimage:" + date }],
      [{ text: "🎉 Выбрать другой праздник", callback_data: "changeholiday:" + date }],
      [{ text: "✖️ Отклонить", callback_data: "skip:" + date }]
    ] };
    const form = new FormData();
    form.append("chat_id", String(env.TELEGRAM_ADMIN_ID));
    form.append("photo", new Blob([bytes], { type: "image/png" }), "holiday-" + date + ".png");
    form.append("caption", postHtml);
    form.append("parse_mode", "HTML");
    form.append("reply_markup", JSON.stringify(keyboard));
    stage = "telegram-sendPhoto";
    if (onProgress) await onProgress(stage);
    const sentResponse = await fetchWithTimeout(API + env.SOVETTG_BOT_TOKEN + "/sendPhoto", { method: "POST", body: form }, REQUEST_TIMEOUT_MS, "Отправка черновика в Telegram");
    const sent = await sentResponse.json();
    if (!sentResponse.ok || !sent.ok || !sent.result || !sent.result.message_id) {
      throw new Error("Telegram sendPhoto: " + String(sent.description || sentResponse.status).slice(0, 180));
    }
    await env.DB.prepare("UPDATE daily_holiday_drafts SET message_id = ?, status = 'pending', holiday_title = ?, source_url = ? WHERE date = ?")
      .bind(sent.result.message_id, chosen.title, chosen.url, date).run();
    await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind("caption:" + date, postHtml).run();
    await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind("draft_mode:" + date, draftMode).run();
    if (queuedIllustration) {
      await env.DB.prepare("DELETE FROM daily_holiday_assets WHERE key = 'next_illustration'").run();
    }
    return { ok: true, title: chosen.title, customIllustration: Boolean(queuedIllustration) };
  } catch (error) {
    const detail = String(error && error.message ? error.message : "Неизвестная ошибка").slice(0, 700);
    await env.DB.prepare("UPDATE daily_holiday_drafts SET status = 'failed', last_error = ?, last_stage = ? WHERE date = ?").bind(detail, stage, date).run();
    console.error("Daily post generation failed at " + stage + ":", detail);
    return { ok: false, stage, error: detail };
  }
}

async function callback(env, item, adminId) {
  const q = item.callback_query;
  const chat = q && q.message && q.message.chat;
  if (!chat || chat.type !== "private" || String(chat.id) !== adminId || String(q.from && q.from.id) !== adminId) {
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Недоступно." });
    return;
  }
  // Disable and remove selection/confirmation messages after a choice so the
  // chat keeps only the active flow. Never delete publication-preview messages:
  // their message_id is needed to copy the approved post into the channel.
  // Opening the greeting picker must leave the original draft buttons usable.
  if (!/^greetingedit:/.test(String(q.data || ""))) {
    try { await tg(env, "editMessageReplyMarkup", { chat_id: String(chat.id), message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }); } catch {}
  }
  if (/^(holidaypick|holidayconfirm|holidayback|holidaycancel|draftmode|draft|greetingdraft):/.test(String(q.data || ""))) {
    try { await tg(env, "deleteMessage", { chat_id: String(chat.id), message_id: q.message.message_id }); }
    catch (error) { console.warn("Could not remove consumed selection message:", error && error.message ? error.message : "unknown error"); }
  }
  const greetingEdit = String(q.data || "").match(/^greetingedit:(\d{4}-\d{2}-\d{2})$/);
  if (greetingEdit) {
    const date = greetingEdit[1];
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Выбери приветствие для этого черновика." });
    await tg(env, "sendMessage", {
      chat_id: adminId,
      text: "🌤 Быстрое изменение приветствия в текущем черновике:",
      reply_markup: { inline_keyboard: [
        [{ text: "Доброе утро ✨", callback_data: "greetingdraft:" + date + ":morning" }],
        [{ text: "Добрый день ☀️", callback_data: "greetingdraft:" + date + ":day" }],
        [{ text: "Добрый вечер 🌙", callback_data: "greetingdraft:" + date + ":evening" }]
      ] }
    });
    return;
  }
  const greetingDraftChoice = String(q.data || "").match(/^greetingdraft:(\d{4}-\d{2}-\d{2}):(morning|day|evening)$/);
  if (greetingDraftChoice) {
    const date = greetingDraftChoice[1];
    const greeting = holidayGreetingConfig(greetingDraftChoice[2]);
    const draft = await env.DB.prepare("SELECT chat_id, message_id, status FROM daily_holiday_drafts WHERE date = ?").bind(date).first();
    const savedCaption = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = ?").bind("caption:" + date).first();
    if (!draft || draft.status !== "pending" || String(draft.chat_id) !== adminId || !draft.message_id || !savedCaption || !savedCaption.value) {
      await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Этот черновик уже обработан или его текст не найден.", show_alert: true });
      return;
    }
    const updatedCaption = replaceHolidayGreetingHtml(savedCaption.value, greeting.mode);
    if (updatedCaption === savedCaption.value) {
      await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Не удалось распознать приветствие в этом черновике.", show_alert: true });
      return;
    }
    const modeRow = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = ?").bind("draft_mode:" + date).first();
    const fullTextRow = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = ?").bind("full_text_message:" + date).first();
    const draftMode = String(modeRow && modeRow.value || (fullTextRow ? "text" : "image"));
    const editMethod = draftMode === "text" ? "editMessageText" : "editMessageCaption";
    const editPayload = { chat_id: adminId, message_id: draft.message_id, parse_mode: "HTML" };
    if (editMethod === "editMessageText") {
      editPayload.text = updatedCaption;
      editPayload.disable_web_page_preview = true;
    } else {
      editPayload.caption = updatedCaption;
    }
    await tg(env, editMethod, editPayload);
    await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind("caption:" + date, updatedCaption).run();
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Готово: " + greeting.opening });
    await tg(env, "sendMessage", { chat_id: adminId, text: "✅ Приветствие изменено в текущем черновике. Остальной текст и картинка не менялись.", reply_markup: dailyMenuMarkup() });
    return;
  }
  const greetingChoice = String(q.data || "").match(/^greeting:set:(morning|day|evening)$/);
  if (greetingChoice) {
    const greeting = holidayGreetingConfig(greetingChoice[1]);
    await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES ('holiday_greeting', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(greeting.mode).run();
    const label = greeting.mode === "morning" ? "Доброе утро" : greeting.mode === "day" ? "Добрый день" : "Добрый вечер";
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Сохранено: " + label });
    await tg(env, "sendMessage", { chat_id: adminId, text: "✅ Приветствие для следующих черновиков: " + label + ".\n\n" + greeting.closing + "\n\nУже созданные черновики не изменяются.", reply_markup: dailyMenuMarkup() });
    return;
  }
  const holidayPick = String(q.data || "").match(/^holidaypick:(\d{4}-\d{2}-\d{2}):(\d{1,2})$/);
  if (holidayPick) {
    const date = holidayPick[1], index = Number(holidayPick[2]);
    const stored = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = ?").bind("holiday_choices:" + date).first();
    let choices = [];
    try { choices = JSON.parse(String(stored && stored.value || "[]")); } catch {}
    const selected = Array.isArray(choices) ? choices[index] : null;
    if (!selected || !selected.title || !selected.url) {
      await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Список устарел. Выбери дату заново.", show_alert: true });
      return;
    }
    const sourceDetails = await holidaySourceDetails(selected);
    const preview = sourceDetails || "На календаре есть только краткое описание. Можно открыть первоисточник по ссылке ниже и убедиться, что праздник выбран верно.";
    await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind("manual_holiday:" + date, JSON.stringify({ ...selected, sourceDetails })).run();
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Открываю подробности праздника." });
    const dateLabel = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", day: "numeric", month: "long", year: "numeric" })
      .format(new Date(date + "T12:00:00+03:00"));
    await tg(env, "sendMessage", {
      chat_id: adminId,
      text: "🔎 ПРОВЕРЬ ВЫБОР\n\n📅 " + dateLabel + "\n🎉 " + selected.title + "\n\n" + preview + "\n\nИсточник: " + selected.url + "\n\nПодтвердить именно этот праздник и начать подготовку?",
      reply_markup: { inline_keyboard: [
        [{ text: "✅ Да, этот праздник", callback_data: "holidayconfirm:" + date }],
        [{ text: "↩️ Выбрать другой", callback_data: "holidayback:" + date }],
        [{ text: "✖️ Отмена", callback_data: "holidaycancel:" + date }]
      ] }
    });
    return;
  }
  const holidayConfirm = String(q.data || "").match(/^holidayconfirm:(\d{4}-\d{2}-\d{2})$/);
  if (holidayConfirm) {
    const date = holidayConfirm[1];
    const stored = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = ?").bind("manual_holiday:" + date).first();
    let selected = null;
    try { selected = JSON.parse(String(stored && stored.value || "null")); } catch {}
    if (!selected || !selected.title || !selected.url) {
      await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Выбор устарел. Выбери праздник заново.", show_alert: true });
      await showHolidayChoices(env, adminId, date);
      return;
    }
    await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = ?").bind("holiday_choices:" + date).run();
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Подтверждено. Запускаю подготовку." });
    await queueManualDraft(env, adminId, date);
    return;
  }
  const holidayBack = String(q.data || "").match(/^holidayback:(\d{4}-\d{2}-\d{2})$/);
  if (holidayBack) {
    const date = holidayBack[1];
    const stored = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = ?").bind("holiday_choices:" + date).first();
    let choices = [];
    try { choices = JSON.parse(String(stored && stored.value || "[]")); } catch {}
    if (!Array.isArray(choices) || !choices.length) {
      await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Список устарел. Загружаю заново." });
      await showHolidayChoices(env, adminId, date);
    } else {
      await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Выбирай другой праздник." });
      await sendHolidayChoicesFromStored(env, adminId, date, choices);
    }
    return;
  }
  const holidayCancel = String(q.data || "").match(/^holidaycancel:(\d{4}-\d{2}-\d{2})$/);
  if (holidayCancel) {
    await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = ?").bind("holiday_choices:" + holidayCancel[1]).run();
    await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = ?").bind("manual_holiday:" + holidayCancel[1]).run();
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Выбор отменён." });
    await tg(env, "sendMessage", { chat_id: adminId, text: "Хорошо, ничего не запускаю.", reply_markup: dailyMenuMarkup() });
    return;
  }
  const changeHoliday = String(q.data || "").match(/^changeholiday:(\d{4}-\d{2}-\d{2})$/);
  if (changeHoliday) {
    const date = changeHoliday[1];
    const currentMode = q.message && q.message.photo ? "image" : "text";
    await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES ('manual_draft_mode', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(currentMode).run();
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Загружаю другие праздники на эту дату." });
    await showHolidayChoices(env, adminId, date);
    return;
  }
  const draftModeChoice = String(q.data || "").match(/^draftmode:(image|text)$/);
  if (draftModeChoice) {
    const mode = draftModeChoice[1];
    await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES ('manual_draft_mode', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(mode).run();
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: mode === "text" ? "Готовлю пост без картинки." : "Готовлю пост с новой иллюстрацией." });
    await queueManualDraft(env, adminId, localDate());
    return;
  }  const draftChoice = String(q.data || "").match(/^draft:(today|tomorrow|custom|cancel)$/);
  if (draftChoice) {
    const choice = draftChoice[1];
    if (choice === "custom") {
      await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES ('awaiting_custom_date', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
      await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Жду дату." });
      await tg(env, "sendMessage", {
        chat_id: adminId,
        text: "📅 Напиши дату, на которую подготовить публикацию.\n\nПодойдут форматы 25.12.2026 или 2026-12-25. Можно выбрать сегодня или любую будущую дату.",
        reply_markup: dailyMenuMarkup()
      });
      return;
    }
    if (choice === "cancel") {
      await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = 'awaiting_custom_date'").run();
      await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Выбор отменён." });
      await tg(env, "sendMessage", { chat_id: adminId, text: "Хорошо, ничего не запускаю.", reply_markup: dailyMenuMarkup() });
      return;
    }
    const date = choice === "tomorrow" ? shiftDate(localDate(), 1) : localDate();
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Загружаю праздники." });
    await showHolidayChoices(env, adminId, date);
    return;
  }
  const match = String(q.data || "").match(/^(publish|skip|schedule|redoimage|copy):(\d{4}-\d{2}-\d{2})$/);
  if (!match) {
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Неизвестное действие." });
    return;
  }
  const action = match[1], date = match[2];
  const row = await env.DB.prepare("SELECT chat_id, message_id, status, published_at, holiday_title FROM daily_holiday_drafts WHERE date = ?").bind(date).first();
  if (!row || row.status !== "pending" || String(row.chat_id) !== adminId || !row.message_id) {
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Черновик уже обработан." });
    return;
  }
  if (action === "publish" && row.published_at) {
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "На эту дату публикация уже была размещена. Новый черновик создан, но повторно публиковать его нельзя.", show_alert: true });
    return;
  }
  if (action === "copy") {
    const sourceText = String(q.message.text || q.message.caption || "");
    if (!sourceText.trim()) {
      await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Не нашёл текст в черновике.", show_alert: true });
      return;
    }
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Отправляю отдельное сообщение для копирования." });
    await tg(env, "sendMessage", {
      chat_id: adminId,
      text: sourceText,
      entities: q.message.entities || q.message.caption_entities || undefined,
      disable_web_page_preview: true
    });
    return;
  }
  if (action === "schedule") {
    await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES ('awaiting_publish_time', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(date).run();
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Настраиваем время публикации." });
    await tg(env, "sendMessage", { chat_id: adminId, text: "🕒 На какое время по Москве запланировать публикацию на " + formatHolidayDate(date) + "?\n\nНапиши время в формате ЧЧ:ММ, например 08:30 или 19:15.\n\nМожно написать «отмена».", reply_markup: dailyMenuMarkup() });
    return;
  }
  if (action === "redoimage") {
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Готовлю новую иллюстрацию в общем стиле рубрики. Макет и текст не меняю." });
    try {
      const title = String(row.holiday_title || "Праздник");
      // Reuse deterministic holiday-specific art direction. Regeneration must not
      // depend on a second text-model call that can return an empty/non-text payload.
      const illustrationSubject = holidayIllustrationSubjectForTitle(
        title,
        "",
        "",
        ""
      );
      const illustrationDataUrl = await generateVerifiedHolidayIllustration(env, title, "", illustrationSubject);
      const dateLabel = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", day: "numeric", month: "long", year: "numeric" }).format(new Date(date + "T12:00:00+03:00"));
      const originalTemplate = await loadSavedHolidayTemplate(env);
      const bytes = await withTimeout(renderHolidayTemplate(originalTemplate, dateLabel, title, illustrationDataUrl), 75000, "Сборка изображения");
      const form = new FormData();
      form.append("chat_id", adminId);
      form.append("message_id", String(row.message_id));
      // editMessageMedia receives caption text without entities from callback_query.
      // Rebuild clickable HTML footer links so they remain tappable after image regeneration.
      const captionPlain = String(q.message.caption || "");
      const footerPlain = "👉 С1Шк9.Сайт | TGK | MAX";
      const footerHtml = '👉 <a href="https://s1sch9.github.io/">С1Шк9.Сайт</a> | <a href="https://t.me/dvizhenieschool9">TGK</a> | <a href="https://max.ru/join/R9RTsj6Z4VcAem7B3TH7kAKDHbU3Wkm5WuoYiXOxteI">MAX</a>';
      const captionHtml = captionPlain.endsWith(footerPlain)
        ? escapeHtml(captionPlain.slice(0, -footerPlain.length)) + footerHtml
        : escapeHtml(captionPlain);
      form.append("media", JSON.stringify({ type: "photo", media: "attach://photo", caption: captionHtml, parse_mode: "HTML" }));
      form.append("photo", new Blob([bytes], { type: "image/png" }), "holiday-" + date + "-new.png");
      form.append("reply_markup", JSON.stringify({ inline_keyboard: [
        [{ text: "✅ Опубликовать сейчас", callback_data: "publish:" + date }],
        [{ text: "🌤 Изменить приветствие", callback_data: "greetingedit:" + date }],
        [{ text: "🕒 Выложить позже", callback_data: "schedule:" + date }],
        [{ text: "📋 Скопировать текст", callback_data: "copy:" + date }],
        [{ text: "🔄 Переделать картинку", callback_data: "redoimage:" + date }],
        [{ text: "✖️ Отклонить", callback_data: "skip:" + date }]
      ] }));
      const response = await fetchWithTimeout(API + env.SOVETTG_BOT_TOKEN + "/editMessageMedia", { method: "POST", body: form }, REQUEST_TIMEOUT_MS, "Замена изображения в черновике");
      const edited = await response.json();
      if (!response.ok || !edited.ok) throw new Error("Telegram не смог заменить изображение: " + String(edited.description || response.status).slice(0, 150));
      await tg(env, "sendMessage", { chat_id: adminId, text: "✅ Готово! Картинка заменена. Текст и исходный шаблон оставлены без изменений.", reply_markup: dailyMenuMarkup() });
    } catch (error) {
      await tg(env, "sendMessage", { chat_id: adminId, text: "⚠️ Не получилось переделать картинку: " + String(error && error.message || "неизвестная ошибка").slice(0, 200) + "\nСтарый черновик и его изображение сохранены.", reply_markup: dailyMenuMarkup() });
    }
    return;
  }
  if (action === "skip") {
    await env.DB.prepare("UPDATE daily_holiday_drafts SET status = 'skipped' WHERE date = ? AND status = 'pending'").bind(date).run();
    await tg(env, "editMessageReplyMarkup", { chat_id: adminId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } });
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Отклонено. В канал ничего не отправлено." });
    return;
  }
  const lock = await env.DB.prepare("UPDATE daily_holiday_drafts SET status = 'publishing' WHERE date = ? AND status = 'pending'").bind(date).run();
  if (!lock.meta || !lock.meta.changes) {
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Уже обрабатывается." });
    return;
  }
  try {
    await tg(env, "copyMessage", { chat_id: CHANNEL, from_chat_id: adminId, message_id: row.message_id });
    const fullTextRow = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = ?").bind("full_text_message:" + date).first();
    const fullTextMessageId = Number(fullTextRow && fullTextRow.value || 0);
    if (fullTextMessageId && fullTextMessageId !== Number(row.message_id)) {
      await tg(env, "copyMessage", { chat_id: CHANNEL, from_chat_id: adminId, message_id: fullTextMessageId });
    }
    await env.DB.prepare("UPDATE daily_holiday_drafts SET status = 'published', published_at = COALESCE(published_at, ?), scheduled_publish_at = NULL WHERE date = ?").bind(Math.floor(Date.now() / 1000), date).run();
  } catch (error) {
    await env.DB.prepare("UPDATE daily_holiday_drafts SET status = 'pending' WHERE date = ? AND status = 'publishing'").bind(date).run();
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Ошибка публикации. Черновик сохранён." });
    throw error;
  }
  try { await tg(env, "editMessageReplyMarkup", { chat_id: adminId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }); } catch {}
  await tg(env, "answerCallbackQuery", { callback_query_id: q.id, text: "Опубликовано в канале!" });
}

async function saveTemplateFromTelegram(env, msg, adminId) {
  const doc = msg.document;
  const photo = Array.isArray(msg.photo) && msg.photo.length ? msg.photo[msg.photo.length - 1] : null;
  const file = doc || photo;
  if (!file) return false;

  const name = String(doc && doc.file_name || "telegram-template.jpg");
  const extension = /\.(jpe?g|png)$/i.exec(name);
  const reportedSize = Number(file.file_size || 0);
  if (!extension) {
    await tg(env, "sendMessage", { chat_id: adminId, text: "Не удалось распознать формат. Пришли файл с именем, оканчивающимся на .JPG, .JPEG или .PNG.", reply_markup: dailyMenuMarkup() });
    return true;
  }
  if (reportedSize > 900000) {
    await tg(env, "sendMessage", { chat_id: adminId, text: "Файл слишком большой: " + (reportedSize / 1024).toFixed(0) + " КБ. Лимит сейчас 900 КБ. Ничего не сохранено.", reply_markup: dailyMenuMarkup() });
    return true;
  }

  const meta = await tg(env, "getFile", { file_id: file.file_id });
  if (!meta || !meta.file_path) throw new Error("Telegram не вернул путь к файлу шаблона.");
  const response = await fetch("https://api.telegram.org/file/bot" + env.SOVETTG_BOT_TOKEN + "/" + meta.file_path);
  if (!response.ok) throw new Error("Не удалось скачать шаблон из Telegram.");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length || bytes.length > 900000) {
    await tg(env, "sendMessage", { chat_id: adminId, text: "Скачанный файл превышает лимит 900 КБ. Ничего не сохранено.", reply_markup: dailyMenuMarkup() });
    return true;
  }

  const isPng = bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (!isPng && !isJpeg) {
    await tg(env, "sendMessage", { chat_id: adminId, text: "Файл получен, но его содержимое не распознано как настоящий PNG или JPEG. Шаблон не сохранён.", reply_markup: dailyMenuMarkup() });
    return true;
  }

  const mime = isPng ? "image/png" : "image/jpeg";
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const base64 = btoa(binary);
  await env.DB.prepare("INSERT INTO daily_holiday_assets (key, mime_type, file_name, content_base64, updated_at) VALUES ('template', ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET mime_type=excluded.mime_type, file_name=excluded.file_name, content_base64=excluded.content_base64, updated_at=excluded.updated_at")
    .bind(mime, name, base64, Math.floor(Date.now() / 1000)).run();
  await tg(env, "sendMessage", { chat_id: adminId, text: "✅ Оригинальный шаблон получен и сохранён без сжатия. Теперь можно собирать публикации на его основе. Сам шаблон не буду перерисовывать.", reply_markup: dailyMenuMarkup() });
  return true;
}

async function saveCustomIllustrationFromTelegram(env, msg, adminId) {
  const doc = msg.document;
  const name = String(doc && doc.file_name || "");
  if (!doc || !/\.png$/i.test(name) || (doc.mime_type && doc.mime_type !== "image/png")) {
    await tg(env, "sendMessage", { chat_id: adminId, text: "Для бесплатной обработки пришли именно PNG с прозрачным фоном как ФАЙЛ (скрепка → Файл), не как обычную фотографию. JPG и PNG без прозрачности автоматически вырезать бесплатно бот не сможет." });
    return true;
  }
  if (Number(doc.file_size || 0) > 850000) {
    await tg(env, "sendMessage", { chat_id: adminId, text: "PNG слишком большой для бесплатного хранения в боте. Уменьши файл до 850 КБ и пришли ещё раз. Ничего не изменено." });
    return true;
  }
  const meta = await tg(env, "getFile", { file_id: doc.file_id });
  if (!meta || !meta.file_path) throw new Error("Telegram не вернул путь к PNG.");
  const response = await fetch("https://api.telegram.org/file/bot" + env.SOVETTG_BOT_TOKEN + "/" + meta.file_path);
  if (!response.ok) throw new Error("Не удалось скачать PNG из Telegram.");
  const bytes = new Uint8Array(await response.arrayBuffer());
  const signature = [137,80,78,71,13,10,26,10];
  if (bytes.length < 33 || bytes.length > 850000 || !signature.every((value, index) => bytes[index] === value)) {
    await tg(env, "sendMessage", { chat_id: adminId, text: "Файл не похож на корректный PNG или превышает 850 КБ. Ничего не изменено." });
    return true;
  }
  const colorType = bytes[25];
  if (colorType !== 6 && colorType !== 4) {
    await tg(env, "sendMessage", { chat_id: adminId, text: "В этом PNG нет отдельного альфа-канала прозрачности. Экспортируй изображение как PNG с прозрачным фоном и отправь как файл." });
    return true;
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const base64 = btoa(binary);
  const pending = await env.DB.prepare("SELECT date, chat_id, message_id, holiday_title FROM daily_holiday_drafts WHERE status = 'pending' AND chat_id = ? AND message_id IS NOT NULL ORDER BY created_at DESC LIMIT 1").bind(adminId).first();
  if (pending) {
    const captionRow = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = ?").bind("caption:" + pending.date).first();
    if (captionRow && captionRow.value) {
      const dateLabel = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", day: "numeric", month: "long", year: "numeric" }).format(new Date(pending.date + "T12:00:00+03:00"));
      const originalTemplate = await loadSavedHolidayTemplate(env);
      const rendered = await withTimeout(renderHolidayTemplate(originalTemplate, dateLabel, pending.holiday_title || "Праздник", "data:image/png;base64," + base64), 45000, "Сборка карточки с твоей иллюстрацией");
      const form = new FormData();
      form.append("chat_id", adminId);
      form.append("photo", new Blob([rendered], { type: "image/png" }), "holiday-" + pending.date + "-custom.png");
      if (plain(captionRow.value).length > 1000) throw new Error("Полный пост не помещается в подпись Telegram; исходный предпросмотр сохранён.");
      form.append("caption", captionRow.value);
      form.append("parse_mode", "HTML");
      form.append("reply_markup", JSON.stringify({ inline_keyboard: [
        [{ text: "✅ Опубликовать сейчас", callback_data: "publish:" + pending.date }],
        [{ text: "🌤 Изменить приветствие", callback_data: "greetingedit:" + pending.date }],
        [{ text: "🕒 Выложить позже", callback_data: "schedule:" + pending.date }],
        [{ text: "🔄 Переделать картинку", callback_data: "redoimage:" + pending.date }],
        [{ text: "✖️ Отклонить", callback_data: "skip:" + pending.date }]
      ] }));
      const sentResponse = await fetchWithTimeout(API + env.SOVETTG_BOT_TOKEN + "/sendPhoto", { method: "POST", body: form }, REQUEST_TIMEOUT_MS, "Отправка черновика с твоей картинкой");
      const sent = await sentResponse.json();
      if (!sentResponse.ok || !sent.ok || !sent.result || !sent.result.message_id) throw new Error("Не удалось отправить обновлённый предпросмотр: " + String(sent.description || sentResponse.status).slice(0, 140));
      await env.DB.prepare("UPDATE daily_holiday_drafts SET message_id = ? WHERE date = ? AND status = 'pending'").bind(sent.result.message_id, pending.date).run();
      await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = ?").bind("full_text_message:" + pending.date).run();
      await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind("draft_mode:" + pending.date, "image").run();
      try { await tg(env, "deleteMessage", { chat_id: adminId, message_id: pending.message_id }); } catch {}
      await tg(env, "sendMessage", { chat_id: adminId, text: "✅ Готово! Твоя иллюстрация вставлена в шаблон. Предыдущий предпросмотр отключён, проверь новое сообщение. В канал ничего не отправлял." , reply_markup: dailyMenuMarkup() });
      return true;
    }
  }
  await env.DB.prepare("INSERT INTO daily_holiday_assets (key, mime_type, file_name, content_base64, updated_at) VALUES ('next_illustration', 'image/png', ?, ?, ?) ON CONFLICT(key) DO UPDATE SET mime_type='image/png', file_name=excluded.file_name, content_base64=excluded.content_base64, updated_at=excluded.updated_at")
    .bind(name || "custom-illustration.png", base64, Math.floor(Date.now() / 1000)).run();
  await tg(env, "sendMessage", { chat_id: adminId, text: "✅ Прозрачный PNG сохранён! Использую его в следующем черновике вместо AI-картинки. Если захочешь заменить его, просто пришли другой PNG. В текущем черновике пока ничего не менял.", reply_markup: dailyMenuMarkup() });
  return true;
}

async function processUpdate(env, item, adminId) {
  if (item.callback_query) {
    if (await handleSocialUpdate(env, item, adminId)) return;
    return callback(env, item, adminId);
  }
  const msg = item.message;
  if (!msg || !msg.chat || msg.chat.type !== "private" || String(msg.chat.id) !== adminId || String(msg.from && msg.from.id) !== adminId) return;
  // Photos belong to the social publisher. Never treat an ordinary incoming
  // photo as a replacement daily-holiday template.
  const awaitingTemplate = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = 'awaiting_template_upload'").first();
  if ((msg.document || msg.photo) && awaitingTemplate && awaitingTemplate.value === "1") {
    await saveTemplateFromTelegram(env, msg, adminId);
    await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = 'awaiting_template_upload'").run();
    return;
  }
  if (msg.document) {
    if (/\.png$/i.test(String(msg.document.file_name || "")) || msg.document.mime_type === "image/png") {
      await saveCustomIllustrationFromTelegram(env, msg, adminId);
      return;
    }
    await saveTemplateFromTelegram(env, msg, adminId);
    return;
  }
  if (msg.photo) {
    const photoDraft = await env.DB.prepare("SELECT date, message_id FROM daily_holiday_drafts WHERE status = 'pending' AND chat_id = ? AND message_id IS NOT NULL ORDER BY created_at DESC LIMIT 1").bind(adminId).first();
    const waiting = photoDraft && await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = ?").bind("text_photo_wait:" + photoDraft.date).first();
    if (photoDraft && waiting && waiting.value === "1") {
      const captionRow = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = ?").bind("caption:" + photoDraft.date).first();
      const photo = msg.photo[msg.photo.length - 1];
      if (!captionRow || !captionRow.value || !photo || !photo.file_id) {
        await tg(env, "sendMessage", { chat_id: adminId, text: "⚠️ Не удалось прикрепить фото. Текстовый черновик остался без изменений." });
        return;
      }
      const keyboard = { inline_keyboard: [
        [{ text: "✅ Опубликовать сейчас", callback_data: "publish:" + photoDraft.date }],
        [{ text: "🌤 Изменить приветствие", callback_data: "greetingedit:" + photoDraft.date }],
        [{ text: "🕒 Выложить позже", callback_data: "schedule:" + photoDraft.date }],
        [{ text: "📋 Скопировать текст", callback_data: "copy:" + photoDraft.date }],
        [{ text: "✖️ Отклонить", callback_data: "skip:" + photoDraft.date }]
      ] };
      const titleRow = await env.DB.prepare("SELECT holiday_title FROM daily_holiday_drafts WHERE date = ?").bind(photoDraft.date).first();
      const shortCaption = [
        escapeHtml("☀️ Праздник каждый день"),
        escapeHtml(formatHolidayDate(photoDraft.date) + "\n" + String(titleRow && titleRow.holiday_title || "Праздник"))
      ].join("\n\n");
      // Keep the photo caption short: Telegram limits photo captions to 1024
      // characters. Preserve the complete article as a separate message, just
      // like the image-first draft flow, and link it through full_text_message.
      if (plain(captionRow.value).length > 1000) {
        await tg(env, "sendMessage", { chat_id: adminId, text: "⚠️ Полный текст не помещается в подпись к фотографии Telegram. Исходный текстовый черновик сохранён без изменений." });
        return;
      }
      const sent = await tg(env, "sendPhoto", {
        chat_id: adminId,
        photo: photo.file_id,
        caption: captionRow.value,
        parse_mode: "HTML",
        reply_markup: keyboard
      });
      await env.DB.prepare("UPDATE daily_holiday_drafts SET message_id = ? WHERE date = ? AND status = 'pending'").bind(sent.message_id, photoDraft.date).run();
      await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = ?").bind("full_text_message:" + photoDraft.date).run();
      await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind("draft_mode:" + photoDraft.date, "image").run();
      await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = ?").bind("text_photo_wait:" + photoDraft.date).run();
      try { await tg(env, "deleteMessage", { chat_id: adminId, message_id: photoDraft.message_id }); } catch (error) {
        console.warn("Could not remove the replaced text-only preview:", error && error.message ? error.message : "unknown error");
      }
      await tg(env, "sendMessage", { chat_id: adminId, text: "✅ Фото и полный текст объединены в один пост. Проверь предпросмотр — в канал он попадёт только после твоего подтверждения.", reply_markup: dailyMenuMarkup() });
      return;
    }
    await tg(env, "sendMessage", { chat_id: adminId, text: "📷 Фото получил! Чтобы прикрепить его к посту, сначала создай черновик в режиме «Только текст ПКД»." });
    return;
  }
  if (await handleSocialUpdate(env, item, adminId)) return;
  const incomingText = String(msg.text || "").trim();
  const normalizedIncoming = incomingText.toLocaleLowerCase("ru");
  const text = ({
    "📊 проверить статус": "/status",
    "🖼 оригинальный шаблон": "/template",
    "🔗 передать шаблон для настройки": "/exporttemplate",
    "ℹ️ помощь": "/help"
  }[normalizedIncoming] || incomingText).toLowerCase();

  // Refresh the chat menu on /start without touching already-created drafts,
  // queued photos, or publication approvals.
  const startCommand = incomingText.split(/\s/)[0].toLowerCase();
  if (startCommand === "/start" || startCommand.startsWith("/start@")) {
    await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key IN ('awaiting_publish_time', 'awaiting_custom_date')").run();
    await env.DB.prepare("DELETE FROM social_publication_state WHERE key IN ('compose_type', 'compose_title')").run();
    await tg(env, "sendMessage", {
      chat_id: adminId,
      text: "🔄 Бот обновлён!\n\nМеню и режимы работы обновлены. Можно снова создавать черновики «Праздник каждый день» и готовить обычные публикации.\n\nВсе уже созданные черновики и ожидающие подтверждения публикации сохранены. В канал ничего не отправляется без твоего нажатия «Опубликовать».",
      reply_markup: dailyMenuMarkup()
    });
    return;
  }

  const waitingForPublishTime = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = 'awaiting_publish_time'").first();
  if (waitingForPublishTime && /^\d{4}-\d{2}-\d{2}$/.test(waitingForPublishTime.value || "")) {
    const scheduleDate = waitingForPublishTime.value;
    if (normalizedIncoming === "отмена" || normalizedIncoming === "↩️ отмена" || text === "/cancel") {
      await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = 'awaiting_publish_time'").run();
      await tg(env, "sendMessage", { chat_id: adminId, text: "Настройка отложенной публикации отменена. Черновик остался без изменений.", reply_markup: dailyMenuMarkup() });
      return;
    }
    const tm = incomingText.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
    if (!tm) {
      await tg(env, "sendMessage", { chat_id: adminId, text: "⚠️ Не распознал время. Напиши ЧЧ:ММ, например 08:30, или «отмена».", reply_markup: dailyMenuMarkup() });
      return;
    }
    const publishAt = moscowTimestamp(scheduleDate, Number(tm[1]), Number(tm[2]));
    if (publishAt <= Math.floor(Date.now() / 1000) + 30) {
      await tg(env, "sendMessage", { chat_id: adminId, text: "⚠️ Это время уже прошло. Укажи будущее время по Москве.", reply_markup: dailyMenuMarkup() });
      return;
    }
    const draftRow = await env.DB.prepare("SELECT message_id, status FROM daily_holiday_drafts WHERE date = ? AND chat_id = ?").bind(scheduleDate, adminId).first();
    if (!draftRow || draftRow.status !== "pending" || !draftRow.message_id) {
      await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = 'awaiting_publish_time'").run();
      await tg(env, "sendMessage", { chat_id: adminId, text: "⚠️ Этот черновик уже обработан или не найден.", reply_markup: dailyMenuMarkup() });
      return;
    }
    const saved = await env.DB.prepare("UPDATE daily_holiday_drafts SET status = 'scheduled', scheduled_publish_at = ? WHERE date = ? AND status = 'pending'").bind(publishAt, scheduleDate).run();
    if (!saved.meta || !saved.meta.changes) {
      await tg(env, "sendMessage", { chat_id: adminId, text: "⚠️ Не удалось сохранить расписание. Попробуй ещё раз.", reply_markup: dailyMenuMarkup() });
      return;
    }
    await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = 'awaiting_publish_time'").run();
    try { await tg(env, "editMessageReplyMarkup", { chat_id: adminId, message_id: draftRow.message_id, reply_markup: { inline_keyboard: [] } }); } catch {}
    const label = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(publishAt * 1000));
    await tg(env, "sendMessage", { chat_id: adminId, text: "✅ Отложенная публикация настроена!\n\n📅 Дата: " + formatHolidayDate(scheduleDate) + "\n🕒 Время: " + label + " по Москве.\n\nБот автоматически опубликует именно этот текст и изображение.", reply_markup: dailyMenuMarkup() });
    return;
  }

  const waitingForDate = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = 'awaiting_custom_date'").first();
  if (waitingForDate && waitingForDate.value === "1") {
    const isMenuAction = ["📝 создать черновик", "📊 проверить статус", "🖼 оригинальный шаблон", "ℹ️ помощь", "🌤 приветствие"].includes(normalizedIncoming) || text === "/greeting";
    if (text === "/cancel" || normalizedIncoming === "отмена" || normalizedIncoming === "↩️ отмена") {
      await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = 'awaiting_custom_date'").run();
      await tg(env, "sendMessage", { chat_id: adminId, text: "Выбор даты отменён.", reply_markup: dailyMenuMarkup() });
      return;
    }
    if (!isMenuAction && !text.startsWith("/")) {
      const selectedDate = parseDateInput(incomingText);
      if (!selectedDate) {
        await tg(env, "sendMessage", {
          chat_id: adminId,
          text: "⚠️ Не распознал дату. Напиши её, например, 25.12.2026 или 2026-12-25.",
          reply_markup: dailyMenuMarkup()
        });
        return;
      }
      await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = 'awaiting_custom_date'").run();
      await queueManualDraft(env, adminId, selectedDate);
      return;
    }
    await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = 'awaiting_custom_date'").run();
  }


  if (text === "🔗 передать шаблон для настройки" || text === "/exporttemplate") {
    const asset = await env.DB.prepare("SELECT mime_type FROM daily_holiday_assets WHERE key = 'template'").first();
    const origin = String(env.PUBLIC_WORKER_URL || "https://still-frog-ce4c.school9ideasandsuggestions.workers.dev").replace(/\/$/, "");
    if (!asset) {
      await tg(env, "sendMessage", { chat_id: adminId, text: "Сначала загрузи зимний шаблон через меню.", reply_markup: dailyMenuMarkup() });
      return;
    }
    const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES (?, ?)").bind("template_export:" + hash, String(now + 600)).run();
    await tg(env, "sendMessage", {
      chat_id: adminId,
      text: "🔐 Ссылка на оригинал шаблона (10 минут):\\n\\n" + origin + "/daily-template-export/" + token + "\\n\\nСсылку можно открыть несколько раз — предварительный просмотр её не сожжёт. После 10 минут она автоматически истечёт. Вставь ссылку сюда в ChatGPT.",
      reply_markup: dailyMenuMarkup()
    });
    return;
  }
  if (text === "🖼 загрузить зимний шаблон") {
    await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES ('awaiting_template_upload', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
    await tg(env, "sendMessage", { chat_id: adminId, text: "📎 Пришли зимний макет как изображение или PNG/JPG-файл. Я сохраню оригинал. После загрузки проверим, как корректно менять только дату, название и тематическую картинку.", reply_markup: dailyMenuMarkup() });
    return;
  }
  if (text === "🛑 отменить генерацию" || text === "/cancelgeneration") {
    await tables(env);
    const active = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = 'manual_draft_requested'").first();
    const activeValue = String(active && active.value || "");
    const processing = activeValue.match(/^processing:(\d{4}-\d{2}-\d{2})(?::(\d+))?$/);
    if (!activeValue) {
      await tg(env, "sendMessage", { chat_id: adminId, text: "ℹ️ Сейчас нет активной генерации. Можно сразу создать новый черновик.", reply_markup: dailyMenuMarkup() });
      return;
    }
    if (processing) {
      const cancelKey = "manual_draft_cancel:" + activeValue;
      await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = '1'").bind(cancelKey).run();
      await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = 'manual_draft_requested' AND value = ?").bind(activeValue).run();
      await tg(env, "sendMessage", { chat_id: adminId, text: "🛑 Отмена запрошена. Текущая задача остановится на ближайшей контрольной точке (если сейчас собирается картинка — после лимита ожидания). Она больше не должна отправить черновик. Можно запускать новую генерацию.", reply_markup: dailyMenuMarkup() });
      return;
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(activeValue)) {
      await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = 'manual_draft_requested' AND value = ?").bind(activeValue).run();
      await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = 'manual_draft_status_message_id'").run();
      await tg(env, "sendMessage", { chat_id: adminId, text: "🛑 Запрос в очереди отменён. Генерация ещё не началась. Можно создать новый черновик.", reply_markup: dailyMenuMarkup() });
      return;
    }
    await tg(env, "sendMessage", { chat_id: adminId, text: "⚠️ Не удалось распознать состояние очереди. Нажми «Проверить статус» и попробуй ещё раз.", reply_markup: dailyMenuMarkup() });
    return;
  }
  if (text === "🌤 приветствие" || text === "/greeting") {
    const greeting = await getHolidayGreeting(env);
    const selected = greeting.mode;
    await tg(env, "sendMessage", {
      chat_id: adminId,
      text: "🌤 Выбери приветствие для новых публикаций ПКД.\n\nСейчас выбрано: " + (selected === "morning" ? "Доброе утро" : selected === "day" ? "Добрый день" : "Добрый вечер") + ".",
      reply_markup: { inline_keyboard: [
        [{ text: (selected === "morning" ? "✓ " : "") + "Доброе утро ✨", callback_data: "greeting:set:morning" }],
        [{ text: (selected === "day" ? "✓ " : "") + "Добрый день ☀️", callback_data: "greeting:set:day" }],
        [{ text: (selected === "evening" ? "✓ " : "") + "Добрый вечер 🌙", callback_data: "greeting:set:evening" }]
      ] }
    });
    return;
  }
  if (text === "📝 создать черновик") {
    await tg(env, "sendMessage", {
      chat_id: adminId,
      text: "Выбери формат — черновик на сегодня начнёт создаваться сразу. Праздник выберу автоматически, а заменить его можно будет под готовым постом:",
      reply_markup: {
        inline_keyboard: [
          [{ text: "🖼️ С картинкой", callback_data: "draftmode:image" }, { text: "✍️ Только текст ПКД", callback_data: "draftmode:text" }],
          [{ text: "📅 Другая дата", callback_data: "draft:custom" }],
          [{ text: "↩️ Отмена", callback_data: "draft:cancel" }]
        ]
      }
    });
    return;
  }
  if (text === "/template") {
    await tables(env);
    const asset = await env.DB.prepare("SELECT mime_type, file_name, content_base64 FROM daily_holiday_assets WHERE key = 'template'").first();
    if (!asset || !asset.content_base64) {
      await tg(env, "sendMessage", { chat_id: adminId, text: "Сохранённый шаблон не найден.", reply_markup: dailyMenuMarkup() });
      return;
    }
    const binary = atob(asset.content_base64);
    const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
    const form = new FormData();
    form.append("chat_id", adminId);
    form.append("document", new Blob([bytes], { type: asset.mime_type }), asset.file_name || "IMG_4517.PNG");
    const response = await fetch(API + env.SOVETTG_BOT_TOKEN + "/sendDocument", { method: "POST", body: form });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error("Не удалось отправить сохранённый шаблон из хранилища.");
    await tg(env, "sendMessage", { chat_id: adminId, text: "Это точная копия оригинального шаблона из хранилища бота. Он остаётся неизменным и используется при подготовке публикаций.", reply_markup: dailyMenuMarkup() });
    return;
  }
  if (text === "/status" || text === "/status@" + String(env.SOVETTG_BOT_USERNAME || "").toLowerCase()) {
    await tables(env);    const queued = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = 'manual_draft_requested'").first();
    const queuedValue = String(queued && queued.value || "");
    const queuedDate = validIsoDate(queuedValue) ? queuedValue : "";
    const processingMatch = queuedValue.match(/^processing:(\d{4}-\d{2}-\d{2})(?::(\d+))?$/);
    const lastRequested = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = 'manual_draft_last_date'").first();
    const lastRequestedDate = validIsoDate(lastRequested && lastRequested.value) ? lastRequested.value : "";
    const statusDate = queuedDate || (processingMatch ? processingMatch[1] : "") || lastRequestedDate || localDate();
    const row = await env.DB.prepare("SELECT status, created_at, holiday_title, message_id, scheduled_publish_at, last_error, last_stage FROM daily_holiday_drafts WHERE date = ?").bind(statusDate).first();
    const processingStartedAt = processingMatch ? Number(processingMatch[2] || row && row.created_at || 0) : 0;
    const processingAge = processingStartedAt ? Math.max(0, Math.floor(Date.now() / 1000) - processingStartedAt) : 0;
    let statusText;
    if (queuedDate) {
      statusText = "⏳ Запрос на подготовку черновика принят и ожидает фонового запуска.\nДата: " + statusDate;
    } else if (processingMatch && processingAge > 600) {
      statusText = "⚠️ Фоновая задача, похоже, зависла. Бот должен восстановить её автоматически.\nДата: " + statusDate + "\nПоследний запуск: " + Math.floor(processingAge / 60) + " мин. назад.";
    } else if (processingMatch) {
      statusText = "⏳ Черновик сейчас готовится в фоновой задаче.\nДата: " + statusDate;
    } else if (!row) {
      statusText = "ℹ️ На " + formatHolidayDate(statusDate) + " черновик ещё не запускался.";
    } else {
      const age = Math.max(0, Math.floor(Date.now() / 1000) - Number(row.created_at || 0));
      const minutes = Math.floor(age / 60);
      const elapsed = minutes ? minutes + " мин. назад" : age + " сек. назад";
      const states = {
        generating: age > 240 ? "⚠️ Подготовка черновика зависла." : "⏳ Черновик сейчас готовится.",
        pending: "✅ Черновик отправлен тебе и ожидает решения. В канал ничего не публиковалось.",
        scheduled: "🕒 Черновик одобрен и ожидает запланированной публикации.",
        skipped: "✖️ Черновик отклонён. В канал ничего не публиковалось.",
        published: "📣 Черновик уже опубликован в канале.",
        publishing: "⏳ Идёт публикация в канал.",
        failed: "⚠️ Последняя попытка завершилась ошибкой. Можно будет повторить после проверки."
      };
      statusText = (states[row.status] || "ℹ️ Статус: " + row.status) + "\nДата: " + statusDate + "\nПоследнее изменение: " + elapsed;
      if (row.holiday_title) statusText += "\nПраздник: " + row.holiday_title;
      if (row.status === "failed" && row.last_stage) statusText += "\nЭтап: " + row.last_stage;
      if (row.status === "failed" && row.last_error) statusText += "\nПричина: " + String(row.last_error).slice(0, 680);
      if (row.status === "scheduled" && row.scheduled_publish_at) {
        statusText += "\nВремя публикации: " + new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", dateStyle: "short", timeStyle: "short" }).format(new Date(row.scheduled_publish_at * 1000)) + " (Москва)";
      }
      if (row.status === "pending" && row.message_id) statusText += "\nКнопки «Опубликовать» и «Отклонить» находятся в сообщении с черновиком.";
    }
    await tg(env, "sendMessage", { chat_id: adminId, text: statusText, reply_markup: dailyMenuMarkup() });
    return;
  }
  if (text === "/draft" || text.startsWith("/draft@")) {
    await showHolidayChoices(env, adminId, localDate());
    return;
  }
  if (text === "/start" || text === "/help") {
    await tg(env, "sendMessage", {
      chat_id: adminId,
      text: "💙 Это бот рубрики «Праздник каждый день». Нажми «Создать черновик», выбери сегодня, завтра или укажи любую дату. Я подготовлю текст и картинку по сохранённому шаблону.\n\nВ канал публикация попадёт только после твоего нажатия «Опубликовать» под готовым черновиком.",
      reply_markup: dailyMenuMarkup()
    });
  }
}

async function poll(env) {
  if (!env.SOVETTG_BOT_TOKEN || !env.TELEGRAM_ADMIN_ID || !env.DB) return;
  await tables(env);
  const adminId = String(env.TELEGRAM_ADMIN_ID);
  const initialized = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = 'polling_initialized'").first();
  if (!initialized) {
    await tg(env, "deleteWebhook", { drop_pending_updates: false });
    await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES ('polling_initialized', '1')").run();
  }
  const saved = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = 'update_offset'").first();
  const updates = await tg(env, "getUpdates", {
    offset: Number(saved && saved.value || 0), timeout: 0, allowed_updates: ["message", "callback_query"]
  });
  for (const item of updates || []) {
    try {
      await processUpdate(env, item, adminId);
      await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES ('update_offset', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(String(Number(item.update_id) + 1)).run();
    } catch (error) {
      console.error("Daily bot update failed:", error && error.message ? error.message : "unknown error");
      break;
    }
  }
}

export async function dailyWebhookPath(env) {
  const token = String(env && env.SOVETTG_BOT_TOKEN || "");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const key = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return "/telegram/daily/" + key;
}

export async function handleDailyWebhook(request, env, context) {
  if (!env || !env.SOVETTG_BOT_TOKEN || !env.TELEGRAM_ADMIN_ID || !env.DB) return new Response("Service unavailable", { status: 503 });
  if (new URL(request.url).pathname !== await dailyWebhookPath(env)) return new Response("Not found", { status: 404 });
  let update;
  try { update = await request.json(); } catch { return new Response("Bad request", { status: 400 }); }
  if (!update || !Number.isSafeInteger(update.update_id)) return new Response("OK");
  const task = (async () => {
    await tables(env);
    const inserted = await env.DB.prepare("INSERT OR IGNORE INTO daily_holiday_updates (update_id, created_at) VALUES (?, ?)").bind(update.update_id, Math.floor(Date.now() / 1000)).run();
    if (!inserted.meta || !inserted.meta.changes) return;
    try {
      // Photo rendering stays on Cron so it is not cut off with the
      // short-lived Telegram webhook task. The webhook only stores the queue item.
      await processUpdate(env, update, String(env.TELEGRAM_ADMIN_ID));
    }
    catch (error) {
      const detail = String(error && error.message ? error.message : "unknown error").slice(0, 180);
      console.error("Daily webhook update failed:", detail);
      if (update.message && update.message.chat && String(update.message.chat.id) === String(env.TELEGRAM_ADMIN_ID)) {
        try { await tg(env, "sendMessage", { chat_id: String(env.TELEGRAM_ADMIN_ID), text: "⚠️ Не удалось обработать команду: " + detail }); } catch {}
      }
    }
  })();
  if (context && typeof context.waitUntil === "function") context.waitUntil(task); else await task;
  return new Response("OK");
}

export async function runDailyHolidayCron(controller, env) {
  if (!env || !env.SOVETTG_BOT_TOKEN || !env.TELEGRAM_ADMIN_ID || !env.DB) return;
  await tables(env);

  // Manual requests run from the scheduled Worker invocation, not from
  // webhook waitUntil (whose lifetime is too short for image generation).
  const queued = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = 'manual_draft_requested'").first();
  let queueValue = String(queued && queued.value || "");
  let requestedDate = /^\d{4}-\d{2}-\d{2}$/.test(queueValue) ? queueValue : "";
  const processingMatch = queueValue.match(/^processing:(\d{4}-\d{2}-\d{2})(?::(\d+))?$/);

  // Recover a queue lock left behind by an interrupted Worker execution.
  if (processingMatch) {
    const stuckDate = processingMatch[1];
    const oldDraft = await env.DB.prepare("SELECT status, created_at FROM daily_holiday_drafts WHERE date = ?").bind(stuckDate).first();
    const startedAt = Number(processingMatch[2] || oldDraft && oldDraft.created_at || 0);
    const age = startedAt ? Math.max(0, Math.floor(Date.now() / 1000) - startedAt) : 0;
    if (age > 600) {
      // Multiple cron invocations can observe the same expired processing lease.
      // Mark that exact attempt cancelled, then use a compare-and-delete as the
      // single-winner recovery claim. Only the invocation that actually removes
      // the matching lease may notify the admin or clean up shared state.
      const cancelKey = "manual_draft_cancel:" + queueValue;
      await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = '1'")
        .bind(cancelKey).run();
      const released = await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = 'manual_draft_requested' AND value = ?")
        .bind(queueValue).run();
      if (released.meta && released.meta.changes) {
        if (oldDraft && oldDraft.status === "pending") {
          await tg(env, "sendMessage", { chat_id: String(env.TELEGRAM_ADMIN_ID), text: "✅ Черновик уже был сформирован и отправлен. Проверь предыдущее сообщение с кнопками — повторная генерация не запускалась." });
        } else if (oldDraft && ["failed", "skipped", "published", "publishing"].includes(oldDraft.status)) {
          if (oldDraft.status === "failed") await tg(env, "sendMessage", { chat_id: String(env.TELEGRAM_ADMIN_ID), text: "⚠️ Предыдущая фоновая попытка завершилась ошибкой. Зависшая отметка очищена; после проверки можно выбрать дату в меню и повторить.", reply_markup: dailyMenuMarkup() });
        } else {
          // A generating row older than the recovery window is not safely
          // resumable. Mark it failed only after this invocation wins recovery.
          if (oldDraft && oldDraft.status === "generating") {
            await env.DB.prepare("UPDATE daily_holiday_drafts SET status = 'failed', last_error = ?, last_stage = COALESCE(last_stage, 'worker-interrupted') WHERE date = ? AND status = 'generating'")
              .bind("Фоновый Worker прервал генерацию; зависшая блокировка автоматически снята. Можно создать новый черновик.", stuckDate).run();
          }
          await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = 'manual_draft_status_message_id'").run();
          await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = ?").bind("manual_holiday:" + stuckDate).run();
          await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = 'manual_draft_mode'").run();
          await tg(env, "sendMessage", { chat_id: String(env.TELEGRAM_ADMIN_ID), text: "⚠️ Предыдущая генерация не завершилась и была остановлена. Зависшая блокировка снята — теперь можно создать новый черновик. Если старый Worker ещё завершает запрос, он проверит отмену перед отправкой.", reply_markup: dailyMenuMarkup() });
        }
      }
    }
  }

  if (requestedDate && queueValue === requestedDate) {
    const processingValue = "processing:" + requestedDate + ":" + Math.floor(Date.now() / 1000);
    const lock = await env.DB.prepare("UPDATE daily_holiday_state SET value = ? WHERE key = 'manual_draft_requested' AND value = ?").bind(processingValue, requestedDate).run();
    if (lock.meta && lock.meta.changes) {
      let result;
      const statusRow = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = 'manual_draft_status_message_id'").first();
      let statusMessageId = Number(statusRow && statusRow.value || 0);
      if (statusMessageId) {
        try { await tg(env, "deleteMessage", { chat_id: String(env.TELEGRAM_ADMIN_ID), message_id: statusMessageId }); } catch {}
      }
      const freshStatus = await tg(env, "sendMessage", {
        chat_id: String(env.TELEGRAM_ADMIN_ID),
        text: "🗓 «Праздник каждый день»\\n\\n⏳ Подготовка черновика на " + formatHolidayDate(requestedDate) + "\\n\\n🔄 Сейчас: запускаю календарную проверку.\\n\\nПубликация — только после твоего подтверждения."
      });
      statusMessageId = Number(freshStatus && freshStatus.message_id || 0);
      if (statusMessageId) await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES ('manual_draft_status_message_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(statusMessageId)).run();
      const progressText = {
        "calendar-start": { percent: 2, label: "⏳ Запрос принят, готовлю календарную проверку…" },
        "calendar-fetch": { percent: 4, label: "📅 Загружаю список праздников на выбранную дату…" },
        "calendar-candidates-loaded": { percent: 9, label: "📅 Список датных событий получен, сверяю дату…" },
        "calendar-confirm": { percent: 11, label: "🔎 Проверяю страницу календаря и подтверждение даты…" },
        "calendar-confirmed": { percent: 15, label: "✅ Дата календаря подтверждена…" },
        "sources-start": { percent: 16, label: "🔎 Начинаю проверку источников праздника…" },
        "source-probe-1": { percent: 19, label: "📚 Проверяю материал первого кандидата…" },
        "source-probe-done-1": { percent: 23, label: "📚 Первый источник обработан…" },
        "source-probe-2": { percent: 25, label: "📚 Проверяю следующий материал, если требуется…" },
        "source-probe-done-2": { percent: 29, label: "📚 Материалы сопоставлены…" },
        "source-probe-3": { percent: 31, label: "📚 Проверяю дополнительный источник…" },
        "source-probe-done-3": { percent: 34, label: "📚 Дополнительный источник обработан…" },
        "source-probe-4": { percent: 35, label: "📚 Последняя проверка кандидата…" },
        "source-probe-done-4": { percent: 38, label: "📚 Проверка кандидатов завершена…" },
        "sources-selected": { percent: 40, label: "🧾 Выбираю материал с достаточными фактами…" },
        "source-detail": { percent: 43, label: "🔍 Проверяю подробности и дополнительные подтверждения…" },
        "sources-complete": { percent: 47, label: "✅ Фактическая база подготовлена…" },
        "article-compose": { percent: 49, label: "✍️ Собираю редакционный текст из проверенных источников…" },
        "text-ai-attempt-1": { percent: 51, label: "✍️ Создаю первый вариант статьи…" },
        "text-ai-attempt-2": { percent: 58, label: "📝 Переписываю вариант после редакторской проверки…" },
        "text-ai-attempt-3": { percent: 65, label: "📝 Уточняю связность и фактическую точность…" },
        "text-ai-attempt-4": { percent: 72, label: "📝 Выполняю последнюю редакторскую попытку…" },
        "text-ai-result-1": { percent: 56, label: "🧩 Первый вариант получен, проверяю структуру…" },
        "text-ai-result-2": { percent: 63, label: "🧩 Проверяю исправленный вариант…" },
        "text-ai-result-3": { percent: 70, label: "🧩 Проверяю повторения и завершённость…" },
        "text-ai-result-4": { percent: 77, label: "🧩 Завершаю контроль текста…" },
        "text-ai-error": { percent: 78, label: "⚠️ Модель вернула ошибку; проверяю доступный резервный сценарий…" },
        "image-ai": { percent: 84, label: "🎨 Генерирую/подбираю иллюстрацию…" },
        "template-render": { percent: 91, label: "🖼 Собираю фирменную карточку (лимит ожидания 45 секунд)…" },
        "telegram-sendPhoto": { percent: 97, label: "📨 Передаю изображение и текст в Telegram…" },
        "telegram-sendMessage": { percent: 97, label: "📨 Передаю текстовый черновик в Telegram…" },
      };
      const updateStatus = async (message, percent = null) => {
        if (!statusMessageId) return false;
        const isProgress = Number.isFinite(percent);
        const value = isProgress ? Math.max(0, Math.min(100, percent)) : 100;
        const filled = Math.round(value / 10);
        const rendered = isProgress
          ? "🗓 «Праздник каждый день»\n\n" + "▓".repeat(filled) + "░".repeat(10-filled) + " " + value + "%\n\n🔄 Сейчас: " + message + "\n\nПубликация — только после твоего подтверждения."
          : message;
        try {
          await tg(env, "editMessageText", {
            chat_id: String(env.TELEGRAM_ADMIN_ID),
            message_id: statusMessageId,
            text: rendered
          });
          return true;
        } catch (error) {
          // Keep exactly one progress message. Never create replacement status
          // messages: a failed edit is logged and the next stage retries editing
          // the same original message.
          console.warn("Could not edit the single daily draft progress message:", error && error.message ? error.message : "unknown error");
          return false;
        }
      };
      try {
        const chosenRow = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = ?").bind("manual_holiday:" + requestedDate).first();
        let manualHoliday = null;
        try { manualHoliday = JSON.parse(String(chosenRow && chosenRow.value || "null")); } catch {}
        const modeRow = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = 'manual_draft_mode'").first();
        const draftMode = String(modeRow && modeRow.value || "image");
        result = await makeDraft(env, true, requestedDate, async stage => {
          const cancellation = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = ?").bind("manual_draft_cancel:" + processingValue).first();
          if (cancellation && cancellation.value === "1") throw new Error("Генерация отменена пользователем.");
          let step = progressText[stage] || { percent: 15, label: "⏳ Выполняю следующий этап…" };
      const renderWait = /^template-render-wait-(\d+)s$/.exec(stage);
      if (renderWait) step = { percent: 91, label: "⏳ Карточка собирается " + renderWait[1] + " сек.; итоговый размер 1280×720, исходный шаблон и синяя рамка сохраняются." };
      const polishWait = /^text-ai-polish-wait-(\d+)s$/.exec(stage);
      if (polishWait) step = { percent: 80, label: "⏳ Редакторская проверка выполняется " + polishWait[1] + " сек.; Cloudflare не сообщает внутренний процент." };
      const imageWait = /^image-ai-wait-(\d+)s$/.exec(stage);
      if (imageWait) step = { percent: 84, label: "⏳ FLUX создаёт авторскую иллюстрацию. " + imageWait[1] + " сек." };
      const waitMatch = /^text-ai-attempt-(\d+)-wait-(\d+)s$/.exec(stage);
      if (waitMatch) {
        const base = progressText["text-ai-attempt-" + waitMatch[1]];
        if (base) step = { percent: base.percent, label: "⏳ Запрос к Cloudflare AI выполняется " + waitMatch[2] + " сек.; сервис не передаёт внутренний процент готовности." };
      }

          await updateStatus(step.label, step.percent);
        }, manualHoliday, draftMode);
        const message = result && result.ok
          ? "✅ Черновик готов и отправлен выше. Проверь публикацию — в канал она попадёт только после нажатия «Опубликовать»."
          : result && result.stage === "already-processed"
            ? "ℹ️ Черновик на выбранную дату уже обработан. Повторная отправка не выполнялась."
            : "⚠️ Не удалось подготовить черновик" + (result && result.stage ? " на этапе «" + result.stage + "»" : "") + ": " + String(result && result.error || "неизвестная ошибка").slice(0, 900) + "\nВ канал ничего не публиковалось.";
        await updateStatus(message);
      } catch (error) {
        const detail = String(error && error.message ? error.message : "unknown error").slice(0, 180);
        console.error("Manual daily draft job failed:", detail);
        const message = "⚠️ Фоновая подготовка черновика завершилась ошибкой: " + detail + "\nВ канал ничего не публиковалось.";
        await updateStatus(message);
      } finally {
        await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = 'manual_draft_requested' AND value = ?").bind(processingValue).run();
        await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = ?").bind("manual_draft_cancel:" + processingValue).run();
        await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = 'manual_draft_status_message_id'").run();
        await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = ?").bind("manual_holiday:" + requestedDate).run();
        await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = 'manual_draft_mode'").run();
      }
    }
  }

  // Handle the manual holiday draft first. A slow unrelated social-photo job
  // must never hold its progress message at 5% or starve the requested date.
  try { await processQueuedSocialPhotos(env); }
  catch (error) { console.error("Queued social photo processing failed:", error && error.message ? error.message : "unknown error"); }

  // Publish approved future-dated drafts at 06:00 Moscow time.
  const nowSeconds = Math.floor(Date.now() / 1000);
  const due = await env.DB.prepare("SELECT date, chat_id, message_id FROM daily_holiday_drafts WHERE status = 'scheduled' AND scheduled_publish_at IS NOT NULL AND scheduled_publish_at <= ? ORDER BY scheduled_publish_at LIMIT 20").bind(nowSeconds).all();
  for (const draft of (due.results || [])) {
    const lock = await env.DB.prepare("UPDATE daily_holiday_drafts SET status = 'publishing' WHERE date = ? AND status = 'scheduled' AND scheduled_publish_at <= ?").bind(draft.date, nowSeconds).run();
    if (!lock.meta || !lock.meta.changes) continue;
    try {
      await tg(env, "copyMessage", { chat_id: CHANNEL, from_chat_id: String(draft.chat_id), message_id: draft.message_id });
      const fullTextRow = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = ?").bind("full_text_message:" + draft.date).first();
      const fullTextMessageId = Number(fullTextRow && fullTextRow.value || 0);
      if (fullTextMessageId && fullTextMessageId !== Number(draft.message_id)) {
        await tg(env, "copyMessage", { chat_id: CHANNEL, from_chat_id: String(draft.chat_id), message_id: fullTextMessageId });
      }
      await env.DB.prepare("UPDATE daily_holiday_drafts SET status = 'published', published_at = ?, scheduled_publish_at = NULL WHERE date = ? AND status = 'publishing'").bind(nowSeconds, draft.date).run();
      const publishedTime = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(nowSeconds * 1000));
      await tg(env, "sendMessage", { chat_id: String(env.TELEGRAM_ADMIN_ID), text: "📣 Готово! Одобренный пост на " + formatHolidayDate(draft.date) + " опубликован в канале в " + publishedTime + " по Москве." });
    } catch (error) {
      await env.DB.prepare("UPDATE daily_holiday_drafts SET status = 'scheduled' WHERE date = ? AND status = 'publishing'").bind(draft.date).run();
      console.error("Scheduled daily holiday publish failed:", error && error.message ? error.message : "unknown error");
      try { await tg(env, "sendMessage", { chat_id: String(env.TELEGRAM_ADMIN_ID), text: "⚠️ Не удалось опубликовать одобренный пост на " + formatHolidayDate(draft.date) + ". Он остался в очереди, бот повторит попытку автоматически." }); } catch {}
    }
  }

  const moscowTime = moscowTimeParts();
  const automaticRunDate = localDate();
  const automaticDate = shiftDate(automaticRunDate, 1);
  if (moscowTime.hour === String(DAILY_DRAFT_HOUR).padStart(2, "0") && moscowTime.minute === "00") {
    // Cron runs every minute; atomically claim this Moscow calendar day so
    // concurrent invocations cannot start duplicate automatic drafts.
    const autoClaim = await env.DB.prepare("INSERT INTO daily_holiday_state (key, value) VALUES ('automatic_draft_last_run_date', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE daily_holiday_state.value <> excluded.value")
      .bind(automaticRunDate).run();
    if (!autoClaim.meta || !autoClaim.meta.changes) return;
    let automaticStatusId = 0;
    try {
      const status = await tg(env, "sendMessage", {
        chat_id: String(env.TELEGRAM_ADMIN_ID),
        text: "⚙️ Бот работает · автоматическая подготовка «Праздник каждый день»\n\n▱▱▱▱▱▱▱▱▱▱ 2%\n⏳ Запрос принят, готовлю календарную проверку…"
      });
      automaticStatusId = Number(status && status.message_id || 0);
    } catch {}
    const automaticProgress = async (stage) => {
      if (!automaticStatusId) return;
      const steps = {
        calendar: [3, "📅 Проверяю календарь…"],
        "calendar-start": [2, "⏳ Запрос принят…"],
        "calendar-fetch": [4, "📅 Загружаю список праздников…"],
        "calendar-candidates-loaded": [9, "📅 Сверяю дату…"],
        "calendar-confirm": [11, "🔎 Подтверждаю дату календаря…"],
        "calendar-confirmed": [15, "✅ Дата подтверждена…"],
        "sources-start": [16, "🔎 Проверяю источники…"],
        "source-probe-1": [19, "📚 Проверяю источник 1…"], "source-probe-done-1": [23, "📚 Источник 1 обработан…"],
        "source-probe-2": [25, "📚 Проверяю источник 2…"], "source-probe-done-2": [29, "📚 Источник 2 обработан…"],
        "source-probe-3": [31, "📚 Проверяю источник 3…"], "source-probe-done-3": [34, "📚 Источник 3 обработан…"],
        "source-probe-4": [35, "📚 Проверяю источник 4…"], "source-probe-done-4": [38, "📚 Источник 4 обработан…"],
        "sources-selected": [40, "🧾 Выбираю подтверждённый материал…"], "source-detail": [43, "🔍 Дополняю и проверяю факты…"], "sources-complete": [47, "✅ Факты собраны…"],
        "article-compose": [49, "✍️ Собираю редакционный текст из проверенных источников…"],
        sources: [18, "🔎 Собираю факты из источников…"],
        "text-ai": [32, "✍️ Пишу и проверяю статью…"],
        "text-ai-attempt-1": [51, "✍️ Формирую первый вариант статьи…"],
        "text-ai-attempt-2": [58, "📝 Проверяю связность и повторы…"],
        "text-ai-attempt-3": [65, "📝 Уточняю структуру статьи…"],
        "text-ai-attempt-4": [72, "📝 Выполняю последнюю проверку текста…"],
        "text-ai-result-1": [56, "🧩 Проверяю первый вариант…"], "text-ai-result-2": [63, "🧩 Проверяю редактуру…"], "text-ai-result-3": [70, "🧩 Проверяю повторы…"], "text-ai-result-4": [77, "🧩 Завершаю контроль текста…"], "text-ai-error": [78, "⚠️ Ошибка AI, проверяю резервный путь…"],
        "image-ai": [84, "🎨 Создаю иллюстрацию…"],
        "template-render": [91, "🖼 Собираю фирменную карточку (лимит ожидания 45 секунд)…"],
        "telegram-sendPhoto": [92, "📨 Отправляю черновик…"]
      };
      let step = steps[stage] || [15, "⏳ Выполняю задачу…"];
      const renderWait = /^template-render-wait-(\d+)s$/.exec(stage);
      if (renderWait) step = [91, "⏳ Карточка собирается " + renderWait[1] + " сек.; размер вывода ограничен 1280×720."];
      const polishWait = /^text-ai-polish-wait-(\d+)s$/.exec(stage);
      if (polishWait) step = [80, "⏳ Редакторская проверка выполняется " + polishWait[1] + " сек.; Cloudflare не сообщает внутренний процент."];
      const imageWait = /^image-ai-wait-(\d+)s$/.exec(stage);
      if (imageWait) step = [84, "⏳ Подбор/генерация иллюстрации выполняется " + imageWait[1] + " сек.; точный внутренний процент недоступен."];
      const waitMatch = /^text-ai-attempt-(\d+)-wait-(\d+)s$/.exec(stage);
      if (waitMatch) { const base = steps["text-ai-attempt-" + waitMatch[1]]; if (base) step = [base[0], "⏳ Запрос к Cloudflare AI выполняется " + waitMatch[2] + " сек.; точный внутренний процент не предоставляется."]; }
      const filled = Math.round(step[0] / 10);
      try {
        await tg(env, "editMessageText", {
          chat_id: String(env.TELEGRAM_ADMIN_ID),
          message_id: automaticStatusId,
          text: "🗓 «Праздник каждый день»\n\n" + "▓".repeat(filled) + "░".repeat(10-filled) + " " + step[0] + "%\n\n🔄 Сейчас: " + step[1] + "\n\nПубликация — только после твоего подтверждения."
        });
      } catch {}
    };
    const automaticDraft = await makeDraft(env, false, automaticDate, automaticProgress);
    if (automaticStatusId) {
      try {
        await tg(env, "editMessageText", {
          chat_id: String(env.TELEGRAM_ADMIN_ID),
          message_id: automaticStatusId,
          text: automaticDraft.ok
            ? "✅ Автоматический черновик готов и отправлен выше. В канал он попадёт только после твоего подтверждения."
            : automaticDraft.stage === "already-processed"
              ? "ℹ️ На эту дату уже есть черновик или публикация. Повторный экземпляр не создавался."
              : automaticDraft.stage === "cooldown"
                ? "ℹ️ Автоматическая попытка пропущена: недавно уже выполнялась подготовка. Дубликат не создавался."
                : "⚠️ Автоматическая подготовка завершилась с ошибкой. Подробности отправлены отдельным сообщением ниже."
        });
      } catch {}
    }
    if (!automaticDraft.ok && !["already-processed", "cooldown"].includes(automaticDraft.stage)) {
      const detail = String(automaticDraft.error || "Неизвестная ошибка").slice(0, 220);
      try {
        await tg(env, "sendMessage", {
          chat_id: String(env.TELEGRAM_ADMIN_ID),
          text: "⚠️ Не удалось автоматически подготовить черновик «Праздник каждый день» на завтра.\nЭтап: " + String(automaticDraft.stage || "unknown") + "\nПричина: " + detail + "\nВ канал ничего не публиковалось."
        });
      } catch (notifyError) {
        console.error("Could not notify admin about automatic daily draft failure:", notifyError && notifyError.message ? notifyError.message : "unknown error");
      }
    }
  }
}

export async function consumeDailyTemplateExport(env, token) {
  const security = {
    "Cache-Control": "no-store, private, max-age=0",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  };
  if (!env || !env.DB || !/^[a-f0-9]{64}$/.test(String(token || ""))) {
    return new Response("Ссылка недействительна.", { status: 404, headers: security });
  }
  try {
    await tables(env);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
    const key = "template_export:" + hash;
    const row = await env.DB.prepare("SELECT value FROM daily_holiday_state WHERE key = ?").bind(key).first();
    const now = Math.floor(Date.now() / 1000);
    if (!row || Number(row.value) < now) {
      await env.DB.prepare("DELETE FROM daily_holiday_state WHERE key = ?").bind(key).run();
      return new Response("Ссылка истекла или уже использована.", { status: 410, headers: security });
    }
    // Keep the short-lived token valid for repeated GET requests.
    // Link previews, security scanners and the actual download may all fetch it.
    // The token still expires after 10 minutes; do not delete it on first access.
    const asset = await env.DB.prepare("SELECT mime_type, file_name, content_base64 FROM daily_holiday_assets WHERE key = 'template'").first();
    if (!asset || !asset.content_base64) {
      return new Response("Шаблон не найден.", { status: 404, headers: security });
    }
    const binary = atob(asset.content_base64);
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    const mime = ["image/jpeg", "image/png"].includes(asset.mime_type) ? asset.mime_type : "application/octet-stream";
    return new Response(bytes, {
      status: 200,
      headers: {
        ...security,
        "Content-Type": mime,
        "Content-Length": String(bytes.byteLength),
        "Content-Disposition": 'inline; filename="winter-template"'
      }
    });
  } catch (error) {
    console.error("Daily template export failed:", error && error.message ? error.message : "unknown error");
    return new Response("Не удалось передать шаблон.", { status: 500, headers: security });
  }
}