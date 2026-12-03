import { adminPage } from "./admin-page.js";
import { runDailyHolidayCron, handleDailyWebhook, consumeDailyTemplateExport } from "./daily-holidays.js";
import { buildPushPayload } from "@block65/webcrypto-web-push";

// Combined appeals and news administration.
const SITE_ORIGIN = "https://s1sch9.github.io";
const MAX_BODY = 8192;
const MAX_WEBHOOK_BODY = 256 * 1024;
const MAX_UPLOAD_BODY = 22 * 1024 * 1024;
const MAX_MESSAGE = 1500;

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...securityHeaders(), "content-type": "application/json; charset=utf-8", ...headers }
  });
}
function securityHeaders() {
  return {
    "Strict-Transport-Security": "max-age=31536000",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "X-Permitted-Cross-Domain-Policies": "none",
    "Cache-Control": "no-store"
  };
}
async function readRequestBytes(request, maxBytes = MAX_BODY) {
  const declaredLength = Number(request.headers.get("Content-Length") || 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new Error("body-too-large");
  }
  if (!request.body) throw new Error("empty-body");
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("body-too-large");
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
async function readJsonBody(request, maxBytes = MAX_BODY) {
  const bytes = await readRequestBytes(request, maxBytes);
  const body = JSON.parse(new TextDecoder().decode(bytes));
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("invalid-json-object");
  }
  return body;
}
function cors(origin) {
  if (origin !== SITE_ORIGIN) return {};
  return {
    "Access-Control-Allow-Origin": SITE_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin"
  };
}
function cleanText(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}
function containsProfanity(value) {
  const text = String(value || "").normalize("NFKC").toLocaleLowerCase("ru").replace(/ё/g, "е");
  // Проверяем отдельные корни, допуская точки, пробелы и другие разделители между буквами.
  const patterns = [
    /х[\p{P}\p{S}\s\p{Cf}]*у[\p{P}\p{S}\s\p{Cf}]*[йяеюию]/iu,
    /п[\p{P}\p{S}\s\p{Cf}]*и[\p{P}\p{S}\s\p{Cf}]*з[\p{P}\p{S}\s\p{Cf}]*д/iu,
    /е[\p{P}\p{S}\s\p{Cf}]*б[\p{P}\p{S}\s\p{Cf}]*(?:а|о|у|л|н|с|т|и|я)/iu,
    /б[\p{P}\p{S}\s\p{Cf}]*л[\p{P}\p{S}\s\p{Cf}]*я[\p{P}\p{S}\s\p{Cf}]*д/iu,
    /б[\p{P}\p{S}\s\p{Cf}]*л[\p{P}\p{S}\s\p{Cf}]*я/iu,
    /с[\p{P}\p{S}\s\p{Cf}]*у[\p{P}\p{S}\s\p{Cf}]*к[\p{P}\p{S}\s\p{Cf}]*а/iu,
    /м[\p{P}\p{S}\s\p{Cf}]*у[\p{P}\p{S}\s\p{Cf}]*д[\p{P}\p{S}\s\p{Cf}]*а[\p{P}\p{S}\s\p{Cf}]*к/iu,
    /г[\p{P}\p{S}\s\p{Cf}]*а[\p{P}\p{S}\s\p{Cf}]*н[\p{P}\p{S}\s\p{Cf}]*д[\p{P}\p{S}\s\p{Cf}]*о[\p{P}\p{S}\s\p{Cf}]*н/iu,
    /з[\p{P}\p{S}\s\p{Cf}]*а[\p{P}\p{S}\s\p{Cf}]*л[\p{P}\p{S}\s\p{Cf}]*у[\p{P}\p{S}\s\p{Cf}]*п/iu,
    /д[\p{P}\p{S}\s\p{Cf}]*о[\p{P}\p{S}\s\p{Cf}]*л[\p{P}\p{S}\s\p{Cf}]*б[\p{P}\p{S}\s\p{Cf}]*о/iu,
    /f[\p{P}\p{S}\s\p{Cf}]*u[\p{P}\p{S}\s\p{Cf}]*c[\p{P}\p{S}\s\p{Cf}]*k/iu,
    /s[\p{P}\p{S}\s\p{Cf}]*h[\p{P}\p{S}\s\p{Cf}]*i[\p{P}\p{S}\s\p{Cf}]*t/iu,
    /b[\p{P}\p{S}\s\p{Cf}]*i[\p{P}\p{S}\s\p{Cf}]*t[\p{P}\p{S}\s\p{Cf}]*c[\p{P}\p{S}\s\p{Cf}]*h/iu
  ];
  return patterns.some(pattern => pattern.test(text));
}
async function sha256(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, "0")).join("");
}
function constantTimeEqual(a, b) {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}
function authorized(request, env) {
  const expected = env.ADMIN_TOKEN || "";
  const got = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  return expected.length >= 32 && got.length > 0 && constantTimeEqual(got, expected);
}
async function verifyTurnstile(token, request, env) {
  if (!env.TURNSTILE_SECRET) return { ok: false, reason: "missing-secret" };
  if (!token) return { ok: false, reason: "missing-token" };
  const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      secret: env.TURNSTILE_SECRET,
      response: token
    })
  });
  const raw = await response.text();
  let result = null;
  try { result = JSON.parse(raw); } catch {}
  // Siteverify normally returns JSON even for rejected tokens. Preserve its
  // safe error codes so configuration problems can be diagnosed accurately.
  if (result && Array.isArray(result["error-codes"]) && result["error-codes"].length) {
    return { ok: false, reason: result["error-codes"].join(",") };
  }
  if (!response.ok) {
    return { ok: false, reason: "siteverify-http-" + response.status };
  }
  if (!result || typeof result.success !== "boolean") {
    return { ok: false, reason: "invalid-siteverify-response" };
  }
  if (!result.success) return { ok: false, reason: "verification-failed" };
  if (result.hostname !== "s1sch9.github.io") {
    return { ok: false, reason: "hostname-mismatch" };
  }
  return { ok: true };
}
async function ensureAppealSecurity(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS appeal_ip_blocks (
    ip_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, note TEXT NOT NULL DEFAULT ''
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS appeal_sender_keys (
    appeal_id INTEGER PRIMARY KEY, ip_hash TEXT NOT NULL
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS appeal_security_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ip_hash TEXT NOT NULL, event TEXT NOT NULL, created_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_appeal_security_events_time ON appeal_security_events(created_at)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_appeal_security_events_ip ON appeal_security_events(ip_hash, created_at)").run();
}
async function clientIpHash(request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  return sha256("s1sch9-appeals-rate:" + ip);
}
async function isIpBlocked(env, hash) {
  await ensureAppealSecurity(env);
  return !!(await env.DB.prepare("SELECT ip_hash FROM appeal_ip_blocks WHERE ip_hash = ?").bind(hash).first());
}
async function logSecurityEvent(env, hash, event) {
  await ensureAppealSecurity(env);
  await env.DB.prepare("INSERT INTO appeal_security_events (ip_hash, event, created_at) VALUES (?, ?, ?)")
    .bind(hash, event, Math.floor(Date.now() / 1000)).run();
}
async function rateAllowed(env, key, maxAttempts = 10) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS appeal_rate_limits (
      ip_hash TEXT PRIMARY KEY, window_start INTEGER NOT NULL, attempts INTEGER NOT NULL
    )
  `).run();
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(`
    INSERT INTO appeal_rate_limits (ip_hash, window_start, attempts) VALUES (?, ?, 1)
    ON CONFLICT(ip_hash) DO UPDATE SET
      attempts = CASE WHEN window_start <= ? THEN 1 ELSE attempts + 1 END,
      window_start = CASE WHEN window_start <= ? THEN ? ELSE window_start END
    RETURNING attempts
  `).bind(key, now, now - 3600, now - 3600, now).first();
  return { allowed: !!row && row.attempts <= maxAttempts, attempts: row?.attempts || 0 };
}
async function ensureSiteSettings(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS site_settings (
    key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL
  )`).run();
}
async function ensureEvents(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    event_date TEXT NOT NULL, event_time TEXT NOT NULL DEFAULT '',
    location TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT 'Мероприятие',
    registration_url TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'draft',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`).run();
}
let newsSocialSchemaPromise=null;
async function ensureNewsSocial(env) {
  if(newsSocialSchemaPromise)return newsSocialSchemaPromise;
  newsSocialSchemaPromise=(async()=>{
    await ensureTelegramNews(env);
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS news_likes (news_id TEXT NOT NULL, visitor_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (news_id, visitor_hash))`).run();
    await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_news_likes_news ON news_likes(news_id)").run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS news_comments (id TEXT PRIMARY KEY, news_id TEXT NOT NULL, author TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'published', visitor_hash TEXT NOT NULL, created_at TEXT NOT NULL)`).run();
    for (const sql of [
      "ALTER TABLE news_comments ADD COLUMN profanity_flag INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE news_comments ADD COLUMN parent_id TEXT"
    ]) { try { await env.DB.prepare(sql).run(); } catch {} }
    await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_news_comments_news ON news_comments(news_id, status, created_at)").run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS news_comment_likes (comment_id TEXT NOT NULL, visitor_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (comment_id, visitor_hash))`).run();
    await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_news_comment_likes_comment ON news_comment_likes(comment_id)").run();
  })();
  try{await newsSocialSchemaPromise;}catch(error){newsSocialSchemaPromise=null;throw error;}
}
function parseTelegramNewsMedia(raw) {
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw || "[]") : raw;
    return Array.isArray(parsed) ? parsed.filter(item => item && typeof item === "object" && !Array.isArray(item)) : [];
  } catch {
    // Повреждённые вложения одной публикации не должны скрывать всю новостную ленту.
    return [];
  }
}
async function ensureTelegramNews(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_news (
    id TEXT PRIMARY KEY, date TEXT NOT NULL, text TEXT NOT NULL, media TEXT NOT NULL DEFAULT '[]'
  )`).run();
  // Additive migrations preserve every existing publication and media reference.
  for (const sql of [
    "ALTER TABLE telegram_news ADD COLUMN title TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE telegram_news ADD COLUMN description TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE telegram_news ADD COLUMN publish_at TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE telegram_news ADD COLUMN status TEXT NOT NULL DEFAULT 'published'"
  ]) {
    try { await env.DB.prepare(sql).run(); } catch {}
  }
}
async function telegramApi(env, method, payload) {
  const response = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/" + method, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload || {})
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error("Telegram API error");
  return result.result;
}
async function telegramReply(env, chatId, text, replyMarkup) {
  return telegramApi(env, "sendMessage", {
    chat_id: chatId,
    text,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {})
  });
}

async function ensurePushTables(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    subscription_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS push_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`).run();
}
async function sendPushNotifications(env, data) {
  try {
    await ensurePushTables(env);
    const setting = await env.DB.prepare("SELECT value FROM push_settings WHERE key = 'public_key'").first();
    if (!setting?.value || !env.VAPID_PRIVATE_KEY) return { sent: 0, skipped: true };
    const rows = await env.DB.prepare("SELECT endpoint, subscription_json FROM push_subscriptions").all();
    const vapid = {
      subject: "https://s1sch9.github.io",
      publicKey: setting.value,
      privateKey: env.VAPID_PRIVATE_KEY
    };
    let sent = 0;
    await Promise.all((rows.results || []).map(async row => {
      try {
        const subscription = JSON.parse(row.subscription_json);
        const payload = await buildPushPayload({
          data,
          options: { ttl: 3600, urgency: "high", topic: "new-appeal" }
        }, subscription, vapid);
        const response = await fetch(row.endpoint, payload);
        if (response.status === 404 || response.status === 410) {
          await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").bind(row.endpoint).run();
        } else if (response.ok) {
          sent++;
        } else {
          console.error("Push delivery returned status", response.status);
        }
      } catch (error) {
        console.error("Push delivery failed");
      }
    }));
    return { sent, skipped: false };
  } catch (error) {
    console.error("Push notification processing failed");
    return { sent: 0, failed: true };
  }
}
async function ensureTelegramAppeals(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_appeal_sessions (
    chat_id TEXT PRIMARY KEY,
    awaiting INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    rules_accepted INTEGER NOT NULL DEFAULT 0
  )`).run();
  // Existing bot users must also confirm the current rules once.
  try { await env.DB.prepare("ALTER TABLE telegram_appeal_sessions ADD COLUMN rules_accepted INTEGER NOT NULL DEFAULT 0").run(); } catch {}
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_appeal_updates (
    update_id INTEGER PRIMARY KEY,
    created_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_appeal_sender_keys (
    appeal_id INTEGER PRIMARY KEY, chat_id TEXT NOT NULL
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_appeal_blocks (
    chat_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, note TEXT NOT NULL DEFAULT ''
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS telegram_appeal_rate_limits (
    chat_id TEXT PRIMARY KEY, window_start INTEGER NOT NULL, attempts INTEGER NOT NULL
  )`).run();
}
async function clearTelegramCommands(env) {
  // Убираем старое меню slash-команд: бот работает через понятные кнопки.
  await telegramApi(env, "deleteMyCommands", {});
}
async function telegramWebhook(request, env) {
  if (!env.TELEGRAM_WEBHOOK_SECRET ||
      !constantTimeEqual(request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "", env.TELEGRAM_WEBHOOK_SECRET)) {
    return json({ error: "Unauthorized" }, 401);
  }
  if (!env.TELEGRAM_BOT_TOKEN) return json({ error: "Bot is not configured" }, 503);
  const update = await readJsonBody(request, MAX_WEBHOOK_BODY);
  const callback = update && update.callback_query;
  const msg = update && update.message;
  const chat = callback?.message?.chat || msg?.chat;
  if (!chat || chat.type !== "private") return json({ ok: true });
  const chatId = String(chat.id);
  const text = cleanText(msg?.text, 64);
  const rulesButton = { text: "📖 Положение", web_app: { url: "https://s1sch9.github.io/appeal-app.html?v=rules-only-4" } };
  const keyboard = {
    keyboard: [[{ text: "✍️ Написать обращение" }, rulesButton]],
    resize_keyboard: true,
    is_persistent: true
  };
  const cancelKeyboard = {
    keyboard: [[{ text: "↩️ Отменить отправку" }]],
    resize_keyboard: true,
    is_persistent: true
  };
  const rulesText = `💙 ЗДЕСЬ ВАЖЕН КАЖДЫЙ

О СОВЕТЕ ПЕРВЫХ И ПРАВИЛА ПОЛЬЗОВАНИЯ

1. ЗАЧЕМ НУЖЕН СОВЕТ
Совет Первых школы № 9 — это пространство для школьных инициатив, идей и совместных дел. Его смысл — помогать делать школьную жизнь интереснее, добрее и насыщеннее, поддерживать предложения учеников и давать возможность каждому быть услышанным. Для этого не обязательно состоять в Совете: предложить идею, задать вопрос или поделиться мнением может любой ученик.

2. ЧТО ЕСТЬ НА САЙТЕ И В БОТЕ
На сайте собраны новости, события, проекты, полезные ссылки и материалы о деятельности Совета. Здесь же можно отправить обращение. Telegram-бот помогает сделать это прямо в мессенджере. Новости и важные обновления публикуются в официальных информационных каналах Совета. На сайте также есть интерактивная игра — отдельная часть проекта, не требующая регистрации.

3. О ЧЁМ МОЖНО НАПИСАТЬ
Предложить мероприятие или школьный проект, поделиться идеей по улучшению школьной жизни, задать вопрос, оставить конструктивное замечание, рассказать о полезной инициативе или интересном школьном событии. Пожалуйста, формулируйте обращение понятно и по существу.

4. УВАЖЕНИЕ И НЕДОПУСТИМЫЕ СООБЩЕНИЯ
Общайтесь уважительно. Нельзя отправлять оскорбления, угрозы, травлю, нецензурные сообщения, спам, рекламу, заведомо ложные сведения и материалы, не относящиеся к работе Совета и школьной жизни. Не используйте обращения для давления на других людей или распространения конфликтов.

5. КАК РАССМАТРИВАЮТСЯ ОБРАЩЕНИЯ
Поступившие сообщения читаются и рассматриваются Советом. Идеи могут обсуждаться, уточняться и оцениваться с учётом реальных возможностей, безопасности и необходимых согласований. Если предложение окажется подходящим, Совет постарается помочь ему воплотиться. На рассмотрение может потребоваться время; отправка обращения не означает, что его обязательно получится реализовать.

6. КОНФИДЕНЦИАЛЬНОСТЬ И ЛИЧНЫЕ ДАННЫЕ
На сайте не требуется указывать имя, номер телефона или другие контактные данные. Для защиты от спама сайт использует технический обезличенный идентификатор подключения; он не является именем или номером телефона. В Telegram-боте для обработки обращений и защиты от злоупотреблений используется технический Telegram ID аккаунта. Эти технические идентификаторы не публикуются на сайте. Не указывайте в сообщении свои личные данные и данные других людей, если в этом нет необходимости.

7. ПУБЛИКАЦИЯ ПРЕДЛОЖЕНИЙ
Обращения не появляются на сайте автоматически. Если идея окажется полезной для школьного сообщества, Совет может отдельно рассказать о ней или использовать её как основу для инициативы. При подготовке публичного материала личные сведения и данные, позволяющие определить автора, не раскрываются.

8. ОГРАНИЧЕНИЯ И БЛОКИРОВКА
При нарушении правил Совет может ограничить возможность отправлять обращения. В Telegram ограничение применяется к аккаунту, а на сайте — к техническому идентификатору подключения. Поэтому блокировка на сайте иногда может затронуть и других пользователей той же сети. Если вы считаете, что ограничение применено ошибочно, свяжитесь с Советом через доступные официальные каналы.

9. РЕГИСТРАЦИЯ И ИГРА
Для просмотра сайта регистрация не нужна. Результаты игры сохраняются в браузере на том устройстве, где вы играете, и не привязываются к имени или профилю. При очистке данных браузера или переходе на другое устройство сохранённый результат может потеряться.

Совет начинается с инициативы. Не бойся предложить, спросить или поделиться тем, что действительно важно. Даже небольшая идея может стать началом хорошего общего дела. Мы хотим, чтобы каждый ученик знал: его голос имеет значение. Важен каждый! 💙`;
  await ensureTelegramAppeals(env);
  const telegramBlock = await env.DB.prepare("SELECT chat_id FROM telegram_appeal_blocks WHERE chat_id = ?").bind(chatId).first();
  if (telegramBlock) {
    await telegramReply(env, chatId, "⛔ Доступ к отправке обращений в Telegram-боте заблокирован из-за нарушения правил пользования ботом Совета. Если вы считаете, что блокировка произошла по ошибке, обратитесь к Совету.");
    return json({ ok: true });
  }
  if (Number.isSafeInteger(update.update_id)) {
    const seen = await env.DB.prepare("INSERT OR IGNORE INTO telegram_appeal_updates (update_id, created_at) VALUES (?, ?)")
      .bind(update.update_id, Math.floor(Date.now() / 1000)).run();
    if (!seen.meta.changes) return json({ ok: true });
  }
  if (callback) {
    try { await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id }); } catch {}
    return json({ ok: true });
  }
  if (!msg) return json({ ok: true });
  const command = text.split(/\\s/)[0].toLowerCase();
  if (command === "/start") {
    await env.DB.prepare("INSERT INTO telegram_appeal_sessions (chat_id, awaiting, updated_at) VALUES (?, 0, ?) ON CONFLICT(chat_id) DO UPDATE SET awaiting=0, updated_at=excluded.updated_at")
      .bind(chatId, Math.floor(Date.now() / 1000)).run();
    // Согласие с правилами сохраняется между запусками бота и новыми обращениями.
    await telegramReply(env, chatId,
      "💙 Добро пожаловать!\n\nЭто бот обратной связи Совета Первых школы № 9. Здесь можно поделиться идеей, предложением или задать вопрос.\n\nНажмите «Написать обращение», чтобы начать. Сначала бот предложит ознакомиться с правилами, а после подтверждения вы сможете написать обращение прямо здесь, в чате. 💙",
      keyboard);
    return json({ ok: true });
  }
  if (command === "/cancel" || text === "Отмена" || text === "↩️ Отменить отправку") {
    await env.DB.prepare("INSERT INTO telegram_appeal_sessions (chat_id, awaiting, updated_at) VALUES (?, 0, ?) ON CONFLICT(chat_id) DO UPDATE SET awaiting=0, updated_at=excluded.updated_at")
      .bind(chatId, Math.floor(Date.now() / 1000)).run();
    await telegramReply(env, chatId, "↩️ Отправка отменена.\n\nЕсли появится идея или вопрос — мы всегда на связи! 💙", keyboard);
    return json({ ok: true });
  }
  if (text === "📖 Положение") {
    await telegramReply(env, chatId, "📖 Положение и правила пользования доступны по кнопке ниже.", {
      inline_keyboard: [[{ text: "Открыть положение", web_app: { url: "https://s1sch9.github.io/appeal-app.html?v=rules-only-4" } }]]
    });
    return json({ ok: true });
  }
  if (command === "/new" || text === "✍️ Написать обращение") {
    const previous = await env.DB.prepare("SELECT rules_accepted FROM telegram_appeal_sessions WHERE chat_id = ?").bind(chatId).first();
    const accepted = Number(previous?.rules_accepted) === 1;
    await env.DB.prepare("INSERT INTO telegram_appeal_sessions (chat_id, awaiting, updated_at, rules_accepted) VALUES (?, ?, ?, ?) ON CONFLICT(chat_id) DO UPDATE SET awaiting=excluded.awaiting, updated_at=excluded.updated_at")
      .bind(chatId, accepted ? 1 : 0, Math.floor(Date.now() / 1000), accepted ? 1 : 0).run();
    if (accepted) {
      await telegramReply(env, chatId,
        "💙 Напишите своё обращение следующим сообщением прямо здесь. Максимальная длина — 1500 символов. Если передумали, нажмите «Отменить отправку».",
        cancelKeyboard);
    } else {
      await telegramReply(env, chatId,
        "📖 Перед отправкой обращения, пожалуйста, прочитайте правила пользования.\n\nНажмите кнопку ниже. В приложении будут только правила и подтверждение согласия. После этого вы сможете написать своё обращение следующим сообщением в этом чате.",
        { inline_keyboard: [[{ text: "📖 Прочитать правила", web_app: { url: "https://s1sch9.github.io/appeal-app.html?v=rules-only-3" } }]] });
    }
    return json({ ok: true });
  }
  const session = await env.DB.prepare("SELECT awaiting, rules_accepted FROM telegram_appeal_sessions WHERE chat_id = ?").bind(chatId).first();
  if (!session || !session.awaiting) {
    await telegramReply(env, chatId, "💬 Чтобы начать новое обращение, нажмите «Написать обращение» внизу чата. Сначала откроются правила пользования.", keyboard);
    return json({ ok: true });
  }
  if (!session.rules_accepted) {
    await env.DB.prepare("UPDATE telegram_appeal_sessions SET awaiting=0 WHERE chat_id=?").bind(chatId).run();
    await telegramReply(env, chatId, "Сначала ознакомьтесь с правилами пользования и подтвердите согласие.", keyboard);
    await telegramReply(env, chatId, rulesText,
      { inline_keyboard: [[{ text: "✓ Я ознакомился(ась) и согласен(на)", callback_data: "appeal_rules_accept" }]] });
    return json({ ok: true });
  }
  const rawMessage = typeof (msg.text || msg.caption) === "string" ? (msg.text || msg.caption).trim() : "";
  if (rawMessage.length > MAX_MESSAGE) {
    await telegramReply(env, chatId, "📝 Получилось слишком длинное сообщение.\n\nМаксимальный объём — 1500 символов. Немного сократите текст и отправьте его ещё раз, пожалуйста.", cancelKeyboard);
    return json({ ok: true });
  }
  const message = cleanText(rawMessage, MAX_MESSAGE);
  if (message.length < 5) {
    await telegramReply(env, chatId, "💙 Кажется, сообщение получилось слишком коротким.\n\nДобавьте немного подробностей — нужно хотя бы 5 символов. Если передумали, нажмите «Отменить отправку».", cancelKeyboard);
    return json({ ok: true });
  }
  const rateNow = Math.floor(Date.now() / 1000);
  const rateRow = await env.DB.prepare(`
    INSERT INTO telegram_appeal_rate_limits (chat_id, window_start, attempts) VALUES (?, ?, 1)
    ON CONFLICT(chat_id) DO UPDATE SET
      attempts = CASE WHEN window_start <= ? THEN 1 ELSE attempts + 1 END,
      window_start = CASE WHEN window_start <= ? THEN ? ELSE window_start END
    RETURNING attempts
  `).bind(chatId, rateNow, rateNow - 3600, rateNow - 3600, rateNow).first();
  if (!rateRow || rateRow.attempts > 10) {
    await telegramReply(env, chatId, "🛡 В целях безопасности с одного аккаунта можно отправить не более 10 обращений в час. Пожалуйста, попробуйте позже.", keyboard);
    return json({ ok: true });
  }
  const flaggedForReview = containsProfanity(message);
  const appealStatus = flaggedForReview ? "moderation" : "new";
  const insertedAppeal = await env.DB.prepare("INSERT INTO appeals (role, category, message, status) VALUES (?, ?, ?, ?)")
    .bind("Telegram", "Через Telegram-бота", message, appealStatus).run();
  if (insertedAppeal.meta?.last_row_id) {
    await env.DB.prepare("INSERT OR REPLACE INTO telegram_appeal_sender_keys (appeal_id, chat_id) VALUES (?, ?)")
      .bind(insertedAppeal.meta.last_row_id, chatId).run();
  }
  if (!flaggedForReview) {
    await sendPushNotifications(env, {
      title: "Совет Первых · Новое обращение",
      body: "Поступило обращение из Telegram-бота. Нажмите, чтобы открыть админку.",
      url: "/admin#appeals",
      tag: "new-appeal"
    });
  }
  await env.DB.prepare("UPDATE telegram_appeal_sessions SET awaiting=0, updated_at=? WHERE chat_id=?")
    .bind(Math.floor(Date.now() / 1000), chatId).run();
  await telegramReply(env, chatId,
    "✨ Спасибо! Ваше обращение уже поступило в Совет Первых.\n\nМы внимательно прочитаем его, обсудим предложение и постараемся воплотить полезную идею в школьной жизни.\n\n💙 Важен каждый голос — вместе мы можем сделать школу лучше!\n\nЕсли появится ещё одна идея, вы всегда можете отправить новое обращение.",
    keyboard);
  return json({ ok: true });
}

export default {
  async fetch(request, env, context) {
    const url = new URL(request.url);
    const templateExportMatch = url.pathname.match(/^\/daily-template-export\/([a-f0-9]{64})$/);
    if (templateExportMatch && request.method === "GET") return await consumeDailyTemplateExport(env, templateExportMatch[1]);
    if (url.pathname.startsWith("/telegram/daily/") && request.method === "POST") {
      return handleDailyWebhook(request, env, context);
    }
    const origin = request.headers.get("Origin") || "";
    const headers = securityHeaders();


    if (url.pathname === "/telegram/webhook" && request.method === "POST") {
      try { return await telegramWebhook(request, env); }
      catch (error) { return json({ error: "Webhook processing failed" }, 500); }
    }
    if (url.pathname === "/api/site-theme" && request.method === "GET") {
      try {
        await ensureSiteSettings(env);
        const row = await env.DB.prepare("SELECT value FROM site_settings WHERE key = 'season'").first();
        return json({ theme: row?.value === "base" ? "base" : "winter" }, 200, { ...headers, ...cors(origin), "Cache-Control": "no-store" });
      } catch { return json({ theme: "winter" }, 200, { ...headers, ...cors(origin), "Cache-Control": "no-store" }); }
    }
    if (url.pathname === "/api/admin/site-theme" && request.method === "GET") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        await ensureSiteSettings(env);
        const row = await env.DB.prepare("SELECT value FROM site_settings WHERE key = 'season'").first();
        return json({ theme: row?.value === "base" ? "base" : "winter" }, 200, headers);
      } catch { return json({ error: "Не удалось загрузить оформление." }, 500, headers); }
    }
    if (url.pathname === "/api/admin/site-theme" && request.method === "POST") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        const body = await readJsonBody(request);
        if (!["base", "winter"].includes(body.theme)) return json({ error: "Выберите одну из доступных тем." }, 400, headers);
        await ensureSiteSettings(env);
        await env.DB.prepare("INSERT INTO site_settings (key, value, updated_at) VALUES ('season', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
          .bind(body.theme, Math.floor(Date.now() / 1000)).run();
        return json({ success: true, theme: body.theme }, 200, headers);
      } catch { return json({ error: "Не удалось сохранить оформление." }, 500, headers); }
    }
    if (url.pathname === "/api/events" && request.method === "GET") {
      try {
        await ensureEvents(env);
        const result = await env.DB.prepare("SELECT id, title, description, event_date, event_time, location, category, registration_url FROM events WHERE status = 'published' ORDER BY event_date ASC, event_time ASC LIMIT 200").all();
        return json(result.results || [], 200, { ...headers, ...cors(origin) });
      } catch { return json([], 200, { ...headers, ...cors(origin) }); }
    }
    if (url.pathname === "/api/news" && request.method === "GET") {
      try {
        await ensureTelegramNews(env);
        const result = await env.DB.prepare("SELECT id, date, text, media, title, description, publish_at, status FROM telegram_news WHERE COALESCE(status, 'published') = 'published' AND (publish_at IS NULL OR publish_at = '' OR publish_at <= ?) ORDER BY date DESC, rowid DESC LIMIT 100")
          .bind(new Date().toISOString()).all();
        const items = (result.results || []).map(item => {
          const lines = String(item.text || "").split(/\r?\n/);
          const fallbackTitle = lines.shift() || "Новость";
          return {
            id: item.id,
            date: item.date,
            text: item.text,
            title: item.title || fallbackTitle,
            description: item.description || lines.join("\n").trim(),
            media: parseTelegramNewsMedia(item.media).map((m, index) => ({
              type: m.type,
              url: new URL("/api/news-media/" + encodeURIComponent(item.id) + "/" + index, request.url).toString()
            }))
          };
        });
        return json(items, 200, { ...headers, ...cors(origin) });
      } catch { return json([], 200, { ...headers, ...cors(origin) }); }
    }
    const mediaMatch = url.pathname.match(/^\/api\/news-media\/([^/]+)\/(\d+)$/);
    if (mediaMatch && request.method === "GET") {
      try {
        await ensureTelegramNews(env);
        const item = await env.DB.prepare("SELECT media, status, publish_at FROM telegram_news WHERE id = ?").bind(decodeURIComponent(mediaMatch[1])).first();
        const nowIso = new Date().toISOString();
        const isPublic = item && item.status === "published" && (!item.publish_at || item.publish_at <= nowIso);
        const media = isPublic ? JSON.parse(item.media || "[]")[Number(mediaMatch[2])] : null;
        if (!media || !media.file_id || !env.TELEGRAM_BOT_TOKEN) return new Response("Not found", { status: 404, headers });
        const fileInfo = await telegramApi(env, "getFile", { file_id: media.file_id });
        const fileResponse = await fetch("https://api.telegram.org/file/bot" + env.TELEGRAM_BOT_TOKEN + "/" + fileInfo.file_path);
        if (!fileResponse.ok) return new Response("Media unavailable", { status: 502, headers });
        return new Response(fileResponse.body, { headers: { ...headers, ...cors(origin), "Content-Type": fileResponse.headers.get("Content-Type") || (media.type === "video" ? "video/mp4" : "image/jpeg"), "Cache-Control": "public, max-age=3600" } });
      } catch { return new Response("Media unavailable", { status: 502, headers }); }
    }
    if (url.pathname === "/admin-icon.png" && request.method === "GET") {
      const icon = Uint8Array.from(atob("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"), c => c.charCodeAt(0));
      return new Response(icon, { headers: { ...headers, "content-type": "image/png", "cache-control": "public, max-age=300" } });
    }
    if (url.pathname === "/service-worker.js" && request.method === "GET") {
      const script = `self.addEventListener("push", event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch {}
  const title = data.title || "Совет Первых · школа №9";
  const options = {
    body: data.body || "Поступило новое обращение.",
    icon: "/admin-icon.png",
    badge: "/admin-icon.png",
    tag: data.tag || "s1sch9-notification",
    renotify: true,
    data: { url: data.url || "/admin#appeals" }
  };
  event.waitUntil(self.registration.showNotification(title, options));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "/admin#appeals", self.location.origin).href;
  event.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
    for (const client of list) {
      if (client.url.startsWith(self.location.origin)) {
        client.navigate(target);
        return client.focus();
      }
    }
    return clients.openWindow(target);
  }));
});`;
      return new Response(script, { headers: { ...headers, "content-type": "application/javascript; charset=utf-8", "Service-Worker-Allowed": "/", "cache-control": "no-cache" } });
    }
    if (url.pathname === "/manifest.webmanifest" && request.method === "GET") {
      return json({
        id: "/admin",
        name: "Админка",
        short_name: "Админка",
        start_url: "/admin",
        scope: "/",
        display: "standalone",
        background_color: "#f6f4f5",
        theme_color: "#470014",
        icons: [
          { src: "/admin-icon.png", sizes: "180x180", type: "image/png" },
          { src: "/admin-icon.png", sizes: "180x180", type: "image/png" }
        ]
      }, 200, { ...headers, "content-type": "application/manifest+json; charset=utf-8" });
    }
    if (url.pathname === "/api/admin/push/config" && request.method === "GET") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        await ensurePushTables(env);
        const row = await env.DB.prepare("SELECT value FROM push_settings WHERE key = 'public_key'").first();
        return json({ publicKey: row?.value || "", ready: !!row?.value && !!env.VAPID_PRIVATE_KEY }, 200, headers);
      } catch { return json({ error: "Не удалось проверить настройки уведомлений." }, 500, headers); }
    }
    if (url.pathname === "/api/admin/push/config" && request.method === "POST") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        const body = await readJsonBody(request);
        const publicKey = cleanText(body.publicKey, 120);
        if (!/^[A-Za-z0-9_-]{80,100}$/.test(publicKey)) return json({ error: "Некорректный публичный ключ." }, 400, headers);
        await ensurePushTables(env);
        await env.DB.prepare("INSERT INTO push_settings (key, value) VALUES ('public_key', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(publicKey).run();
        return json({ success: true }, 200, headers);
      } catch { return json({ error: "Не удалось сохранить публичный ключ." }, 500, headers); }
    }
    if (url.pathname === "/api/admin/push/subscribe" && request.method === "POST") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        const body = await readJsonBody(request);
        const sub = body.subscription;
        if (!sub || typeof sub.endpoint !== "string" || !sub.endpoint.startsWith("https://") ||
            !sub.keys || typeof sub.keys.p256dh !== "string" || typeof sub.keys.auth !== "string") {
          return json({ error: "Некорректная подписка браузера." }, 400, headers);
        }
        await ensurePushTables(env);
        await env.DB.prepare("INSERT INTO push_subscriptions (endpoint, subscription_json, created_at) VALUES (?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET subscription_json=excluded.subscription_json")
          .bind(sub.endpoint, JSON.stringify(sub), Math.floor(Date.now() / 1000)).run();
        return json({ success: true }, 201, headers);
      } catch { return json({ error: "Не удалось сохранить подписку." }, 500, headers); }
    }
    if (url.pathname === "/api/admin/push/subscribe" && request.method === "DELETE") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        const body = await readJsonBody(request);
        const endpoint = typeof body.endpoint === "string" ? body.endpoint : "";
        await ensurePushTables(env);
        await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").bind(endpoint).run();
        return json({ success: true }, 200, headers);
      } catch { return json({ error: "Не удалось отключить уведомления." }, 500, headers); }
    }
    if (url.pathname === "/api/admin/push/test" && request.method === "POST") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      const result = await sendPushNotifications(env, {
        title: "Совет Первых · Уведомления подключены",
        body: "Отлично! Теперь новые обращения будут приходить сюда.",
        url: "/admin#appeals",
        tag: "push-test"
      });
      return json({ success: result.sent > 0, sent: result.sent, skipped: !!result.skipped }, result.sent > 0 ? 200 : 503, headers);
    }

    if (url.pathname === "/admin" || url.pathname === "/admin/") {
      return new Response(adminPage(), {
        headers: {
          ...headers,
          "content-type": "text/html; charset=utf-8",
          "X-Robots-Tag": "noindex, nofollow",
          "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self' data:; worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
        }
      });
    }
    if (url.pathname.startsWith("/api/") && request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...cors(origin), ...headers } });
    }
    if (url.pathname === "/api/telegram-miniapp/accept" && request.method === "POST") {
      if (origin !== SITE_ORIGIN) return json({ error: "Недопустимый источник запроса." }, 403, { ...headers, ...cors(origin) });
      const length = Number(request.headers.get("Content-Length") || 0);
      if (length > MAX_BODY) return json({ error: "Слишком большой запрос." }, 413, { ...headers, ...cors(origin) });
      let body;
      try { body = await readJsonBody(request); } catch { return json({ error: "Некорректный запрос." }, 400, { ...headers, ...cors(origin) }); }
      const initData = typeof body.initData === "string" ? body.initData : "";
      if (body.rulesAccepted !== true || body.rulesVersion !== "2026-11-12-v2" || !initData || initData.length > 4096) {
        return json({ error: "Сначала прочитайте правила и подтвердите согласие." }, 400, { ...headers, ...cors(origin) });
      }
      try {
        if (!env.TELEGRAM_BOT_TOKEN) return json({ error: "Telegram пока не настроен." }, 503, { ...headers, ...cors(origin) });
        const params = new URLSearchParams(initData);
        const receivedHash = params.get("hash") || "";
        const authDate = Number(params.get("auth_date") || 0);
        const user = JSON.parse(params.get("user") || "null");
        params.delete("hash");
        const checkString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => k + "=" + v).join("\n");
        const encoder = new TextEncoder();
        const webAppKey = await crypto.subtle.importKey("raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        const secret = await crypto.subtle.sign("HMAC", webAppKey, encoder.encode(env.TELEGRAM_BOT_TOKEN));
        const hmacKey = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        const digest = new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, encoder.encode(checkString)));
        const expectedHash = [...digest].map(b => b.toString(16).padStart(2, "0")).join("");
        const now = Math.floor(Date.now() / 1000);
        if (!/^[a-f0-9]{64}$/i.test(receivedHash) || !constantTimeEqual(receivedHash, expectedHash) ||
            !Number.isSafeInteger(authDate) || authDate > now + 60 || now - authDate > 1800 ||
            !user || !Number.isSafeInteger(user.id) || user.is_bot) {
          return json({ error: "Не удалось подтвердить Telegram. Закройте приложение и откройте его заново из сообщения бота." }, 401, { ...headers, ...cors(origin) });
        }
        const chatId = String(user.id);
        await ensureTelegramAppeals(env);
        const blockedTelegramUser = await env.DB.prepare("SELECT chat_id FROM telegram_appeal_blocks WHERE chat_id = ?").bind(chatId).first();
        if (blockedTelegramUser) {
          return json({ error: "Доступ к отправке обращений в Telegram-боте заблокирован. Если вы считаете это ошибкой, обратитесь к Совету." }, 403, { ...headers, ...cors(origin) });
        }
        await env.DB.prepare("INSERT INTO telegram_appeal_sessions (chat_id, awaiting, updated_at, rules_accepted) VALUES (?, 1, ?, 1) ON CONFLICT(chat_id) DO UPDATE SET awaiting=1, updated_at=excluded.updated_at, rules_accepted=1")
          .bind(chatId, now).run();
        await telegramReply(env, chatId,
          "✅ Спасибо! Вы ознакомились с правилами и подтвердили согласие.\n\nТеперь напишите своё обращение следующим сообщением прямо в этом чате. Можно подробно описать идею, предложение, новость или вопрос.\n\nМаксимальная длина — 1500 символов. Если передумали, нажмите «Отменить отправку». 💙",
          { keyboard: [[{ text: "↩️ Отменить отправку" }]], resize_keyboard: true, is_persistent: true });
        return json({ success: true }, 200, { ...headers, ...cors(origin) });
      } catch {
        return json({ error: "Не удалось подтвердить согласие. Попробуйте закрыть приложение и открыть его ещё раз." }, 503, { ...headers, ...cors(origin) });
      }
    }

    if (url.pathname === "/api/appeal-status" && request.method === "GET") {
      try {
        const ipHash = await clientIpHash(request);
        await ensureAppealSecurity(env);
        const block = await env.DB.prepare("SELECT created_at, note FROM appeal_ip_blocks WHERE ip_hash = ?").bind(ipHash).first();
        return json({ blocked: !!block, created_at: block?.created_at || null, note: block?.note || "" }, 200, { ...headers, ...cors(origin) });
      } catch {
        return json({ error: "Не удалось проверить доступ." }, 503, { ...headers, ...cors(origin) });
      }
    }

    if (url.pathname === "/api/appeals" && request.method === "POST") {
      if (origin !== SITE_ORIGIN) return json({ error: "Недопустимый источник запроса." }, 403, headers);
      const length = Number(request.headers.get("Content-Length") || 0);
      if (length > MAX_BODY) return json({ error: "Слишком большой запрос." }, 413, { ...headers, ...cors(origin) });
      let body;
      try { body = await readJsonBody(request); } catch { return json({ error: "Некорректный запрос." }, 400, { ...headers, ...cors(origin) }); }
      const role = cleanText(body.role, 30);
      const category = cleanText(body.category, 60);
      const message = cleanText(body.message, MAX_MESSAGE);
      const captchaToken = cleanText(body.turnstileToken, 2048);
      if (body.rulesAccepted !== true ||
          !["Ученик", "Родитель", "Учитель"].includes(role) ||
          !["Идея или предложение", "Новость школы", "Обратная связь", "Проблема на сайте"].includes(category) ||
          message.length < 5 || message.length > MAX_MESSAGE) {
        return json({ error: "Проверьте заполнение формы." }, 400, { ...headers, ...cors(origin) });
      }
      try {
        const ipHash = await clientIpHash(request);
        if (await isIpBlocked(env, ipHash)) {
          return json({ error: "Доступ к отправке обращений с этого подключения заблокирован из-за нарушения правил пользования ботом для обращений Совета. Если вы считаете, что блокировка произошла по ошибке, обратитесь к администрации Совета." }, 403, { ...headers, ...cors(origin) });
        }
        const captchaCheck = await verifyTurnstile(captchaToken, request, env);
        if (!captchaCheck.ok) {
          return json({
            error: "Не пройдена проверка защиты от автоматических отправок.",
            diagnostic: captchaCheck.reason
          }, 400, { ...headers, ...cors(origin) });
        }
        const limit = await rateAllowed(env, ipHash);
        await logSecurityEvent(env, ipHash, limit.allowed ? "accepted" : "rate_limited");
        if (!limit.allowed) {
          return json({ error: "В целях безопасности с одного подключения можно отправить не более 10 обращений в час. Пожалуйста, попробуйте позже." }, 429, { ...headers, ...cors(origin) });
        }
        const flaggedForReview = containsProfanity(message);
        const appealStatus = flaggedForReview ? "moderation" : "new";
        const inserted = await env.DB.prepare("INSERT INTO appeals (role, category, message, status) VALUES (?, ?, ?, ?)")
          .bind(role, category, message, appealStatus).run();
        if (inserted.meta?.last_row_id) {
          await env.DB.prepare("INSERT OR REPLACE INTO appeal_sender_keys (appeal_id, ip_hash) VALUES (?, ?)")
            .bind(inserted.meta.last_row_id, ipHash).run();
        }
        if (!flaggedForReview) {
          await sendPushNotifications(env, {
            title: "Совет Первых · Новое обращение",
            body: "Поступило новое обращение с сайта. Нажмите, чтобы открыть админку.",
            url: "/admin#appeals",
            tag: "new-appeal"
          });
        }
        return json({ success: true, heldForReview: flaggedForReview }, 201, { ...headers, ...cors(origin) });
      } catch {
        return json({ error: "Сервис временно недоступен. Попробуйте позже." }, 503, { ...headers, ...cors(origin) });
      }
    }

    if (url.pathname === "/api/admin/news/upload" && request.method === "POST") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        const uploadLength = Number(request.headers.get("Content-Length") || 0);
        if (Number.isFinite(uploadLength) && uploadLength > MAX_UPLOAD_BODY) return json({ error: "Файл слишком большой." }, 413, headers);
        const uploadBytes = await readRequestBytes(request, MAX_UPLOAD_BODY);
        const uploadHeaders = new Headers(request.headers);
        uploadHeaders.delete("Content-Length");
        const boundedRequest = new Request(request.url, { method: "POST", headers: uploadHeaders, body: uploadBytes });
        const form = await boundedRequest.formData();
        const file = form.get("file");
        if (!file || typeof file.arrayBuffer !== "function") return json({ error: "Выберите файл." }, 400, headers);
        const isVideo = file.type === "video/mp4";
        const isImage = ["image/jpeg", "image/png", "image/webp", "image/gif"].includes(String(file.type || "").toLowerCase());
        if (!isVideo && !isImage) return json({ error: "Можно загружать только фото и видео." }, 415, headers);
        const limit = isVideo ? 20 * 1024 * 1024 : 10 * 1024 * 1024;
        if (file.size > limit) return json({ error: isVideo ? "Видео должно быть не больше 20 МБ." : "Фото должно быть не больше 10 МБ." }, 413, headers);
        if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_ADMIN_ID) return json({ error: "Хранилище медиа не настроено." }, 503, headers);
        const upload = new FormData();
        upload.set("chat_id", String(env.TELEGRAM_ADMIN_ID));
        upload.set(isVideo ? "video" : "photo", file, file.name || (isVideo ? "video.mp4" : "photo.jpg"));
        const method = isVideo ? "sendVideo" : "sendPhoto";
        const response = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/" + method, { method: "POST", body: upload });
        const result = await response.json();
        if (!response.ok || !result.ok || !result.result) return json({ error: "Не удалось сохранить медиафайл." }, 502, headers);
        const message = result.result;
        const uploaded = isVideo ? message.video : (Array.isArray(message.photo) ? message.photo[message.photo.length - 1] : null);
        if (!uploaded || !uploaded.file_id) return json({ error: "Не удалось получить файл." }, 502, headers);
        try {
          await telegramApi(env, "deleteMessage", { chat_id: env.TELEGRAM_ADMIN_ID, message_id: message.message_id });
        } catch {}
        return json({ media: { type: isVideo ? "video" : "image", file_id: uploaded.file_id } }, 200, headers);
      } catch (error) {
        if (error?.message === "body-too-large") return json({ error: "Файл слишком большой." }, 413, headers);
        return json({ error: "Ошибка загрузки медиафайла." }, 500, headers);
      }
    }

    if (url.pathname === "/api/news-social" && request.method === "GET") {
      try {
        await ensureNewsSocial(env);
        const newsId = cleanText(url.searchParams.get("news_id"), 180);
        if (!newsId) return json({ error: "Не указана новость." }, 400, { ...headers, ...cors(origin) });
        const likes = await env.DB.prepare("SELECT COUNT(*) AS count FROM news_likes WHERE news_id = ?").bind(newsId).first();
        const visitorId = cleanText(url.searchParams.get("visitor_id"), 100);
        const validVisitor = /^[a-zA-Z0-9_-]{12,100}$/.test(visitorId);
        const likeHash = validVisitor ? await sha256("s1sch9-news-like:" + visitorId) : "";
        const commentHash = validVisitor ? await sha256("s1sch9-news-comment:" + visitorId) : "";
        const liked = likeHash ? !!(await env.DB.prepare("SELECT 1 FROM news_likes WHERE news_id = ? AND visitor_hash = ?").bind(newsId, likeHash).first()) : false;
        const comments = await env.DB.prepare(`SELECT c.id, c.parent_id, c.author, c.message, c.created_at, c.visitor_hash,
          COUNT(l.comment_id) AS likes,
          MAX(CASE WHEN l.visitor_hash = ? THEN 1 ELSE 0 END) AS liked
          FROM news_comments c LEFT JOIN news_comment_likes l ON l.comment_id = c.id
          WHERE c.news_id = ? AND c.status = 'published'
          GROUP BY c.id ORDER BY c.created_at ASC LIMIT 200`).bind(commentHash, newsId).all();
        const myComments = commentHash
          ? await env.DB.prepare("SELECT id, parent_id, author, message, status, created_at, profanity_flag FROM news_comments WHERE news_id = ? AND visitor_hash = ? ORDER BY created_at ASC LIMIT 100").bind(newsId, commentHash).all()
          : { results: [] };
        return json({
          likes: Number(likes?.count || 0), liked,
          comments: (comments.results || []).map(({ visitor_hash, ...comment }) => ({ ...comment, likes: Number(comment.likes || 0), liked: !!comment.liked, is_mine: !!commentHash && visitor_hash === commentHash })),
          my_comments: myComments.results || []
        }, 200, { ...headers, ...cors(origin) });
      } catch { return json({ error: "Не удалось загрузить обсуждение." }, 500, { ...headers, ...cors(origin) }); }
    }
    if (url.pathname === "/api/news-like" && request.method === "POST") {
      if (origin !== SITE_ORIGIN) return json({ error: "Недопустимый источник запроса." }, 403, headers);
      try {
        await ensureNewsSocial(env);
        const body = await readJsonBody(request), newsId = cleanText(body.news_id, 180), visitorId = cleanText(body.visitor_id, 100);
        if (!newsId || !/^[a-zA-Z0-9_-]{12,100}$/.test(visitorId)) return json({ error: "Некорректный запрос." }, 400, { ...headers, ...cors(origin) });
        const ipHash = await clientIpHash(request);
        const ipLimit = await rateAllowed(env, "news-like:" + ipHash, 120);
        if (!ipLimit.allowed) return json({ error: "Слишком много реакций с этого подключения. Попробуйте позже." }, 429, { ...headers, ...cors(origin) });
        const visitorHash = await sha256("s1sch9-news-like:" + visitorId);
        const existing = await env.DB.prepare("SELECT 1 FROM news_likes WHERE news_id = ? AND visitor_hash = ?").bind(newsId, visitorHash).first();
        if (existing) await env.DB.prepare("DELETE FROM news_likes WHERE news_id = ? AND visitor_hash = ?").bind(newsId, visitorHash).run();
        else await env.DB.prepare("INSERT OR IGNORE INTO news_likes (news_id, visitor_hash, created_at) VALUES (?, ?, ?)").bind(newsId, visitorHash, new Date().toISOString()).run();
        const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM news_likes WHERE news_id = ?").bind(newsId).first();
        return json({ liked: !existing, likes: Number(count?.count || 0) }, 200, { ...headers, ...cors(origin) });
      } catch { return json({ error: "Не удалось изменить реакцию." }, 500, { ...headers, ...cors(origin) }); }
    }
    if (url.pathname === "/api/news-comment-like" && request.method === "POST") {
      if (origin !== SITE_ORIGIN) return json({ error: "Недопустимый источник запроса." }, 403, headers);
      try {
        await ensureNewsSocial(env);
        const body = await readJsonBody(request), commentId = cleanText(body.comment_id, 80), visitorId = cleanText(body.visitor_id, 100);
        if (!commentId || !/^[a-zA-Z0-9_-]{12,100}$/.test(visitorId)) return json({ error: "Некорректный запрос." }, 400, { ...headers, ...cors(origin) });
        const ipHash = await clientIpHash(request), ipLimit = await rateAllowed(env, "news-comment-like:" + ipHash, 120);
        if (!ipLimit.allowed) return json({ error: "Слишком много реакций. Попробуйте позже." }, 429, { ...headers, ...cors(origin) });
        const visitorHash = await sha256("s1sch9-news-comment:" + visitorId);
        const comment = await env.DB.prepare("SELECT id FROM news_comments WHERE id = ? AND status = 'published'").bind(commentId).first();
        if (!comment) return json({ error: "Комментарий не найден." }, 404, { ...headers, ...cors(origin) });
        const existing = await env.DB.prepare("SELECT 1 FROM news_comment_likes WHERE comment_id = ? AND visitor_hash = ?").bind(commentId, visitorHash).first();
        if (existing) await env.DB.prepare("DELETE FROM news_comment_likes WHERE comment_id = ? AND visitor_hash = ?").bind(commentId, visitorHash).run();
        else await env.DB.prepare("INSERT OR IGNORE INTO news_comment_likes (comment_id, visitor_hash, created_at) VALUES (?, ?, ?)").bind(commentId, visitorHash, new Date().toISOString()).run();
        const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM news_comment_likes WHERE comment_id = ?").bind(commentId).first();
        return json({ liked: !existing, likes: Number(count?.count || 0) }, 200, { ...headers, ...cors(origin) });
      } catch { return json({ error: "Не удалось изменить лайк." }, 500, { ...headers, ...cors(origin) }); }
    }
    if (url.pathname === "/api/news-comments" && request.method === "POST") {
      if (origin !== SITE_ORIGIN) return json({ error: "Недопустимый источник запроса." }, 403, headers);
      try {
        await ensureNewsSocial(env);
        const body = await readJsonBody(request), newsId = cleanText(body.news_id, 180), visitorId = cleanText(body.visitor_id, 100);
        const author = cleanText(body.author, 32), message = cleanText(body.message, 600), parentId = body.parent_id ? cleanText(body.parent_id, 80) : null;
        if (!newsId || !/^[a-zA-Z0-9_-]{12,100}$/.test(visitorId) || author.length < 2 || message.length < 2) return json({ error: "Проверьте имя и текст комментария." }, 400, { ...headers, ...cors(origin) });
        if (parentId) {
          const parent = await env.DB.prepare("SELECT id FROM news_comments WHERE id = ? AND news_id = ? AND status = 'published'").bind(parentId, newsId).first();
          if (!parent) return json({ error: "Комментарий, на который вы отвечаете, уже недоступен." }, 404, { ...headers, ...cors(origin) });
        }
        const visitorHash = await sha256("s1sch9-news-comment:" + visitorId);
        const recent = await env.DB.prepare("SELECT COUNT(*) AS count FROM news_comments WHERE visitor_hash = ? AND created_at > ?").bind(visitorHash, new Date(Date.now()-600000).toISOString()).first();
        if (Number(recent?.count || 0) >= 3) return json({ error: "Слишком часто. Попробуйте позже." }, 429, { ...headers, ...cors(origin) });
        const ipHash = await clientIpHash(request);
        const ipLimit = await rateAllowed(env, "news-comment:" + ipHash, 10);
        if (!ipLimit.allowed) return json({ error: "С этого подключения можно отправить не более 10 комментариев в час. Попробуйте позже." }, 429, { ...headers, ...cors(origin) });
        const profanityFlag = containsProfanity(author + " " + message) ? 1 : 0, status = profanityFlag ? "moderation" : "published", id = crypto.randomUUID();
        await env.DB.prepare("INSERT INTO news_comments (id, news_id, author, message, status, visitor_hash, created_at, profanity_flag, parent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(id, newsId, author, message, status, visitorHash, new Date().toISOString(), profanityFlag, parentId).run();
        return json({ success: true, status, flagged: !!profanityFlag, message: profanityFlag ? "Комментарий скрыт до проверки: обнаружены слова из стоп-листа." : "Комментарий опубликован." }, 201, { ...headers, ...cors(origin) });
      } catch { return json({ error: "Не удалось отправить комментарий." }, 500, { ...headers, ...cors(origin) }); }
    }
    const ownerCommentMatch = url.pathname.match(/^\/api\/news-comments\/([^/]+)\/(edit|delete)$/);
    if (ownerCommentMatch && request.method === "POST") {
      if (origin !== SITE_ORIGIN) return json({ error: "Недопустимый источник запроса." }, 403, headers);
      try {
        await ensureNewsSocial(env);
        const body = await readJsonBody(request);
        const id = decodeURIComponent(ownerCommentMatch[1]);
        const visitorId = cleanText(body.visitor_id, 100);
        if (!/^[a-zA-Z0-9_-]{12,100}$/.test(visitorId)) return json({ error: "Не удалось подтвердить автора комментария." }, 403, { ...headers, ...cors(origin) });
        const ipHash = await clientIpHash(request);
        const ipLimit = await rateAllowed(env, "news-comment-owner:" + ipHash, 30);
        if (!ipLimit.allowed) return json({ error: "Слишком много изменений комментариев с этого подключения. Попробуйте позже." }, 429, { ...headers, ...cors(origin) });
        const visitorHash = await sha256("s1sch9-news-comment:" + visitorId);
        const current = await env.DB.prepare("SELECT author, message, status FROM news_comments WHERE id = ? AND visitor_hash = ?").bind(id, visitorHash).first();
        if (!current) return json({ error: "Комментарий не найден или он принадлежит другому автору." }, 404, { ...headers, ...cors(origin) });
        if (ownerCommentMatch[2] === "delete") {
          await env.DB.prepare("DELETE FROM news_comments WHERE id = ? AND visitor_hash = ?").bind(id, visitorHash).run();
          return json({ success: true, message: "Комментарий удалён." }, 200, { ...headers, ...cors(origin) });
        }
        const author = body.author === undefined ? current.author : cleanText(body.author, 32);
        const message = body.message === undefined ? current.message : cleanText(body.message, 600);
        if (author.length < 2 || message.length < 2) return json({ error: "Имя и текст должны содержать не менее 2 символов." }, 400, { ...headers, ...cors(origin) });
        const profanityFlag = containsProfanity(author + " " + message) ? 1 : 0;
        const status = profanityFlag || current.status === "moderation" ? "moderation" : "published";
        await env.DB.prepare("UPDATE news_comments SET author = ?, message = ?, status = ?, profanity_flag = ? WHERE id = ? AND visitor_hash = ?").bind(author, message, status, profanityFlag, id, visitorHash).run();
        return json({ success: true, status, flagged: !!profanityFlag, message: profanityFlag ? "Изменения сохранены, комментарий скрыт до проверки." : status === "moderation" ? "Изменения сохранены. Комментарий останется скрытым до проверки администратором." : "Комментарий обновлён." }, 200, { ...headers, ...cors(origin) });
      } catch { return json({ error: "Не удалось изменить комментарий." }, 500, { ...headers, ...cors(origin) }); }
    }

    if (url.pathname === "/api/admin/news-comments" && request.method === "GET") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        await ensureNewsSocial(env);
        const status = url.searchParams.get("status");
        const result = status === "flagged"
          ? await env.DB.prepare("SELECT id, news_id, author, message, status, created_at, profanity_flag FROM news_comments WHERE profanity_flag = 1 OR status = 'moderation' ORDER BY created_at DESC LIMIT 300").all()
          : ["published","moderation"].includes(status)
            ? await env.DB.prepare("SELECT id, news_id, author, message, status, created_at, profanity_flag FROM news_comments WHERE status = ? ORDER BY created_at DESC LIMIT 300").bind(status).all()
            : await env.DB.prepare("SELECT id, news_id, author, message, status, created_at, profanity_flag FROM news_comments ORDER BY created_at DESC LIMIT 300").all();
        return json({ items: result.results || [] }, 200, headers);
      } catch { return json({ error: "Не удалось загрузить комментарии." }, 500, headers); }
    }
    const commentAdminMatch = url.pathname.match(/^\/api\/admin\/news-comments\/([^/]+)$/);
    if (commentAdminMatch && (request.method === "PATCH" || request.method === "DELETE")) {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        await ensureNewsSocial(env);
        const id = decodeURIComponent(commentAdminMatch[1]);
        if (request.method === "DELETE") { await env.DB.prepare("DELETE FROM news_comments WHERE id = ?").bind(id).run(); return json({ success: true }, 200, headers); }
        const body = await readJsonBody(request);
        const current = await env.DB.prepare("SELECT author, message, status FROM news_comments WHERE id = ?").bind(id).first();
        if (!current) return json({ error: "Комментарий не найден." }, 404, headers);
        const author = body.author === undefined ? current.author : cleanText(body.author, 32);
        const message = body.message === undefined ? current.message : cleanText(body.message, 600);
        if (author.length < 2 || message.length < 2) return json({ error: "Имя и текст должны содержать не менее 2 символов." }, 400, headers);
        const profanityFlag = containsProfanity(author + " " + message) ? 1 : 0;
        if (body.status === "published" && profanityFlag) return json({ error: "Нельзя опубликовать комментарий: в имени или тексте обнаружен мат. Сначала исправьте его." }, 400, headers);
        const status = body.status === "moderation" || profanityFlag || current.status === "moderation" ? "moderation" : "published";
        const result = await env.DB.prepare("UPDATE news_comments SET author = ?, message = ?, status = ?, profanity_flag = ? WHERE id = ?").bind(author, message, status, profanityFlag, id).run();
        if (!result.meta.changes) return json({ error: "Комментарий не найден." }, 404, headers);
        return json({ success: true }, 200, headers);
      } catch { return json({ error: "Не удалось изменить комментарий." }, 500, headers); }
    }

    if (url.pathname === "/api/admin/news" && request.method === "GET") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        await ensureTelegramNews(env);
        const result = await env.DB.prepare("SELECT id, date, text, media, title, description, publish_at, status FROM telegram_news ORDER BY date DESC, rowid DESC LIMIT 100").all();
        const items = (result.results || []).map(item => ({
          ...item,
          media: parseTelegramNewsMedia(item.media).map((m, index) => ({
            ...m,
            url: new URL("/api/news-media/" + encodeURIComponent(item.id) + "/" + index, request.url).toString()
          }))
        }));
        return json({ items }, 200, headers);
      } catch { return json({ error: "Не удалось загрузить новости." }, 500, headers); }
    }

    if (url.pathname === "/api/admin/news" && request.method === "POST") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        await ensureTelegramNews(env);
        const body = await readJsonBody(request);
        const title = cleanText(body.title, 120);
        const description = cleanText(body.description, 3000);
        const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || "") ? body.date : new Date().toISOString().slice(0, 10);
        const publishAt = cleanText(body.publish_at, 40);
        const status = body.status === "draft" ? "draft" : "published";
        const media = Array.isArray(body.media) ? body.media.filter(m => m && m.file_id && ["image", "video"].includes(m.type)).slice(0, 10) : [];
        if (title.length < 2) return json({ error: "Укажите заголовок новости." }, 400, headers);
        const id = "web-" + crypto.randomUUID();
        await env.DB.prepare("INSERT INTO telegram_news (id,date,text,media,title,description,publish_at,status) VALUES (?,?,?,?,?,?,?,?)")
          .bind(id, date, title + (description ? "\n" + description : ""), JSON.stringify(media), title, description, publishAt, status).run();
        return json({ success: true, id }, 201, headers);
      } catch { return json({ error: "Не удалось сохранить новость." }, 500, headers); }
    }

    const newsMatch = url.pathname.match(/^\/api\/admin\/news\/(.+)$/);
    if (newsMatch && (request.method === "PATCH" || request.method === "DELETE")) {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      const id = decodeURIComponent(newsMatch[1]);
      try {
        await ensureTelegramNews(env);
        if (request.method === "DELETE") {
          await env.DB.prepare("DELETE FROM telegram_news WHERE id = ?").bind(id).run();
          return json({ success: true }, 200, headers);
        }
        const body = await readJsonBody(request);
        const title = cleanText(body.title, 120);
        const description = cleanText(body.description, 3000);
        const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || "") ? body.date : new Date().toISOString().slice(0, 10);
        const publishAt = cleanText(body.publish_at, 40);
        const status = body.status === "draft" ? "draft" : "published";
        const media = Array.isArray(body.media) ? body.media.filter(m => m && m.file_id && ["image", "video"].includes(m.type)).slice(0, 10) : [];
        if (title.length < 2) return json({ error: "Укажите заголовок новости." }, 400, headers);
        const result = await env.DB.prepare("UPDATE telegram_news SET date=?, text=?, media=?, title=?, description=?, publish_at=?, status=? WHERE id=?")
          .bind(date, title + (description ? "\n" + description : ""), JSON.stringify(media), title, description, publishAt, status, id).run();
        if (!result.meta.changes) return json({ error: "Новость не найдена." }, 404, headers);
        return json({ success: true }, 200, headers);
      } catch { return json({ error: "Не удалось изменить новость." }, 500, headers); }
    }

    if (url.pathname === "/api/admin/events" && request.method === "GET") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        await ensureEvents(env);
        const result = await env.DB.prepare("SELECT id, title, description, event_date, event_time, location, category, registration_url, status, created_at, updated_at FROM events ORDER BY event_date DESC, event_time DESC").all();
        return json({ items: result.results || [] }, 200, headers);
      } catch { return json({ error: "Не удалось загрузить мероприятия." }, 500, headers); }
    }
    if (url.pathname === "/api/admin/events" && request.method === "POST") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        await ensureEvents(env);
        const body = await readJsonBody(request);
        const title = cleanText(body.title, 120), description = cleanText(body.description, 2000);
        const eventDate = cleanText(body.event_date, 10), eventTime = cleanText(body.event_time, 5);
        const location = cleanText(body.location, 140), category = cleanText(body.category, 40) || "Мероприятие";
        const registrationUrl = cleanText(body.registration_url, 500);
        const status = body.status === "published" ? "published" : "draft";
        if (title.length < 2) return json({ error: "Добавьте название мероприятия." }, 400, headers);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) return json({ error: "Укажите корректную дату." }, 400, headers);
        if (eventTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(eventTime)) return json({ error: "Укажите корректное время." }, 400, headers);
        if (registrationUrl && !/^https:\/\//i.test(registrationUrl)) return json({ error: "Ссылка для регистрации должна начинаться с https://." }, 400, headers);
        const id = "event-" + crypto.randomUUID(), now = Math.floor(Date.now() / 1000);
        await env.DB.prepare("INSERT INTO events (id,title,description,event_date,event_time,location,category,registration_url,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
          .bind(id,title,description,eventDate,eventTime,location,category,registrationUrl,status,now,now).run();
        return json({ success: true, id }, 201, headers);
      } catch { return json({ error: "Не удалось сохранить мероприятие." }, 500, headers); }
    }
    const eventMatch = url.pathname.match(/^\/api\/admin\/events\/(event-[a-f0-9-]+)$/);
    if (eventMatch && (request.method === "PATCH" || request.method === "DELETE")) {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        await ensureEvents(env);
        const id = eventMatch[1];
        if (request.method === "DELETE") {
          await env.DB.prepare("DELETE FROM events WHERE id = ?").bind(id).run();
          return json({ success: true }, 200, headers);
        }
        const body = await readJsonBody(request);
        const title = cleanText(body.title, 120), description = cleanText(body.description, 2000);
        const eventDate = cleanText(body.event_date, 10), eventTime = cleanText(body.event_time, 5);
        const location = cleanText(body.location, 140), category = cleanText(body.category, 40) || "Мероприятие";
        const registrationUrl = cleanText(body.registration_url, 500);
        const status = body.status === "published" ? "published" : "draft";
        if (title.length < 2) return json({ error: "Добавьте название мероприятия." }, 400, headers);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) return json({ error: "Укажите корректную дату." }, 400, headers);
        if (eventTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(eventTime)) return json({ error: "Укажите корректное время." }, 400, headers);
        if (registrationUrl && !/^https:\/\//i.test(registrationUrl)) return json({ error: "Ссылка для регистрации должна начинаться с https://." }, 400, headers);
        const result = await env.DB.prepare("UPDATE events SET title=?,description=?,event_date=?,event_time=?,location=?,category=?,registration_url=?,status=?,updated_at=? WHERE id=?")
          .bind(title,description,eventDate,eventTime,location,category,registrationUrl,status,Math.floor(Date.now()/1000),id).run();
        if (!result.meta.changes) return json({ error: "Мероприятие не найдено." }, 404, headers);
        return json({ success: true }, 200, headers);
      } catch { return json({ error: "Не удалось изменить мероприятие." }, 500, headers); }
    }

    if (url.pathname === "/api/admin/security" && request.method === "GET") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        await ensureAppealSecurity(env);
        const blocks = await env.DB.prepare(`SELECT b.ip_hash, b.created_at, b.note, COUNT(s.appeal_id) AS appeals_count FROM appeal_ip_blocks b LEFT JOIN appeal_sender_keys s ON s.ip_hash = b.ip_hash GROUP BY b.ip_hash ORDER BY b.created_at DESC LIMIT 100`).all();
        const since = Math.floor(Date.now() / 1000) - 7 * 86400;
        const events = await env.DB.prepare(`SELECT e.ip_hash, COUNT(*) AS attempts, MAX(e.created_at) AS last_seen, SUM(CASE WHEN e.event = 'rate_limited' THEN 1 ELSE 0 END) AS limited, CASE WHEN b.ip_hash IS NULL THEN 0 ELSE 1 END AS blocked FROM appeal_security_events e LEFT JOIN appeal_ip_blocks b ON b.ip_hash = e.ip_hash WHERE e.created_at >= ? AND e.event IN ('accepted','rate_limited') GROUP BY e.ip_hash ORDER BY attempts DESC, last_seen DESC LIMIT 40`).bind(since).all();
        const totals = await env.DB.prepare(`SELECT COUNT(*) AS attempts, SUM(CASE WHEN event = 'rate_limited' THEN 1 ELSE 0 END) AS limited FROM appeal_security_events WHERE created_at >= ? AND event IN ('accepted','rate_limited')`).bind(since).first();
        const count = await env.DB.prepare("SELECT COUNT(*) AS total FROM appeal_ip_blocks").first();
        return json({ blocks: blocks.results || [], events: events.results || [], totals: totals || {}, blockedCount: count?.total || 0 }, 200, headers);
      } catch { return json({ error: "Не удалось загрузить данные защиты." }, 500, headers); }
    }
    const clearSecurityEventMatch = url.pathname.match(/^\/api\/admin\/security\/events\/([a-f0-9]{64})$/);
    if (clearSecurityEventMatch && request.method === "DELETE") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        await ensureAppealSecurity(env);
        await env.DB.prepare("DELETE FROM appeal_security_events WHERE ip_hash = ?").bind(clearSecurityEventMatch[1]).run();
        return json({ success: true }, 200, headers);
      } catch { return json({ error: "Не удалось удалить запись активности." }, 500, headers); }
    }
    if (url.pathname === "/api/admin/security/blocks" && request.method === "POST") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        const body = await readJsonBody(request), hash = cleanText(body.hash, 64), note = cleanText(body.note, 160);
        if (!/^[a-f0-9]{64}$/.test(hash)) return json({ error: "Некорректный идентификатор отправителя." }, 400, headers);
        await ensureAppealSecurity(env);
        await env.DB.prepare("INSERT INTO appeal_ip_blocks (ip_hash, created_at, note) VALUES (?, ?, ?) ON CONFLICT(ip_hash) DO UPDATE SET note=excluded.note").bind(hash, Math.floor(Date.now() / 1000), note || "Блокировка из админки").run();
        await logSecurityEvent(env, hash, "blocked");
        return json({ success: true }, 200, headers);
      } catch { return json({ error: "Не удалось заблокировать отправителя." }, 500, headers); }
    }
    const unblockMatch = url.pathname.match(/^\/api\/admin\/security\/blocks\/([a-f0-9]{64})$/);
    if (unblockMatch && request.method === "DELETE") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        await ensureAppealSecurity(env);
        await env.DB.prepare("DELETE FROM appeal_ip_blocks WHERE ip_hash = ?").bind(unblockMatch[1]).run();
        await logSecurityEvent(env, unblockMatch[1], "unblocked");
        return json({ success: true }, 200, headers);
      } catch { return json({ error: "Не удалось снять блокировку." }, 500, headers); }
    }
    if (url.pathname === "/api/admin/telegram-blocks" && request.method === "GET") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        await ensureTelegramAppeals(env);
        const result = await env.DB.prepare("SELECT chat_id, created_at, note FROM telegram_appeal_blocks ORDER BY created_at DESC LIMIT 100").all();
        return json({ blocks: result.results || [] }, 200, headers);
      } catch { return json({ error: "Не удалось загрузить блокировки Telegram." }, 500, headers); }
    }
    if (url.pathname === "/api/admin/telegram-blocks" && request.method === "POST") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        const body = await readJsonBody(request), chatId = cleanText(body.chatId, 32), note = cleanText(body.note, 160);
        if (!/^\d{5,20}$/.test(chatId)) return json({ error: "Некорректный Telegram ID." }, 400, headers);
        await ensureTelegramAppeals(env);
        const previous = await env.DB.prepare("SELECT chat_id FROM telegram_appeal_blocks WHERE chat_id = ?").bind(chatId).first();
        const reason = note || "Нарушение правил пользования";
        await env.DB.prepare("INSERT INTO telegram_appeal_blocks (chat_id, created_at, note) VALUES (?, ?, ?) ON CONFLICT(chat_id) DO UPDATE SET note=excluded.note").bind(chatId, Math.floor(Date.now() / 1000), reason).run();
        let notificationSent = false;
        if (!previous && env.TELEGRAM_BOT_TOKEN) {
          try {
            await telegramReply(env, chatId,
              "⛔ Уведомление от Совета Первых школы № 9\n\nДоступ к отправке обращений через Telegram-бот заблокирован из-за нарушения правил пользования.\n\nПричина: " + reason + "\n\nЕсли вы считаете, что блокировка произошла по ошибке, обратитесь к Совету.");
            notificationSent = true;
          } catch { /* Блокировка сохраняется, даже если пользователь запретил сообщения от бота. */ }
        }
        return json({ success: true, notificationSent }, 200, headers);
      } catch { return json({ error: "Не удалось заблокировать Telegram-аккаунт." }, 500, headers); }
    }
    const telegramUnblockMatch = url.pathname.match(/^\/api\/admin\/telegram-blocks\/(\d+)$/);
    if (telegramUnblockMatch && request.method === "DELETE") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        await ensureTelegramAppeals(env);
        const chatId = telegramUnblockMatch[1];
        const previous = await env.DB.prepare("SELECT chat_id FROM telegram_appeal_blocks WHERE chat_id = ?").bind(chatId).first();
        await env.DB.prepare("DELETE FROM telegram_appeal_blocks WHERE chat_id = ?").bind(chatId).run();
        let notificationSent = false;
        if (previous && env.TELEGRAM_BOT_TOKEN) {
          try {
            await telegramReply(env, chatId,
              "💙 Уведомление от Совета Первых школы № 9\n\nБлокировка снята. Доступ к отправке обращений через Telegram-бот восстановлен. Спасибо за понимание!");
            notificationSent = true;
          } catch { /* Разблокировка сохраняется, даже если сообщение доставить не удалось. */ }
        }
        return json({ success: true, notificationSent }, 200, headers);
      } catch { return json({ error: "Не удалось снять блокировку Telegram." }, 500, headers); }
    }
    if (url.pathname === "/api/admin/appeals" && request.method === "GET") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      try {
        await ensureAppealSecurity(env);
        await ensureTelegramAppeals(env);
        const result = await env.DB.prepare("SELECT a.id, a.role, a.category, a.message, a.status, a.created_at, s.ip_hash, CASE WHEN b.ip_hash IS NULL THEN 0 ELSE 1 END AS sender_blocked, ts.chat_id AS telegram_chat_id, CASE WHEN tb.chat_id IS NULL THEN 0 ELSE 1 END AS telegram_sender_blocked FROM appeals a LEFT JOIN appeal_sender_keys s ON s.appeal_id = a.id LEFT JOIN appeal_ip_blocks b ON b.ip_hash = s.ip_hash LEFT JOIN telegram_appeal_sender_keys ts ON ts.appeal_id = a.id LEFT JOIN telegram_appeal_blocks tb ON tb.chat_id = ts.chat_id ORDER BY a.id DESC").all();
        return json({ items: result.results || [] }, 200, headers);
      } catch { return json({ error: "Не удалось загрузить обращения." }, 500, headers); }
    }

    const match = url.pathname.match(/^\/api\/admin\/appeals\/(\d+)$/);
    if (match && (request.method === "DELETE" || request.method === "PATCH")) {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401, headers);
      const id = Number(match[1]);
      if (!Number.isSafeInteger(id) || id < 1) return json({ error: "Некорректный ID." }, 400, headers);
      try {
        if (request.method === "DELETE") {
          await env.DB.prepare("DELETE FROM appeals WHERE id = ?").bind(id).run();
          return json({ success: true }, 200, headers);
        }
        const body = await readJsonBody(request);
        if (!["new", "reviewed", "done"].includes(body.status)) return json({ error: "Некорректный статус." }, 400, headers);
        await env.DB.prepare("UPDATE appeals SET status = ? WHERE id = ?").bind(body.status, id).run();
        return json({ success: true }, 200, headers);
      } catch { return json({ error: "Не удалось изменить обращение." }, 500, headers); }
    }
    return new Response("Not found", { status: 404, headers });
  },
  async scheduled(controller, env) {
    try {
      await runDailyHolidayCron(controller, env);
    } catch (error) {
      console.error("Scheduled daily Telegram task failed:", error && error.message ? error.message : "unknown error");
    }
  }
};