// ABOUTME: Определяет поведение справочной для текста, анкеты и квот.
// ABOUTME: Модель может предложить только действие из закрытого словаря; эффекты выполняет сервис.
export const GREETING = 'Привет! Я Брай. Здесь можно узнать, как работает Брай, и подать заявку на гостевой доступ. Переписка сохраняется, её могут просматривать уполномоченные администраторы.';
export const DISABLED = 'Приветственный режим Брая сейчас выключен.';
export const REJECT_FILE = 'В приветственном режиме Брай не принимает файлы. Отправьте текст или аудио до 10 минут.';
export const REJECT_AUDIO = 'В приветственном режиме можно отправлять аудио длительностью до 10 минут.';
export const APPLY_INTRO = 'Ваши ответы помогут сделать персонального агента полезнее.';
export const QUESTIONS = {
 occupation: 'Чем вы занимаетесь?',
 purpose: 'Для чего вам нужен персональный ИИ-агент?'
};

export const QUESTIONNAIRE_VERSION = 2;
const QUESTION_DETAILS = {
 occupation: 'Ответьте в одном-двух предложениях и добавьте конкретную деталь о работе, учёбе, увлечении или текущей ситуации. Например, «Учусь на архитектора и сейчас делаю проект общественного здания».',
 purpose: 'Ответьте в одном-двух предложениях. Опишите задачу и результат, который хотите получить. Например, «Хочу разбирать рабочие письма, чтобы быстрее находить важное и готовить черновики ответов».'
};
const CLARIFICATIONS = {
 occupation: 'Добавьте конкретику, чтобы мы поняли, чем вы сейчас занимаетесь.',
 purpose: 'Пока неясно, в какой задаче вам пригодится ИИ-агент. Назовите хотя бы один конкретный пример.'
};

/** Задаёт один из двух вопросов вместе с примером содержательного ответа. */
export function applicationQuestion(field) {
 return QUESTIONS[field]+'\n\n'+QUESTION_DETAILS[field];
}
const vagueAnswer = /^(?:просто(?: так)?|не знаю|хз|нет|ок|да|никак|неважно|что угодно|без разницы|для всего|не скажу|не знаю зачем)$/u;
const vaguePurpose = /^(?:интересно|из любопытства|хочу попробовать|попробовать|для уч[её]бы|для работы)$/u;
const vagueOccupation = /^(?:ничем(?: не занимаюсь)?(?: сплю)?|сплю|я (?:студент(?:ка)?|учусь|работаю|пенсионер(?:ка)?))$/u;
const formWords = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();

/** Отклоняет пустые и известные ответы-заглушки до записи в анкету. */
export function hasApplicationAnswer(field, value) {
 if(typeof value!=='string')return false;
 const words=formWords(value);
 const hasDetail=words.split(' ').filter(word=>/\p{L}/u.test(word)).length>1;
 return hasDetail && !vagueAnswer.test(words) && !(field==='occupation'?vagueOccupation:vaguePurpose).test(words);
}

/** Возвращает пояснение с примером. Одиночный или повторённый вопрос заменяется подсказкой. */
export function applicationClarification(field, explanation, input) {
 const words=formWords(explanation);
 const hasExample=/(?:^| )например .+/u.test(words);
 return hasExample && !words.includes(formWords(QUESTIONS[field]))
  && words!==formWords(input) ? explanation.trim() : CLARIFICATIONS[field]+' '+QUESTION_DETAILS[field];
}

export const ACTIONS = ['answer', 'voice-on', 'voice-off', 'referral', 'apply', 'question', 'image'];
const NO_DIRECT_REQUEST = new Set(['voice-on','voice-off','referral','apply','question']);

export const OUTPUT_SCHEMA = {
 type:'object', additionalProperties:false, required:['action','text','valid'],
 properties:{action:{type:'string',enum:ACTIONS},text:{type:'string'},valid:{type:'boolean'}}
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
