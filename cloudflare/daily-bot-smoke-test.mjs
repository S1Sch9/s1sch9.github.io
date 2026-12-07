import assert from "node:assert/strict";
import fs from "node:fs";
import { buildHolidayIllustrationPrompt, fallbackHolidayIllustrationSubject, holidayIllustrationSubjectForTitle, guinnessIllustrationSvg, holidayQuotaFallbackSvg, cleanHolidaySourceText, normalizeHolidayTitle, childDayBody, fitTelegramCaptionBody, modelText, holidayArticleParagraphs, holidayPostQualityIssue, isQualityHolidayPostBody, sourceBackedHolidayFallback } from "./daily-holidays.js";

const sample = {
  selected_index: 1,
  body: "Первый абзац о празднике.\\n\\nВторой абзац с интересным фактом.",
  image_prompt: "A cheerful school child holding a small paper star"
};

assert.equal(modelText({ response: sample }), JSON.stringify(sample));
assert.equal(modelText({ choices: [{ message: { content: JSON.stringify(sample) } }] }), JSON.stringify(sample));
assert.equal(modelText({ choices: [{ message: { content: "Текст статьи", refusal: null } }], usage: { completion_tokens: 20 } }), "Текст статьи");
assert.equal(modelText({ choices: [{ message: { content: [{ type: "text", text: JSON.stringify(sample) }] } }] }), JSON.stringify(sample));
assert.equal(modelText({ output: [{ content: [{ type: "output_text", text: JSON.stringify(sample) }] }] }), JSON.stringify(sample));
assert.equal(modelText(JSON.stringify(sample)), JSON.stringify(sample));
assert.equal(modelText({ response: null, choices: [] }), "");
assert.equal(fitTelegramCaptionBody("Короткий текст", 100), "Короткий текст");
const pollutedHolidayText = "Всемирный день ребёнка напоминает о правах детей и необходимости заботиться об их благополучии. Сегодня важно создавать условия для счастливого детства. Сегодня до 14:14 одиннадцатый день лунного цикла, после — двенадцатый. Данные приведены для временного пояса Москвы. Установите на вашем сайте информер «Праздники ООН». На вашу почту было отправлено письмо со ссылкой подтверждения. Адрес страницы: https://www.calend.ru/";
const cleanHolidayText = cleanHolidaySourceText(pollutedHolidayText);
assert.match(cleanHolidayText, /правах детей/);
assert.match(cleanHolidayText, /счастливого детства/);
assert.doesNotMatch(cleanHolidayText, /лунного цикла|информер|почту|подтверждения|Адрес страницы|calend.ru/i);

const articleFixture = `
<div class="timeline"><p>Всемирный день сострадания</p><p>День работника свеклосахарной отрасли России</p></div>
<div class="block content"><div class="maintext" itemprop="articleBody">
<p>Всемирный день сострадания отмечается 28 ноября и связан с идеей милосердия ко всему живому.</p>
<p>Инициатором учреждения праздника стал индийский поэт и общественный деятель Притиш Нанди.</p>
<p>Главная идея дня связана с ахимсой — принципом ненанесения вреда людям, животным и растениям.</p>
<p><img src="photo.jpg"><br><sup>Подпись к фотографии и лицензия Shutterstock</sup></p>
<p>Впервые праздник отмечался в 2012 году в Мумбаи при участии Далай-ламы XIV и международных активистов.</p>
<p>Сегодня сторонники этой идеи говорят о мире, любви и взаимопонимании, а также поддерживают волонтёрство и благотворительность.</p>
</div><p class="bigLink">Другие праздники в разделе</p></div>
<footer><p>День памяти всех жертв применения химического оружия</p></footer>`;
const articleParagraphs = holidayArticleParagraphs(articleFixture);
assert.equal(articleParagraphs.length, 5);
assert.ok(articleParagraphs.every(value => !/свеклосахарной|химического оружия|Shutterstock/i.test(value)));
assert.match(articleParagraphs.join(" "), /Притиш Нанди/);
assert.match(articleParagraphs.join(" "), /ахимсой/);

const qualityPost = [
  "Всемирный день сострадания появился по инициативе индийского поэта и общественного деятеля Притиша Нанди. Впервые его отметили в 2012 году в Мумбаи, собрав людей, которым близка идея бережного отношения ко всему живому.",
  "В основе праздника лежит ахимса — древний принцип ненасилия, который призывает не причинять вреда ни людям, ни животным, ни природе. Эта идея встречается в разных духовных традициях, а её влияние заметно и в философии Махатмы Ганди.",
  "Сегодня сострадание понимают не только как сочувствие, но и как готовность действовать: поддержать человека, помочь животному или поучаствовать в добром деле. Именно из таких небольших поступков складывается общество, в котором больше уважения, заботы и взаимопонимания."
].join("\n\n");
assert.ok(isQualityHolidayPostBody(qualityPost));
assert.equal(holidayPostQualityIssue(qualityPost), "");
assert.match(holidayPostQualityIssue("Один короткий абзац."), /ровно три отдельных абзаца/);
assert.ok(isQualityHolidayPostBody(qualityPost.replace(/\n\n/g, "\n")), "AI output with single line breaks between paragraphs should pass editorial validation");
assert.ok(!isQualityHolidayPostBody("Обрывок.\n\nДень работника свеклосахарной отрасли.\n\nФото: Shutterstock."));

const pollutedTitle = normalizeHolidayTitle("Всемирный день ребенка /holidays/0/0/106/ Именины Елизавета, Валерий. День работника налоговых органов Российской Федерации");
assert.equal(pollutedTitle, "Всемирный день ребенка");
const pollutedDescription = cleanHolidaySourceText("Праздник напоминает о правах детей и заботе об их благополучии. /holidays/0/0/106/ Именины Елизавета, Валерий. День работника налоговых органов Российской Федерации.");
assert.match(pollutedDescription, /правах детей/);
assert.doesNotMatch(pollutedDescription, /Именины|налоговых органов|holidays/i);
assert.match(childDayBody(), /защите прав детей/);
assert.match(childDayBody(), /учиться, дружить, развиваться/);
const sourceFallback = sourceBackedHolidayFallback([
  "Первый абзац содержит подтверждённые сведения о происхождении и значении праздника. В источнике также описывается исторический контекст и связь события с общественной инициативой.",
  "Второй абзац приводит две конкретные детали традиции и объясняет, почему они стали частью памятной даты. Эти сведения представлены в исходной статье без предположений и неподтверждённых цифр.",
  "Третий абзац рассказывает о современном проведении праздника и его общественном значении. Материал подчёркивает, что участники используют дату для просвещения и практической поддержки соответствующей идеи."
].join("\n\n"));
assert.ok(isQualityHolidayPostBody(sourceFallback), "quota fallback must preserve three complete factual paragraphs");



const fallbackWithCalendar = fallbackHolidayIllustrationSubject(
  "Международный день семьи",
  "Праздник посвящён семье, заботе и совместному времени родителей и детей."
);
assert.ok(fallbackWithCalendar.length >= 25);
assert.match(fallbackWithCalendar, /Международный день семьи/);
assert.match(fallbackWithCalendar, /родителей и детей/);
const fallbackWithoutDescription = fallbackHolidayIllustrationSubject("День книги", "", "");
assert.ok(fallbackWithoutDescription.length >= 25);
assert.match(fallbackWithoutDescription, /День книги/);

const illustrationPrompt = buildHolidayIllustrationPrompt(
  "Международный день семьи",
  "Праздник семьи",
  "A warm family scene with parents and children spending time together"
);
assert.match(illustrationPrompt, /premium, beautifully art-directed editorial illustration/);
assert.match(illustrationPrompt, /OBJECT LIMIT: show exactly the one or two objects/);
assert.match(illustrationPrompt, /one large central subject/);
assert.match(illustrationPrompt, /isolated cut-out subject on transparent background if supported/);
assert.match(illustrationPrompt, /room, landscape, scenery, floor, horizon/);
assert.match(illustrationPrompt, /if an outline is essential, use only the Council's deep navy #21145f/);
assert.match(illustrationPrompt, /TEXT BAN: ZERO text of any kind/);
assert.match(illustrationPrompt, /No letters, words, numbers, typography, handwriting, book titles/);

const longCaptionBody = "Это первое предложение о празднике. ".repeat(50);
const fittedCaptionBody = fitTelegramCaptionBody(longCaptionBody, 180);
assert.ok(fittedCaptionBody.length <= 180);
assert.ok(/[.!?…]$/.test(fittedCaptionBody));


const daily = fs.readFileSync(new URL("./daily-holidays.js", import.meta.url), "utf8");
const social = fs.readFileSync(new URL("./social-publisher.js", import.meta.url), "utf8");

assert.ok(daily.includes('generator: "search"'));
assert.ok(daily.includes('gsrlimit: "8"'));
assert.ok(daily.includes('item.extract.length >= 280'));
assert.ok(daily.includes("isQualityHolidayPostBody(bestAiBody)"));
assert.ok(daily.includes("holidayArticleParagraphs(detailHtml)"));
assert.ok(daily.includes("ИСТОЧНИКИ И ФАКТЫ ДЛЯ РАБОТЫ"));
assert.ok(daily.includes("НЕОЖИДАННЫЕ ДЕТАЛИ"));
assert.ok(daily.includes("ПРЕДЫДУЩИЙ ВАРИАНТ НЕ ПРИНЯТ"));
assert.ok(daily.includes("holidayPostQualityIssue(lastAiCandidate)"));
assert.ok(daily.includes("verifiedSourceDetails.length < 850"));
assert.ok(daily.includes("Последняя проверка:"));
assert.ok(daily.includes("Ты профессиональный русскоязычный редактор познавательного издания"));
assert.equal((daily.match(/chat_template_kwargs: \{ enable_thinking: false, clear_thinking: true \}/g) || []).length, 4, "Gemma reasoning must be disabled for article, rewrite, editorial polish and caption-fit calls; image mode must not add text-model calls");
assert.ok(daily.includes("Текстовая модель вернула пустой ответ."));
assert.ok(daily.includes('String(error && error.message || "ошибка текстовой модели").slice(0, 650)'), "Keep enough of the provider error to diagnose Cloudflare AI failures");
assert.ok(daily.includes('textAiError ? "Ошибка текстовой модели: " + textAiError'), "Do not truncate the provider error to 100 characters");
assert.ok(daily.includes(".slice(0, 700)"), "Persist a sufficiently complete failure reason for admin diagnostics");
assert.ok(daily.includes("String(row.last_error).slice(0, 680)"), "Show the stored failure reason to the admin without the old 220-character truncation");
assert.ok(!daily.includes("const sentenceList = sourceText.match"));
assert.ok(!daily.includes("kept.join(\" \"));"));


for (const phrase of [
  "Доброе утро! ☀️",
  "Наша ежедневная рубрика «Праздник каждый день»!",
  "Желаем вам отличного дня! 😊",
  "👉 С1Шк9.Сайт | TGK | MAX",
  "https://t.me/dvizhenieschool9"
]) assert.ok(daily.includes(phrase), "Approved daily caption phrase missing: " + phrase);

assert.ok(daily.includes('const IMAGE_MODEL = "@cf/black-forest-labs/flux-2-dev"'));
assert.ok(daily.includes("env.AI.run(IMAGE_MODEL, {"));
assert.ok(daily.includes("multipart: {"));
assert.ok(daily.includes('form.append("steps", "12")'));
assert.ok(daily.includes('form.append("guidance", "4")'));
assert.ok(daily.includes("generateVerifiedHolidayIllustration"));
assert.ok(daily.includes("AI illustration generation unavailable"));
assert.ok(daily.includes("return holidaySvgDataUrl(holidayQuotaFallbackSvg(title, description, subject))"));
assert.ok(daily.includes('base64.startsWith("iVBORw0KGgo")'));
assert.ok(daily.includes('base64.startsWith("/9j/")'));
assert.ok(daily.includes('base64.startsWith("UklGR")'));
assert.ok(daily.includes('let imageMime = ""'));
assert.ok(daily.includes('"data:" + imageMime + ";base64," + base64'));

assert.ok(daily.includes("const illustrationSubject = holidayIllustrationSubjectForTitle("));
assert.ok(daily.includes("chosen = force"));
assert.ok(daily.includes("automatic_draft_last_run_date"));
assert.ok(daily.includes("for (const candidate of safeList.slice(0, 4))"));
assert.ok(daily.includes("details.length >= 700"));
assert.ok(daily.includes("workersAiQuotaExhausted"));
assert.ok(daily.includes("sourceBackedHolidayFallback"));
assert.ok(daily.includes('stage = "sources"'));
assert.ok(daily.includes('"calendar-fetch": [4'));
assert.ok(daily.includes('"calendar-confirmed": [15'));
assert.ok(daily.includes('"source-probe-done-4": [38'));
assert.ok(daily.includes('"text-ai-result-4": [77'));
assert.ok(daily.includes("общий лимит Cloudflare Workers AI"));
assert.ok(daily.includes("!isQualityHolidayPostBody(body) && !workersAiQuotaExhausted"));
assert.ok(daily.includes("if (/daily free allocation|used up.*allocation|10,000 neurons|quota.*exhaust|neurons.*upgrade/i.test(textAiError)) break"));

assert.ok(daily.includes("Calendar candidates are date-specific and returned in source-page order"));
assert.ok(daily.includes('deleteMessage", { chat_id: String(chat.id), message_id: q.message.message_id'));
assert.ok(!daily.includes("Передать шаблон для настройки"));
const redoBlock = daily.slice(daily.indexOf('if (action === "redoimage")'), daily.indexOf('if (action === "skip")'));
assert.ok(redoBlock.includes('holidayIllustrationSubjectForTitle('));
assert.ok(!redoBlock.includes('env.AI.run(TEXT_MODEL'));
assert.ok(!redoBlock.includes('Не удалось определить сюжет иллюстрации'));

assert.ok(!daily.includes("reviewHolidayIllustration(env, dataUrl"));
assert.ok(daily.includes("imagePrompt = fallbackHolidayIllustrationSubject(chosen.title, chosen.description)"));
assert.ok(daily.includes("for (let attempt = 0; attempt < 1; attempt++)"));
assert.ok(daily.includes("const footerPlain = \"👉 С1Шк9.Сайт | TGK | MAX\""));
assert.ok(daily.includes('captionHtml = captionPlain.endsWith(footerPlain)'));
assert.ok(daily.includes('<a href="https://s1sch9.github.io/">С1Шк9.Сайт</a>'));
assert.ok(daily.includes('<a href="https://t.me/dvizhenieschool9">TGK</a>'));
assert.ok(daily.includes('<a href="https://max.ru/join/R9RTsj6Z4VcAem7B3TH7kAKDHbU3Wkm5WuoYiXOxteI">MAX</a>'));

assert.ok(daily.includes("findCommonsHolidayIllustration(env, title, description, subject)"));
const commonsBlock = daily.slice(daily.indexOf("async function findCommonsHolidayIllustration"), daily.indexOf("async function generateVerifiedHolidayIllustration"));
assert.ok(commonsBlock.includes("Skip AI vision review"));
assert.ok(!commonsBlock.includes("reviewHolidayIllustration(env"));

assert.ok(daily.includes("Wikimedia Commons"));
assert.ok(daily.includes("public domain|cc0|creative commons zero"));

assert.ok(daily.includes("semi-realistic hand-painted editorial artwork"));
assert.ok(daily.includes("background:#fbfaff"));
assert.ok(daily.includes("background:#f0eef8"));
assert.ok(daily.includes("background:#f8edf1"));
assert.ok(daily.includes("opacity:.045"));
assert.ok(daily.includes("opacity:.055"));


assert.ok(!daily.includes("seed:"));
assert.ok(daily.includes("holidayIllustrationSubjectForTitle(chosen.title, chosen.description, body, imagePrompt)"));
const recordsSubject = holidayIllustrationSubjectForTitle("Всемирный день рекордов Гиннесса", "", "", "three children at school");
assert.match(recordsSubject, /golden trophy/);
assert.match(recordsSubject, /open, deep-navy record book/);
assert.match(recordsSubject, /No people/);
assert.ok(!recordsSubject.includes("children"));
const quotaChildren = holidayQuotaFallbackSvg("Всемирный день ребёнка");
assert.match(quotaChildren, /cx="145" cy="125"/);
assert.doesNotMatch(quotaChildren, /cx="250" cy="250" r="170"/);
const quotaScience = holidayQuotaFallbackSvg("День науки");
assert.match(quotaScience, /<svg/);
assert.match(quotaScience, /ellipse/);
assert.doesNotMatch(quotaScience, /<text\\b|<foreignObject\\b/);
const quotaBook = holidayQuotaFallbackSvg("День книги");
assert.match(quotaBook, /M78 160/);
const quotaMusic = holidayQuotaFallbackSvg("День музыки");
assert.match(quotaMusic, /M302 110/);
const guinnessSvg = guinnessIllustrationSvg();
assert.match(guinnessSvg, /<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
assert.match(guinnessSvg, /linearGradient id="gold"/);
assert.match(guinnessSvg, /linearGradient id="cover"/);
assert.doesNotMatch(guinnessSvg, /<text\b|<foreignObject\b|letter|Guinness|World Records/i);
assert.match(guinnessSvg, /M178 91/);
assert.match(guinnessSvg, /M91 333/);

assert.ok(daily.includes("renderHolidayTemplate(template, dateForImage, chosen.title, illustrationDataUrl, body)"));
assert.ok(daily.includes("SELECT mime_type, content_base64 FROM daily_holiday_assets WHERE key = 'template'"));
assert.ok(daily.includes("holidayTemplateDimensions(templateBytes, templateMime)"));
assert.ok(daily.includes("top:414px;width:1180px;height:154px"));
assert.ok(daily.includes("top:696px;width:1390px;height:332px"));
assert.ok(daily.includes("async function saveCustomIllustrationFromTelegram"));
assert.ok(daily.includes("key = 'next_illustration'"));
assert.ok(daily.includes("colorType !== 6 && colorType !== 4"));
assert.ok(daily.includes("data:image/png;base64,"));
assert.ok(daily.includes("Предыдущий предпросмотр отключён"));
assert.ok(daily.includes("в следующем черновике вместо AI-картинки"));
assert.ok(daily.includes("Прозрачный PNG"));

assert.ok(daily.includes("left:820px;top:205px;width:360px;height:360px"));
assert.ok(daily.includes("ВАЖЕН</div><div style=\"display:flex\">КАЖДЫЙ!"));
assert.ok(daily.includes("left:69px;top:585px"));

assert.ok(daily.includes("attempt < 4"));
assert.ok(daily.includes("left:72px;top:' + (346 + index * lineHeight)"));
assert.ok(daily.includes("left:72px;top:205px;width:680px;height:62px"));
assert.ok(daily.includes("СОВЕТ ПЕРВЫХ</div><div style=\"display:flex\">ШКОЛЫ №9"));
assert.ok(daily.includes("ПРАЗДНИК</div><div style=\"display:flex\">КАЖДЫЙ ДЕНЬ"));
assert.ok(daily.includes("official-logo.svg"));
assert.ok(daily.includes("gerb.png"));
assert.ok(daily.includes("border:2.5px solid #21145f;border-radius:31px"));
assert.ok(daily.includes("mix-blend-mode:multiply"));


assert.ok(daily.includes("font-family:Georgia,Times New Roman,serif"));
assert.ok(daily.includes("const TEXT_MODEL = \"@cf/google/gemma-4-26b-a4b-it\""));
assert.ok(daily.includes("AI_TIMEOUT_MS = 60000"));
assert.ok(daily.includes("const shortPhotoCaption = ["));
assert.ok(daily.includes("form.append(\"caption\", shortPhotoCaption)"));
assert.ok(daily.includes('bind("full_text_message:" + date, String(fullPostSent.message_id))'));
assert.ok(daily.includes('bind("full_text_message:" + date, String(sent.message_id))'));
assert.ok(daily.includes("const bodyBudget = 1000 - fixedCaptionLength"));
assert.ok(daily.includes("if (isQualityHolidayPostBody(candidate) && candidate.length <= bodyBudget) compactBody = candidate"));
assert.ok(daily.includes("Never clip a sentence or paragraph"));
assert.ok(daily.includes('photo: photo.file_id,'));
assert.ok(daily.includes('caption: captionRow.value,'));
assert.ok(daily.includes('await tg(env, "sendPhoto", {'));
assert.ok(daily.includes('await tg(env, "deleteMessage", { chat_id: adminId, message_id: photoDraft.message_id }'));
assert.ok(daily.includes('await tg(env, "copyMessage", { chat_id: CHANNEL, from_chat_id: adminId, message_id: fullTextMessageId })'));
assert.ok(daily.includes('await tg(env, "copyMessage", { chat_id: CHANNEL, from_chat_id: String(draft.chat_id), message_id: fullTextMessageId })'));
assert.ok(daily.includes("text: postHtml, parse_mode: \"HTML\", disable_web_page_preview: true"));
assert.ok(daily.includes("escapeHtml(body)"));
assert.ok(daily.includes("renderHolidayTemplate(template, dateForImage, chosen.title, illustrationDataUrl, body)"));
assert.match(daily, /Каждый абзац должен содержать 2–3 полноценных предложения/i);
assert.ok(daily.includes("return paragraphs.join"));
assert.ok(daily.includes("if (!isQualityHolidayPostBody(body))"));
assert.ok(daily.includes("Черновик не отправлен"));
assert.ok(daily.includes("В канал ничего не публиковалось."));
assert.ok(daily.includes("A slow unrelated social-photo job"));
assert.ok(daily.includes("manual_draft_status_message_id"));
assert.ok(daily.includes("Опубликовать сейчас"));
assert.ok(daily.includes("Переделать картинку"));
assert.ok(daily.includes("Отклонить"));

assert.ok(social.includes('BRAND + "/official-logo.svg"'));
assert.ok(social.includes('BRAND + "/gerb.png"'));
assert.ok(social.includes("width:1280px;height:720px"));
assert.ok(social.includes("В канал ничего не отправлено"));

console.log("Daily bot smoke tests passed: AI output parsing, text-free illustration prompt, exact branded 16:9 template, Flux request schema, and manual approval flow.");
