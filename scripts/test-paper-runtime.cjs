const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PaperRuntime } = require('../src/paperTrading/runtime');
const { parseMarketTick } = require('../src/common/realtime/marketProtocol');
const now = Date.now();
const c={symboltoken:'123',tradingsymbol:'SENSEX_TEST',exchange:'BFO',lotSize:20,tickSize:0.05,expiry:'2099-12-31'};
let disk, resolveContract, calls=0;
const feed={feedEmitter:new EventEmitter(),getFeedStatus:()=>({isFeedConnected:true,isSessionActive:true}),subscribeTokens(token,exchange,mode){assert.equal(mode,3)}};
const runtime=new PaperRuntime({feed,storage:{read:()=>disk,write:s=>{disk=structuredClone(s)}},resolver:{async resolve(){calls++;return resolveContract?new Promise(resolve=>{resolveContract=resolve}):c}},loadMaster:async()=>[{token:'123',symbol:'SENSEX_TEST',exch_seg:'BFO',instrumenttype:'OPTIDX',lotsize:'20',tick_size:'5',expiry:'31DEC2099'}]});
const e=runtime.engine;
const signal=id=>({id,parsedSignal:{underlying:'SENSEX',entryType:'ABOVE',entryPrice:100},receivedAt:new Date().toISOString(),expirySnapshot:c.expiry,rawMessage:'BUY SENSEX 85000 CE ABOVE 100',telegramChatId:'-123'});
const tick=(price=100,sequence=1)=>feed.feedEmitter.emit('tick',{subscription_mode:'3',exchange_type:'4',token:'123',last_traded_price:String(price*100),exchange_timestamp:String(Date.now()),sequence_number:String(sequence)});
(async()=>{
 try{
 e.configure({defaultProductType:'CARRYFORWARD',enabled:true,autoTradingEnabled:true,});
 runtime.observe(signal('signal-one'));runtime.observe(signal('signal-one'));assert.equal(Object.keys(e.state.signals).length,1);
 tick(101);const duplicate=await Promise.allSettled([runtime.executeSignal('signal-one',true),runtime.executeSignal('signal-one',true)]);assert.equal(duplicate.filter(r=>r.status==='fulfilled').length,1);assert.equal(e.state.orders.length,1);
 await runtime.executeSignal('signal-one',true);assert.equal(e.state.orders.length,1);
 tick(101,2);assert.equal(e.state.positions.length,1);
 feed.feedEmitter.emit('feedStatus',{isFeedConnected:false,isSessionActive:true});assert.equal(e.quotes.size,1);
 runtime.observe(signal('offline'));await runtime.prepareSignal('offline');assert.equal((await runtime.executeSignal('offline',false,{mode:'MARKET',proposalId:e.state.signals.offline.orderProposal.id})).fills[0].price,101);
 feed.feedEmitter.emit('feedStatus',{isFeedConnected:true,isSessionActive:true});tick(101,3);
 runtime.observe(signal('race'));resolveContract=true;const job=runtime.executeSignal('race',true);e.configure({enabled:false});resolveContract(c);await assert.rejects(job,/disabled/);assert.equal(e.state.orders.length,2);
 resolveContract=null;e.configure({enabled:true});runtime.observe(signal('invalidated'));runtime.invalidate('invalidated');await assert.rejects(runtime.executeSignal('invalidated'),/unavailable/);
 runtime.observe(signal('telegram-disconnected'));runtime.setTelegramReady(false);await assert.rejects(runtime.executeSignal('telegram-disconnected',true),/disabled/);assert.equal(e.state.signals['telegram-disconnected'].orderid,undefined);runtime.setTelegramReady(true);runtime.invalidate('telegram-disconnected');
 runtime.observe(signal('telegram-race'));resolveContract=true;const telegramJob=runtime.executeSignal('telegram-race',true);runtime.setTelegramReady(false);resolveContract(c);await assert.rejects(telegramJob,/disabled/);assert.equal(e.state.signals['telegram-race'].orderid,undefined);resolveContract=null;runtime.setTelegramReady(true);runtime.invalidate('telegram-race');
 // Recovered virtual order and signal IDs must not touch any live API.
 const restored = new PaperRuntime({feed,storage:{read:()=>structuredClone(disk),write(){}},resolver:{resolve:async()=>c},loadMaster:async()=>[]});
 try {assert.equal(restored.engine.state.signals['signal-one'].orderid,e.state.signals['signal-one'].orderid);await restored.executeSignal('signal-one');assert.equal(restored.engine.state.orders.length,2)}finally{restored.close()}
 runtime.observe(signal('manual-market'));
 await runtime.prepareSignal('manual-market');
 const proposal=e.state.signals['manual-market'].orderProposal;
 assert.equal(proposal.version,2);
 await assert.rejects(runtime.executeSignal('manual-market',false,{proposalId:'stale',mode:'MARKET'}),/changed/);
 const manual=await runtime.executeSignal('manual-market',false,{proposalId:proposal.id,mode:'MARKET',lots:2,stoploss:450,first_peak_autoclose:false});
 assert.equal(manual.first_peak_autoclose,false);assert.equal(e.state.positions.find(p=>p.entryOrderId===manual.orderid).first_peak_autoclose,false);assert.equal(manual.ordertype,'MARKET');assert.equal(manual.price,0);assert.equal(manual.triggerprice,0);assert.equal(manual.lots,2);assert.equal(manual.stop_loss,450);
 assert.equal((await runtime.executeSignal('manual-market',false,{mode:'MARKET'})).orderid,manual.orderid);
 runtime.observe(signal('manual-proposal'));await runtime.prepareSignal('manual-proposal');
 const ordinary=await runtime.executeSignal('manual-proposal',false,{mode:'SIGNAL',proposalId:e.state.signals['manual-proposal'].orderProposal.id});
 assert.equal(ordinary.ordertype,'STOPLOSS_LIMIT');assert.equal(ordinary.triggerprice,100);
 runtime.observe(signal('reject'));runtime.signalAction('reject','reject');
 await assert.rejects(runtime.executeSignal('reject'),/unavailable/);
 runtime.observe(signal('delete'));runtime.signalAction('delete','delete');runtime.observe(signal('delete'));assert.equal(e.state.signals.delete.deleted,true);assert.equal(e.snapshot().signals.some(s=>s.id==='delete'),false);assert.deepEqual(runtime.signalAction('delete','delete'),{id:'delete',deleted:true});
 // The auto window cannot extend manual freshness, or erase a still-valid manual form.
 e.configure({autoMaxSignalAgeSeconds:1,maxSignalAgeSeconds:60});
 runtime.observe({...signal('auto-expired-manual-valid'),receivedAt:new Date(Date.now()-5000).toISOString()});
 await runtime.processSignals();
 assert.equal(e.state.signals['auto-expired-manual-valid'].status,'PENDING_APPROVAL');
 assert.equal(e.state.signals['auto-expired-manual-valid'].orderid,undefined);
 tick(101,4);
 const fallback=await runtime.executeSignal('auto-expired-manual-valid',false,{mode:'MARKET',proposalId:e.state.signals['auto-expired-manual-valid'].orderProposal.id});
 assert.equal(fallback.source,'TELEGRAM_APPROVED');
 e.configure({autoMaxSignalAgeSeconds:60,maxSignalAgeSeconds:1});
 runtime.observe({...signal('manual-expired-auto-longer'),receivedAt:new Date(Date.now()-5000).toISOString()});
 await assert.rejects(runtime.executeSignal('manual-expired-auto-longer',true),/expired/);
 await runtime.processSignals();assert.equal(e.state.signals['manual-expired-auto-longer'].status,'EXPIRED');
 // A resolver completing after shutdown cannot submit a new virtual entry.
 let resume;
 const stopping=new PaperRuntime({feed,storage:{read:()=>undefined,write(){}},resolver:{resolve:()=>new Promise(resolve=>{resume=resolve})},loadMaster:async()=>[]});
 try {
  stopping.engine.configure({defaultProductType:'CARRYFORWARD',enabled:true,autoTradingEnabled:true});stopping.observe(signal('shutdown-race'));
  const pending=stopping.executeSignal('shutdown-race',true);assert.ok(resume);stopping.close();resume(c);
  await assert.rejects(pending,/disabled|settings changed/);assert.equal(stopping.engine.state.orders.length,0);
 }finally{stopping.close();}
 // Concurrent refreshes, settings saves and rejection must not resurrect stale forms.
 e.configure({maxSignalAgeSeconds:60,autoTradingEnabled:false});
 runtime.observe(signal('refresh-race'));await runtime.prepareSignal('refresh-race');
 const originalResolver=runtime.resolver.resolve,releases=[];
 runtime.resolver.resolve=()=>new Promise(resolve=>releases.push(resolve));
 const older=runtime.prepareSignal('refresh-race',true),newer=runtime.prepareSignal('refresh-race',true);
 releases[1](c);const latest=await newer,latestId=latest.orderProposal.id;
 releases[0](c);await assert.rejects(older,/changed/);assert.equal(e.state.signals['refresh-race'].orderProposal.id,latestId);
 const settingsRace=runtime.prepareSignal('refresh-race',true);e.configure({defaultLots:3});releases[2](c);
 await assert.rejects(settingsRace,/changed/);assert.equal(e.state.signals['refresh-race'].orderProposal.id,latestId);
 const rejectionRace=runtime.prepareSignal('refresh-race',true);runtime.signalAction('refresh-race','reject');releases[3](c);
 await assert.rejects(rejectionRace,/unavailable/);assert.equal(e.state.signals['refresh-race'].status,'REJECTED');
 runtime.resolver.resolve=originalResolver;
 runtime.observe(signal('required-proposal'));await runtime.prepareSignal('required-proposal');tick(101,5);
 const before=e.state.orders.length;
 await assert.rejects(runtime.executeSignal('required-proposal',false,{mode:'MARKET'}),/changed/);
 assert.equal(e.state.orders.length,before);
 const validId=e.state.signals['required-proposal'].orderProposal.id;
 let releaseExecute;runtime.resolver.resolve=()=>new Promise(resolve=>{releaseExecute=resolve});
 const executing=runtime.executeSignal('required-proposal',false,{mode:'MARKET',proposalId:validId});
 runtime.resolver.resolve=originalResolver;await runtime.prepareSignal('required-proposal',true);releaseExecute(c);
 await assert.rejects(executing,/changed/);assert.equal(e.state.orders.length,before);
 const packet=Buffer.alloc(379);packet[0]=3;packet[1]=4;packet.write('123',2);packet.writeBigInt64LE(BigInt(now),35);packet.writeBigInt64LE(10000n,43);packet.writeUInt16LE(1,147);packet.writeBigInt64LE(20n,149);packet.writeBigInt64LE(9900n,157);packet.writeUInt16LE(0,167);packet.writeBigInt64LE(40n,169);packet.writeBigInt64LE(10100n,177);
 const parsed=parseMarketTick(packet);assert.equal(parsed.best_bid_price,'9900');assert.equal(parsed.best_ask_price,'10100');assert.equal(parsed.best_ask_quantity,'40');
 console.log('PASS: paper Telegram deduplication, independent automation, settings races, offline rejection, invalidation, restart and binary depth');
 }finally{runtime.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
