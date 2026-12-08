const {test}=require('node:test');
const assert=require('node:assert/strict');
const {SignalStore}=require('../src/liveTrading/telegram/signalStore');
const {SignalManager}=require('../src/liveTrading/telegram/signalManager');
const {parseSignal}=require('../src/common/telegram/signalParser');
const {validateSettings}=require('../src/liveTrading/telegram/signalValidator');
const {InstrumentResolver}=require('../src/common/telegram/instrumentResolver');
const samples=[
 'Buy nifty 25150 pe above  168\n\n\nSl 152',
 'Buy banknifty 59800 pe above  303\n\nSl 273\nTarget 323/350',
 'Buy sensex 81500 pe above 72\nSl 50\nTarget 85/120+',
 'Buy sensex 82000 pe\n180-190\nSl 160\nTarget 210/270+',
];
test('accepts the four supplied formats and CE variants; ignores chatter and combined calls',()=>{
 for(const raw of samples){assert.equal(parseSignal(raw).status,'PARSED');assert.equal(parseSignal(raw.replace(/pe/i,'ce')).status,'PARSED');}
 for(const raw of ['good morning','Target 178/220','Nifty looks bullish','Buy banknifty 59800 pe above 303 update SL soon',samples.join('\n'),'Sell nifty 25150 pe above 168 SL 152','Buy nifty 25150 pe above 168 SL 152 target 178/220 Target 240'])assert.equal(parseSignal(raw).status,'PARSE_FAILED');
});
test('legacy settings migrate, multiple IDs deduplicate and invalid sources fail',()=>{
 const old={telegramChannelId:'-1001',maxSignalAgeSeconds:60};
 assert.deepEqual(validateSettings({},old).telegramChannelIds,['-1001']);
 const next=validateSettings({telegramChannelIds:['-1001','-1002','-1001'],bankniftyExpiry:'2099-11-17'},old);
 assert.deepEqual(next.telegramChannelIds,['-1001','-1002']);
 assert.deepEqual(validateSettings({telegramChannelIds:[]},next).telegramChannelIds,[]);
 assert.throws(()=>validateSettings({telegramChannelIds:['name']},old));
});
test('two sources ingest, chatter creates no rows, removed groups cannot submit, bank expiry is independent',async()=>{
 const store=new SignalStore(':memory:');const expiry='2099-11-17';
 store.saveSettings({...store.settings(),enabled:true,telegramChannelIds:['-1001','-1002'],niftyExpiry:expiry,bankniftyExpiry:expiry,sensexExpiry:expiry});
 let listened;const resolver={expiries:async()=>({NIFTY:[expiry],BANKNIFTY:[expiry],SENSEX:[expiry]}),resolve:async(p,e)=>({tradingsymbol:`${p.underlying}${p.strike}PE`,symboltoken:String(p.strike),exchange:p.underlying==='SENSEX'?'BFO':'NFO',expiry:e,lotSize:25,tickSize:0.05})};
 const manager=new SignalManager({store,resolver,listener:{start:async(ids,_message,_invalidation,status)=>{listened=ids;status?.('Connected');},stop:async()=>{}}});
 try {
  await manager.enable();assert.deepEqual(listened,['-1001','-1002']);
  let seq=0;const receive=(raw,chat)=>manager.receive({telegramChatId:chat,telegramMessageId:String(++seq),rawMessage:raw,receivedAt:new Date().toISOString()});
  assert.equal(await receive('Good morning','-1001'),null);assert.equal(store.list().length,0);
  const nifty=await receive(samples[0],'-1001'), bank=await receive(samples[1],'-1002');
  assert.equal(nifty.status,'PENDING_APPROVAL');assert.equal(bank.status,'PENDING_APPROVAL');assert.equal(bank.orderProposal.expiry,expiry);assert.equal(bank.orderProposal.order.exchange,'NFO');
  assert.equal(await receive(samples[2],'-1003'),null);
  await manager.updateSettings({telegramChannelIds:['-1002']});assert.deepEqual(listened,['-1002']);
  assert.equal(store.get(nifty.id).status,'NEEDS_REVIEW');assert.throws(()=>manager.assertForm(store.get(nifty.id)),/reconnect/);assert.doesNotThrow(()=>manager.assertForm(store.get(bank.id)));
  assert.equal(await receive(samples[3],'-1001'),null);
 } finally {await manager.disable();store.db.close();}
});
test('BANKNIFTY resolves only exact NFO contracts with its own verified expiry',async()=>{
 const expiry='2099-11-17';const row={name:'BANKNIFTY',instrumenttype:'OPTIDX',exch_seg:'NFO',strike:'5980000',symbol:'BANKNIFTY_TEST_PE',expiry,token:'123',lotsize:'30',tick_size:'5'};
 const resolver=new InstrumentResolver(async()=>[row,{...row,exch_seg:'BFO',token:'wrong'}]);
 assert.deepEqual((await resolver.expiries()).BANKNIFTY,[expiry]);
 const instrument=await resolver.resolve(parseSignal(samples[1]),expiry);assert.equal(instrument.symboltoken,'123');assert.equal(instrument.exchange,'NFO');assert.equal(instrument.lotSize,30);
});
