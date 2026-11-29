const {test}=require('node:test');
const assert=require('node:assert/strict');
function freshQuote(){delete require.cache[require.resolve('../src/plugins/telegramSignals/proposalQuote')];return require('../src/plugins/telegramSignals/proposalQuote').proposalQuote;}
const signal={orderProposal:{order:{exchange:'NFO',symboltoken:'123'}}};
test('quote uses exact token/exchange and rupees without paise conversion; bounds request rate',async()=>{
 const quote=freshQuote();let calls=0;
 const getApi=()=>({marketData:async body=>{calls++;assert.deepEqual(body,{mode:'LTP',exchangeTokens:{NFO:['123']}});return {status:true,data:{fetched:[{exchange:'NFO',symbolToken:'123',ltp:303.5}]}};}});
 const result=await quote(signal,getApi);assert.equal(result.price,303.5);assert.ok(Date.parse(result.at));assert.equal(await quote(signal,getApi),null);assert.equal(calls,1);
});
test('missing/wrong contract quotes and broker failures return unavailable',async()=>{
 for(const response of [{status:true,data:{fetched:[{exchange:'BFO',symbolToken:'123',ltp:50}]}},{status:false},{status:true,data:{fetched:[{exchange:'NFO',symbolToken:'123',ltp:0}]}}])assert.equal(await freshQuote()(signal,()=>({marketData:async()=>response})),null);
 assert.equal(await freshQuote()(signal,()=>{throw new Error('not logged in');}),null);
});
test('automated quotes require an exact fresh exchange timestamp, not just fresh HTTP receipt',async()=>{
 const {quoteTime}=require('../src/modules/automation/quoteTime');
 assert.equal(quoteTime('30-Nov-2026 10:00:00'),Date.parse('2026-11-30T10:00:00+05:30'));
 for(const time of [undefined,new Date(Date.now()-10000).toISOString(),new Date().toISOString()]){
  const quote=freshQuote();let calls=0;
  const result=await quote(signal,()=>({marketData:async body=>{calls++;assert.equal(body.mode,'FULL');return {status:true,data:{fetched:[{exchange:'NFO',symbolToken:'123',ltp:151,exchFeedTime:time}]}};}}),{requireFresh:true});
  assert.equal(calls,1);assert.equal(Boolean(result),Boolean(time&&Date.now()-Date.parse(time)<=2000));
 }
});
