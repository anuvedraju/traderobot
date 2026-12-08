const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {SignalStore}=require('../src/liveTrading/telegram/signalStore');
const {SignalManager}=require('../src/liveTrading/telegram/signalManager');
const {parseSignal}=require('../src/common/telegram/signalParser');
const {InstrumentResolver}=require('../src/common/telegram/instrumentResolver');
const {validateSettings}=require('../src/liveTrading/telegram/signalValidator');
const examples=['Buy NIFTY 26000 CE above 150\nSL 135\nTarget 170/190+','Buy SENSEX 85000 PE\n280-290\nSL 260\nTarget 320/350','Buy NIFTY 26000 PE above 168 SL 150 Target 190+','Buy SENSEX 85000 CE at 410-420 SL 390 TGT 450/480'];
const expiry='2099-11-17';
function fixture(){
 const store=new SignalStore(':memory:');store.saveSettings({...store.settings(),enabled:true,telegramChannelId:'-100123',niftyExpiry:expiry,sensexExpiry:expiry});
 const trades=[];let count=0,placed=0;const requests=[];
 const resolver={resolve:async p=>({tradingsymbol:`${p.underlying}_TEST_${p.optionType}`,symboltoken:'123',exchange:p.underlying==='NIFTY'?'NFO':'BFO',expiry,lotSize:25,tickSize:0.05}),expiries:async()=>({NIFTY:[expiry,'2099-11-24'],SENSEX:[expiry]})};
 const manager=new SignalManager({store,resolver,listener:{start:async(_channels,_message,_invalidation,status)=>status?.('Connected'),stop:async()=>{}},getTrades:()=>trades});
 manager.connection='Connected';
 const smartApi={placeOrder:async params=>{placed++;requests.push(params);return {status:true,data:{orderid:`order-${placed}`}};}};
 const module={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/liveTrading/controllers/orderController.js'),'utf8'),{exports:module.exports,module,console:{log:()=>{},error:()=>{}},require:name=>{
  if(name==='../services/sellQuantity')return {prepareSell:async()=>{throw new Error('BUY forms must not call SELL');}};
  if(name==='../data/trades')return {addTrade:trade=>{trades.push(trade);return trade;},getTrades:()=>trades};
  if(name==='../../common/controllers/authorizationController')return {getSmartApi:()=>smartApi};throw new Error(`Unexpected import ${name}`);
 }});
 const receive=(extra={})=>manager.receive({telegramChatId:'-100123',telegramMessageId:String(++count),rawMessage:examples[0],receivedAt:new Date().toISOString(),...extra});
 const request=(s,body=s.orderProposal.order,id=s.orderProposal.id)=>({get:name=>name==='x-telegram-signal-id'?s.id:name==='x-telegram-proposal-id'?id:undefined,body});
 const response=()=>({code:200,status(n){this.code=n;return this;},json(body){this.body=body;return this;}});
 return {store,manager,resolver,trades,smartApi,requests,receive,request,response,controller:module.exports,placed:()=>placed,close:()=>store.close('')};
}
for(const [i,text]of examples.entries())test(`parse call ${i+1}`,()=>{const p=parseSignal(text);assert.equal(p.status,'PARSED');assert.equal(p.stopLossPrice,null);assert.ok(p.targets.length);});
test('missing or ignored message SL does not block a call',()=>{assert.equal(parseSignal('Buy NIFTY 26000 CE above 150 Target 170').status,'PARSED');assert.equal(parseSignal('Buy NIFTY 26000 CE above 150 SL 99999 Target 170').status,'PARSED');assert.equal(parseSignal('Buy NIFTY CE above 150 Target 170').status,'PARSE_FAILED');assert.equal(parseSignal('Buy NIFTY 26000 CE above 0 Target 170').status,'PARSE_FAILED');});
test('call creates an exact STOPLOSS_LIMIT Traderobot BUY form with no risk limit or estimate',async()=>{
 const f=fixture();try{f.store.saveSettings({...f.store.settings(),maxRiskPerTrade:1,maxLots:1,killSwitch:true,transactionCostBuffer:999999});
 const s=await f.receive();assert.equal(s.status,'PENDING_APPROVAL');assert.equal(s.estimatedRisk,undefined);assert.equal(f.placed(),0);
 assert.deepEqual(s.orderProposal.order,{tradingsymbol:'NIFTY_TEST_CE',symboltoken:'123',exchange:'NFO',transactiontype:'BUY',ordertype:'STOPLOSS_LIMIT',producttype:'INTRADAY',variety:'STOPLOSS',duration:'DAY',quantity:25,price:150.05,triggerprice:150,stoploss:2000});
 assert.equal(Object.hasOwn(f.store.settings(),'maxRiskPerTrade'),false);assert.equal(Object.hasOwn(f.store.settings(),'killSwitch'),false);
 }finally{f.close();}
});
test('range calls create normal LIMIT BUY orders',async()=>{const f=fixture();try{const s=await f.receive({rawMessage:examples[1]});assert.equal(s.orderProposal.order.exchange,'BFO');assert.equal(s.orderProposal.order.price,290);assert.equal(s.orderProposal.order.triggerprice,0);assert.equal(s.orderProposal.order.ordertype,'LIMIT');assert.equal(s.orderProposal.order.variety,'NORMAL');}finally{f.close();}});
test('source, freshness, duplicate messages and repeated calls are guarded',async()=>{const f=fixture();try{assert.equal(await f.receive({telegramChatId:'-100999'}),null);assert.equal((await f.receive({receivedAt:new Date(Date.now()-120000).toISOString()})).status,'EXPIRED');const s=await f.receive();assert.equal(await f.receive({telegramMessageId:s.telegramMessageId}),null);assert.equal((await f.receive()).invalidated,true);}finally{f.close();}});
test('exact instrument, expiry, dynamic lot and tick data are resolved',async()=>{const row={name:'NIFTY',instrumenttype:'OPTIDX',exch_seg:'NFO',strike:'2600000',symbol:'NIFTYTESTCE',expiry:'17NOV2099',token:'123',lotsize:'25',tick_size:'5'};const resolver=new InstrumentResolver(async()=>[row]);assert.equal((await resolver.resolve(parseSignal(examples[0]),expiry)).lotSize,25);await assert.rejects(resolver.resolve(parseSignal(examples[0]),'2000-01-01'));await assert.rejects(new InstrumentResolver(async()=>[row,row]).resolve(parseSignal(examples[0]),expiry));});
test('manual click delegates exactly once to the existing order controller, without quote or margin calls',async()=>{
 const f=fixture();try{const s=await f.receive(),res=f.response();const body={...s.orderProposal.order,quantity:125,stoploss:800};await f.manager.placeBuy(f.request(s,body),res,f.controller.placeOrder);
 assert.equal(f.placed(),1);assert.equal(res.code,200);assert.equal(f.requests[0].ordertype,'STOPLOSS_LIMIT');assert.equal(f.requests[0].quantity,125);assert.equal(f.requests[0].triggerprice,150);assert.equal(f.requests[0].ordertag,'Traderobot');assert.equal(f.trades[0].stop_loss,800);assert.equal(f.trades[0].trade_status,'pending');assert.equal(f.store.get(s.id).status,'ORDER_SUBMITTED');
 f.trades[0].trade_status='running';await f.manager.tick();assert.equal(f.store.get(s.id).status,'FILLED');
 }finally{f.close();}
});
test('concurrent/repeated place-order clicks cannot submit twice',async()=>{const f=fixture();try{const s=await f.receive();const results=await Promise.allSettled([f.manager.placeBuy(f.request(s),f.response(),f.controller.placeOrder),f.manager.placeBuy(f.request(s),f.response(),f.controller.placeOrder)]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(f.placed(),1);await assert.rejects(f.manager.placeBuy(f.request(s),f.response(),f.controller.placeOrder));}finally{f.close();}});
test('frontend cannot change side, token, price, order type or send fractional lots',async()=>{const f=fixture();try{const s=await f.receive();for(const patch of [{transactiontype:'SELL'},{symboltoken:'wrong'},{price:999},{ordertype:'MARKET'},{quantity:1},{stoploss:-1}])await assert.rejects(f.manager.placeBuy(f.request(s,{...s.orderProposal.order,...patch}),f.response(),f.controller.placeOrder));assert.equal(f.placed(),0);}finally{f.close();}});
test('stop-loss zero and large lot counts are accepted without plugin risk estimates',async()=>{const f=fixture();try{const s=await f.receive();await f.manager.placeBuy(f.request(s,{...s.orderProposal.order,quantity:100*25,stoploss:0}),f.response(),f.controller.placeOrder);assert.equal(f.trades[0].quantity,2500);assert.equal(f.trades[0].stop_loss,0);}finally{f.close();}});
test('broker rejection and timeout are recorded; timeout is never retried',async()=>{for(const outcome of ['reject','timeout']){const f=fixture();try{const s=await f.receive();let calls=0;f.smartApi.placeOrder=async()=>{calls++;if(outcome==='timeout')throw new Error('timeout');return {status:false,message:'broker rejected'};};const res=f.response();await f.manager.placeBuy(f.request(s),res,f.controller.placeOrder);assert.equal(f.store.get(s.id).status,outcome==='reject'?'REJECTED':'EXECUTION_UNKNOWN');await assert.rejects(f.manager.placeBuy(f.request(s),f.response(),f.controller.placeOrder));assert.equal(calls,1);assert.equal(f.trades.length,0);}finally{f.close();}}});
test('expiry snapshots, revalidation and changed contracts cannot silently switch orders',async()=>{const f=fixture();try{const s=await f.receive();await f.manager.updateSettings({niftyExpiry:'2099-11-24'});assert.equal(f.store.get(s.id).status,'NEEDS_REVIEW');const updated=await f.manager.revalidate(s.id);assert.equal(updated.expirySnapshot,expiry);await assert.rejects(f.manager.placeBuy(f.request(s),f.response(),f.controller.placeOrder));const previous=f.resolver.resolve;f.resolver.resolve=async p=>({...await previous(p),symboltoken:'changed'});await assert.rejects(f.manager.placeBuy(f.request(updated),f.response(),f.controller.placeOrder),/Contract changed/);}finally{f.close();}});
test('disabled receiving, edited messages and stale revisions block placement',async()=>{const f=fixture();try{const s=await f.receive();const updated=await f.manager.prepare(s.id,{lots:2,stopLossAmount:1600});assert.equal(updated.orderProposal.order.quantity,50);assert.equal(updated.orderProposal.order.stoploss,1600);await assert.rejects(f.manager.placeBuy(f.request(s),f.response(),f.controller.placeOrder));f.manager.invalidate(s.telegramChatId,[s.telegramMessageId],'edited');await assert.rejects(f.manager.revalidate(s.id));await f.manager.updateSettings({enabled:false});assert.equal(await f.receive(),null);assert.equal(f.placed(),0);}finally{f.close();}});
test('reject removes the proposal but preserves deduplication and audit',async()=>{const f=fixture();try{const s=await f.receive();f.manager.reject(s.id);assert.equal(f.store.visibleList().length,0);assert.equal(f.store.get(s.id).status,'REJECTED');assert.ok(f.store.db.prepare("SELECT seq FROM audit WHERE signal=? AND action='REJECTED'").get(s.id));assert.equal(await f.receive({telegramMessageId:s.telegramMessageId}),null);}finally{f.close();}});
test('restart never resubmits an uncertain placement and submitted management continues with listener disabled',async()=>{const f=fixture();try{const s=await f.receive();f.manager.change(s.id,['PENDING_APPROVAL'],'APPROVED');f.manager.change(s.id,['APPROVED'],'ORDER_SUBMITTING');await f.manager.initialize();assert.equal(f.store.get(s.id).status,'EXECUTION_UNKNOWN');assert.equal(f.placed(),0);f.store.transition(s.id,['EXECUTION_UNKNOWN'],'ORDER_SUBMITTED',{brokerOrderId:'confirmed'});f.trades.push({orderid:'confirmed',trade_status:'running'});await f.manager.updateSettings({enabled:false});await f.manager.tick();assert.equal(f.store.get(s.id).status,'FILLED');}finally{f.close();}});
test('settings expose no plugin risk controls or broker bypass switches',()=>{const f=fixture();try{for(const input of [{maxRiskPerTrade:2000},{maxLots:10},{killSwitch:false},{requireManualApproval:false}])assert.throws(()=>validateSettings(input,f.store.settings()));assert.equal(validateSettings({defaultStopLossAmount:0},f.store.settings()).defaultStopLossAmount,0);}finally{f.close();}});
test('explicit MARKET BUY uses the existing API with zero price/trigger and preserves lots and stop loss',async()=>{
 const f=fixture();try{const s=await f.receive();const body={...s.orderProposal.order,ordertype:'MARKET',variety:'NORMAL',price:0,triggerprice:0,quantity:100,stoploss:450};const res=f.response();
 await f.manager.placeBuy(f.request(s,body),res,f.controller.placeOrder);assert.equal(f.placed(),1);assert.equal(f.requests[0].ordertype,'MARKET');assert.equal(f.requests[0].variety,'NORMAL');assert.equal(f.requests[0].price,0);assert.equal(f.requests[0].triggerprice,0);assert.equal(f.requests[0].quantity,100);assert.equal(f.trades[0].stop_loss,450);assert.deepEqual(f.store.get(s.id).orderProposal.order,body);
 }finally{f.close();}
});
test('MARKET variants must clear trigger and limit and concurrent market/signal clicks cannot place twice',async()=>{
 const f=fixture();try{const s=await f.receive();const market={...s.orderProposal.order,ordertype:'MARKET',variety:'NORMAL',price:0,triggerprice:0};
 for(const patch of [{price:150},{triggerprice:150},{variety:'STOPLOSS'},{transactiontype:'SELL'}])await assert.rejects(f.manager.placeBuy(f.request(s,{...market,...patch}),f.response(),f.controller.placeOrder));
 assert.equal(f.placed(),0);const results=await Promise.allSettled([f.manager.placeBuy(f.request(s,market),f.response(),f.controller.placeOrder),f.manager.placeBuy(f.request(s),f.response(),f.controller.placeOrder)]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(f.placed(),1);
 }finally{f.close();}
});
test('delete physically removes the proposal and detailed audit, broadcasts deletion and remains idempotent',async()=>{
 const f=fixture();try{const events=[];f.manager.emit=(event,data)=>events.push([event,data]);const s=await f.receive();
 assert.deepEqual(f.manager.deleteProposal(s.id),{id:s.id,deleted:true});assert.equal(f.store.get(s.id),null);assert.equal(f.store.find(s.telegramChatId,s.telegramMessageId),null);assert.equal(f.store.visibleList().length,0);
 const audit=f.store.db.prepare('SELECT action,data FROM audit WHERE signal=?').all(s.id);assert.equal(audit.length,1);assert.equal(audit[0].action,'DELETED');assert.equal(audit[0].data.includes('rawMessage'),false);
 assert.equal(events.at(-1)[0],'telegram:signalDeleted');assert.equal(await f.receive({telegramMessageId:s.telegramMessageId}),null);assert.deepEqual(f.manager.deleteProposal(s.id),{id:s.id,deleted:true});assert.equal(f.placed(),0);
 }finally{f.close();}
});
test('deletion cannot erase active or uncertain execution records',async()=>{
 const f=fixture();try{const s=await f.receive();f.manager.change(s.id,['PENDING_APPROVAL'],'APPROVED');
 for(const state of ['APPROVED','ORDER_SUBMITTING','ORDER_SUBMITTED','PARTIALLY_FILLED','EXECUTION_UNKNOWN']){
  const current=f.store.get(s.id);if(current.status!==state)f.manager.change(s.id,[current.status],state);
  assert.throws(()=>f.manager.deleteProposal(s.id),/Cannot delete/);assert.equal(f.store.get(s.id).status,state);
 }
 }finally{f.close();}
});
test('deleting a completed proposal leaves Traderobot trades and management data intact',async()=>{
 const f=fixture();try{const s=await f.receive();await f.manager.placeBuy(f.request(s),f.response(),f.controller.placeOrder);assert.throws(()=>f.manager.deleteProposal(s.id),/Cannot delete/);
 f.trades[0].trade_status='running';await f.manager.tick();assert.equal(f.store.get(s.id).status,'FILLED');const trade=f.trades[0],before=JSON.stringify(trade);f.manager.deleteProposal(s.id);assert.equal(f.store.get(s.id),null);assert.equal(f.trades[0],trade);assert.equal(JSON.stringify(f.trades[0]),before);assert.equal(f.placed(),1);
 }finally{f.close();}
});
test('a delete racing with pending order validation prevents broker submission',async()=>{
 const f=fixture();try{const s=await f.receive();const placement=f.manager.placeBuy(f.request(s),f.response(),f.controller.placeOrder);f.manager.deleteProposal(s.id);await assert.rejects(placement);assert.equal(f.placed(),0);assert.equal(f.store.get(s.id),null);
 }finally{f.close();}
});
test('deleted-message markers survive reopening the database',()=>{
 const os=require('node:os');const directory=fs.mkdtempSync(path.join(os.tmpdir(),'telegram-deleted-'));const filename=path.join(directory,'signals.sqlite');let store;
 try{store=new SignalStore(filename);const message={telegramChatId:'-100123',telegramMessageId:'delete-once',rawMessage:examples[0],receivedAt:new Date().toISOString()};const s=store.create(message);store.transition(s.id,['RECEIVED'],'PARSED');store.transition(s.id,['PARSED'],'NEEDS_REVIEW');store.deleteProposal(s.id);store.close('');store=new SignalStore(filename);assert.equal(store.create(message),null);assert.equal(store.get(s.id),null);}
 finally{store?.close('');fs.rmSync(directory,{recursive:true,force:true});}
});
test('delete route is protected by existing authentication and accepts the proposal ID',async()=>{
 const {createRoutes}=require('../src/liveTrading/telegram/signalRoutes');const f=fixture();try{const s=await f.receive(),router=createRoutes(f.manager);assert.equal(router.stack[0].handle.name,'requireFrontendApiKey');const layer=router.stack.find(v=>v.route?.path==='/signals/:id'&&v.route.methods.delete);assert.ok(layer);let body;const res={json:value=>{body=value;},status:()=>res};await layer.route.stack[0].handle({params:{id:s.id}},res);assert.deepEqual(body,{id:s.id,deleted:true});assert.equal(f.store.get(s.id),null);}finally{f.close();}
});

test('overlapping live refresh cannot overwrite a newer prepared proposal',async()=>{
 const f=fixture();try{
  const s=await f.receive(),instrument=s.resolvedInstrument,releases=[];
  f.resolver.resolve=()=>new Promise(resolve=>releases.push(resolve));
  const older=f.manager.prepare(s.id,{lots:2}),newer=f.manager.prepare(s.id,{lots:3});
  releases[1](instrument);const confirmed=await newer;
  releases[0](instrument);await assert.rejects(older,/Proposal changed/);
  assert.equal(f.store.get(s.id).orderProposal.id,confirmed.orderProposal.id);
  assert.equal(f.store.get(s.id).lots,3);assert.equal(f.placed(),0);
 }finally{f.close();}
});
for(const action of ['reject','delete'])test(`live refresh cannot resurrect a proposal after ${action}`,async()=>{
 const f=fixture();try{
  const s=await f.receive();let release;
  f.resolver.resolve=()=>new Promise(resolve=>{release=resolve});
  const pending=f.manager.prepare(s.id,{lots:2});
  if(action==='delete')f.manager.deleteProposal(s.id);else f.manager.reject(s.id);
  release(s.resolvedInstrument);await assert.rejects(pending);
  assert.equal(f.store.get(s.id)?.status,action==='delete'?undefined:'REJECTED');assert.equal(f.placed(),0);
 }finally{f.close();}
});
test('refresh during live placement validation blocks the stale BUY and revisions increase',async()=>{
 const f=fixture();try{
  const s=await f.receive(),instrument=s.resolvedInstrument;let release;
  const original=f.resolver.resolve;
  f.resolver.resolve=()=>new Promise(resolve=>{release=resolve});
  const pending=f.manager.placeBuy(f.request(s),f.response(),f.controller.placeOrder);
  f.resolver.resolve=original;const refreshed=await f.manager.prepare(s.id,{lots:2});
  assert.ok(refreshed.revision>s.revision);
  release(instrument);await assert.rejects(pending,/Proposal changed/);
  assert.equal(f.placed(),0);assert.equal(f.store.get(s.id).orderProposal.id,refreshed.orderProposal.id);
 }finally{f.close();}
});
test('live DELETE passes through authentication/mode middleware and removes the proposal',async()=>{
 const f=fixture(),previous=process.env.FRONTEND_API_AUTH_KEY;process.env.FRONTEND_API_AUTH_KEY='delete-test-key';
 try{
  const signal=await f.receive(),router=require('../src/liveTrading/telegram/signalRoutes').createRoutes(f.manager);
  const invoke=mode=>new Promise((resolve,reject)=>{
   const req={method:'DELETE',url:`/signals/${signal.id}`,get:key=>({'x-api-key':'delete-test-key','x-execution-mode':mode})[key]};
   const res={code:200,status(n){this.code=n;return this;},json(body){resolve({code:this.code,body});}};
   router.handle(req,res,error=>reject(error||new Error('Delete route not found')));
  });
  assert.equal((await invoke('PAPER')).code,400);assert.ok(f.store.get(signal.id));
  const deleted=await invoke('LIVE');assert.equal(deleted.code,200);assert.deepEqual(deleted.body,{id:signal.id,deleted:true});assert.equal(f.store.get(signal.id),null);
  assert.deepEqual((await invoke('LIVE')).body,{id:signal.id,deleted:true});
 }finally{if(previous===undefined)delete process.env.FRONTEND_API_AUTH_KEY;else process.env.FRONTEND_API_AUTH_KEY=previous;f.close();}
});

test('manual readiness follows Telegram connection and settings saves publish reconnect state immediately',async()=>{
 const f=fixture();try{
  f.manager.connection='Connected';assert.equal(f.manager.status().executionReady,true);
  const proposal=await f.receive();
  f.manager.connection='Disconnected';assert.equal(f.manager.status().executionReady,false);
  await assert.rejects(f.manager.placeBuy(f.request(proposal),f.response(),f.controller.placeOrder),/reconnect/);assert.equal(f.placed(),0);
  f.manager.connection='Connected';let releaseStop;
  f.manager.listener.stop=()=>new Promise(resolve=>{releaseStop=resolve});
  const saving=f.manager.updateSettings({defaultLots:2});
  for(let i=0;i<30&&!releaseStop;i++)await Promise.resolve();
  assert.ok(releaseStop);assert.equal(f.manager.connection,'Connecting');assert.equal(f.manager.status().executionReady,false);
  releaseStop();await saving;
 }finally{f.close();}
});
