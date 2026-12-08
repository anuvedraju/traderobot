const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const { fork } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { TelegramWorkerClient } = require('../src/common/telegram/telegramWorkerClient');
const fixture = path.join(__dirname,'fixtures/telegram-worker-fault.cjs');
function spawn(_file,args,options){return fork(fixture,args,options);}
for(const method of ['crash','reject'])test(`Telegram child ${method} leaves parent trading events operational`,async()=>{
 let failures=0;const worker=new TelegramWorkerClient('listener',undefined,{spawn,onFailure:()=>failures++});
 try{
  await worker.ready;
  await assert.rejects(worker.invoke(method),/worker stopped/);
  const trades=new EventEmitter();let updates=0;trades.on('orderUpdate',()=>updates++);trades.emit('orderUpdate',{status:'complete'});trades.emit('orderUpdate',{status:'running'});
  assert.equal(updates,2);assert.equal(failures,1);assert.equal(worker.closed,true);
 }finally{await worker.close();}
});
test('listener reports a child failure as Error and can be disabled independently',async()=>{
 const {TelegramListener}=require('../src/common/telegram/telegramClient');let worker;
 class Worker extends TelegramWorkerClient {constructor(kind,credentials,options){super(kind,credentials,{...options,spawn});worker=this;}}
 const listener=new TelegramListener({Worker});const statuses=[];
 try{
  await listener.start('-1001234567890',()=>{},()=>{},state=>statuses.push(state));
  await assert.rejects(worker.invoke('crash'));assert.equal(statuses.at(-1),'Error');await listener.stop();assert.equal(listener.worker,null);
 }finally{await listener.stop();}
});
test('worker gets no broker credentials and closes without treating an intentional stop as a failure',async()=>{
 const old=process.env.ANGEL_ONE_PIN;process.env.ANGEL_ONE_PIN='test-only-secret';let failures=0;
 const worker=new TelegramWorkerClient('auth',{}, {onFailure:()=>failures++,spawn:(file,args,options)=>{
  assert.equal(Object.hasOwn(options.env,'ANGEL_ONE_PIN'),false);assert.deepEqual(options.execArgv,[]);return spawn(file,args,options);
 }});
 try{await worker.ready;await worker.close();assert.equal(failures,0);}
 finally{await worker.close();if(old===undefined)delete process.env.ANGEL_ONE_PIN;else process.env.ANGEL_ONE_PIN=old;}
});
test('a Telegram callback throwing cannot become an unhandled rejection in the parent',async()=>{
 let failures=0;const worker=new TelegramWorkerClient('listener',undefined,{spawn,onEvent:()=>{throw new Error('plugin callback error');},onFailure:()=>failures++});
 try{
  await worker.ready;
  await worker.invoke('start').catch(()=>{});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(worker.closed,true);assert.equal(failures,1);
 }finally{await worker.close();}
});
test('synchronous optional plugin load failure does not interrupt broker startup',async()=>{
 let brokerStarted=false,managerStarted=false,feedStarted=false,exited=false;
 const io={emit:()=>{}},server=new EventEmitter();server.listen=(_port,callback)=>callback();
 const emitter=new EventEmitter(),app={locals:{}};
 const mocks={
  http:{createServer:()=>server},dotenv:{config:()=>{}},'./src/app':app,
  './src/liveTrading/tradeManager':{initTradeManager:()=>{managerStarted=true;}},
  './src/common/services/angelFeed':{initAngelFeed:async()=>{feedStarted=true;},subscribeTokens:()=>{},feedEmitter:emitter},
  './src/liveTrading/services/socketServer':{initSocketServer:()=>io},
  './src/common/controllers/authorizationController':{autoLogin:async()=>{brokerStarted=true;return {data:{jwtToken:'mock',feedToken:'mock'}};}},
  './src/liveTrading/services/orderReconciliation':{startOrderReconciliation:()=>{}},
  './src/liveTrading/services/tradingRecovery':{recover:async()=>({ready:true})},
  './src/liveTrading/telegram/pluginGateway':{markUnavailable:()=>{}},
 };
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../server.js'),'utf8'),{
  require:name=>{if(name==='./src/integrations/telegram.js')throw new Error('optional module failed');if(name in mocks)return mocks[name];throw new Error(`Unexpected import ${name}`);},
  process:{env:{},exit:()=>{exited=true;}},console:{log:()=>{},error:()=>{}}
 });
 await new Promise(resolve=>setImmediate(resolve));assert.equal(brokerStarted,true);assert.equal(managerStarted,true);assert.equal(feedStarted,true);assert.equal(exited,false);
});
test('authentication worker session material stays behind the backend client boundary',async()=>{
 const {createAuthClient}=require('../src/common/telegram/telegramWorkerClient');const client=createAuthClient({}, {spawn});
 try{
  await client.connect();const result=await client.password('test-only');assert.deepEqual(result,{authenticated:true});assert.equal(client.session(),'backend-only-test-session');
  await client.destroy();assert.equal(client.session(),null);
 }finally{await client.destroy();}
});
