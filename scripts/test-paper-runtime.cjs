const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PaperRuntime } = require('../src/paperTrading/runtime');
const { parseMarketTick } = require('../src/modules/realtime/marketProtocol');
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
 e.configure({enabled:true,autoTradingEnabled:true,latencyMs:0});
 runtime.observe(signal('signal-one'));runtime.observe(signal('signal-one'));assert.equal(Object.keys(e.state.signals).length,1);
 tick(101);await Promise.all([runtime.executeSignal('signal-one',true),runtime.executeSignal('signal-one',true)]);assert.equal(e.state.orders.length,1);
 await runtime.executeSignal('signal-one',true);assert.equal(e.state.orders.length,1);
 tick(101,2);assert.equal(e.state.positions.length,1);
 feed.feedEmitter.emit('feedStatus',{isFeedConnected:false,isSessionActive:true});assert.equal(e.quotes.size,0);
 runtime.observe(signal('offline'));await assert.rejects(runtime.executeSignal('offline'),/Fresh/);
 feed.feedEmitter.emit('feedStatus',{isFeedConnected:true,isSessionActive:true});tick(101,3);
 runtime.observe(signal('race'));resolveContract=true;const job=runtime.executeSignal('race',true);e.configure({enabled:false});resolveContract(c);await assert.rejects(job,/disabled/);assert.equal(e.state.orders.length,1);
 resolveContract=null;e.configure({enabled:true});runtime.observe(signal('invalidated'));runtime.invalidate('invalidated');await assert.rejects(runtime.executeSignal('invalidated'),/unavailable/);
 // Recovered virtual order and signal IDs must not touch any live API.
 const restored = new PaperRuntime({feed,storage:{read:()=>structuredClone(disk),write(){}},resolver:{resolve:async()=>c},loadMaster:async()=>[]});
 try {assert.equal(restored.engine.state.signals['signal-one'].orderid,e.state.signals['signal-one'].orderid);await restored.executeSignal('signal-one');assert.equal(restored.engine.state.orders.length,1)}finally{restored.close()}
 runtime.observe(signal('manual-market'));
 await runtime.prepareSignal('manual-market');
 const proposal=e.state.signals['manual-market'].orderProposal;
 assert.equal(proposal.version,2);
 await assert.rejects(runtime.executeSignal('manual-market',false,{proposalId:'stale',mode:'MARKET'}),/changed/);
 const manual=await runtime.executeSignal('manual-market',false,{proposalId:proposal.id,mode:'MARKET',lots:2,stoploss:450});
 assert.equal(manual.ordertype,'MARKET');assert.equal(manual.price,0);assert.equal(manual.triggerprice,0);assert.equal(manual.lots,2);assert.equal(manual.stop_loss,450);
 assert.equal((await runtime.executeSignal('manual-market',false,{mode:'MARKET'})).orderid,manual.orderid);
 runtime.observe(signal('manual-proposal'));await runtime.prepareSignal('manual-proposal');
 const ordinary=await runtime.executeSignal('manual-proposal',false,{mode:'SIGNAL'});
 assert.equal(ordinary.ordertype,'STOPLOSS_LIMIT');assert.equal(ordinary.triggerprice,100);
 runtime.observe(signal('reject'));runtime.signalAction('reject','reject');
 await assert.rejects(runtime.executeSignal('reject'),/unavailable/);
 runtime.observe(signal('delete'));runtime.signalAction('delete','delete');runtime.observe(signal('delete'));assert.equal(e.state.signals.delete.deleted,true);
 const packet=Buffer.alloc(379);packet[0]=3;packet[1]=4;packet.write('123',2);packet.writeBigInt64LE(BigInt(now),35);packet.writeBigInt64LE(10000n,43);packet.writeUInt16LE(1,147);packet.writeBigInt64LE(20n,149);packet.writeBigInt64LE(9900n,157);packet.writeUInt16LE(0,167);packet.writeBigInt64LE(40n,169);packet.writeBigInt64LE(10100n,177);
 const parsed=parseMarketTick(packet);assert.equal(parsed.best_bid_price,'9900');assert.equal(parsed.best_ask_price,'10100');assert.equal(parsed.best_ask_quantity,'40');
 console.log('PASS: paper Telegram deduplication, independent automation, settings races, offline rejection, invalidation, restart and binary depth');
 }finally{runtime.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
