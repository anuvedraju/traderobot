const assert=require('node:assert/strict');
const {automationSettings}=require('../src/modules/automation/settings');
const {decideEntry}=require('../src/modules/automation/entryDecision');
const {SignalStore}=require('../src/plugins/telegramSignals/signalStore');
const store=new SignalStore(':memory:');
try{
 store.saveSettings({...store.settings(),maxLateEntryPoints:4,niftyMaxLateEntryPoints:undefined,bankniftyMaxLateEntryPoints:undefined,sensexMaxLateEntryPoints:undefined});
 assert.equal(store.settings().niftyMaxLateEntryPoints,4);
 const settings=automationSettings({...store.settings(),niftyMaxLateEntryPoints:0,bankniftyMaxLateEntryPoints:2,sensexMaxLateEntryPoints:5});
 store.saveSettings(settings);assert.equal(store.settings().sensexMaxLateEntryPoints,5);
 for(const [underlying,allowed] of [['NIFTY',false],['BANKNIFTY',false],['SENSEX',true]]){
  const result=decideEntry({underlying,entryType:'ABOVE',entryPrice:150},{price:153,at:new Date().toISOString()},settings,{order:{},tickSize:.05});
  assert.equal(!result.skip,allowed);
 }
 assert.throws(()=>automationSettings({...settings,niftyMaxLateEntryPoints:-1}));
 console.log('PASS: legacy migration, independent persisted instrument tolerances, zero tolerance and validation');
}finally{store.close('');}
