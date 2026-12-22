// ABOUTME: Использует действующую подписку Codex через закрытый credential helper.
// ABOUTME: Модель отвечает без инструментов, а связанный процесс может работать через отдельный Unix-сокет.
import {readFile} from 'node:fs/promises';
import {createSubscriptionLuna} from '../../dialogues/dist/subscription-luna.js';
import {prepareSubscriptionCatalog} from '../../dialogues/dist/subscription-catalog.js';
import {suggestTopic} from '../../dialogues/dist/topic-socket.js';
import {welcomeKnowledge} from './catalog.mjs';
import {modelPort} from './model-port.mjs';
import {GREETING, OUTPUT_SCHEMA} from './domain.mjs';
import {speechInstructions} from './speech.mjs';

const read = name => readFile(new URL(name,import.meta.url),'utf8');
const speechSchema={type:'object',additionalProperties:false,required:['text'],properties:{text:{type:'string'}}};

/** Строит один промпт из системного текста и поставляемой Markdown-справки. */
export async function welcomeModel(config) {
 if(config.mode==='socket')return modelPort(config);
 const [prompt,help,speech]=await Promise.all([read('./prompt.md'),read('./help.md'),speechInstructions()]);
 const instructions='Справочные материалы. Вступление уже отправляет сервер по /start:\n'+GREETING+'\n\nСправка:\n'+help+'\n\nПравила ответа:\n'+prompt;
 return {
  async catalog(){
   await prepareSubscriptionCatalog(config);
   const raw=JSON.parse(await readFile(config.catalogPath,'utf8'));
   return raw.models.map(item=>({id:item.slug,name:item.display_name??item.slug,
    reasoning:(item.supported_reasoning_levels??[]).map(level=>level.effort).filter(Boolean)}));
  },
  async respond({text,context,question,settings,hasIntroducedItself=false}){
   const capabilities=await welcomeKnowledge(config.capabilitiesRoot??process.env.WELCOME_CAPABILITIES_ROOT,text,context);
   const generator=createSubscriptionLuna(config,{model:settings.model,reasoning:settings.reasoning});
   try {
    return JSON.parse(await generator.structured(JSON.stringify({text,context,question,capabilities,hasIntroducedItself}),{instructions,schema:OUTPUT_SCHEMA}));
   }finally{await generator.close();}
  },
  async prepareSpeech({text,settings}){
   const generator=createSubscriptionLuna(config,{model:settings.model,reasoning:settings.reasoning});
   try{
    return JSON.parse(await generator.structured(JSON.stringify({text}),{instructions:speech,schema:speechSchema}));
   }finally{await generator.close();}
  },
  async suggestTopic(input){
   const generator=createSubscriptionLuna(config);
   try{return await suggestTopic(input,generator);}
   finally{await generator.close();}
  }
 };
}
