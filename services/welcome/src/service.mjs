// ABOUTME: Связывает Telegram, личную переписку, справочную и заявки через узкие порты.
// ABOUTME: Сторона модели возвращает только предложение. Сервис проверяет и применяет операции.
import {randomUUID} from 'node:crypto';
import {APPLY_INTRO, applicationClarification, applicationQuestion, charges, COPIED_EXAMPLE, decision, DISABLED, GREETING, hasApplicationAnswer, nextQuestion, nextSlot, QUESTIONNAIRE_VERSION,
 AUDIO_SECONDS, AUDIO_TOO_LONG, QUESTIONS, quotaNotice, referralCode, REJECT_AUDIO, REJECT_FILE, UNREADABLE_AUDIO, withoutRepeatedGreeting} from './domain.mjs';
import {capture, copiedApplicationExample, saveDraft, submitApplication, usage, withVisitor} from './storage.mjs';
import {speechParts} from './speech.mjs';

const initial = /^\/start(?:@[A-Za-z0-9_]+)?(?:\s|$)/;

/** Стабильный ключ одной темы Telegram, общий для Welcome и гостевого MCP. */
export const dialogueId = event => `telegram:${event.botId}:${event.telegramId}:${event.threadId??0}`;
const origin = (event, phase) => `tg-welcome:${event.botId}:${event.updateId}:${phase}`;
const summary = text => Array.from(text).length>100 ? {summary:Array.from(text).slice(0,100).join('')} : {};
const answer = (text, voice, extras = {}) => ({text,voice,...extras});
const welcomeIdentity = identity => identity?.role==='welcome' && identity.status==='provisioning';

/** Создаёт обработчик Welcome. Auth, MCP, модель, ASR и изображения передаются как порты. */
export function createWelcome(ports) {
 const {pool, auth, dialogues, model, transcribe, image, synthesize, botName} = ports;

 async function openDraft(db,visitor,settings){
  const previous=visitor.questionnaire;
  if(previous?.version===QUESTIONNAIRE_VERSION)return previous;
  const draft={version:QUESTIONNAIRE_VERSION,token:randomUUID()};
  // Старые ответы сохраняем только после проверки по текущим правилам, в порядке вопросов.
  for(const field of ['occupation','purpose']){
   const text=previous?.[field];
   if(!hasApplicationAnswer(field,text)||await copiedApplicationExample(db,visitor.user_id,field,text))break;
   const checked=decision(await model.respond({text,context:[],question:QUESTIONS[field],settings}),field);
   if(checked.action!=='question'||!checked.valid)break;
   draft[field]=text;
  }
  await saveDraft(db,visitor,draft);
  return draft;
 }

 function confirmation(visitor){
  return answer('Анкета заполнена. Подтвердите отправку заявки.',visitor.voice_enabled,
   {button:'submit',formToken:visitor.questionnaire.token});
 }

 async function apply(db, visitor, event, parsed, input, settings, turn, now) {
  const question=nextQuestion(visitor.questionnaire);
  const voice=visitor.voice_enabled;
  switch (parsed.action) {
   case 'voice-on':
   case 'voice-off': {
    const enabled=parsed.action==='voice-on';
    await db.query('UPDATE welcome.visitors SET voice_enabled=$2 WHERE user_id=$1',[visitor.user_id,enabled]);
    return answer(enabled?'Голосовые ответы включены.':'Буду отвечать только текстом.',enabled);
   }
   case 'referral':
    return answer(`Ваша реферальная ссылка: https://t.me/${botName}?start=ref_${visitor.referral_code}`,voice);
   case 'apply': {
    const {rows:[record]}=await db.query("SELECT status FROM welcome.applications WHERE user_id=$1 AND status IN ('pending','approving','approved') LIMIT 1",[visitor.user_id]);
    if(record) return answer('У вас уже есть заявка на доступ.',voice);
    const field=nextQuestion(await openDraft(db,visitor,settings));
    return field ? answer(APPLY_INTRO+'\n\n'+applicationQuestion(field),voice)
     : confirmation(visitor);
   }
   case 'question': {
    if(!parsed.valid) return answer(applicationClarification(question,parsed.text,input),voice);
    const draft=question==='occupation'?{version:QUESTIONNAIRE_VERSION}:visitor.questionnaire;
    // AIDEV-NOTE: После уточнения старая кнопка не может подтверждать изменённые ответы.
    await saveDraft(db,visitor,{...draft,[question]:input.trim(),token:randomUUID()});
    const field=nextQuestion(visitor.questionnaire);
    if(field) return answer(applicationQuestion(field),voice);
    return confirmation(visitor);
   }
   case 'image': {
    if(!settings.image_enabled) return answer('Генерация изображений в приветственном режиме сейчас выключена.',voice);
    const request=turn.image_request??{prompt:parsed.text||input,deadlineAt:new Date(+now+180_000).toISOString()};
    if(!turn.image_request)await db.query('UPDATE welcome.turns SET image_request=$3 WHERE bot_id=$1 AND update_id=$2',
     [event.botId,event.updateId,request]);
    try{
     const artifact=await image({owner:visitor.user_id,operationId:origin(event,'image'),...request});
     return answer('Изображение готово.',voice,{image:artifact});
    }catch{
     return answer('Генератор не подтвердил, что изображение готово. Попробуйте позже.',voice);
    }
   }
   default:
    return answer(parsed.text.trim() || 'Задайте вопрос о работе Брая или попросите оформить гостевой доступ.',voice);
  }
 }

 async function runTurn(db, visitor, event, settings, input) {
  const id=dialogueId(event);
  const args=[event.botId,event.updateId];
  const turn=await capture(db,visitor,event,id,input);
  const endpoint=await dialogues(visitor);
  try {
   let receipt=turn.input_receipt;
   if(!receipt){
    receipt=await endpoint.exchange('input',{
     request_id:origin(event,'input'),dialogue:{id,channel:'telegram'},
     messages:[{id:origin(event,'message'),text:turn.input_text,...summary(turn.input_text)}]
    });
    await db.query('UPDATE welcome.turns SET input_receipt=$3 WHERE bot_id=$1 AND update_id=$2',[...args,receipt]);
   }
   let result=turn.result;
   if(!result){
    if(event.action==='submit'){
     const application=await submitApplication(db,visitor,event.formToken);
     const draft=visitor.questionnaire;
     const field=draft?.version===QUESTIONNAIRE_VERSION?nextQuestion(draft):null;
     const incomplete=field?applicationClarification(field,'',''):visitor.questionnaire
      ? 'Кнопка устарела. Попросите открыть анкету, чтобы получить актуальную кнопку.'
      : 'Сначала заполните анкету.';
     result=answer(application?'Заявка отправлена.':incomplete,visitor.voice_enabled);
    }else if(initial.test(turn.input_text)){
     result=answer(GREETING,false);
    }else{
     if(visitor.questionnaire && visitor.questionnaire.version!==QUESTIONNAIRE_VERSION) await openDraft(db,visitor,settings);
     const question=nextQuestion(visitor.questionnaire);
     const {rows}=await db.query(`SELECT input_text AS input,result->>'text' AS answer FROM welcome.turns
       WHERE user_id=$1 AND dialogue_id=$2 AND result IS NOT NULL
       ORDER BY created_at DESC,update_id DESC LIMIT 12`,[visitor.user_id,id]);
     const context=rows.reverse().map(row=>({input:Array.from(row.input).slice(0,1000).join(''),
      answer:Array.from(row.answer).slice(0,1000).join('')}));
     const copied=question&&!turn.image_request&&await copiedApplicationExample(db,visitor.user_id,question,turn.input_text);
     let parsed;
     if(turn.image_request)parsed={action:'image',text:turn.image_request.prompt};
     else if(copied)parsed={action:'question',text:COPIED_EXAMPLE,valid:false};
     else{
      const {rows:[greeting]}=await db.query(`SELECT EXISTS (
       SELECT 1 FROM welcome.turns WHERE user_id=$1 AND bot_id=$2 AND result IS NOT NULL
        AND input_text ~ '^/start(@[A-Za-z0-9_]+)?([[:space:]]|$)'
       ) AS sent`,[visitor.user_id,event.botId]);
      parsed=decision(await model.respond({text:turn.input_text,context,question:question&&QUESTIONS[question],
       settings,hasIntroducedItself:greeting.sent}),question);
      if(greeting.sent&&(parsed.action==='answer'||parsed.action==='question'&&!parsed.valid)){
       parsed={...parsed,text:withoutRepeatedGreeting(parsed.text)};
      }
     }
     if(parsed.action==='question'&&!hasApplicationAnswer(question,turn.input_text)){
      result=answer(applicationClarification(question,parsed.valid?'':parsed.text,turn.input_text),visitor.voice_enabled);
     }else{
      const charge=charges(parsed.action);
      const meter=await usage(db,visitor.user_id);
      const general=charge.request && !turn.request_at && nextSlot(meter.requests,settings.request_limit,+meter.now);
      const pictures=charge.image && settings.image_enabled && !turn.image_at && nextSlot(meter.images,settings.image_limit,+meter.now);
      if(general?.denied) result=answer(quotaNotice('запросов',general.at),visitor.voice_enabled);
      else if(pictures?.denied) result=answer(quotaNotice('изображений',pictures.at),visitor.voice_enabled);
      else{
       await db.query(`UPDATE welcome.turns SET request_at=CASE WHEN $3 THEN COALESCE(request_at,$5) ELSE request_at END,
        image_at=CASE WHEN $4 THEN COALESCE(image_at,$5) ELSE image_at END WHERE bot_id=$1 AND update_id=$2`,
        [...args,charge.request,charge.image && settings.image_enabled,meter.now]);
       result=await apply(db,visitor,event,parsed,turn.input_text,settings,turn,meter.now);
      }
     }
    }
    if(result.voice&&synthesize){
     try{
      const parts=await speechParts(result.text,{model:settings.model,reasoning:settings.reasoning},model.prepareSpeech);
      const audio=[];
      for(const [index,text] of parts.entries()){
       audio.push(await synthesize(visitor.user_id,text,origin(event,'voice-'+index*900)));
      }
      result.audio=audio;
     }catch{/* AIDEV-NOTE: Текст остаётся доставляемым при отказе подготовки речи или Local AI. */}
    }
    if(Number(event.threadId)>1&&['text','audio'].includes(event.kind)&&!turn.input_text.trimStart().startsWith('/')){
     result.topicEligible=true;
    }
    await db.query('UPDATE welcome.turns SET result=$3 WHERE bot_id=$1 AND update_id=$2',[...args,result]);
   }
   await endpoint.exchange('finish',{request_id:origin(event,'finish'),dialogue_id:id,turn_id:receipt.turn_id,
    expected_version:receipt.version,final:{id:origin(event,'answer'),text:result.text,...summary(result.text)}});
   return result;
  }finally{await endpoint.close();}
 }

 return {
  /** Предлагает название по завершённому ходу текущего владельца темы. */
  async suggestTopic(event){
   const identity=await auth.resolve(event.telegramId);
   if(!welcomeIdentity(identity))return null;
   const {rows:[turn]}=await pool.query(`SELECT t.input_text FROM welcome.turns t
    JOIN welcome.visitors v USING (user_id)
    WHERE t.bot_id=$1 AND t.dialogue_id=$3 AND t.user_id=$4
      AND v.profile_id=$5 AND v.telegram_id=$6 AND t.result @> '{"topicEligible":true}'::jsonb
      AND EXISTS(SELECT 1 FROM welcome.settings WHERE singleton AND enabled)
      AND EXISTS(SELECT 1 FROM welcome.turns trigger
       WHERE trigger.bot_id=t.bot_id AND trigger.update_id=$2 AND trigger.dialogue_id=t.dialogue_id
        AND trigger.user_id=t.user_id AND trigger.result @> '{"topicEligible":true}'::jsonb)
    ORDER BY t.created_at, length(t.update_id), t.update_id LIMIT 1`,
    [event.botId,event.updateId,dialogueId(event),identity.id,identity.profileId,event.telegramId]);
   if(!turn)return null;
   const suggestion=await model.suggestTopic({request:turn.input_text,icons:event.icons});
   const current=await auth.resolve(event.telegramId);
   return welcomeIdentity(current)&&current.id===identity.id&&current.profileId===identity.profileId?suggestion:null;
  },
  /** Обрабатывает подтверждённый приватный update. Данные владельца поступают только из Auth. */
  async handle(event){
   const settings=(await pool.query('SELECT * FROM welcome.settings WHERE singleton')).rows[0];
   if(!settings.enabled && event.kind!=='pending') return answer(DISABLED,false);
   if(event.kind==='file') return answer(REJECT_FILE,false);
   if(event.kind==='audio' && (!Number.isFinite(event.duration)||event.duration<=0||event.duration>AUDIO_SECONDS)) return answer(REJECT_AUDIO,false);
   const existing=await auth.resolve(event.telegramId);
   if(['guest','user'].includes(existing?.role)&&existing.status==='provisioning'){
    const application=await pool.query(`SELECT 1 FROM welcome.applications WHERE user_id=$1 AND status='approving'`,[existing.id]);
    if(application.rowCount) return answer(settings.enabled ?
     (existing.role==='guest'?'Гостевой профиль':'Профиль пользователя')+' ещё готовится. Напишите чуть позже.' : DISABLED,false);
   }
   if(event.kind==='pending') return {pass:true};
   if(existing && !welcomeIdentity(existing)) return {pass:true};
   const identity=existing??await auth.register({requestId:origin(event,'register'),telegramId:event.telegramId,name:event.name});
   if(!welcomeIdentity(identity)) return {pass:true};
   return withVisitor(pool,identity,{id:event.telegramId,name:event.name,username:event.username??null,avatarFileId:event.avatarFileId??null},referralCode(event.text),async (db,visitor)=>{
    const remembered=(await db.query('SELECT input_text FROM welcome.turns WHERE bot_id=$1 AND update_id=$2',[event.botId,event.updateId])).rows[0];
    const input=remembered?.input_text??(event.kind==='audio'?await transcribe(event,identity):event.action==='submit'?'Подтверждаю отправку заявки':event.text);
    if(input===AUDIO_TOO_LONG)return answer(REJECT_AUDIO,false);
    if(input===null&&event.kind==='audio')return answer(UNREADABLE_AUDIO,false);
    if(typeof input!=='string'||!input.trim()) return answer('Не удалось получить текст сообщения. Попробуйте написать его.',false);
    return runTurn(db,visitor,event,settings,input);
   });
  }
 };
}
