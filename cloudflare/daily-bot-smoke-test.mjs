import assert from "node:assert/strict";
import fs from "node:fs";
import { buildHolidayIllustrationPrompt, parseHolidayIllustrationVerdict, holidayIllustrationVerdictDiagnostic, fallbackHolidayIllustrationSubject, holidayIllustrationSubjectForTitle, guinnessIllustrationSvg, holidayQuotaFallbackSvg, cleanHolidaySourceText, normalizeHolidayTitle, childDayBody, fitTelegramCaptionBody, modelText, holidayArticleParagraphs, holidayPostQualityIssue, isQualityHolidayPostBody, cleanHolidayPostBody, holidayArticleText, holidayGreetingConfig, replaceHolidayGreetingHtml } from "./daily-holidays.js";

assert.deepEqual(holidayGreetingConfig("morning"), {
  mode: "morning",
  opening: "Доброе утро ✨",
  closing: "Желаем вам отличного дня! 😊"
});
assert.deepEqual(holidayGreetingConfig("day"), {
  mode: "day",
  opening: "Добрый день ☀️",
  closing: "Желаем хорошего настроения! 😊"
});
assert.deepEqual(holidayGreetingConfig("evening"), {
  mode: "evening",
  opening: "Добрый вечер 🌙",
  closing: "Желаем хорошего настроения! 😊"
});
assert.equal(holidayGreetingConfig("unknown").mode, "morning", "unknown or missing saved preferences must safely default to the original morning greeting");
assert.equal(
  replaceHolidayGreetingHtml("<b>Доброе утро ✨</b>\\n\\nТекст\\n\\nЖелаем вам отличного дня! 😊", "evening"),
  "<b>Добрый вечер 🌙</b>\\n\\nТекст\\n\\nЖелаем хорошего настроения! 😊"
);
assert.equal(
  replaceHolidayGreetingHtml("<b>Добрый день ☀️</b>\\n\\nТекст\\n\\nЖелаем хорошего настроения! 😊", "morning"),
  "<b>Доброе утро ✨</b>\\n\\nТекст\\n\\nЖелаем вам отличного дня! 😊"
);


const sample = {
  selected_index: 1,
  body: "Первый абзац о празднике.\\n\\nВторой абзац с интересным фактом.",
  image_prompt: "A cheerful school child holding a small paper star"
};

assert.equal(modelText({ response: sample }), JSON.stringify(sample));
assert.equal(parseHolidayIllustrationVerdict({ answer: "MATCH_NO_TEXT" }), "match");
assert.equal(parseHolidayIllustrationVerdict({ metrics: { answer: "MATCH_NO_TEXT" } }), "match");
assert.equal(parseHolidayIllustrationVerdict({ metrics: { answer: "MISMATCH" } }), "reject");
assert.equal(parseHolidayIllustrationVerdict({ answer: "MISMATCH" }), "reject");
assert.equal(parseHolidayIllustrationVerdict({ answer: "MATCH_WITH_TEXT" }), "reject");
assert.equal(parseHolidayIllustrationVerdict({ answer: "The image seems relevant." }), null);
assert.equal(parseHolidayIllustrationVerdict({ answer: "MATCH_NO_TEXT MISMATCH" }), null);
assert.equal(parseHolidayIllustrationVerdict({ response: "match_no_text" }), "match");
assert.equal(parseHolidayIllustrationVerdict({ answer: "MATCH_NO_TEXT — изображение соответствует теме, текста нет." }), null);
assert.equal(parseHolidayIllustrationVerdict({ answer: "MISMATCH — изображение не соответствует теме." }), null);
assert.equal(parseHolidayIllustrationVerdict({ answer: "MATCH_NO_TEXT MISMATCH" }), null);
assert.equal(parseHolidayIllustrationVerdict({ answer: "The image looks good and relevant." }), null);
assert.equal(parseHolidayIllustrationVerdict({ result: { answer: "MATCH_NO_TEXT" } }), "match");
assert.equal(parseHolidayIllustrationVerdict({ response: { result: { answer: "Verdict: MATCH_NO_TEXT." } } }), null);
assert.equal(parseHolidayIllustrationVerdict(JSON.stringify({ answer: "MISMATCH" })), "reject");
assert.equal(parseHolidayIllustrationVerdict({ answer: "MATCH_NO_TEXT MISMATCH" }), null);
assert.equal(parseHolidayIllustrationVerdict({ answer: "The image is appropriate; MATCH_NO_TEXT" }), null);
assert.equal(holidayIllustrationVerdictDiagnostic({ answer: "The model returned a natural-language explanation." }), "The model returned a natural-language explanation.");
assert.equal(holidayIllustrationVerdictDiagnostic({ response: { result: { answer: "MISMATCH — unrelated image." } } }), "MISMATCH — unrelated image.");
assert.equal(holidayIllustrationVerdictDiagnostic({ metrics: { answer: "MATCH_NO_TEXT — verified." } }), "MATCH_NO_TEXT — verified.");
assert.equal(holidayIllustrationVerdictDiagnostic(null), "пустой ответ");
const dailySource = fs.readFileSync(new URL("./daily-holidays.js", import.meta.url), "utf8");
assert.match(dailySource, /max_tokens: maxTokens,/);
assert.match(dailySource, /Reinspect this same illustration independently/);
assert.match(dailySource, /NO_VISIBLE_TEXT/);
assert.match(dailySource, /VISIBLE_TEXT:/);
assert.match(dailySource, /Do not invent or infer text/);
assert.match(dailySource, /deliberate text-like pseudo-writing/);
assert.match(dailySource, /Повторная проверка текста на иллюстрации/);
assert.match(dailySource, /MAX_ILLUSTRATION_ATTEMPTS = 2/);
assert.match(dailySource, /HOLIDAY_IMAGE_REJECTED/);
assert.match(dailySource, /await verifyHolidayIllustration\(env, title, illustrationDataUrl, description, subject\)/, "generated images must pass the verifier with their visual brief");
assert.match(dailySource, /Output exactly ONE bare token and nothing else/);
assert.match(dailySource, /Do not explain, quote these instructions, or repeat the token definitions/);
assert.match(dailySource, /runVisionQuery\(recheckQuestion, 32, "Повторная проверка соответствия предмета"\)/, "the contextual recheck must not truncate its verdict");
assert.match(dailySource, /Do not repeat the holiday name, describe the image, explain, or quote this prompt/);
assert.match(dailySource, /Accept only a bare verdict, never a token quoted or echoed inside an explanation/);
assert.match(dailySource, /Required visual brief:/);
assert.match(dailySource, /only if the required subject is clearly and unmistakably visible AND there is no visible text/);
assert.match(dailySource, /error.code = "HOLIDAY_IMAGE_REJECTED";/);
assert.doesNotMatch(dailySource, /await verifyHolidayIllustration\(env, title, illustrationDataUrl, "", illustrationSubject\)/, "regenerated images must not be verified twice");
assert.match(dailySource, /generating a fresh composition/);
assert.match(dailySource, /Create a genuinely different, simpler composition/);
assert.doesNotMatch(dailySource, /character-focused adjudication/);
assert.match(dailySource, /The required subject is several clearly recognizable caramel candies/);
assert.match(dailySource, /A Christmas tree, flags, Russian symbols, gifts, ornaments, or any unrelated celebration scene do NOT match caramel candies/);
assert.match(dailySource, /MATCH_NO_TEXT means the exact required subject is clearly recognizable/);
assert.match(dailySource, /a country flag, national symbol, generic celebration, or loosely associated theme is not a substitute/);
assert.match(dailySource, /The required subject is several clearly recognizable caramel candies/);
assert.match(dailySource, /A Christmas tree, flags, Russian symbols, gifts, ornaments, or any unrelated celebration scene do NOT match caramel candies/);
assert.match(dailySource, /MATCH_NO_TEXT means the exact required subject is clearly recognizable/);
assert.match(dailySource, /a country flag, national symbol, generic celebration, or loosely associated theme is not a substitute/);
assert.match(dailySource, /no key ring, loop, chain, tag/i);

assert.match(dailySource, /const TEXT_MODEL = "@cf\/google\/gemma-4-26b-a4b-it";/);
assert.match(dailySource, /const AI_TIMEOUT_MS = 60000;/);
assert.match(dailySource, /greetingedit:/);
assert.match(dailySource, /greetingdraft:/);
assert.match(dailySource, /editMessageCaption/);
assert.match(dailySource, /editMessageText/);
assert.match(dailySource, /🌤 Изменить приветствие/);

assert.match(dailySource, /key = 'holiday_greeting'/, "greeting choice must persist between bot restarts");
assert.match(dailySource, /greeting:set:(morning|day|evening)/, "the bot must expose all three greeting choices");
assert.match(dailySource, /Желаем хорошего настроения! 😊/);
assert.match(dailySource, /🌤 приветствие/);
assert.match(dailySource, /const editorialFixedParts = \[\s*greeting\.opening/);
assert.match(dailySource, /const fixedCaptionParts = \[\s*greeting\.opening/);
assert.match(dailySource, /const postParts = \[\s*greeting\.opening/);
assert.match(dailySource, /escapeHtml\(greeting\.opening\)/);
assert.match(dailySource, /escapeHtml\(greeting\.closing\)/);

assert.match(dailySource, /async function loadSavedHolidayTemplate\(env\)/, "every rendering path must load the canonical stored winter template");
assert.ok((dailySource.match(/loadSavedHolidayTemplate\(env\)/g) || []).length >= 4, "initial draft, regenerate-image and user-upload replacement paths must preserve the template");
assert.doesNotMatch(dailySource, /renderHolidayTemplate\(null/, "no path may silently fall back to the frameless plain renderer");
assert.match(dailySource, /Оригинальный зимний шаблон не найден[\s\S]{0,180}Отправка карточки без синей рамки и зимнего оформления запрещена/, "missing template must fail closed instead of emitting a stripped card");

assert.ok(dailySource.includes("env.AI.run(TEXT_MODEL"), "holiday article generation must use the configured Workers AI model");
assert.equal(modelText({ choices: [{ message: { content: JSON.stringify(sample) } }] }), JSON.stringify(sample));
assert.equal(modelText({ choices: [{ message: { content: "Текст статьи", refusal: null } }], usage: { completion_tokens: 20 } }), "Текст статьи");
assert.equal(modelText({ choices: [{ message: { content: [{ type: "text", text: JSON.stringify(sample) }] } }] }), JSON.stringify(sample));
assert.equal(modelText({ output: [{ content: [{ type: "output_text", text: JSON.stringify(sample) }] }] }), JSON.stringify(sample));
assert.equal(modelText(JSON.stringify(sample)), JSON.stringify(sample));
assert.equal(modelText({ response: null, choices: [] }), "");
assert.equal(holidayArticleText({ response: JSON.stringify({ body: "Первое предложение раскрывает тему. Второе предложение добавляет факт.\\n\\nТретье предложение продолжает рассказ. Четвёртое предложение поясняет деталь.\\n\\nПятое предложение связывает тему с настоящим. Шестое предложение завершает мысль." }) }), "Первое предложение раскрывает тему. Второе предложение добавляет факт.\n\nТретье предложение продолжает рассказ. Четвёртое предложение поясняет деталь.\n\nПятое предложение связывает тему с настоящим. Шестое предложение завершает мысль.", "JSON-wrapped model article must be extracted before validation");
assert.equal(fitTelegramCaptionBody("Короткий текст", 100), "Короткий текст");
const sixSentenceArticle = [
  "Этот памятный день появился благодаря инициативе международных организаций и привлёк внимание общества к важной теме.",
  "Его главная идея заключается в том, чтобы каждый человек мог узнать больше о своих возможностях и защищённых правах.",
  "История даты связана с обсуждением общих принципов, которые постепенно получили широкое признание в разных странах.",
  "Особенно интересно, что эти положения повлияли на развитие образовательных программ и общественных инициатив.",
  "Сегодня тематические мероприятия проходят в школах, библиотеках и общественных пространствах, где участники обсуждают реальные примеры.",
  "Такие разговоры помогают лучше понять, как общие идеи воплощаются в повседневных решениях и отношениях между людьми."
].join("\n");
const normalizedSixSentenceArticle = cleanHolidayPostBody(sixSentenceArticle);
assert.equal(normalizedSixSentenceArticle.split(/\n\n/).length, 3, "six single-line sentences must be regrouped into three paragraphs");
assert.equal(holidayPostQualityIssue(normalizedSixSentenceArticle), "", "normalized three-paragraph article must satisfy editorial structure and length");
const unevenArticle = "Первое предложение раскрывает основную тему и объясняет её смысл. Второе предложение добавляет проверенную историческую деталь.\nТретье предложение продолжает рассказ и связывает факты между собой.\nЧетвёрто предложение объясняет, почему эта деталь оказалась важной. Пятое предложение показывает её влияние на современную жизнь. Шестое предложение завершает мысль ясным и содержательным выводом.";
assert.equal(cleanHolidayPostBody(unevenArticle).split(/\n\n/).length, 3, "uneven model paragraph breaks must be reflowed");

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
<div class="ad_block"><div style="margin: 0 0 16px 0;"><div id="ad-test"></div></div></div>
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
const conciseEvidenceLedArticle = "Праздник посвящён развитию библиотек и доступности чтения. Его проводят ежегодно в указанную календарём дату.\n\nВ источнике говорится об истории учреждения и первых участниках инициативы. Там же перечислены мероприятия, которые проходят в этот день.\n\nЭти сведения раскрывают содержание праздника без дополнительных исторических предположений.";
assert.ok(isQualityHolidayPostBody(conciseEvidenceLedArticle), "a concise article with three paragraphs and four or more sentences must pass without filler");
assert.match(holidayPostQualityIssue("Один короткий абзац."), /ровно три отдельных абзаца/);
assert.ok(isQualityHolidayPostBody(qualityPost.replace(/\n\n/g, "\n")), "AI output with single line breaks between paragraphs should pass editorial validation");
assert.ok(isQualityHolidayPostBody(qualityPost.replace(/\n\n/g, "\n").replace(/(?<=[.!?])\s+(?=[А-ЯЁ])/g, "\n")), "AI output with each sentence on a separate line should be normalized into three coherent paragraphs");
assert.ok(!isQualityHolidayPostBody("Обрывок.\n\nДень работника свеклосахарной отрасли.\n\nФото: Shutterstock."));
assert.ok(!isQualityHolidayPostBody("«Международный день художника» посвящён теме: 8 декабря отмечается творческий праздник. Эта тема объясняет, почему дата отмечена в календаре.\n\nВ справочном материале отмечается: праздник был учреждён в 2007 году М. Дополнительная деталь: праздник отмечается ежегодно.\n\nПраздник помогает узнать больше о людях и событиях. Он напоминает, почему важно сохранять интерес к этой теме."), "template filler and broken fragments must fail editorial validation");

const pollutedTitle = normalizeHolidayTitle("Всемирный день ребенка /holidays/0/0/106/ Именины Елизавета, Валерий. День работника налоговых органов Российской Федерации");
assert.equal(pollutedTitle, "Всемирный день ребенка");
const pollutedDescription = cleanHolidaySourceText("Праздник напоминает о правах детей и заботе об их благополучии. /holidays/0/0/106/ Именины Елизавета, Валерий. День работника налоговых органов Российской Федерации.");
assert.match(pollutedDescription, /правах детей/);
assert.doesNotMatch(pollutedDescription, /Именины|налоговых органов|holidays/i);
assert.match(childDayBody(), /защите прав детей/);
assert.match(childDayBody(), /учиться, дружить, развиваться/);



const fallbackWithCalendar = fallbackHolidayIllustrationSubject(
  "Международный день семьи",
  "Праздник посвящён семье, заботе и совместному времени родителей и детей."
);
assert.ok(fallbackWithCalendar.length >= 25);
assert.match(fallbackWithCalendar, /Международный день семьи/);
assert.match(fallbackWithCalendar, /its verified meaning is: Праздник посвящён семье/);
const fallbackWithoutDescription = fallbackHolidayIllustrationSubject("День книги", "", "");
assert.ok(fallbackWithoutDescription.length >= 25);
assert.match(fallbackWithoutDescription, /День книги/);

const illustrationPrompt = buildHolidayIllustrationPrompt(
  "Международный день семьи",
  "Праздник семьи",
  "A warm family scene with parents and children spending time together"
);
assert.match(illustrationPrompt, /hand-drawn school-calendar illustration/);
assert.match(illustrationPrompt, /fine coloured-pencil outlines, soft watercolour and gouache shading/);
assert.match(illustrationPrompt, /for the holiday: Международный день семьи/);

assert.match(illustrationPrompt, /SUBJECT:/);
assert.match(illustrationPrompt, /exactly ONE main subject/);
assert.match(illustrationPrompt, /pure flat solid white #FFFFFF only/);
assert.match(illustrationPrompt, /no flags of any country.*village, landscape, room, buildings, scenery/);
assert.match(illustrationPrompt, /text, letters, numbers, signs/);
const teaSubject = holidayIllustrationSubjectForTitle("День чая");
assert.match(teaSubject, /teapot.*teacup.*tea leaves/i);
const teaPrompt = buildHolidayIllustrationPrompt("День чая", "Праздник чая", teaSubject);
assert.match(teaPrompt, /traditional ceramic teapot and one matching teacup/);
assert.match(teaPrompt, /no church, cathedral, building, airplane, vehicle/i);
assert.match(teaPrompt, /absolutely ZERO text of any kind/);
assert.match(teaPrompt, /no words, no letters, no calligraphy, no handwriting/);
const caramelSubject = holidayIllustrationSubjectForTitle("День российской карамели");
assert.match(caramelSubject, /caramel candies.*amber-golden hard caramel sweets/i);
assert.match(caramelSubject, /no.*Christmas decorations.*trees.*gifts/i);
const caramelPrompt = buildHolidayIllustrationPrompt("День российской карамели", "", caramelSubject);
assert.match(caramelPrompt, /caramel candies ONLY/i);
assert.match(caramelPrompt, /broken open.*solid caramel interior/i);
assert.match(caramelPrompt, /No flags, Russian flag, coat of arms, national symbols, Christmas tree/i);
assert.match(caramelPrompt, /Absolutely zero text/i);


const longCaptionBody = "Это первое предложение о празднике. ".repeat(50);
const fittedCaptionBody = fitTelegramCaptionBody(longCaptionBody, 180);
assert.ok(fittedCaptionBody.length <= 180);
assert.ok(/[.!?…]$/.test(fittedCaptionBody));


const daily = fs.readFileSync(new URL("./daily-holidays.js", import.meta.url), "utf8");
const social = fs.readFileSync(new URL("./social-publisher.js", import.meta.url), "utf8");

assert.ok(daily.includes('generator: "search"'));
assert.ok(daily.includes("const bodyPrompt = ["));
assert.ok(daily.includes("СВЯЗНОСТЬ: каждый абзац продолжает предыдущий"));
assert.ok(daily.includes("СТРУКТУРА — РОВНО ТРИ АБЗАЦА"));
assert.ok(daily.includes("Финальная литературная редактура"));
assert.ok(daily.includes("env.AI.run(TEXT_MODEL"));
assert.ok(daily.includes("Недостаток сведений нельзя компенсировать красивыми догадками."));
assert.ok(daily.includes("каждое предложение с датой, именем, местом, историей, причиной, статистикой"));
assert.match(daily, /не добавляй предложения ради достижения минимума/i);
assert.ok(daily.includes('const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";'));
assert.ok(daily.includes("env.AI.run(attempt.model, attempt.input)"), "holiday artwork must use the sequential Cloudflare FLUX model chain");
assert.ok(daily.includes('@cf/black-forest-labs/flux-2-klein-9b'), "failed Schnell generation must retry through the currently hosted FLUX.2 Klein model");
assert.ok(daily.includes("const attempts = [") && daily.includes("for (const attempt of attempts)"), "image generation must have a sequential provider fallback chain");
assert.ok(daily.includes("result.image || result.images && result.images[0]"), "fallback models may return either the image or images field");
assert.ok(daily.includes("model failed; trying configured backup"), "fallback attempts must be logged with model-specific diagnostics");
assert.ok(daily.includes("steps: 8"), "FLUX should use the higher-quality supported step count");
assert.ok(!daily.includes("return holidaySvgDataUrl(holidayQuotaFallbackSvg(title, description, subject))"), "failed image generation must not silently return flat SVG artwork");
assert.ok(daily.includes("refusing unrelated fallback artwork"), "failed FLUX generation must not substitute unrelated artwork");
assert.ok(daily.includes("Причина от Cloudflare: "), "FLUX failures must preserve the provider diagnostic for the admin");
assert.ok(daily.includes("public-domain/CC0 only") || daily.includes("public-domain/CC0 license"));
assert.ok(daily.includes("if (!env.SOVETTG_BOT_TOKEN || !env.TELEGRAM_ADMIN_ID || !env.DB)"));
assert.ok(daily.includes('gsrlimit: "8"'));
assert.ok(daily.includes('item.extract.length >= 280'));
assert.ok(daily.includes("holidayArticleParagraphs(detailHtml)"));
assert.ok(daily.includes("verifiedSourceDetails.length < 850"));
assert.ok(daily.includes("const editorialBodyMax = Math.min(800, editorialBodyBudget - 24);"), "article length must use the available Telegram caption budget without arbitrary truncation");
assert.ok(daily.includes('lastAiCandidate.length > editorialBodyMax ? "текст превышает лимит "'), "failed article generation must report whether the candidate exceeded the caption budget");
assert.ok(daily.includes("body.length > editorialBodyMax"), "overlong AI drafts must be retried or rejected before sending");
assert.ok(daily.includes("editorialBodyMin + \" до \" + editorialBodyMax"), "the AI prompt must receive the computed caption-safe length");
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

assert.ok(daily.includes("generateVerifiedHolidayIllustration"));
assert.ok(daily.includes("verifyHolidayArticleFacts"), "generated article must pass independent fact-check before a draft is sent");
assert.ok(daily.includes("Независимая проверка достоверности статьи"));
assert.ok(daily.includes("unsupported_claims"));
assert.ok(daily.includes("nonsense_or_irrelevant"));
assert.ok(daily.includes('decision !== "PASS" || issues.length'));
assert.ok(daily.includes('await onProgress("fact-check")'));
assert.ok(daily.includes("Черновик заблокирован — публикации не будет."));
assert.ok(daily.includes('callback_data: "changeholiday:" + date'));
assert.ok(daily.includes("await queueManualDraft(env, adminId, localDate())"), "choosing image/text mode should immediately queue today's draft");
assert.ok(daily.includes("Calend.ru orders the date"), "the first suitable calendar entry should be the automatic default");
assert.ok(daily.includes("throw new Error(\"Не удалось создать тематическую авторскую иллюстрацию"), "FLUX failure must stop rather than use unrelated artwork");
assert.ok(!daily.includes("return holidaySvgDataUrl(holidayQuotaFallbackSvg(title, description, subject))"), "flat SVG must not be used as an image fallback");

assert.ok(daily.includes("const illustrationSubject = holidayIllustrationSubjectForTitle("));
assert.ok(daily.includes("chosen = safeList[0]"), "automatic mode should select the lead suitable holiday from the calendar");
assert.ok(daily.includes("automatic_draft_last_run_date"));
assert.match(daily, /const automaticRunDate = localDate\(\);\s*const automaticDate = shiftDate\(automaticRunDate, 1\);/, "the 17:00 automatic draft must target tomorrow");
assert.match(daily, /bind\(automaticRunDate\)\.run\(\)/, "the once-per-day lock must still use the current run date");
assert.ok(daily.includes("for (const candidate of safeList.slice(0, 4))"));
assert.ok(daily.includes("details.length >= 700"));
assert.ok(daily.includes('stage = "sources"'));
assert.ok(daily.includes('"calendar-fetch": [4'));
assert.ok(daily.includes('"calendar-confirmed": [15'));
assert.ok(daily.includes('"source-probe-done-4": [38'));
assert.ok(daily.includes('"text-ai-result-4": [77'));

assert.ok(daily.includes("Calendar candidates are date-specific and returned in source-page order"));
assert.ok(daily.includes('deleteMessage", { chat_id: String(chat.id), message_id: q.message.message_id'));
assert.ok(!daily.includes("Передать шаблон для настройки"));
const redoBlock = daily.slice(daily.indexOf('if (action === "redoimage")'), daily.indexOf('if (action === "skip")'));
assert.ok(redoBlock.includes('holidayIllustrationSubjectForTitle('));
assert.ok(!redoBlock.includes('env.AI.run(TEXT_MODEL'));
assert.ok(!redoBlock.includes('Не удалось определить сюжет иллюстрации'));

assert.ok(!daily.includes("reviewHolidayIllustration(env, dataUrl"));
assert.ok(daily.includes("imagePrompt = fallbackHolidayIllustrationSubject(chosen.title, chosen.description)"));
assert.ok(daily.includes("const footerPlain = \"👉 С1Шк9.Сайт | TGK | MAX\""));
assert.ok(daily.includes('captionHtml = captionPlain.endsWith(footerPlain)'));
assert.ok(daily.includes('<a href="https://s1sch9.github.io/">С1Шк9.Сайт</a>'));
assert.ok(daily.includes('<a href="https://t.me/dvizhenieschool9">TGK</a>'));
assert.ok(daily.includes('<a href="https://max.ru/join/R9RTsj6Z4VcAem7B3TH7kAKDHbU3Wkm5WuoYiXOxteI">MAX</a>'));

const verifiedIllustrationBlock = daily.slice(daily.indexOf("async function generateVerifiedHolidayIllustration"), daily.indexOf("let cachedHolidayAssetsPromise"));
assert.ok(!verifiedIllustrationBlock.includes("findCommonsHolidayIllustration"), "never substitute a loosely related Commons photo for the hand-drawn series");
assert.ok(verifiedIllustrationBlock.includes("refusing unrelated fallback artwork"));

assert.ok(daily.includes("heroGold"));
assert.ok(daily.includes("heroRibbon"));
assert.ok(daily.includes("heroShadow"));
assert.ok(daily.includes("overflow:hidden;background:#fff;font-family:Georgia,Times New Roman,serif"), "new card renderer must use a pure white canvas");
assert.ok(!daily.includes("background:#fbfaff"), "remove the old lavender card background");
assert.ok(!daily.includes("background:#f0eef8"), "remove decorative coloured background circles");
assert.ok(daily.includes("left:' + scale(1490) + 'px;top:' + scale(395) + 'px;width:' + scale(620) + 'px;height:' + scale(620) + 'px;overflow:hidden;border-radius:' + scale(58)"), "illustration must be clipped to the existing picture window at every output size");
assert.ok(daily.includes("The image must contain absolutely ZERO text of any kind"), "generated artwork must not contain lettering");
assert.ok(daily.includes("left:0;top:-25%;width:100%;height:143%;object-fit:fill"), "tea illustration must fill the picture window without exposing old artwork");
assert.ok(daily.includes("const designWidth = 2304"), "template overlay coordinates must use the approved 2304px design canvas");
assert.ok(daily.includes("const renderScale = Math.min(1, 800 / designWidth, 450 / designHeight)"), "template must be rasterized at compact Telegram-ready dimensions");
assert.ok(daily.includes("overflow:hidden;background:transparent"), "template rendering must not add an opaque canvas behind the uploaded artwork");
assert.ok(!daily.includes("background:linear-gradient(90deg,#fffefe"), "do not paint white panels over the original template text areas");
assert.ok(!daily.includes("left:' + scale(1632) + 'px;top:' + scale(430)"), "do not cover the original illustration field with an opaque white mask");
assert.ok(!daily.includes("left:' + scale(1820) + 'px;top:' + scale(970)"), "do not add a white strip under the generated artwork");
assert.ok(!daily.includes("transform:scale(' + renderScale"), "avoid nested oversized canvas transforms that stall workers-og");
assert.ok(!daily.includes("left:1680px;top:455px;width:700px;height:680px;background:#fff"), "do not paint over the original blue frame on the supplied template");
assert.match(holidayIllustrationSubjectForTitle("День Героев Отечества"), /Gold Star medal.*rectangular red moire-ribbon mount/);
assert.match(holidayIllustrationSubjectForTitle("День прав человека"), /white dove.*olive sprig.*balanced blue scale/i);
const realtorSubject = holidayIllustrationSubjectForTitle("День риэлтора в России");
assert.match(realtorSubject, /silver house key/i);
assert.match(realtorSubject, /modern apartment building/i);
assert.match(realtorSubject, /No flags.*no village cottages.*no wooden kiosks/i);
const realtorPrompt = buildHolidayIllustrationPrompt("День риэлтора в России", "", realtorSubject);
assert.match(realtorPrompt, /real-estate agents/i);
assert.match(realtorPrompt, /silver house key/);
assert.match(realtorPrompt, /miniature building is an object, not a background scene/);
assert.doesNotMatch(realtorPrompt, /no buildings, scenery/i);
assert.match(realtorPrompt, /modern apartment building/);
assert.match(realtorPrompt, /No text of any kind/);
assert.match(realtorPrompt, /No flags, flagpoles/);
assert.match(daily, /clearly visible human-readable letters, digits, words, labels, signs, logos, watermarks/);
assert.match(daily, /object contours, key teeth, windows, facade grids, roof lines/);
assert.match(daily, /Do NOT count object contours, key teeth, windows, facade grids/);
assert.match(daily, /silver house key AND one miniature architectural model of a modern apartment building/);
assert.match(daily, /The key must have no key ring, loop, chain, tag/);
const rescuerSubject = holidayIllustrationSubjectForTitle("День спасателя Российской Федерации");
assert.match(rescuerSubject, /adult waist-up figure/i);
assert.match(rescuerSubject, /orange protective helmet/i);
assert.match(rescuerSubject, /No flags.*no gifts/i);
const rescuerPrompt = buildHolidayIllustrationPrompt("День спасателя Российской Федерации", "", rescuerSubject);
assert.match(rescuerPrompt, /Day of the Rescuer of the Russian Federation/i);
assert.match(rescuerPrompt, /one professional adult emergency rescuer/i);
assert.match(rescuerPrompt, /filling about 78 percent of the square/i);
assert.match(rescuerPrompt, /no Russian flag or any other flag/i);
assert.match(dailySource, /maxTitleHeight = 300/);
assert.match(dailySource, /titleLines.length \* titleLineHeight <= maxTitleHeight/);
assert.match(dailySource, /scale\(690 \+ index \* titleLineHeight\)/);
const rightsPrompt = buildHolidayIllustrationPrompt("День прав человека", "Международный день прав человека", holidayIllustrationSubjectForTitle("День прав человека"));
assert.match(rightsPrompt, /one large, unmistakable white dove/i);
assert.match(rightsPrompt, /blue justice scale/i);
assert.match(rightsPrompt, /filling about 78 percent of the square/i);
assert.match(rightsPrompt, /poster layout/i);
const heroesPrompt = buildHolidayIllustrationPrompt("День Героев Отечества", "День памяти Героев Отечества", holidayIllustrationSubjectForTitle("День Героев Отечества"));
assert.match(heroesPrompt, /Flat pure white #FFFFFF background/);
assert.ok(heroesPrompt.length < 1200, "hero prompt must remain concise for FLUX Schnell");
assert.match(heroesPrompt, /historically accurate Gold Star medal of the Hero of the Russian Federation/);
assert.match(heroesPrompt, /rectangular red moire-ribbon mount/);
assert.match(heroesPrompt, /no central portrait, no emblem inside the star/i);
assert.match(heroesPrompt, /no scenery, no village, no buildings, no people/);


assert.ok(!daily.includes("seed:"));
assert.ok(daily.includes('holidayIllustrationSubjectForTitle(chosen.title, chosen.description, "", "")'), "illustration brief must ignore article body and unverified image suggestions");
const familySubject = holidayIllustrationSubjectForTitle("Международный день семьи", "Праздник посвящён заботе родителей о детях.", "", "abstract globe and stars");
assert.match(familySubject, /family group of parents and children/);
assert.doesNotMatch(familySubject, /globe|stars/);
const recordsSubject = holidayIllustrationSubjectForTitle("Всемирный день рекордов Гиннесса", "", "", "three children at school");
assert.match(recordsSubject, /golden trophy/);
assert.match(recordsSubject, /closed, unlettered record book/);
assert.match(recordsSubject, /unmistakably world records/);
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
const artistSubject = holidayIllustrationSubjectForTitle("Международный день художника");
assert.match(artistSubject, /artist|easel|painting/i);
const artistFallback = holidayQuotaFallbackSvg("Международный день художника");
assert.match(artistFallback, /id="canvas"|paintbrush|palette/);
assert.doesNotMatch(artistFallback, /cx="250" cy="250" r="170"/, "International holiday wording must not trigger the generic globe illustration");
const internationalVolunteerFallback = holidayQuotaFallbackSvg("Международный день волонтёра");
assert.doesNotMatch(internationalVolunteerFallback, /cx="250" cy="250" r="170"/, "The word international alone must never trigger a globe");
const guinnessSvg = guinnessIllustrationSvg();
assert.match(guinnessSvg, /<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
assert.match(guinnessSvg, /linearGradient id="gold"/);
assert.match(guinnessSvg, /linearGradient id="cover"/);
assert.doesNotMatch(guinnessSvg, /<text\b|<foreignObject\b|letter|Guinness|World Records/i);
assert.match(guinnessSvg, /M178 91/);
assert.match(guinnessSvg, /M91 333/);

assert.ok(daily.includes("renderHolidayTemplate(safeTemplate, dateForImage, chosen.title, illustrationDataUrl, body)"));
assert.ok(daily.includes("SELECT mime_type, content_base64 FROM daily_holiday_assets WHERE key = 'template'"));
assert.ok(daily.includes("holidayTemplateDimensions(bytes, mime)"), "canonical template loader must validate the original image dimensions");
assert.ok(!daily.includes("top:' + scale(414) + 'px;width:' + scale(1180) + 'px;height:' + scale(154)"), "do not add a white panel behind the date");
assert.ok(!daily.includes("top:' + scale(696) + 'px;width:' + scale(1390) + 'px;height:' + scale(332)"), "do not add a white panel behind the title");
assert.ok(daily.includes("async function saveCustomIllustrationFromTelegram"));
assert.ok(daily.includes("key = 'next_illustration'"));
assert.ok(daily.includes("colorType !== 6 && colorType !== 4"));
assert.ok(daily.includes("data:image/png;base64,"));
assert.ok(daily.includes("Предыдущий предпросмотр отключён"));
assert.ok(daily.includes("в следующем черновике вместо AI-картинки"));
assert.ok(daily.includes("Прозрачный PNG"));

assert.ok(daily.includes("left:790px;top:175px;width:420px;height:420px"), "the hand-drawn illustration gets a larger, borderless white area");
assert.ok(daily.includes("ВАЖЕН</div><div style=\"display:flex\">КАЖДЫЙ!"));
assert.ok(daily.includes("left:69px;top:585px"));

assert.ok(daily.includes("left:72px;top:' + (346 + index * lineHeight)"));
assert.ok(daily.includes("left:72px;top:205px;width:680px;height:62px"));
assert.ok(daily.includes("СОВЕТ ПЕРВЫХ</div><div style=\"display:flex\">ШКОЛЫ №9"));
assert.ok(daily.includes("ПРАЗДНИК</div><div style=\"display:flex\">КАЖДЫЙ ДЕНЬ"));
assert.ok(daily.includes("official-logo.svg"));
assert.ok(daily.includes("gerb.png"));
assert.ok(!daily.includes("border:2.5px solid #21145f;border-radius:31px"), "remove the old illustration frame");
assert.ok(!daily.includes("mix-blend-mode:multiply"), "frame preservation must not depend on unsupported blend compositing");


assert.ok(daily.includes("font-family:Georgia,Times New Roman,serif"));
assert.ok(daily.includes('form.append("caption", postHtml)'), "The complete article must be the photo caption");
assert.ok(!daily.includes("const fullPostSent"), "Image drafts must not send a second text-only post");
assert.ok(daily.includes('bind("full_text_message:" + date, String(sent.message_id))'), "Text-only draft keeps its own message reference");
assert.ok(daily.includes("const bodyBudget = 1000 - fixedCaptionLength"));
assert.ok(daily.includes('photo: photo.file_id,'));
const textPhotoBlock = daily.slice(daily.indexOf("if (photoDraft && waiting"), daily.indexOf('await tg(env, "sendMessage", { chat_id: adminId, text: "📷 Фото получил!'));
assert.ok(textPhotoBlock.includes("caption: captionRow.value,"), "Attach the complete text as the photo caption");
assert.ok(!textPhotoBlock.includes("text: captionRow.value,"), "Do not send the article as a second message");
assert.ok(textPhotoBlock.includes('"full_text_message:" + photoDraft.date'), "Remove the stale text-message reference after replacing it with one photo post");
assert.ok(daily.includes('await tg(env, "sendPhoto", {'));
assert.ok(daily.includes('await tg(env, "deleteMessage", { chat_id: adminId, message_id: photoDraft.message_id }'));
assert.ok(daily.includes('await tg(env, "copyMessage", { chat_id: CHANNEL, from_chat_id: adminId, message_id: fullTextMessageId })'), "Keep backward compatibility for older pending drafts");
assert.ok(daily.includes('await tg(env, "copyMessage", { chat_id: CHANNEL, from_chat_id: String(draft.chat_id), message_id: fullTextMessageId })'), "Keep backward compatibility for older scheduled drafts");
assert.ok(daily.includes('text: postHtml, parse_mode: "HTML", reply_markup: keyboard, disable_web_page_preview: true'), "Text-only mode remains a single complete text message until a photo is attached");
assert.ok(daily.includes("escapeHtml(body)"));
assert.ok(daily.includes("renderHolidayTemplate(safeTemplate, dateForImage, chosen.title, illustrationDataUrl, body)"));
assert.ok(daily.includes("return paragraphs.join"));
assert.ok(daily.includes("if (!isQualityHolidayPostBody(body) || body.length > editorialBodyMax)"), "the final editorial validation must enforce the caption-safe article budget");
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
