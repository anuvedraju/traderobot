const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { acquireLease } = require('../src/plugins/telegramSignals/pluginLease');
const { gateway, markUnavailable } = require('../src/plugins/telegramSignals/pluginGateway');
const { SignalStore } = require('../src/plugins/telegramSignals/signalStore');
function busy() { return Object.assign(new Error('another process'),{code:'TELEGRAM_LEASE_BUSY'}); }
test('replacement process waits for the previous lease rather than abandoning plugin startup',async()=>{
 let now=0,attempts=0;const waits=[];
 await acquireLease({lease:()=>{attempts++;if(now<30000)throw busy();}},'new-owner',{now:()=>now,sleep:async ms=>{waits.push(ms);now+=ms;}});
 assert.equal(now,30000);assert.ok(attempts>1);assert.ok(waits.every(ms=>ms<=250));
});
test('live competing process never loses its lease and unrelated storage errors are not retried',async()=>{
 let now=0;
 await assert.rejects(acquireLease({lease:()=>{throw busy();}},'new',{now:()=>now,timeoutMs:500,sleep:async ms=>{now+=ms;}}),error=>error.code==='TELEGRAM_LEASE_BUSY');
 let calls=0;await assert.rejects(acquireLease({lease:()=>{calls++;throw Object.assign(new Error('private path'),{code:'SQLITE_CANTOPEN'});}},'new'),error=>error.code==='SQLITE_CANTOPEN');assert.equal(calls,1);
});
test('plugin paths stay authenticated and return a clear 503 during startup or failure',()=>{
 const old=process.env.FRONTEND_API_AUTH_KEY;process.env.FRONTEND_API_AUTH_KEY='test-only';
 try{
  const app={locals:{}},handle=gateway(app);let status,body,passed=false;
  const res={set:()=>{},status:n=>(status=n,res),json:value=>(body=value,res)};
  const req={method:'GET',get:()=>undefined};handle(req,res,()=>passed=true);assert.equal(status,401);assert.equal(passed,false);
  req.get=name=>name==='x-api-key'?'test-only':undefined;handle(req,res,()=>passed=true);assert.equal(status,503);assert.equal(body.retryable,true);assert.match(body.error,/starting/);
  markUnavailable(app,{code:'TELEGRAM_LEASE_BUSY',message:'private runtime data'});handle(req,res,()=>passed=true);assert.equal(status,503);assert.equal(body.retryable,false);assert.match(body.error,/Another backend process/);assert.ok(!body.error.includes('private'));
  app.locals.telegramSignals={ready:true};handle(req,res,()=>passed=true);assert.equal(passed,true);
 }finally{if(old===undefined)delete process.env.FRONTEND_API_AUTH_KEY;else process.env.FRONTEND_API_AUTH_KEY=old;}
});
test('full plugin initialization survives an expiring lease, mounts all routes once and releases ownership on shutdown',async()=>{
 const plugin=require('../src/plugins/telegramSignals');const store=new SignalStore(':memory:');
 store.db.prepare('INSERT INTO lease VALUES(1,?,?)').run('departed-process',Date.now()+100);
 const mounts=[];const app={locals:{},use:(path,router)=>mounts.push({path,router})};
 const io=new EventEmitter();io.sockets={sockets:new Map()};io.to=()=>({emit:()=>{}});
 const first=plugin.initialize({app,io,database:store});const second=plugin.initialize({app,io,database:store});
 assert.equal(first,second);assert.equal(app.locals.telegramSignals.ready,false);
 const instance=await first;assert.equal(app.locals.telegramSignals.ready,true);assert.equal(mounts.length,2);
 const routes=mounts.find(m=>m.path==='/api/plugins/telegram').router.stack.filter(l=>l.route).map(l=>l.route.path);
 for(const path of ['/status','/settings','/signals','/expiries'])assert.ok(routes.includes(path));
 await instance.shutdown();assert.equal(app.locals.telegramSignals.ready,false);assert.equal(store.db.prepare('SELECT * FROM lease').get(),undefined);store.db.close();
});
test('clients connected during delayed startup can synchronize without reconnecting and listeners are removed on shutdown',()=>{
 const {bindSocket}=require('../src/plugins/telegramSignals/signalSocket');
 const previous=process.env.FRONTEND_API_AUTH_KEY;process.env.FRONTEND_API_AUTH_KEY='test-only';
 try{
  const io=new EventEmitter(),client=new EventEmitter();client.handshake={auth:{apiKey:'test-only'}};client.rooms=new Set();client.join=r=>client.rooms.add(r);client.leave=r=>client.rooms.delete(r);
  io.sockets={sockets:new Map([['already-connected',client]])};io.to=()=>({emit:()=>{}});
  const binding=bindSocket(io,{status:()=>({connection:'Disabled'}),store:{settings:()=>({}),visibleList:()=>[]}});
  let syncs=0;client.on('telegram:pendingSignals',()=>syncs++);client.emit('telegram:sync');assert.equal(syncs,1);assert.equal(client.rooms.size,1);
  io.emit('connection',client);assert.equal(client.listenerCount('telegram:sync'),1);
  binding.close();assert.equal(client.listenerCount('telegram:sync'),0);assert.equal(client.rooms.size,0);
 }finally{if(previous===undefined)delete process.env.FRONTEND_API_AUTH_KEY;else process.env.FRONTEND_API_AUTH_KEY=previous;}
});
