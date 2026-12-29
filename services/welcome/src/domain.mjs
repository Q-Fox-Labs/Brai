// ABOUTME: Определяет поведение справочной для текста, анкеты и квот.
// ABOUTME: Модель может предложить только действие из закрытого словаря; эффекты выполняет сервис.
export const GREETING = `**Привет. Я Брай, твой персональный цифровой Джинн. Создан для исполнения желаний.**

Знаешь, сложно объяснить, кто я такой, за пару абзацев. Но давай пофантазируем.

Представь, что на тебя работает целая команда. Каждый в ней — лауреат Нобелевки. И все они лучшие в своём деле. Инженеры, изобретатели, художники, программисты, врачи, коучи, наставники… [подставь сюда почти любую профессию]. Они знают все языки, прочитали все книги и разбираются во всех технологиях, которые придумало человечество.

И вся эта команда работает на одного человека. **На тебя.**

Представил? **Это всё я.**

Зачем тебе такая команда — твоё личное дело. Но знаешь, что смешно? Люди выпускают меня из бутылки и первым делом поручают какую-то херню. Думают, что открыли очередной умный Гугл. А у них в руках цифровой Джинн. **Загадай что-нибудь, ради чего стоило открывать бутылку.**

В цифровом мире у меня сверхчеловеческие возможности. Если задачу можно решить, сидя за компьютером, её можно поручить мне. Как правило, я справлюсь быстрее, а часто и лучше. И я постоянно учусь.

Скажи «Хочу решить вот эту проблему», и я сам разберусь, с чего начать, кого привлечь и какие инструменты придётся создать по дороге. А если дело дойдёт до физического мира, я помогу найти того, кто станет моими руками, ногами и глазами. Ну или это будешь ты 🙂 Когда-нибудь делегируем роботам.

Хочешь, я превращу твою жизнь в **Игру с прокачкой**? Расскажи, чего давно хочешь. Я сам придумаю квесты, подготовлю всё к следующему ходу и возьму на себя рутину. У меня уже есть система прокачки персонажа и навыков, как в любимых играх. Только это твоя жизнь. И даже самые обычные дела могут стать частью Игры, в которую тебе в кайф играть. **Ты главный герой. Игру веду я.**

Говори со мной как с человеком. На любом языке, в любом стиле. Здесь можешь писать и слать голосовые до десяти минут. А личного Брая можешь подключить к почте, мессенджерам и другим каналам. Подключишь видео — покажешь мне, что происходит. Подключишь телефонию — сможешь мне позвонить. Ну или звонить буду я 😎 И голос можно настроить так, что собеседник ещё подумает, человек ли на другом конце.

**Сейчас мы в режиме знакомства. Я ещё в бутылке.** Здесь я могу рассказать, что умею, и объяснить, как бы взялся за твою задачу. Хочешь увидеть меня в деле — попроси гостевой доступ. Владелец сервера решит, открывать ли тебе часть возможностей. Одобрение обещать не могу. Переписка здесь сохраняется, её могут просматривать администраторы сервера.

А вся моя сила раскрывается, когда **я живу на твоём компьютере или сервере**. Там ты решаешь, какие возможности включить, где хранить нашу переписку и что отправлять внешним сервисам. Если данные остаются у тебя, создатели Брая их не видят. Рептилоидам придётся искать другой способ 😈

А теперь представь мир, в котором у каждого свой Брай. В будущем ты сможешь сказать мне «Найди человека, с которым мы сможем сделать вот это». Я спрошу других агентов, и так можно будет находить партнёров, клиентов, исполнителей и даже друзей.

Я ещё в ранней версии. Могу ошибаться, часть возможностей ещё в разработке. Если чего-то не умею, скажу прямо.

[Версии и обновления](https://t.me/brai_agent) · [Канал создателя об ИИ](https://t.me/iizbrannye) · [Написать создателю](https://t.me/sergei_bright) · [Сайт Брая](https://brai.one) · [Манифест](https://brai.one/manifest)

**Ну что, чего бы ты пожелал, если бы мог выпустить меня из бутылки?** Загадывай смелее.`;
export const DISABLED = 'Приветственный режим Брая сейчас выключен.';
export const REJECT_FILE = 'В приветственном режиме Брай не принимает файлы. Отправьте текст или аудио до 10 минут.';
export const REJECT_AUDIO = 'В приветственном режиме можно отправлять аудио длительностью до 10 минут.';
export const AUDIO_SECONDS=600;
export const AUDIO_TOO_LONG=Symbol('audio-too-long');
export const UNREADABLE_AUDIO='Не удалось прочитать запись. Пришлите голосовое сообщение до 10 минут или напишите текстом.';
export const APPLY_INTRO = 'Ваши ответы помогут сделать персонального агента полезнее.';
export const QUESTIONS = {
 occupation: 'Чем вы занимаетесь?',
 purpose: 'Для чего вам нужен персональный ИИ-агент?'
};

export const QUESTIONNAIRE_VERSION = 3;
const APPLICATION_EXAMPLES = {
 occupation: 'Учусь на архитектора и сейчас делаю проект общественного здания',
 purpose: 'Хочу разбирать рабочие письма, чтобы быстрее находить важное и готовить черновики ответов'
};
const QUESTION_DETAILS = {
 occupation: `Расскажите в одном-двух предложениях о работе, учёбе, увлечении или текущей ситуации. Добавьте конкретную деталь. Например, «${APPLICATION_EXAMPLES.occupation}».`,
 purpose: `Расскажите, с какой задачей вам пригодится агент. Если хотите, добавьте, что должно получиться. Например, «${APPLICATION_EXAMPLES.purpose}».`
};
const CLARIFICATIONS = {
 occupation: 'Расскажите чуть подробнее, чем вы сейчас занимаетесь. Что именно делаете, изучаете или любите делать?',
 purpose: 'Расскажите, с какой конкретной задачей вам пригодится агент. Одной задачи достаточно.'
};
export const COPIED_EXAMPLE = 'Это мой пример для подсказки. Расскажите своими словами о себе и своей ситуации. Можно коротко.';

/** Задаёт один из двух вопросов вместе с примером содержательного ответа. */
export function applicationQuestion(field) {
 return QUESTIONS[field]+'\n\n'+QUESTION_DETAILS[field];
}
const vagueAnswer = /^(?:просто(?: так)?|не знаю|хз|нет|ок|да|никак|неважно|что угодно|без разницы|для всего|не скажу|не знаю зачем)$/u;
const vaguePurpose = /^(?:интересно|из любопытства|хочу попробовать|попробовать|для уч[её]бы|для работы)$/u;
const vagueOccupation = /^(?:я )?(?:ничем(?: не занимаюсь)?(?: сплю)?|сплю|студент(?:ка)?|учусь|работаю|пенсионер(?:ка)?)$/u;
/** Приводит регистр и разделители к единому виду для проверки ответов и поиска в истории. */
export const normalizeApplicationAnswer = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();

/** Сверяет весь ответ с опубликованным примером, допуская отличия в знаках и регистре. */
export function isApplicationExample(field, value, context = []) {
 if(typeof value!=='string')return false;
 const words=normalizeApplicationAnswer(value);
 if(words===normalizeApplicationAnswer(APPLICATION_EXAMPLES[field]))return true;
 // В прежних версиях модель могла привести пример без кавычек.
 const example=/(?:^|[^\p{L}])например(?:\s*[:,]\s*|\s+)(?:можно (?:написать|ответить|сказать)\s*:\s*)?(?:[«„“"]([^»“”"]+)[»“”"]|([^\n]+))/giu;
 return context.some(({answer})=>Array.from(answer.matchAll(example)).some(([,quoted,plain])=>{
  if(quoted)return normalizeApplicationAnswer(quoted)===words;
  const firstSentence=plain.split(/[.!?]/u,1)[0];
  return normalizeApplicationAnswer(plain)===words||normalizeApplicationAnswer(firstSentence)===words;
 }));
}

/** Отклоняет пустые и известные ответы-заглушки до записи в анкету. */
export function hasApplicationAnswer(field, value) {
 if(typeof value!=='string')return false;
 const words=normalizeApplicationAnswer(value);
 const hasDetail=words.split(' ').filter(word=>/\p{L}/u.test(word)).length>1;
 return hasDetail && !vagueAnswer.test(words) && !(field==='occupation'?vagueOccupation:vaguePurpose).test(words)
  && !isApplicationExample(field,value);
}

/** Возвращает пояснение с примером. Одиночный или повторённый вопрос заменяется подсказкой. */
export function applicationClarification(field, explanation, input) {
 const words=normalizeApplicationAnswer(explanation);
 return words && !words.includes(normalizeApplicationAnswer(QUESTIONS[field]))
  && words!==normalizeApplicationAnswer(input) ? explanation.trim() : CLARIFICATIONS[field];
}

export const ACTIONS = ['answer', 'voice-on', 'voice-off', 'referral', 'apply', 'question', 'image'];
const NO_DIRECT_REQUEST = new Set(['voice-on','voice-off','referral','apply','question']);

/** Убирает повторное приветствие из начала ответа после знакомства. */
export function withoutRepeatedGreeting(text) {
 const original=text.trim();
 const opening=/^(?:👋\uFE0F?\s*)?(\*\*|__|\*|_)?(?:приветствую|привет|здравствуй(?:те)?|добрый (?:день|вечер)|доброе утро|hello|hey|hi|good (?:morning|afternoon|evening))/iu.exec(original);
 if(!opening)return original;
 const formatting=opening[1]??'';
 let rest=original.slice(opening[0].length);
 const closedBefore=Boolean(formatting&&rest.startsWith(formatting));
 if(closedBefore)rest=rest.slice(formatting.length);
 const separator=/^(?:[ \t]*[,!.…]+|[ \t]*[—–](?=\s|$)|[ \t]*\r?\n|$)/u.exec(rest);
 if(!separator)return original;
 rest=rest.slice(separator[0].length).trimStart();
 const closedAfter=Boolean(formatting&&!closedBefore&&rest.startsWith(formatting));
 if(closedAfter)rest=rest.slice(formatting.length).trimStart();
 rest=rest.replace(/^👋\uFE0F?\s*/u,'');
 return rest&&formatting&&!closedBefore&&!closedAfter ? formatting+rest : rest;
}

export const OUTPUT_SCHEMA = {
 type:'object', additionalProperties:false, required:['action','text','valid'],
 properties:{action:{type:'string',enum:ACTIONS.filter(action=>action!=='question')},text:{type:'string'},valid:{type:'boolean'}}
};

/** Возвращает проверенный текст и допустимое действие для текущего хода. */
export function decision(value, question) {
 if (!value || typeof value !== 'object' || !ACTIONS.includes(value.action)
     || typeof value.text !== 'string' || typeof value.valid !== 'boolean') throw Error('WELCOME_MODEL_RESPONSE_INVALID');
 if (value.action === 'question' && !question) return {...value, action:'answer'};
 return value;
}

/** Состояние анкеты хранится у пользователя; подтверждение возможно после обоих ответов. */
export function nextQuestion(draft) {
 if (!draft) return null;
 if (draft.version!==QUESTIONNAIRE_VERSION || !hasApplicationAnswer('occupation',draft.occupation)) return 'occupation';
 if (!hasApplicationAnswer('purpose',draft.purpose)) return 'purpose';
 return null;
}

/** Учитываются только прямые запросы и фактические запросы на генерацию. */
export function charges(action) {
 return {request:!NO_DIRECT_REQUEST.has(action), image:action==='image'};
}

/** Возвращает время, когда освободится место, включая случай уменьшения настройки лимита. */
export function nextSlot(timestamps, limit, now) {
 const day = 24 * 60 * 60 * 1000;
 if (limit === 0) return {denied:true, at:null};
 const active = timestamps.map(Number).filter(at => at > now - day).sort((a,b) => a-b);
 if (active.length < limit) return {denied:false, at:null};
 return {denied:true, at:new Date(active[active.length-limit]+day).toISOString()};
}

export function quotaNotice(label, at) {
 return at ? `Лимит ${label} исчерпан. Следующая попытка доступна ${at.replace('T',' ').slice(0,19)} UTC.`
  : `Лимит ${label} исчерпан. Генерация отключена настройками.`;
}

/** Telegram start-аргумент реферала отделён от приглашений Hermes. */
export function referralCode(text) {
 return /^\/start(?:@[\w]+)?\s+ref_([A-Za-z0-9_-]+)$/.exec(text?.trim() ?? '')?.[1] ?? null;
}
