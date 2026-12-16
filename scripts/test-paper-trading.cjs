const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { PaperEngine } = require('../src/paperTrading/engine');
const { PaperStorage } = require('../src/paperTrading/storage');
const { executionInterface } = require('../src/common/execution/interface');
const { liveRequestGuard }=require('../src/liveTrading/middleware/liveRequestGuard');
const c = { symboltoken:'123', tradingsymbol:'SENSEX_TEST', exchange:'BFO', lotSize:20, tickSize:0.05 };
function fixture(patch={}) {
 let time=100000, sequence=0, disk;
 const storage={read:()=>disk,write:s=>{disk=structuredClone(s)}};
 const e=new PaperEngine({storage,now:()=>time});
 e.configure({enabled:true,flatChargePerOrder:0,brokerage:0,exchangeBps:0,bfoExchangeBps:0,ipftBps:0,sebiBps:0,gstPercent:0,sttSellBps:0,stampBuyBps:0,...patch});e.setConnected(true);
 const tick=(price,extra={})=>e.onTick({...c,price,at:time,sequence:++sequence,...extra});tick(100);
 const place=(input={})=>e.execution.place({execution_mode:'PAPER',clientOrderId:`test-intent-${++sequence}`,contract:c,ordertype:'MARKET',lots:1,stoploss:800,...input});
 return {e,storage,tick,place,advance:ms=>{time+=ms},now:()=>time};
}
for(const type of ['MARKET','LIMIT','STOPLOSS_LIMIT','STOPLOSS_MARKET']) {
 const f=fixture();f.place({ordertype:type,price:type.includes('LIMIT')?110:0,triggerprice:type.startsWith('STOPLOSS')?105:0});
 f.tick(100);assert.equal(f.e.state.orders[0].filled,type.startsWith('STOPLOSS')?0:20);
 if(type.startsWith('STOPLOSS')){f.tick(106);assert.equal(f.e.state.orders[0].filled,20)}assert.equal(f.e.state.positions.length,1);
}
{
 const f=fixture();const o=f.place();assert.equal(o.status,'complete');assert.equal(o.fills[0].price,100);
}
{
 const f=fixture();const o=f.place({ordertype:'LIMIT',price:90});f.tick(100);assert.equal(f.e.state.positions.length,0);f.e.execution.modify({execution_mode:'PAPER',orderid:o.orderid,price:105});assert.equal(f.e.state.orders[0].status,'complete');f.tick(100);assert.equal(f.e.state.positions.length,1);
 assert.throws(()=>f.e.execution.modify({execution_mode:'LIVE',orderid:o.orderid,price:99}));
}
{
 const f=fixture();const o=f.place({ordertype:'LIMIT',price:90});f.e.execution.cancel({execution_mode:'PAPER',orderid:o.orderid});f.tick(80);assert.equal(f.e.state.positions.length,0);
}
{
 const f=fixture();const a=f.place({clientOrderId:'duplicate-intent'}),b=f.place({clientOrderId:'duplicate-intent'});assert.equal(a.orderid,b.orderid);assert.equal(f.e.state.orders.length,1);assert.throws(()=>f.place({clientOrderId:'duplicate-intent',lots:2}),/Idempotency/);assert.throws(()=>f.place({execution_mode:'LIVE'}));
}
{
 const f=fixture();assert.throws(()=>f.place({lots:1000}),/capital/);assert.equal(f.e.state.orders.length,0);f.advance(3000);assert.equal(f.place().fills[0].price,100);f.e.setConnected(false);f.tick(200);assert.equal(f.place().fills[0].price,100);
}
{
 const f=fixture();const order=f.place({lots:2});assert.equal(order.filled,40);assert.equal(order.fills[0].price,100);f.tick(101,{ask:102,bid:100,askQty:0,bidQty:0});assert.equal(f.e.state.positions[0].buy_price,100);
}
{
 const f=fixture();f.place();f.place();f.tick(100,{ask:101,bid:99,askQty:20,bidQty:20});assert.equal(f.e.state.orders.reduce((s,o)=>s+o.filled,0),40,'LTP fills ignore depth');
}
{
 const f=fixture();f.place({stoploss:300});const p=f.e.state.positions[0];f.e.risk(p.orderid,{first_peak_autoclose:false});f.tick(200);f.tick(80);assert.equal(p.trade_status,'closed');assert.equal(f.e.state.orders.filter(o=>o.transactiontype==='SELL').length,1);f.tick(75);assert.equal(p.trade_status,'closed');assert.equal(p.profit_loss,-400);
}
{
 const f=fixture();f.place({target:70});f.tick(100);const p=f.e.state.positions[0];f.e.risk(p.orderid,{first_peak_autoclose:false});f.tick(140);f.tick(127);assert.equal(p.trade_status,'closed');f.tick(126);assert.equal(p.trade_status,'closed');
}
{
 const f=fixture();f.place({take_profit:400});f.tick(100);const p=f.e.state.positions[0];f.tick(130);f.tick(120);assert.equal(p.trade_status,'closed');
}
{
 const f=fixture();f.place();f.tick(100);const p=f.e.state.positions[0];f.e.configure({enabled:false});f.tick(50);assert.equal(p.trade_status,'closed');f.tick(49);assert.equal(p.trade_status,'closed');assert.throws(()=>f.place(),/disabled/);
}
{
 const f=fixture({flatChargePerOrder:38});f.place({lots:2});f.tick(100);f.tick(100);const p=f.e.state.positions[0];f.e.close(p.orderid);f.tick(100);f.tick(100);assert.equal(p.trade_status,'closed');assert.equal(f.e.state.orders[0].fills.reduce((s,f)=>s+f.chargeBreakdown.flat,0),38);assert.ok(Math.abs(f.e.snapshot().account.pnl+f.e.snapshot().account.charges)<0.02);
}
{
 const f=fixture();f.place({ordertype:'LIMIT',price:99});const e=new PaperEngine({storage:f.storage,now:f.now});assert.equal(e.connected,false);e.setConnected(true);e.onTick({...c,price:98,at:f.now(),sequence:100});assert.equal(e.state.positions.length,1);e.close(e.state.positions[0].orderid);assert.equal(e.state.positions[0].trade_status,'closed');e.onTick({...c,price:98,at:f.now()+1,sequence:101});assert.throws(()=>e.reset(200000,'yes'),/Type/);e.reset(200000,'RESET PAPER TRADING');assert.equal(e.state.cash,200000);assert.throws(()=>e.configure({capital:1}),/reset/);
}
{
 const f=fixture();f.storage.write=()=>{throw new Error('disk failure')};assert.throws(()=>f.place(),/disk/);assert.equal(f.e.state.orders.length,0);assert.throws(()=>f.place(),/halted/);
}
{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'paper-tests-')),file=path.join(dir,'state.json');const a=new PaperStorage(file);assert.throws(()=>new PaperStorage(file),/owned/);a.write({test:true});assert.deepEqual(a.read(),{test:true});a.close();const b=new PaperStorage(file);b.close();fs.rmSync(dir,{recursive:true});
}
{
 let calls=0;const live=executionInterface('LIVE',{place(){calls++;throw new Error('live failure')}}),paper=executionInterface('PAPER',{place(){throw new Error('paper failure')}});assert.throws(()=>paper.place({execution_mode:'PAPER'}));assert.equal(calls,0);assert.throws(()=>live.place({execution_mode:'PAPER'}));assert.throws(()=>live.place({execution_mode:'LIVE',orderid:'PAPER-O-123'}));assert.equal(calls,0);let code;liveRequestGuard({body:{execution_mode:'PAPER'}},{status(n){code=n;return this},json(){}},()=>assert.fail());assert.equal(code,400);
}
{
 const f=fixture();f.place();f.tick(100,{bid:99,ask:101,bidQty:0,askQty:0});assert.equal(f.e.state.positions.length,1,'LTP fills ignore zero depth');
 const duplicate = {...c,price:100,at:f.now(),sequence:999,askQty:20,bidQty:20};f.e.onTick(duplicate);const fills=f.e.state.orders[0].filled;f.e.onTick(duplicate);assert.equal(f.e.state.orders[0].filled,fills,'duplicate packet does not repeat liquidity');
}
{
 const f=fixture({flatChargePerOrder:38});
 const cancelled=f.place({ordertype:'LIMIT',price:50});f.e.cancel(cancelled.orderid);
 assert.equal(f.e.snapshot().account.charges,0);
 f.place({lots:2});f.tick(100);f.tick(100);
 assert.deepEqual(f.e.state.orders.at(-1).fills.map(row=>row.charges),[38]);
 const p=f.e.state.positions.at(-1);f.e.close(p.orderid);f.tick(100);f.tick(100);
 assert.deepEqual(f.e.state.orders.at(-1).fills.map(row=>row.charges),[38]);
 assert.equal(p.charges,76);assert.equal(f.e.snapshot().account.charges,76);
 const persisted=new PaperEngine({storage:f.storage,now:f.now});assert.equal(persisted.state.settings.flatChargePerOrder,38);
}
{
 const f=fixture();f.place();f.tick(100);const p=f.e.state.positions[0];
 assert.equal(p.target,null,'new paper entries do not enable trailing by default');
 f.tick(105);f.tick(102);
 assert.equal(p.trade_status,'running','profit pullback alone does not activate an unselected 50% rule');
 f.e.risk(p.orderid,{target:50});f.tick(102);
 assert.equal(p.trade_status,'closed','explicit 50% uses the shared live trailing strategy');
}
{
 const f=fixture();f.place();f.tick(100);const p=f.e.state.positions[0];
 p.target=50; // Snapshot from before paper trailing matched live defaults.
 const pending=f.place({ordertype:'LIMIT',price:90});f.e.state.orders.find(o=>o.orderid===pending.orderid).target=50;
 const explicit=f.place({ordertype:'LIMIT',price:90,target:50});
 delete f.e.state.trailingDefaultsVersion;f.storage.write(f.e.state);
 const migrated=new PaperEngine({storage:f.storage,now:f.now});
 assert.equal(migrated.state.positions[0].target,null);
 assert.equal(migrated.state.orders.find(o=>o.orderid===pending.orderid).target,null);
 assert.equal(migrated.state.orders.find(o=>o.orderid===explicit.orderid).target,50,'explicit entry targets survive migration');
 assert.equal(new PaperEngine({storage:f.storage,now:f.now}).state.revision,migrated.state.revision,'migration is persisted once');
}
{
 const f=fixture();f.place();f.tick(100);const p=f.e.state.positions[0];
 f.e.risk(p.orderid,{target:50});delete f.e.state.trailingDefaultsVersion;f.storage.write(f.e.state);
 const migrated=new PaperEngine({storage:f.storage,now:f.now});
 assert.equal(migrated.state.positions[0].target,50,'manual selections survive migration');
}
{
 const f=fixture();f.place({stoploss:100});f.tick(100);f.tick(90);
 assert.equal(f.e.state.positions[0].trade_status,'closed');
 assert.equal(f.e.state.cooldownUntil,0,'paper stop-loss does not start a cooldown');
 assert.doesNotThrow(()=>f.place({clientOrderId:'immediate-after-paper-stop'}));
 f.e.state.cooldownUntil=f.now()+300000;
 f.e.transaction(()=>{});
 const restarted=new PaperEngine({storage:f.storage,now:f.now});
 assert.equal(restarted.state.cooldownUntil,0,'legacy persisted cooldown is cleared');
 restarted.setConnected(true);restarted.onTick({...c,price:90,at:f.now(),sequence:999});
 assert.doesNotThrow(()=>restarted.place({execution_mode:'PAPER',clientOrderId:'legacy-cooldown-entry',contract:c,lots:1}));
 restarted.configure({enabled:false});
 assert.throws(()=>restarted.place({execution_mode:'PAPER',clientOrderId:'disabled-after-cooldown',contract:c,lots:1}),/disabled/);
}
console.log('PASS: independent paper orders, triggers, LTP-only fills, capital, fees, stops, trailing, disable, restart, reset, storage failure and mode isolation');

{
 const f=fixture({flatChargePerOrder:38});const o=f.place();f.tick(100);const p=f.e.state.positions[0];
 f.e.close(p.orderid);f.tick(100);const before=f.e.snapshot().account;
 f.e.clearHistory();assert.equal(f.e.state.orders.length,0);assert.equal(f.e.state.positions.length,0);
 assert.deepEqual(f.e.snapshot().account,before);f.e.clearHistory();assert.deepEqual(f.e.snapshot().account,before);
 assert.ok(f.e.state.keys);assert.throws(()=>f.e.execution.place({execution_mode:'PAPER',clientOrderId:Object.keys(f.e.state.keys)[0],contract:c,ordertype:'MARKET',lots:1,stoploss:800}),/history/);
}

{
 const f=fixture();
 assert.throws(()=>f.place({first_peak_autoclose:'manual'}),/Boolean/);
 const order=f.place({clientOrderId:'manual-entry-mode',ordertype:'LIMIT',price:90,first_peak_autoclose:false});
 assert.equal(order.first_peak_autoclose,false);
 assert.throws(()=>f.place({clientOrderId:'manual-entry-mode',ordertype:'LIMIT',price:90,first_peak_autoclose:true}),/Idempotency/);
 const restored=new PaperEngine({storage:f.storage,now:f.now});restored.setConnected(true);
 restored.onTick({...c,price:89,at:f.now(),sequence:999});
 assert.equal(restored.state.positions[0].first_peak_autoclose,false);
}
