const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const telegram = require('telegram');
const bigInt = require('big-integer');
const { NewMessage } = require('telegram/events');
const { EditedMessage } = require('telegram/events/EditedMessage');
const { TelegramListener } = require('../src/plugins/telegramSignals/telegramListenerRuntime');
const channelId = '-1001234567890';
async function fixture(run, { failResolution = false } = {}) {
 const directory = fs.mkdtempSync(path.join(os.tmpdir(),'telegram-listener-'));
 const file = path.join(directory,'session');fs.writeFileSync(file,'mock-only',{mode:0o600});
 const keys=['TELEGRAM_SESSION_FILE','TELEGRAM_API_ID','TELEGRAM_API_HASH'];const previous=keys.map(k=>process.env[k]);
 Object.assign(process.env,{TELEGRAM_SESSION_FILE:file,TELEGRAM_API_ID:'123',TELEGRAM_API_HASH:'mock-only'});
 const originalLoad=Module._load, originalResolve=NewMessage.prototype.resolve;
 const handlers=[];let destroyed=0,lookups=0;
 const entity=new telegram.Api.Channel({id:bigInt('1234567890'),accessHash:bigInt(42),title:'Test source',photo:new telegram.Api.ChatPhotoEmpty(),date:0,broadcast:true});
 class FakeClient {
  constructor(){this.connected=true;}setLogLevel(){}async connect(){}async isUserAuthorized(){return true;}
  async getDialogs(){return [{entity},{entity:new telegram.Api.Channel({id:bigInt('9876543210'),accessHash:bigInt(43),title:'Second source',photo:new telegram.Api.ChatPhotoEmpty(),date:0,broadcast:true})}];}
  async getInputEntity(){lookups++;throw new Error('Unexpected entity resolution');}
  addEventHandler(callback,builder){assert.equal(builder.resolved,true,'builders resolve before subscribing');handlers.push({callback,builder});}
  removeEventHandler(callback){const i=handlers.findIndex(h=>h.callback===callback);if(i>=0)handlers.splice(i,1);}
  async destroy(){destroyed++;}
 }
 Module._load=function(name,...args){
  if(name==='telegram')return {...telegram,TelegramClient:FakeClient};
  if(name==='telegram/sessions')return {StringSession:class{}};
  return originalLoad.call(this,name,...args);
 };
 if(failResolution)NewMessage.prototype.resolve=async()=>{throw new Error('Builder resolution failed');};
 const listener=new TelegramListener();
 try{await run({listener,handlers,entity,destroyed:()=>destroyed,lookups:()=>lookups});}
 finally{
  await listener.stop();Module._load=originalLoad;NewMessage.prototype.resolve=originalResolve;
  keys.forEach((k,i)=>{if(previous[i]===undefined)delete process.env[k];else process.env[k]=previous[i];});
  fs.rmSync(directory,{recursive:true});
 }
}
test('real GramJS builders resolve numeric source filters without converting Channel objects to strings',async()=>{
 await fixture(async({listener,handlers,lookups})=>{
  const messages=[],invalidations=[];
  await listener.start(channelId,m=>messages.push(m),(chat,ids)=>invalidations.push([chat,ids]),()=>{});
  assert.equal(handlers.length,3);assert.ok(handlers[0].builder instanceof NewMessage);assert.ok(handlers[1].builder instanceof EditedMessage);
  for(const {builder}of handlers.slice(0,2)){
   assert.deepEqual(builder.chats,[channelId]);assert.equal(builder.resolved,true);
   assert.ok(builder.filter({chatId:bigInt(channelId),message:{out:false}}));
   assert.ok(builder.filter({chatId:bigInt(channelId),message:{out:true}}), 'self-sent source messages must be accepted');
   assert.equal(builder.filter({chatId:bigInt('-1009876543210'),message:{out:false}}),undefined);
   assert.equal(builder.filter({chatId:bigInt('-1009876543210'),message:{out:true}}),undefined);
  }
  assert.equal(lookups(),0);
  await handlers[0].callback({chatId:bigInt(channelId),message:{id:7,message:'Buy NIFTY 26000 CE above 150 SL 135 TGT 170',date:Date.now()/1000}});
  assert.equal(messages.length,1);assert.equal(messages[0].telegramChatId,channelId);
  const selfSent={chatId:bigInt(channelId),message:{out:true,id:8,message:'Buy NIFTY 26000 CE above 150 SL 135 TGT 170',date:Date.now()/1000}};
  assert.ok(handlers[0].builder.filter(selfSent));await handlers[0].callback(selfSent);assert.equal(messages.length,2);assert.equal(messages[1].telegramMessageId,'8');
  await handlers[0].callback({...selfSent,chatId:bigInt('-1009876543210')});assert.equal(messages.length,2);
  await handlers[1].callback({chatId:bigInt(channelId),message:{id:7}});assert.deepEqual(invalidations,[[channelId,['7']]]);
 });
});
test('builder failures reject startup and destroy the client before subscribing, rather than crashing later',async()=>{
 await fixture(async({listener,handlers,destroyed})=>{
  await assert.rejects(listener.start(channelId,()=>{},()=>{},()=>{}),/Builder resolution failed/);
  assert.equal(handlers.length,0);assert.equal(destroyed(),1);assert.equal(listener.client,null);
 },{failResolution:true});
});
test('synchronous and asynchronous message-handler failures become plugin Error status',async()=>{
 await fixture(async({listener,handlers})=>{
  const statuses=[];
  await listener.start(channelId,()=>{throw new Error('Malformed input');},async()=>{throw new Error('Store unavailable');},state=>statuses.push(state));
  await assert.doesNotReject(handlers[0].callback({chatId:bigInt(channelId),message:{id:1,message:'test',date:Date.now()/1000}}));
  await assert.doesNotReject(handlers[1].callback({chatId:bigInt(channelId),message:{id:1}}));
  assert.equal(statuses.filter(s=>s==='Error').length,2);
 });
});

test('multiple verified groups share one listener and preserve edit/delete source identity',async()=>{
 await fixture(async({listener,handlers})=>{
  const ids=[channelId,'-1009876543210'],messages=[],invalidations=[];
  await listener.start(ids,m=>messages.push(m),(chat,ids)=>invalidations.push([chat,ids]),()=>{});
  assert.deepEqual(handlers[0].builder.chats,ids);
  for(const chat of ids){
   await handlers[0].callback({chatId:bigInt(chat),message:{id:9,message:'Buy NIFTY 25150 PE above 168 SL 152',date:Date.now()/1000}});
   await handlers[1].callback({chatId:bigInt(chat),message:{id:9}});
   await handlers[2].callback({chatId:bigInt(chat),deletedIds:[9]});
  }
  assert.deepEqual(messages.map(m=>m.telegramChatId),ids);
  assert.deepEqual(invalidations.map(v=>v[0]),[ids[0],ids[0],ids[1],ids[1]]);
 });
});
